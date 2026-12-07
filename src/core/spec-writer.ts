import path from "node:path";
import { resolveWorkspace, writeTextFileAtomically } from "./store.js";
import {
  defineOwnProp,
  isForbiddenObjectKey,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactDeepValue,
  redactSensitiveText
} from "./security.js";
import type {
  BBox,
  ContractFixtures,
  ContractSlice,
  ContractV02,
  FsEffectEntry,
  ImageDimensionsExpected,
  Invariant,
  JsonPathAssertion,
  WebBoundingBox,
  WebDomAssertion,
  WebInteractiveLandmark,
  WebLandmark,
  WebNetworkExpectation
} from "./types.js";

export const MAX_GOLDEN_CHARS = 4096;

export interface WriteSpecOptions {
  contract: ContractV02;
  holdoutCount?: number;
  outPath?: string;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function truncateText(text: string, maxChars = MAX_GOLDEN_CHARS): string {
  const normalized = normalizeNewlines(text);
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n... [truncated]`;
}

function escapeFence(text: string): string {
  // Space out runs of 3+ backticks so neither ``` nor longer runs (e.g. `````) leave an unescaped closing fence.
  return text.replace(/`{3,}/g, (match) => match.split("").join(" "));
}

function escapeTableCell(text: string): string {
  return escapeFence(normalizeNewlines(text)).replace(/\n/g, " ").replace(/\|/g, "\\|");
}

function inlineCode(text: string): string {
  const safe = escapeFence(normalizeNewlines(text))
    .replace(/\n/g, "\\n")
    .replace(/`{2,}/g, (match) => match.split("").join(" "));
  if (!safe.includes("`")) {
    return `\`${safe}\``;
  }
  return safe.startsWith("`") || safe.endsWith("`") ? `\`\` ${safe} \`\`` : `\`\`${safe}\`\``;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(record, key);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      defineOwnProp(sorted, key, sortKeysDeep(desc.value));
    }
    return sorted;
  }
  return value;
}

function stableJson(value: unknown, space = 2): string {
  return JSON.stringify(sortKeysDeep(value), null, space) ?? "null";
}

function renderCodeBlock(text: string, lang = "text", maxChars = MAX_GOLDEN_CHARS): string {
  const body = escapeFence(truncateText(text, maxChars));
  return `\`\`\`${lang}\n${body}\n\`\`\``;
}

function renderJsonBlock(value: unknown, truncate = false): string {
  const raw = stableJson(value, 2);
  const content = truncate ? truncateText(raw, MAX_GOLDEN_CHARS) : normalizeNewlines(raw);
  return `\`\`\`json\n${escapeFence(content)}\n\`\`\``;
}

function formatNumberOrArray(value: number | number[]): string {
  return Array.isArray(value) ? value.map((item) => `\`${item}\``).join(" or ") : `\`${value}\``;
}

function formatBBox(bbox: BBox): string {
  return `{ x: ${bbox.x}, y: ${bbox.y}, w: ${bbox.w}, h: ${bbox.h} }`;
}

function hasNonEmptyRecord(record: Record<string, unknown> | undefined): boolean {
  if (!record || typeof record !== "object") {
    return false;
  }
  return Object.keys(record).some((key) => record[key] !== undefined);
}

const MAX_PLUGIN_SPEC_DEPTH = 16;
const UI_VARS_TEMPLATE_RE = /^\{\{\s*vars\.[A-Za-z0-9_.-]+\s*\}\}$/;
const WORKFLOW_TEMPLATE_PART_RE = /\{\{\s*(?:vars|steps|callback)\.[^{}\r\n]{1,128}\}\}/g;
const WORKFLOW_TEMPLATE_ONLY_RE = /^\{\{\s*(?:vars|steps|callback)\.[^{}\r\n]{1,128}\}\}$/;
const SPLIT_SECRET_CLI_FLAGS = new Set([
  "--token",
  "--api-key",
  "--apikey",
  "--secret",
  "--client-secret",
  "--password",
  "--passwd",
  "--passphrase",
  "--auth-token",
  "--access-token",
  "--refresh-token",
  "--id-token",
  "--session-token",
  "--csrf-token",
  "--xsrf-token",
  "--private-key",
  "--signing-key",
  "--bearer",
  "--cookie",
  "--user",
  "--auth",
  "--jwt",
  "--credential"
]);

/** Mask literal values (typed input, storage values) unless they are `{{vars.NAME}}` templates. */
function maskUiStateValue(value: unknown): string {
  return typeof value === "string" && UI_VARS_TEMPLATE_RE.test(value.trim()) ? value.trim() : "[REDACTED]";
}

function redactCliHeaderArg(rawVal: string): string {
  const colon = rawVal.indexOf(":");
  if (colon > 0) {
    const hdrName = rawVal.slice(0, colon).trim();
    const hdrVal = rawVal.slice(colon + 1).trim();
    if (isSensitiveHeaderName(hdrName) || isSensitiveKeyName(hdrName)) {
      return `${redactSensitiveText(hdrName)}: ${UI_VARS_TEMPLATE_RE.test(hdrVal) ? hdrVal : "[REDACTED]"}`;
    }
  }
  return redactSensitiveText(rawVal);
}

function redactCommandArgsForSpec(args: unknown[]): string {
  if (args.length === 0) return "`(none)`";
  const rendered: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i]);
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();

    if ((trimmed === "-H" || lower === "--header") && i + 1 < args.length) {
      rendered.push(inlineCode(redactSensitiveText(raw)));
      rendered.push(inlineCode(redactCliHeaderArg(String(args[i + 1]))));
      i++;
      continue;
    }

    if ((SPLIT_SECRET_CLI_FLAGS.has(lower) || trimmed === "-u") && i + 1 < args.length) {
      rendered.push(inlineCode(redactSensitiveText(raw)));
      const nextVal = String(args[i + 1]);
      rendered.push(inlineCode(UI_VARS_TEMPLATE_RE.test(nextVal.trim()) ? nextVal.trim() : "[REDACTED]"));
      i++;
      continue;
    }

    const eqMatch = /^(--?[a-z0-9-]+)=([\s\S]+)$/i.exec(trimmed);
    if (eqMatch) {
      const flag = eqMatch[1];
      const flagLower = flag.toLowerCase();
      const val = eqMatch[2];
      if (flag === "-H" || flagLower === "--header") {
        rendered.push(inlineCode(`${redactSensitiveText(flag)}=${redactCliHeaderArg(val)}`));
        continue;
      }
      if (SPLIT_SECRET_CLI_FLAGS.has(flagLower) || flag === "-u") {
        rendered.push(
          inlineCode(`${redactSensitiveText(flag)}=${UI_VARS_TEMPLATE_RE.test(val.trim()) ? val.trim() : "[REDACTED]"}`)
        );
        continue;
      }
    }

    if (trimmed.startsWith("-u") && trimmed.length > 2 && !trimmed.startsWith("-u=")) {
      const rest = trimmed.slice(2);
      rendered.push(inlineCode(`-u${UI_VARS_TEMPLATE_RE.test(rest) ? rest : "[REDACTED]"}`));
      continue;
    }

    rendered.push(inlineCode(redactSensitiveText(raw)));
  }
  return rendered.join(" ");
}

function redactPluginSpecValue(value: unknown): unknown {
  return redactDeepValue(value, {
    maxDepth: MAX_PLUGIN_SPEC_DEPTH,
    sensitiveKeyMode: "value",
    sanitizeNonFiniteNumbers: true
  });
}

function redactSpecHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || isForbiddenObjectKey(key) || rawVal === undefined || rawVal === null) continue;
    const safeKey = redactSensitiveText(key);
    if (isForbiddenObjectKey(safeKey)) continue;
    defineOwnProp(
      out,
      safeKey,
      isSensitiveHeaderName(key) ? "[REDACTED]" : redactSensitiveText(String(rawVal))
    );
  }
  return out;
}

function redactSpecVars(vars: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    const safeKey = redactSensitiveText(k);
    if (isForbiddenObjectKey(safeKey)) continue;
    defineOwnProp(
      out,
      safeKey,
      isSensitiveKeyName(k) ? "[REDACTED]" : redactSensitiveText(String(v))
    );
  }
  return out;
}

function redactSpecQuery(query: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    const safeKey = redactSensitiveText(k);
    if (isForbiddenObjectKey(safeKey)) continue;
    if (isSensitiveQueryParamName(k) || isSensitiveKeyName(k)) {
      defineOwnProp(out, safeKey, "[REDACTED]");
    } else {
      defineOwnProp(out, safeKey, redactPluginSpecValue(v));
    }
  }
  return out;
}

function redactWebFlowStepsForSpec(steps: unknown[]): unknown[] {
  return steps.map((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      return typeof step === "string" ? redactSensitiveText(step) : step;
    }
    const clean = redactPluginSpecValue(step);
    if (clean && typeof clean === "object" && !Array.isArray(clean)) {
      const rec = clean as Record<string, unknown>;
      if (rec.action === "fill" && Object.prototype.hasOwnProperty.call(rec, "value") && rec.value !== undefined) {
        defineOwnProp(rec, "value", maskUiStateValue(rec.value));
      }
    }
    return clean;
  });
}

function redactWorkflowText(raw: string): string {
  let out = "";
  let last = 0;
  WORKFLOW_TEMPLATE_PART_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORKFLOW_TEMPLATE_PART_RE.exec(raw)) !== null) {
    if (match.index > last) {
      out += redactSensitiveText(raw.slice(last, match.index));
    }
    out += match[0];
    last = match.index + match[0].length;
  }
  if (last === 0) return redactSensitiveText(raw);
  if (last < raw.length) out += redactSensitiveText(raw.slice(last));
  return out;
}

function maskWorkflowSecretValue(value: unknown): unknown {
  if (typeof value !== "string") return "[REDACTED]";
  const trimmed = value.trim();
  if (WORKFLOW_TEMPLATE_ONLY_RE.test(trimmed)) return trimmed;
  WORKFLOW_TEMPLATE_PART_RE.lastIndex = 0;
  if (WORKFLOW_TEMPLATE_PART_RE.test(value)) {
    let out = "";
    let last = 0;
    WORKFLOW_TEMPLATE_PART_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WORKFLOW_TEMPLATE_PART_RE.exec(value)) !== null) {
      if (match.index > last) {
        const chunk = value.slice(last, match.index);
        out += /^[ \t]*(?:Bearer|Basic|Token|ApiKey)?[ \t]*$/i.test(chunk) ? chunk : "[REDACTED]";
      }
      out += match[0];
      last = match.index + match[0].length;
    }
    if (last < value.length) {
      const tail = value.slice(last);
      out += /^[ \t]*$/.test(tail) ? tail : "[REDACTED]";
    }
    return out;
  }
  return "[REDACTED]";
}

function redactWorkflowValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactWorkflowText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : "[NonFiniteNumber]";
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_PLUGIN_SPEC_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactWorkflowValue(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      const safeKey = redactWorkflowText(key);
      if (isForbiddenObjectKey(safeKey)) continue;
      if (isSensitiveKeyName(key) || isSensitiveHeaderName(key)) {
        defineOwnProp(out, safeKey, maskWorkflowSecretValue(desc.value));
      } else {
        defineOwnProp(out, safeKey, redactWorkflowValue(desc.value, depth + 1, seen));
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactWorkflowJsonPaths(rawPaths: unknown): unknown {
  if (!Array.isArray(rawPaths)) return redactWorkflowValue(rawPaths);
  return rawPaths.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return redactWorkflowValue(entry);
    }
    const rawRec = entry as Record<string, unknown>;
    const pathStr = typeof rawRec.path === "string" ? rawRec.path : "";
    const sensitive = pathStr ? isSensitiveJsonPath(pathStr) : false;
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(rawRec)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(rawRec, key);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      if (key === "path") {
        defineOwnProp(out, "path", typeof desc.value === "string" ? redactWorkflowText(desc.value) : redactWorkflowValue(desc.value));
      } else if ((key === "equals" || key === "matches") && sensitive) {
        defineOwnProp(out, key, maskWorkflowSecretValue(desc.value));
      } else {
        defineOwnProp(out, key, redactWorkflowValue(desc.value));
      }
    }
    return out;
  });
}

function redactWorkflowHmacForSpec(rawHmac: unknown): unknown {
  if (!rawHmac || typeof rawHmac !== "object" || Array.isArray(rawHmac)) {
    return redactWorkflowValue(rawHmac);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawHmac as Record<string, unknown>)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    if (k === "secret") {
      defineOwnProp(out, "secret", maskWorkflowSecretValue(v));
    } else if (k === "secretVar" && typeof v === "string") {
      defineOwnProp(out, "secretVar", v);
    } else {
      defineOwnProp(out, k, redactWorkflowValue(v));
    }
  }
  return out;
}

function redactWorkflowPollForSpec(rawPoll: unknown): unknown {
  if (!rawPoll || typeof rawPoll !== "object" || Array.isArray(rawPoll)) {
    return redactWorkflowValue(rawPoll);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawPoll as Record<string, unknown>)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    if (k === "untilJsonPath") {
      defineOwnProp(out, k, redactWorkflowJsonPaths(v));
    } else {
      defineOwnProp(out, k, redactWorkflowValue(v));
    }
  }
  return out;
}

function redactWorkflowExpectedForSpec(rawExpected: unknown): unknown {
  if (!rawExpected || typeof rawExpected !== "object" || Array.isArray(rawExpected)) {
    return redactWorkflowValue(rawExpected);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawExpected as Record<string, unknown>)) {
    if (isForbiddenObjectKey(k) || v === undefined) continue;
    if (k === "headers" && v && typeof v === "object" && !Array.isArray(v)) {
      defineOwnProp(out, "headers", redactSpecHeaders(v as Record<string, string>));
    } else if (k === "jsonPaths") {
      defineOwnProp(out, "jsonPaths", redactWorkflowJsonPaths(v));
    } else {
      defineOwnProp(out, k, redactWorkflowValue(v));
    }
  }
  return out;
}

function redactWorkflowStepsForSpec(steps: unknown[]): unknown[] {
  return steps.map((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) return redactWorkflowValue(step);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step as Record<string, unknown>)) {
      if (isForbiddenObjectKey(k) || v === undefined) continue;
      if (k === "path" && typeof v === "string") {
        defineOwnProp(out, "path", redactWorkflowText(v));
      } else if (k === "url" && typeof v === "string") {
        defineOwnProp(out, "url", redactWorkflowText(v));
      } else if (k === "query" && v && typeof v === "object" && !Array.isArray(v)) {
        defineOwnProp(out, "query", redactSpecQuery(v as Record<string, unknown>));
      } else if (k === "headers" && v && typeof v === "object" && !Array.isArray(v)) {
        defineOwnProp(out, "headers", redactSpecHeaders(v as Record<string, string>));
      } else if (k === "body") {
        defineOwnProp(out, "body", redactWorkflowValue(v));
      } else if (k === "poll") {
        defineOwnProp(out, "poll", redactWorkflowPollForSpec(v));
      } else if (k === "hmacSign") {
        defineOwnProp(out, "hmacSign", redactWorkflowHmacForSpec(v));
      } else if (k === "callback" && v && typeof v === "object" && !Array.isArray(v)) {
        const cbOut: Record<string, unknown> = {};
        for (const [ck, cv] of Object.entries(v as Record<string, unknown>)) {
          if (isForbiddenObjectKey(ck) || cv === undefined) continue;
          if (ck === "path" && typeof cv === "string") {
            defineOwnProp(cbOut, "path", redactWorkflowText(cv));
          } else if (ck === "hmac") {
            defineOwnProp(cbOut, "hmac", redactWorkflowHmacForSpec(cv));
          } else if (ck === "expected") {
            defineOwnProp(cbOut, "expected", redactWorkflowExpectedForSpec(cv));
          } else {
            defineOwnProp(cbOut, ck, redactWorkflowValue(cv));
          }
        }
        defineOwnProp(out, "callback", cbOut);
      } else if (k === "expected") {
        defineOwnProp(out, "expected", redactWorkflowExpectedForSpec(v));
      } else {
        defineOwnProp(out, k, redactWorkflowValue(v));
      }
    }
    return out;
  });
}

function pushTextAssertionBlock(lines: string[], label: string, value: string): void {
  if (value.length === 0) {
    lines.push(`- **${label}:** \`(empty)\``);
    return;
  }
  lines.push(`- **${label}:**`);
  lines.push(renderCodeBlock(value, "text"));
}

function isSensitiveJsonPath(rawPath: string): boolean {
  const normalized = String(rawPath ?? "").replace(/\[['"]?([^\]]*?)['"]?\]/g, ".$1");
  const segments = normalized
    .split(".")
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && s !== "$" && !/^\d+$/.test(s));
  for (const seg of segments) {
    if (isSensitiveKeyName(seg) || isSensitiveHeaderName(seg) || isSensitiveQueryParamName(seg)) {
      return true;
    }
  }
  return false;
}

function renderJsonPaths(lines: string[], jsonPaths: JsonPathAssertion[]): void {
  lines.push("- **JSON Paths:**");
  for (const jp of jsonPaths) {
    const sensitivePath = isSensitiveJsonPath(jp.path);
    const parts = [`  - ${inlineCode(redactSensitiveText(jp.path))}`];
    if (jp.equals !== undefined) {
      const safeEquals = sensitivePath
        ? typeof jp.equals === "string" && UI_VARS_TEMPLATE_RE.test(jp.equals.trim())
          ? jp.equals.trim()
          : "[REDACTED]"
        : redactPluginSpecValue(jp.equals);
      parts.push(`equals ${inlineCode(stableJson(safeEquals, 0))}`);
    }
    if (typeof jp.matches === "string") {
      const safeMatches = sensitivePath
        ? UI_VARS_TEMPLATE_RE.test(jp.matches.trim())
          ? jp.matches.trim()
          : "[REDACTED]"
        : redactSensitiveText(jp.matches);
      parts.push(`matches ${inlineCode(safeMatches)}`);
    }
    lines.push(parts.join(" "));
  }
}

function renderCommandInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;

  if (Array.isArray(input.args)) {
    lines.push(`- **Args:** ${redactCommandArgsForSpec(input.args)}`);
  }
  if (typeof input.stdin === "string") {
    pushTextAssertionBlock(lines, "Stdin", redactSensitiveText(input.stdin));
  }
  if (hasNonEmptyRecord(input.env)) {
    lines.push("- **Env:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(input.env)));
  }
  if (typeof input.cwd === "string" && input.cwd.length > 0) {
    lines.push(`- **Working Directory:** ${inlineCode(redactSensitiveText(input.cwd))}`);
  }
  if (typeof input.timeoutMs === "number") {
    lines.push(`- **Timeout (ms):** \`${input.timeoutMs}\``);
  }
  if (expected.exitCode !== undefined) {
    lines.push(`- **Expected Exit Code:** ${formatNumberOrArray(expected.exitCode)}`);
  }
  if (Array.isArray(expected.normalize) && expected.normalize.length > 0) {
    lines.push(`- **Normalizers:** ${expected.normalize.map(inlineCode).join(", ")}`);
  }
  if (typeof expected.stdoutExact === "string") {
    pushTextAssertionBlock(lines, "Stdout Exact", redactSensitiveText(expected.stdoutExact));
  }
  if (Array.isArray(expected.stdoutContains) && expected.stdoutContains.length > 0) {
    lines.push(`- **Stdout Contains:** ${expected.stdoutContains.map((s) => inlineCode(redactSensitiveText(s))).join(", ")}`);
  }
  if (Array.isArray(expected.stdoutNotContains) && expected.stdoutNotContains.length > 0) {
    lines.push(
      `- **Stdout Not Contains:** ${expected.stdoutNotContains.map((s) => inlineCode(redactSensitiveText(s))).join(", ")}`
    );
  }
  if (Array.isArray(expected.stdoutRegex) && expected.stdoutRegex.length > 0) {
    lines.push(`- **Stdout Regex:** ${expected.stdoutRegex.map((s) => inlineCode(redactSensitiveText(s))).join(", ")}`);
  }
  if (typeof expected.stderrExact === "string") {
    pushTextAssertionBlock(lines, "Stderr Exact", redactSensitiveText(expected.stderrExact));
  }
  if (Array.isArray(expected.stderrContains) && expected.stderrContains.length > 0) {
    lines.push(`- **Stderr Contains:** ${expected.stderrContains.map((s) => inlineCode(redactSensitiveText(s))).join(", ")}`);
  }
  if (expected.jsonSchema !== undefined) {
    lines.push("- **JSON Schema:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSchema)));
  }
  if (Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0) {
    renderJsonPaths(lines, expected.jsonPaths);
  }
  if (typeof expected.goldenStdout === "string") {
    pushTextAssertionBlock(lines, "Golden Stdout", redactSensitiveText(expected.goldenStdout));
  }
  if (Array.isArray(expected.fsEffects) && expected.fsEffects.length > 0) {
    lines.push("- **Filesystem Effects:**");
    for (const effect of expected.fsEffects as FsEffectEntry[]) {
      const meta: string[] = [];
      if (typeof effect.size === "number") {
        meta.push(`size=${effect.size}`);
      }
      if (typeof effect.sha256 === "string" && effect.sha256.length > 0) {
        meta.push(`sha256=${inlineCode(redactSensitiveText(effect.sha256))}`);
      }
      const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      lines.push(`  - ${inlineCode(effect.status)} ${inlineCode(redactSensitiveText(effect.path))}${suffix}`);
      if (typeof effect.preview === "string" && effect.preview.length > 0) {
        lines.push(renderCodeBlock(redactSensitiveText(effect.preview), "text"));
      }
    }
  }
}

function formatInteractiveLandmark(landmark: WebInteractiveLandmark): string {
  const namePart =
    typeof landmark.name === "string" && landmark.name.length > 0
      ? ` (name=${inlineCode(redactSensitiveText(landmark.name))})`
      : "";
  return `${inlineCode(landmark.role)} ${inlineCode(`<${landmark.tag}>`)}${namePart}`;
}

function formatLandmark(landmark: WebLandmark): string {
  const attrs: string[] = [];
  if (landmark.required !== undefined) {
    attrs.push(`required=${landmark.required}`);
  }
  if (typeof landmark.textContains === "string") {
    attrs.push(`textContains=${inlineCode(redactSensitiveText(landmark.textContains))}`);
  }
  const suffix = attrs.length > 0 ? ` (${attrs.join(", ")})` : "";
  return `${inlineCode(`<${landmark.tag}>`)}${suffix}`;
}

function formatBoundingBox(entry: WebBoundingBox): string {
  const label = entry.selector ?? entry.id ?? "(element)";
  return `${inlineCode(redactSensitiveText(label))} -> \`${formatBBox(entry.bbox)}\``;
}

function formatDomAssertion(assertion: WebDomAssertion): string {
  const checks: string[] = [];
  if (typeof assertion.count === "number") {
    checks.push(`count=${assertion.count}`);
  }
  if (typeof assertion.minCount === "number") {
    checks.push(`minCount=${assertion.minCount}`);
  }
  const suffix = checks.length > 0 ? ` (${checks.join(", ")})` : "";
  return `${inlineCode(redactSensitiveText(assertion.selector))}${suffix}`;
}

function renderWebNetworkExpectation(lines: string[], call: WebNetworkExpectation): void {
  const details: string[] = [];
  if (typeof call.method === "string") {
    details.push(`method=${inlineCode(call.method)}`);
  }
  if (typeof call.pathPattern === "string") {
    details.push(`pathPattern=${inlineCode(redactSensitiveText(call.pathPattern))}`);
  }
  if (typeof call.path === "string") {
    details.push(`path=${inlineCode(redactSensitiveText(call.path))}`);
  }
  if (typeof call.status === "number") {
    details.push(`status=\`${call.status}\``);
  }
  if (typeof call.contentType === "string") {
    details.push(`contentType=${inlineCode(redactSensitiveText(call.contentType))}`);
  }
  lines.push(`  - ${details.length > 0 ? details.join(", ") : "(any request)"}`);
  if (call.jsonSchema !== undefined) {
    lines.push("  - **Network JSON Schema:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(call.jsonSchema)));
  }
}

function renderWebInvariant(lines: string[], inv: Invariant): void {
  const { input, expected, tolerance } = inv;

  if (typeof input.path === "string") {
    lines.push(`- **Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (typeof input.startPath === "string") {
    lines.push(`- **Start Path:** ${inlineCode(redactSensitiveText(input.startPath))}`);
  }
  if (typeof input.triggerPath === "string") {
    lines.push(`- **Trigger Path:** ${inlineCode(redactSensitiveText(input.triggerPath))}`);
  }
  if (input.viewport) {
    lines.push(`- **Viewport:** \`${input.viewport.width}x${input.viewport.height}\``);
  }
  if (typeof input.waitUntil === "string") {
    lines.push(`- **Wait Until:** ${inlineCode(input.waitUntil)}`);
  }
  if (hasNonEmptyRecord(input.headers)) {
    const safeHeaders = redactSpecHeaders(input.headers);
    if (hasNonEmptyRecord(safeHeaders)) {
      lines.push("- **Request Headers:**");
      lines.push(renderJsonBlock(safeHeaders));
    }
  }
  if (Array.isArray(input.steps) && input.steps.length > 0) {
    lines.push("- **Flow Steps:**");
    lines.push(renderJsonBlock(redactWebFlowStepsForSpec(input.steps)));
  }
  if (expected.status !== undefined) {
    lines.push(`- **Expected Status:** ${formatNumberOrArray(expected.status)}`);
  }
  if (hasNonEmptyRecord(expected.headers)) {
    const safeHeaders = redactSpecHeaders(expected.headers);
    if (hasNonEmptyRecord(safeHeaders)) {
      lines.push("- **Expected Headers:**");
      lines.push(renderJsonBlock(safeHeaders));
    }
  }
  if (typeof expected.titleContains === "string") {
    lines.push(`- **Title Contains:** ${inlineCode(redactSensitiveText(expected.titleContains))}`);
  }
  if (typeof expected.finalUrlIncludes === "string") {
    lines.push(`- **Final URL Includes:** ${inlineCode(redactSensitiveText(expected.finalUrlIncludes))}`);
  }
  if (Array.isArray(expected.landmarks) && expected.landmarks.length > 0) {
    lines.push("- **Landmarks:**");
    for (const landmark of expected.landmarks) {
      lines.push(`  - ${formatLandmark(landmark)}`);
    }
  }
  if (Array.isArray(expected.interactiveLandmarks) && expected.interactiveLandmarks.length > 0) {
    lines.push("- **Interactive Landmarks:**");
    for (const landmark of expected.interactiveLandmarks) {
      lines.push(`  - ${formatInteractiveLandmark(landmark)}`);
    }
  }
  if (Array.isArray(expected.boundingBoxes) && expected.boundingBoxes.length > 0) {
    lines.push("- **Bounding Boxes:**");
    for (const entry of expected.boundingBoxes) {
      lines.push(`  - ${formatBoundingBox(entry)}`);
    }
  }
  if (Array.isArray(expected.visibleText) && expected.visibleText.length > 0) {
    lines.push(`- **Visible Text:** ${expected.visibleText.map((t) => inlineCode(redactSensitiveText(t))).join(", ")}`);
  }
  if (Array.isArray(expected.hiddenText) && expected.hiddenText.length > 0) {
    lines.push(`- **Hidden Text:** ${expected.hiddenText.map((t) => inlineCode(redactSensitiveText(t))).join(", ")}`);
  }
  if (Array.isArray(expected.domAssertions) && expected.domAssertions.length > 0) {
    lines.push("- **DOM Assertions:**");
    for (const assertion of expected.domAssertions) {
      lines.push(`  - ${formatDomAssertion(assertion)}`);
    }
  }
  if (Array.isArray(expected.networkCalls) && expected.networkCalls.length > 0) {
    lines.push("- **Network Calls:**");
    for (const call of expected.networkCalls) {
      renderWebNetworkExpectation(lines, call);
    }
  }
  if (expected.noConsoleErrors !== undefined) {
    lines.push(`- **No Console Errors:** \`${String(expected.noConsoleErrors)}\``);
  }
  if (expected.noUncaughtExceptions !== undefined) {
    lines.push(`- **No Uncaught Exceptions:** \`${String(expected.noUncaughtExceptions)}\``);
  }
  if (expected.noPageErrors !== undefined) {
    lines.push(`- **No Page Errors:** \`${String(expected.noPageErrors)}\``);
  }
  if (expected.noServerErrors !== undefined) {
    lines.push(`- **No Server Errors:** \`${String(expected.noServerErrors)}\``);
  }
  if (typeof tolerance.minLayoutIoU === "number") {
    lines.push(`- **Min Layout IoU:** \`${tolerance.minLayoutIoU}\``);
  }
}

function renderHttpInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;

  if (typeof input.method === "string") {
    lines.push(`- **Method:** ${inlineCode(input.method)}`);
  }
  if (typeof input.path === "string") {
    lines.push(`- **Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (hasNonEmptyRecord(input.query)) {
    lines.push("- **Query:**");
    lines.push(renderJsonBlock(redactSpecQuery(input.query as Record<string, unknown>)));
  }
  if (hasNonEmptyRecord(input.headers)) {
    const safeHeaders = redactSpecHeaders(input.headers);
    if (hasNonEmptyRecord(safeHeaders)) {
      lines.push("- **Request Headers:**");
      lines.push(renderJsonBlock(safeHeaders));
    }
  }
  if (input.body !== undefined) {
    if (typeof input.body === "string") {
      pushTextAssertionBlock(lines, "Request Body", redactSensitiveText(input.body));
    } else {
      lines.push("- **Request Body:**");
      lines.push(renderJsonBlock(redactPluginSpecValue(input.body), true));
    }
  }
  if (expected.status !== undefined) {
    lines.push(`- **Expected Status:** ${formatNumberOrArray(expected.status)}`);
  }
  if (hasNonEmptyRecord(expected.headers)) {
    const safeHeaders = redactSpecHeaders(expected.headers);
    if (hasNonEmptyRecord(safeHeaders)) {
      lines.push("- **Expected Headers:**");
      lines.push(renderJsonBlock(safeHeaders));
    }
  }
  if (typeof expected.maxLatencyMs === "number") {
    lines.push(`- **Max Latency (ms):** \`${expected.maxLatencyMs}\``);
  }
  if (expected.jsonSubset !== undefined) {
    lines.push("- **JSON Subset:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSubset)));
  }
  if (expected.jsonSchema !== undefined) {
    lines.push("- **JSON Schema:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSchema)));
  }
  if (Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0) {
    renderJsonPaths(lines, expected.jsonPaths);
  }
  if (expected.bodyContains !== undefined) {
    const items =
      typeof expected.bodyContains === "string"
        ? [expected.bodyContains]
        : Array.isArray(expected.bodyContains)
          ? expected.bodyContains
          : [];
    if (items.length > 0) {
      lines.push(`- **Body Contains:** ${items.map((item) => inlineCode(redactSensitiveText(String(item)))).join(", ")}`);
    }
  }
  if (typeof expected.bodyExact === "string") {
    pushTextAssertionBlock(lines, "Body Exact", redactSensitiveText(expected.bodyExact));
  }
}

function renderWorkflowStepCapabilities(lines: string[], steps: unknown[]): void {
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) continue;
    const step = rawStep as Record<string, unknown>;
    const badges: string[] = [];
    if (step.poll !== undefined && step.poll !== null && typeof step.poll === "object") badges.push("[poll]");
    if (step.callback !== undefined && step.callback !== null && typeof step.callback === "object") badges.push("[callback]");
    if (step.hmacSign !== undefined && step.hmacSign !== null && typeof step.hmacSign === "object") badges.push("[hmacSign]");
    if (badges.length === 0) continue;
    const stepId = typeof step.id === "string" && step.id.trim() ? step.id.trim() : "(step)";
    const cbObj =
      step.callback && typeof step.callback === "object" && !Array.isArray(step.callback)
        ? (step.callback as Record<string, unknown>)
        : null;
    const method = cbObj
      ? typeof cbObj.method === "string" && cbObj.method.trim()
        ? cbObj.method.trim().toUpperCase()
        : "POST"
      : typeof step.method === "string" && step.method.trim()
        ? step.method.trim().toUpperCase()
        : "GET";
    const stepPath = cbObj
      ? typeof step.path === "string"
        ? step.path
        : typeof cbObj.path === "string" && cbObj.path
          ? cbObj.path
          : "/hook"
      : typeof step.path === "string"
        ? step.path
        : "/";
    lines.push(
      `  - ${inlineCode(redactSensitiveText(stepId))} (${inlineCode(`${method} ${redactWorkflowText(stepPath)}`)}): ${badges.join(" ")}`
    );
  }
}

function renderHttpWorkflowInvariant(lines: string[], inv: Invariant): void {
  const { input } = inv;

  if (typeof input.cookieJar === "boolean") {
    lines.push(`- **Cookie Jar:** \`${String(input.cookieJar)}\``);
  }
  if (typeof input.callbackServer === "boolean") {
    lines.push(`- **Callback Server:** \`${String(input.callbackServer)}\``);
  }
  if (hasNonEmptyRecord(input.vars)) {
    lines.push("- **Variables:**");
    lines.push(renderJsonBlock(redactSpecVars(input.vars as Record<string, string>)));
  }
  if (Array.isArray(input.steps) && input.steps.length > 0) {
    lines.push("- **Workflow Steps:**");
    renderWorkflowStepCapabilities(lines, input.steps);
    lines.push(renderJsonBlock(redactWorkflowStepsForSpec(input.steps), true));
  }
  if (Array.isArray(input.finallySteps) && input.finallySteps.length > 0) {
    lines.push("- **Finally Steps:**");
    renderWorkflowStepCapabilities(lines, input.finallySteps);
    lines.push(renderJsonBlock(redactWorkflowStepsForSpec(input.finallySteps), true));
  }
}

function renderHttpStreamInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;

  if (typeof input.format === "string") {
    lines.push(`- **Stream Format:** ${inlineCode(input.format)}`);
  }
  renderHttpInvariant(lines, inv);
  if (typeof input.maxBytes === "number") {
    lines.push(`- **Max Bytes:** \`${input.maxBytes}\``);
  }
  if (typeof input.maxEvents === "number") {
    lines.push(`- **Input Max Events:** \`${input.maxEvents}\``);
  }
  if (typeof expected.minEvents === "number") {
    lines.push(`- **Min Events:** \`${expected.minEvents}\``);
  }
  if (typeof expected.maxEvents === "number") {
    lines.push(`- **Max Events:** \`${expected.maxEvents}\``);
  }
  if (typeof expected.maxDurationMs === "number") {
    lines.push(`- **Max Duration (ms):** \`${expected.maxDurationMs}\``);
  }
  if (typeof expected.forbidMalformedEvents === "boolean") {
    lines.push(`- **Forbid Malformed Events:** \`${String(expected.forbidMalformedEvents)}\``);
  }
  if (Array.isArray(expected.orderedEvents) && expected.orderedEvents.length > 0) {
    lines.push("- **Ordered Events:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.orderedEvents), true));
  }
  if (expected.terminalEvent !== undefined) {
    lines.push("- **Terminal Event:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.terminalEvent)));
  }
}

function renderWsProtocolInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;

  if (typeof input.path === "string") {
    lines.push(`- **Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (hasNonEmptyRecord(input.query)) {
    lines.push("- **Query:**");
    lines.push(renderJsonBlock(redactSpecQuery(input.query as Record<string, unknown>)));
  }
  if (hasNonEmptyRecord(input.headers)) {
    const safeHeaders = redactSpecHeaders(input.headers);
    if (hasNonEmptyRecord(safeHeaders)) {
      lines.push("- **Request Headers:**");
      lines.push(renderJsonBlock(safeHeaders));
    }
  }
  if (typeof input.maxMessageBytes === "number") {
    lines.push(`- **Max Message Bytes:** \`${input.maxMessageBytes}\``);
  }
  if (Array.isArray(input.steps) && input.steps.length > 0) {
    lines.push("- **Protocol Steps:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(input.steps), true));
  }
  if (typeof expected.closeCode === "number") {
    lines.push(`- **Expected Close Code:** \`${expected.closeCode}\``);
  }
  if (typeof expected.maxDurationMs === "number") {
    lines.push(`- **Max Duration (ms):** \`${expected.maxDurationMs}\``);
  }
}

function formatImageDimensions(dims: ImageDimensionsExpected): string {
  const parts: string[] = [];
  if (typeof dims.width === "number" || typeof dims.height === "number") {
    const w = typeof dims.width === "number" ? String(dims.width) : "?";
    const h = typeof dims.height === "number" ? String(dims.height) : "?";
    parts.push(`${w}x${h}`);
  }
  if (typeof dims.aspectRatio === "number") {
    parts.push(`aspectRatio=${dims.aspectRatio}`);
  }
  if (typeof dims.aspectRatioTolerance === "number") {
    parts.push(`aspectRatioTolerance=${dims.aspectRatioTolerance}`);
  }
  return parts.length > 0 ? `\`${parts.join(", ")}\`` : "`(unspecified)`";
}

function renderImageInvariant(lines: string[], inv: Invariant): void {
  const { input, expected, tolerance } = inv;

  if (typeof input.referenceArtifact === "string") {
    lines.push(`- **Reference Artifact:** ${inlineCode(redactSensitiveText(input.referenceArtifact))}`);
  }
  if (typeof input.urlPath === "string") {
    lines.push(`- **URL Path:** ${inlineCode(redactSensitiveText(input.urlPath))}`);
  }
  if (expected.dimensions) {
    lines.push(`- **Dimensions:** ${formatImageDimensions(expected.dimensions)}`);
  }
  if (expected.nonBlank !== undefined) {
    lines.push(`- **Non-Blank:** \`${String(expected.nonBlank)}\``);
  }
  if (Array.isArray(expected.palette) && expected.palette.length > 0) {
    const paletteText = expected.palette.map((entry) => `${inlineCode(entry.hex)} (${entry.weight})`).join(", ");
    lines.push(`- **Palette:** ${paletteText}`);
  }
  if (Array.isArray(expected.regions) && expected.regions.length > 0) {
    lines.push("- **Layout Regions:**");
    for (const region of expected.regions) {
      lines.push(`  - ${inlineCode(region.id)}: \`${formatBBox(region.bbox)}\``);
    }
  }
  if (Array.isArray(expected.typographyHierarchy) && expected.typographyHierarchy.length > 0) {
    const bands = expected.typographyHierarchy.map(
      (band) => `\`${band.level}\` (height~${band.estimatedHeightPx}px, bands=${band.bandCount})`
    );
    lines.push(`- **Typography Hierarchy:** ${bands.join(", ")}`);
  }
  if (typeof tolerance.minSSIM === "number") {
    lines.push(`- **Min SSIM:** \`${tolerance.minSSIM}\``);
  }
  if (typeof tolerance.maxPixelDiffRatio === "number") {
    lines.push(`- **Max Pixel Diff Ratio:** \`${tolerance.maxPixelDiffRatio}\``);
  }
  if (typeof tolerance.minLayoutIoU === "number") {
    lines.push(`- **Min Layout IoU:** \`${tolerance.minLayoutIoU}\``);
  }
  if (typeof tolerance.minPaletteSimilarity === "number") {
    lines.push(`- **Min Palette Similarity:** \`${tolerance.minPaletteSimilarity}\``);
  }
  if (typeof tolerance.colorDelta === "number") {
    lines.push(`- **Color Delta:** \`${tolerance.colorDelta}\``);
  }
}

function renderVideoTimelineInvariant(lines: string[], inv: Invariant): void {
  const { expected, tolerance } = inv;

  if (typeof expected.durationMs === "number") {
    lines.push(`- **Duration (ms):** \`${expected.durationMs}\``);
  }
  if (Array.isArray(expected.states) && expected.states.length > 0) {
    lines.push("- **States:**");
    for (const state of expected.states) {
      const details: string[] = [`keyframe=${inlineCode(state.keyframeArtifact)}`];
      if (typeof state.timestampMs === "number") {
        details.push(`t=${state.timestampMs}ms`);
      }
      if (typeof state.dHash === "string") {
        details.push(`dHash=${inlineCode(state.dHash)}`);
      }
      if (typeof state.subtitleCue === "string" && state.subtitleCue.length > 0) {
        details.push(`subtitle=${inlineCode(state.subtitleCue)}`);
      }
      if (state.required !== undefined) {
        details.push(`required=${state.required}`);
      }
      lines.push(`  - ${inlineCode(state.id)}: ${details.join(", ")}`);
    }
  }
  if (Array.isArray(expected.transitions) && expected.transitions.length > 0) {
    lines.push("- **Transitions:**");
    for (const tr of expected.transitions) {
      const details: string[] = [];
      if (typeof tr.eventHint === "string" && tr.eventHint.length > 0) {
        details.push(`eventHint=${inlineCode(tr.eventHint)}`);
      }
      if (typeof tr.subtitleCue === "string" && tr.subtitleCue.length > 0) {
        details.push(`subtitle=${inlineCode(tr.subtitleCue)}`);
      }
      if (typeof tr.minDeltaSSIM === "number") {
        details.push(`minDeltaSSIM=${tr.minDeltaSSIM}`);
      }
      const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
      lines.push(`  - ${inlineCode(tr.from)} -> ${inlineCode(tr.to)}${suffix}`);
    }
  }
  if (typeof tolerance.stateMatchFloor === "number") {
    lines.push(`- **State Match Floor:** \`${tolerance.stateMatchFloor}\``);
  }
  if (typeof tolerance.minKeyframeSSIM === "number") {
    lines.push(`- **Min Keyframe SSIM:** \`${tolerance.minKeyframeSSIM}\``);
  }
  if (typeof tolerance.minMotionRegionIoU === "number") {
    lines.push(`- **Min Motion Region IoU:** \`${tolerance.minMotionRegionIoU}\``);
  }
  if (typeof tolerance.maxHammingDistance === "number") {
    lines.push(`- **Max Hamming Distance:** \`${tolerance.maxHammingDistance}\``);
  }
}

function renderRepoExportsInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;

  if (typeof input.modulePath === "string") {
    lines.push(`- **Module Path:** ${inlineCode(input.modulePath)}`);
  }
  if (typeof input.language === "string") {
    lines.push(`- **Language:** ${inlineCode(input.language)}`);
  }
  if (Array.isArray(expected.filesPresent) && expected.filesPresent.length > 0) {
    lines.push(`- **Files Present:** ${expected.filesPresent.map(inlineCode).join(", ")}`);
  }
  if (Array.isArray(expected.exports) && expected.exports.length > 0) {
    lines.push("- **Exports:**");
    for (const entry of expected.exports) {
      lines.push(`  - ${inlineCode(entry.name)} (${inlineCode(entry.kind)})`);
    }
  }
}

function renderPluginSvgA11yInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;
  if (typeof input.path === "string" && input.path.trim().length > 0) {
    lines.push(`- **SVG Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (typeof expected.requireViewBox === "boolean") {
    lines.push(`- **Require ViewBox:** \`${String(expected.requireViewBox)}\``);
  }
  if (typeof expected.requireAccessibleName === "boolean") {
    lines.push(`- **Require Accessible Name:** \`${String(expected.requireAccessibleName)}\``);
  }
  if (typeof expected.minElements === "number" && Number.isFinite(expected.minElements)) {
    lines.push(`- **Min Graphical Elements:** \`${expected.minElements}\``);
  }
  if (Array.isArray(expected.requiredIds) && expected.requiredIds.length > 0) {
    const ids = expected.requiredIds
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .map((id) => inlineCode(redactSensitiveText(id)));
    if (ids.length > 0) {
      lines.push(`- **Required IDs:** ${ids.join(", ")}`);
    }
  }
}

function renderPluginStateFileInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;
  if (typeof input.path === "string" && input.path.trim().length > 0) {
    lines.push(`- **State File Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (Array.isArray(input.ignorePaths) && input.ignorePaths.length > 0) {
    const ignored = input.ignorePaths
      .filter((p): p is string => typeof p === "string" && p.length > 0)
      .map((p) => inlineCode(redactSensitiveText(p)));
    if (ignored.length > 0) {
      lines.push(`- **Ignore Paths:** ${ignored.join(", ")}`);
    }
  }
  if (expected.jsonSchema !== undefined) {
    lines.push("- **JSON Schema:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSchema), true));
  }
  if (expected.jsonSubset !== undefined) {
    lines.push("- **JSON Subset:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSubset), true));
  }
  if (Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0) {
    const safePaths = expected.jsonPaths.map((jp) => ({
      path: redactSensitiveText(jp.path),
      ...(jp.equals !== undefined ? { equals: redactPluginSpecValue(jp.equals) } : {}),
      ...(typeof jp.matches === "string" ? { matches: redactSensitiveText(jp.matches) } : {})
    }));
    renderJsonPaths(lines, safePaths);
  }
}

function describeUiStateCheck(raw: unknown, idx: number): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `${inlineCode(`check-${idx + 1}`)}: invalid (not an object)`;
  const c = raw as Record<string, unknown>;
  const kind = typeof c.kind === "string" && c.kind ? c.kind : "unknown";
  const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : `${kind}-${idx + 1}`;
  const safe = (v: unknown): string => inlineCode(redactSensitiveText(String(v)));
  const parts: string[] = [];
  if (typeof c.selector === "string" && c.selector) parts.push(`selector ${safe(c.selector)}`);
  if (Array.isArray(c.expectedFocusOrder) && c.expectedFocusOrder.length > 0) {
    parts.push(`focus order ${c.expectedFocusOrder.filter((s) => typeof s === "string").map(safe).join(" → ")}`);
  }
  if (typeof c.count === "number") parts.push(`count ${c.count}`);
  if (typeof c.expectVisible === "string") parts.push(`expect visible ${safe(c.expectVisible)}`);
  if (typeof c.expectClass === "string") parts.push(`expect class ${safe(c.expectClass)}`);
  if (c.expectAttr && typeof c.expectAttr === "object" && !Array.isArray(c.expectAttr)) {
    parts.push(`expect attrs ${inlineCode(stableJson(redactPluginSpecValue(c.expectAttr), 0))}`);
  }
  for (const flag of ["expectFocused", "expectVisibleFocusRing", "expectDisabled", "expectRoleAlert", "expectExists", "expectAbsent"] as const) {
    if (typeof c[flag] === "boolean") parts.push(`${flag}=${String(c[flag])}`);
  }
  if (typeof c.expectAriaInvalid === "string") parts.push(`aria-invalid=${safe(c.expectAriaInvalid)}`);
  const texts = typeof c.expectTextContains === "string" ? [c.expectTextContains] : Array.isArray(c.expectTextContains) ? c.expectTextContains : [];
  if (texts.length > 0) parts.push(`text contains ${texts.filter((t) => typeof t === "string").map(safe).join(", ")}`);
  if (c.trigger && typeof c.trigger === "object" && !Array.isArray(c.trigger)) {
    const t = c.trigger as Record<string, unknown>;
    const action = typeof t.action === "string" ? t.action : "?";
    const target = typeof t.selector === "string" ? ` ${safe(t.selector)}` : "";
    const value = t.value !== undefined ? ` = ${inlineCode(maskUiStateValue(t.value))}` : "";
    const key = typeof t.key === "string" ? ` key ${safe(t.key)}` : "";
    parts.push(`trigger ${action}${target}${value}${key}`);
  }
  if (kind === "storage") {
    const area = c.area === "sessionStorage" ? "sessionStorage" : "localStorage";
    if (typeof c.key === "string") parts.push(`${area}[${safe(c.key)}]`);
    if (c.expectEquals !== undefined) parts.push(`equals ${inlineCode(maskUiStateValue(c.expectEquals))}`);
    if (c.expectContains !== undefined) parts.push(`contains ${inlineCode(maskUiStateValue(c.expectContains))}`);
  }
  return `${inlineCode(redactSensitiveText(id))} (${escapeFence(kind)})${parts.length ? `: ${parts.join("; ")}` : ""}`;
}

function renderWebUiStatesInvariant(lines: string[], inv: Invariant): void {
  const { input } = inv;
  if (typeof input.path === "string" && input.path.trim().length > 0) {
    lines.push(`- **Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)) {
    lines.push("- **Headers:**");
    lines.push(renderJsonBlock(redactSpecHeaders(input.headers as Record<string, string>)));
  }
  const checks = Array.isArray(input.checks) ? (input.checks as unknown[]) : [];
  if (checks.length === 0) {
    lines.push("- **UI State Checks:** none (invalid: `web_ui_states` requires a non-empty `checks` array)");
    return;
  }
  lines.push(`- **UI State Checks (${checks.length}):**`);
  checks.forEach((check, i) => lines.push(`  - ${describeUiStateCheck(check, i)}`));
}

function renderPerfBudgetInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;
  const kind =
    input.kind === "http" || input.kind === "command"
      ? input.kind
      : inv.domain === "cli" || (Array.isArray(input.args) && typeof input.path !== "string")
        ? "command"
        : "http";

  lines.push(`- **Kind:** ${inlineCode(kind)}`);
  if (kind === "http") {
    if (typeof input.method === "string" && input.method.trim().length > 0) {
      lines.push(`- **Method:** ${inlineCode(redactSensitiveText(input.method.trim().toUpperCase()))}`);
    }
    if (typeof input.path === "string" && input.path.trim().length > 0) {
      lines.push(`- **Path:** ${inlineCode(redactSensitiveText(input.path))}`);
    }
    if (hasNonEmptyRecord(input.query)) {
      lines.push("- **Query:**");
      lines.push(renderJsonBlock(redactSpecQuery(input.query as Record<string, unknown>)));
    }
    if (hasNonEmptyRecord(input.headers)) {
      const safeHeaders = redactSpecHeaders(input.headers);
      if (hasNonEmptyRecord(safeHeaders)) {
        lines.push("- **Request Headers:**");
        lines.push(renderJsonBlock(safeHeaders));
      }
    }
    if (input.body !== undefined && input.body !== null) {
      if (typeof input.body === "string") {
        pushTextAssertionBlock(lines, "Request Body", redactSensitiveText(input.body));
      } else {
        lines.push("- **Request Body:**");
        lines.push(renderJsonBlock(redactPluginSpecValue(input.body), true));
      }
    }
  } else {
    if (Array.isArray(input.args)) {
      lines.push(`- **Args:** ${redactCommandArgsForSpec(input.args)}`);
    }
    if (hasNonEmptyRecord(input.env)) {
      lines.push("- **Env:**");
      lines.push(renderJsonBlock(redactPluginSpecValue(input.env)));
    }
    if (typeof input.cwd === "string" && input.cwd.length > 0) {
      lines.push(`- **Working Directory:** ${inlineCode(redactSensitiveText(input.cwd))}`);
    }
  }
  if (hasNonEmptyRecord(input.vars)) {
    const safeVars: Record<string, string> = {};
    for (const [k, v] of Object.entries(redactSpecVars(input.vars as Record<string, string>))) {
      safeVars[k] = redactSensitiveText(v);
    }
    lines.push("- **Variables:**");
    lines.push(renderJsonBlock(safeVars));
  }
  if (typeof input.runs === "number" && Number.isFinite(input.runs)) {
    lines.push(`- **Runs:** \`${input.runs}\``);
  }
  if (typeof input.warmupRuns === "number" && Number.isFinite(input.warmupRuns)) {
    lines.push(`- **Warmup Runs:** \`${input.warmupRuns}\``);
  }
  if (typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)) {
    lines.push(`- **Timeout (ms):** \`${input.timeoutMs}\``);
  }
  if (expected.status !== undefined) {
    lines.push(`- **Expected Status:** ${formatNumberOrArray(expected.status)}`);
  }
  if (expected.exitCode !== undefined) {
    lines.push(`- **Expected Exit Code:** ${formatNumberOrArray(expected.exitCode)}`);
  }
  const budgetLabels: Array<[keyof typeof expected, string]> = [
    ["maxP50Ms", "Max P50 Latency (ms)"],
    ["maxP95Ms", "Max P95 Latency (ms)"],
    ["maxP99Ms", "Max P99 Latency (ms)"],
    ["maxMeanMs", "Max Mean Latency (ms)"],
    ["maxDurationMs", "Max Duration (ms)"],
    ["minBytes", "Min Payload Bytes"],
    ["maxBytes", "Max Payload Bytes"],
    ["maxErrorRate", "Max Error Rate"]
  ];
  for (const [key, label] of budgetLabels) {
    const val = expected[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      lines.push(`- **${label}:** \`${val}\``);
    }
  }
}

function renderGenericPluginInvariant(lines: string[], inv: Invariant): void {
  const { input, expected, tolerance } = inv;
  if (typeof input.path === "string" && input.path.trim().length > 0) {
    lines.push(`- **Path:** ${inlineCode(redactSensitiveText(input.path))}`);
  }
  if (hasNonEmptyRecord(input)) {
    lines.push("- **Plugin Input:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(input), true));
  }
  if (hasNonEmptyRecord(expected)) {
    lines.push("- **Plugin Expected:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected), true));
  }
  if (hasNonEmptyRecord(tolerance)) {
    lines.push("- **Plugin Tolerance:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(tolerance), true));
  }
}

function renderMcpProtocolInvariant(lines: string[], inv: Invariant): void {
  const { input, expected } = inv;
  const op =
    typeof input.op === "string" && input.op.trim().length > 0
      ? input.op.trim()
      : typeof input.method === "string" && input.method.trim().length > 0
        ? "rpc"
        : typeof input.rawFrame === "string"
          ? "raw"
          : "handshake";
  lines.push(`- **MCP Operation:** ${inlineCode(redactSensitiveText(op))}`);
  if (typeof input.method === "string" && input.method.trim().length > 0) {
    lines.push(`- **Method:** ${inlineCode(redactSensitiveText(input.method.trim()))}`);
  }
  if (typeof input.framing === "string" && input.framing.trim().length > 0) {
    lines.push(`- **Framing:** ${inlineCode(redactSensitiveText(input.framing.trim()))}`);
  }
  if (typeof input.protocolVersion === "string" && input.protocolVersion.trim().length > 0) {
    lines.push(`- **Client Protocol Version:** ${inlineCode(redactSensitiveText(input.protocolVersion.trim()))}`);
  }
  if (input.clientInfo && typeof input.clientInfo === "object" && !Array.isArray(input.clientInfo)) {
    lines.push(`- **Client Info:** ${inlineCode(stableJson(redactPluginSpecValue(input.clientInfo), 0))}`);
  }
  if (input.params !== undefined) {
    lines.push("- **Params:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(input.params), true));
  }
  if (typeof input.rawFrame === "string") {
    pushTextAssertionBlock(lines, "Raw Frame", redactSensitiveText(input.rawFrame));
  }
  if (hasNonEmptyRecord(input.env)) {
    lines.push("- **Env:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(input.env)));
  }
  if (hasNonEmptyRecord(input.vars)) {
    const safeVars: Record<string, string> = {};
    for (const [k, v] of Object.entries(redactSpecVars(input.vars as Record<string, string>))) {
      safeVars[k] = redactSensitiveText(v);
    }
    lines.push("- **Variables:**");
    lines.push(renderJsonBlock(safeVars));
  }
  if (typeof input.cwd === "string" && input.cwd.length > 0) {
    lines.push(`- **Working Directory:** ${inlineCode(redactSensitiveText(input.cwd))}`);
  }
  if (typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)) {
    lines.push(`- **Timeout (ms):** \`${input.timeoutMs}\``);
  }

  if (typeof expected.protocolVersion === "string") {
    lines.push(`- **Expected Protocol Version:** ${inlineCode(redactSensitiveText(expected.protocolVersion))}`);
  } else if (Array.isArray(expected.protocolVersion) && expected.protocolVersion.length > 0) {
    lines.push(
      `- **Expected Protocol Version:** ${expected.protocolVersion.map((v) => inlineCode(redactSensitiveText(String(v)))).join(" or ")}`
    );
  }
  if (Array.isArray(expected.capabilities) && expected.capabilities.length > 0) {
    lines.push(
      `- **Expected Capabilities:** ${expected.capabilities.map((c) => inlineCode(redactSensitiveText(String(c)))).join(", ")}`
    );
  }
  if (expected.serverInfo && typeof expected.serverInfo === "object" && !Array.isArray(expected.serverInfo)) {
    lines.push(`- **Expected Server Info:** ${inlineCode(stableJson(redactPluginSpecValue(expected.serverInfo), 0))}`);
  }
  if (Array.isArray(expected.exactToolNames) && expected.exactToolNames.length > 0) {
    lines.push(
      `- **Exact Tool Names:** ${expected.exactToolNames.map((n) => inlineCode(redactSensitiveText(String(n)))).join(", ")}`
    );
  }
  if (Array.isArray(expected.tools) && expected.tools.length > 0) {
    lines.push("- **Expected Tools:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.tools), true));
  }
  if (Array.isArray(expected.exactResourceUris) && expected.exactResourceUris.length > 0) {
    lines.push(
      `- **Exact Resource URIs:** ${expected.exactResourceUris.map((u) => inlineCode(redactSensitiveText(String(u)))).join(", ")}`
    );
  }
  if (Array.isArray(expected.resources) && expected.resources.length > 0) {
    lines.push("- **Expected Resources:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.resources), true));
  }
  if (Array.isArray(expected.exactPromptNames) && expected.exactPromptNames.length > 0) {
    lines.push(
      `- **Exact Prompt Names:** ${expected.exactPromptNames.map((n) => inlineCode(redactSensitiveText(String(n)))).join(", ")}`
    );
  }
  if (Array.isArray(expected.prompts) && expected.prompts.length > 0) {
    lines.push("- **Expected Prompts:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.prompts), true));
  }
  if (typeof expected.expectRpcError === "boolean") {
    lines.push(`- **Expect RPC Error:** \`${String(expected.expectRpcError)}\``);
  }
  if (expected.rpcErrorCode !== undefined) {
    lines.push(`- **Expected RPC Error Code:** ${formatNumberOrArray(expected.rpcErrorCode)}`);
  }
  if (typeof expected.expectToolIsError === "boolean") {
    lines.push(`- **Expect Tool isError:** \`${String(expected.expectToolIsError)}\``);
  }
  if (typeof expected.allowToolOrRpcError === "boolean") {
    lines.push(`- **Allow Tool or RPC Error:** \`${String(expected.allowToolOrRpcError)}\``);
  }
  if (expected.jsonSchema !== undefined) {
    lines.push("- **JSON Schema:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSchema), true));
  }
  if (expected.jsonSubset !== undefined) {
    lines.push("- **JSON Subset:**");
    lines.push(renderJsonBlock(redactPluginSpecValue(expected.jsonSubset), true));
  }
  if (Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0) {
    renderJsonPaths(lines, expected.jsonPaths);
  }
  if (Array.isArray(expected.normalize) && expected.normalize.length > 0) {
    lines.push(`- **Normalizers:** ${expected.normalize.map(inlineCode).join(", ")}`);
  }
  if (typeof expected.textExact === "string") {
    pushTextAssertionBlock(lines, "Expected Text Exact", redactSensitiveText(expected.textExact));
  }
  if (Array.isArray(expected.textContains) && expected.textContains.length > 0) {
    lines.push(
      `- **Expected Text Contains:** ${expected.textContains.map((t) => inlineCode(redactSensitiveText(String(t)))).join(", ")}`
    );
  }
  if (typeof expected.maxLatencyMs === "number" && Number.isFinite(expected.maxLatencyMs)) {
    lines.push(`- **Max Latency (ms):** \`${expected.maxLatencyMs}\``);
  }
  if (typeof expected.requireCleanStdout === "boolean") {
    lines.push(`- **Require Clean Stdout:** \`${String(expected.requireCleanStdout)}\``);
  }
  if (typeof expected.mustSurviveAfter === "boolean") {
    lines.push(`- **Must Survive After:** \`${String(expected.mustSurviveAfter)}\``);
  }
}

function renderInvariantSection(inv: Invariant): string {
  const lines: string[] = [`### ${escapeFence(normalizeNewlines(redactSensitiveText(inv.id)))} (${inv.type}, ${inv.severity})`];

  if (typeof inv.description === "string" && inv.description.length > 0) {
    lines.push(`- **Description:** ${escapeFence(normalizeNewlines(redactSensitiveText(inv.description)))}`);
  }
  if (Array.isArray(inv.tags) && inv.tags.length > 0) {
    lines.push(`- **Tags:** ${inv.tags.map((t) => inlineCode(redactSensitiveText(String(t)))).join(", ")}`);
  }

  switch (inv.type) {
    case "command":
      renderCommandInvariant(lines, inv);
      break;
    case "web_route":
    case "web_flow":
    case "web_network":
      renderWebInvariant(lines, inv);
      break;
    case "web_ui_states":
      renderWebUiStatesInvariant(lines, inv);
      break;
    case "http":
      renderHttpInvariant(lines, inv);
      break;
    case "http_workflow":
      renderHttpWorkflowInvariant(lines, inv);
      break;
    case "http_stream":
      renderHttpStreamInvariant(lines, inv);
      break;
    case "ws_protocol":
      renderWsProtocolInvariant(lines, inv);
      break;
    case "perf_budget":
      renderPerfBudgetInvariant(lines, inv);
      break;
    case "image_layout":
    case "image_perceptual":
      renderImageInvariant(lines, inv);
      break;
    case "video_timeline":
      renderVideoTimelineInvariant(lines, inv);
      break;
    case "repo_exports":
      renderRepoExportsInvariant(lines, inv);
      break;
    case "mcp_protocol":
      renderMcpProtocolInvariant(lines, inv);
      break;
    case "plugin_svg_a11y":
      renderPluginSvgA11yInvariant(lines, inv);
      break;
    case "plugin_state_file":
      renderPluginStateFileInvariant(lines, inv);
      break;
    default: {
      renderGenericPluginInvariant(lines, inv);
      break;
    }
  }

  return lines.join("\n");
}

function renderFixturesSection(fixtures: ContractFixtures | undefined): string | null {
  if (!fixtures || typeof fixtures !== "object" || Array.isArray(fixtures)) return null;
  const seedCount = Array.isArray(fixtures.seedFiles) ? fixtures.seedFiles.length : 0;
  const snapshotCount = Array.isArray(fixtures.snapshotPaths) ? fixtures.snapshotPaths.length : 0;
  const httpSetupCount = Array.isArray(fixtures.httpSetup) ? fixtures.httpSetup.length : 0;
  const httpTeardownCount = Array.isArray(fixtures.httpTeardown) ? fixtures.httpTeardown.length : 0;
  const cmdSetupCount = Array.isArray(fixtures.commandSetup) ? fixtures.commandSetup.length : 0;
  const cmdTeardownCount = Array.isArray(fixtures.commandTeardown) ? fixtures.commandTeardown.length : 0;
  if (seedCount + snapshotCount + httpSetupCount + httpTeardownCount + cmdSetupCount + cmdTeardownCount === 0) {
    return null;
  }

  return [
    "## Fixtures & Rollback",
    "Declarative workspace fixtures run before verification and roll back afterward (values, file contents, and sensitive headers are omitted from this spec).",
    "",
    "| Phase | Count |",
    "| :--- | :--- |",
    `| Seed Files | ${seedCount} |`,
    `| Snapshot Paths | ${snapshotCount} |`,
    `| HTTP Setup / Teardown Hooks | ${httpSetupCount} / ${httpTeardownCount} |`,
    `| Command Setup / Teardown Hooks | ${cmdSetupCount} / ${cmdTeardownCount} |`
  ].join("\n");
}

function renderSlicesSection(slices: ContractSlice[], holdoutIds: Set<string>): string {
  const lines: string[] = ["## Slices"];
  if (slices.length === 0) {
    lines.push("No explicit slices defined (verify evaluates all visible invariants).");
    return lines.join("\n");
  }

  lines.push("| ID | Title | Dependencies | Invariant IDs |");
  lines.push("| :--- | :--- | :--- | :--- |");
  for (const slice of slices) {
    const deps =
      Array.isArray(slice.dependsOn) && slice.dependsOn.length > 0
        ? slice.dependsOn.map(inlineCode).join(", ")
        : "(none)";
    const visibleSliceInvariants = (Array.isArray(slice.invariantIds) ? slice.invariantIds : []).filter(
      (id) => !holdoutIds.has(id)
    );
    const invIdsText =
      visibleSliceInvariants.length > 0 ? visibleSliceInvariants.map(inlineCode).join(", ") : "(none)";
    lines.push(`| ${escapeTableCell(slice.id)} | ${escapeTableCell(slice.title)} | ${deps} | ${invIdsText} |`);
  }
  return lines.join("\n");
}

export function buildSpecMarkdown(contract: ContractV02, holdoutCount?: number): string {
  const allInvariants = Array.isArray(contract.invariants) ? contract.invariants : [];
  const visible = allInvariants.filter((inv) => inv.holdout !== true);
  const holdoutIds = new Set(allInvariants.filter((inv) => inv.holdout === true).map((inv) => inv.id));
  const inlineHoldouts = allInvariants.length - visible.length;
  const totalHoldouts =
    typeof holdoutCount === "number" && Number.isFinite(holdoutCount) && holdoutCount > 0
      ? Math.max(Math.floor(holdoutCount), inlineHoldouts)
      : inlineHoldouts;

  const domains = Array.isArray(contract.target.domains) && contract.target.domains.length > 0
    ? contract.target.domains.join(", ")
    : "(none)";
  const sources =
    Array.isArray(contract.target.sources) && contract.target.sources.length > 0
      ? escapeTableCell(
          contract.target.sources.map((s) => `${redactSensitiveText(s.kind)}: ${redactSensitiveText(s.ref)}`).join("; ")
        )
      : "(none)";

  const headerLines = [
    `# ${escapeFence(normalizeNewlines(redactSensitiveText(contract.target.name)))} — Re-Implementation Specification`,
    "",
    "| Property | Value |",
    "| :--- | :--- |",
    `| Domains | ${escapeTableCell(domains)} |`,
    `| Sources | ${sources} |`,
    `| Hard Parity Threshold | ${contract.thresholds.hardBehavioralParity} |`,
    `| Soft Parity Threshold | ${contract.thresholds.softPerceptualParity} |`,
    `| Soft Gate Mode | ${escapeTableCell(contract.thresholds.softGateMode)} |`,
    `| Visible Invariants | ${visible.length} |`
  ];

  const rulesLines = [
    "## Zero-Assumption Contract Rules",
    "- Every parameter default, exit code, stdout/stderr assertion, JSON schema field, route landmark, API expectation, and layout constraint listed below is binding.",
    "- Do not assume undocumented flags, routes, defaults, or output formats.",
    "- Internal implementation structure is unconstrained unless explicitly required by a `repo_exports` invariant.",
    "- Never edit `.vibecode/contract.json` or attempt to locate holdout tests outside the workspace."
  ];

  const slices = Array.isArray(contract.slices) ? contract.slices : [];
  const slicesSection = renderSlicesSection(slices, holdoutIds);
  const fixturesSection = renderFixturesSection(contract.fixtures);

  const visibleLines = ["## Visible Invariants"];
  if (visible.length === 0) {
    visibleLines.push("No visible invariants defined.");
  } else {
    for (const inv of visible) {
      visibleLines.push(renderInvariantSection(inv));
    }
  }

  const holdoutLines = [
    "## Holdout Verification",
    `> ${totalHoldouts} unseen holdout invariants (negative inputs, boundary cases) are stored in an isolated external vault outside this workspace and verified during \`vibecode-anything verify\`.`
  ];

  const sections = [
    headerLines.join("\n"),
    rulesLines.join("\n"),
    slicesSection,
    ...(fixturesSection ? [fixturesSection] : []),
    visibleLines.join("\n\n"),
    holdoutLines.join("\n")
  ];

  return `${sections.join("\n\n")}\n`;
}

export function writeSpecFile(workspaceDir: string, options: WriteSpecOptions): string {
  const outPath = options.outPath
    ? path.resolve(workspaceDir, options.outPath)
    : resolveWorkspace(workspaceDir).specPath;
  const md = buildSpecMarkdown(options.contract, options.holdoutCount);
  return writeTextFileAtomically(outPath, md);
}
