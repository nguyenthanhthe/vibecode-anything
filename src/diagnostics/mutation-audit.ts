/**
 * Zero-dependency contract oracle strength & mutation self-auditor for vibecode-anything.
 *
 * Statically scores how strongly each invariant in a `.vibecode/contract.json` resists
 * regressions, constant stubs and AI reward-hacking (0..100, grade A..F), synthesizes the
 * concrete stub-bypass mutant each weakness admits, and emits a bounded, redacted
 * `hardeningBrief` for agents. Pure function of its input: never throws, never does I/O.
 */

import {
  ANSI,
  isForbiddenObjectKey,
  isRecordSafe,
  redactSensitiveText,
  safeIsArray,
  safeOwnProp,
  safeString,
  sanitizeSingleLine,
  styleAnsi
} from "../core/security.js";
import { inferDomainForInvariant } from "../core/target-map.js";
import type { ContractV02, Domain } from "../core/types.js";

export const DEFAULT_MAX_HARDENING_BRIEF_CHARS = 2000;
export const DEFAULT_MIN_STRENGTH_SCORE = 60;

export type StrengthGrade = "A" | "B" | "C" | "D" | "F";
export type MutationRiskSeverity = "critical" | "high" | "medium" | "low";

export interface MutationRisk {
  code: string;
  severity: MutationRiskSeverity;
  invariantId?: string;
  domain?: Domain;
  message: string;
  mutantScenario: string;
  recommendation: string;
  deduction: number;
}

export interface InvariantStrengthScore {
  id: string;
  type: string;
  domain: Domain;
  severity: "hard" | "soft";
  score: number;
  grade: StrengthGrade;
  risks: MutationRisk[];
}

export interface MutationAuditOptions {
  strict?: boolean;
  minScore?: number;
  holdoutCount?: number;
  maxBriefChars?: number;
}

export interface MutationAuditReport {
  ok: boolean;
  strict: boolean;
  exitCode: number;
  score: number;
  grade: StrengthGrade;
  summary: {
    invariants: number;
    hard: number;
    soft: number;
    holdouts: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
  };
  byDomain: Record<string, { count: number; avgScore: number; grade: StrengthGrade }>;
  invariants: InvariantStrengthScore[];
  contractRisks: MutationRisk[];
  topRisks: MutationRisk[];
  hardeningBrief: string;
}

const MAX_TOP_RISKS = 10;
const MAX_CONTRACT_PENALTY = 60;
const MAX_ID_CHARS = 120;
const MAX_BRIEF_CHARS_CAP = 1_000_000;
const SEVERITY_RANK: Record<MutationRiskSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const KNOWN_INVARIANT_TYPES: ReadonlySet<string> = new Set([
  "command",
  "http",
  "http_workflow",
  "http_stream",
  "ws_protocol",
  "perf_budget",
  "web_route",
  "web_flow",
  "web_network",
  "web_ui_states",
  "image_layout",
  "image_perceptual",
  "video_timeline",
  "repo_exports",
  "android_app",
  "android_visual",
  "mcp_protocol",
  "plugin_svg_a11y",
  "plugin_state_file"
]);

interface RiskTemplate {
  severity: MutationRiskSeverity;
  deduction: number;
  message: string;
  mutantScenario: string;
  recommendation: string;
}

const RISKS: Record<string, RiskTemplate> = {
  EMPTY_CONTRACT: {
    severity: "critical", deduction: 100,
    message: "Contract has no visible invariants; nothing is verified.",
    mutantScenario: "Any implementation, including an empty file, passes an empty contract.",
    recommendation: "Ingest the reference (vibecode-anything ingest) or add at least one hard invariant per feature."
  },
  NO_HARD_GATE: {
    severity: "critical", deduction: 30,
    message: "Contract has no hard invariants; soft-only failures exit 0 without --strict.",
    mutantScenario: "A broken build that fails every soft invariant still exits 0 and ships.",
    recommendation: "Promote the core behaviors to severity \"hard\" so regressions fail the gate."
  },
  ZERO_HOLDOUTS: {
    severity: "high", deduction: 10,
    message: "No holdout invariants; every probe is visible to the agent.",
    mutantScenario: "An agent overfits the visible probes (hard-coded outputs per input) and passes 100%.",
    recommendation: "Move 10-20% of invariants into the holdout vault so overfitting is caught."
  },
  SINGLE_PROBE_SURFACE: {
    severity: "medium", deduction: 10,
    message: "Contract has a single invariant; the probe surface is trivial.",
    mutantScenario: "A constant stub that replays the one expected answer passes.",
    recommendation: "Add invariants covering distinct inputs, error paths and edge cases."
  },
  CLI_NO_ERROR_PATH: {
    severity: "low", deduction: 5,
    message: "No command invariant covers an error path (non-zero exit or stderr).",
    mutantScenario: "A CLI that never validates input and always exits 0 passes.",
    recommendation: "Add a command invariant with invalid input expecting a non-zero exitCode and stderrContains."
  },
  MALFORMED_INVARIANT: {
    severity: "high", deduction: 100,
    message: "Invariant is malformed and cannot be evaluated.",
    mutantScenario: "A malformed invariant verifies nothing, so any implementation passes it.",
    recommendation: "Fix the invariant so it is an object with id, type, severity, input and expected."
  },
  NO_ASSERTIONS: {
    severity: "high", deduction: 45,
    message: "Invariant declares no expected assertions.",
    mutantScenario: "Any response from a no-op stub satisfies an empty expectation.",
    recommendation: "Add concrete expected assertions (schema, exact text, subset) for this invariant."
  },
  CLI_EXIT_ONLY: {
    severity: "high", deduction: 45,
    message: "Command checks only the exit code.",
    mutantScenario: "A no-op `exit 0` stub passes without producing any output.",
    recommendation: "Assert stdoutExact/goldenStdout, jsonSchema or stdoutContains with distinctive text."
  },
  CLI_WEAK_MATCH: {
    severity: "medium", deduction: 20,
    message: "Command output matching is too weak (tiny stdoutContains needles).",
    mutantScenario: "A stub printing a short common token (e.g. \"ok\") satisfies the match.",
    recommendation: "Use stdoutExact, goldenStdout, jsonSchema or needles of 4+ distinctive characters."
  },
  CLI_UNCHECKED_SIDE_EFFECT: {
    severity: "low", deduction: 10,
    message: "Command writes files but no fsEffects are asserted.",
    mutantScenario: "A stub prints the expected output but never writes the output file.",
    recommendation: "Add expected.fsEffects (path, status, sha256) or enable input.fsDiff."
  },
  HTTP_STATUS_ONLY: {
    severity: "high", deduction: 45,
    message: "HTTP invariant checks only the status code.",
    mutantScenario: "An empty `{}` 200 OK handler false-passes.",
    recommendation: "Add expected.jsonSchema plus jsonSubset/jsonPaths or bodyContains for the payload."
  },
  HTTP_NO_SCHEMA: {
    severity: "medium", deduction: 15,
    message: "HTTP body is matched without a jsonSchema.",
    mutantScenario: "Drifted field types or missing required fields slip through.",
    recommendation: "Add expected.jsonSchema with required fields and types."
  },
  HTTP_NO_CONTENT_TYPE: {
    severity: "low", deduction: 10,
    message: "JSON response is asserted without a content-type header check.",
    mutantScenario: "A handler returning JSON-looking text/html passes and breaks real clients.",
    recommendation: "Assert expected.headers[\"content-type\"] (e.g. application/json)."
  },
  WORKFLOW_SINGLE_STEP: {
    severity: "medium", deduction: 20,
    message: "Workflow has fewer than two steps; no state transition is verified.",
    mutantScenario: "A stateless stub that never persists anything passes a one-shot workflow.",
    recommendation: "Chain create -> read-back -> update/delete steps using extract and {{vars}}."
  },
  WORKFLOW_NO_CLEANUP: {
    severity: "high", deduction: 25,
    message: "Workflow mutates state without finallySteps cleanup.",
    mutantScenario: "Dirty state leaks across runs and flakes subsequent verifications.",
    recommendation: "Add input.finallySteps that delete or reset the created resources."
  },
  WORKFLOW_WEAK_STEPS: {
    severity: "medium", deduction: 20,
    message: "Most workflow steps assert only the status code.",
    mutantScenario: "Handlers returning fixed status codes with empty bodies pass every step.",
    recommendation: "Give steps expected.jsonSchema/jsonSubset/jsonPaths or extract values and read them back."
  },
  WORKFLOW_POLL_STATUS_ONLY: {
    severity: "medium", deduction: 15,
    message: "Workflow poll step checks only status without body or JSON path assertions.",
    mutantScenario: "An async endpoint returning 200 OK with empty or failed payload satisfies the poll condition.",
    recommendation: "Add poll.untilJsonPath, poll.untilBodyContains, or step.expected body/schema assertions."
  },
  WORKFLOW_CALLBACK_UNAUTHENTICATED: {
    severity: "low", deduction: 10,
    message: "Workflow callback step accepts unauthenticated webhooks without HMAC verification.",
    mutantScenario: "An implementation sending unsigned or forged webhook requests passes the callback check.",
    recommendation: "Add callback.hmac with header and secretVar to verify webhook authenticity."
  },
  STREAM_NO_ASSERTIONS: {
    severity: "high", deduction: 45,
    message: "Stream/socket invariant asserts no events or messages.",
    mutantScenario: "An endpoint that opens and immediately closes the stream passes.",
    recommendation: "Set expected.minEvents, orderedEvents/terminalEvent, or ws expect steps with jsonSchema."
  },
  WEB_STATUS_ONLY: {
    severity: "high", deduction: 45,
    message: "Web route checks only the HTTP status.",
    mutantScenario: "A blank 200 page passes.",
    recommendation: "Assert titleContains, landmarks, visibleText or domAssertions."
  },
  WEB_NO_RESPONSIVE: {
    severity: "low", deduction: 10,
    message: "Web route has no responsiveViewports.",
    mutantScenario: "A layout that collapses on mobile widths passes.",
    recommendation: "Add expected.responsiveViewports (e.g. mobile 375x812, desktop 1280x800)."
  },
  WEB_FLOW_NO_ASSERTIONS: {
    severity: "high", deduction: 40,
    message: "Web flow performs actions without post-action assertions.",
    mutantScenario: "Buttons wired to nothing pass because no outcome is checked.",
    recommendation: "Assert finalUrlIncludes, visibleText, domAssertions or networkCalls after the actions."
  },
  UI_STATES_EMPTY: {
    severity: "critical", deduction: 80,
    message: "web_ui_states invariant has no checks.",
    mutantScenario: "Any page passes because zero UI states are exercised.",
    recommendation: "Add input.checks for focus/keyboard_tab, hover, disabled, empty_state and error_state."
  },
  UI_STATES_NO_A11Y_FOCUS: {
    severity: "medium", deduction: 15,
    message: "UI states lack keyboard/focus coverage.",
    mutantScenario: "A UI with broken tab order or invisible focus rings passes.",
    recommendation: "Add a keyboard_tab check with expectedFocusOrder or a focus check."
  },
  UI_STATES_NO_EDGE_STATE: {
    severity: "low", deduction: 10,
    message: "UI states lack a negative/edge state.",
    mutantScenario: "A UI that only renders the happy path passes.",
    recommendation: "Add error_state, empty_state or disabled checks."
  },
  VISUAL_PERMISSIVE_THRESHOLD: {
    severity: "high", deduction: 35,
    message: "Visual tolerance thresholds are overly permissive.",
    mutantScenario: "A visibly different or half-rendered image passes the similarity gate.",
    recommendation: "Tighten tolerance: minSSIM >= 0.7, min IoU >= 0.6, max diff ratio <= 0.25."
  },
  VIDEO_WEAK_TIMELINE: {
    severity: "medium", deduction: 25,
    message: "Video timeline has too few states or a permissive similarity floor.",
    mutantScenario: "A static frame or wrong scene order passes the timeline check.",
    recommendation: "Assert 2+ keyframe states with transitions and a similarity floor >= 0.7."
  },
  REPO_EMPTY_EXPORTS: {
    severity: "high", deduction: 45,
    message: "repo_exports invariant expects no exports and no files.",
    mutantScenario: "An empty module passes.",
    recommendation: "List expected.exports (name, kind) and expected.filesPresent."
  },
  STATE_WILDCARD_MASK: {
    severity: "critical", deduction: 60,
    message: "State-file ignorePaths masks the entire document.",
    mutantScenario: "Any JSON (or an empty object) passes because everything is ignored.",
    recommendation: "Ignore only volatile leaf paths (e.g. $.updatedAt), never \"$\", \"*\" or \"\"."
  },
  STATE_NO_ASSERTIONS: {
    severity: "high", deduction: 45,
    message: "State-file invariant has no JSON assertions.",
    mutantScenario: "Writing `{}` to the state file passes.",
    recommendation: "Add expected.jsonSchema plus jsonSubset or jsonPaths for the persisted state."
  },
  SVG_WEAK_GUARD: {
    severity: "medium", deduction: 25,
    message: "SVG security/accessibility guards are disabled.",
    mutantScenario: "An SVG with inline <script> or no accessible name passes.",
    recommendation: "Remove allowScripts and keep requireAccessibleName enabled."
  },
  PERF_NO_BUDGET: {
    severity: "high", deduction: 45,
    message: "Performance budget invariant declares neither a latency nor a payload byte budget.",
    mutantScenario: "A slow or bloated regression passes because no latency percentile or byte ceiling is enforced.",
    recommendation: "Set latency budgets (maxP95Ms, maxP50Ms, maxMeanMs, maxDurationMs) and/or payload bounds (maxBytes, minBytes)."
  },
  PERF_SINGLE_RUN: {
    severity: "low", deduction: 10,
    message: "Performance budget executes only a single measured run (runs: 1).",
    mutantScenario: "A single noisy sample hides tail-latency regressions or produces unstable p95/p99 measurements.",
    recommendation: "Set input.runs >= 3 (default 5) with warmupRuns >= 1 for stable latency percentiles."
  },
  FIXTURE_UNBALANCED_LIFECYCLE: {
    severity: "low", deduction: 5,
    message: "Contract fixtures declare setup hooks without matching teardown hooks.",
    mutantScenario: "Stateful mutations from fixture setup leak across verification runs and cause order-dependent false passes or flakes.",
    recommendation: "Pair fixtures.httpSetup with fixtures.httpTeardown and fixtures.commandSetup with fixtures.commandTeardown so runs stay idempotent."
  }
};

const isObj = isRecordSafe;
const own = safeOwnProp;

function has(o: unknown, key: string): boolean {
  const v = own(o, key);
  if (v === undefined || v === null) return false;
  if (safeIsArray(v)) {
    try {
      return v.length > 0;
    } catch {
      return false;
    }
  }
  if (typeof v === "string") return v.length > 0;
  return true;
}

function hasAny(o: unknown, keys: readonly string[]): boolean {
  return keys.some((k) => has(o, k));
}

function arr(v: unknown): readonly unknown[] {
  return safeIsArray(v) ? v : [];
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, n));
}

export function scoreToGrade(score: number): StrengthGrade {
  const s = typeof score === "number" && Number.isFinite(score) ? score : 0;
  if (s >= 90) return "A";
  if (s >= 75) return "B";
  if (s >= 60) return "C";
  if (s >= 45) return "D";
  return "F";
}

function makeRisk(code: string, invariantId?: string, domain?: Domain): MutationRisk {
  const t = RISKS[code];
  const risk: MutationRisk = {
    code,
    severity: t.severity,
    message: invariantId ? `${invariantId}: ${t.message}` : t.message,
    mutantScenario: t.mutantScenario,
    recommendation: t.recommendation,
    deduction: t.deduction
  };
  if (invariantId !== undefined) risk.invariantId = invariantId;
  if (domain !== undefined) risk.domain = domain;
  return risk;
}

const CLI_OUTPUT_KEYS = [
  "stdoutExact", "stdoutContains", "stdoutNotContains", "stdoutRegex", "stderrExact", "stderrContains",
  "goldenStdout", "jsonSchema", "jsonSubset", "jsonPaths", "jsonPath", "fsEffects"
] as const;
const CLI_STRONG_KEYS = ["stdoutExact", "goldenStdout", "stdoutRegex", "jsonSchema", "jsonSubset", "jsonPaths", "jsonPath"] as const;
const HTTP_BODY_KEYS = ["jsonSchema", "jsonSubset", "bodyContains", "bodyExact", "jsonPaths", "jsonPath", "headers"] as const;
const JSON_KEYS = ["jsonSchema", "jsonSubset", "jsonPaths", "jsonPath"] as const;
const STEP_ASSERT_KEYS = ["jsonSchema", "jsonSubset", "jsonPaths", "jsonPath", "bodyContains", "bodyExact", "headers", "textExact", "textContains"] as const;
const WEB_CONTENT_KEYS = [
  "titleContains", "title", "landmarks", "textContains", "visibleText", "hiddenText", "domAssertions",
  "interactiveLandmarks", "boundingBoxes", "responsiveViewports"
] as const;
const WEB_FLOW_ASSERT_KEYS = [
  "finalUrlIncludes", "visibleText", "hiddenText", "textContains", "domAssertions", "networkCalls",
  "titleContains", "landmarks", "boundingBoxes", "assertions"
] as const;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const WRITE_ARG_RE = /^(?:--out(?:put)?(?:=.*)?|-o|write|--write(?:=.*)?)$/i;
const WILDCARD_IGNORE = new Set(["*", "$", "", "$.*", "$[*]", "$..*"]);

function auditCommand(expected: unknown, input: unknown, codes: Set<string>): void {
  if (!hasAny(expected, CLI_OUTPUT_KEYS)) {
    codes.add("CLI_EXIT_ONLY");
  } else if (!hasAny(expected, CLI_STRONG_KEYS) && !has(expected, "fsEffects")) {
    const needles = arr(own(expected, "stdoutContains")).filter((n): n is string => typeof n === "string");
    if (needles.length > 0 && needles.every((n) => n.trim().length < 4)) codes.add("CLI_WEAK_MATCH");
  }
  const args = arr(own(input, "args")).filter((a): a is string => typeof a === "string");
  if (args.some((a) => WRITE_ARG_RE.test(a)) && !has(expected, "fsEffects") && own(input, "fsDiff") !== true) {
    codes.add("CLI_UNCHECKED_SIDE_EFFECT");
  }
}

function headerKeys(o: unknown): string[] {
  const h = own(o, "headers");
  if (!isObj(h)) return [];
  try {
    return Object.keys(h).map((k) => k.toLowerCase());
  } catch {
    return [];
  }
}

function auditHttp(expected: unknown, codes: Set<string>): void {
  if (!hasAny(expected, HTTP_BODY_KEYS)) {
    codes.add("HTTP_STATUS_ONLY");
    return;
  }
  if (hasAny(expected, ["jsonSubset", "bodyContains", "jsonPaths", "jsonPath"]) && !has(expected, "jsonSchema")) {
    codes.add("HTTP_NO_SCHEMA");
  }
  if (hasAny(expected, JSON_KEYS) && !headerKeys(expected).includes("content-type")) {
    codes.add("HTTP_NO_CONTENT_TYPE");
  }
}

function auditWorkflow(input: unknown, codes: Set<string>): void {
  const steps = arr(own(input, "steps"));
  const finallySteps = arr(own(input, "finallySteps"));
  if (steps.length <= 1) codes.add("WORKFLOW_SINGLE_STEP");
  const mutating = steps.some((s) => {
    const m = own(s, "method");
    return typeof m === "string" && MUTATING_METHODS.has(m.trim().toUpperCase());
  });
  if (mutating && finallySteps.length === 0) codes.add("WORKFLOW_NO_CLEANUP");
  let weak = 0;
  for (const s of steps) {
    const exp = own(s, "expected") ?? own(s, "expect");
    const poll = own(s, "poll");
    const callback = own(s, "callback");
    const hasPollAssert = isObj(poll) && (has(poll, "untilJsonPath") || has(poll, "untilBodyContains"));
    const hasCallbackHmac = isObj(callback) && isObj(own(callback, "hmac"));
    if (!hasAny(exp, STEP_ASSERT_KEYS) && !has(s, "extract") && !hasPollAssert && !hasCallbackHmac) weak++;
  }
  if (steps.length === 0 || weak * 2 > steps.length) codes.add("WORKFLOW_WEAK_STEPS");

  for (const s of [...steps, ...finallySteps]) {
    const poll = own(s, "poll");
    if (isObj(poll)) {
      const exp = own(s, "expected") ?? own(s, "expect");
      const hasPollBodyAssert = has(poll, "untilJsonPath") || has(poll, "untilBodyContains");
      if (!hasPollBodyAssert && !hasAny(exp, STEP_ASSERT_KEYS)) {
        codes.add("WORKFLOW_POLL_STATUS_ONLY");
      }
    }
    const callback = own(s, "callback");
    if (isObj(callback) && !isObj(own(callback, "hmac"))) {
      codes.add("WORKFLOW_CALLBACK_UNAUTHENTICATED");
    }
  }
}

function auditStream(type: string, expected: unknown, input: unknown, codes: Set<string>): void {
  const minEvents = num(own(expected, "minEvents")) ?? 0;
  let asserted =
    minEvents > 0 ||
    hasAny(expected, ["expectEvents", "expectMessages", "expectFrames", "orderedEvents", "terminalEvent"]);
  if (!asserted && type === "ws_protocol") {
    asserted = arr(own(input, "steps")).some((s) => own(s, "action") === "expect");
  }
  if (!asserted) codes.add("STREAM_NO_ASSERTIONS");
}

function auditWebRoute(expected: unknown, codes: Set<string>): void {
  if (!hasAny(expected, WEB_CONTENT_KEYS)) codes.add("WEB_STATUS_ONLY");
  if (!has(expected, "responsiveViewports")) codes.add("WEB_NO_RESPONSIVE");
}

function auditWebFlow(expected: unknown, input: unknown, codes: Set<string>): void {
  const steps = arr(own(input, "steps"));
  const stepAsserts = steps.some((s) => {
    const action = own(s, "action");
    return typeof action === "string" && /^(?:expect|assert)/i.test(action);
  });
  if (!hasAny(expected, WEB_FLOW_ASSERT_KEYS) && !stepAsserts) codes.add("WEB_FLOW_NO_ASSERTIONS");
}

function auditUiStates(expected: unknown, input: unknown, codes: Set<string>): void {
  const checks = arr(own(input, "checks")).length > 0 ? arr(own(input, "checks")) : arr(own(expected, "checks"));
  if (checks.length === 0) {
    codes.add("UI_STATES_EMPTY");
    return;
  }
  const kinds = new Set(checks.map((c) => own(c, "kind")).filter((k): k is string => typeof k === "string"));
  if (!kinds.has("keyboard_tab") && !kinds.has("focus")) codes.add("UI_STATES_NO_A11Y_FOCUS");
  if (!kinds.has("error_state") && !kinds.has("empty_state") && !kinds.has("disabled")) codes.add("UI_STATES_NO_EDGE_STATE");
}

function firstNum(sources: unknown[], keys: readonly string[]): number[] {
  const out: number[] = [];
  for (const src of sources) for (const k of keys) {
    const n = num(own(src, k));
    if (n !== undefined) out.push(n);
  }
  return out;
}

function auditVisual(expected: unknown, tolerance: unknown, codes: Set<string>): void {
  const src = [tolerance, expected];
  const permissive =
    firstNum(src, ["minSSIM"]).some((n) => n < 0.7) ||
    firstNum(src, ["minRegionIoU", "minLayoutIoU"]).some((n) => n < 0.6) ||
    firstNum(src, ["maxDiffRatio", "maxPixelDiffRatio"]).some((n) => n > 0.25);
  if (permissive) codes.add("VISUAL_PERMISSIVE_THRESHOLD");
}

function auditVideo(expected: unknown, tolerance: unknown, codes: Set<string>): void {
  const states = arr(own(expected, "states"));
  const permissive = firstNum([tolerance, expected], ["minSimilarity", "stateMatchFloor", "minKeyframeSSIM"]).some((n) => n < 0.7);
  if (states.length < 2 || permissive) codes.add("VIDEO_WEAK_TIMELINE");
}

function auditStateFile(expected: unknown, input: unknown, codes: Set<string>): void {
  const ignore = [...arr(own(input, "ignorePaths")), ...arr(own(expected, "ignorePaths"))];
  if (ignore.some((p) => typeof p === "string" && WILDCARD_IGNORE.has(p.trim()))) codes.add("STATE_WILDCARD_MASK");
  if (!hasAny(expected, ["jsonSchema", "jsonSubset", "expectedJson", "jsonPaths", "jsonPath"])) codes.add("STATE_NO_ASSERTIONS");
}

const PERF_BUDGET_KEYS = [
  "maxP50Ms", "maxP95Ms", "maxP99Ms", "maxMeanMs", "maxDurationMs", "maxBytes", "minBytes"
] as const;

function auditPerfBudget(expected: unknown, input: unknown, codes: Set<string>): void {
  const hasBudget = PERF_BUDGET_KEYS.some((k) => {
    const v = num(own(expected, k));
    return v !== undefined && v >= 0;
  });
  if (!hasBudget) codes.add("PERF_NO_BUDGET");
  if (num(own(input, "runs")) === 1) codes.add("PERF_SINGLE_RUN");
}

function auditSvg(expected: unknown, input: unknown, codes: Set<string>): void {
  if (own(expected, "allowScripts") === true || own(input, "allowScripts") === true || own(expected, "requireAccessibleName") === false) {
    codes.add("SVG_WEAK_GUARD");
  }
}

const MCP_ASSERT_KEYS = [
  "protocolVersion",
  "capabilities",
  "serverInfo",
  "tools",
  "exactToolNames",
  "resources",
  "exactResourceUris",
  "prompts",
  "exactPromptNames",
  "jsonSchema",
  "jsonSubset",
  "jsonPaths",
  "jsonPath",
  "textContains",
  "rpcErrorCode"
] as const;

function auditMcpProtocol(expected: unknown, _input: unknown, codes: Set<string>): void {
  const hasAssert =
    hasAny(expected, MCP_ASSERT_KEYS) ||
    typeof own(expected, "textExact") === "string" ||
    own(expected, "expectRpcError") === true ||
    own(expected, "expectToolIsError") === true ||
    own(expected, "allowToolOrRpcError") === true ||
    own(expected, "mustSurviveAfter") === true;
  if (!hasAssert) {
    codes.add("NO_ASSERTIONS");
  }
}

function auditInvariant(raw: unknown, index: number): InvariantStrengthScore {
  const fallbackId = `invariant-${index + 1}`;
  if (!isObj(raw)) {
    const risks = [makeRisk("MALFORMED_INVARIANT", fallbackId, "cli")];
    return { id: fallbackId, type: "unknown", domain: "cli", severity: "hard", score: 0, grade: "F", risks };
  }
  const rawId = own(raw, "id");
  const scrubbedId = typeof rawId === "string" || typeof rawId === "number" ? sanitizeSingleLine(String(rawId), MAX_ID_CHARS) : "";
  const id = scrubbedId || fallbackId;
  const rawType = own(raw, "type");
  const trimmedType = typeof rawType === "string" ? rawType.trim() : "";
  const type = trimmedType
    ? KNOWN_INVARIANT_TYPES.has(trimmedType)
      ? trimmedType
      : sanitizeSingleLine(trimmedType, 64) || "unknown"
    : "unknown";
  const rawDomain = own(raw, "domain");
  const domain = inferDomainForInvariant({
    ...(typeof rawDomain === "string" ? { domain: rawDomain as Domain } : {}),
    ...(trimmedType ? { type: trimmedType as ContractV02["invariants"][number]["type"] } : {})
  });
  const severity: "hard" | "soft" = own(raw, "severity") === "soft" ? "soft" : "hard";
  const codes = new Set<string>();
  try {
    const expected = own(raw, "expected");
    const input = own(raw, "input");
    const tolerance = own(raw, "tolerance");
    const t = trimmedType;
    if (t === "command") auditCommand(expected, input, codes);
    else if (t === "http") auditHttp(expected, codes);
    else if (t === "http_workflow") auditWorkflow(input, codes);
    else if (t === "http_stream" || t === "ws_protocol") auditStream(t, expected, input, codes);
    else if (t === "perf_budget") auditPerfBudget(expected, input, codes);
    else if (t === "web_route") auditWebRoute(expected, codes);
    else if (t === "web_flow") auditWebFlow(expected, input, codes);
    else if (t === "web_ui_states") auditUiStates(expected, input, codes);
    else if (t === "image_layout" || t === "image_perceptual" || t === "android_visual") {
      auditVisual(expected, tolerance, codes);
    } else if (t === "android_app") {
      if (!hasAny(expected, ["packageInstalled", "activityLaunched", "processAlive", "noFatalCrash", "uiTexts", "uiResourceIds"])) {
        codes.add("NO_ASSERTIONS");
      }
    } else if (t === "video_timeline") auditVideo(expected, tolerance, codes);
    else if (t === "repo_exports") {
      if (!hasAny(expected, ["exports", "files", "filesPresent"])) codes.add("REPO_EMPTY_EXPORTS");
    } else if (t === "mcp_protocol") auditMcpProtocol(expected, input, codes);
    else if (t === "plugin_state_file") auditStateFile(expected, input, codes);
    else if (t === "plugin_svg_a11y") auditSvg(expected, input, codes);
    else if (!t) codes.add("MALFORMED_INVARIANT");
    else if (!isObj(expected) || Object.keys(expected).filter((k) => !isForbiddenObjectKey(k)).length === 0) {
      codes.add("NO_ASSERTIONS");
    }
  } catch {
    codes.clear();
    codes.add("MALFORMED_INVARIANT");
  }
  const risks = [...codes].map((c) => makeRisk(c, id, domain));
  const score = Math.round(clamp(100 - risks.reduce((sum, r) => sum + r.deduction, 0)));
  return { id, type, domain, severity, score, grade: scoreToGrade(score), risks };
}

function compareRisks(a: MutationRisk, b: MutationRisk): number {
  const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (sev !== 0) return sev;
  if (b.deduction !== a.deduction) return b.deduction - a.deduction;
  const ai = a.invariantId ?? "";
  const bi = b.invariantId ?? "";
  if (ai !== bi) return ai < bi ? -1 : 1;
  return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
}

/** Strict O(N) top-K selection preserving compareRisks order without sorting all N risks. */
function selectTopRisks(all: readonly MutationRisk[], limit: number): MutationRisk[] {
  const top: MutationRisk[] = [];
  for (const r of all) {
    if (top.length < limit) {
      top.push(r);
      let idx = top.length - 1;
      while (idx > 0 && compareRisks(top[idx], top[idx - 1]) < 0) {
        const tmp = top[idx - 1];
        top[idx - 1] = top[idx];
        top[idx] = tmp;
        idx--;
      }
    } else if (compareRisks(r, top[limit - 1]) < 0) {
      let idx = limit - 1;
      top[idx] = r;
      while (idx > 0 && compareRisks(top[idx], top[idx - 1]) < 0) {
        const tmp = top[idx - 1];
        top[idx - 1] = top[idx];
        top[idx] = tmp;
        idx--;
      }
    }
  }
  return top;
}

function positiveInt(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.min(MAX_BRIEF_CHARS_CAP, Math.floor(v)) : fallback;
}

function buildBrief(report: Omit<MutationAuditReport, "hardeningBrief">, maxChars: number): string {
  const s = report.summary;
  const lines = [
    `Oracle strength: ${report.grade} (${report.score}/100) ${report.ok ? "PASS" : "FAIL"}${report.strict ? " [strict]" : ""}; ` +
      `${s.invariants} invariants (${s.hard} hard, ${s.soft} soft), ${s.holdouts} holdouts; ` +
      `risks: ${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.low} low.`
  ];
  if (report.topRisks.length > 0) {
    lines.push("Hardening fixes:");
    report.topRisks.forEach((r, i) => {
      lines.push(`${i + 1}. [${r.severity}] ${r.code}${r.invariantId ? ` @${r.invariantId}` : ""}: ${r.recommendation}`);
    });
  } else {
    lines.push("No mutation risks found; keep holdouts rotating.");
  }
  let out = "";
  for (const line of lines.map((l) => sanitizeSingleLine(l))) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > maxChars) {
      if (!out) out = line.slice(0, maxChars);
      break;
    }
    out = next;
  }
  // Redaction may change lengths; re-scrub and hard-cap so the bound is unconditional.
  return redactSensitiveText(out).slice(0, maxChars);
}

function failClosedReport(strict: boolean, maxChars: number): MutationAuditReport {
  const risk = makeRisk("EMPTY_CONTRACT");
  const base: Omit<MutationAuditReport, "hardeningBrief"> = {
    ok: false, strict, exitCode: 1, score: 0, grade: "F",
    summary: { invariants: 0, hard: 0, soft: 0, holdouts: 0, critical: 1, high: 0, medium: 0, low: 0 },
    byDomain: {}, invariants: [], contractRisks: [risk], topRisks: [risk]
  };
  return { ...base, hardeningBrief: buildBrief(base, maxChars) };
}

export function auditContractStrength(contract: ContractV02, options: MutationAuditOptions = {}): MutationAuditReport {
  const opts: unknown = options;
  const strict = own(opts, "strict") === true;
  const minScoreRaw = num(own(opts, "minScore"));
  const minScore = minScoreRaw === undefined ? DEFAULT_MIN_STRENGTH_SCORE : clamp(minScoreRaw);
  const maxChars = positiveInt(own(opts, "maxBriefChars"), DEFAULT_MAX_HARDENING_BRIEF_CHARS);
  const holdoutOpt = num(own(opts, "holdoutCount"));
  const hasValidHoldoutOpt = holdoutOpt !== undefined && holdoutOpt >= 0;

  const rawInvariants: unknown = own(contract, "invariants");
  if (!isObj(contract) || !safeIsArray(rawInvariants)) return failClosedReport(strict, maxChars);

  try {
    const visible: unknown[] = [];
    let flaggedHoldouts = 0;
    for (const inv of rawInvariants) {
      if (own(inv, "holdout") === true) flaggedHoldouts++;
      else visible.push(inv);
    }
    const holdouts = hasValidHoldoutOpt
      ? Math.max(flaggedHoldouts, Math.min(1_000_000, Math.floor(holdoutOpt)))
      : flaggedHoldouts;
    const invariants = visible.map((inv, i) => auditInvariant(inv, i));
    const hard = invariants.filter((i) => i.severity === "hard").length;
    const soft = invariants.length - hard;

    const contractRisks: MutationRisk[] = [];
    if (invariants.length === 0) contractRisks.push(makeRisk("EMPTY_CONTRACT"));
    else if (hard === 0) contractRisks.push(makeRisk("NO_HARD_GATE"));
    if (holdouts === 0 && (hasValidHoldoutOpt || invariants.length >= 2)) contractRisks.push(makeRisk("ZERO_HOLDOUTS"));
    if (invariants.length === 1) contractRisks.push(makeRisk("SINGLE_PROBE_SURFACE"));
    const commands = visible.filter((inv) => own(inv, "type") === "command");
    if (commands.length >= 3) {
      const errorPath = commands.some((inv) => {
        const exp = own(inv, "expected");
        const codesRaw = own(exp, "exitCode");
        const exits = safeIsArray(codesRaw) ? codesRaw : [codesRaw];
        try {
          return exits.some((c) => typeof c === "number" && c !== 0) || hasAny(exp, ["stderrContains", "stderrExact"]);
        } catch {
          return false;
        }
      });
      if (!errorPath) contractRisks.push(makeRisk("CLI_NO_ERROR_PATH"));
    }
    const rawFixtures = own(contract, "fixtures");
    if (isObj(rawFixtures)) {
      const hasHttpSetup = arr(own(rawFixtures, "httpSetup")).length > 0;
      const hasHttpTeardown = arr(own(rawFixtures, "httpTeardown")).length > 0;
      const hasCmdSetup = arr(own(rawFixtures, "commandSetup")).length > 0;
      const hasCmdTeardown = arr(own(rawFixtures, "commandTeardown")).length > 0;
      if ((hasHttpSetup && !hasHttpTeardown) || (hasCmdSetup && !hasCmdTeardown)) {
        contractRisks.push(makeRisk("FIXTURE_UNBALANCED_LIFECYCLE"));
      }
    }

    let score = 0;
    if (invariants.length > 0) {
      const avg = invariants.reduce((sum, i) => sum + i.score, 0) / invariants.length;
      const penalty = Math.min(MAX_CONTRACT_PENALTY, contractRisks.reduce((sum, r) => sum + r.deduction, 0));
      score = Math.round(clamp(avg - penalty));
    }

    const allRisks: MutationRisk[] = [];
    for (const r of contractRisks) allRisks.push(r);
    for (const inv of invariants) {
      for (const r of inv.risks) allRisks.push(r);
    }
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const r of allRisks) counts[r.severity]++;

    const domainAgg = new Map<Domain, { count: number; total: number }>();
    for (const inv of invariants) {
      const agg = domainAgg.get(inv.domain) ?? { count: 0, total: 0 };
      agg.count++;
      agg.total += inv.score;
      domainAgg.set(inv.domain, agg);
    }
    const byDomain: MutationAuditReport["byDomain"] = {};
    for (const domain of [...domainAgg.keys()].sort()) {
      const agg = domainAgg.get(domain)!;
      const avgScore = Math.round(agg.total / agg.count);
      byDomain[domain] = { count: agg.count, avgScore, grade: scoreToGrade(avgScore) };
    }

    const critical = counts.critical > 0;
    const ok = strict ? !critical && score >= minScore : !critical;
    const base: Omit<MutationAuditReport, "hardeningBrief"> = {
      ok, strict, exitCode: ok ? 0 : 1, score, grade: scoreToGrade(score),
      summary: { invariants: invariants.length, hard, soft, holdouts, ...counts },
      byDomain, invariants, contractRisks,
      topRisks: selectTopRisks(allRisks, MAX_TOP_RISKS)
    };
    return { ...base, hardeningBrief: buildBrief(base, maxChars) };
  } catch {
    return failClosedReport(strict, maxChars);
  }
}

export function formatPrettyMutationAudit(report: MutationAuditReport, options: { color?: boolean } = {}): string {
  const color = own(options, "color") === true;
  const paint = (code: string, text: string): string => styleAnsi(text, code, color);
  const clean = (v: unknown, max = 240): string => sanitizeSingleLine(safeString(v), max);
  const gradeColor = (g: string): string => (g === "A" || g === "B" ? ANSI.green : g === "C" ? ANSI.yellow : ANSI.red);

  const r = isObj(report) ? report : {};
  const rawSummary = own(r, "summary");
  const s = isObj(rawSummary) ? rawSummary : { invariants: 0, hard: 0, soft: 0, holdouts: 0, critical: 0, high: 0, medium: 0, low: 0 };
  const grade = clean(own(r, "grade") ?? "F", 1) || "F";
  const score = num(own(r, "score")) ?? 0;
  const status = own(r, "ok") === true ? paint(ANSI.green, "PASS") : paint(ANSI.red, "FAIL");
  const isStrict = own(r, "strict") === true;

  const lines: string[] = [
    `${paint(ANSI.bold, "Oracle strength audit")}: grade ${paint(gradeColor(grade), grade)} (${score}/100) ${status}${isStrict ? " [strict]" : ""}`,
    `Invariants: ${num(own(s, "invariants")) ?? 0} (hard ${num(own(s, "hard")) ?? 0}, soft ${num(own(s, "soft")) ?? 0}), holdouts ${num(own(s, "holdouts")) ?? 0}`,
    `Risks: critical ${num(own(s, "critical")) ?? 0}, high ${num(own(s, "high")) ?? 0}, medium ${num(own(s, "medium")) ?? 0}, low ${num(own(s, "low")) ?? 0}`
  ];

  const rawByDomain = own(r, "byDomain");
  let domains: string[] = [];
  if (isObj(rawByDomain)) {
    try {
      domains = Object.keys(rawByDomain).filter((k) => !isForbiddenObjectKey(k)).sort();
    } catch {
      domains = [];
    }
  }
  if (domains.length > 0) {
    lines.push("", "By domain:", `  ${"domain".padEnd(8)}${"count".padStart(6)}${"avg".padStart(6)}  grade`);
    for (const d of domains) {
      const row = own(rawByDomain, d);
      const g = clean(own(row, "grade") ?? "F", 1) || "F";
      lines.push(
        `  ${clean(d, 8).padEnd(8)}${String(num(own(row, "count")) ?? 0).padStart(6)}${String(num(own(row, "avgScore")) ?? 0).padStart(6)}  ${paint(gradeColor(g), g)}`
      );
    }
  }

  const rawTop = own(r, "topRisks");
  const top: unknown[] = [];
  if (safeIsArray(rawTop)) {
    try {
      for (const item of rawTop) {
        if (top.length >= MAX_TOP_RISKS) break;
        top.push(item);
      }
    } catch {
      // Ignore hostile topRisks array traps.
    }
  }
  lines.push("");
  if (top.length === 0) {
    lines.push("No stub-bypass mutation risks detected.");
  } else {
    lines.push("Top stub-bypass mutation risks:");
    top.forEach((risk, i) => {
      const sev = clean(own(risk, "severity"), 16).toUpperCase();
      const sevPaint = sev === "CRITICAL" || sev === "HIGH" ? ANSI.red : sev === "MEDIUM" ? ANSI.yellow : ANSI.reset;
      const inv = own(risk, "invariantId");
      lines.push(`  ${i + 1}. [${paint(sevPaint, sev)}] ${clean(own(risk, "code"), 64)}${inv !== undefined ? ` (${clean(inv, MAX_ID_CHARS)})` : ""}`);
      lines.push(`     mutant: ${clean(own(risk, "mutantScenario"))}`);
      lines.push(`     fix: ${clean(own(risk, "recommendation"))}`);
    });
  }
  return `${lines.join("\n")}\n`;
}
