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
  asciiLower,
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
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
const MAX_JSON_NODES = 100_000;
const MAX_REDACT_NODES = 4096;

const GRAPHICAL_SVG_TAGS: ReadonlySet<string> = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "g"]);
const FORBIDDEN_SVG_ELEMENTS: ReadonlySet<string> = new Set([
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "handler",
  "listener"
]);
const URL_BEARING_ATTRS: ReadonlySet<string> = new Set([
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
  "data",
  "poster"
]);
const ANIM_VALUE_ATTRS: ReadonlySet<string> = new Set(["from", "to", "by", "values"]);
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  colon: ":", tab: "\t", newline: "\n", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'"
};
const EVENT_HANDLER_RE = /^on[a-z]+$/;
const VIEWBOX_RE = /^\s*-?(?:\d+\.?\d*|\.\d+)(?:[\s,]+-?(?:\d+\.?\d*|\.\d+)){3}\s*$/;
const DANGEROUS_URL_RE =
  /^(?:javascript:|vbscript:|data:(?:text\/html|application\/xhtml|image\/svg|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript|text\/xml|application\/xml))/;
const STYLE_DANGEROUS_COMPACT_RE =
  /url\(['"]?(?:javascript:|vbscript:|data:(?:text\/html|application\/xhtml|image\/svg|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript|text\/xml|application\/xml))|@import['"(]?(?:url\()?['"]?(?:javascript:|vbscript:|data:)|expression\(|-moz-binding:|behavior:/;
const CSS_HEX_ESCAPE_RE = /\\([0-9a-fA-F]{1,6})[\t\r\n\f ]?/g;
const JSON_PATH_TOKEN_RE = /\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(\*|\d+)\]|\[(?:"([^"]*)"|'([^']*)')\]/g;
const SENSITIVE_FIELD_KEY_RE =
  /^(?:authorization|proxy-authorization|set-cookie|cookie|x-[a-z0-9-]{0,24}(?:key|token|secret|auth)|(?:[a-z0-9_-]*[_-])?(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|credential|auth[_-]?token))$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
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

function localTagName(rawName: string): string {
  const lower = asciiLower(rawName);
  const colon = lower.lastIndexOf(":");
  return colon >= 0 ? lower.slice(colon + 1) : lower;
}

function hasUnsafeRelativeSegment(relPath: string): boolean {
  for (const seg of relPath.split(/[/\\]+/)) {
    if (!seg || seg === "." || seg === "..") continue;
    if (seg.includes(":")) return true;
    if (seg.endsWith(".") || seg.endsWith(" ")) return true;
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) return true;
  }
  return false;
}

function checkConfinedPath(candidate: string, baseDir: string, label: string, display: string): { ok: true; rel: string } | { ok: false; failure: string } {
  if (!isPathWithinDir(candidate, baseDir, { allowEqual: false })) return { ok: false, failure: `Path escapes workspace directory: ${display}` };
  if (hasVaultOrHoldoutSegment(candidate) || isInsideVaultDirectory(candidate)) return { ok: false, failure: `Vault path rejected for ${label}: ${display}` };
  const rel = path.relative(baseDir, candidate);
  if (hasUnsafeRelativeSegment(rel)) return { ok: false, failure: `Unsafe path segment rejected for ${label}: ${display}` };
  if (isSecretRelativePath(rel)) return { ok: false, failure: `Secret file path rejected for ${label}: ${display}` };
  return { ok: true, rel };
}

function readWorkspaceTextFile(rawTarget: unknown, cwdInput: string | undefined, maxBytes: number, label: string): WorkspaceFileResult {
  if (typeof rawTarget !== "string" || !rawTarget.trim()) return { ok: false, failure: `Missing ${label} path in input.path or target` };
  if (cwdInput !== undefined && (typeof cwdInput !== "string" || !cwdInput.trim() || UNSAFE_CONTROL_RE.test(cwdInput))) {
    return { ok: false, failure: `Invalid workspace directory for ${label}` };
  }
  const display = redactSensitiveText(rawTarget.trim());
  if (hasCrossPlatformPathEscape(rawTarget)) return { ok: false, failure: `Path escape rejected for ${label}: ${display}` };
  const raw = rawTarget.trim();
  if (hasVaultOrHoldoutSegment(raw)) return { ok: false, failure: `Vault or holdout path rejected for ${label}: ${display}` };

  const baseDir = path.resolve(cwdInput || process.cwd());
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) return { ok: false, failure: `Workspace directory does not exist for ${label}` };
  const realBaseDir = fs.realpathSync(baseDir);

  const resolved = path.resolve(baseDir, raw);
  const pre = checkConfinedPath(resolved, baseDir, label, display);
  if (!pre.ok) return pre;

  // Reject dangling symlinks escaping workspace or targeting vault/secret files before existsSync.
  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      const linkTarget = path.resolve(path.dirname(resolved), fs.readlinkSync(resolved));
      const linkCheck = checkConfinedPath(linkTarget, baseDir, label, display);
      if (!linkCheck.ok) return linkCheck;
    }
  } catch {
    // Missing path handled below
  }

  if (!fs.existsSync(resolved)) return { ok: false, failure: `${label} file not found: ${redactSensitiveText(pre.rel)}` };

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolved);
  } catch (err: unknown) {
    return { ok: false, failure: `Failed to resolve ${label} file: ${redactSensitiveText(errorMessage(err))}` };
  }
  const post = checkConfinedPath(realPath, realBaseDir, label, display);
  if (!post.ok) return post;

  try {
    if (!fs.statSync(realPath).isFile()) return { ok: false, failure: `Target ${label} path is not a regular file` };
  } catch (err: unknown) {
    return { ok: false, failure: `Failed to stat ${label} file: ${redactSensitiveText(errorMessage(err))}` };
  }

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
  const firstAmp = raw.indexOf("&");
  if (firstAmp === -1) return raw;
  const len = raw.length;
  const parts: string[] = [];
  let cursor = 0;
  let amp = firstAmp;
  while (amp !== -1) {
    let end = -1;
    let decoded: string | null = null;
    const c1 = raw.charCodeAt(amp + 1);
    if (c1 === 35) {
      // Numeric character reference: &#xHEX;? or &#DEC;? (supports arbitrary zero-padding and optional ;)
      const c2 = raw.charCodeAt(amp + 2);
      const isHex = c2 === 120 || c2 === 88;
      let p = isHex ? amp + 3 : amp + 2;
      const digitsStart = p;
      let code = 0;
      let overflow = false;
      while (p < len) {
        const ch = raw.charCodeAt(p);
        let digit = -1;
        if (ch >= 48 && ch <= 57) digit = ch - 48;
        else if (isHex && ch >= 65 && ch <= 70) digit = ch - 55;
        else if (isHex && ch >= 97 && ch <= 102) digit = ch - 87;
        else break;
        if (!overflow) {
          code = code * (isHex ? 16 : 10) + digit;
          if (code > 0x10ffff) overflow = true;
        }
        p++;
      }
      if (p > digitsStart) {
        end = p < len && raw.charCodeAt(p) === 59 ? p + 1 : p;
        decoded = !overflow && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
    } else if ((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122)) {
      // Named entity (max supported name length is 7: "newline")
      const maxEnd = Math.min(len, amp + 9);
      let p = amp + 1;
      while (p < maxEnd) {
        const ch = raw.charCodeAt(p);
        if (ch === 59) {
          const named = NAMED_ENTITIES[raw.slice(amp + 1, p).toLowerCase()];
          if (named !== undefined) {
            decoded = named;
            end = p + 1;
          }
          break;
        }
        if (!((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) break;
        p++;
      }
    }
    if (decoded !== null && end !== -1) {
      if (amp > cursor) parts.push(raw.slice(cursor, amp));
      if (decoded.length > 0) parts.push(decoded);
      cursor = end;
      amp = raw.indexOf("&", cursor);
    } else {
      amp = raw.indexOf("&", amp + 1);
    }
  }
  if (cursor === 0) return raw;
  if (cursor < len) parts.push(raw.slice(cursor));
  return parts.join("");
}

function stripCssComments(css: string): string {
  if (!css.includes("/*")) return css;
  let out = "";
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf("/*", cursor);
    if (start === -1) {
      out += css.slice(cursor);
      break;
    }
    out += css.slice(cursor, start);
    const end = css.indexOf("*/", start + 2);
    if (end === -1) break;
    cursor = end + 2;
  }
  return out;
}

function hasDangerousCss(rawCss: string): boolean {
  if (!rawCss) return false;
  let css = decodeXmlEntities(rawCss);
  css = stripCssComments(css);
  if (css.includes("\\")) {
    css = css.replace(CSS_HEX_ESCAPE_RE, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
    css = css.replace(/\\/g, "");
  }
  // eslint-disable-next-line no-control-regex
  const compact = css.replace(/[\s\x00-\x1f\x7f]+/g, "").toLowerCase();
  return STYLE_DANGEROUS_COMPACT_RE.test(compact);
}

function isDangerousUrl(rawValue: string): boolean {
  // eslint-disable-next-line no-control-regex
  const compact = decodeXmlEntities(rawValue).replace(/[\s\x00-\x1f\x7f]+/g, "").toLowerCase();
  return DANGEROUS_URL_RE.test(compact);
}

function isValidViewBox(value: string): boolean {
  if (value.length > 256 || !VIEWBOX_RE.test(value)) return false;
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
      const piHead = source.slice(lt + 2, end === -1 ? Math.min(len, lt + 32) : Math.min(end, lt + 32)).trimStart().toLowerCase();
      if (/^xml-stylesheet(?=[\s]|$)/.test(piHead)) {
        failures.add("SVG contains forbidden <?xml-stylesheet?> processing instruction");
      }
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      const declHead = source.slice(lt + 2, Math.min(len, lt + 24)).trimStart().toLowerCase();
      if (/^(?:doctype|entity)(?=[\s\[>]|$)/.test(declHead)) {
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
      const attrEnd = p;
      const attrLen = attrEnd - attrStart;
      while (p < len && isAsciiWs(source.charCodeAt(p))) p++;

      let hasValue = false;
      let valStart = p;
      let valEnd = p;
      if (p < len && source.charCodeAt(p) === 61) {
        hasValue = true;
        p++;
        while (p < len && isAsciiWs(source.charCodeAt(p))) p++;
        if (p < len && (source.charCodeAt(p) === 34 || source.charCodeAt(p) === 39)) {
          const quoteChar = source.charCodeAt(p++) === 34 ? '"' : "'";
          const endQ = source.indexOf(quoteChar, p);
          valStart = p;
          valEnd = endQ === -1 ? len : endQ;
          p = endQ === -1 ? len : endQ + 1;
        } else {
          valStart = p;
          while (p < len && !isAsciiWs(source.charCodeAt(p)) && source.charCodeAt(p) !== 62) {
            if (source.charCodeAt(p) === 47 && source.charCodeAt(p + 1) === 62) break;
            p++;
          }
          valEnd = p;
        }
      }

      // Fast path: 1-char attributes (e.g. d, x, y, r) cannot be id/on*/href/src/style/viewBox/aria-*,
      // and valueless attributes can only matter if they look like on*, srcdoc, or namespaced.
      if (attrLen < 2) continue;
      if (!hasValue) {
        if (attrLen < 3) continue;
        const c0 = source.charCodeAt(attrStart) | 32;
        const c1 = source.charCodeAt(attrStart + 1) | 32;
        const maybeEvent = c0 === 111 && c1 === 110;
        const maybeSrcdoc = attrLen === 6 && c0 === 115 && c1 === 114;
        if (!maybeEvent && !maybeSrcdoc) {
          let hasColon = false;
          for (let k = attrStart; k < attrEnd; k++) {
            if (source.charCodeAt(k) === 58) {
              hasColon = true;
              break;
            }
          }
          if (!hasColon) continue;
        }
      }

      const attrLower = asciiLower(source.slice(attrStart, attrEnd));
      const attrValue = hasValue ? source.slice(valStart, valEnd) : "";

      const hasColon = attrLower.includes(":");
      const attrLocal = hasColon ? attrLower.slice(attrLower.lastIndexOf(":") + 1) : attrLower;
      if (
        (attrLocal.charCodeAt(0) === 111 && attrLocal.charCodeAt(1) === 110 && EVENT_HANDLER_RE.test(attrLocal)) ||
        (hasColon && attrLower.charCodeAt(0) === 111 && attrLower.charCodeAt(1) === 110 && EVENT_HANDLER_RE.test(attrLower))
      ) {
        failures.add(`SVG contains forbidden inline event handler "${attrLower}"`);
      }
      if (attrLocal === "srcdoc") {
        failures.add('SVG contains forbidden "srcdoc" attribute');
      } else if (URL_BEARING_ATTRS.has(attrLocal)) {
        if (isDangerousUrl(attrValue)) {
          failures.add(`SVG contains forbidden URL scheme in "${attrLower}"`);
        }
      } else if (ANIM_VALUE_ATTRS.has(attrLower)) {
        const decodedVal = decodeXmlEntities(attrValue);
        const candidates = attrLower === "values" ? decodedVal.split(";") : [decodedVal];
        if (attrLower === "values" && attrValue.includes(";")) {
          for (const rawPart of attrValue.split(";")) candidates.push(decodeXmlEntities(rawPart));
        }
        for (const part of candidates) {
          // eslint-disable-next-line no-control-regex
          if (DANGEROUS_URL_RE.test(part.replace(/[\s\x00-\x1f\x7f]+/g, "").toLowerCase())) {
            failures.add(`SVG contains forbidden URL scheme in "${attrLower}"`);
            break;
          }
        }
      } else if (attrLower === "attributename") {
        // eslint-disable-next-line no-control-regex
        const decodedAnimAttr = decodeXmlEntities(attrValue).replace(/[\s\x00-\x1f\x7f]+/g, "").toLowerCase();
        if (EVENT_HANDLER_RE.test(decodedAnimAttr) || EVENT_HANDLER_RE.test(localTagName(decodedAnimAttr))) {
          failures.add(`SVG contains forbidden animated event handler "${decodedAnimAttr}"`);
        }
      } else if (attrLower === "style" && hasDangerousCss(attrValue)) {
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

    if (local === "style" && !selfClosing) {
      const styleStart = i;
      let scan = i;
      let closed = false;
      let styleEnd = len;
      while (scan < len) {
        const nc = source.indexOf("</", scan);
        if (nc === -1) break;
        let cp = nc + 2;
        while (cp < len && isAsciiWs(source.charCodeAt(cp))) cp++;
        const cs = cp;
        while (cp < len && isNameChar(source.charCodeAt(cp))) cp++;
        if (localTagName(source.slice(cs, cp)) === "style") {
          styleEnd = nc;
          const gt = source.indexOf(">", cp);
          i = gt === -1 ? len : gt + 1;
          closed = true;
          break;
        }
        scan = nc + 2;
      }
      if (hasDangerousCss(source.slice(styleStart, styleEnd))) {
        failures.add("SVG contains forbidden URL scheme in <style>");
      }
      if (!closed) break;
      continue;
    }

    if (FORBIDDEN_SVG_ELEMENTS.has(local)) {
      failures.add(`SVG contains forbidden <${local === "foreignobject" ? "foreignObject" : local}> element`);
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

function safeJsonStringify(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s !== undefined ? s : "undefined";
  } catch {
    return safeString(value);
  }
}

function safeCloneJson(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  budget: { remaining: number } = { remaining: MAX_JSON_NODES }
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH || budget.remaining <= 0) return null;
  if (seen.has(value)) return null;
  budget.remaining--;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const outArr: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (budget.remaining <= 0) break;
        outArr.push(safeCloneJson(value[i], depth + 1, seen, budget));
      }
      return outArr;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (budget.remaining <= 0) break;
      if (!isForbiddenObjectKey(key)) {
        Object.defineProperty(out, key, {
          value: safeCloneJson((value as Record<string, unknown>)[key], depth + 1, seen, budget),
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactJsonValue(
  value: unknown,
  depth = 0,
  forceRedactString = false,
  seen: WeakSet<object> = new WeakSet<object>(),
  budget: { remaining: number } = { remaining: MAX_REDACT_NODES },
  cache: Map<string, string> = new Map<string, string>()
): unknown {
  if (budget.remaining <= 0) return "[Truncated]";
  budget.remaining--;
  if (typeof value === "string") {
    if (forceRedactString && value.length > 0) return "[REDACTED]";
    const cached = cache.get(value);
    if (cached !== undefined) return cached;
    const redacted = redactSensitiveText(value);
    if (cache.size < MAX_REDACT_NODES) cache.set(value, redacted);
    return redacted;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const outArr: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (budget.remaining <= 0) {
          outArr.push("[Truncated]");
          break;
        }
        outArr.push(redactJsonValue(value[i], depth + 1, forceRedactString, seen, budget, cache));
      }
      return outArr;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (budget.remaining <= 0) {
        Object.defineProperty(out, "_truncated", { value: true, enumerable: true, writable: true, configurable: true });
        break;
      }
      if (isForbiddenObjectKey(key)) continue;
      let safeKey = cache.get(key);
      if (safeKey === undefined) {
        safeKey = redactSensitiveText(key);
        if (cache.size < MAX_REDACT_NODES) cache.set(key, safeKey);
      }
      if (isForbiddenObjectKey(safeKey)) continue;
      const sensitive = forceRedactString || SENSITIVE_FIELD_KEY_RE.test(key);
      Object.defineProperty(out, safeKey, {
        value: redactJsonValue((value as Record<string, unknown>)[key], depth + 1, sensitive, seen, budget, cache),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function canonicalJson(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  budget: { remaining: number } = { remaining: MAX_JSON_NODES }
): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (depth >= MAX_DEPTH || budget.remaining <= 0) return "null";
  if (typeof value === "object") {
    if (seen.has(value)) return '"[Circular]"';
    budget.remaining--;
    seen.add(value);
    try {
      if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1, seen, budget)).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => !isForbiddenObjectKey(k) && obj[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k], depth + 1, seen, budget)}`).join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }
  return "null";
}

function hasForbiddenJsonPathSegment(expr: string): boolean {
  if (typeof expr !== "string" || !expr.startsWith("$")) return false;
  let idx = 1;
  while (idx < expr.length) {
    JSON_PATH_TOKEN_RE.lastIndex = idx;
    const m = JSON_PATH_TOKEN_RE.exec(expr);
    if (!m || m.index !== idx) {
      // Check raw substring fallback for prototype keys in non-standard path syntax
      return /\b(?:__proto__|constructor|prototype)\b/.test(expr);
    }
    const key = m[1] ?? m[3] ?? m[4];
    if (key !== undefined && isForbiddenObjectKey(key)) return true;
    idx = JSON_PATH_TOKEN_RE.lastIndex;
  }
  return false;
}

function isSensitiveJsonPath(expr: string): boolean {
  if (typeof expr !== "string" || !expr.startsWith("$")) return false;
  let lastKey: string | undefined;
  let idx = 1;
  while (idx < expr.length) {
    JSON_PATH_TOKEN_RE.lastIndex = idx;
    const m = JSON_PATH_TOKEN_RE.exec(expr);
    if (!m || m.index !== idx) break;
    const key = m[1] ?? m[3] ?? m[4];
    if (key !== undefined) lastKey = key;
    idx = JSON_PATH_TOKEN_RE.lastIndex;
  }
  return lastKey !== undefined && SENSITIVE_FIELD_KEY_RE.test(lastKey);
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
      if (isForbiddenObjectKey(key)) return null;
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
        if (isForbiddenObjectKey(k)) continue;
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
  if (Array.isArray(node) || isForbiddenObjectKey(tok)) return;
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
        const redactedDiffs = subsetDiff.map((e) => {
          const sensitive = isSensitiveJsonPath(e.path);
          return {
            path: redactSensitiveText(e.path),
            expected: redactJsonValue(e.expected, 0, sensitive),
            actual: redactJsonValue(e.actual, 0, sensitive)
          };
        });
        redactedDiffs.slice(0, 10).forEach((e) =>
          failures.push(redactSensitiveText(`jsonSubset ${e.path}: expected ${safeJsonStringify(e.expected)}, got ${safeJsonStringify(e.actual)}`))
        );
        diff.jsonSubset = redactedDiffs;
      }
    }

    if (Array.isArray(expected.jsonPaths)) {
      const pathDiffs: Array<Record<string, unknown>> = [];
      for (const a of expected.jsonPaths) {
        if (!a || typeof a.path !== "string") continue;
        const safePath = redactSensitiveText(a.path);
        const sensitive = isSensitiveJsonPath(a.path);
        const hasEq = Object.prototype.hasOwnProperty.call(a, "equals");
        const expVal = hasEq ? a.equals : a.matches;
        if (hasForbiddenJsonPathSegment(a.path)) {
          failures.push(`jsonPath ${safePath}: forbidden prototype segment`);
          pathDiffs.push({ path: safePath, expected: redactJsonValue(expVal, 0, sensitive), actual: undefined });
          continue;
        }
        const q = queryJsonPath(normalized, a.path);
        if (!q.found) {
          failures.push(`jsonPath ${safePath}: not found`);
          pathDiffs.push({ path: safePath, expected: redactJsonValue(expVal, 0, sensitive), actual: undefined });
          continue;
        }
        const safeExpected = redactJsonValue(expVal, 0, sensitive);
        const safeActual = redactJsonValue(q.value, 0, sensitive);
        let ok = true;
        if (hasEq) ok = canonicalJson(q.value) === canonicalJson(a.equals);
        else if (Object.prototype.hasOwnProperty.call(a, "matches")) {
          if (typeof a.matches !== "string") {
            const msg = "matches must be a regex string";
            failures.push(`jsonPath ${safePath}: ${msg}`);
            pathDiffs.push({ path: safePath, expected: safeExpected, actual: safeActual, error: msg });
            continue;
          }
          try { ok = new RegExp(a.matches).test(safeString(q.value)); } catch (err: unknown) {
            const msg = redactSensitiveText(errorMessage(err));
            failures.push(redactSensitiveText(`jsonPath ${safePath}: invalid regex ${safeString(safeExpected)}: ${msg}`));
            pathDiffs.push({ path: safePath, expected: safeExpected, actual: safeActual, error: msg });
            continue;
          }
        }
        if (!ok) {
          failures.push(redactSensitiveText(`jsonPath ${safePath}: expected ${safeJsonStringify(safeExpected)}, got ${safeJsonStringify(safeActual)}`));
          pathDiffs.push({ path: safePath, expected: safeExpected, actual: safeActual });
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
      metrics: { path: redactSensitiveText(file.relPath), bytes: file.bytes, ignoredPaths: ignorePaths.length, candidateOutputHash }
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
    const safeReport = isPlainObject(report) ? report : ({} as ParityReport);
    const header: Record<string, unknown> = {
      kind: "summary",
      schemaVersion: redactSensitiveText(safeString(safeReport.schemaVersion ?? "0.2.0")),
      timestamp: redactSensitiveText(safeString(safeReport.timestamp)),
      gate: {
        passed: Boolean(safeReport.gate?.passed),
        status: redactSensitiveText(safeString(safeReport.gate?.status ?? "incomplete")),
        exitCode: finiteNum(safeReport.gate?.exitCode, 0),
        reasons: Array.isArray(safeReport.gate?.reasons) ? safeReport.gate.reasons.map((r) => redactSensitiveText(safeString(r))) : []
      },
      passed: finiteNum(safeReport.passed, 0),
      total: finiteNum(safeReport.total, 0),
      parity: finiteNum(safeReport.parity, 0),
      compositeScore: finiteNum(safeReport.compositeScore, 0),
      hard: {
        passed: finiteNum(safeReport.hard?.passed, 0), failed: finiteNum(safeReport.hard?.failed, 0),
        skipped: finiteNum(safeReport.hard?.skipped, 0), evaluated: finiteNum(safeReport.hard?.evaluated, 0),
        total: finiteNum(safeReport.hard?.total, 0), parity: finiteNum(safeReport.hard?.parity, 0)
      },
      soft: {
        passed: finiteNum(safeReport.soft?.passed, 0), warned: finiteNum(safeReport.soft?.warned, 0),
        failed: finiteNum(safeReport.soft?.failed, 0), skipped: finiteNum(safeReport.soft?.skipped, 0),
        evaluated: finiteNum(safeReport.soft?.evaluated, 0), total: finiteNum(safeReport.soft?.total, 0),
        meanScore: finiteNum(safeReport.soft?.meanScore, 0), parity: finiteNum(safeReport.soft?.parity, 0)
      },
      nextAction: redactSensitiveText(safeString(safeReport.nextAction ?? "none")),
      ...(safeReport.antiCheat
        ? {
            antiCheat: {
              status: redactSensitiveText(safeString(safeReport.antiCheat.status)),
              reasons: Array.isArray(safeReport.antiCheat.reasons) ? safeReport.antiCheat.reasons.map((r) => redactSensitiveText(safeString(r))) : []
            }
          }
        : {})
    };

    const lines = [JSON.stringify(header)];
    for (const item of Array.isArray(safeReport.results) ? safeReport.results : []) {
      if (!isPlainObject(item)) continue;
      const holdout = isHoldoutResult(item);
      const record: Record<string, unknown> = {
        kind: "invariant",
        id: redactSensitiveText(safeString(item.id)),
        type: redactSensitiveText(safeString(item.type)),
        severity: redactSensitiveText(safeString(item.severity)),
        status: redactSensitiveText(safeString(item.status)),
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
