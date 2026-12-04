/**
 * Zero-dependency multi-run flake & nondeterminism detector for vibecode-anything.
 */

import fs from "node:fs";
import path from "node:path";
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
const MAX_SAMPLE_FAILURE_CHARS = 4096;
const MAX_SCAN_SAMPLES = 64;
const MAX_SCAN_CHARS = 32_768;
const MAX_ORDER_ITEMS = 200;
const SKIPPED_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
const HOLDOUT_FILE_RE = /(?:^|[\\/_])holdouts?(?:-[A-Za-z0-9._-]+)?\.json(?:$|[?#:,;])|\bholdouts?(?:-[A-Za-z0-9._-]+)?\.json\b/i;
const VAULT_ENV_ASSIGN_RE =
  /(\bVIBECODE_VAULT_DIR\b[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;})&#]+)/gi;
const URL_CREDS_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{1,15}:\/\/)([^:@\s"'`<>\/]+:[^@\s"'`<>\/]+)(@)/gi;
const BARE_USERPASS_RE = /(^|[\s"'`(<\[=])([A-Za-z0-9._~%-]{1,64}:[^@\s"'`<>\/()[\]{}=,;]{1,128})(@[A-Za-z0-9.-]+)/g;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|set-cookie|cookie|x-[a-z0-9-]{0,24}(?:key|token|secret|auth)|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["'][ \t]*[:=][ \t]*["'])((?:\\[^\r\n]|[^"'\\\r\n])+)(["'])/gi;
const SENSITIVE_COOKIE_RE = /(\b(?:set-cookie|cookie)\b[ \t]*[:=][ \t]*)([^\r\n}]+)/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-[a-z0-9-]{0,24}(?:key|token|secret|auth)|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|password|passwd|secret)\b[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic|token|digest|apikey)[ \t]+)?[^\s'",;})&#]+)/gi;
const SENSITIVE_ENV_ASSIGN_RE =
  /(\b[A-Z0-9_]{0,40}(?:SECRET|TOKEN|API_?KEY|PASSWORD|PASSWD|PRIVATE_?KEY|JWT|AUTH_?KEY|CLIENT_?SECRET|SIGNING_?KEY|ACCESS_?KEY)\b[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;})&#]+)/gi;
const AUTH_SCHEME_TOKEN_RE = /(\b(?:Bearer|Basic|Digest|Token)[ \t]+)([A-Za-z0-9._~+/=-]{4,})/gi;
const STANDALONE_API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,})\b/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownProp(obj: unknown, key: string): unknown {
  return isRecord(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function getActiveVaultPrefixes(): string[] {
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (!envVault) return [];
  const out = new Set<string>();
  const addVariant = (candidate: string): void => {
    const trimmed = candidate.trim().replace(/[\\/]+$/, "");
    if (trimmed.length < 4) return;
    const abs = path.resolve(trimmed);
    if (abs === path.parse(abs).root) return;
    out.add(trimmed.replace(/\\/g, "/").toLowerCase());
  };
  addVariant(envVault);
  const absVault = path.resolve(envVault);
  addVariant(absVault);
  try {
    if (fs.existsSync(absVault)) addVariant(fs.realpathSync(absVault));
  } catch {
    // ignore inaccessible vault path
  }
  return [...out];
}

function redactVaultSubstringsWithSpaces(text: string, vaultPrefixes: readonly string[]): string {
  const spaced = vaultPrefixes.filter((p) => p.includes(" "));
  if (spaced.length === 0) return text;
  let current = text;
  for (const needle of spaced) {
    const normalized = current.replace(/\\/g, "/").toLowerCase();
    let idx = normalized.indexOf(needle);
    if (idx === -1) continue;
    let out = "";
    let cursor = 0;
    while (idx !== -1) {
      out += current.slice(cursor, idx) + "[REDACTED_VAULT]";
      let end = idx + needle.length;
      while (end < current.length && !/[\s"'`<>()[\]{}=]/.test(current[end])) end++;
      cursor = end;
      idx = normalized.indexOf(needle, cursor);
    }
    out += current.slice(cursor);
    current = out;
  }
  return current;
}

function sanitizeLine(input: string): string {
  const vaultPrefixes = getActiveVaultPrefixes();
  let text = String(input)
    .replace(ANSI_CSI_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(VAULT_ENV_ASSIGN_RE, "$1[REDACTED_VAULT]");
  if (vaultPrefixes.length > 0) {
    text = redactVaultSubstringsWithSpaces(text, vaultPrefixes);
  }
  return text
    .replace(TOKEN_RE, (tok) => {
      const normTok = tok.replace(/\\/g, "/").toLowerCase();
      if (normTok.includes(".vibecode-vault") || HOLDOUT_FILE_RE.test(tok)) return "[REDACTED_VAULT]";
      for (const prefix of vaultPrefixes) {
        if (normTok.includes(prefix)) return "[REDACTED_VAULT]";
      }
      return tok;
    })
    .replace(URL_CREDS_RE, "$1[REDACTED]$3")
    .replace(BARE_USERPASS_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_ENV_ASSIGN_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_TOKEN_RE, "$1[REDACTED]")
    .replace(STANDALONE_API_KEY_RE, "[REDACTED]")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeBoundedLine(input: string, maxChars: number): string {
  const raw = String(input);
  if (raw.length <= maxChars) return sanitizeLine(raw);
  const sliced = sanitizeLine(raw.slice(0, maxChars + 256));
  return sliced.length > maxChars ? `${sliced.slice(0, Math.max(0, maxChars - 3))}...` : sliced;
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
  if (!Array.isArray(samples)) return [];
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

function isNondeterminismKind(value: unknown): value is NondeterminismKind {
  return typeof value === "string" && Object.hasOwn(RULE_SPECS, value);
}

/** Synthesizes actionable `expected.normalize` modes and contract hints, omitting modes already configured. */
export function synthesizeNormalizeRules(
  kinds: readonly NondeterminismKind[],
  existingNormalize: readonly NormalizeMode[] = []
): SuggestedNormalizeRule[] {
  if (!Array.isArray(kinds)) return [];
  const existing = new Set<NormalizeMode>(Array.isArray(existingNormalize) ? existingNormalize : []);
  const seen = new Set<NondeterminismKind>();
  const rules: SuggestedNormalizeRule[] = [];
  for (const rawKind of kinds) {
    if (!isNondeterminismKind(rawKind) || seen.has(rawKind)) continue;
    seen.add(rawKind);
    const spec = RULE_SPECS[rawKind];
    const normalizeModes = spec.modes.filter((m) => !existing.has(m));
    const contractHint = sanitizeLine(
      normalizeModes.length > 0 ? spec.hintMissing(normalizeModes) : spec.hintConfigured
    );
    rules.push({ kind: rawKind, normalizeModes, description: spec.description, contractHint });
  }
  return rules;
}

function safeJsonPreview(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  budget: { count: number } = { count: 0 }
): string {
  if (budget.count >= 128) return '"[Truncated]"';
  budget.count++;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value.length > 256 ? value.slice(0, 256) : value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value !== "object") return JSON.stringify(String(value));
  const obj = value as object;
  if (seen.has(obj)) return '"[Circular]"';
  if (depth >= 4) return '"[MaxDepth]"';
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const items = obj.slice(0, 24).map((item) => safeJsonPreview(item, depth + 1, seen, budget));
      return `[${items.join(",")}]`;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).slice(0, 24);
    const parts: string[] = [];
    for (const k of keys) {
      if (SKIPPED_PROTOTYPE_KEYS.has(k)) continue;
      let v: unknown;
      try {
        v = rec[k];
      } catch {
        v = "[Unreadable]";
      }
      parts.push(`${JSON.stringify(k)}:${safeJsonPreview(v, depth + 1, seen, budget)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

function extractDiffSignals(diff: unknown, out: string[], depth = 0, seen: WeakSet<object> = new WeakSet<object>()): void {
  if (depth > 3 || diff === null || diff === undefined || out.length >= MAX_SCAN_SAMPLES) return;
  if (typeof diff === "string") {
    if (diff.length > 0) out.push(diff.length > MAX_SCAN_CHARS ? diff.slice(0, MAX_SCAN_CHARS) : diff);
    return;
  }
  if (typeof diff !== "object") return;
  if (seen.has(diff)) return;
  seen.add(diff);
  try {
    if (Array.isArray(diff)) {
      for (const item of diff.slice(0, 12)) {
        if (out.length >= MAX_SCAN_SAMPLES) break;
        if (isRecord(item)) {
          const parts: string[] = [];
          const itemPath = ownProp(item, "path");
          const itemMsg = ownProp(item, "message");
          if (typeof itemPath === "string") parts.push(itemPath);
          if (typeof itemMsg === "string") parts.push(itemMsg);
          if (Object.hasOwn(item, "expected") || Object.hasOwn(item, "actual")) {
            parts.push(`expected ${safeJsonPreview(item.expected)}, got ${safeJsonPreview(item.actual)}`);
          }
          if (parts.length > 0) out.push(parts.join(": "));
        } else {
          extractDiffSignals(item, out, depth + 1, seen);
        }
      }
      return;
    }
    if (isRecord(diff)) {
      let keysVisited = 0;
      for (const [k, v] of Object.entries(diff)) {
        if (out.length >= MAX_SCAN_SAMPLES || keysVisited >= 64) break;
        keysVisited++;
        if (SKIPPED_DIFF_KEYS.has(k) || SKIPPED_PROTOTYPE_KEYS.has(k)) continue;
        extractDiffSignals(v, out, depth + 1, seen);
      }
    }
  } finally {
    seen.delete(diff);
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
  statusesSeen: Set<string>;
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
  deps: VerifyDeps & { verifyContract?: typeof verifyContract } = {}
): Promise<FlakeAnalysisReport> {
  const opts = isRecord(options) ? (options as AnalyzeFlakesOptions) : {};
  const safeDeps = isRecord(deps) ? (deps as VerifyDeps & { verifyContract?: typeof verifyContract }) : {};
  const runs = opts.runs === undefined ? DEFAULT_RUNS : opts.runs;
  if (typeof runs !== "number" || !Number.isInteger(runs) || runs < MIN_RUNS || runs > MAX_RUNS) {
    throw new VibecodeError("CONFIG_INVALID", `Invalid runs=${String(opts.runs)}: expected integer ${MIN_RUNS}..${MAX_RUNS}.`);
  }
  const safeContract: ContractV02 = isRecord(contract) ? contract : ({ invariants: [] } as unknown as ContractV02);
  const revealHoldouts = Boolean(opts.revealHoldouts);
  const strict = Boolean(opts.strict);
  const contractInvById = new Map<string, Invariant>();
  const contractInvs = Array.isArray(safeContract.invariants) ? safeContract.invariants : [];
  for (const inv of contractInvs) {
    if (isRecord(inv) && typeof inv.id === "string") {
      contractInvById.set(inv.id, inv as unknown as Invariant);
    }
  }
  const workspace = typeof opts.cwd === "string" && opts.cwd ? resolveWorkspace(opts.cwd) : null;
  const baseCtx: Omit<OracleContext, "runtimeCache"> = {
    target: typeof opts.target === "string" ? opts.target : "",
    contract: safeContract,
    strict,
    useCache: false,
    revealHoldouts,
    ...(typeof opts.cwd === "string" && opts.cwd ? { cwd: opts.cwd } : {}),
    ...(workspace ? { artifactsDir: workspace.artifactsDir, cacheDir: workspace.cacheDir } : {}),
    ...(Array.isArray(opts.invariantIds) ? { invariantIds: opts.invariantIds } : {}),
    ...(isRecord(opts.headers) ? { headers: opts.headers } : {}),
    ...(typeof opts.storageState === "string" && opts.storageState ? { storageState: opts.storageState } : {})
  };
  const runVerify = typeof safeDeps.verifyContract === "function" ? safeDeps.verifyContract : verifyContract;

  const accumulators = new Map<string, InvariantAccumulator>();
  for (let runIdx = 0; runIdx < runs; runIdx++) {
    const report = await runVerify(safeContract, { ...baseCtx, runtimeCache: {} }, safeDeps);
    const results = isRecord(report) && Array.isArray(report.results) ? report.results : [];
    for (const res of results) {
      if (!isRecord(res) || typeof res.id !== "string") continue;
      let acc = accumulators.get(res.id);
      if (!acc) {
        acc = {
          id: res.id,
          type: String(res.type ?? "unknown"),
          severity: String(res.severity ?? "hard"),
          redacted: false,
          passCount: 0,
          failCount: 0,
          skippedCount: 0,
          statusesSeen: new Set<string>(),
          outputHashes: new Set<string>(),
          failureSignatures: new Set<string>(),
          rawSignals: [],
          sampleFailures: [],
          sampleFailureSet: new Set<string>()
        };
        accumulators.set(res.id, acc);
      }

      const contractInv = contractInvById.get(res.id);
      const resMetrics = ownProp(res, "metrics");
      const isHoldout =
        !revealHoldouts &&
        (contractInv?.holdout === true ||
          !contractInvById.has(res.id) ||
          ownProp(res, "redacted") === true ||
          ownProp(res, "holdout") === true ||
          ownProp(resMetrics, "holdout") === true);
      if (isHoldout || ownProp(resMetrics, "redacted") === true) acc.redacted = true;

      const status = typeof res.status === "string" ? res.status : "fail";
      acc.statusesSeen.add(status);
      if (status === "pass" || (status === "warn" && !strict)) acc.passCount++;
      else if (status === "skipped") acc.skippedCount++;
      else acc.failCount++;

      if (acc.redacted) continue;
      const candHash = ownProp(resMetrics, "candidateOutputHash");
      if (typeof candHash === "string" && candHash.length > 0) {
        acc.outputHashes.add(candHash);
      }
      if (status === "fail" || status === "error" || status === "warn") {
        const runSignals: string[] = [];
        const failureLines: string[] = [];
        const rawFailures = ownProp(res, "failures");
        if (Array.isArray(rawFailures)) {
          for (const f of rawFailures) {
            if (typeof f === "string" && f.length > 0) {
              runSignals.push(f);
              failureLines.push(f);
            }
          }
        }
        const reason = ownProp(res, "reason");
        if (typeof reason === "string" && reason.length > 0) {
          runSignals.push(reason);
          if (failureLines.length === 0) failureLines.push(reason);
        }
        const diagMsg = ownProp(ownProp(res, "diagnostic"), "message");
        if (typeof diagMsg === "string" && diagMsg.length > 0) {
          runSignals.push(diagMsg);
          if (failureLines.length === 0) failureLines.push(diagMsg);
        }
        extractDiffSignals(ownProp(res, "diff"), runSignals);
        for (const sig of runSignals) {
          if (acc.rawSignals.length < MAX_SCAN_SAMPLES) acc.rawSignals.push(sig);
        }
        acc.failureSignatures.add(
          runSignals.length > 0 ? `${status}:${runSignals.join("\n---\n")}` : `status:${status}`
        );
        if (status !== "warn" || strict) {
          for (const line of failureLines) {
            if (acc.sampleFailures.length >= MAX_SAMPLE_FAILURES) break;
            const clean = sanitizeBoundedLine(line, MAX_SAMPLE_FAILURE_CHARS);
            if (clean.length > 0 && !acc.sampleFailureSet.has(clean)) {
              acc.sampleFailureSet.add(clean);
              acc.sampleFailures.push(clean);
            }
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
    const existingNorm = contractInvById.get(acc.id)?.expected?.normalize;
    const suggestedRules = acc.redacted ? [] : synthesizeNormalizeRules(nondeterminismKinds, existingNorm);
    const sampleFailures = acc.redacted ? [] : acc.sampleFailures;
    const sawStatusDrift = acc.statusesSeen.size > 1;
    const totalSeen = acc.passCount + acc.failCount + acc.skippedCount;

    let classification: FlakeClassification;
    if (acc.skippedCount === runs && totalSeen === runs) {
      classification = "skipped";
      skipped++;
    } else if (
      (acc.passCount > 0 && acc.failCount > 0) ||
      (acc.skippedCount > 0 && (acc.passCount > 0 || acc.failCount > 0)) ||
      totalSeen !== runs
    ) {
      classification = "flaky_intermittent";
      flakyIntermittent++;
    } else if (
      acc.passCount === runs &&
      (distinctOutputHashes > 1 || sawStatusDrift || (!acc.redacted && (distinctFailureSignatures > 1 || nondeterminismKinds.length > 0)))
    ) {
      classification = "nondeterministic_output";
      nondeterministicOutput++;
    } else if (
      acc.failCount === runs &&
      (distinctOutputHashes > 1 || distinctFailureSignatures > 1 || nondeterminismKinds.length > 0 || sawStatusDrift)
    ) {
      classification = "nondeterministic_output";
      nondeterministicOutput++;
    } else if (acc.passCount === runs) {
      classification = "deterministic_pass";
      deterministicPass++;
    } else {
      classification = "deterministic_fail";
      deterministicFail++;
    }

    for (const rule of suggestedRules) for (const m of rule.normalizeModes) allSuggestedModes.add(m);
    invariants.push({
      id: sanitizeLine(acc.id),
      type: sanitizeLine(acc.type),
      severity: sanitizeLine(acc.severity),
      redacted: acc.redacted,
      runs,
      passCount: acc.passCount,
      failCount: acc.failCount,
      skippedCount: acc.skippedCount,
      classification,
      distinctOutputHashes,
      distinctFailureSignatures,
      nondeterminismKinds,
      suggestedRules,
      sampleFailures
    });
  }

  const hasFlakes = flakyIntermittent > 0 || nondeterministicOutput > 0;
  const targetName =
    isRecord(safeContract.target) && typeof safeContract.target.name === "string"
      ? safeContract.target.name
      : "unknown";
  return {
    ok: !hasFlakes && deterministicFail === 0,
    contractName: sanitizeLine(targetName),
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
  const opts = isRecord(options) ? options : {};
  const useColor = opts.color === true;
  const bannerText = report?.ok ? "STABLE" : report?.hasFlakes ? "FLAKY" : "DETERMINISTIC FAIL";
  const bannerColor = report?.ok ? `${ANSI.bold}${ANSI.green}` : report?.hasFlakes ? `${ANSI.bold}${ANSI.yellow}` : `${ANSI.bold}${ANSI.red}`;
  const lines = [
    `${style(`[${bannerText}]`, bannerColor, useColor)} ${style(sanitizeLine(String(report?.contractName ?? "unknown")), ANSI.bold, useColor)} (${report?.runs ?? 0} runs)`,
    `Summary:         evaluated=${report?.evaluated ?? 0}, pass=${report?.deterministicPass ?? 0}, fail=${report?.deterministicFail ?? 0}, flaky=${report?.flakyIntermittent ?? 0}, nondeterministic=${report?.nondeterministicOutput ?? 0}, skipped=${report?.skipped ?? 0}`
  ];

  const suggestedModes = Array.isArray(report?.suggestedNormalizeModes) ? report.suggestedNormalizeModes : [];
  if (suggestedModes.length > 0) {
    lines.push(`Normalize Modes: ${style(suggestedModes.map((m) => sanitizeLine(String(m))).join(", "), ANSI.cyan, useColor)}`);
  }
  const invs = Array.isArray(report?.invariants) ? report.invariants : [];
  if (invs.length > 0) {
    lines.push(`Invariants (${invs.length}):`);
    for (const inv of invs) {
      if (!isRecord(inv)) continue;
      const counts = `${inv.passCount}/${inv.runs} pass, ${inv.failCount} fail${inv.skippedCount > 0 ? `, ${inv.skippedCount} skipped` : ""}`;
      const redactedTag = inv.redacted ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}` : "";
      lines.push(`  - ${classificationBadge(inv.classification, useColor)} ${sanitizeLine(String(inv.id))} ${style(`(${sanitizeLine(String(inv.type))}, ${sanitizeLine(String(inv.severity))})`, ANSI.dim, useColor)} ${counts}${redactedTag}`);
      if (inv.redacted) continue;
      const signals: string[] = [];
      if (inv.distinctOutputHashes > 1) signals.push(`hashes=${inv.distinctOutputHashes}`);
      const kinds = Array.isArray(inv.nondeterminismKinds) ? inv.nondeterminismKinds : [];
      if (kinds.length > 0) signals.push(`kinds=${kinds.join(", ")}`);
      if (signals.length > 0) lines.push(`    ${style("signals:", ANSI.dim, useColor)} ${signals.join("; ")}`);
      const rules = Array.isArray(inv.suggestedRules) ? inv.suggestedRules : [];
      for (const rule of rules) {
        if (isRecord(rule)) lines.push(`    ${style("hint:", ANSI.dim, useColor)} ${sanitizeLine(String(rule.contractHint ?? ""))}`);
      }
      const samples = Array.isArray(inv.sampleFailures) ? inv.sampleFailures : [];
      for (const sample of samples) lines.push(`    ${style("failure:", ANSI.dim, useColor)} ${sanitizeLine(String(sample))}`);
    }
  }
  return lines.join("\n");
}
