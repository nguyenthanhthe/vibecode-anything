/**
 * Zero-dependency root-cause failure triage, spatial visual enrichment,
 * repair-brief generation, and terminal pretty formatting.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeBBoxShiftVectors,
  computeSpatialHeatmapFromFiles,
  type BBoxShiftVector,
  type SpatialHeatmapResult
} from "./spatial.js";
import type {
  AntiCheatReport,
  BBox,
  ContractV02,
  Invariant,
  InvariantResult,
  LayoutRegion,
  MatchedRegion,
  ParityReport,
  WebBoundingBox
} from "../core/types.js";

export type FailureCategory =
  | "OFF_BY_ONE"
  | "MISSING_FLAG"
  | "SCHEMA_DRIFT"
  | "AUTH_FAILURE"
  | "LAYOUT_SHIFT"
  | "COLOR_CONTRAST_FAIL"
  | "STATE_ORDER_BROKEN"
  | "STREAM_TRUNCATED"
  | "FLAKY_NONDETERMINISM"
  | "ANTI_CHEAT_VIOLATION"
  | "ADAPTER_UNAVAILABLE"
  | "BEHAVIORAL_MISMATCH";

export type DiagnosisConfidence = "high" | "medium" | "low";

export interface FailureClassification {
  category: FailureCategory;
  confidence: DiagnosisConfidence;
  headline: string;
  suggestedFix: string;
}

export interface DiagnosisItem {
  invariantId: string;
  type: string;
  severity: string;
  status: string;
  category: FailureCategory;
  confidence: DiagnosisConfidence;
  redacted: boolean;
  headline: string;
  evidence: string[];
  suggestedFix: string;
  repro?: string;
  spatialHeatmap?: SpatialHeatmapResult;
  bboxShifts?: BBoxShiftVector[];
}

export interface DiagnosisReport {
  ok: boolean;
  contractName: string;
  gate: string;
  totalDiagnosed: number;
  categoryCounts: Record<string, number>;
  items: DiagnosisItem[];
  repairBrief: string;
  generatedAt: string;
}

export interface DiagnoseReportOptions {
  contract?: ContractV02;
  cwd?: string;
  maxEvidencePerItem?: number;
  maxBriefChars?: number;
  includeVisualHeatmap?: boolean;
}

export interface FormatPrettyDiagnosisOptions {
  color?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

const DEFAULT_MAX_EVIDENCE = 4;
const DEFAULT_MAX_BRIEF_CHARS = 2400;
const REDACTED_HOLDOUT_TOKEN = "[REDACTED_HOLDOUT]";

// Linear-time (ReDoS-safe) sanitization patterns.
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const TOKEN_SCAN_RE = /[^\s"'`<>()[\]{}]+/g;
const HOLDOUT_FILE_RE = /(?:^|[\\/])holdouts?(?:-[a-z0-9._-]+)?\.json(?:$|[?#:,;])|\bholdouts?(?:-[a-z0-9._-]+)?\.json\b/i;
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]{1,15}:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access_token|id_token|refresh_token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_COOKIE_RE = /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["']\s*[:=]\s*["'])([^"'\r\n]+)(["'])/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|password|passwd)\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const SENSITIVE_ASSIGN_RE = /(\b(?:secret|token|jwt)\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;})&#]+)/gi;
const AUTH_SCHEME_TOKEN_RE = /(\b(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{4,})/gi;
const STANDALONE_API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

// Linear-time classification patterns.
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EPOCH_MS_RE = /\b1[6-9]\d{11}\b/g;
const TEMP_PATH_RE = /(?:\/(?:tmp|var\/folders)\/[^\s"'`,;]+|[A-Za-z]:\\Users\\[^\\\s"'`,;]+(?:\\AppData\\Local)?\\Temp\\[^\s"'`,;]+)/gi;
const PID_RE = /\bpid\s*[:=]\s*\d+\b/gi;
const INT_TOKEN_RE = /-?\d+/g;
const CLI_FLAG_TOKEN_RE = /(?:^|[\s"'`(])(--[A-Za-z0-9][A-Za-z0-9_-]*|-[A-Za-z])\b/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function sanitizeText(input: string): string {
  return String(input)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(TOKEN_SCAN_RE, (tok) =>
      tok.toLowerCase().includes(".vibecode-vault") || HOLDOUT_FILE_RE.test(tok) ? "[REDACTED_VAULT]" : tok
    )
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_ASSIGN_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_TOKEN_RE, "$1[REDACTED]")
    .replace(STANDALONE_API_KEY_RE, "[REDACTED]");
}

function sanitizeLine(input: string): string {
  return sanitizeText(input).replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function makeCls(
  category: FailureCategory,
  confidence: DiagnosisConfidence,
  headline: string,
  suggestedFix: string
): FailureClassification {
  return { category, confidence, headline: sanitizeLine(headline), suggestedFix: sanitizeLine(suggestedFix) };
}

function isRedactedHoldout(result: InvariantResult, invariant?: Invariant): boolean {
  const raw = result as unknown as Record<string, unknown>;
  return (
    raw.redacted === true ||
    raw.holdout === true ||
    result.metrics?.redacted === true ||
    result.metrics?.holdout === true ||
    invariant?.holdout === true
  );
}

function extractUnifiedDiff(diff: Record<string, unknown> | undefined): string | null {
  if (!isRecord(diff)) return null;
  for (const c of [
    diff.unified,
    isRecord(diff.goldenStdout) ? diff.goldenStdout.unified : undefined,
    isRecord(diff.stdout) ? diff.stdout.unified : undefined,
    isRecord(diff.body) ? diff.body.unified : undefined
  ]) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return null;
}

function extractDiffEntries(result: InvariantResult): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const key of ["jsonPaths", "jsonSubset"] as const) {
    const arr = result.diff?.[key];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      if (isRecord(entry)) out.push(entry);
    }
  }
  return out;
}

function parseUnifiedDiff(unified: string): { removed: string[]; added: string[]; contextCount: number } {
  const removed: string[] = [];
  const added: string[] = [];
  let contextCount = 0;
  for (const line of unified.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) continue;
    if (line.startsWith("-")) removed.push(line.slice(1));
    else if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith(" ")) contextCount++;
  }
  return { removed, added, contextCount };
}

function collectRawSignals(result: InvariantResult): { failures: string[]; text: string; unified: string | null } {
  const failures: string[] = [];
  for (const f of result.failures || []) {
    if (typeof f === "string" && f.trim()) failures.push(f.trim());
  }
  if (typeof result.reason === "string" && result.reason.trim()) failures.push(result.reason.trim());
  if (typeof result.diagnostic?.message === "string" && result.diagnostic.message.trim()) {
    failures.push(result.diagnostic.message.trim());
  }
  const unified = extractUnifiedDiff(result.diff);
  return { failures, text: unified ? `${failures.join("\n")}\n${unified}` : failures.join("\n"), unified };
}

function hasDistinctMatches(text: string, re: RegExp, minCount = 2): boolean {
  const copy = new RegExp(re.source, re.flags);
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = copy.exec(text)) !== null) {
    seen.add(m[0].toLowerCase());
    if (seen.size >= minCount) return true;
  }
  return false;
}

function matchesDynamicToken(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (new RegExp(ISO_TS_RE.source).test(value) ||
      new RegExp(UUID_RE.source, "i").test(value) ||
      new RegExp(TEMP_PATH_RE.source, "i").test(value))
  );
}

function hasDynamicDrift(result: InvariantResult, text: string): boolean {
  if (
    /\blatency\s+\d+ms\s*>\s*maxLatencyMs\b/i.test(text) ||
    /\b(?:flaky|nondeterminis[a-z]*|non-determinis[a-z]*|intermittent|timestamp\s+drift|uuid\s+(?:drift|mismatch))\b/i.test(
      text
    )
  ) {
    return true;
  }
  if (
    hasDistinctMatches(text, ISO_TS_RE) ||
    hasDistinctMatches(text, UUID_RE) ||
    hasDistinctMatches(text, EPOCH_MS_RE) ||
    hasDistinctMatches(text, TEMP_PATH_RE) ||
    hasDistinctMatches(text, PID_RE)
  ) {
    return true;
  }
  return extractDiffEntries(result).some(
    (e) => e.expected !== e.actual && matchesDynamicToken(e.expected) && matchesDynamicToken(e.actual)
  );
}

function linePairOffByOne(a: string, b: string): { expected: number; actual: number } | null {
  const numsA = [...a.matchAll(INT_TOKEN_RE)];
  const numsB = [...b.matchAll(INT_TOKEN_RE)];
  if (numsA.length === 0 || numsA.length !== numsB.length) return null;
  if (a.replace(INT_TOKEN_RE, "#") !== b.replace(INT_TOKEN_RE, "#")) return null;
  let found: { expected: number; actual: number } | null = null;
  for (let i = 0; i < numsA.length; i++) {
    const va = Number.parseInt(numsA[i][0], 10);
    const vb = Number.parseInt(numsB[i][0], 10);
    if (va === vb) continue;
    if (Math.abs(va - vb) === 1 && !found) found = { expected: va, actual: vb };
    else return null;
  }
  return found;
}

function detectOffByOne(
  result: InvariantResult,
  failures: readonly string[],
  unified: string | null
): { high: boolean; detail: string } | null {
  for (const e of extractDiffEntries(result)) {
    if (
      typeof e.expected === "number" &&
      typeof e.actual === "number" &&
      Number.isInteger(e.expected) &&
      Number.isInteger(e.actual) &&
      Math.abs(e.expected - e.actual) === 1
    ) {
      const p = typeof e.path === "string" ? e.path : "$";
      return { high: true, detail: `${p} expected ${e.expected}, got ${e.actual} (delta +/-1)` };
    }
  }
  for (const line of failures) {
    if (/^\s*(?:exitCode|status)\s+expected\b/i.test(line)) continue;
    const expGot = /\bexpected\s+(?:count\s+|length\s+)?(-?\d+)\s*,\s*(?:got|found|actual)\s+(-?\d+)\b/i.exec(line);
    if (expGot && Math.abs(Number.parseInt(expGot[1], 10) - Number.parseInt(expGot[2], 10)) === 1) {
      return { high: true, detail: `expected ${expGot[1]}, got ${expGot[2]} (off by 1)` };
    }
    const foundLt = /\bfound\s+(-?\d+)\s*<\s*(-?\d+)\b/i.exec(line);
    if (foundLt) {
      const a = Number.parseInt(foundLt[1], 10);
      const b = Number.parseInt(foundLt[2], 10);
      if (b >= 2 && Math.abs(a - b) === 1) return { high: true, detail: `found ${a}, expected at least ${b} (off by 1)` };
    }
    if (/\b(?:off[- ]by[- ]one|fencepost|index\s+out\s+of\s+(?:bounds|range))\b/i.test(line)) {
      return { high: true, detail: line };
    }
  }
  if (unified) {
    const { removed, added, contextCount } = parseUnifiedDiff(unified);
    if (removed.length > 0 && removed.length === added.length && removed.length <= 4) {
      for (let i = 0; i < removed.length; i++) {
        const pair = linePairOffByOne(removed[i], added[i]);
        if (pair) return { high: true, detail: `output value expected ${pair.expected}, got ${pair.actual} (off by 1)` };
      }
    }
    if (added.length + removed.length === 1 && contextCount >= 1) {
      return { high: false, detail: `golden diff has ${removed.length === 1 ? "missing" : "extra"} 1 boundary line` };
    }
  }
  if (isRecord(result.diff)) {
    for (const h of [result.diff, result.diff.goldenStdout, result.diff.stdout, result.diff.body]) {
      if (isRecord(h) && typeof h.added === "number" && typeof h.removed === "number" && h.added + h.removed === 1) {
        return { high: false, detail: `output boundary drift (${h.removed === 1 ? "1 line removed" : "1 line added"})` };
      }
    }
  }
  return null;
}

function hasReorderedItems(result: InvariantResult, unified: string | null): boolean {
  if (unified) {
    const { removed, added } = parseUnifiedDiff(unified);
    if (removed.length >= 2 && removed.length === added.length) {
      const rSorted = [...removed].sort();
      const aSorted = [...added].sort();
      if (rSorted.every((line, i) => line === aSorted[i])) return true;
    }
  }
  return extractDiffEntries(result).some((e) => {
    if (!Array.isArray(e.expected) || !Array.isArray(e.actual) || e.expected.length < 2 || e.expected.length !== e.actual.length) {
      return false;
    }
    const eSorted = e.expected.map((v) => JSON.stringify(v)).sort();
    const aSorted = e.actual.map((v) => JSON.stringify(v)).sort();
    return eSorted.every((v, i) => v === aSorted[i]);
  });
}

function primaryFailureLine(failures: readonly string[], fallback: string): string {
  const clean = sanitizeLine(failures[0] || fallback);
  return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
}

export function classifyFailure(result: InvariantResult, invariant?: Invariant): FailureClassification {
  const redacted = isRedactedHoldout(result, invariant);
  const diagCode = result.diagnostic?.code;

  // 1. Anti-cheat integrity violation.
  if (
    result.type === "anti_cheat" ||
    diagCode === "CONTRACT_TAMPERED" ||
    (!redacted && /\b(?:STUB_CONSTANT_OUTPUT|HOLDOUT_OVERFIT_SUSPECTED|anti[-_ ]?cheat|tampered)\b/i.test(collectRawSignals(result).text))
  ) {
    const head = redacted
      ? "Anti-cheat integrity violation detected"
      : `Anti-cheat violation: ${primaryFailureLine(result.failures || [], result.reason || "suspected stubbing or tampering")}`;
    return makeCls(
      "ANTI_CHEAT_VIOLATION",
      "high",
      head,
      "Remove hardcoded/stubbed responses or contract tampering and implement real domain logic that generalizes across unseen inputs."
    );
  }

  // 2. Optional adapter unavailable.
  if (
    diagCode === "ADAPTER_MISSING" ||
    diagCode === "ADAPTER_DEGRADED" ||
    (!redacted &&
      result.status === "skipped" &&
      /\b(?:ADAPTER_MISSING|requires\s+(?:playwright|ffmpeg|sharp)|without\s+the\s+optional\s+['"]?sharp|missing\s+adapter|not\s+installed)\b/i.test(
        collectRawSignals(result).text
      ))
  ) {
    const adapter = result.diagnostic?.adapter ? sanitizeLine(result.diagnostic.adapter) : "optional adapter";
    const fixParts = [
      result.diagnostic?.installHint ? `Install via \`${sanitizeLine(result.diagnostic.installHint)}\`.` : "",
      result.diagnostic?.fallbackHint ? sanitizeLine(result.diagnostic.fallbackHint) : ""
    ].filter(Boolean);
    return makeCls(
      "ADAPTER_UNAVAILABLE",
      "high",
      redacted
        ? `Optional adapter unavailable (${adapter})`
        : `Adapter unavailable (${adapter}): ${primaryFailureLine(result.failures || [], result.reason || result.diagnostic?.message || "missing dependency")}`,
      fixParts.join(" ") || "Install the missing optional adapter (Playwright, ffmpeg, or sharp) or supply a supported fallback target."
    );
  }

  // 3. Strict holdout guard: NEVER inspect failures, diff, repro, or expected values.
  if (redacted) {
    const hint = typeof invariant?.holdoutHint === "string" && invariant.holdoutHint.trim() ? sanitizeLine(invariant.holdoutHint) : "";
    const statusCode = typeof result.metrics?.status === "number" ? result.metrics.status : null;
    if (statusCode === 401 || statusCode === 403) {
      return makeCls(
        "AUTH_FAILURE",
        "medium",
        hint ? `Holdout auth failure (HTTP ${statusCode}): ${hint} (details redacted)` : `Holdout invariant failed with HTTP ${statusCode} (expected details redacted)`,
        "Verify authentication headers, session state, and route authorization handling without hardcoding probe paths."
      );
    }
    return makeCls(
      "BEHAVIORAL_MISMATCH",
      "low",
      hint ? `Holdout invariant failed: ${hint} (details redacted)` : "Holdout invariant failed (expected details redacted)",
      hint
        ? `Address hidden holdout behavior (${hint}) with general logic rather than overfitting to visible probes.`
        : "Generalize implementation behavior for unseen edge cases; avoid overfitting to visible probes."
    );
  }

  const { failures, text, unified } = collectRawSignals(result);
  const firstLine = primaryFailureLine(failures, `invariant ${result.id} ${result.status}`);
  const metricStatus = typeof result.metrics?.status === "number" ? result.metrics.status : null;

  // 4. Authentication / authorization failure.
  const isHttpAuth =
    metricStatus === 401 ||
    metricStatus === 403 ||
    /\bstatus\s+expected\b[^\n]{0,120}\bgot\s+(?:401|403)\b/i.test(text) ||
    /\bstatus\s+expected\s+\[?\s*(?:401|403)\b/i.test(text);
  if (
    isHttpAuth ||
    /\b(?:unauthorized|forbidden|authentication\s+(?:failed|required)|invalid\s+(?:token|credentials?|api[_ -]?key)|missing\s+(?:authorization|auth\s+header|bearer|session|credentials?)|access\s+denied)\b/i.test(
      text
    )
  ) {
    return makeCls(
      "AUTH_FAILURE",
      isHttpAuth ? "high" : "medium",
      `Authentication/authorization failed: ${firstLine}`,
      "Check auth middleware, Authorization/API-key headers, cookies/storageState, and 401/403 status enforcement."
    );
  }

  // 5. Timeout / stream truncation / premature EOF.
  if (
    diagCode === "EXEC_TIMEOUT" ||
    result.metrics?.timedOut === true ||
    result.metrics?.truncated === true ||
    /\b(?:TIMEOUT:|timed?\s*out|exceeded\s+\d+\s*ms|AbortError|ETIMEDOUT|unexpected\s+end\s+of\s+(?:json|input|stream)|unexpected\s+eof|truncated|premature\s+close|stream\s+(?:ended|aborted|closed)|socket\s+hang\s+up|ECONNRESET)\b/i.test(
      text
    )
  ) {
    return makeCls(
      "STREAM_TRUNCATED",
      "high",
      `Execution timed out or stream truncated: ${firstLine}`,
      "Flush stdout/HTTP response streams completely, resolve hanging promises/handles cleanly, and finish within timeoutMs."
    );
  }

  // 6. Missing or unrecognized CLI flag/option.
  const explicitMissingFlag =
    /\b(?:unknown|unrecognized|invalid|unsupported|unexpected|missing)\s+(?:cli\s+)?(?:option|flag|switch|subcommand)\b/i.test(text) ||
    /\b(?:no\s+such\s+option|bad\s+option|flag\s+provided\s+but\s+not\s+defined|requires\s+an?\s+argument|missing\s+required\s+(?:flag|option|argument))\b/i.test(
      text
    );
  const invFlagArgs = (invariant?.input?.args || []).filter((a) => typeof a === "string" && /^--?[A-Za-z]/.test(a));
  const exit2WithFlag =
    result.type === "command" &&
    (result.metrics?.exitCode === 2 || /\bexitCode\s+expected\s+\[?0\]?\s*,\s*got\s+2\b/i.test(text)) &&
    (invFlagArgs.length > 0 || CLI_FLAG_TOKEN_RE.test(text) || /\busage:/i.test(text));
  if (explicitMissingFlag || exit2WithFlag) {
    const flagHint = CLI_FLAG_TOKEN_RE.exec(text)?.[1] || invFlagArgs[0];
    return makeCls(
      "MISSING_FLAG",
      explicitMissingFlag ? "high" : "medium",
      flagHint ? `Unrecognized or missing CLI flag ${flagHint}: ${firstLine}` : `CLI flag parsing failed: ${firstLine}`,
      flagHint
        ? `Add CLI argument parser support for \`${flagHint}\` and verify its usage/help handling.`
        : "Implement missing CLI option/flag parsing and ensure unknown-flag errors match the reference."
    );
  }

  // 7. Nondeterministic token or timing drift.
  if (hasDynamicDrift(result, text)) {
    return makeCls(
      "FLAKY_NONDETERMINISM",
      "high",
      `Nondeterministic output or timing drift: ${firstLine}`,
      'Stabilize clocks/IDs/temp paths in the target, or configure contract normalize modes ("timestamps", "paths"), regex jsonPath matchers, or maxLatencyMs headroom.'
    );
  }

  // 8. Off-by-one boundary error.
  const offByOne = detectOffByOne(result, failures, unified);
  if (offByOne) {
    return makeCls(
      "OFF_BY_ONE",
      offByOne.high ? "high" : "medium",
      `Off-by-one boundary error: ${offByOne.detail}`,
      "Audit loop bounds (< vs <=), 0-based vs 1-based indexing, slice/pagination limits, and inclusive/exclusive endpoints."
    );
  }

  // 9. JSON/payload schema drift.
  const hasSchemaDiff = Array.isArray(result.diff?.jsonSchema) && result.diff.jsonSchema.length > 0;
  const hasSubsetTypeOrMissing =
    Array.isArray(result.diff?.jsonSubset) &&
    result.diff.jsonSubset.some((e) => isRecord(e) && (e.actual === undefined || typeof e.expected !== typeof e.actual));
  const schemaTextMatch =
    /\b(?:jsonSchema\b|not\s+valid\s+JSON|schema\s+(?:drift|mismatch|error|validation)|missing\s+required\s+(?:property|field|key)|additionalProperties|unexpected\s+(?:property|field)|expected\s+type\b|type\s+mismatch)\b/i.test(
      text
    ) || /\bjsonPath\s+[^:]+:\s*not\s+found\b/i.test(text);
  if (hasSchemaDiff || hasSubsetTypeOrMissing || schemaTextMatch) {
    return makeCls(
      "SCHEMA_DRIFT",
      hasSchemaDiff || schemaTextMatch ? "high" : "medium",
      `JSON/payload schema drift: ${firstLine}`,
      "Align response/output JSON structure, required field names, value types, and serialization with the contract schema."
    );
  }

  // 10. Color / contrast / palette failure.
  const hasExplicitContrast = /\b(?:contrast\s+ratio|color\s+contrast|wcag|luminance\s+contrast|insufficient\s+contrast)\b/i.test(text);
  const hasPaletteSignal = /\b(?:paletteSimilarity|colorDelta|color\s+mismatch|palette\s+mismatch)\b/i.test(text);
  const hasStrongLayoutSignal =
    result.metrics?.dimensionMismatch === true ||
    /\b(?:regionIoU|layoutIoU|dimensionMismatch|width\s+expected|height\s+expected|aspectRatio\s+delta|motion\s+region|layout\s+shift|bounding\s*box|candidate\s+image\s+is\s+blank)\b/i.test(
      text
    );
  if (hasExplicitContrast || (hasPaletteSignal && !hasStrongLayoutSignal)) {
    return makeCls(
      "COLOR_CONTRAST_FAIL",
      "high",
      `Color/contrast parity failed: ${firstLine}`,
      "Match theme/palette hex tokens to the reference and verify foreground/background contrast ratios meet WCAG targets."
    );
  }

  // 11. Visual / layout shift.
  if (
    hasStrongLayoutSignal ||
    /\b(?:ssim\s+[0-9.]+\s*<|diffRatio\s+[0-9.]+\s*>|hammingDistance\s+\d+\s*>|overlap|misalign)\b/i.test(text) ||
    result.type === "image_layout" ||
    result.type === "image_perceptual"
  ) {
    return makeCls(
      "LAYOUT_SHIFT",
      hasStrongLayoutSignal || /\b(?:ssim|diffRatio)\b/i.test(text) ? "high" : "medium",
      `Visual/layout shift detected: ${firstLine}`,
      "Inspect the spatial heatmap quadrants and bbox shift vectors; fix element positioning, dimensions, spacing, and responsive layout."
    );
  }

  // 12. State progression / ordering failure.
  if (
    result.type === "video_timeline" ||
    result.type === "web_flow" ||
    /\b(?:monotonic|out\s+of\s+order|state\s+order|wrong\s+order|sequence\s+mismatch|transition\s+failed|step\s+\S+\s+failed|finalUrl\b[^\n]{0,200}does\s+not\s+include|state\s+\S+\s+not\s+reachable|sort\s+order)\b/i.test(
      text
    ) ||
    hasReorderedItems(result, unified)
  ) {
    return makeCls(
      "STATE_ORDER_BROKEN",
      result.type === "video_timeline" || /\b(?:monotonic|order|step\s+\S+\s+failed)\b/i.test(text) ? "high" : "medium",
      `State progression or ordering broken: ${firstLine}`,
      "Verify state transitions, async step sequencing, route redirects, and deterministic sorting so states appear in the expected order."
    );
  }

  // 13. Fallback behavioral mismatch.
  const fixByType: Record<string, string> = {
    repo_exports: "Create the missing module files and export all expected symbols with matching kinds/signatures.",
    web_route: "Verify route rendering, title/landmark DOM structure, and expected background network requests.",
    web_network: "Verify route rendering, title/landmark DOM structure, and expected background network requests.",
    http: "Compare HTTP status code, headers, and response payload against the reference endpoint behavior.",
    command: "Compare CLI exit code, stdout/stderr, and filesystem side effects against the reference implementation."
  };
  const fallbackFix =
    metricStatus !== null && metricStatus >= 500
      ? "Inspect server error logs/stack traces for the HTTP 5xx response and handle the failing request path cleanly."
      : fixByType[result.type] || "Compare candidate output against the contract expectations and fix the diverging logic.";
  return makeCls("BEHAVIORAL_MISMATCH", failures.length > 0 ? "medium" : "low", `Behavioral mismatch: ${firstLine}`, fallbackFix);
}

function extractAntiCheatReasons(antiCheat: ParityReport["antiCheat"]): string[] {
  if (!antiCheat || typeof antiCheat !== "object") return [];
  const raw = antiCheat as AntiCheatReport & { passed?: unknown; flags?: unknown };
  if (raw.status !== "suspected" && raw.passed !== false) return [];
  const reasons: string[] = [];
  for (const list of [raw.reasons, raw.flags]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim() && !reasons.includes(item.trim())) reasons.push(item.trim());
    }
  }
  return reasons.length > 0 ? reasons : ["Anti-cheat flagged suspected stubbed outputs or holdout overfitting"];
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const normBase = process.platform === "win32" ? baseDir.toLowerCase() : baseDir;
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const rel = path.relative(normBase, normTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveSafeImagePath(candidate: unknown, cwd?: string): string | null {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const raw = candidate.trim();
  if (raw.toLowerCase().includes(".vibecode-vault") || HOLDOUT_FILE_RE.test(raw)) return null;
  const baseDir = path.resolve(cwd || process.cwd());
  const resolved = path.resolve(baseDir, raw);
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
    const realTarget = fs.realpathSync(resolved);
    const realBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir;
    if (!isInsideDir(realBase, realTarget)) return null;
    if (isInsideDir(path.join(os.homedir(), ".vibecode-vault"), realTarget)) return null;
    const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
    if (envVault) {
      const vaultAbs = path.resolve(envVault);
      const realVault = fs.existsSync(vaultAbs) ? fs.realpathSync(vaultAbs) : vaultAbs;
      if (isInsideDir(realVault, realTarget)) return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function toLayoutRegions(raw: unknown): LayoutRegion[] {
  if (!Array.isArray(raw)) return [];
  const out: LayoutRegion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isRecord(item) || !isRecord(item.bbox)) continue;
    const b = item.bbox as Partial<BBox>;
    if (!(Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.w) && Number.isFinite(b.h))) continue;
    const bb = item as unknown as Partial<LayoutRegion & WebBoundingBox>;
    const id = typeof bb.id === "string" && bb.id ? bb.id : typeof bb.selector === "string" && bb.selector ? bb.selector : `box-${i}`;
    out.push({ id, bbox: { x: b.x!, y: b.y!, w: b.w!, h: b.h! }, ...(bb.kind ? { kind: bb.kind } : {}) });
  }
  return out;
}

function extractBBoxShiftVectors(result: InvariantResult, invariant?: Invariant): BBoxShiftVector[] | undefined {
  const diff = isRecord(result.diff) ? result.diff : undefined;
  const metrics = isRecord(result.metrics) ? result.metrics : undefined;
  const refSources = [diff?.refRegions, diff?.expectedRegions, diff?.expectedBoundingBoxes, invariant?.expected?.regions, invariant?.expected?.boundingBoxes];
  const candSources = [diff?.candRegions, diff?.candidateRegions, diff?.actualRegions, diff?.actualBoundingBoxes, diff?.candBoundingBoxes, metrics?.candidateRegions, metrics?.actualRegions, metrics?.actualBoundingBoxes];
  const refRegions = refSources.map(toLayoutRegions).find((a) => a.length > 0) || [];
  const candRegions = candSources.map(toLayoutRegions).find((a) => a.length > 0) || [];
  if (refRegions.length === 0 || candRegions.length === 0) return undefined;

  const rawMatches = Array.isArray(diff?.matchedRegions) ? diff.matchedRegions : Array.isArray(metrics?.matchedRegions) ? metrics.matchedRegions : [];
  const matches: MatchedRegion[] = [];
  for (const m of rawMatches) {
    if (isRecord(m) && typeof m.refId === "string" && typeof m.candId === "string" && typeof m.iou === "number" && Number.isFinite(m.iou)) {
      matches.push({ refId: m.refId, candId: m.candId, iou: m.iou });
    }
  }
  const shifts = computeBBoxShiftVectors(refRegions, candRegions, matches.length > 0 ? matches : undefined);
  return shifts.length > 0 ? shifts : undefined;
}

function collectEvidence(result: InvariantResult, maxItems: number): string[] {
  const out: string[] = [];
  const push = (raw: string): void => {
    if (out.length >= maxItems) return;
    const clean = sanitizeLine(raw);
    if (clean && !out.includes(clean)) out.push(clean);
  };
  for (const f of result.failures || []) if (typeof f === "string") push(f);
  if (typeof result.reason === "string") push(result.reason);
  if (typeof result.diagnostic?.message === "string") {
    push(`${result.diagnostic.code ? `[${sanitizeLine(result.diagnostic.code)}] ` : ""}${result.diagnostic.message}`);
  }
  if (out.length < maxItems) {
    const unified = extractUnifiedDiff(result.diff);
    if (unified) {
      const preview = unified
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((l) => (l.startsWith("-") || l.startsWith("+")) && !l.startsWith("---") && !l.startsWith("+++"))
        .slice(0, 2)
        .join(" | ");
      if (preview) push(`diff: ${preview}`);
    }
  }
  return out;
}

function priorityRank(item: DiagnosisItem): number {
  if (item.category === "ANTI_CHEAT_VIOLATION") return 0;
  if (item.severity === "hard" && (item.status === "fail" || item.status === "error")) return 1;
  if (item.status === "fail" || item.status === "error") return 2;
  return item.status === "warn" ? 3 : 4;
}

function shouldDiagnoseResult(result: InvariantResult): boolean {
  if (result.status === "fail" || result.status === "error" || result.status === "warn") return true;
  if (result.status === "skipped") {
    return (
      result.diagnostic?.code === "ADAPTER_MISSING" ||
      result.diagnostic?.code === "ADAPTER_DEGRADED" ||
      (typeof result.reason === "string" && /\bADAPTER_MISSING\b/i.test(result.reason))
    );
  }
  return false;
}

function truncateBrief(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = maxChars >= 24 ? "\n... (truncated)" : "...";
  const budget = Math.max(0, maxChars - suffix.length);
  if (budget === 0) return text.slice(0, maxChars);
  const slice = text.slice(0, budget);
  const lastNewline = slice.lastIndexOf("\n");
  const cut = lastNewline > budget * 0.5 ? slice.slice(0, lastNewline) : slice.trimEnd();
  return `${cut}${suffix}`.slice(0, maxChars);
}

export function buildRepairBrief(
  items: readonly DiagnosisItem[],
  report: ParityReport,
  maxBriefChars = DEFAULT_MAX_BRIEF_CHARS
): string {
  const limit = Number.isFinite(maxBriefChars) && maxBriefChars > 0 ? Math.floor(maxBriefChars) : DEFAULT_MAX_BRIEF_CHARS;
  const gate = sanitizeLine(report.gate?.status || "unknown");
  if (items.length === 0) {
    return truncateBrief(sanitizeText(`# Repair Brief\nNo failures, warnings, or missing adapters diagnosed (gate: ${gate}).`), limit);
  }

  const counts = new Map<string, number>();
  for (const it of items) counts.set(it.category, (counts.get(it.category) || 0) + 1);
  const lines: string[] = [
    `# Repair Brief (gate: ${gate} | ${items.length} issue${items.length === 1 ? "" : "s"})`,
    `Categories: ${[...counts.entries()].map(([k, v]) => `${k}: ${v}`).join(", ")}`
  ];

  const isHardPriority = (it: DiagnosisItem): boolean =>
    it.category === "ANTI_CHEAT_VIOLATION" || (it.severity === "hard" && (it.status === "fail" || it.status === "error"));
  const groups: Array<{ title: string; list: DiagnosisItem[] }> = [
    { title: "## Priority: Anti-Cheat & Hard Failures", list: items.filter(isHardPriority) },
    { title: "## Soft Warnings & Failures", list: items.filter((it) => !isHardPriority(it) && it.status !== "skipped") },
    { title: "## Missing Adapters", list: items.filter((it) => it.status === "skipped") }
  ];

  for (const { title, list } of groups) {
    if (list.length === 0) continue;
    lines.push("", title);
    for (const item of list) {
      const tag = item.redacted ? `${item.severity}/${item.status}, holdout-redacted` : `${item.severity}/${item.status}`;
      lines.push(`- **[${item.category}]** \`${sanitizeLine(item.invariantId)}\` (${tag}): ${sanitizeLine(item.headline)}`);
      lines.push(`  - Fix: ${sanitizeLine(item.suggestedFix)}`);
      if (!item.redacted && item.evidence.length > 0) lines.push(`  - Evidence: ${sanitizeLine(item.evidence[0])}`);
      if (!item.redacted && item.spatialHeatmap) lines.push(`  - Spatial: ${sanitizeLine(item.spatialHeatmap.summary)}`);
      if (!item.redacted && item.bboxShifts?.length) {
        const top = item.bboxShifts[0];
        lines.push(`  - BBox shift: ${sanitizeLine(top.refId)} -> ${top.direction} (IoU ${top.iou.toFixed(2)})`);
      }
      if (!item.redacted && item.repro) lines.push(`  - Repro: \`${sanitizeLine(item.repro)}\``);
    }
  }
  return truncateBrief(sanitizeText(lines.join("\n")), limit);
}

export async function diagnoseReport(
  report: ParityReport,
  options: DiagnoseReportOptions = {}
): Promise<DiagnosisReport> {
  const maxEvidence =
    typeof options.maxEvidencePerItem === "number" && Number.isFinite(options.maxEvidencePerItem) && options.maxEvidencePerItem >= 1
      ? Math.floor(options.maxEvidencePerItem)
      : DEFAULT_MAX_EVIDENCE;
  const maxBriefChars =
    typeof options.maxBriefChars === "number" && Number.isFinite(options.maxBriefChars) && options.maxBriefChars > 0
      ? Math.floor(options.maxBriefChars)
      : DEFAULT_MAX_BRIEF_CHARS;
  const includeVisualHeatmap = options.includeVisualHeatmap !== false;

  const invById = new Map<string, Invariant>();
  for (const inv of options.contract?.invariants || []) invById.set(inv.id, inv);

  const items: DiagnosisItem[] = [];
  const antiCheatReasons = extractAntiCheatReasons(report.antiCheat);
  for (let i = 0; i < antiCheatReasons.length; i++) {
    const cleanReason = sanitizeLine(antiCheatReasons[i]);
    items.push({
      invariantId: antiCheatReasons.length === 1 ? "anti-cheat" : `anti-cheat:${i + 1}`,
      type: "anti_cheat",
      severity: "hard",
      status: "fail",
      category: "ANTI_CHEAT_VIOLATION",
      confidence: "high",
      redacted: false,
      headline: cleanReason,
      evidence: [cleanReason],
      suggestedFix: "Remove hardcoded/stubbed outputs or overfitted shortcuts and implement genuine general behavior for all probes."
    });
  }

  for (const result of report.results || []) {
    if (!shouldDiagnoseResult(result)) continue;
    const invariant = invById.get(result.id);
    const redacted = isRedactedHoldout(result, invariant);
    const cls = classifyFailure(result, invariant);

    if (redacted) {
      const hint =
        typeof invariant?.holdoutHint === "string" && invariant.holdoutHint.trim()
          ? `Holdout hint: ${sanitizeLine(invariant.holdoutHint)}`
          : REDACTED_HOLDOUT_TOKEN;
      items.push({
        invariantId: sanitizeLine(result.id),
        type: sanitizeLine(String(result.type)),
        severity: sanitizeLine(String(result.severity)),
        status: sanitizeLine(String(result.status)),
        category: cls.category,
        confidence: cls.confidence,
        redacted: true,
        headline: cls.headline,
        evidence: [hint],
        suggestedFix: cls.suggestedFix
      });
      continue;
    }

    const evidence = collectEvidence(result, maxEvidence);
    const repro = typeof result.repro === "string" && result.repro.trim() ? sanitizeLine(result.repro) : undefined;
    let spatialHeatmap: SpatialHeatmapResult | undefined;
    if (includeVisualHeatmap) {
      const safeRef = resolveSafeImagePath(result.metrics?.referencePath ?? result.diff?.referencePath, options.cwd);
      const safeCand = resolveSafeImagePath(result.metrics?.candidatePath ?? result.diff?.candidatePath, options.cwd);
      if (safeRef && safeCand) {
        const computed = await computeSpatialHeatmapFromFiles(safeRef, safeCand);
        if (computed) {
          spatialHeatmap = computed;
          if (evidence.length < maxEvidence) evidence.push(sanitizeLine(`Spatial heatmap: ${computed.summary}`));
        }
      }
    }

    const bboxShifts = extractBBoxShiftVectors(result, invariant);
    items.push({
      invariantId: sanitizeLine(result.id),
      type: sanitizeLine(String(result.type)),
      severity: sanitizeLine(String(result.severity)),
      status: sanitizeLine(String(result.status)),
      category: cls.category,
      confidence: cls.confidence,
      redacted: false,
      headline: cls.headline,
      evidence,
      suggestedFix: cls.suggestedFix,
      ...(repro ? { repro } : {}),
      ...(spatialHeatmap ? { spatialHeatmap } : {}),
      ...(bboxShifts ? { bboxShifts } : {})
    });
  }

  items.sort((a, b) => priorityRank(a) - priorityRank(b));
  const categoryCounts: Record<string, number> = {};
  for (const item of items) categoryCounts[item.category] = (categoryCounts[item.category] || 0) + 1;

  return {
    ok: items.length === 0 && report.gate?.passed === true,
    contractName: sanitizeLine(options.contract?.target?.name || "unknown"),
    gate: sanitizeLine(report.gate?.status || "fail"),
    totalDiagnosed: items.length,
    categoryCounts,
    items,
    repairBrief: buildRepairBrief(items, report, maxBriefChars),
    generatedAt: new Date().toISOString()
  };
}

export function formatPrettyDiagnosis(
  report: DiagnosisReport,
  options: FormatPrettyDiagnosisOptions = {}
): string {
  const useColor = options.color === true;
  const badge = report.ok
    ? style("[DIAGNOSE OK]", `${ANSI.bold}${ANSI.green}`, useColor)
    : style("[DIAGNOSE]", `${ANSI.bold}${ANSI.red}`, useColor);
  const lines: string[] = [
    `${badge} ${style(sanitizeLine(report.contractName), ANSI.bold, useColor)} ${style(
      `(gate: ${sanitizeLine(report.gate)}, ${report.totalDiagnosed} issue${report.totalDiagnosed === 1 ? "" : "s"})`,
      ANSI.dim,
      useColor
    )}`
  ];

  if (report.totalDiagnosed === 0) {
    lines.push("No failures, warnings, or missing adapters to diagnose.");
    return lines.join("\n");
  }

  lines.push(`Categories: ${Object.entries(report.categoryCounts).map(([k, v]) => `${k}=${v}`).join(", ")}`, "");

  for (const item of report.items) {
    const tone =
      item.category === "ANTI_CHEAT_VIOLATION" || item.status === "fail" || item.status === "error"
        ? `${ANSI.bold}${ANSI.red}`
        : item.status === "warn"
          ? `${ANSI.bold}${ANSI.yellow}`
          : `${ANSI.bold}${ANSI.cyan}`;
    const redactedSuffix = item.redacted ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}` : "";
    lines.push(
      `- ${style(`[${item.category}]`, tone, useColor)} ${sanitizeLine(item.invariantId)} ${style(`(${item.severity}, ${item.status}, ${item.confidence})`, ANSI.dim, useColor)}${redactedSuffix}`,
      `  ${sanitizeLine(item.headline)}`
    );
    for (const ev of item.evidence.slice(0, 2)) lines.push(`  ${style("evidence:", ANSI.dim, useColor)} ${sanitizeLine(ev)}`);
    if (!item.redacted && item.spatialHeatmap) {
      lines.push(`  ${style("spatial:", ANSI.cyan, useColor)} ${sanitizeLine(item.spatialHeatmap.summary)}`);
      for (const gridLine of item.spatialHeatmap.asciiGrid.split("\n")) lines.push(`    ${gridLine}`);
    }
    if (!item.redacted && item.bboxShifts?.length) {
      for (const s of item.bboxShifts.slice(0, 3)) {
        lines.push(`  ${style("shift:", ANSI.cyan, useColor)} ${sanitizeLine(s.refId)} -> ${s.direction} (IoU ${s.iou.toFixed(2)})`);
      }
    }
    lines.push(`  ${style("fix:", ANSI.green, useColor)} ${sanitizeLine(item.suggestedFix)}`);
    if (!item.redacted && item.repro) lines.push(`  ${style("repro:", ANSI.dim, useColor)} ${sanitizeLine(item.repro)}`);
  }
  return lines.join("\n");
}
