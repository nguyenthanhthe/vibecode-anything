/**
 * Built-in zero-dependency reference plugins for vibecode-anything:
 * - svgA11yOraclePlugin ("plugin_svg_a11y"): O(N) pure-Node SVG security & a11y audit
 * - stateFileDiffOraclePlugin ("plugin_state_file"): workspace-confined JSON state diff oracle
 * - ndjsonSummaryReporterPlugin ("ndjson-summary"): deterministic holdout-safe NDJSON reporter
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { diffJsonSubset } from "../core/diff.js";
import { errorMessage } from "../core/errors.js";
import { queryJsonPath, validateJsonSchema } from "../core/schema.js";
import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSecretRelativePath,
  redactSensitiveText
} from "../core/security.js";
import type { Invariant, InvariantResult, OracleContext, OracleInvariantOutcome, ParityReport } from "../core/types.js";
import { PluginRegistry, type OraclePlugin, type ReporterPlugin } from "./registry.js";

const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_STATE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 64;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const GRAPHICAL_SVG_TAGS: ReadonlySet<string> = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "g"]);
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  colon: ":", tab: "\t", newline: "\n", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'"
};
const EVENT_HANDLER_RE = /^on[a-z]+$/;
const VIEWBOX_RE = /^\s*-?(?:\d+\.?\d*|\.\d+)(?:[\s,]+-?(?:\d+\.?\d*|\.\d+)){3}\s*$/;
const DANGEROUS_URL_RE = /^(?:javascript:|vbscript:|data:text\/html|data:application\/xhtml)/;
const STYLE_DANGEROUS_URL_RE = /url\s*\(\s*['"]?\s*(?:javascript:|vbscript:|data:text\/html)/;
const XML_ENTITY_RE = /&#x([0-9a-fA-F]{1,6});?|&#([0-9]{1,7});?|&(colon|tab|newline|amp|lt|gt|quot|apos);/gi;
const JSON_PATH_TOKEN_RE = /\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(\*|\d+)\]|\[(?:"([^"]*)"|'([^']*)')\]/g;
const VAULT_MARKER_RE = /\.vibecode-vault\b|holdouts?(?:-[a-f0-9._-]+)?\.json/i;
const DEFAULT_HOLDOUT_FAIL_MSG = "Holdout invariant failed (expected details redacted)";
const DEFAULT_HOLDOUT_SKIP_MSG = "Holdout invariant skipped (details redacted)";

type WorkspaceFileResult = { ok: true; content: string; relPath: string; bytes: number } | { ok: false; failure: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function safeString(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  try { return String(v); } catch { return "[Unserializable]"; }
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function localTagName(rawName: string): string {
  const lower = asciiLower(rawName);
  const colon = lower.lastIndexOf(":");
  return colon >= 0 ? lower.slice(colon + 1) : lower;
}

function checkConfinedPath(candidate: string, baseDir: string, label: string, display: string): { ok: true; rel: string } | { ok: false; failure: string } {
  if (!isPathWithinDir(candidate, baseDir, { allowEqual: false })) return { ok: false, failure: `Path escapes workspace directory: ${display}` };
  if (hasVaultOrHoldoutSegment(candidate) || isInsideVaultDirectory(candidate)) return { ok: false, failure: `Vault path rejected for ${label}: ${display}` };
  const rel = path.relative(baseDir, candidate);
  if (isSecretRelativePath(rel)) return { ok: false, failure: `Secret file path rejected for ${label}: ${display}` };
  return { ok: true, rel };
}

function readWorkspaceTextFile(rawTarget: unknown, cwdInput: string | undefined, maxBytes: number, label: string): WorkspaceFileResult {
  if (typeof rawTarget !== "string" || !rawTarget.trim()) return { ok: false, failure: `Missing ${label} path in input.path or target` };
  const raw = rawTarget.trim();
  const display = redactSensitiveText(raw);
  if (hasCrossPlatformPathEscape(raw)) return { ok: false, failure: `Path escape rejected for ${label}: ${display}` };
  if (hasVaultOrHoldoutSegment(raw)) return { ok: false, failure: `Vault or holdout path rejected for ${label}: ${display}` };

  const baseDir = path.resolve(cwdInput || process.cwd());
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) return { ok: false, failure: `Workspace directory does not exist for ${label}` };
  const realBaseDir = fs.realpathSync(baseDir);

  const resolved = path.resolve(baseDir, raw);
  const pre = checkConfinedPath(resolved, baseDir, label, display);
  if (!pre.ok) return pre;
  if (!fs.existsSync(resolved)) return { ok: false, failure: `${label} file not found: ${redactSensitiveText(pre.rel)}` };

  const realPath = fs.realpathSync(resolved);
  const post = checkConfinedPath(realPath, realBaseDir, label, display);
  if (!post.ok) return post;

  let fd: number | undefined;
  try {
    fd = fs.openSync(realPath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, failure: `Target ${label} path is not a regular file` };
    if (st.size > maxBytes) return { ok: false, failure: `${label} file exceeds size cap (${st.size} > ${maxBytes} bytes)` };
    const buf = Buffer.allocUnsafe(Math.min(st.size + 1, maxBytes + 1));
    let totalRead = 0;
    while (totalRead < buf.length) {
      const n = fs.readSync(fd, buf, totalRead, buf.length - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > maxBytes) return { ok: false, failure: `${label} file exceeds size cap (${totalRead} > ${maxBytes} bytes)` };
    let content = buf.subarray(0, totalRead).toString("utf8");
    if (content.startsWith("\uFEFF")) content = content.slice(1);
    return { ok: true, content, relPath: post.rel.replace(/\\/g, "/"), bytes: totalRead };
  } catch (err: unknown) {
    return { ok: false, failure: `Failed to read ${label} file: ${redactSensitiveText(errorMessage(err))}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(XML_ENTITY_RE, (match, hex?: string, dec?: string, named?: string) => {
    if (hex || dec) {
      const code = Number.parseInt((hex ?? dec)!, hex ? 16 : 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED_ENTITIES[(named ?? "").toLowerCase()] ?? match;
  });
}

function isValidViewBox(value: string): boolean {
  if (!VIEWBOX_RE.test(value)) return false;
  const parts = value.trim().split(/[\s,]+/).map(Number);
  return parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0;
}

function isAsciiWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function isNameChar(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 95 || c === 58 || c === 46;
}

function auditSvgDocument(source: string, expected: Record<string, unknown>) {
  const failures = new Set<string>();
  const foundIds = new Set<string>();
  const lower = asciiLower(source);
  const len = source.length;
  let firstTag: string | null = null;
  let foundSvgRoot = false;
  let hasViewBox = false;
  let rootAriaLabel = "";
  let rootAriaLabelledBy = "";
  let rootAriaHidden = false;
  let hasNonEmptyTitle = false;
  let graphicalElements = 0;
  let svgDepth = 0;
  let inRootTitle = false;
  let titleBuf = "";
  let i = 0;

  while (i < len) {
    const lt = source.indexOf("<", i);
    if (lt === -1) {
      if (inRootTitle) titleBuf += source.slice(i);
      break;
    }
    if (inRootTitle && lt > i) titleBuf += source.slice(i, lt);

    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end === -1) { failures.add("SVG contains unclosed XML comment"); break; }
      i = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end === -1) { failures.add("SVG contains unclosed CDATA section"); break; }
      if (inRootTitle) titleBuf += source.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      if (/^(?:doctype|entity)(?=[\s\[>]|$)/.test(lower.slice(lt + 2, lt + 12))) {
        failures.add("SVG contains forbidden <!DOCTYPE>/<!ENTITY> declaration (XXE guard)");
      }
      const end = source.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (source.charCodeAt(lt + 1) === 47) {
      let p = lt + 2;
      while (p < len && isAsciiWs(source.charCodeAt(p))) p++;
      const s = p;
      while (p < len && isNameChar(source.charCodeAt(p))) p++;
      const closeLocal = localTagName(source.slice(s, p));
      const gt = source.indexOf(">", p);
      i = gt === -1 ? len : gt + 1;
      if (inRootTitle && closeLocal === "title") {
        if (decodeXmlEntities(titleBuf).trim().length > 0) hasNonEmptyTitle = true;
        inRootTitle = false;
        titleBuf = "";
      }
      if (svgDepth > 0) svgDepth--;
      continue;
    }

    let p = lt + 1;
    const nameStart = p;
    while (p < len && isNameChar(source.charCodeAt(p))) p++;
    if (p === nameStart) { i = lt + 1; continue; }
    const local = localTagName(source.slice(nameStart, p));
    if (firstTag === null) firstTag = local;
    const isRootSvg = !foundSvgRoot && local === "svg";
    if (isRootSvg) foundSvgRoot = true;

    let selfClosing = false;
    while (p < len) {
      while (p < len && isAsciiWs(source.charCodeAt(p))) p++;
      if (p >= len) break;
      const ch = source.charCodeAt(p);
      if (ch === 62) { p++; break; }
      if (ch === 47 && source.charCodeAt(p + 1) === 62) { selfClosing = true; p += 2; break; }

      const attrStart = p;
      while (p < len && isNameChar(source.charCodeAt(p))) p++;
      if (p === attrStart) { p++; continue; }
      const attrLower = asciiLower(source.slice(attrStart, p));
      while (p < len && isAsciiWs(source.charCodeAt(p))) p++;

      let attrValue = "";
      if (p < len && source.charCodeAt(p) === 61) {
        p++;
        while (p < len && isAsciiWs(source.charCodeAt(p))) p++;
        if (p < len && (source.charCodeAt(p) === 34 || source.charCodeAt(p) === 39)) {
          const q = source.charCodeAt(p++);
          const endQ = source.indexOf(String.fromCharCode(q), p);
          attrValue = endQ === -1 ? source.slice(p) : source.slice(p, endQ);
          p = endQ === -1 ? len : endQ + 1;
        } else {
          const vs = p;
          while (p < len && !isAsciiWs(source.charCodeAt(p)) && source.charCodeAt(p) !== 62) {
            if (source.charCodeAt(p) === 47 && source.charCodeAt(p + 1) === 62) break;
            p++;
          }
          attrValue = source.slice(vs, p);
        }
      }

      const attrLocal = localTagName(attrLower);
      if (EVENT_HANDLER_RE.test(attrLower) || EVENT_HANDLER_RE.test(attrLocal)) {
        failures.add(`SVG contains forbidden inline event handler "${attrLower}"`);
      }
      if (attrLower === "href" || attrLower === "xlink:href" || attrLocal === "href" || attrLower === "src") {
        if (DANGEROUS_URL_RE.test(asciiLower(decodeXmlEntities(attrValue)).replace(/[\s\x00-\x1f\x7f]+/g, ""))) {
          failures.add(`SVG contains forbidden URL scheme in "${attrLower}"`);
        }
      } else if (attrLower === "from" || attrLower === "to" || attrLower === "values") {
        for (const part of attrLower === "values" ? attrValue.split(";") : [attrValue]) {
          if (DANGEROUS_URL_RE.test(asciiLower(decodeXmlEntities(part)).replace(/[\s\x00-\x1f\x7f]+/g, ""))) {
            failures.add(`SVG contains forbidden URL scheme in "${attrLower}"`);
            break;
          }
        }
      } else if (attrLower === "attributename" && EVENT_HANDLER_RE.test(asciiLower(attrValue.trim()))) {
        failures.add(`SVG contains forbidden animated event handler "${asciiLower(attrValue.trim())}"`);
      } else if (attrLower === "style" && STYLE_DANGEROUS_URL_RE.test(asciiLower(decodeXmlEntities(attrValue)))) {
        failures.add('SVG contains forbidden URL scheme in "style"');
      }

      if ((attrLower === "id" || attrLower === "xml:id") && attrValue.trim()) foundIds.add(attrValue.trim());
      if (isRootSvg) {
        if (attrLower === "viewbox") hasViewBox = isValidViewBox(attrValue);
        else if (attrLower === "aria-label") rootAriaLabel = decodeXmlEntities(attrValue).trim();
        else if (attrLower === "aria-labelledby") rootAriaLabelledBy = attrValue.trim();
        else if (attrLower === "aria-hidden") rootAriaHidden = asciiLower(attrValue.trim()) === "true";
      }
    }
    i = p;

    if (local === "script") {
      failures.add("SVG contains forbidden <script> element");
      if (!selfClosing) {
        let scan = i;
        let closed = false;
        while (scan < len) {
          const nc = source.indexOf("</", scan);
          if (nc === -1) break;
          let cp = nc + 2;
          while (cp < len && isAsciiWs(source.charCodeAt(cp))) cp++;
          const cs = cp;
          while (cp < len && isNameChar(source.charCodeAt(cp))) cp++;
          if (localTagName(source.slice(cs, cp)) === "script") {
            const gt = source.indexOf(">", cp);
            i = gt === -1 ? len : gt + 1;
            closed = true;
            break;
          }
          scan = nc + 2;
        }
        if (!closed) break;
      }
      continue;
    }

    if (isRootSvg && !selfClosing) svgDepth = 1;
    else if (svgDepth > 0) {
      if (GRAPHICAL_SVG_TAGS.has(local)) graphicalElements++;
      if (svgDepth === 1 && local === "title" && !selfClosing) { inRootTitle = true; titleBuf = ""; }
      if (!selfClosing) svgDepth++;
    }
  }

  if (!foundSvgRoot || firstTag !== "svg") failures.add("Document does not have a valid <svg> root element");
  if (expected.requireViewBox !== false && !hasViewBox) failures.add("SVG root element is missing a valid viewBox attribute");
  const hasAccessibleName = hasNonEmptyTitle || rootAriaLabel.length > 0 || rootAriaLabelledBy.length > 0;
  if (!rootAriaHidden && expected.requireAccessibleName !== false && !hasAccessibleName) {
    failures.add("SVG is missing an accessible name (<title>, aria-label, or aria-labelledby)");
  }
  if (typeof expected.minElements === "number" && Number.isFinite(expected.minElements) && graphicalElements < expected.minElements) {
    failures.add(`SVG has ${graphicalElements} graphical element(s), expected at least ${expected.minElements}`);
  }
  if (Array.isArray(expected.requiredIds)) {
    for (const rawId of expected.requiredIds) {
      if (typeof rawId === "string" && rawId.length > 0 && !foundIds.has(rawId)) {
        failures.add(`SVG missing required id "${redactSensitiveText(rawId)}"`);
      }
    }
  }
  return { failures: [...failures], hasViewBox, hasAccessibleName, ariaHidden: rootAriaHidden, graphicalElements, foundIds };
}

export const svgA11yOraclePlugin: OraclePlugin = {
  kind: "oracle",
  name: "builtin-svg-a11y",
  version: "1.0.0",
  invariantTypes: ["plugin_svg_a11y"],
  verify(invariant: Invariant, ctx: OracleContext): OracleInvariantOutcome {
    const rawTarget = typeof invariant.input?.path === "string" && invariant.input.path.trim() ? invariant.input.path : ctx.target;
    const file = readWorkspaceTextFile(rawTarget, ctx.cwd, MAX_SVG_BYTES, "SVG");
    if (!file.ok) return { status: "fail", score: 0, failures: [file.failure] };

    const audit = auditSvgDocument(file.content, isPlainObject(invariant.expected) ? invariant.expected : {});
    const candidateOutputHash = crypto.createHash("sha256").update(file.content, "utf8").digest("hex");
    return {
      status: audit.failures.length === 0 ? "pass" : "fail",
      score: audit.failures.length === 0 ? 1 : 0,
      failures: audit.failures,
      metrics: {
        path: file.relPath,
        bytes: file.bytes,
        hasViewBox: audit.hasViewBox,
        hasAccessibleName: audit.hasAccessibleName,
        ariaHidden: audit.ariaHidden,
        graphicalElements: audit.graphicalElements,
        idCount: audit.foundIds.size,
        candidateOutputHash
      }
    };
  }
};

function safeCloneJson(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((item) => safeCloneJson(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!FORBIDDEN_KEYS.has(key)) out[key] = safeCloneJson((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function redactJsonValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactSensitiveText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const safeKey = redactSensitiveText(key);
    if (!FORBIDDEN_KEYS.has(safeKey)) out[safeKey] = redactJsonValue((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function canonicalJson(value: unknown, depth = 0): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (depth >= MAX_DEPTH) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => !FORBIDDEN_KEYS.has(k) && obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k], depth + 1)}`).join(",")}}`;
  }
  return "null";
}

function tokenizeIgnorePath(expr: string): Array<string | number> | null {
  if (typeof expr !== "string" || !expr.startsWith("$") || expr.length < 2) return null;
  const tokens: Array<string | number> = [];
  let idx = 1;
  while (idx < expr.length) {
    JSON_PATH_TOKEN_RE.lastIndex = idx;
    const m = JSON_PATH_TOKEN_RE.exec(expr);
    if (!m || m.index !== idx) return null;
    const key = m[1] ?? m[3] ?? m[4];
    if (key !== undefined) {
      if (FORBIDDEN_KEYS.has(key)) return null;
      tokens.push(key);
    } else if (m[2] !== undefined) {
      tokens.push(m[2] === "*" ? "*" : Number(m[2]));
    }
    idx = JSON_PATH_TOKEN_RE.lastIndex;
  }
  return tokens.length > 0 ? tokens : null;
}

function deleteAtTokens(node: unknown, tokens: readonly (string | number)[], pos: number): void {
  if (node === null || typeof node !== "object" || pos >= tokens.length) return;
  const tok = tokens[pos];
  const isLeaf = pos === tokens.length - 1;
  if (tok === "*") {
    if (Array.isArray(node)) {
      if (isLeaf) node.length = 0;
      else node.forEach((item) => deleteAtTokens(item, tokens, pos + 1));
    } else {
      const rec = node as Record<string, unknown>;
      for (const k of Object.keys(rec)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (isLeaf) delete rec[k];
        else deleteAtTokens(rec[k], tokens, pos + 1);
      }
    }
    return;
  }
  if (typeof tok === "number") {
    if (!Array.isArray(node) || tok < 0 || tok >= node.length) return;
    if (isLeaf) node.splice(tok, 1);
    else deleteAtTokens(node[tok], tokens, pos + 1);
    return;
  }
  if (Array.isArray(node) || FORBIDDEN_KEYS.has(tok)) return;
  const rec = node as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(rec, tok)) return;
  if (isLeaf) delete rec[tok];
  else deleteAtTokens(rec[tok], tokens, pos + 1);
}

function stripIgnoredPaths(value: unknown, ignorePaths: readonly string[]): unknown {
  const cloned = safeCloneJson(value);
  for (const expr of ignorePaths) {
    const tokens = tokenizeIgnorePath(expr);
    if (tokens) deleteAtTokens(cloned, tokens, 0);
  }
  return cloned;
}

export const stateFileDiffOraclePlugin: OraclePlugin = {
  kind: "oracle",
  name: "builtin-state-file",
  version: "1.0.0",
  invariantTypes: ["plugin_state_file"],
  verify(invariant: Invariant, ctx: OracleContext): OracleInvariantOutcome {
    const rawTarget = typeof invariant.input?.path === "string" && invariant.input.path.trim() ? invariant.input.path : ctx.target;
    const file = readWorkspaceTextFile(rawTarget, ctx.cwd, MAX_STATE_FILE_BYTES, "state JSON");
    if (!file.ok) return { status: "fail", score: 0, failures: [file.failure] };

    let parsed: unknown;
    try {
      parsed = JSON.parse(file.content);
    } catch (err: unknown) {
      return {
        status: "fail",
        score: 0,
        failures: [`State file is not valid JSON: ${redactSensitiveText(errorMessage(err))}`],
        metrics: { path: file.relPath, bytes: file.bytes }
      };
    }

    const rawIgnore = invariant.input?.ignorePaths;
    const ignorePaths = Array.isArray(rawIgnore) ? rawIgnore.filter((p): p is string => typeof p === "string" && p.startsWith("$")) : [];
    const normalized = stripIgnoredPaths(parsed, ignorePaths);
    const expected = isPlainObject(invariant.expected) ? invariant.expected : {};
    const failures: string[] = [];
    const diff: Record<string, unknown> = {};

    if (expected.jsonSchema) {
      const errs = validateJsonSchema(normalized, expected.jsonSchema, "$");
      if (errs.length > 0) {
        errs.slice(0, 10).forEach((e) => failures.push(redactSensitiveText(`jsonSchema ${e.path}: ${e.message}`)));
        diff.jsonSchema = errs.map((e) => ({ path: redactSensitiveText(e.path), message: redactSensitiveText(e.message) }));
      }
    }

    if (expected.jsonSubset !== undefined) {
      const subsetDiff = diffJsonSubset(stripIgnoredPaths(expected.jsonSubset, ignorePaths), normalized, "$");
      if (subsetDiff.length > 0) {
        subsetDiff.slice(0, 10).forEach((e) =>
          failures.push(redactSensitiveText(`jsonSubset ${e.path}: expected ${JSON.stringify(e.expected)}, got ${JSON.stringify(e.actual)}`))
        );
        diff.jsonSubset = subsetDiff.map((e) => ({
          path: redactSensitiveText(e.path),
          expected: redactJsonValue(e.expected),
          actual: redactJsonValue(e.actual)
        }));
      }
    }

    if (Array.isArray(expected.jsonPaths)) {
      const pathDiffs: Array<Record<string, unknown>> = [];
      for (const a of expected.jsonPaths) {
        if (!a || typeof a.path !== "string") continue;
        const q = queryJsonPath(normalized, a.path);
        const hasEq = Object.prototype.hasOwnProperty.call(a, "equals");
        const expVal = hasEq ? a.equals : a.matches;
        if (!q.found) {
          failures.push(redactSensitiveText(`jsonPath ${a.path}: not found`));
          pathDiffs.push({ path: redactSensitiveText(a.path), expected: redactJsonValue(expVal), actual: undefined });
          continue;
        }
        let ok = true;
        if (hasEq) ok = canonicalJson(q.value) === canonicalJson(a.equals);
        else if (Object.prototype.hasOwnProperty.call(a, "matches")) {
          try { ok = new RegExp(safeString(a.matches)).test(safeString(q.value)); } catch (err: unknown) {
            const msg = redactSensitiveText(errorMessage(err));
            failures.push(redactSensitiveText(`jsonPath ${a.path}: invalid regex ${safeString(a.matches)}: ${msg}`));
            pathDiffs.push({ path: redactSensitiveText(a.path), expected: redactJsonValue(a.matches), actual: redactJsonValue(q.value), error: msg });
            continue;
          }
        }
        if (!ok) {
          failures.push(redactSensitiveText(`jsonPath ${a.path}: expected ${JSON.stringify(expVal)}, got ${JSON.stringify(q.value)}`));
          pathDiffs.push({ path: redactSensitiveText(a.path), expected: redactJsonValue(expVal), actual: redactJsonValue(q.value) });
        }
      }
      if (pathDiffs.length > 0) diff.jsonPaths = pathDiffs;
    }

    const candidateOutputHash = crypto.createHash("sha256").update(canonicalJson(normalized), "utf8").digest("hex");
    return {
      status: failures.length === 0 ? "pass" : "fail",
      score: failures.length === 0 ? 1 : 0,
      failures,
      ...(Object.keys(diff).length > 0 ? { diff } : {}),
      metrics: { path: file.relPath, bytes: file.bytes, ignoredPaths: ignorePaths.length, candidateOutputHash }
    };
  }
};

function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isHoldoutResult(item: InvariantResult): boolean {
  const raw = item as unknown as Record<string, unknown>;
  return item.metrics?.redacted === true || item.metrics?.holdout === true || raw.holdout === true;
}

function safeHoldoutFailureMessage(item: InvariantResult): string {
  const raw = item as unknown as Record<string, unknown>;
  const candidates: string[] = [];
  if (typeof raw.holdoutHint === "string" && raw.holdoutHint.trim()) candidates.push(raw.holdoutHint);
  if (item.metrics?.redacted === true && Array.isArray(item.failures) && typeof item.failures[0] === "string" && item.failures[0].trim()) {
    candidates.push(item.failures[0]);
  }
  for (const rawCandidate of candidates) {
    if (VAULT_MARKER_RE.test(rawCandidate)) continue;
    const clean = redactSensitiveText(rawCandidate).replace(/\s+/g, " ").trim();
    if (clean && !clean.includes("[REDACTED_VAULT]")) return clean;
  }
  return DEFAULT_HOLDOUT_FAIL_MSG;
}

export const ndjsonSummaryReporterPlugin: ReporterPlugin = {
  kind: "reporter",
  name: "builtin-ndjson-summary",
  version: "1.0.0",
  format: "ndjson-summary",
  render(report: ParityReport): string {
    const header: Record<string, unknown> = {
      kind: "summary",
      schemaVersion: redactSensitiveText(safeString(report.schemaVersion ?? "0.2.0")),
      timestamp: redactSensitiveText(safeString(report.timestamp)),
      gate: {
        passed: Boolean(report.gate?.passed),
        status: report.gate?.status ?? "incomplete",
        exitCode: finiteNum(report.gate?.exitCode, 0),
        reasons: Array.isArray(report.gate?.reasons) ? report.gate.reasons.map((r) => redactSensitiveText(safeString(r))) : []
      },
      passed: finiteNum(report.passed, 0),
      total: finiteNum(report.total, 0),
      parity: finiteNum(report.parity, 0),
      compositeScore: finiteNum(report.compositeScore, 0),
      hard: {
        passed: finiteNum(report.hard?.passed, 0), failed: finiteNum(report.hard?.failed, 0),
        skipped: finiteNum(report.hard?.skipped, 0), evaluated: finiteNum(report.hard?.evaluated, 0),
        total: finiteNum(report.hard?.total, 0), parity: finiteNum(report.hard?.parity, 0)
      },
      soft: {
        passed: finiteNum(report.soft?.passed, 0), warned: finiteNum(report.soft?.warned, 0),
        failed: finiteNum(report.soft?.failed, 0), skipped: finiteNum(report.soft?.skipped, 0),
        evaluated: finiteNum(report.soft?.evaluated, 0), total: finiteNum(report.soft?.total, 0),
        meanScore: finiteNum(report.soft?.meanScore, 0), parity: finiteNum(report.soft?.parity, 0)
      },
      nextAction: report.nextAction ?? "none",
      ...(report.antiCheat
        ? {
            antiCheat: {
              status: report.antiCheat.status,
              reasons: Array.isArray(report.antiCheat.reasons) ? report.antiCheat.reasons.map((r) => redactSensitiveText(safeString(r))) : []
            }
          }
        : {})
    };

    const lines = [JSON.stringify(header)];
    for (const item of Array.isArray(report.results) ? report.results : []) {
      const holdout = isHoldoutResult(item);
      const record: Record<string, unknown> = {
        kind: "invariant",
        id: redactSensitiveText(safeString(item.id)),
        type: redactSensitiveText(safeString(item.type)),
        severity: item.severity,
        status: item.status,
        score: finiteNum(item.score, 0),
        ...(typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? { durationMs: item.durationMs } : {}),
        redacted: holdout,
        failures: holdout
          ? (item.status === "fail" || item.status === "error" ? [safeHoldoutFailureMessage(item)] : [])
          : (Array.isArray(item.failures) ? item.failures.map((f) => redactSensitiveText(safeString(f))) : [])
      };
      if (holdout) {
        if (item.status === "skipped") record.reason = DEFAULT_HOLDOUT_SKIP_MSG;
      } else {
        if (typeof item.reason === "string" && item.reason.trim()) record.reason = redactSensitiveText(item.reason);
        if (typeof item.diagnostic?.code === "string" && item.diagnostic.code) record.diagnosticCode = redactSensitiveText(item.diagnostic.code);
      }
      lines.push(JSON.stringify(record));
    }
    return lines.join("\n");
  }
};

/** Returns a fresh PluginRegistry pre-loaded with all 3 built-in reference plugins. */
export function createDefaultPluginRegistry(): PluginRegistry {
  const registry = new PluginRegistry();
  registry.register(svgA11yOraclePlugin);
  registry.register(stateFileDiffOraclePlugin);
  registry.register(ndjsonSummaryReporterPlugin);
  return registry;
}
