/**
 * Zero-dependency root-cause failure triage, spatial visual enrichment,
 * repair-brief generation, and terminal pretty formatting.
 */

import fs from "node:fs";
import path from "node:path";
import {
  hasCrossPlatformPathEscape,
  isInsideVaultDirectory,
  isPathWithinDir,
  isRecordSafe,
  redactSensitiveText,
  safeOwnProp,
  sanitizeSingleLine
} from "../core/security.js";
import {
  computeBBoxShiftVectors,
  computeSpatialHeatmapFromFiles,
  type BBoxShiftVector,
  type SpatialHeatmapResult
} from "./spatial.js";
import type {
  AntiCheatReport,
  ContractV02,
  Invariant,
  InvariantResult,
  LayoutRegion,
  MatchedRegion,
  ParityReport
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
  | "PERFORMANCE_REGRESSION"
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
const MAX_EVIDENCE_ITEMS_CAP = 50;
const DEFAULT_MAX_BRIEF_CHARS = 2400;
const MAX_CLASSIFY_CHARS = 32_768;
const MAX_EVIDENCE_LINE_CHARS = 4096;
const MAX_DIFF_LINES = 200;
const MAX_DIFF_LINE_CHARS = 4096;
const MAX_BBOX_REGIONS = 256;
const REDACTED_HOLDOUT_TOKEN = "[REDACTED_HOLDOUT]";

// Linear-time classification patterns.
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EPOCH_MS_RE = /\b1[6-9]\d{11}\b/g;
const TEMP_PATH_RE = /(?:\/(?:tmp|var\/folders)\/[^\s"'`,;]+|[A-Za-z]:\\Users\\[^\\\s"'`,;]+(?:\\AppData\\Local)?\\Temp\\[^\s"'`,;]+)/gi;
const PID_RE = /\bpid\s*[:=]\s*\d+\b/gi;
const INT_TOKEN_RE = /-?\d+/g;
const CLI_FLAG_TOKEN_RE = /(?:^|[\s"'`(])(--[A-Za-z0-9][A-Za-z0-9_-]*|-[A-Za-z])\b/;

const isRecord = isRecordSafe;
const ownProp = safeOwnProp;

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function makeCls(
  category: FailureCategory,
  confidence: DiagnosisConfidence,
  headline: string,
  suggestedFix: string
): FailureClassification {
  return { category, confidence, headline: sanitizeSingleLine(headline), suggestedFix: sanitizeSingleLine(suggestedFix) };
}

function isRedactedHoldout(result: InvariantResult, invariant?: Invariant): boolean {
  if (invariant?.holdout === true) return true;
  if (!isRecord(result)) return false;
  const metrics = ownProp(result, "metrics");
  return (
    ownProp(result, "redacted") === true ||
    ownProp(result, "holdout") === true ||
    ownProp(metrics, "redacted") === true ||
    ownProp(metrics, "holdout") === true
  );
}

function extractUnifiedDiff(diff: unknown): string | null {
  if (!isRecord(diff)) return null;
  const goldenStdout = ownProp(diff, "goldenStdout");
  const stdout = ownProp(diff, "stdout");
  const body = ownProp(diff, "body");
  for (const c of [
    ownProp(diff, "unified"),
    ownProp(goldenStdout, "unified"),
    ownProp(stdout, "unified"),
    ownProp(body, "unified")
  ]) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return null;
}

function collectNestedPayloadDiffs(diff: unknown): Array<Record<string, unknown>> {
  if (!isRecord(diff)) return [];
  const containers: Array<Record<string, unknown>> = [diff];
  const steps = ownProp(diff, "steps");
  if (Array.isArray(steps)) {
    for (const entry of steps.slice(0, 64)) {
      if (isRecord(entry)) containers.push(entry);
    }
  } else if (isRecord(steps)) {
    for (const entry of Object.values(steps).slice(0, 64)) {
      if (isRecord(entry)) containers.push(entry);
    }
  }
  const orderedEvents = ownProp(diff, "orderedEvents");
  if (Array.isArray(orderedEvents)) {
    for (const entry of orderedEvents.slice(0, 64)) {
      if (isRecord(entry)) containers.push(entry);
    }
  }
  const terminalEvent = ownProp(diff, "terminalEvent");
  if (isRecord(terminalEvent)) containers.push(terminalEvent);
  return containers;
}

function extractDiffEntries(result: InvariantResult): Array<Record<string, unknown>> {
  if (!isRecord(result)) return [];
  const containers = collectNestedPayloadDiffs(ownProp(result, "diff"));
  const out: Array<Record<string, unknown>> = [];
  for (const container of containers) {
    for (const key of ["jsonPaths", "jsonSubset"] as const) {
      const arr = ownProp(container, key);
      if (!Array.isArray(arr)) continue;
      for (const entry of arr.slice(0, 64)) {
        if (isRecord(entry)) out.push(entry);
        if (out.length >= 64) return out;
      }
    }
  }
  return out;
}

function parseUnifiedDiff(unified: string): { removed: string[]; added: string[]; contextCount: number } {
  const removed: string[] = [];
  const added: string[] = [];
  let contextCount = 0;
  const bounded = unified.length > MAX_CLASSIFY_CHARS ? unified.slice(0, MAX_CLASSIFY_CHARS) : unified;
  const lines = bounded.replace(/\r\n/g, "\n").split("\n");
  const limit = Math.min(lines.length, MAX_DIFF_LINES);
  for (let i = 0; i < limit; i++) {
    const line = lines[i];
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) continue;
    const clipped = line.length > MAX_DIFF_LINE_CHARS ? line.slice(0, MAX_DIFF_LINE_CHARS) : line;
    if (clipped.startsWith("-")) removed.push(clipped.slice(1));
    else if (clipped.startsWith("+")) added.push(clipped.slice(1));
    else if (clipped.startsWith(" ")) contextCount++;
  }
  return { removed, added, contextCount };
}

function getFailureStrings(result: InvariantResult): string[] {
  if (!isRecord(result)) return [];
  const raw = ownProp(result, "failures");
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const f of raw) {
    if (typeof f === "string" && f.trim()) out.push(f.trim());
  }
  return out;
}

function collectRawSignals(result: InvariantResult): { failures: string[]; text: string; unified: string | null } {
  const failures = getFailureStrings(result);
  const reason = ownProp(result, "reason");
  if (typeof reason === "string" && reason.trim()) failures.push(reason.trim());
  const diag = ownProp(result, "diagnostic");
  const diagMsg = ownProp(diag, "message");
  if (typeof diagMsg === "string" && diagMsg.trim()) {
    failures.push(diagMsg.trim());
  }
  const unified = extractUnifiedDiff(ownProp(result, "diff"));
  const parts: string[] = [];
  let totalLen = 0;
  for (const f of failures) {
    if (totalLen >= MAX_CLASSIFY_CHARS) break;
    const take = f.slice(0, MAX_CLASSIFY_CHARS - totalLen);
    parts.push(take);
    totalLen += take.length + 1;
  }
  if (unified && totalLen < MAX_CLASSIFY_CHARS) {
    parts.push(unified.slice(0, MAX_CLASSIFY_CHARS - totalLen));
  }
  return { failures, text: parts.join("\n"), unified };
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
    /\b(?:stream|ws)\s+duration\s+\d+ms\s*>\s*maxDurationMs\b/i.test(text) ||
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
  if (a.length > MAX_DIFF_LINE_CHARS || b.length > MAX_DIFF_LINE_CHARS) return null;
  const numsA = [...a.matchAll(INT_TOKEN_RE)];
  const numsB = [...b.matchAll(INT_TOKEN_RE)];
  if (numsA.length === 0 || numsA.length !== numsB.length || numsA.length > 64) return null;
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

function safeStableSerialize(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  budget: { count: number } = { count: 0 }
): string {
  if (budget.count >= 256) return '"[Truncated]"';
  budget.count++;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value.length > 256 ? value.slice(0, 256) : value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value !== "object") return JSON.stringify(String(value));
  const obj = value as object;
  if (seen.has(obj)) return '"[Circular]"';
  if (depth >= 8) return '"[MaxDepth]"';
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const items = obj.slice(0, 64).map((item) => safeStableSerialize(item, depth + 1, seen, budget));
      return `[${items.join(",")}]`;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).slice(0, 64).sort();
    const parts: string[] = [];
    for (const k of keys) {
      let v: unknown;
      try {
        v = rec[k];
      } catch {
        v = "[Unreadable]";
      }
      parts.push(`${JSON.stringify(k)}:${safeStableSerialize(v, depth + 1, seen, budget)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

function detectOffByOne(
  result: InvariantResult,
  failures: readonly string[],
  unified: string | null
): { high: boolean; detail: string } | null {
  const diffObj = ownProp(result, "diff");
  if (result.type === "http_stream") {
    const ordered = ownProp(diffObj, "orderedEvents");
    if (
      (Array.isArray(ordered) && ordered.length >= 2) ||
      failures.some((line) => /\bevent\[\d+\]\.event:/i.test(line))
    ) {
      return null;
    }
  }
  if (result.type === "ws_protocol") {
    const wsSteps = ownProp(diffObj, "steps");
    if (Array.isArray(wsSteps) && wsSteps.length >= 2) return null;
  }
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
    if (/(?:^|:\s*)(?:exitCode|status|closeCode)\s+expected\b/i.test(line)) continue;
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
  const diff = ownProp(result, "diff");
  if (isRecord(diff)) {
    for (const h of [diff, ownProp(diff, "goldenStdout"), ownProp(diff, "stdout"), ownProp(diff, "body")]) {
      const added = ownProp(h, "added");
      const removed = ownProp(h, "removed");
      if (typeof added === "number" && typeof removed === "number" && added + removed === 1) {
        return { high: false, detail: `output boundary drift (${removed === 1 ? "1 line removed" : "1 line added"})` };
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
    const expected = ownProp(e, "expected");
    const actual = ownProp(e, "actual");
    if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length < 2 || expected.length !== actual.length) {
      return false;
    }
    if (expected.length > 200) return false;
    const eSorted = expected.map((v) => safeStableSerialize(v)).sort();
    const aSorted = actual.map((v) => safeStableSerialize(v)).sort();
    return eSorted.every((v, i) => v === aSorted[i]);
  });
}

function primaryFailureLine(failures: readonly unknown[], fallback: string): string {
  const first = Array.isArray(failures)
    ? failures.find((f): f is string => typeof f === "string" && f.trim().length > 0)
    : undefined;
  const raw = first || fallback;
  const clean = sanitizeSingleLine(raw.length > 4096 ? raw.slice(0, 4096) : raw);
  return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
}

const UI_STATE_ORDER_KINDS: readonly string[] = ["keyboard_tab", "disabled", "error_state"];
const UI_STATE_KINDS: ReadonlySet<string> = new Set(["hover", "focus", "keyboard_tab", "disabled", "empty_state", "error_state", "storage"]);

/** Unique, ordered list of failing web_ui_states check kinds from metrics.checks and diff.checks. */
function collectFailedUiStateKinds(result: InvariantResult): string[] {
  const kinds = new Set<string>();
  const add = (entry: unknown, requireFail: boolean): void => {
    const kind = ownProp(entry, "kind");
    if (typeof kind !== "string" || !UI_STATE_KINDS.has(kind)) return;
    if (requireFail && ownProp(entry, "status") !== "fail") return;
    kinds.add(kind);
  };
  const metricChecks = ownProp(ownProp(result, "metrics"), "checks");
  if (Array.isArray(metricChecks)) for (const entry of metricChecks.slice(0, 200)) add(entry, true);
  const diffChecks = ownProp(ownProp(result, "diff"), "checks");
  if (isRecord(diffChecks)) for (const key of Object.keys(diffChecks).slice(0, 200)) add(ownProp(diffChecks, key), false);
  return [...kinds];
}

export function classifyFailure(result: InvariantResult, invariant?: Invariant): FailureClassification {
  if (!isRecord(result)) {
    return makeCls(
      "BEHAVIORAL_MISMATCH",
      "low",
      "Behavioral mismatch: malformed invariant result",
      "Compare candidate output against the contract expectations and fix the diverging logic."
    );
  }
  const redacted = isRedactedHoldout(result, invariant);
  const diag = ownProp(result, "diagnostic");
  const diagCode = typeof ownProp(diag, "code") === "string" ? (ownProp(diag, "code") as string) : undefined;
  const resultFailures = getFailureStrings(result);
  const resultReason = typeof ownProp(result, "reason") === "string" ? (ownProp(result, "reason") as string) : undefined;
  const resultMetrics = ownProp(result, "metrics");

  // 1. Anti-cheat integrity violation.
  if (
    result.type === "anti_cheat" ||
    diagCode === "CONTRACT_TAMPERED" ||
    (!redacted && /\b(?:STUB_CONSTANT_OUTPUT|HOLDOUT_OVERFIT_SUSPECTED|anti[-_ ]?cheat|tampered)\b/i.test(collectRawSignals(result).text))
  ) {
    const head = redacted
      ? "Anti-cheat integrity violation detected"
      : `Anti-cheat violation: ${primaryFailureLine(resultFailures, resultReason || "suspected stubbing or tampering")}`;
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
    if (redacted) {
      return makeCls(
        "ADAPTER_UNAVAILABLE",
        "high",
        "Optional adapter unavailable (details redacted)",
        "Install the missing optional adapter (Playwright, ffmpeg, or sharp) or supply a supported fallback target."
      );
    }
    const diagAdapter = ownProp(diag, "adapter");
    const diagInstall = ownProp(diag, "installHint");
    const diagFallback = ownProp(diag, "fallbackHint");
    const diagMsg = ownProp(diag, "message");
    const adapter = typeof diagAdapter === "string" && diagAdapter.trim() ? sanitizeSingleLine(diagAdapter) : "optional adapter";
    const fixParts = [
      typeof diagInstall === "string" && diagInstall.trim() ? `Install via \`${sanitizeSingleLine(diagInstall)}\`.` : "",
      typeof diagFallback === "string" && diagFallback.trim() ? sanitizeSingleLine(diagFallback) : ""
    ].filter(Boolean);
    return makeCls(
      "ADAPTER_UNAVAILABLE",
      "high",
      `Adapter unavailable (${adapter}): ${primaryFailureLine(resultFailures, resultReason || (typeof diagMsg === "string" ? diagMsg : "missing dependency"))}`,
      fixParts.join(" ") || "Install the missing optional adapter (Playwright, ffmpeg, or sharp) or supply a supported fallback target."
    );
  }

  // 3. Strict holdout guard: NEVER inspect failures, diff, repro, or expected values.
  if (redacted) {
    const hint = typeof invariant?.holdoutHint === "string" && invariant.holdoutHint.trim() ? sanitizeSingleLine(invariant.holdoutHint) : "";
    const statusVal = ownProp(resultMetrics, "status");
    const statusCode = typeof statusVal === "number" ? statusVal : null;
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
  const firstLine = primaryFailureLine(failures, `invariant ${String(result.id ?? "unknown")} ${String(result.status ?? "fail")}`);
  const statusMetric = ownProp(resultMetrics, "status");
  const metricStatus = typeof statusMetric === "number" ? statusMetric : null;

  // 3b. Interactive UI states: keyboard/focus/disabled/error-state progression vs. other behavioral drift.
  if (result.type === "web_ui_states") {
    const failedKinds = collectFailedUiStateKinds(result);
    const orderBroken =
      UI_STATE_ORDER_KINDS.some((k) => failedKinds.includes(k)) ||
      /\b(?:focus\s+trap|focus\s+order\s+mismatch|keyboard\s+Tab)\b/i.test(text);
    const kindsLabel = failedKinds.length > 0 ? ` [${failedKinds.join(", ")}]` : "";
    return orderBroken
      ? makeCls(
          "STATE_ORDER_BROKEN",
          "high",
          `UI state progression broken${kindsLabel}: ${firstLine}`,
          "Fix keyboard Tab order (remove negative tabindex focus traps, match DOM order), disabled/enabled control states, and error-state rendering (role=\"alert\", aria-invalid) after the triggering interaction."
        )
      : makeCls(
          "BEHAVIORAL_MISMATCH",
          failures.length > 0 ? "medium" : "low",
          `UI state mismatch${kindsLabel}: ${firstLine}`,
          "Match hover/focus styling (classes, attributes, visible focus ring), empty-state copy, and browser storage keys/values with the reference UI."
        );
  }

  // 3c. Performance / payload budget regression.
  const perfDiff = ownProp(result, "diff");
  const diffCode = typeof ownProp(perfDiff, "code") === "string" ? (ownProp(perfDiff, "code") as string) : undefined;
  if (
    diffCode === "PERFORMANCE_REGRESSION" ||
    result.type === "perf_budget" ||
    /\b(?:p50|p95|p99|mean|maxDuration)\s+latency\s+[0-9.]+ms\s*>\s*max(?:P50|P95|P99|Mean|Duration)Ms\b/i.test(text) ||
    /\bpayload\s+(?:maxBytes\s+[0-9.]+\s*>\s*maxBytes|minBytes\s+[0-9.]+\s*<\s*minBytes)\b/i.test(text)
  ) {
    const highConf =
      ownProp(perfDiff, "code") === "PERFORMANCE_REGRESSION" ||
      /\b(?:latency|maxBytes|minBytes|errorRate|timed?\s*out)\b/i.test(text);
    return makeCls(
      "PERFORMANCE_REGRESSION",
      highConf ? "high" : "medium",
      `Performance budget regression: ${firstLine}`,
      "Optimize hot path / eliminate N+1 or payload bloat; profile slow handlers/queries, trim oversized responses, and ensure latency percentiles and byte sizes stay within budget."
    );
  }

  // 4. Authentication / authorization failure.
  const workflowStepSummaries = ownProp(resultMetrics, "stepSummaries");
  const workflowAuthStepFailed =
    result.type === "http_workflow" &&
    Array.isArray(workflowStepSummaries) &&
    workflowStepSummaries.some(
      (s) => isRecord(s) && ownProp(s, "passed") === false && (ownProp(s, "status") === 401 || ownProp(s, "status") === 403)
    );
  const isHmacAuthFailure =
    diagCode === "HMAC_VERIFICATION_FAILED" ||
    diffCode === "HMAC_VERIFICATION_FAILED" ||
    /\b(?:HMAC_VERIFICATION_FAILED|hmac\s+(?:verification|signature)\s+failed|stripe\s+timestamp\s+outside\s+tolerance|missing\s+(?:hmac\s+secret|signature\s+header)|malformed\s+stripe\s+signature|signature\s+mismatch)\b/i.test(
      text
    );
  const isHttpAuth =
    metricStatus === 401 ||
    metricStatus === 403 ||
    workflowAuthStepFailed ||
    /\bstatus\s+expected\b[^\n]{0,120}\bgot\s+(?:401|403)\b/i.test(text) ||
    /\bstatus\s+expected\s+\[?\s*(?:401|403)\b/i.test(text) ||
    /\bexpected\s+HTTP\s+\d{3}\s*,\s*got\s+(?:401|403)\b/i.test(text);
  if (
    isHttpAuth ||
    isHmacAuthFailure ||
    /\b(?:unauthorized|forbidden|authentication\s+(?:failed|required)|invalid\s+(?:token|credentials?|api[_ -]?key)|missing\s+(?:authorization|auth\s+header|bearer|session|credentials?)|access\s+denied)\b/i.test(
      text
    )
  ) {
    const authFix = isHmacAuthFailure
      ? "Verify the HMAC signing secret (secretVar / --var), algorithm/encoding/format (raw/github/stripe), signature header name, exact raw payload bytes, and Stripe timestamp toleranceSec."
      : result.type === "http_workflow"
        ? "Check login/session step credentials, cookieJar Set-Cookie propagation, and extracted Authorization/API-key headers between workflow steps."
        : result.type === "http_stream"
          ? "Check authentication headers/tokens and 401/403 enforcement on the streaming endpoint before emitting SSE/NDJSON chunks."
          : result.type === "ws_protocol"
            ? "Check authentication headers, cookies, or query tokens required during the WebSocket HTTP 101 upgrade handshake."
            : result.type === "mcp_protocol"
              ? "Check stdio MCP server env/credentials (--var / input.env), token validation, and JSON-RPC authorization error handling."
              : "Check auth middleware, Authorization/API-key headers, cookies/storageState, and 401/403 status enforcement.";
    return makeCls(
      "AUTH_FAILURE",
      isHttpAuth || isHmacAuthFailure ? "high" : "medium",
      isHmacAuthFailure
        ? `HMAC authentication/signature verification failed: ${firstLine}`
        : `Authentication/authorization failed: ${firstLine}`,
      authFix
    );
  }

  // 5. Timeout / stream truncation / premature EOF / premature WebSocket close.
  const isWorkflowTimeout =
    diagCode === "POLL_TIMEOUT" ||
    diagCode === "CALLBACK_TIMEOUT" ||
    diffCode === "POLL_TIMEOUT" ||
    diffCode === "CALLBACK_TIMEOUT" ||
    /\b(?:POLL_TIMEOUT|CALLBACK_TIMEOUT|poll\s+exhausted\s+after|timed\s+out\s+waiting\s+for\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS))\b/i.test(
      text
    );
  const isStreamOrWsTruncated =
    /\b(?:stream\s+exceeded\s+maxBytes|event\s+count\s+\d+\s*<\s*minEvents\s+\d+|missing\s+expected\s+terminal\s+event|incomplete\s+(?:final\s+SSE\s+event|trailing\s+frame)|WebSocket\s+(?:socket\s+)?closed\s+before|Cannot\s+send\s+on\s+closed\s+WebSocket|WebSocket\s+(?:frame\s+length|fragmented\s+message)[^\n]{0,120}\bexceeds\s+maxMessageBytes|closeCode\s+expected\s+\d+\s*,\s*got\s+(?:none|1001|1002|1005|1006|1009|1011))\b/i.test(
      text
    ) ||
    (result.type === "http_stream" &&
      /\bstream\s+request\s+failed:/i.test(text) &&
      /\b(?:terminated|aborted|closed|reset|eof|hang\s+up|timeout)\b/i.test(text));
  const isMcpStreamOrFramingFail =
    result.type === "mcp_protocol" &&
    (diagCode === "BRIDGE_FORMAT_ERROR" ||
      /\b(?:stdout\s+pollution|non-JSON-RPC\s+bytes|Content-Length|closed\s+early|closedEarly|BRIDGE_FORMAT_ERROR|frame\s+(?:exceeds|incomplete|truncated))\b/i.test(
        text
      ));
  if (
    diagCode === "EXEC_TIMEOUT" ||
    ownProp(resultMetrics, "timedOut") === true ||
    ownProp(resultMetrics, "truncated") === true ||
    isWorkflowTimeout ||
    isStreamOrWsTruncated ||
    isMcpStreamOrFramingFail ||
    /\b(?:TIMEOUT:|timed?\s*out|exceeded\s+\d+\s*ms|AbortError|ETIMEDOUT|unexpected\s+end\s+of\s+(?:json|input|stream)|unexpected\s+eof|truncated|premature\s+close|stream\s+(?:ended|aborted|closed)|socket\s+hang\s+up|ECONNRESET)\b/i.test(
      text
    )
  ) {
    const isMcpStdoutPollution =
      result.type === "mcp_protocol" && /\b(?:stdout\s+pollution|non-JSON-RPC\s+bytes)\b/i.test(text);
    const isCallbackTimeout =
      diagCode === "CALLBACK_TIMEOUT" || diffCode === "CALLBACK_TIMEOUT" || /\bCALLBACK_TIMEOUT\b/i.test(text);
    const isPollTimeout =
      diagCode === "POLL_TIMEOUT" || diffCode === "POLL_TIMEOUT" || /\bPOLL_TIMEOUT\b/i.test(text);
    const streamFix =
      result.type === "http_stream"
        ? "Flush every SSE/NDJSON frame completely (including trailing blank lines for SSE), emit the expected terminalEvent before ending the response, and finish within timeoutMs and maxBytes."
        : result.type === "ws_protocol"
          ? "Keep the WebSocket connection open until all expected frames are exchanged, reply to pings, stay within maxMessageBytes, and complete the closing handshake with the expected closeCode."
          : result.type === "http_workflow"
            ? isCallbackTimeout
              ? "Ensure the target sends the webhook request to {{callback.url}} / {{callback.<stepId>.url}} with the expected HTTP method, path, and HMAC signature before callback.timeoutMs expires."
              : isPollTimeout
                ? "Ensure the polled endpoint reaches the expected untilStatus, untilJsonPath, or untilBodyContains state within poll.maxAttempts and poll.maxDurationMs."
                : "Ensure every HTTP workflow step responds and flushes its body completely within step/workflow timeoutMs without dropping the connection."
            : result.type === "mcp_protocol"
              ? isMcpStdoutPollution
                ? "Remove console.log/print/diagnostic writes to stdout (send logs to stderr only) so stdout emits only valid NDJSON or Content-Length-framed JSON-RPC 2.0 messages."
                : "Ensure the stdio MCP server emits complete NDJSON or Content-Length JSON-RPC 2.0 frames, handles malformed frames without closing early, and responds within timeoutMs."
              : "Flush stdout/HTTP response streams completely, resolve hanging promises/handles cleanly, and finish within timeoutMs.";
    return makeCls(
      "STREAM_TRUNCATED",
      "high",
      `Execution timed out or stream truncated: ${firstLine}`,
      streamFix
    );
  }

  // 6. Missing or unrecognized CLI flag/option.
  const explicitMissingFlag =
    /\b(?:unknown|unrecognized|invalid|unsupported|unexpected|missing)\s+(?:cli\s+)?(?:option|flag|switch|subcommand)\b/i.test(text) ||
    /\b(?:no\s+such\s+option|bad\s+option|flag\s+provided\s+but\s+not\s+defined|requires\s+an?\s+argument|missing\s+required\s+(?:flag|option|argument))\b/i.test(
      text
    );
  const rawInvArgs = Array.isArray(invariant?.input?.args) ? invariant.input.args : [];
  const invFlagArgs = rawInvArgs.filter((a): a is string => typeof a === "string" && /^--?[A-Za-z]/.test(a));
  const exit2WithFlag =
    result.type === "command" &&
    (ownProp(resultMetrics, "exitCode") === 2 || /\bexitCode\s+expected\s+\[?0\]?\s*,\s*got\s+2\b/i.test(text)) &&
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
  const resultDiff = ownProp(result, "diff");
  const payloadDiffContainers = collectNestedPayloadDiffs(resultDiff);
  const malformedEventsDiff = ownProp(resultDiff, "malformedEvents");
  const hasSchemaDiff =
    (Array.isArray(malformedEventsDiff) && malformedEventsDiff.length > 0) ||
    payloadDiffContainers.some((c) => {
      const js = ownProp(c, "jsonSchema");
      return Array.isArray(js) && js.length > 0;
    });
  const hasSubsetTypeOrMissing = payloadDiffContainers.some((c) => {
    const sub = ownProp(c, "jsonSubset");
    return (
      Array.isArray(sub) &&
      sub.some(
        (e) => isRecord(e) && (ownProp(e, "actual") === undefined || typeof ownProp(e, "expected") !== typeof ownProp(e, "actual"))
      )
    );
  });
  const schemaTextMatch =
    /\b(?:jsonSchema\b|not\s+valid\s+JSON|malformed\s+ndjson\b|schema\s+(?:drift|mismatch|error|validation)|missing\s+required\s+(?:property|field|key)|additionalProperties|unexpected\s+(?:property|field)|expected\s+type\b|type\s+mismatch)\b/i.test(
      text
    ) || /\bjsonPath\s+[^:\r\n]{1,200}:\s*not\s+found\b/i.test(text);
  const isMcpSchemaOrRpcCodeMismatch =
    result.type === "mcp_protocol" &&
    /\b(?:inputSchema|requiredArgs|exactToolNames|exactResourceUris|exactPromptNames|rpcErrorCode|expectRpcError|expectToolIsError|allowToolOrRpcError|-32700|-32601|-32602)\b/i.test(
      text
    );
  if (hasSchemaDiff || hasSubsetTypeOrMissing || schemaTextMatch || isMcpSchemaOrRpcCodeMismatch) {
    const mcpSchemaFix = /-32700\b|parse\s+error/i.test(text)
      ? "Return a JSON-RPC 2.0 Parse Error (-32700) for malformed JSON frames without crashing and preserve valid stdio JSON-RPC framing."
      : /-32601\b|method\s+not\s+found|unknown\s+method/i.test(text)
        ? "Return JSON-RPC 2.0 Method Not Found (-32601) for unsupported methods and register all expected MCP tools, resources, and prompts."
        : /-32602\b|invalid\s+params|requiredArgs|inputSchema/i.test(text)
          ? "Return JSON-RPC 2.0 Invalid Params (-32602) on missing/invalid arguments and align tool inputSchema, required arguments, and JSON payloads with the reference."
          : "Align MCP tool/resource/prompt schemas, JSON-RPC error codes (-32700/-32601/-32602), and response payloads with the reference server.";
    const schemaFix =
      result.type === "http_workflow"
        ? "Align the failing HTTP workflow step response JSON structure, required fields, and value types with the step's expected schema."
        : result.type === "http_stream"
          ? "Align SSE/NDJSON stream event payloads with the expected JSON schema, required keys, value types, and valid line-delimited JSON."
          : result.type === "ws_protocol"
            ? "Align WebSocket message JSON payloads with the expected step schema, required fields, and value types."
            : result.type === "mcp_protocol"
              ? mcpSchemaFix
              : "Align response/output JSON structure, required field names, value types, and serialization with the contract schema.";
    return makeCls(
      "SCHEMA_DRIFT",
      hasSchemaDiff || schemaTextMatch ? "high" : "medium",
      `JSON/payload schema drift: ${firstLine}`,
      schemaFix
    );
  }

  // 10. Color / contrast / palette failure.
  const hasExplicitContrast = /\b(?:contrast\s+ratio|color\s+contrast|wcag|luminance\s+contrast|insufficient\s+contrast)\b/i.test(text);
  const hasPaletteSignal = /\b(?:paletteSimilarity|colorDelta|color\s+mismatch|palette\s+mismatch)\b/i.test(text);
  const hasStrongLayoutSignal =
    ownProp(resultMetrics, "dimensionMismatch") === true ||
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

  // 11. Visual / layout shift (including multi-viewport responsive failures).
  const hasResponsiveSignal =
    Array.isArray(ownProp(resultDiff, "responsiveIssues")) ||
    /\b(?:HORIZONTAL_OVERFLOW|ELEMENT_OVERFLOW|ELEMENT_OVERLAP|CLIPPED_OR_COLLAPSED|INTERACTIVE_TARGET_TOO_SMALL|MISSING_VIEWPORT_META)\b|\bresponsive\s*\[/i.test(
      text
    );
  if (
    hasStrongLayoutSignal ||
    hasResponsiveSignal ||
    /\b(?:ssim\s+[0-9.]+\s*<|diffRatio\s+[0-9.]+\s*>|hammingDistance\s+\d+\s*>|overlap|misalign)\b/i.test(text) ||
    result.type === "image_layout" ||
    result.type === "image_perceptual"
  ) {
    return makeCls(
      "LAYOUT_SHIFT",
      hasStrongLayoutSignal || hasResponsiveSignal || /\b(?:ssim|diffRatio)\b/i.test(text) ? "high" : "medium",
      `Visual/layout shift detected: ${firstLine}`,
      hasResponsiveSignal
        ? "Fix responsive viewport overflow, missing viewport meta, overlapping interactive controls, or undersized touch targets across mobile/tablet/desktop breakpoints."
        : "Inspect the spatial heatmap quadrants and bbox shift vectors; fix element positioning, dimensions, spacing, and responsive layout."
    );
  }

  // 12. State progression / ordering failure.
  const isWorkflowOrderFail =
    result.type === "http_workflow" ||
    ownProp(resultDiff, "code") === "STATE_ORDER_BROKEN" ||
    /\b(?:STATE_ORDER_BROKEN|unresolved\s+template\s+expression|extract\s+"[^"]+"[^:\r\n]*:\s*(?:not\s+found|invalid|unsupported|forbidden))\b/i.test(
      text
    );
  const isStreamOrderFail =
    result.type === "http_stream" &&
    (Array.isArray(ownProp(resultDiff, "orderedEvents")) ||
      /\bevent\[\d+\](?:\.event\b|:|\.(?:jsonSubset|jsonPath)\b)/i.test(text));
  const isWsOrderFail =
    result.type === "ws_protocol" &&
    (Array.isArray(ownProp(resultDiff, "steps")) ||
      /\bstep\[\d+\](?::|\.(?:jsonSubset|jsonPath)\b)/i.test(text));
  const isMcpOrderFail =
    result.type === "mcp_protocol" &&
    /\b(?:mustSurviveAfter|ping\s+after|notifications\/initialized|server\s+(?:crashed|exited)\s+(?:after|during)|protocol\s+lifecycle)\b/i.test(
      text
    );
  if (
    result.type === "video_timeline" ||
    result.type === "web_flow" ||
    isWorkflowOrderFail ||
    isStreamOrderFail ||
    isWsOrderFail ||
    isMcpOrderFail ||
    /\b(?:monotonic|out\s+of\s+order|state\s+order|wrong\s+order|sequence\s+mismatch|transition\s+failed|step\s+\S+\s+failed|finalUrl\b[^\n]{0,200}does\s+not\s+include|state\s+\S+\s+not\s+reachable|sort\s+order)\b/i.test(
      text
    ) ||
    hasReorderedItems(result, unified)
  ) {
    const orderFix =
      result.type === "http_workflow"
        ? "Verify HTTP workflow step ordering, server-side state transitions across steps, cookieJar propagation, and step extract/template expressions (vars.* / steps.<id>.*)."
        : result.type === "http_stream"
          ? "Verify stream producer ordering so SSE/NDJSON events are emitted in the exact expected sequence (event types, chunk order, and state progression)."
          : result.type === "ws_protocol"
            ? "Verify WebSocket send/expect message ordering and server-side state transitions so frames arrive in the expected protocol sequence."
            : result.type === "mcp_protocol"
              ? "Ensure the MCP server completes initialize -> notifications/initialized cleanly, survives malformed/error probes (passing subsequent ping), and preserves session state."
              : "Verify state transitions, async step sequencing, route redirects, and deterministic sorting so states appear in the expected order.";
    return makeCls(
      "STATE_ORDER_BROKEN",
      result.type === "video_timeline" ||
        isWorkflowOrderFail ||
        isStreamOrderFail ||
        isWsOrderFail ||
        isMcpOrderFail ||
        /\b(?:monotonic|order|step\s+\S+\s+failed)\b/i.test(text)
        ? "high"
        : "medium",
      `State progression or ordering broken: ${firstLine}`,
      orderFix
    );
  }

  // 13. Fallback behavioral mismatch.
  const fixByType = new Map<string, string>([
    ["repo_exports", "Create the missing module files and export all expected symbols with matching kinds/signatures."],
    ["web_route", "Verify route rendering, title/landmark DOM structure, and expected background network requests."],
    ["web_network", "Verify route rendering, title/landmark DOM structure, and expected background network requests."],
    ["web_ui_states", "Match interactive UI states (hover/focus styling, keyboard Tab order, disabled/empty/error states, and browser storage) with the reference UI."],
    ["http", "Compare HTTP status code, headers, and response payload against the reference endpoint behavior."],
    [
      "http_workflow",
      "Inspect each HTTP workflow step's request interpolation, cookies/session state, response status/payload, and finallySteps cleanup."
    ],
    [
      "http_stream",
      "Inspect the streaming endpoint's HTTP status, Content-Type headers, SSE/NDJSON framing, event payloads, and completion behavior."
    ],
    [
      "ws_protocol",
      "Inspect the WebSocket upgrade handshake, RFC 6455 frame handling, message payloads, and closing handshake behavior."
    ],
    [
      "perf_budget",
      "Optimize hot path / eliminate N+1 or payload bloat and verify latency percentiles and byte budgets."
    ],
    [
      "mcp_protocol",
      "Verify stdio MCP handshake (protocolVersion, capabilities, serverInfo), clean stdout JSON-RPC 2.0 framing, tool/resource/prompt catalogs, and -32700/-32601/-32602 error handling."
    ],
    ["command", "Compare CLI exit code, stdout/stderr, and filesystem side effects against the reference implementation."]
  ]);
  const fallbackFix =
    metricStatus !== null && metricStatus >= 500
      ? "Inspect server error logs/stack traces for the HTTP 5xx response and handle the failing request path cleanly."
      : (typeof result.type === "string" ? fixByType.get(result.type) : undefined) ||
        "Compare candidate output against the contract expectations and fix the diverging logic.";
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

function resolveSafeImagePath(candidate: unknown, cwd?: string): string | null {
  if (typeof candidate !== "string" || hasCrossPlatformPathEscape(candidate)) return null;
  const raw = candidate.trim();
  if (!raw || isInsideVaultDirectory(raw)) return null;

  const baseDir = path.resolve(cwd || process.cwd());
  let realBase = baseDir;
  try {
    if (fs.existsSync(baseDir)) realBase = fs.realpathSync(baseDir);
  } catch {
    realBase = baseDir;
  }

  const resolved = path.resolve(baseDir, raw);
  // Pre-filesystem confinement check prevents probing host files or triggering Windows UNC/SMB requests.
  if (
    !isPathWithinDir(resolved, baseDir, { allowEqual: false }) &&
    !isPathWithinDir(resolved, realBase, { allowEqual: false })
  ) {
    return null;
  }

  try {
    if (!fs.statSync(resolved).isFile()) return null;
    const realTarget = fs.realpathSync(resolved);
    if (!isPathWithinDir(realTarget, realBase, { allowEqual: false }) || isInsideVaultDirectory(realTarget)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function toLayoutRegions(raw: unknown): LayoutRegion[] {
  if (!Array.isArray(raw)) return [];
  const out: LayoutRegion[] = [];
  const limit = Math.min(raw.length, MAX_BBOX_REGIONS);
  for (let i = 0; i < limit; i++) {
    const item = raw[i];
    if (!isRecord(item)) continue;
    const bboxRaw = ownProp(item, "bbox");
    if (!isRecord(bboxRaw)) continue;
    const x = ownProp(bboxRaw, "x");
    const y = ownProp(bboxRaw, "y");
    const w = ownProp(bboxRaw, "w");
    const h = ownProp(bboxRaw, "h");
    if (
      !(
        typeof x === "number" &&
        typeof y === "number" &&
        typeof w === "number" &&
        typeof h === "number" &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(w) &&
        Number.isFinite(h) &&
        w >= 0 &&
        h >= 0
      )
    ) {
      continue;
    }
    const rawId = ownProp(item, "id");
    const rawSelector = ownProp(item, "selector");
    const rawKind = ownProp(item, "kind");
    const id =
      typeof rawId === "string" && rawId
        ? rawId
        : typeof rawSelector === "string" && rawSelector
          ? rawSelector
          : `box-${i}`;
    out.push({
      id,
      bbox: { x, y, w, h },
      ...(typeof rawKind === "string" && (rawKind === "ui_chrome" || rawKind === "text_band" || rawKind === "media_block")
        ? { kind: rawKind }
        : {})
    });
  }
  return out;
}

function extractBBoxShiftVectors(result: InvariantResult, invariant?: Invariant): BBoxShiftVector[] | undefined {
  const diff = ownProp(result, "diff");
  const metrics = ownProp(result, "metrics");
  const invExp = isRecord(invariant?.expected) ? invariant.expected : undefined;
  const refSources = [
    ownProp(diff, "refRegions"),
    ownProp(diff, "expectedRegions"),
    ownProp(diff, "expectedBoundingBoxes"),
    invExp ? ownProp(invExp, "regions") : undefined,
    invExp ? ownProp(invExp, "boundingBoxes") : undefined
  ];
  const candSources = [
    ownProp(diff, "candRegions"),
    ownProp(diff, "candidateRegions"),
    ownProp(diff, "actualRegions"),
    ownProp(diff, "actualBoundingBoxes"),
    ownProp(diff, "candBoundingBoxes"),
    ownProp(metrics, "candidateRegions"),
    ownProp(metrics, "actualRegions"),
    ownProp(metrics, "actualBoundingBoxes")
  ];
  const refRegions = refSources.map(toLayoutRegions).find((a) => a.length > 0) || [];
  const candRegions = candSources.map(toLayoutRegions).find((a) => a.length > 0) || [];
  if (refRegions.length === 0 || candRegions.length === 0) return undefined;

  const diffMatches = ownProp(diff, "matchedRegions");
  const metricsMatches = ownProp(metrics, "matchedRegions");
  const rawMatches = Array.isArray(diffMatches) ? diffMatches : Array.isArray(metricsMatches) ? metricsMatches : [];
  const matches: MatchedRegion[] = [];
  for (const m of rawMatches) {
    if (!isRecord(m)) continue;
    const refId = ownProp(m, "refId");
    const candId = ownProp(m, "candId");
    const iou = ownProp(m, "iou");
    if (typeof refId === "string" && typeof candId === "string" && typeof iou === "number" && Number.isFinite(iou)) {
      matches.push({ refId, candId, iou });
    }
  }
  const shifts = computeBBoxShiftVectors(refRegions, candRegions, matches.length > 0 ? matches : undefined);
  if (shifts.length === 0) return undefined;
  return shifts.map((s) => ({
    ...s,
    refId: sanitizeSingleLine(s.refId),
    candId: sanitizeSingleLine(s.candId)
  }));
}

function collectEvidence(result: InvariantResult, maxItems: number): string[] {
  const out: string[] = [];
  const push = (raw: string): void => {
    if (out.length >= maxItems) return;
    const clean = sanitizeSingleLine(raw, MAX_EVIDENCE_LINE_CHARS);
    if (clean && !out.includes(clean)) out.push(clean);
  };
  for (const f of getFailureStrings(result)) push(f);
  const reason = ownProp(result, "reason");
  if (typeof reason === "string") push(reason);
  const diag = ownProp(result, "diagnostic");
  const diagMsg = ownProp(diag, "message");
  const diagCode = ownProp(diag, "code");
  if (typeof diagMsg === "string") {
    push(`${typeof diagCode === "string" && diagCode ? `[${sanitizeSingleLine(diagCode)}] ` : ""}${diagMsg}`);
  }
  if (out.length < maxItems) {
    const unified = extractUnifiedDiff(ownProp(result, "diff"));
    if (unified) {
      const boundedUnified = unified.length > MAX_CLASSIFY_CHARS ? unified.slice(0, MAX_CLASSIFY_CHARS) : unified;
      const preview = boundedUnified
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((l) => (l.startsWith("-") || l.startsWith("+")) && !l.startsWith("---") && !l.startsWith("+++"))
        .slice(0, 2)
        .map((l) => (l.length > MAX_EVIDENCE_LINE_CHARS ? l.slice(0, MAX_EVIDENCE_LINE_CHARS) : l))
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
  if (!isRecord(result)) return false;
  if (result.status === "fail" || result.status === "error" || result.status === "warn") return true;
  if (result.status === "skipped") {
    const diag = ownProp(result, "diagnostic");
    const diagCode = ownProp(diag, "code");
    const reason = ownProp(result, "reason");
    return (
      diagCode === "ADAPTER_MISSING" ||
      diagCode === "ADAPTER_DEGRADED" ||
      (typeof reason === "string" && /\bADAPTER_MISSING\b/i.test(reason))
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
  const safeItems = Array.isArray(items) ? items.filter((it): it is DiagnosisItem => isRecord(it) as boolean) : [];
  const gateStatus = isRecord(report) && isRecord(report.gate) && typeof report.gate.status === "string" ? report.gate.status : "unknown";
  const gate = sanitizeSingleLine(gateStatus);
  if (safeItems.length === 0) {
    return truncateBrief(redactSensitiveText(`# Repair Brief\nNo failures, warnings, or missing adapters diagnosed (gate: ${gate}).`), limit);
  }

  const counts = new Map<string, number>();
  for (const it of safeItems) counts.set(String(it.category), (counts.get(String(it.category)) || 0) + 1);
  const lines: string[] = [
    `# Repair Brief (gate: ${gate} | ${safeItems.length} issue${safeItems.length === 1 ? "" : "s"})`,
    `Categories: ${[...counts.entries()].map(([k, v]) => `${sanitizeSingleLine(k)}: ${v}`).join(", ")}`
  ];

  const isHardPriority = (it: DiagnosisItem): boolean =>
    it.category === "ANTI_CHEAT_VIOLATION" || (it.severity === "hard" && (it.status === "fail" || it.status === "error"));
  const groups: Array<{ title: string; list: DiagnosisItem[] }> = [
    { title: "## Priority: Anti-Cheat & Hard Failures", list: safeItems.filter(isHardPriority) },
    { title: "## Soft Warnings & Failures", list: safeItems.filter((it) => !isHardPriority(it) && it.status !== "skipped") },
    { title: "## Missing Adapters", list: safeItems.filter((it) => it.status === "skipped") }
  ];

  const fieldCap = Math.min(Math.max(limit + 256, 512), MAX_EVIDENCE_LINE_CHARS);
  for (const { title, list } of groups) {
    if (list.length === 0) continue;
    lines.push("", title);
    for (const item of list) {
      const sev = sanitizeSingleLine(String(item.severity ?? "unknown"));
      const stat = sanitizeSingleLine(String(item.status ?? "unknown"));
      const tag = item.redacted ? `${sev}/${stat}, holdout-redacted` : `${sev}/${stat}`;
      lines.push(`- **[${sanitizeSingleLine(String(item.category))}]** \`${sanitizeSingleLine(String(item.invariantId))}\` (${tag}): ${sanitizeSingleLine(String(item.headline ?? ""), fieldCap)}`);
      lines.push(`  - Fix: ${sanitizeSingleLine(String(item.suggestedFix ?? ""), fieldCap)}`);
      if (!item.redacted && Array.isArray(item.evidence) && item.evidence.length > 0) {
        lines.push(`  - Evidence: ${sanitizeSingleLine(String(item.evidence[0]), fieldCap)}`);
      }
      if (!item.redacted && item.spatialHeatmap) {
        lines.push(`  - Spatial: ${sanitizeSingleLine(String(item.spatialHeatmap.summary), fieldCap)}`);
      }
      if (!item.redacted && Array.isArray(item.bboxShifts) && item.bboxShifts.length > 0) {
        const top = item.bboxShifts[0];
        lines.push(`  - BBox shift: ${sanitizeSingleLine(String(top.refId))} -> ${sanitizeSingleLine(String(top.direction))} (IoU ${Number(top.iou).toFixed(2)})`);
      }
      if (!item.redacted && item.repro) {
        lines.push(`  - Repro: \`${sanitizeSingleLine(String(item.repro), fieldCap)}\``);
      }
    }
  }
  return truncateBrief(redactSensitiveText(lines.join("\n")), limit);
}

export async function diagnoseReport(
  report: ParityReport,
  options: DiagnoseReportOptions = {}
): Promise<DiagnosisReport> {
  const safeReport: Partial<ParityReport> = isRecord(report) ? report : {};
  const opts = isRecord(options) ? options : {};
  const maxEvidence =
    typeof opts.maxEvidencePerItem === "number" && Number.isFinite(opts.maxEvidencePerItem) && opts.maxEvidencePerItem >= 1
      ? Math.min(MAX_EVIDENCE_ITEMS_CAP, Math.floor(opts.maxEvidencePerItem))
      : DEFAULT_MAX_EVIDENCE;
  const maxBriefChars =
    typeof opts.maxBriefChars === "number" && Number.isFinite(opts.maxBriefChars) && opts.maxBriefChars > 0
      ? Math.floor(opts.maxBriefChars)
      : DEFAULT_MAX_BRIEF_CHARS;
  const includeVisualHeatmap = opts.includeVisualHeatmap !== false;
  const cwd = typeof opts.cwd === "string" ? opts.cwd : undefined;

  const invById = new Map<string, Invariant>();
  const contractInvs = opts.contract && isRecord(opts.contract) && Array.isArray(opts.contract.invariants)
    ? opts.contract.invariants
    : [];
  for (const inv of contractInvs) {
    if (isRecord(inv) && typeof inv.id === "string") {
      invById.set(inv.id, inv as unknown as Invariant);
    }
  }

  const items: DiagnosisItem[] = [];
  const antiCheatReasons = extractAntiCheatReasons(safeReport.antiCheat);
  for (let i = 0; i < antiCheatReasons.length; i++) {
    const cleanReason = sanitizeSingleLine(antiCheatReasons[i], MAX_EVIDENCE_LINE_CHARS);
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

  const rawResults = Array.isArray(safeReport.results) ? safeReport.results : [];
  for (const result of rawResults) {
    if (!shouldDiagnoseResult(result)) continue;
    const rawId = typeof result.id === "string" ? result.id : String(result.id ?? "unknown");
    const invariant = invById.get(rawId);
    const redacted = isRedactedHoldout(result, invariant);
    const cls = classifyFailure(result, invariant);

    if (redacted) {
      const hint =
        typeof invariant?.holdoutHint === "string" && invariant.holdoutHint.trim()
          ? `Holdout hint: ${sanitizeSingleLine(invariant.holdoutHint)}`
          : REDACTED_HOLDOUT_TOKEN;
      items.push({
        invariantId: sanitizeSingleLine(rawId),
        type: sanitizeSingleLine(String(result.type ?? "unknown")),
        severity: sanitizeSingleLine(String(result.severity ?? "unknown")),
        status: sanitizeSingleLine(String(result.status ?? "fail")),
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
    const rawRepro = ownProp(result, "repro");
    const repro = typeof rawRepro === "string" && rawRepro.trim()
      ? sanitizeSingleLine(rawRepro, MAX_EVIDENCE_LINE_CHARS)
      : undefined;
    let spatialHeatmap: SpatialHeatmapResult | undefined;
    if (includeVisualHeatmap) {
      const metrics = ownProp(result, "metrics");
      const diff = ownProp(result, "diff");
      const safeRef = resolveSafeImagePath(ownProp(metrics, "referencePath") ?? ownProp(diff, "referencePath"), cwd);
      const safeCand = resolveSafeImagePath(ownProp(metrics, "candidatePath") ?? ownProp(diff, "candidatePath"), cwd);
      if (safeRef && safeCand) {
        const computed = await computeSpatialHeatmapFromFiles(safeRef, safeCand);
        if (computed) {
          spatialHeatmap = computed;
          if (evidence.length < maxEvidence) evidence.push(sanitizeSingleLine(`Spatial heatmap: ${computed.summary}`));
        }
      }
    }

    const bboxShifts = extractBBoxShiftVectors(result, invariant);
    items.push({
      invariantId: sanitizeSingleLine(rawId),
      type: sanitizeSingleLine(String(result.type ?? "unknown")),
      severity: sanitizeSingleLine(String(result.severity ?? "unknown")),
      status: sanitizeSingleLine(String(result.status ?? "fail")),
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
  const categoryCountMap = new Map<string, number>();
  for (const item of items) {
    categoryCountMap.set(item.category, (categoryCountMap.get(item.category) || 0) + 1);
  }
  const categoryCounts: Record<string, number> = {};
  for (const [k, v] of categoryCountMap.entries()) {
    categoryCounts[k] = v;
  }

  const gateObj = isRecord(safeReport.gate) ? safeReport.gate : undefined;
  const contractName =
    opts.contract && isRecord(opts.contract) && isRecord(opts.contract.target) && typeof opts.contract.target.name === "string"
      ? opts.contract.target.name
      : "unknown";

  return {
    ok: items.length === 0 && gateObj?.passed === true,
    contractName: sanitizeSingleLine(contractName),
    gate: sanitizeSingleLine(typeof gateObj?.status === "string" ? gateObj.status : "fail"),
    totalDiagnosed: items.length,
    categoryCounts,
    items,
    repairBrief: buildRepairBrief(items, safeReport as ParityReport, maxBriefChars),
    generatedAt: new Date().toISOString()
  };
}

export function formatPrettyDiagnosis(
  report: DiagnosisReport,
  options: FormatPrettyDiagnosisOptions = {}
): string {
  const opts = isRecord(options) ? options : {};
  const useColor = opts.color === true;
  const safeItems = Array.isArray(report?.items) ? report.items : [];
  const totalDiagnosed = typeof report?.totalDiagnosed === "number" ? report.totalDiagnosed : safeItems.length;
  const badge = report?.ok
    ? style("[DIAGNOSE OK]", `${ANSI.bold}${ANSI.green}`, useColor)
    : style("[DIAGNOSE]", `${ANSI.bold}${ANSI.red}`, useColor);
  const lines: string[] = [
    `${badge} ${style(sanitizeSingleLine(String(report?.contractName ?? "unknown")), ANSI.bold, useColor)} ${style(
      `(gate: ${sanitizeSingleLine(String(report?.gate ?? "unknown"))}, ${totalDiagnosed} issue${totalDiagnosed === 1 ? "" : "s"})`,
      ANSI.dim,
      useColor
    )}`
  ];

  if (totalDiagnosed === 0) {
    lines.push("No failures, warnings, or missing adapters to diagnose.");
    return lines.join("\n");
  }

  const counts = isRecord(report?.categoryCounts) ? report.categoryCounts : {};
  lines.push(`Categories: ${Object.entries(counts).map(([k, v]) => `${sanitizeSingleLine(k)}=${String(v)}`).join(", ")}`, "");

  for (const item of safeItems) {
    if (!isRecord(item)) continue;
    const tone =
      item.category === "ANTI_CHEAT_VIOLATION" || item.status === "fail" || item.status === "error"
        ? `${ANSI.bold}${ANSI.red}`
        : item.status === "warn"
          ? `${ANSI.bold}${ANSI.yellow}`
          : `${ANSI.bold}${ANSI.cyan}`;
    const redactedSuffix = item.redacted ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}` : "";
    lines.push(
      `- ${style(`[${sanitizeSingleLine(String(item.category))}]`, tone, useColor)} ${sanitizeSingleLine(String(item.invariantId))} ${style(`(${sanitizeSingleLine(String(item.severity))}, ${sanitizeSingleLine(String(item.status))}, ${sanitizeSingleLine(String(item.confidence))})`, ANSI.dim, useColor)}${redactedSuffix}`,
      `  ${sanitizeSingleLine(String(item.headline))}`
    );
    const evList = Array.isArray(item.evidence) ? item.evidence : [];
    for (const ev of evList.slice(0, 2)) lines.push(`  ${style("evidence:", ANSI.dim, useColor)} ${sanitizeSingleLine(String(ev))}`);
    if (!item.redacted && item.spatialHeatmap) {
      lines.push(`  ${style("spatial:", ANSI.cyan, useColor)} ${sanitizeSingleLine(String(item.spatialHeatmap.summary))}`);
      for (const gridLine of String(item.spatialHeatmap.asciiGrid).split("\n")) lines.push(`    ${redactSensitiveText(gridLine)}`);
    }
    if (!item.redacted && Array.isArray(item.bboxShifts) && item.bboxShifts.length > 0) {
      for (const s of item.bboxShifts.slice(0, 3)) {
        lines.push(`  ${style("shift:", ANSI.cyan, useColor)} ${sanitizeSingleLine(String(s.refId))} -> ${sanitizeSingleLine(String(s.direction))} (IoU ${Number(s.iou).toFixed(2)})`);
      }
    }
    lines.push(`  ${style("fix:", ANSI.green, useColor)} ${sanitizeSingleLine(String(item.suggestedFix))}`);
    if (!item.redacted && item.repro) lines.push(`  ${style("repro:", ANSI.dim, useColor)} ${sanitizeSingleLine(String(item.repro))}`);
  }
  return lines.join("\n");
}
