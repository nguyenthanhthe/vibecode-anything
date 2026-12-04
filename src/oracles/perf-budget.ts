/**
 * Zero-dependency, deterministic latency & payload-size budget oracle (`perf_budget`)
 * supporting both HTTP endpoints and CLI commands.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { splitCommand } from "../core/exec.js";
import {
  DETERMINISTIC_CLI_ENV,
  resolveCommandForSandbox,
  runSandboxedCommand
} from "../core/fs-snapshot.js";
import { isForbiddenObjectKey, redactSensitiveText } from "../core/security.js";
import { mergeRuntimeVars, redactRuntimeVars } from "../core/target-map.js";
import {
  filterRuntimeHeaders,
  isSensitiveHeader,
  isSensitiveQueryParam,
  mergeHeaders
} from "../ingestors/trace.js";
import type {
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

export const DEFAULT_PERF_RUNS = 5;
export const MAX_PERF_RUNS = 30;
export const DEFAULT_PERF_WARMUP = 1;
export const MAX_PERF_WARMUP = 5;
export const DEFAULT_PERF_TIMEOUT_MS = 10_000;
export const MAX_PERF_TIMEOUT_MS = 60_000;
export const MAX_PERF_BODY_BYTES = 10 * 1024 * 1024;

const MIN_PERF_TIMEOUT_MS = 100;
const MAX_TRAVERSAL_DEPTH = 32;
const MAX_SAMPLE_ERRORS = 5;

const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const DISALLOWED_NO_SLASH_SCHEME_RE = /^(?:javascript|data|file|vbscript|blob|about|mailto|ftp|ftps|ws|wss|gopher):/i;
const HOST_PORT_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\]):\d{1,5}(?:\/|$)/i;
const VARS_TEMPLATE_RE = /\{\{\s*vars\.([^{}]+?)\s*\}\}/g;
const SENSITIVE_KEY_RE =
  /(?:secret|token|password|passwd|authorization|cookie|session|jwt|api[_-]?key|apikey|private[_-]?key|cred(?:ential)?)|(?:^|[_.\-[\]])(?:auth|sid|sig|signature)(?:$|[_.\-[\]])/i;
const COOKIE_ATTR_NAMES: ReadonlySet<string> = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "samesite",
  "priority"
]);

export type PerfBudgetKind = "http" | "command";

export interface PerfSample {
  run: number;
  durationMs: number;
  bytes: number;
  ok: boolean;
  status?: number;
  exitCode?: number;
  error?: string;
}

export interface LatencyPercentiles {
  count: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface PerfBudgetSpec {
  maxP50Ms?: number;
  maxP95Ms?: number;
  maxP99Ms?: number;
  maxMeanMs?: number;
  maxDurationMs?: number;
  maxBytes?: number;
  minBytes?: number;
  maxErrorRate?: number;
  status?: number | number[];
  exitCode?: number | number[];
}

export interface PerfBudgetEvaluation {
  passed: boolean;
  failures: string[];
  latency: LatencyPercentiles;
  bytes: {
    minBytes: number;
    meanBytes: number;
    maxBytes: number;
  };
  errorCount: number;
  errorRate: number;
  sampleCount: number;
}

export interface PerfBudgetInput {
  kind?: PerfBudgetKind;
  runs?: number;
  warmupRuns?: number;
  timeoutMs?: number;
  method?: string;
  path?: string;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: unknown;
  vars?: Record<string, string>;
  args?: string[];
  stdin?: string | null;
  env?: Record<string, string | undefined>;
  cwd?: string;
  shell?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function defineProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function nearestRankValue(sorted: readonly number[], percentile: number): number {
  const n = sorted.length;
  // Exact integer ceiling of (percentile * n) / 100 avoids IEEE-754 boundary drift.
  const rank = Math.floor((percentile * n + 99) / 100);
  const idx = Math.min(n - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

/**
 * Compute exact nearest-rank latency percentiles from non-negative finite durations (ms),
 * rounded to 2 decimal places. Returns all zeros for empty input.
 */
export function computeLatencyPercentiles(durationsMs: readonly number[]): LatencyPercentiles {
  if (!Array.isArray(durationsMs) || durationsMs.length === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }

  const valid: number[] = [];
  let sum = 0;
  for (const d of durationsMs) {
    if (typeof d === "number" && Number.isFinite(d) && d >= 0) {
      valid.push(d);
      sum += d;
    }
  }

  if (valid.length === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }

  valid.sort((a, b) => a - b);
  return {
    count: valid.length,
    minMs: round2(valid[0]),
    meanMs: round2(sum / valid.length),
    p50Ms: round2(nearestRankValue(valid, 50)),
    p95Ms: round2(nearestRankValue(valid, 95)),
    p99Ms: round2(nearestRankValue(valid, 99)),
    maxMs: round2(valid[valid.length - 1])
  };
}

function matchesAllowedNumber(actual: number, expected: number | number[]): boolean {
  if (Array.isArray(expected)) {
    return expected.some((item) => typeof item === "number" && Number.isFinite(item) && item === actual);
  }
  return typeof expected === "number" && Number.isFinite(expected) && expected === actual;
}

function isValidNonNegativeBudget(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Pure deterministic evaluator checking error rate, latency percentile/mean/max budgets,
 * and payload size bounds over collected performance samples. Fails closed on empty samples
 * or invalid budget thresholds.
 */
export function evaluatePerfBudget(
  samples: readonly PerfSample[],
  spec: PerfBudgetSpec
): PerfBudgetEvaluation {
  const safeSpec: PerfBudgetSpec = isPlainRecord(spec) ? (spec as PerfBudgetSpec) : {};
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      passed: false,
      failures: ["no performance samples collected"],
      latency: computeLatencyPercentiles([]),
      bytes: { minBytes: 0, meanBytes: 0, maxBytes: 0 },
      errorCount: 0,
      errorRate: 0,
      sampleCount: 0
    };
  }

  const sampleCount = samples.length;
  const durations: number[] = [];
  let minBytes = Number.POSITIVE_INFINITY;
  let maxBytes = 0;
  let sumBytes = 0;
  let validByteCount = 0;
  let errorCount = 0;

  for (const sample of samples) {
    if (!sample || typeof sample !== "object") {
      errorCount++;
      continue;
    }
    durations.push(sample.durationMs);
    if (typeof sample.bytes === "number" && Number.isFinite(sample.bytes) && sample.bytes >= 0) {
      if (sample.bytes < minBytes) minBytes = sample.bytes;
      if (sample.bytes > maxBytes) maxBytes = sample.bytes;
      sumBytes += sample.bytes;
      validByteCount++;
    }
    const statusMismatch =
      safeSpec.status !== undefined &&
      sample.status !== undefined &&
      !matchesAllowedNumber(sample.status, safeSpec.status);
    const exitCodeMismatch =
      safeSpec.exitCode !== undefined &&
      sample.exitCode !== undefined &&
      !matchesAllowedNumber(sample.exitCode, safeSpec.exitCode);
    if (sample.ok !== true || statusMismatch || exitCodeMismatch) {
      errorCount++;
    }
  }

  const latency = computeLatencyPercentiles(durations);
  const bytes =
    validByteCount > 0
      ? {
          minBytes: round2(minBytes),
          meanBytes: round2(sumBytes / validByteCount),
          maxBytes: round2(maxBytes)
        }
      : { minBytes: 0, meanBytes: 0, maxBytes: 0 };

  const rawErrorRate = errorCount / sampleCount;
  const errorRate = round4(rawErrorRate);
  const failures: string[] = [];

  // Error rate budget (default 0)
  if (safeSpec.maxErrorRate === undefined) {
    if (rawErrorRate > 0) {
      failures.push(`errorRate ${errorRate} (${errorCount}/${sampleCount}) > maxErrorRate 0`);
    }
  } else if (
    typeof safeSpec.maxErrorRate !== "number" ||
    !Number.isFinite(safeSpec.maxErrorRate) ||
    safeSpec.maxErrorRate < 0 ||
    safeSpec.maxErrorRate > 1
  ) {
    failures.push(`invalid maxErrorRate budget: expected a finite number in [0, 1]`);
  } else if (rawErrorRate > safeSpec.maxErrorRate) {
    failures.push(
      `errorRate ${errorRate} (${errorCount}/${sampleCount}) > maxErrorRate ${safeSpec.maxErrorRate}`
    );
  }

  // Latency budgets
  const latencyChecks: Array<{
    key: "maxP50Ms" | "maxP95Ms" | "maxP99Ms" | "maxMeanMs" | "maxDurationMs";
    label: string;
    actual: number;
  }> = [
    { key: "maxP50Ms", label: "p50", actual: latency.p50Ms },
    { key: "maxP95Ms", label: "p95", actual: latency.p95Ms },
    { key: "maxP99Ms", label: "p99", actual: latency.p99Ms },
    { key: "maxMeanMs", label: "mean", actual: latency.meanMs },
    { key: "maxDurationMs", label: "maxDuration", actual: latency.maxMs }
  ];

  let requestedLatencyCheck = false;
  for (const check of latencyChecks) {
    const limit = safeSpec[check.key];
    if (limit === undefined) continue;
    requestedLatencyCheck = true;
    if (!isValidNonNegativeBudget(limit)) {
      failures.push(`invalid ${check.key} budget: expected a finite non-negative number`);
      continue;
    }
    if (latency.count > 0 && check.actual > limit) {
      failures.push(`${check.label} latency ${check.actual}ms > ${check.key} ${limit}ms`);
    }
  }
  if (requestedLatencyCheck && latency.count === 0) {
    failures.push("no finite latency samples available to verify latency budget");
  }

  // Payload byte budgets
  const hasMaxBytes = safeSpec.maxBytes !== undefined;
  const hasMinBytes = safeSpec.minBytes !== undefined;
  const maxBytesValid = hasMaxBytes && isValidNonNegativeBudget(safeSpec.maxBytes);
  const minBytesValid = hasMinBytes && isValidNonNegativeBudget(safeSpec.minBytes);

  if (hasMaxBytes && !maxBytesValid) {
    failures.push("invalid maxBytes budget: expected a finite non-negative number");
  }
  if (hasMinBytes && !minBytesValid) {
    failures.push("invalid minBytes budget: expected a finite non-negative number");
  }
  if (minBytesValid && maxBytesValid && (safeSpec.minBytes as number) > (safeSpec.maxBytes as number)) {
    failures.push(`invalid byte budget: minBytes ${safeSpec.minBytes} > maxBytes ${safeSpec.maxBytes}`);
  }
  if ((hasMaxBytes || hasMinBytes) && validByteCount === 0) {
    failures.push("no finite byte samples available to verify payload size budget");
  } else {
    if (maxBytesValid && bytes.maxBytes > (safeSpec.maxBytes as number)) {
      failures.push(`payload maxBytes ${bytes.maxBytes} > maxBytes ${safeSpec.maxBytes}`);
    }
    if (minBytesValid && bytes.minBytes < (safeSpec.minBytes as number)) {
      failures.push(`payload minBytes ${bytes.minBytes} < minBytes ${safeSpec.minBytes}`);
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    latency,
    bytes,
    errorCount,
    errorRate,
    sampleCount
  };
}

function addSecretValue(secrets: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  const record = (candidate: string): void => {
    const c = candidate.trim();
    if (c.length < 4 || c === "[REDACTED]" || c === "[REDACTED_VAULT]" || c === "[REDACTED_VAR]") return;
    secrets.add(c);
    try {
      const enc = encodeURIComponent(c);
      if (enc.length >= 4 && enc !== c) {
        secrets.add(enc);
        const lower = enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
        if (lower !== enc) secrets.add(lower);
      }
    } catch {
      // ignore lone surrogates
    }
    if (c.includes("%")) {
      try {
        const dec = decodeURIComponent(c).trim();
        if (dec.length >= 4 && dec !== c && dec !== "[REDACTED]") secrets.add(dec);
      } catch {
        // ignore malformed percent encoding
      }
    }
  };
  record(trimmed);
  const authMatch = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i.exec(trimmed);
  if (authMatch) record(authMatch[1]);
  if (trimmed.includes("=")) {
    for (const part of trimmed.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const k = part.slice(0, eq).trim().toLowerCase();
        const v = part.slice(eq + 1).trim();
        if (!COOKIE_ATTR_NAMES.has(k)) record(v);
      }
    }
  }
}

function addUrlSecrets(secrets: Set<string>, rawUrl: string): void {
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = parseTargetBaseUrl(trimmed);
  } catch {
    return;
  }
  if (parsed.password) {
    addSecretValue(secrets, parsed.password);
    if (parsed.username) addSecretValue(secrets, `${parsed.username}:${parsed.password}`);
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveQueryParam(k) || SENSITIVE_KEY_RE.test(k)) addSecretValue(secrets, v);
  }
}

function addHeaderSecrets(secrets: Set<string>, headers: Record<string, unknown> | undefined): void {
  if (!isPlainRecord(headers)) return;
  for (const [k, v] of Object.entries(headers)) {
    if (isForbiddenObjectKey(k) || v === undefined || v === null) continue;
    const s = String(v);
    if (isSensitiveHeader(k) || SENSITIVE_KEY_RE.test(k) || redactSensitiveText(s) !== s) {
      addSecretValue(secrets, s);
    }
  }
}

function addJsonSecrets(
  secrets: Set<string>,
  node: unknown,
  depth = 0,
  ancestors = new WeakSet<object>()
): void {
  if (depth > MAX_TRAVERSAL_DEPTH || node === null || typeof node !== "object") return;
  if (ancestors.has(node)) return;
  ancestors.add(node);
  try {
    if (Array.isArray(node)) {
      for (const item of node) addJsonSecrets(secrets, item, depth + 1, ancestors);
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (isForbiddenObjectKey(k)) continue;
      if (typeof v === "string") {
        if (SENSITIVE_KEY_RE.test(k) || redactSensitiveText(v) !== v) addSecretValue(secrets, v);
      } else if (v !== null && typeof v === "object") {
        addJsonSecrets(secrets, v, depth + 1, ancestors);
      }
    }
  } finally {
    ancestors.delete(node);
  }
}

function redactAll(
  text: string,
  runtimeVars: Record<string, string> | undefined,
  extraSecrets: ReadonlySet<string>
): string {
  let out = redactRuntimeVars(String(text ?? ""), runtimeVars);
  if (!out) return "";
  if (extraSecrets.size > 0) {
    const needles = [...extraSecrets].sort((a, b) => b.length - a.length);
    for (const secret of needles) {
      if (secret.length >= 4 && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  return redactSensitiveText(out);
}

function redactDeep(
  value: unknown,
  runtimeVars: Record<string, string> | undefined,
  extraSecrets: ReadonlySet<string>,
  depth = 0,
  seen = new WeakSet<object>()
): unknown {
  if (typeof value === "string") return redactAll(value, runtimeVars, extraSecrets);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_TRAVERSAL_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactDeep(item, runtimeVars, extraSecrets, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenObjectKey(k)) continue;
      const safeKey = redactAll(k, runtimeVars, extraSecrets);
      if (isForbiddenObjectKey(safeKey)) continue;
      defineProp(out, safeKey, redactDeep(v, runtimeVars, extraSecrets, depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function scrubOutcome(
  outcome: OracleInvariantOutcome,
  runtimeVars: Record<string, string> | undefined,
  extraSecrets: ReadonlySet<string>
): OracleInvariantOutcome {
  const out: OracleInvariantOutcome = { ...outcome };
  if (outcome.failures !== undefined) {
    out.failures = outcome.failures.map((f) => redactAll(f, runtimeVars, extraSecrets));
  }
  if (outcome.reason !== undefined) {
    out.reason = redactAll(outcome.reason, runtimeVars, extraSecrets);
  }
  if (outcome.diff !== undefined) {
    out.diff = redactDeep(outcome.diff, runtimeVars, extraSecrets) as Record<string, unknown>;
  }
  if (outcome.metrics !== undefined) {
    out.metrics = redactDeep(outcome.metrics, runtimeVars, extraSecrets) as Record<string, unknown>;
  }
  if (outcome.diagnostic !== undefined) {
    out.diagnostic = redactDeep(outcome.diagnostic, runtimeVars, extraSecrets) as OracleInvariantOutcome["diagnostic"];
  }
  return out;
}

function readSafeStringMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainRecord(raw)) return out;
  for (const key of Object.keys(raw)) {
    if (isForbiddenObjectKey(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (desc && "value" in desc && typeof desc.value === "string") {
      defineProp(out, key, desc.value);
    }
  }
  return out;
}

function interpolateVarsString(
  raw: string,
  vars: Record<string, string>,
  unresolved: string[],
  blocked: string[]
): string {
  if (!raw.includes("{{")) return raw;
  return raw.replace(VARS_TEMPLATE_RE, (full, rawName: string) => {
    const name = rawName.trim();
    if (!name || isForbiddenObjectKey(name) || name.split(".").some((seg) => isForbiddenObjectKey(seg.trim()))) {
      const expr = `vars.${name}`;
      if (!blocked.includes(expr)) blocked.push(expr);
      return full;
    }
    if (!hasOwn(vars, name)) {
      const expr = `vars.${name}`;
      if (!unresolved.includes(expr)) unresolved.push(expr);
      return full;
    }
    return vars[name];
  });
}

function interpolateVarsDeep(
  node: unknown,
  vars: Record<string, string>,
  unresolved: string[],
  blocked: string[],
  depth = 0,
  ancestors = new WeakSet<object>()
): unknown {
  if (depth > MAX_TRAVERSAL_DEPTH) return "[TRUNCATED]";
  if (typeof node === "string") return interpolateVarsString(node, vars, unresolved, blocked);
  if (node === null || typeof node !== "object") return node;
  if (ancestors.has(node)) return "[CIRCULAR]";
  ancestors.add(node);
  try {
    if (Array.isArray(node)) {
      return node.map((item) => interpolateVarsDeep(item, vars, unresolved, blocked, depth + 1, ancestors));
    }
    if (isPlainRecord(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (isForbiddenObjectKey(k)) continue;
        defineProp(out, k, interpolateVarsDeep(v, vars, unresolved, blocked, depth + 1, ancestors));
      }
      return out;
    }
    return node;
  } finally {
    ancestors.delete(node);
  }
}

function parseTargetBaseUrl(rawBase: string): URL {
  const base = rawBase.trim();
  if (!base) throw new Error("target URL is empty");
  if (CONTROL_CHAR_RE.test(base)) throw new Error("URL contains control characters");

  // Never prepend http:// to explicit non-HTTP schemes (e.g. file:, javascript:, data:, ftp:).
  if (
    DISALLOWED_NO_SLASH_SCHEME_RE.test(base) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(base) ||
    (EXPLICIT_SCHEME_RE.test(base) && !HOST_PORT_RE.test(base))
  ) {
    return new URL(base);
  }
  return new URL(`http://${base}`);
}

function resolveHttpUrl(
  rawBase: string,
  rawPath: string,
  query?: Record<string, string | number | boolean>
): URL {
  if (CONTROL_CHAR_RE.test(rawBase) || CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error("URL contains control characters");
  }
  const baseUrl = parseTargetBaseUrl(rawBase);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${baseUrl.protocol}" (only http: and https: are allowed)`);
  }
  const trimmedPath = rawPath.trim() || "/";
  const resolved = new URL(trimmedPath, baseUrl);
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${resolved.protocol}" (only http: and https: are allowed)`);
  }
  if (isPlainRecord(query)) {
    for (const [k, v] of Object.entries(query)) {
      if (isForbiddenObjectKey(k) || v === undefined || v === null) continue;
      const valStr = String(v);
      if (CONTROL_CHAR_RE.test(k) || CONTROL_CHAR_RE.test(valStr)) {
        throw new Error("Query parameter contains control characters");
      }
      resolved.searchParams.set(k, valStr);
    }
  }
  return resolved;
}

function sanitizeHeaderRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainRecord(raw)) return out;
  for (const key of Object.keys(raw)) {
    if (isForbiddenObjectKey(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !("value" in desc) || desc.value === undefined || desc.value === null) continue;
    defineProp(out, key, String(desc.value));
  }
  return out;
}

function validateHeaders(headers: Record<string, string>): string | null {
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const trimmed = rawKey.trim();
    if (CONTROL_CHAR_RE.test(rawKey) || !trimmed || !HTTP_HEADER_TOKEN_RE.test(trimmed)) {
      return `invalid HTTP header name ${JSON.stringify(rawKey)}`;
    }
    if (CONTROL_CHAR_RE.test(rawVal)) {
      return `invalid HTTP header value for ${JSON.stringify(trimmed)}: contains control characters`;
    }
  }
  return null;
}

function extractBudgetSpec(rawExpected: Record<string, unknown>): PerfBudgetSpec {
  const spec: PerfBudgetSpec = {};
  const numericKeys = [
    "maxP50Ms",
    "maxP95Ms",
    "maxP99Ms",
    "maxMeanMs",
    "maxDurationMs",
    "maxBytes",
    "minBytes",
    "maxErrorRate"
  ] as const;
  for (const key of numericKeys) {
    if (hasOwn(rawExpected, key) && rawExpected[key] !== undefined) {
      defineProp(spec as unknown as Record<string, unknown>, key, rawExpected[key]);
    }
  }
  if (hasOwn(rawExpected, "status") && rawExpected.status !== undefined) {
    spec.status = rawExpected.status as number | number[];
  }
  if (hasOwn(rawExpected, "exitCode") && rawExpected.exitCode !== undefined) {
    spec.exitCode = rawExpected.exitCode as number | number[];
  }
  return spec;
}

function summarizeBudget(spec: PerfBudgetSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {
    maxErrorRate: spec.maxErrorRate ?? 0
  };
  for (const key of [
    "maxP50Ms",
    "maxP95Ms",
    "maxP99Ms",
    "maxMeanMs",
    "maxDurationMs",
    "maxBytes",
    "minBytes",
    "status",
    "exitCode"
  ] as const) {
    if (spec[key] !== undefined) {
      defineProp(out, key, spec[key]);
    }
  }
  return out;
}

function isExpectedHttpStatus(status: number, expected?: number | number[]): boolean {
  if (expected !== undefined) return matchesAllowedNumber(status, expected);
  return status >= 200 && status <= 299;
}

async function measureHttpRun(
  url: string,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    rawBody?: unknown;
    timeoutMs: number;
    expectedStatus?: number | number[];
  },
  deps: VerifyDeps
): Promise<Omit<PerfSample, "run">> {
  if (deps.fetchWithTimeout) {
    const started = performance.now();
    try {
      const obs = await deps.fetchWithTimeout(url, {
        method: options.method,
        headers: options.headers,
        body: options.rawBody,
        timeoutMs: options.timeoutMs
      });
      const durationMs = round2(Math.max(0, performance.now() - started));
      const rawBytes = Buffer.byteLength(typeof obs.text === "string" ? obs.text : "", "utf8");
      const exceededCap = rawBytes > MAX_PERF_BODY_BYTES;
      const bytes = exceededCap ? MAX_PERF_BODY_BYTES + 1 : rawBytes;
      const statusOk = isExpectedHttpStatus(obs.status, options.expectedStatus);
      const errors: string[] = [];
      if (exceededCap) {
        errors.push(`response body exceeded MAX_PERF_BODY_BYTES (${MAX_PERF_BODY_BYTES} bytes)`);
      }
      if (!statusOk) {
        const expLabel =
          options.expectedStatus !== undefined ? JSON.stringify(options.expectedStatus) : "200..299";
        errors.push(`status expected ${expLabel}, got ${obs.status}`);
      }
      return {
        durationMs,
        bytes,
        ok: errors.length === 0,
        status: obs.status,
        ...(errors.length > 0 ? { error: errors.join("; ") } : {})
      };
    } catch (err: unknown) {
      const durationMs = round2(Math.max(0, performance.now() - started));
      return {
        durationMs,
        bytes: 0,
        ok: false,
        error: `request failed: ${errorMessage(err)}`
      };
    }
  }

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, options.timeoutMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const started = performance.now();

  try {
    const res = await fetch(url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      signal: ctrl.signal
    });

    let bytes = 0;
    let exceededCap = false;
    if (res.body) {
      reader = res.body.getReader();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value) {
          bytes += chunk.value.byteLength;
          if (bytes > MAX_PERF_BODY_BYTES) {
            exceededCap = true;
            bytes = MAX_PERF_BODY_BYTES + 1;
            await reader.cancel().catch(() => {});
            ctrl.abort();
            break;
          }
        }
      }
    }

    const durationMs = round2(Math.max(0, performance.now() - started));
    const statusOk = isExpectedHttpStatus(res.status, options.expectedStatus);
    const errors: string[] = [];
    if (exceededCap) {
      errors.push(`response body exceeded MAX_PERF_BODY_BYTES (${MAX_PERF_BODY_BYTES} bytes)`);
    }
    if (!statusOk) {
      const expLabel =
        options.expectedStatus !== undefined ? JSON.stringify(options.expectedStatus) : "200..299";
      errors.push(`status expected ${expLabel}, got ${res.status}`);
    }
    return {
      durationMs,
      bytes,
      ok: errors.length === 0,
      status: res.status,
      ...(errors.length > 0 ? { error: errors.join("; ") } : {})
    };
  } catch (err: unknown) {
    const durationMs = round2(Math.max(0, performance.now() - started));
    const msg = timedOut
      ? `request timed out after ${options.timeoutMs}ms`
      : `request failed: ${errorMessage(err)}`;
    return {
      durationMs,
      bytes: 0,
      ok: false,
      error: msg
    };
  } finally {
    clearTimeout(timer);
    if (reader) {
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // ignore already released lock
      }
    }
  }
}

async function measureCliRun(
  target: string,
  args: readonly string[],
  options: {
    stdin?: string | null;
    env: Record<string, string | undefined>;
    cwd: string;
    timeoutMs: number;
    shell: boolean;
    expectedExitCode: number | number[];
  }
): Promise<Omit<PerfSample, "run">> {
  const started = performance.now();
  const res = await runSandboxedCommand(target, args, {
    stdin: options.stdin,
    env: options.env,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    shell: options.shell
  });
  const durationMs = round2(Math.max(0, performance.now() - started));
  const rawBytes =
    Buffer.byteLength(res.stdout || "", "utf8") + Buffer.byteLength(res.stderr || "", "utf8");
  const exceededCap = rawBytes > MAX_PERF_BODY_BYTES;
  const bytes = exceededCap ? MAX_PERF_BODY_BYTES + 1 : rawBytes;

  if (res.timedOut) {
    return {
      durationMs,
      bytes,
      ok: false,
      error: `command timed out after ${options.timeoutMs}ms`
    };
  }
  if (res.error && res.exitCode === null) {
    return {
      durationMs,
      bytes,
      ok: false,
      error: `command failed: ${res.error.message}`
    };
  }

  const errors: string[] = [];
  if (exceededCap) {
    errors.push(`command output exceeded MAX_PERF_BODY_BYTES (${MAX_PERF_BODY_BYTES} bytes)`);
  }
  if (res.exitCode === null || !matchesAllowedNumber(res.exitCode, options.expectedExitCode)) {
    const expArr = Array.isArray(options.expectedExitCode)
      ? options.expectedExitCode
      : [options.expectedExitCode];
    errors.push(`exitCode expected ${JSON.stringify(expArr)}, got ${res.exitCode}`);
  }

  return {
    durationMs,
    bytes,
    ok: errors.length === 0,
    ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}),
    ...(errors.length > 0 ? { error: errors.join("; ") } : {})
  };
}

function parseCommandTarget(rawTarget: string): string[] {
  const trimmed = rawTarget.trim();
  if (!trimmed) return [];
  if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) {
    try {
      if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
        return [trimmed];
      }
    } catch {
      // Fall through to standard quote-aware tokenization.
    }
  }
  return splitCommand(trimmed);
}

function inferPerfKind(invariant: Invariant, rawInput: Record<string, unknown>): PerfBudgetKind | null {
  if (rawInput.kind !== undefined) {
    if (rawInput.kind === "http" || rawInput.kind === "command") return rawInput.kind;
    return null;
  }
  const hasPath = typeof rawInput.path === "string" && rawInput.path.trim().length > 0;
  if (invariant.domain === "cli" || (rawInput.args !== undefined && !hasPath)) {
    return "command";
  }
  return "http";
}

function collectSampleErrors(samples: readonly PerfSample[]): string[] {
  const unique: string[] = [];
  for (const s of samples) {
    if (typeof s.error === "string" && s.error && !unique.includes(s.error)) {
      unique.push(s.error);
      if (unique.length >= MAX_SAMPLE_ERRORS) break;
    }
  }
  return unique;
}

/**
 * Verifies deterministic latency percentile & payload size budgets against an HTTP endpoint
 * or CLI command target with strict protocol, memory, timer, and secret-redaction guards.
 */
export async function verifyPerfBudget(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  const rawInput: Record<string, unknown> = isPlainRecord(invariant?.input)
    ? (invariant.input as Record<string, unknown>)
    : {};
  const rawExpected: Record<string, unknown> = isPlainRecord(invariant?.expected)
    ? (invariant.expected as Record<string, unknown>)
    : {};

  const kind = inferPerfKind(invariant, rawInput);
  const runs = clampInt(rawInput.runs, DEFAULT_PERF_RUNS, 1, MAX_PERF_RUNS);
  const warmupRuns = clampInt(rawInput.warmupRuns, DEFAULT_PERF_WARMUP, 0, MAX_PERF_WARMUP);
  const timeoutMs = clampInt(
    rawInput.timeoutMs,
    DEFAULT_PERF_TIMEOUT_MS,
    MIN_PERF_TIMEOUT_MS,
    MAX_PERF_TIMEOUT_MS
  );

  const emptyMetrics = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: kind ?? "http",
    runs,
    warmupRuns,
    latency: computeLatencyPercentiles([]),
    bytes: { minBytes: 0, meanBytes: 0, maxBytes: 0 },
    errorCount: 0,
    errorRate: 0,
    ...extra
  });

  const extraSecrets = new Set<string>();
  const inputVars = readSafeStringMap(rawInput.vars);
  for (const [k, v] of Object.entries(inputVars)) {
    if (SENSITIVE_KEY_RE.test(k) || redactSensitiveText(v) !== v) addSecretValue(extraSecrets, v);
  }
  const mergedVars = mergeRuntimeVars(inputVars, ctx?.vars);

  if (!kind) {
    return scrubOutcome(
      {
        status: "fail",
        score: 0,
        failures: [`invalid perf_budget input.kind: ${JSON.stringify(rawInput.kind)} (expected "http" or "command")`],
        metrics: emptyMetrics()
      },
      ctx?.vars,
      extraSecrets
    );
  }

  if (typeof ctx?.target !== "string" || !ctx.target.trim()) {
    throw new VibecodeError(
      "TARGET_MISSING",
      kind === "command"
        ? 'Missing --target "<command>" for CLI performance budget verification.'
        : "Missing --target <base-url> for HTTP performance budget verification."
    );
  }

  const budgetSpec = extractBudgetSpec(rawExpected);
  const overallStarted = performance.now();

  if (kind === "http") {
    addUrlSecrets(extraSecrets, ctx.target);
    addHeaderSecrets(extraSecrets, ctx.headers);

    const unresolved: string[] = [];
    const blocked: string[] = [];

    const rawMethod =
      typeof rawInput.method === "string"
        ? interpolateVarsString(rawInput.method, mergedVars, unresolved, blocked)
        : "GET";
    const method = rawMethod.trim().toUpperCase() || "GET";

    const rawPath =
      typeof rawInput.path === "string"
        ? interpolateVarsString(rawInput.path, mergedVars, unresolved, blocked)
        : "/";
    addUrlSecrets(extraSecrets, rawPath);

    let interpolatedQuery: Record<string, string | number | boolean> | undefined;
    if (rawInput.query !== undefined) {
      if (!isPlainRecord(rawInput.query)) {
        return scrubOutcome(
          {
            status: "fail",
            score: 0,
            failures: ["perf_budget input.query must be a plain object"],
            metrics: emptyMetrics({ method })
          },
          ctx.vars,
          extraSecrets
        );
      }
      interpolatedQuery = {};
      for (const [k, v] of Object.entries(rawInput.query)) {
        if (isForbiddenObjectKey(k) || v === undefined || v === null) continue;
        const resolvedVal =
          typeof v === "string"
            ? interpolateVarsString(v, mergedVars, unresolved, blocked)
            : typeof v === "number" || typeof v === "boolean"
              ? v
              : String(v);
        if (isSensitiveQueryParam(k) || SENSITIVE_KEY_RE.test(k)) {
          addSecretValue(extraSecrets, String(resolvedVal));
        }
        defineProp(interpolatedQuery as Record<string, unknown>, k, resolvedVal);
      }
    }

    let rawInputHeaders: Record<string, string> | undefined;
    if (rawInput.headers !== undefined) {
      if (!isPlainRecord(rawInput.headers)) {
        return scrubOutcome(
          {
            status: "fail",
            score: 0,
            failures: ["perf_budget input.headers must be a plain object"],
            metrics: emptyMetrics({ method })
          },
          ctx.vars,
          extraSecrets
        );
      }
      const sanitizedInputHeaders = sanitizeHeaderRecord(rawInput.headers);
      rawInputHeaders = {};
      for (const [k, v] of Object.entries(sanitizedInputHeaders)) {
        const resolvedVal = interpolateVarsString(v, mergedVars, unresolved, blocked);
        defineProp(rawInputHeaders, k, resolvedVal);
      }
      addHeaderSecrets(extraSecrets, rawInputHeaders);
    }

    const sanitizedCtxHeaders = sanitizeHeaderRecord(ctx.headers);
    addHeaderSecrets(extraSecrets, sanitizedCtxHeaders);

    let resolvedRawBody: unknown = undefined;
    if (rawInput.body !== undefined && rawInput.body !== null) {
      resolvedRawBody = interpolateVarsDeep(rawInput.body, mergedVars, unresolved, blocked);
      if (typeof resolvedRawBody === "string") {
        if (redactSensitiveText(resolvedRawBody) !== resolvedRawBody) {
          addSecretValue(extraSecrets, resolvedRawBody);
        }
      } else {
        addJsonSecrets(extraSecrets, resolvedRawBody);
      }
    }

    if (blocked.length > 0 || unresolved.length > 0) {
      const templateFailures = [
        ...blocked.map((expr) => `blocked prototype key in template expression "${expr}"`),
        ...unresolved.map((expr) => `unresolved template expression "${expr}"`)
      ];
      return scrubOutcome(
        {
          status: "fail",
          score: 0,
          failures: templateFailures,
          metrics: emptyMetrics({ method, url: rawPath })
        },
        ctx.vars,
        extraSecrets
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = resolveHttpUrl(ctx.target, rawPath, interpolatedQuery);
    } catch (err: unknown) {
      return scrubOutcome(
        {
          status: "fail",
          score: 0,
          failures: [`invalid HTTP URL: ${errorMessage(err)}`],
          metrics: emptyMetrics({ method, url: rawPath })
        },
        ctx.vars,
        extraSecrets
      );
    }
    const url = parsedUrl.toString();
    addUrlSecrets(extraSecrets, url);

    if (CONTROL_CHAR_RE.test(method) || !HTTP_METHOD_RE.test(method)) {
      return scrubOutcome(
        {
          status: "fail",
          score: 0,
          failures: [`invalid HTTP method: ${JSON.stringify(method)}`],
          metrics: emptyMetrics({ method, url })
        },
        ctx.vars,
        extraSecrets
      );
    }

    const filteredInputHeaders = filterRuntimeHeaders(rawInputHeaders);
    const filteredCtxHeaders = filterRuntimeHeaders(sanitizedCtxHeaders);
    const headerErr = validateHeaders(filteredInputHeaders) ?? validateHeaders(filteredCtxHeaders);
    if (headerErr) {
      return scrubOutcome(
        {
          status: "fail",
          score: 0,
          failures: [headerErr],
          metrics: emptyMetrics({ method, url })
        },
        ctx.vars,
        extraSecrets
      );
    }

    const headers = mergeHeaders(filteredInputHeaders, filteredCtxHeaders);
    let serializedBody: string | undefined;
    if (resolvedRawBody !== undefined && resolvedRawBody !== null) {
      if (typeof resolvedRawBody === "string") {
        serializedBody = resolvedRawBody;
      } else {
        try {
          serializedBody = JSON.stringify(resolvedRawBody);
        } catch (err: unknown) {
          return scrubOutcome(
            {
              status: "fail",
              score: 0,
              failures: [`failed to serialize request body: ${errorMessage(err)}`],
              metrics: emptyMetrics({ method, url })
            },
            ctx.vars,
            extraSecrets
          );
        }
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
          headers["Content-Type"] = "application/json";
        }
      }
    }

    const runOptions = {
      method,
      headers,
      body: serializedBody,
      rawBody: resolvedRawBody,
      timeoutMs,
      expectedStatus: budgetSpec.status
    };

    // Sequential warmup runs (discarded from statistics).
    for (let w = 0; w < warmupRuns; w++) {
      await measureHttpRun(url, runOptions, deps);
    }

    // Sequential measured runs to avoid self-contention distortion.
    const samples: PerfSample[] = [];
    for (let run = 1; run <= runs; run++) {
      const sample = await measureHttpRun(url, runOptions, deps);
      samples.push({ run, ...sample });
    }

    const evaluation = evaluatePerfBudget(samples, budgetSpec);
    const sampleErrors = collectSampleErrors(samples);
    const diff: Record<string, unknown> = {};
    if (!evaluation.passed) {
      diff.code = "PERFORMANCE_REGRESSION";
      diff.actual = {
        latency: evaluation.latency,
        bytes: evaluation.bytes,
        errorCount: evaluation.errorCount,
        errorRate: evaluation.errorRate,
        sampleCount: evaluation.sampleCount
      };
      diff.budget = summarizeBudget(budgetSpec);
      diff.violations = evaluation.failures;
      if (sampleErrors.length > 0) diff.sampleErrors = sampleErrors;
    }

    return scrubOutcome(
      {
        status: evaluation.passed ? "pass" : "fail",
        score: evaluation.passed ? 1 : 0,
        failures: evaluation.failures,
        ...(Object.keys(diff).length > 0 ? { diff } : {}),
        metrics: {
          kind: "http",
          method,
          url,
          runs,
          warmupRuns,
          latency: evaluation.latency,
          bytes: evaluation.bytes,
          errorCount: evaluation.errorCount,
          errorRate: evaluation.errorRate,
          sampleCount: evaluation.sampleCount,
          durationMs: round2(Math.max(0, performance.now() - overallStarted))
        }
      },
      ctx.vars,
      extraSecrets
    );
  }

  // CLI mode (`kind === "command"`)
  const tokens = parseCommandTarget(ctx.target);
  if (tokens.length === 0) {
    throw new VibecodeError("TARGET_MISSING", "Invalid --target command for CLI performance budget verification.");
  }

  if (rawInput.args !== undefined && !Array.isArray(rawInput.args)) {
    return scrubOutcome(
      {
        status: "fail",
        score: 0,
        failures: ["perf_budget input.args must be an array of strings"],
        metrics: emptyMetrics()
      },
      ctx.vars,
      extraSecrets
    );
  }

  const unresolved: string[] = [];
  const blocked: string[] = [];

  const interpolatedInputArgs = Array.isArray(rawInput.args)
    ? rawInput.args.map((arg) => interpolateVarsString(String(arg), mergedVars, unresolved, blocked))
    : [];

  const stdin =
    rawInput.stdin === undefined || rawInput.stdin === null
      ? undefined
      : interpolateVarsString(String(rawInput.stdin), mergedVars, unresolved, blocked);

  const env: Record<string, string | undefined> = { ...DETERMINISTIC_CLI_ENV };
  if (rawInput.env !== undefined) {
    if (!isPlainRecord(rawInput.env)) {
      return scrubOutcome(
        {
          status: "fail",
          score: 0,
          failures: ["perf_budget input.env must be a plain object"],
          metrics: emptyMetrics()
        },
        ctx.vars,
        extraSecrets
      );
    }
    for (const [k, v] of Object.entries(rawInput.env)) {
      if (isForbiddenObjectKey(k)) continue;
      if (v === undefined) {
        defineProp(env as Record<string, unknown>, k, undefined);
      } else {
        const resolvedVal = interpolateVarsString(String(v), mergedVars, unresolved, blocked);
        if (SENSITIVE_KEY_RE.test(k) || redactSensitiveText(resolvedVal) !== resolvedVal) {
          addSecretValue(extraSecrets, resolvedVal);
        }
        defineProp(env as Record<string, unknown>, k, resolvedVal);
      }
    }
  }

  if (blocked.length > 0 || unresolved.length > 0) {
    const templateFailures = [
      ...blocked.map((expr) => `blocked prototype key in template expression "${expr}"`),
      ...unresolved.map((expr) => `unresolved template expression "${expr}"`)
    ];
    return scrubOutcome(
      {
        status: "fail",
        score: 0,
        failures: templateFailures,
        metrics: emptyMetrics()
      },
      ctx.vars,
      extraSecrets
    );
  }

  const resolvedAll = resolveCommandForSandbox([...tokens, ...interpolatedInputArgs], ctx.cwd);
  const [targetCmd, ...finalArgs] = resolvedAll;
  const expectedExitCode: number | number[] = budgetSpec.exitCode ?? [0];
  const shell = rawInput.shell === true;

  const hasExplicitCwd =
    typeof rawInput.cwd === "string" && rawInput.cwd.trim().length > 0 && rawInput.cwd.trim() !== ".";
  let sandboxDir: string | null = null;
  const effectiveCwd = hasExplicitCwd
    ? path.resolve(ctx.cwd || process.cwd(), String(rawInput.cwd))
    : (sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-perf-cli-")));

  const samples: PerfSample[] = [];
  try {
    const cliOptions = {
      stdin,
      env,
      cwd: effectiveCwd,
      timeoutMs,
      shell,
      expectedExitCode
    };

    for (let w = 0; w < warmupRuns; w++) {
      await measureCliRun(targetCmd, finalArgs, cliOptions);
    }

    for (let run = 1; run <= runs; run++) {
      const sample = await measureCliRun(targetCmd, finalArgs, cliOptions);
      samples.push({ run, ...sample });
    }
  } finally {
    if (sandboxDir) {
      fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }

  const evaluation = evaluatePerfBudget(samples, budgetSpec);
  const sampleErrors = collectSampleErrors(samples);
  const diff: Record<string, unknown> = {};
  if (!evaluation.passed) {
    diff.code = "PERFORMANCE_REGRESSION";
    diff.actual = {
      latency: evaluation.latency,
      bytes: evaluation.bytes,
      errorCount: evaluation.errorCount,
      errorRate: evaluation.errorRate,
      sampleCount: evaluation.sampleCount
    };
    diff.budget = summarizeBudget(budgetSpec);
    diff.violations = evaluation.failures;
    if (sampleErrors.length > 0) diff.sampleErrors = sampleErrors;
  }

  return scrubOutcome(
    {
      status: evaluation.passed ? "pass" : "fail",
      score: evaluation.passed ? 1 : 0,
      failures: evaluation.failures,
      ...(Object.keys(diff).length > 0 ? { diff } : {}),
      metrics: {
        kind: "command",
        runs,
        warmupRuns,
        latency: evaluation.latency,
        bytes: evaluation.bytes,
        errorCount: evaluation.errorCount,
        errorRate: evaluation.errorRate,
        sampleCount: evaluation.sampleCount,
        durationMs: round2(Math.max(0, performance.now() - overallStarted))
      }
    },
    ctx.vars,
    extraSecrets
  );
}

export const verifyInvariant = verifyPerfBudget;
