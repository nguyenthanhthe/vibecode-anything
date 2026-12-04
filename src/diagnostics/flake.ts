/**
 * Zero-dependency multi-run flake & nondeterminism detector for vibecode-anything.
 */

import { VibecodeError } from "../core/errors.js";
import { resolveWorkspace } from "../core/store.js";
import { verifyContract } from "../oracles/index.js";
import type { ContractV02, Invariant, NormalizeMode, OracleContext, VerifyDeps } from "../core/types.js";

export type FlakeClassification =
  | "deterministic_pass"
  | "deterministic_fail"
  | "flaky_intermittent"
  | "nondeterministic_output"
  | "skipped";

export type NondeterminismKind =
  | "timestamps"
  | "uuids_or_ids"
  | "paths_or_pids"
  | "line_or_array_order"
  | "latency_jitter"
  | "ansi_or_crlf";

export interface SuggestedNormalizeRule {
  kind: NondeterminismKind;
  normalizeModes: NormalizeMode[];
  description: string;
  contractHint: string;
}

export interface InvariantFlakeReport {
  id: string;
  type: string;
  severity: string;
  redacted: boolean;
  runs: number;
  passCount: number;
  failCount: number;
  skippedCount: number;
  classification: FlakeClassification;
  distinctOutputHashes: number;
  distinctFailureSignatures: number;
  nondeterminismKinds: NondeterminismKind[];
  suggestedRules: SuggestedNormalizeRule[];
  sampleFailures: string[];
}

export interface FlakeAnalysisReport {
  ok: boolean;
  contractName: string;
  runs: number;
  evaluated: number;
  deterministicPass: number;
  deterministicFail: number;
  flakyIntermittent: number;
  nondeterministicOutput: number;
  skipped: number;
  hasFlakes: boolean;
  invariants: InvariantFlakeReport[];
  suggestedNormalizeModes: NormalizeMode[];
  generatedAt: string;
}

export interface AnalyzeFlakesOptions {
  runs?: number;
  cwd?: string;
  target?: string;
  strict?: boolean;
  invariantIds?: string[];
  headers?: Record<string, string>;
  storageState?: string;
  revealHoldouts?: boolean;
}

export interface FormatPrettyFlakeOptions {
  color?: boolean;
}

const DEFAULT_RUNS = 3;
const MIN_RUNS = 2;
const MAX_RUNS = 10;
const MAX_SAMPLE_FAILURES = 3;
const MAX_SCAN_SAMPLES = 64;
const MAX_SCAN_CHARS = 32_768;
const MAX_ORDER_ITEMS = 200;

const KIND_ORDER: readonly NondeterminismKind[] = [
  "timestamps", "uuids_or_ids", "paths_or_pids", "line_or_array_order", "latency_jitter", "ansi_or_crlf"
];
const NORMALIZE_MODE_ORDER: readonly NormalizeMode[] = ["timestamps", "paths", "ansi", "crlf", "trim"];
const ANSI = { reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" } as const;
const SKIPPED_DIFF_KEYS = new Set(["diffPng", "diffPath", "diffPngPath", "candidatePath", "referencePath"]);
const ALWAYS_DYNAMIC_ID_KEYS = new Set([
  "req_id", "req-id", "reqid", "request_id", "request-id", "requestid",
  "trace_id", "trace-id", "traceid", "span_id", "span-id", "spanid",
  "corr_id", "correlation_id", "correlation-id", "correlationid", "nonce"
]);

// Linear-time (ReDoS-safe) nondeterminism patterns.
const ISO_OR_SQL_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\b/;
const EPOCH_MS_RE = /\b[12]\d{12}\b/;
const LABELED_EPOCH_RE = /\b(?:timestamp|ts|time|epoch|created_at|updated_at)["']?\s*[:=]\s*["']?1\d{9}(?:\d{3})?\b/i;
const RFC_DATE_RE =
  /\b(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))\s+\d{4}\s+\d{2}:\d{2}:\d{2}\b/i;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const PREFIXED_ID_RE = /\b(?:req|request|trace|span|corr|correlation|job|txn|nonce)_[A-Za-z0-9_-]{6,64}\b/i;
const LONG_HEX_RE = /\b[0-9a-f]{24,64}\b/gi;
const KV_ID_RE = /\b(id|req(?:uest)?[_-]?id|trace[_-]?id|span[_-]?id|corr(?:elation)?[_-]?id|session[_-]?id|run[_-]?id|job[_-]?id|nonce)["']?\s*[:=]\s*["']?([A-Za-z0-9._-]{3,64})/gi;
const UNIX_TEMP_PATH_RE = /(?:^|[\s"'`(=:,])(?:\/private\/tmp\/|\/tmp\/|\/var\/tmp\/|\/var\/folders\/)[^\s"'`<>()[\]{}]+/;
const WIN_TEMP_PATH_RE = /[A-Za-z]:[\\/](?:Users[\\/][^\\/"'`<>\r\n]{1,64}[\\/](?:AppData[\\/]Local[\\/])?Temp|Windows[\\/]Temp|Temp)[\\/][^\s"'`<>]+/i;
const PID_RE = /\b(?:(?:pid|ppid|process[_-]?id)["']?\s*[:=]\s*["']?\d{2,7}|pid\s+#?\d{2,7})\b/i;
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_SIGNAL_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\\u001b\[|\\x1b\[/i;
const CRLF_MENTION_RE = /\bcrlf\b|line endings?/i;
const LATENCY_JITTER_RE = /\blatency\s+\d+(?:\.\d+)?\s*ms\s*>\s*maxLatencyMs(?:\s+\d+(?:\.\d+)?\s*ms)?\b/i;
const ORDER_MISMATCH_RE = /\b(?:order(?:ing)?\s+mismatch|out\s+of\s+order|array\s+order|line\s+order|index\s+mismatch)\b/i;
const EXPECTED_ARRAY_PAIR_RE = /expected\s+(\[[^\r\n]{1,500}\]),\s*got\s+(\[[^\r\n]{1,500}\])/i;

// Linear-time secret & vault path sanitizers.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const TOKEN_RE = /[^\s"'`<>()[\]{}=]+/g;
const HOLDOUT_FILE_RE = /\bholdouts?(?:-[A-Za-z0-9._-]+)?\.json\b/i;
const URL_CREDS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const BARE_USERPASS_RE = /(^|[\s"'`(<\[=])([A-Za-z0-9._~%-]+:[^@\s"'`<>\/]+)(@[A-Za-z0-9.-]+)/g;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_COOKIE_RE = /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["']\s*[:=]\s*["'])([^"'\r\n]+)(["'])/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|password|passwd|secret)\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const AUTH_SCHEME_TOKEN_RE = /(\b(?:Bearer|Basic|Digest|Token)\s+)([A-Za-z0-9._~+/=-]{4,})/gi;
const STANDALONE_API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,})\b/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeLine(input: string): string {
  return String(input)
    .replace(TOKEN_RE, (tok) => (tok.toLowerCase().includes(".vibecode-vault") || HOLDOUT_FILE_RE.test(tok) ? "[REDACTED_VAULT]" : tok))
    .replace(ANSI_CSI_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(URL_CREDS_RE, "$1[REDACTED]$3")
    .replace(BARE_USERPASS_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_TOKEN_RE, "$1[REDACTED]")
    .replace(STANDALONE_API_KEY_RE, "[REDACTED]")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isPermutation(a: readonly string[], b: readonly string[]): boolean {
  if (a.length < 2 || a.length !== b.length || a.every((v, i) => v === b[i])) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function hasUnifiedDiffReorder(sample: string): boolean {
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of sample.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) continue;
    if (line.startsWith("-")) removed.push(line.slice(1).trim());
    else if (line.startsWith("+")) added.push(line.slice(1).trim());
    if (removed.length > MAX_ORDER_ITEMS || added.length > MAX_ORDER_ITEMS) return false;
  }
  return isPermutation(removed, added);
}

function hasExpectedArrayReorder(sample: string): boolean {
  const match = EXPECTED_ARRAY_PAIR_RE.exec(sample);
  if (!match) return false;
  try {
    const exp = JSON.parse(match[1]) as unknown;
    const act = JSON.parse(match[2]) as unknown;
    if (!Array.isArray(exp) || !Array.isArray(act) || exp.length < 2 || exp.length !== act.length) return false;
    return isPermutation(exp.map((v) => JSON.stringify(v)), act.map((v) => JSON.stringify(v)));
  } catch {
    return false;
  }
}

function hasCrossSampleReorder(samples: readonly string[]): boolean {
  if (samples.length < 2) return false;
  const lineGroups: string[][] = [];
  const tokenGroups: string[][] = [];
  for (const raw of samples) {
    const lines = raw.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim())
      .filter((l) => l.length > 0 && l !== "--- expected" && l !== "+++ actual" && l !== "@@")
      .slice(0, MAX_ORDER_ITEMS);
    if (lines.length >= 2) lineGroups.push(lines);
    const lower = raw.toLowerCase();
    if (!(lower.includes("expected") && lower.includes("got"))) {
      const tokens = raw.split(/[\s,[\]{}"']+/).map((t) => t.trim()).filter(Boolean).slice(0, MAX_ORDER_ITEMS);
      if (tokens.length >= 2) tokenGroups.push(tokens);
    }
  }
  const check = (groups: string[][]): boolean =>
    groups.some((g, i) => groups.slice(i + 1).some((other) => isPermutation(g, other)));
  return check(lineGroups) || check(tokenGroups);
}

function hasLongRandomHex(text: string): boolean {
  LONG_HEX_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LONG_HEX_RE.exec(text)) !== null) {
    if (/[0-9]/.test(m[0]) && /[a-f]/i.test(m[0])) return true;
  }
  return false;
}

/** Pure linear-time detector for nondeterminism signals across failure/diff/output samples. */
export function detectNondeterminismKinds(samples: readonly string[]): NondeterminismKind[] {
  const found = new Set<NondeterminismKind>();
  const bounded: string[] = [];
  const idValuesByKey = new Map<string, Set<string>>();

  for (const raw of samples) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    bounded.push(raw.length > MAX_SCAN_CHARS ? raw.slice(0, MAX_SCAN_CHARS) : raw);
    if (bounded.length >= MAX_SCAN_SAMPLES) break;
  }

  for (const text of bounded) {
    if (!found.has("timestamps") && (ISO_OR_SQL_TS_RE.test(text) || EPOCH_MS_RE.test(text) || LABELED_EPOCH_RE.test(text) || RFC_DATE_RE.test(text))) {
      found.add("timestamps");
    }
    if (!found.has("uuids_or_ids")) {
      if (UUID_RE.test(text) || PREFIXED_ID_RE.test(text) || hasLongRandomHex(text)) {
        found.add("uuids_or_ids");
      } else {
        KV_ID_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = KV_ID_RE.exec(text)) !== null) {
          const key = m[1].toLowerCase();
          const val = m[2];
          if (!val || val.startsWith("[REDACTED")) continue;
          if (ALWAYS_DYNAMIC_ID_KEYS.has(key) && val.length >= 6) { found.add("uuids_or_ids"); break; }
          const seen = idValuesByKey.get(key) ?? new Set<string>();
          seen.add(val);
          idValuesByKey.set(key, seen);
          if (seen.size >= 2) { found.add("uuids_or_ids"); break; }
        }
      }
    }
    if (!found.has("paths_or_pids") && (UNIX_TEMP_PATH_RE.test(text) || WIN_TEMP_PATH_RE.test(text) || PID_RE.test(text))) {
      found.add("paths_or_pids");
    }
    if (!found.has("ansi_or_crlf") && (ANSI_SIGNAL_RE.test(text) || text.includes("\r\n") || text.includes("\\r\\n") || CRLF_MENTION_RE.test(text))) {
      found.add("ansi_or_crlf");
    }
    if (!found.has("latency_jitter") && LATENCY_JITTER_RE.test(text)) {
      found.add("latency_jitter");
    }
    if (!found.has("line_or_array_order") && (ORDER_MISMATCH_RE.test(text) || hasUnifiedDiffReorder(text) || hasExpectedArrayReorder(text))) {
      found.add("line_or_array_order");
    }
  }

  if (!found.has("line_or_array_order") && hasCrossSampleReorder(bounded)) {
    found.add("line_or_array_order");
  }
  return KIND_ORDER.filter((kind) => found.has(kind));
}

const RULE_SPECS: Record<
  NondeterminismKind,
  { modes: readonly NormalizeMode[]; description: string; hintMissing: (modes: NormalizeMode[]) => string; hintConfigured: string }
> = {
  timestamps: {
    modes: ["timestamps"],
    description: "Output contains volatile timestamps or epoch values across runs.",
    hintMissing: () => 'Add "timestamps" to expected.normalize (or assert dynamic timestamps via expected.stdoutRegex / expected.jsonPaths matches).',
    hintConfigured: 'Timestamps still vary with "timestamps" enabled; use expected.stdoutRegex or expected.jsonPaths matches for custom date formats.'
  },
  uuids_or_ids: {
    modes: [],
    description: "Output contains volatile UUIDs or dynamic request/trace IDs across runs.",
    hintMissing: () => 'Use expected.jsonPaths regex ("matches") or expected.stdoutRegex assertions instead of exact matching for dynamic UUIDs/IDs.',
    hintConfigured: 'Use expected.jsonPaths regex ("matches") or expected.stdoutRegex assertions instead of exact matching for dynamic UUIDs/IDs.'
  },
  paths_or_pids: {
    modes: ["paths"],
    description: "Output contains volatile temp paths or process IDs across runs.",
    hintMissing: () => 'Add "paths" to expected.normalize and replace raw temp directory/PID literals with expected.stdoutRegex or expected.jsonPaths matches.',
    hintConfigured: "Volatile temp paths or PIDs still vary; replace exact path/PID assertions with expected.stdoutRegex or expected.jsonPaths matches."
  },
  ansi_or_crlf: {
    modes: ["ansi", "crlf"],
    description: "Output contains ANSI escape sequences or CRLF/LF line-ending drift.",
    hintMissing: (modes) => `Add ${modes.map((m) => `"${m}"`).join(" and ")} to expected.normalize (and "trim" if trailing whitespace drifts).`,
    hintConfigured: 'ANSI/CRLF normalization is already enabled; add "trim" to expected.normalize or inspect control characters.'
  },
  latency_jitter: {
    modes: [],
    description: "Observed request latency exceeded expected.maxLatencyMs intermittently.",
    hintMissing: () => "Increase expected.maxLatencyMs headroom or warm up the target before verification.",
    hintConfigured: "Increase expected.maxLatencyMs headroom or warm up the target before verification."
  },
  line_or_array_order: {
    modes: [],
    description: "Output lines or array elements appear in nondeterministic order across runs.",
    hintMissing: () => "Sort output deterministically in the target, or use order-insensitive expected.stdoutContains / expected.jsonSchema assertions.",
    hintConfigured: "Sort output deterministically in the target, or use order-insensitive expected.stdoutContains / expected.jsonSchema assertions."
  }
};

/** Synthesizes actionable `expected.normalize` modes and contract hints, omitting modes already configured. */
export function synthesizeNormalizeRules(
  kinds: readonly NondeterminismKind[],
  existingNormalize: readonly NormalizeMode[] = []
): SuggestedNormalizeRule[] {
  const existing = new Set<NormalizeMode>(existingNormalize);
  const seen = new Set<NondeterminismKind>();
  const rules: SuggestedNormalizeRule[] = [];
  for (const kind of kinds) {
    if (seen.has(kind)) continue;
    seen.add(kind);
    const spec = RULE_SPECS[kind];
    const normalizeModes = spec.modes.filter((m) => !existing.has(m));
    const contractHint = sanitizeLine(
      normalizeModes.length > 0 ? spec.hintMissing(normalizeModes) : spec.hintConfigured
    );
    rules.push({ kind, normalizeModes, description: spec.description, contractHint });
  }
  return rules;
}

function extractDiffSignals(diff: unknown, out: string[], depth = 0): void {
  if (depth > 3 || diff === null || diff === undefined) return;
  if (typeof diff === "string") { if (diff.length > 0) out.push(diff); return; }
  if (Array.isArray(diff)) {
    for (const item of diff.slice(0, 12)) {
      if (isRecord(item)) {
        const parts: string[] = [];
        if (typeof item.path === "string") parts.push(item.path);
        if (typeof item.message === "string") parts.push(item.message);
        if ("expected" in item || "actual" in item) {
          parts.push(`expected ${JSON.stringify(item.expected)}, got ${JSON.stringify(item.actual)}`);
        }
        if (parts.length > 0) out.push(parts.join(": "));
      } else {
        extractDiffSignals(item, out, depth + 1);
      }
    }
    return;
  }
  if (isRecord(diff)) {
    for (const [k, v] of Object.entries(diff)) {
      if (!SKIPPED_DIFF_KEYS.has(k)) extractDiffSignals(v, out, depth + 1);
    }
  }
}

interface InvariantAccumulator {
  id: string;
  type: string;
  severity: string;
  redacted: boolean;
  passCount: number;
  failCount: number;
  skippedCount: number;
  outputHashes: Set<string>;
  failureSignatures: Set<string>;
  rawSignals: string[];
  sampleFailures: string[];
  sampleFailureSet: Set<string>;
}

/** Runs `verifyContract` sequentially (always bypassing replay cache) to detect flakes and nondeterminism. */
export async function analyzeFlakes(
  contract: ContractV02,
  options: AnalyzeFlakesOptions = {},
  deps: VerifyDeps = {}
): Promise<FlakeAnalysisReport> {
  const runs = options.runs === undefined ? DEFAULT_RUNS : options.runs;
  if (typeof runs !== "number" || !Number.isInteger(runs) || runs < MIN_RUNS || runs > MAX_RUNS) {
    throw new VibecodeError("CONFIG_INVALID", `Invalid runs=${String(options.runs)}: expected integer ${MIN_RUNS}..${MAX_RUNS}.`);
  }
  const revealHoldouts = Boolean(options.revealHoldouts);
  const strict = Boolean(options.strict);
  const contractInvById = new Map<string, Invariant>((contract.invariants || []).map((inv) => [inv.id, inv]));
  const workspace = options.cwd ? resolveWorkspace(options.cwd) : null;
  const baseCtx: Omit<OracleContext, "runtimeCache"> = {
    target: options.target ?? "",
    contract,
    strict,
    useCache: false,
    revealHoldouts,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(workspace ? { artifactsDir: workspace.artifactsDir, cacheDir: workspace.cacheDir } : {}),
    ...(options.invariantIds ? { invariantIds: options.invariantIds } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.storageState ? { storageState: options.storageState } : {})
  };

  const accumulators = new Map<string, InvariantAccumulator>();
  for (let runIdx = 0; runIdx < runs; runIdx++) {
    const report = await verifyContract(contract, { ...baseCtx, runtimeCache: {} }, deps);
    for (const res of report.results) {
      let acc = accumulators.get(res.id);
      if (!acc) {
        acc = {
          id: res.id, type: String(res.type), severity: res.severity, redacted: false,
          passCount: 0, failCount: 0, skippedCount: 0,
          outputHashes: new Set<string>(), failureSignatures: new Set<string>(),
          rawSignals: [], sampleFailures: [], sampleFailureSet: new Set<string>()
        };
        accumulators.set(res.id, acc);
      }

      const contractInv = contractInvById.get(res.id);
      const isHoldout = !revealHoldouts && (contractInv?.holdout === true || !contractInvById.has(res.id));
      if (isHoldout || res.metrics?.redacted === true) acc.redacted = true;

      if (res.status === "pass" || (res.status === "warn" && !strict)) acc.passCount++;
      else if (res.status === "skipped") acc.skippedCount++;
      else acc.failCount++;

      if (acc.redacted) continue;
      if (typeof res.metrics?.candidateOutputHash === "string" && res.metrics.candidateOutputHash.length > 0) {
        acc.outputHashes.add(res.metrics.candidateOutputHash);
      }
      if (res.status === "fail" || res.status === "error" || (res.status === "warn" && strict)) {
        const runSignals: string[] = [];
        const failureLines: string[] = [];
        for (const f of res.failures || []) {
          if (typeof f === "string" && f.length > 0) { runSignals.push(f); failureLines.push(f); }
        }
        if (typeof res.reason === "string" && res.reason.length > 0) {
          runSignals.push(res.reason);
          if (failureLines.length === 0) failureLines.push(res.reason);
        }
        if (typeof res.diagnostic?.message === "string" && res.diagnostic.message.length > 0) {
          runSignals.push(res.diagnostic.message);
          if (failureLines.length === 0) failureLines.push(res.diagnostic.message);
        }
        extractDiffSignals(res.diff, runSignals);
        for (const sig of runSignals) {
          if (acc.rawSignals.length < MAX_SCAN_SAMPLES) acc.rawSignals.push(sig);
        }
        acc.failureSignatures.add(runSignals.length > 0 ? runSignals.join("\n---\n") : `status:${res.status}`);
        for (const line of failureLines) {
          if (acc.sampleFailures.length >= MAX_SAMPLE_FAILURES) break;
          const clean = sanitizeLine(line);
          if (clean.length > 0 && !acc.sampleFailureSet.has(clean)) {
            acc.sampleFailureSet.add(clean);
            acc.sampleFailures.push(clean);
          }
        }
      }
    }
  }

  const invariants: InvariantFlakeReport[] = [];
  const allSuggestedModes = new Set<NormalizeMode>();
  let deterministicPass = 0, deterministicFail = 0, flakyIntermittent = 0, nondeterministicOutput = 0, skipped = 0;

  for (const acc of accumulators.values()) {
    const distinctOutputHashes = acc.redacted ? 0 : acc.outputHashes.size;
    const distinctFailureSignatures = acc.redacted ? 0 : acc.failureSignatures.size;
    const nondeterminismKinds = acc.redacted ? [] : detectNondeterminismKinds(acc.rawSignals);
    const suggestedRules = acc.redacted ? [] : synthesizeNormalizeRules(nondeterminismKinds, contractInvById.get(acc.id)?.expected?.normalize);
    const sampleFailures = acc.redacted ? [] : acc.sampleFailures;

    let classification: FlakeClassification;
    if (acc.skippedCount === runs) { classification = "skipped"; skipped++; }
    else if (acc.passCount > 0 && acc.failCount > 0) { classification = "flaky_intermittent"; flakyIntermittent++; }
    else if (acc.passCount === runs && distinctOutputHashes > 1) { classification = "nondeterministic_output"; nondeterministicOutput++; }
    else if (acc.failCount === runs && (distinctOutputHashes > 1 || distinctFailureSignatures > 1 || nondeterminismKinds.length > 0)) {
      classification = "nondeterministic_output"; nondeterministicOutput++;
    } else if (acc.passCount === runs) { classification = "deterministic_pass"; deterministicPass++; }
    else { classification = "deterministic_fail"; deterministicFail++; }

    for (const rule of suggestedRules) for (const m of rule.normalizeModes) allSuggestedModes.add(m);
    invariants.push({
      id: acc.id, type: acc.type, severity: acc.severity, redacted: acc.redacted, runs,
      passCount: acc.passCount, failCount: acc.failCount, skippedCount: acc.skippedCount,
      classification, distinctOutputHashes, distinctFailureSignatures, nondeterminismKinds, suggestedRules, sampleFailures
    });
  }

  const hasFlakes = flakyIntermittent > 0 || nondeterministicOutput > 0;
  return {
    ok: !hasFlakes && deterministicFail === 0,
    contractName: sanitizeLine(contract.target?.name || "unknown"),
    runs,
    evaluated: invariants.length - skipped,
    deterministicPass,
    deterministicFail,
    flakyIntermittent,
    nondeterministicOutput,
    skipped,
    hasFlakes,
    invariants,
    suggestedNormalizeModes: NORMALIZE_MODE_ORDER.filter((m) => allSuggestedModes.has(m)),
    generatedAt: new Date().toISOString()
  };
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function classificationBadge(classification: FlakeClassification, useColor: boolean): string {
  switch (classification) {
    case "deterministic_pass": return style("[PASS]", `${ANSI.bold}${ANSI.green}`, useColor);
    case "deterministic_fail": return style("[FAIL]", `${ANSI.bold}${ANSI.red}`, useColor);
    case "flaky_intermittent": return style("[FLAKY]", `${ANSI.bold}${ANSI.yellow}`, useColor);
    case "nondeterministic_output": return style("[NONDET]", `${ANSI.bold}${ANSI.yellow}`, useColor);
    case "skipped": return style("[SKIP]", `${ANSI.bold}${ANSI.dim}`, useColor);
  }
}

/** Formats a FlakeAnalysisReport for human-readable terminal display (plain or ANSI color). */
export function formatPrettyFlake(report: FlakeAnalysisReport, options: FormatPrettyFlakeOptions = {}): string {
  const useColor = options.color === true;
  const bannerText = report.ok ? "STABLE" : report.hasFlakes ? "FLAKY" : "DETERMINISTIC FAIL";
  const bannerColor = report.ok ? `${ANSI.bold}${ANSI.green}` : report.hasFlakes ? `${ANSI.bold}${ANSI.yellow}` : `${ANSI.bold}${ANSI.red}`;
  const lines = [
    `${style(`[${bannerText}]`, bannerColor, useColor)} ${style(sanitizeLine(report.contractName), ANSI.bold, useColor)} (${report.runs} runs)`,
    `Summary:         evaluated=${report.evaluated}, pass=${report.deterministicPass}, fail=${report.deterministicFail}, flaky=${report.flakyIntermittent}, nondeterministic=${report.nondeterministicOutput}, skipped=${report.skipped}`
  ];

  if (report.suggestedNormalizeModes.length > 0) {
    lines.push(`Normalize Modes: ${style(report.suggestedNormalizeModes.join(", "), ANSI.cyan, useColor)}`);
  }
  if (report.invariants.length > 0) {
    lines.push(`Invariants (${report.invariants.length}):`);
    for (const inv of report.invariants) {
      const counts = `${inv.passCount}/${inv.runs} pass, ${inv.failCount} fail${inv.skippedCount > 0 ? `, ${inv.skippedCount} skipped` : ""}`;
      const redactedTag = inv.redacted ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}` : "";
      lines.push(`  - ${classificationBadge(inv.classification, useColor)} ${sanitizeLine(inv.id)} ${style(`(${inv.type}, ${inv.severity})`, ANSI.dim, useColor)} ${counts}${redactedTag}`);
      if (inv.redacted) continue;
      const signals: string[] = [];
      if (inv.distinctOutputHashes > 1) signals.push(`hashes=${inv.distinctOutputHashes}`);
      if (inv.nondeterminismKinds.length > 0) signals.push(`kinds=${inv.nondeterminismKinds.join(", ")}`);
      if (signals.length > 0) lines.push(`    ${style("signals:", ANSI.dim, useColor)} ${signals.join("; ")}`);
      for (const rule of inv.suggestedRules) lines.push(`    ${style("hint:", ANSI.dim, useColor)} ${sanitizeLine(rule.contractHint)}`);
      for (const sample of inv.sampleFailures) lines.push(`    ${style("failure:", ANSI.dim, useColor)} ${sanitizeLine(sample)}`);
    }
  }
  return lines.join("\n");
}
