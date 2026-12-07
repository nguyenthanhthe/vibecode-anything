/**
 * Zero-dependency, deterministic latency & payload-size budget oracle (`perf_budget`)
 * supporting both HTTP endpoints and CLI commands.
 */

import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { safeFetchResponse, type SafeFetchResponseResult } from "../core/http-client.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim, killProcessTree, splitCommand } from "../core/exec.js";
import {
  DETERMINISTIC_CLI_ENV,
  resolveCommandForSandbox
} from "../core/fs-snapshot.js";
import {
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  clampInt,
  collectHeaderSecrets,
  collectJsonSecrets,
  collectSecretValue,
  collectUrlSecrets,
  defineOwnProp,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  resolveSafeTargetUrl,
  safeIsArray,
  safeLength,
  safePrimitiveToString,
  safeReadOwnDataProp,
  safeReadPlainObject,
  safeString
} from "../core/security.js";
import { mergeRuntimeVars, redactRuntimeVars } from "../core/target-map.js";
import { filterRuntimeHeaders, mergeHeaders } from "../ingestors/trace.js";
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
const MAX_SAMPLE_SCAN = 1_000_000;
const MAX_ALLOWED_CODES = 128;

const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
const VARS_TEMPLATE_RE = /\{\{\s*vars\.([^{}]+?)\s*\}\}/g;
const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);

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

function hasOwn(obj: object, key: string): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

type SnapshotResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function snapshotPlainRecord(
  raw: unknown,
  label: string,
  options: { allowNullish?: boolean } = {}
): SnapshotResult {
  if (raw === undefined || (options.allowNullish === true && raw === null)) {
    return { ok: true, value: {} };
  }
  const res = safeReadPlainObject(raw, label, {
    allowNullish: options.allowNullish,
    forbiddenKeyPolicy: "skip"
  });
  if (!res.ok) return { ok: false, error: res.error };
  const value: Record<string, unknown> = {};
  for (const [k, v] of res.entries) defineOwnProp(value, k, v);
  return { ok: true, value };
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (Math.abs(value) >= 1e15) return value;
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (Math.abs(value) >= 1e13) return value;
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function nearestRankValue(sorted: Float64Array, percentile: number): number {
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
  if (!safeIsArray(durationsMs)) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const len = safeLength(durationsMs, MAX_SAMPLE_SCAN);
  if (len === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }

  const valid: number[] = [];
  let sum = 0;
  for (let i = 0; i < len; i++) {
    let d: unknown;
    try {
      d = durationsMs[i];
    } catch {
      continue;
    }
    if (typeof d === "number" && Number.isFinite(d) && d >= 0) {
      const normalized = d === 0 ? 0 : d;
      valid.push(normalized);
      sum += normalized;
    }
  }

  const count = valid.length;
  if (count === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }

  let mean: number;
  if (Number.isFinite(sum)) {
    mean = sum / count;
  } else {
    // Overflow-safe incremental mean for extreme finite values near Number.MAX_VALUE.
    mean = 0;
    for (let i = 0; i < count; i++) {
      mean += (valid[i] - mean) / (i + 1);
    }
  }

  // Native unboxed Float64Array sort stays O(N log N) and avoids JS comparator callback overhead.
  const sorted = Float64Array.from(valid);
  sorted.sort();
  return {
    count,
    minMs: round2(sorted[0]),
    meanMs: round2(mean),
    p50Ms: round2(nearestRankValue(sorted, 50)),
    p95Ms: round2(nearestRankValue(sorted, 95)),
    p99Ms: round2(nearestRankValue(sorted, 99)),
    maxMs: round2(sorted[count - 1])
  };
}

function matchesAllowedNumber(actual: number, expected: number | number[]): boolean {
  if (safeIsArray(expected)) {
    const len = safeLength(expected, MAX_ALLOWED_CODES);
    for (let i = 0; i < len; i++) {
      try {
        const item = expected[i];
        if (typeof item === "number" && Number.isFinite(item) && item === actual) return true;
      } catch {
        continue;
      }
    }
    return false;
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
  const specSnap = snapshotPlainRecord(spec, "perf_budget spec", { allowNullish: true });
  if (!specSnap.ok) {
    return {
      passed: false,
      failures: [specSnap.error],
      latency: computeLatencyPercentiles([]),
      bytes: { minBytes: 0, meanBytes: 0, maxBytes: 0 },
      errorCount: 0,
      errorRate: 0,
      sampleCount: 0
    };
  }
  const safeSpec = specSnap.value as PerfBudgetSpec;

  const sampleCount = safeIsArray(samples) ? safeLength(samples, MAX_SAMPLE_SCAN) : 0;
  if (sampleCount === 0) {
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

  const durations: number[] = [];
  let minBytes = Number.POSITIVE_INFINITY;
  let maxBytes = 0;
  let sumBytes = 0;
  let validByteCount = 0;
  let errorCount = 0;

  for (let i = 0; i < sampleCount; i++) {
    let rawSample: unknown;
    try {
      rawSample = samples[i];
    } catch {
      errorCount++;
      continue;
    }
    const sampleSnap = snapshotPlainRecord(rawSample, `sample[${i}]`);
    if (!sampleSnap.ok) {
      errorCount++;
      continue;
    }
    const sample = sampleSnap.value as unknown as PerfSample;
    if (typeof sample.durationMs === "number") {
      durations.push(sample.durationMs);
    }
    if (typeof sample.bytes === "number" && Number.isFinite(sample.bytes) && sample.bytes >= 0) {
      if (sample.bytes < minBytes) minBytes = sample.bytes;
      if (sample.bytes > maxBytes) maxBytes = sample.bytes;
      sumBytes += sample.bytes;
      validByteCount++;
    }
    const statusMismatch =
      safeSpec.status !== undefined &&
      typeof sample.status === "number" &&
      !matchesAllowedNumber(sample.status, safeSpec.status);
    const exitCodeMismatch =
      safeSpec.exitCode !== undefined &&
      typeof sample.exitCode === "number" &&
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

function redactAll(
  text: string,
  runtimeVars: Record<string, string> | undefined,
  extraSecrets: ReadonlySet<string>
): string {
  const raw = typeof text === "string" ? text : safeString(text);
  if (!raw) return "";
  const preScrub = redactSecretSpans(raw, extraSecrets);
  const out = redactRuntimeVars(preScrub, runtimeVars);
  if (!out) return "";
  return redactSensitiveText(redactSecretSpans(out, extraSecrets));
}

function redactDeep(
  value: unknown,
  runtimeVars: Record<string, string> | undefined,
  extraSecrets: ReadonlySet<string>
): unknown {
  return redactDeepValue(value, {
    maxDepth: MAX_TRAVERSAL_DEPTH,
    redactText: (s) => redactAll(s, runtimeVars, extraSecrets),
    preserveKeys: PRESERVE_HASH_KEYS
  });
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

type StringMapResult =
  | { ok: true; value: Record<string, string> }
  | { ok: false; error: string };

function readSafeStringMapChecked(raw: unknown, label: string): StringMapResult {
  const snap = snapshotPlainRecord(raw, label, { allowNullish: true });
  if (!snap.ok) return snap;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(snap.value)) {
    if (typeof val === "string") {
      defineOwnProp(out, key, val);
    }
  }
  return { ok: true, value: out };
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
  errors: string[],
  depth = 0,
  ancestors = new WeakSet<object>()
): unknown {
  if (depth > MAX_TRAVERSAL_DEPTH) return "[TRUNCATED]";
  if (typeof node === "string") return interpolateVarsString(node, vars, unresolved, blocked);
  if (node === null || typeof node !== "object") return node;
  if (ancestors.has(node)) return "[CIRCULAR]";
  ancestors.add(node);
  try {
    if (safeIsArray(node)) {
      const len = safeLength(node, 10_000);
      const arr: unknown[] = [];
      for (let i = 0; i < len; i++) {
        let item: unknown;
        try {
          item = node[i];
        } catch (err: unknown) {
          errors.push(`input.body[${i}] could not be read safely: ${errorMessage(err)}`);
          return null;
        }
        arr.push(interpolateVarsDeep(item, vars, unresolved, blocked, errors, depth + 1, ancestors));
      }
      return arr;
    }
    const snap = snapshotPlainRecord(node, "input.body");
    if (!snap.ok) {
      errors.push(snap.error);
      return null;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(snap.value)) {
      if (isForbiddenObjectKey(k)) continue;
      defineOwnProp(out, k, interpolateVarsDeep(v, vars, unresolved, blocked, errors, depth + 1, ancestors));
    }
    return out;
  } finally {
    ancestors.delete(node);
  }
}

function sanitizeHeaderRecordChecked(raw: unknown, label: string): StringMapResult {
  const snap = snapshotPlainRecord(raw, label, { allowNullish: true });
  if (!snap.ok) return snap;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(snap.value)) {
    if (val === undefined || val === null) continue;
    const strVal = safePrimitiveToString(val);
    if (strVal === null) {
      return { ok: false, error: `${label}[${JSON.stringify(key)}] must be a string or primitive value` };
    }
    defineOwnProp(out, key, strVal);
  }
  return { ok: true, value: out };
}

function validateHeaders(headers: Record<string, string> | undefined): string | null {
  if (!headers) return null;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const trimmed = rawKey.trim();
    if (
      STRICT_CONTROL_CHARS_RE.test(rawKey) ||
      rawKey !== trimmed ||
      !trimmed ||
      isForbiddenObjectKey(trimmed) ||
      !HTTP_HEADER_NAME_RE.test(trimmed)
    ) {
      return `invalid HTTP header name ${JSON.stringify(rawKey)}`;
    }
    if (STRICT_CONTROL_CHARS_RE.test(rawVal)) {
      return `invalid HTTP header value for ${JSON.stringify(trimmed)}: contains control characters`;
    }
  }
  return null;
}

function extractAllowedNumbers(
  raw: unknown,
  label: string
): { ok: true; value: number | number[] } | { ok: false; error: string } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return { ok: false, error: `invalid ${label} budget: expected a finite number or array of finite numbers` };
    }
    return { ok: true, value: raw };
  }
  if (safeIsArray(raw)) {
    const len = safeLength(raw, MAX_ALLOWED_CODES);
    const out: number[] = [];
    for (let i = 0; i < len; i++) {
      let item: unknown;
      try {
        item = raw[i];
      } catch (err: unknown) {
        return { ok: false, error: `${label}[${i}] could not be read safely: ${errorMessage(err)}` };
      }
      if (typeof item !== "number" || !Number.isFinite(item)) {
        return { ok: false, error: `invalid ${label} budget: array elements must be finite numbers` };
      }
      out.push(item);
    }
    if (out.length === 0) {
      return { ok: false, error: `invalid ${label} budget: expected at least one allowed number` };
    }
    return { ok: true, value: out };
  }
  return { ok: false, error: `invalid ${label} budget: expected a finite number or array of finite numbers` };
}

function extractBudgetSpec(
  rawExpected: Record<string, unknown>
): { ok: true; spec: PerfBudgetSpec } | { ok: false; error: string } {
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
      defineOwnProp(spec as unknown as Record<string, unknown>, key, rawExpected[key]);
    }
  }
  if (hasOwn(rawExpected, "status") && rawExpected.status !== undefined) {
    const parsed = extractAllowedNumbers(rawExpected.status, "status");
    if (!parsed.ok) return parsed;
    spec.status = parsed.value;
  }
  if (hasOwn(rawExpected, "exitCode") && rawExpected.exitCode !== undefined) {
    const parsed = extractAllowedNumbers(rawExpected.exitCode, "exitCode");
    if (!parsed.ok) return parsed;
    spec.exitCode = parsed.value;
  }
  return { ok: true, spec };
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
      defineOwnProp(out, key, spec[key]);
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
    captureHash?: boolean;
  },
  fetchWithTimeout?: VerifyDeps["fetchWithTimeout"]
): Promise<Omit<PerfSample, "run"> & { candidateOutputHash?: string }> {
  if (fetchWithTimeout) {
    const started = performance.now();
    try {
      const obs = await fetchWithTimeout(url, {
        method: options.method,
        headers: options.headers,
        body: options.rawBody,
        timeoutMs: options.timeoutMs
      });
      const durationMs = round2(Math.max(0, performance.now() - started));
      const bodyStr = typeof obs?.text === "string" ? obs.text : "";
      const rawBytes = Buffer.byteLength(bodyStr, "utf8");
      const exceededCap = rawBytes > MAX_PERF_BODY_BYTES;
      const bytes = exceededCap ? MAX_PERF_BODY_BYTES + 1 : rawBytes;
      const statusOk = isExpectedHttpStatus(obs?.status, options.expectedStatus);
      const errors: string[] = [];
      if (exceededCap) {
        errors.push(`response body exceeded MAX_PERF_BODY_BYTES (${MAX_PERF_BODY_BYTES} bytes)`);
      }
      if (!statusOk) {
        const expLabel =
          options.expectedStatus !== undefined ? JSON.stringify(options.expectedStatus) : "200..299";
        errors.push(`status expected ${expLabel}, got ${obs?.status}`);
      }
      const candidateOutputHash =
        options.captureHash && !exceededCap && rawBytes > 0
          ? crypto.createHash("sha256").update(bodyStr, "utf8").digest("hex")
          : undefined;
      return {
        durationMs,
        bytes,
        ok: errors.length === 0,
        status: obs?.status,
        ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
        ...(candidateOutputHash ? { candidateOutputHash } : {})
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
  // Keep timer ref'd until finally clears it so hanging AbortSignal promises trigger timeout cleanly.
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, options.timeoutMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let fetchResult: SafeFetchResponseResult | null = null;
  const started = performance.now();

  try {
    fetchResult = await safeFetchResponse(url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      timeoutMs: options.timeoutMs + 50,
      redirectPolicy: "same-origin",
      signal: ctrl.signal
    });
    const res = fetchResult.response;

    let bytes = 0;
    let exceededCap = false;
    const hasher = options.captureHash ? crypto.createHash("sha256") : null;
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
            // Abort the underlying HTTP socket immediately before cancelling the stream.
            ctrl.abort();
            await reader.cancel().catch(() => {});
            break;
          }
          hasher?.update(chunk.value);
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
    const candidateOutputHash = hasher && !exceededCap && bytes > 0 ? hasher.digest("hex") : undefined;
    return {
      durationMs,
      bytes,
      ok: errors.length === 0,
      status: res.status,
      ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
      ...(candidateOutputHash ? { candidateOutputHash } : {})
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
    fetchResult?.cleanup();
  }
}

/**
 * Streams stdout + stderr byte counts in O(1) memory without buffering payloads in RAM,
 * immediately terminating the child process tree if output exceeds MAX_PERF_BODY_BYTES
 * or execution exceeds timeoutMs.
 */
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
    captureHash?: boolean;
  }
): Promise<Omit<PerfSample, "run"> & { candidateOutputHash?: string }> {
  const started = performance.now();
  const strArgs = args.map(String);
  const useShell = Boolean(options.shell);
  const winCmd = !useShell && isWindowsCmdShim(target);
  const env = { ...process.env, ...options.env };

  let child: ChildProcess;
  try {
    if (winCmd) {
      const spec = buildWindowsCmdSpawn(target, strArgs);
      child = spawn(spec.command, spec.args, {
        cwd: options.cwd,
        env,
        shell: false,
        windowsVerbatimArguments: true,
        windowsHide: true,
        detached: false,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } else {
      child = spawn(target, strArgs, {
        cwd: options.cwd,
        env,
        shell: useShell,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"]
      });
    }
  } catch (err: unknown) {
    const durationMs = round2(Math.max(0, performance.now() - started));
    return {
      durationMs,
      bytes: 0,
      ok: false,
      error: `command failed: ${errorMessage(err)}`
    };
  }

  return new Promise<Omit<PerfSample, "run"> & { candidateOutputHash?: string }>((resolve) => {
    let totalBytes = 0;
    let exceededCap = false;
    let timedOut = false;
    let settled = false;
    let spawnErr: Error | null = null;
    let exitCode: number | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let postKillTimer: NodeJS.Timeout | null = null;
    const hasher = options.captureHash ? crypto.createHash("sha256") : null;

    const finish = (code: number | null, err: Error | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      if (timedOut || exceededCap) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      const durationMs = round2(Math.max(0, performance.now() - started));
      const bytes = exceededCap ? MAX_PERF_BODY_BYTES + 1 : totalBytes;

      if (timedOut) {
        resolve({
          durationMs,
          bytes,
          ok: false,
          error: `command timed out after ${options.timeoutMs}ms`
        });
        return;
      }
      if (exceededCap) {
        resolve({
          durationMs,
          bytes,
          ok: false,
          ...(code !== null ? { exitCode: code } : {}),
          error: `command output exceeded MAX_PERF_BODY_BYTES (${MAX_PERF_BODY_BYTES} bytes)`
        });
        return;
      }
      if (err && code === null) {
        resolve({
          durationMs,
          bytes,
          ok: false,
          error: `command failed: ${err.message}`
        });
        return;
      }

      const errors: string[] = [];
      if (code === null || !matchesAllowedNumber(code, options.expectedExitCode)) {
        const expArr = Array.isArray(options.expectedExitCode)
          ? options.expectedExitCode
          : [options.expectedExitCode];
        errors.push(`exitCode expected ${JSON.stringify(expArr)}, got ${code}`);
      }
      const candidateOutputHash = hasher && bytes > 0 ? hasher.digest("hex") : undefined;
      resolve({
        durationMs,
        bytes,
        ok: errors.length === 0,
        ...(code !== null ? { exitCode: code } : {}),
        ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
        ...(candidateOutputHash ? { candidateOutputHash } : {})
      });
    };

    const onChunk = (chunk: Buffer | string): void => {
      if (settled || exceededCap) return;
      const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, "utf8");
      totalBytes += chunkBytes;
      if (totalBytes > MAX_PERF_BODY_BYTES) {
        exceededCap = true;
        totalBytes = MAX_PERF_BODY_BYTES + 1;
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        killProcessTree(child);
        if (postKillTimer) clearTimeout(postKillTimer);
        postKillTimer = setTimeout(() => {
          finish(exitCode, spawnErr);
        }, 500);
        postKillTimer.unref?.();
        return;
      }
      if (hasher) {
        if (Buffer.isBuffer(chunk)) hasher.update(chunk);
        else hasher.update(chunk, "utf8");
      }
    };

    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.stdin?.on("error", () => {});
    if (options.stdin !== undefined && options.stdin !== null) {
      child.stdin?.end(String(options.stdin));
    } else {
      child.stdin?.end();
    }

    if (options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(child);
        if (postKillTimer) clearTimeout(postKillTimer);
        postKillTimer = setTimeout(() => {
          finish(null, spawnErr);
        }, 500);
        postKillTimer.unref?.();
      }, options.timeoutMs);
      timeoutTimer.unref?.();
    }

    child.on("error", (err: Error) => {
      spawnErr = err;
      finish(null, err);
    });

    child.on("exit", (code: number | null) => {
      exitCode = code;
      if ((timedOut || exceededCap) && !settled) {
        if (postKillTimer) clearTimeout(postKillTimer);
        postKillTimer = setTimeout(() => {
          finish(code, spawnErr);
        }, 150);
        postKillTimer.unref?.();
      }
    });

    child.on("close", (code: number | null) => {
      finish(code ?? exitCode, spawnErr);
    });
  });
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

function inferPerfKind(domain: unknown, rawInput: Record<string, unknown>): PerfBudgetKind | null {
  if (rawInput.kind !== undefined) {
    if (rawInput.kind === "http" || rawInput.kind === "command") return rawInput.kind;
    return null;
  }
  const hasPath = typeof rawInput.path === "string" && rawInput.path.trim().length > 0;
  if (domain === "cli" || (rawInput.args !== undefined && !hasPath)) {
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
  const extraSecrets = new Set<string>();
  const secretOpts = {} as const;
  const emptyFallbackMetrics = (
    kindVal: PerfBudgetKind = "http",
    runsVal = DEFAULT_PERF_RUNS,
    warmupVal = DEFAULT_PERF_WARMUP,
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    kind: kindVal,
    runs: runsVal,
    warmupRuns: warmupVal,
    latency: computeLatencyPercentiles([]),
    bytes: { minBytes: 0, meanBytes: 0, maxBytes: 0 },
    errorCount: 0,
    errorRate: 0,
    ...extra
  });

  // Read top-level ctx/invariant/deps fields safely via descriptors so hostile Proxies/getters fail closed.
  const ctxVarsProp = safeReadOwnDataProp(ctx, "vars", "ctx");
  const ctxVarsSnap = ctxVarsProp.ok
    ? readSafeStringMapChecked(ctxVarsProp.value, "ctx.vars")
    : ({ ok: false, error: ctxVarsProp.error } as const);
  const safeCtxVars: Record<string, string> | undefined =
    ctxVarsSnap.ok && Object.keys(ctxVarsSnap.value).length > 0 ? ctxVarsSnap.value : undefined;

  const failEarly = (
    failures: string | string[],
    metrics: Record<string, unknown> = emptyFallbackMetrics(),
    varsOverride: Record<string, string> | undefined = safeCtxVars
  ): OracleInvariantOutcome =>
    scrubOutcome(
      { status: "fail", score: 0, failures: Array.isArray(failures) ? failures : [failures], metrics },
      varsOverride,
      extraSecrets
    );

  const invDomainProp = safeReadOwnDataProp(invariant, "domain", "invariant");
  const invInputProp = safeReadOwnDataProp(invariant, "input", "invariant");
  const invExpectedProp = safeReadOwnDataProp(invariant, "expected", "invariant");
  const ctxTargetProp = safeReadOwnDataProp(ctx, "target", "ctx");
  const ctxHeadersProp = safeReadOwnDataProp(ctx, "headers", "ctx");
  const ctxCwdProp = safeReadOwnDataProp(ctx, "cwd", "ctx");
  const depsFetchProp = safeReadOwnDataProp(deps, "fetchWithTimeout", "deps");

  if (!invDomainProp.ok) return failEarly(invDomainProp.error);
  if (!invInputProp.ok) return failEarly(invInputProp.error);
  if (!invExpectedProp.ok) return failEarly(invExpectedProp.error);

  const inputSnap = snapshotPlainRecord(invInputProp.value, "perf_budget input", { allowNullish: true });
  const expectedSnap = snapshotPlainRecord(invExpectedProp.value, "perf_budget expected", { allowNullish: true });
  if (!inputSnap.ok) return failEarly(inputSnap.error);
  if (!expectedSnap.ok) return failEarly(expectedSnap.error);

  const rawInput = inputSnap.value;
  const rawExpected = expectedSnap.value;

  const kind = inferPerfKind(invDomainProp.value, rawInput);
  const runs = clampInt(rawInput.runs, DEFAULT_PERF_RUNS, 1, MAX_PERF_RUNS);
  const warmupRuns = clampInt(rawInput.warmupRuns, DEFAULT_PERF_WARMUP, 0, MAX_PERF_WARMUP);
  const timeoutMs = clampInt(
    rawInput.timeoutMs,
    DEFAULT_PERF_TIMEOUT_MS,
    MIN_PERF_TIMEOUT_MS,
    MAX_PERF_TIMEOUT_MS
  );

  const emptyMetrics = (extra: Record<string, unknown> = {}): Record<string, unknown> =>
    emptyFallbackMetrics(kind ?? "http", runs, warmupRuns, extra);
  const fail = (
    failures: string | string[],
    extra?: Record<string, unknown>,
    varsOverride: Record<string, string> | undefined = safeCtxVars
  ): OracleInvariantOutcome => failEarly(failures, emptyMetrics(extra), varsOverride);

  if (!ctxVarsSnap.ok) return fail(ctxVarsSnap.error, undefined, undefined);
  if (!ctxTargetProp.ok) return fail(ctxTargetProp.error);
  if (!ctxHeadersProp.ok) return fail(ctxHeadersProp.error);
  if (!ctxCwdProp.ok) return fail(ctxCwdProp.error);
  if (!depsFetchProp.ok) return fail(depsFetchProp.error);

  const inputVarsSnap = readSafeStringMapChecked(rawInput.vars, "perf_budget input.vars");
  if (!inputVarsSnap.ok) return fail(inputVarsSnap.error);
  const inputVars = inputVarsSnap.value;
  for (const [k, v] of Object.entries(inputVars)) {
    if (isSensitiveKeyName(k) || isSensitiveHeaderName(k) || redactSensitiveText(v) !== v) {
      collectSecretValue(extraSecrets, v, secretOpts);
    }
  }
  const mergedVars = mergeRuntimeVars(inputVars, safeCtxVars);

  if (!kind) {
    return fail(`invalid perf_budget input.kind: ${JSON.stringify(rawInput.kind)} (expected "http" or "command")`);
  }

  const targetStr = ctxTargetProp.value;
  if (typeof targetStr !== "string" || !targetStr.trim()) {
    throw new VibecodeError(
      "TARGET_MISSING",
      kind === "command"
        ? 'Missing --target "<command>" for CLI performance budget verification.'
        : "Missing --target <base-url> for HTTP performance budget verification."
    );
  }

  const budgetSpecRes = extractBudgetSpec(rawExpected);
  if (!budgetSpecRes.ok) return fail(budgetSpecRes.error);
  const budgetSpec = budgetSpecRes.spec;
  const ctxCwd = typeof ctxCwdProp.value === "string" ? ctxCwdProp.value : undefined;
  const fetchWithTimeout =
    typeof depsFetchProp.value === "function"
      ? (depsFetchProp.value as VerifyDeps["fetchWithTimeout"])
      : undefined;
  const overallStarted = performance.now();

  if (kind === "http") {
    collectUrlSecrets(extraSecrets, targetStr, secretOpts);

    const ctxHeadersSnap = sanitizeHeaderRecordChecked(ctxHeadersProp.value, "ctx.headers");
    if (!ctxHeadersSnap.ok) return fail(ctxHeadersSnap.error);
    const sanitizedCtxHeaders = ctxHeadersSnap.value;
    collectHeaderSecrets(extraSecrets, sanitizedCtxHeaders, secretOpts);

    const unresolved: string[] = [];
    const blocked: string[] = [];

    if (rawInput.method !== undefined && typeof rawInput.method !== "string") {
      return fail("invalid HTTP method: expected a string");
    }
    const rawMethod =
      typeof rawInput.method === "string"
        ? interpolateVarsString(rawInput.method, mergedVars, unresolved, blocked)
        : "GET";
    const methodHadControlChars = STRICT_CONTROL_CHARS_RE.test(rawMethod);
    const methodTrimmed = rawMethod.trim();
    const method = rawInput.method === undefined ? "GET" : methodTrimmed.toUpperCase();

    if (rawInput.path !== undefined && typeof rawInput.path !== "string") {
      return fail("perf_budget input.path must be a string", { method: method || "GET" });
    }
    const rawPath =
      typeof rawInput.path === "string"
        ? interpolateVarsString(rawInput.path, mergedVars, unresolved, blocked)
        : "/";
    collectUrlSecrets(extraSecrets, rawPath, secretOpts);

    let interpolatedQuery: Record<string, string | number | boolean> | undefined;
    if (rawInput.query !== undefined) {
      const querySnap = snapshotPlainRecord(rawInput.query, "perf_budget input.query");
      if (!querySnap.ok) return fail(querySnap.error, { method });
      interpolatedQuery = {};
      for (const [k, v] of Object.entries(querySnap.value)) {
        if (isForbiddenObjectKey(k) || v === undefined || v === null) continue;
        let resolvedVal: string | number | boolean;
        if (typeof v === "string") {
          resolvedVal = interpolateVarsString(v, mergedVars, unresolved, blocked);
        } else if (typeof v === "number" || typeof v === "boolean") {
          resolvedVal = v;
        } else {
          return fail(
            `perf_budget input.query[${JSON.stringify(k)}] must be a string, number, or boolean`,
            { method }
          );
        }
        if (isSensitiveQueryParamName(k) || isSensitiveKeyName(k)) {
          collectSecretValue(extraSecrets, String(resolvedVal), secretOpts);
        }
        defineOwnProp(interpolatedQuery as Record<string, unknown>, k, resolvedVal);
      }
    }

    let rawInputHeaders: Record<string, string> | undefined;
    if (rawInput.headers !== undefined) {
      const inputHeadersSnap = sanitizeHeaderRecordChecked(rawInput.headers, "perf_budget input.headers");
      if (!inputHeadersSnap.ok) return fail(inputHeadersSnap.error, { method });
      rawInputHeaders = {};
      for (const [k, v] of Object.entries(inputHeadersSnap.value)) {
        const resolvedVal = interpolateVarsString(v, mergedVars, unresolved, blocked);
        defineOwnProp(rawInputHeaders, k, resolvedVal);
      }
      collectHeaderSecrets(extraSecrets, rawInputHeaders, secretOpts);
    }

    let resolvedRawBody: unknown = undefined;
    if (rawInput.body !== undefined && rawInput.body !== null) {
      const bodyErrors: string[] = [];
      resolvedRawBody = interpolateVarsDeep(rawInput.body, mergedVars, unresolved, blocked, bodyErrors);
      if (bodyErrors.length > 0) return fail(bodyErrors, { method, url: rawPath });
      if (typeof resolvedRawBody === "string") {
        if (redactSensitiveText(resolvedRawBody) !== resolvedRawBody) {
          collectSecretValue(extraSecrets, resolvedRawBody, secretOpts);
        }
      } else {
        collectJsonSecrets(extraSecrets, resolvedRawBody, { maxDepth: MAX_TRAVERSAL_DEPTH, ...secretOpts });
      }
    }

    if (blocked.length > 0 || unresolved.length > 0) {
      return fail(
        [
          ...blocked.map((expr) => `blocked prototype key in template expression "${expr}"`),
          ...unresolved.map((expr) => `unresolved template expression "${expr}"`)
        ],
        { method, url: rawPath }
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = resolveSafeTargetUrl(rawPath, targetStr, { query: interpolatedQuery });
    } catch (err: unknown) {
      return fail(`invalid HTTP URL: ${errorMessage(err)}`, { method, url: rawPath });
    }
    const url = parsedUrl.toString();
    collectUrlSecrets(extraSecrets, url, secretOpts);

    if (methodHadControlChars || !method || STRICT_CONTROL_CHARS_RE.test(method) || !HTTP_METHOD_RE.test(method)) {
      return fail(`invalid HTTP method: ${JSON.stringify(rawMethod)}`, { method, url });
    }

    // Validate raw header names/values BEFORE filterRuntimeHeaders trims or drops entries.
    const rawHeaderErr = validateHeaders(rawInputHeaders) ?? validateHeaders(sanitizedCtxHeaders);
    if (rawHeaderErr) return fail(rawHeaderErr, { method, url });

    const filteredInputHeaders = filterRuntimeHeaders(rawInputHeaders);
    const filteredCtxHeaders = filterRuntimeHeaders(sanitizedCtxHeaders);
    const headers = mergeHeaders(filteredInputHeaders, filteredCtxHeaders);
    let serializedBody: string | undefined;
    if (resolvedRawBody !== undefined && resolvedRawBody !== null) {
      if (typeof resolvedRawBody === "string") {
        serializedBody = resolvedRawBody;
      } else {
        try {
          serializedBody = JSON.stringify(resolvedRawBody);
        } catch (err: unknown) {
          return fail(`failed to serialize request body: ${errorMessage(err)}`, { method, url });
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
      await measureHttpRun(url, runOptions, fetchWithTimeout);
    }

    // Sequential measured runs to avoid self-contention distortion.
    const samples: PerfSample[] = [];
    let lastOutputHash: string | undefined;
    for (let run = 1; run <= runs; run++) {
      const { candidateOutputHash, ...sample } = await measureHttpRun(
        url,
        run === runs ? { ...runOptions, captureHash: true } : runOptions,
        fetchWithTimeout
      );
      if (candidateOutputHash) lastOutputHash = candidateOutputHash;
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
          durationMs: round2(Math.max(0, performance.now() - overallStarted)),
          ...(lastOutputHash ? { candidateOutputHash: lastOutputHash } : {})
        }
      },
      safeCtxVars,
      extraSecrets
    );
  }

  // CLI mode (`kind === "command"`)
  collectUrlSecrets(extraSecrets, targetStr, secretOpts);
  const tokens = parseCommandTarget(targetStr);
  if (tokens.length === 0) {
    throw new VibecodeError("TARGET_MISSING", "Invalid --target command for CLI performance budget verification.");
  }

  if (rawInput.args !== undefined && !safeIsArray(rawInput.args)) {
    return fail("perf_budget input.args must be an array of strings");
  }

  const unresolved: string[] = [];
  const blocked: string[] = [];

  const interpolatedInputArgs: string[] = [];
  if (rawInput.args !== undefined && safeIsArray(rawInput.args)) {
    const argsLen = safeLength(rawInput.args, 1024);
    for (let i = 0; i < argsLen; i++) {
      let rawArg: unknown;
      try {
        rawArg = rawInput.args[i];
      } catch (err: unknown) {
        return fail(`perf_budget input.args[${i}] could not be read safely: ${errorMessage(err)}`);
      }
      const strArg = safePrimitiveToString(rawArg);
      if (strArg === null) return fail(`perf_budget input.args[${i}] must be a string or primitive value`);
      const resolvedArg = interpolateVarsString(strArg, mergedVars, unresolved, blocked);
      collectUrlSecrets(extraSecrets, resolvedArg, secretOpts);
      if (redactSensitiveText(resolvedArg) !== resolvedArg) collectSecretValue(extraSecrets, resolvedArg, secretOpts);
      interpolatedInputArgs.push(resolvedArg);
    }
  }

  let stdin: string | undefined;
  if (rawInput.stdin !== undefined && rawInput.stdin !== null) {
    const stdinStr = safePrimitiveToString(rawInput.stdin);
    if (stdinStr === null) return fail("perf_budget input.stdin must be a string");
    stdin = interpolateVarsString(stdinStr, mergedVars, unresolved, blocked);
    if (redactSensitiveText(stdin) !== stdin) collectSecretValue(extraSecrets, stdin, secretOpts);
  }

  const env: Record<string, string | undefined> = { ...DETERMINISTIC_CLI_ENV };
  if (rawInput.env !== undefined) {
    const envSnap = snapshotPlainRecord(rawInput.env, "perf_budget input.env");
    if (!envSnap.ok) return fail(envSnap.error);
    for (const [k, v] of Object.entries(envSnap.value)) {
      if (isForbiddenObjectKey(k)) continue;
      if (v === undefined) {
        defineOwnProp(env as Record<string, unknown>, k, undefined);
      } else {
        const valStr = safePrimitiveToString(v);
        if (valStr === null) return fail(`perf_budget input.env[${JSON.stringify(k)}] must be a string or primitive value`);
        const resolvedVal = interpolateVarsString(valStr, mergedVars, unresolved, blocked);
        if (isSensitiveKeyName(k) || isSensitiveHeaderName(k) || redactSensitiveText(resolvedVal) !== resolvedVal) {
          collectSecretValue(extraSecrets, resolvedVal, secretOpts);
        }
        defineOwnProp(env as Record<string, unknown>, k, resolvedVal);
      }
    }
  }

  if (rawInput.cwd !== undefined && typeof rawInput.cwd !== "string") {
    return fail("perf_budget input.cwd must be a string");
  }
  if (typeof rawInput.cwd === "string" && STRICT_CONTROL_CHARS_RE.test(rawInput.cwd)) {
    return fail("perf_budget input.cwd must not contain control characters");
  }

  if (blocked.length > 0 || unresolved.length > 0) {
    return fail([
      ...blocked.map((expr) => `blocked prototype key in template expression "${expr}"`),
      ...unresolved.map((expr) => `unresolved template expression "${expr}"`)
    ]);
  }

  const resolvedAll = resolveCommandForSandbox([...tokens, ...interpolatedInputArgs], ctxCwd);
  const [targetCmd, ...finalArgs] = resolvedAll;
  const expectedExitCode: number | number[] = budgetSpec.exitCode ?? [0];
  const shell = rawInput.shell === true;

  const hasExplicitCwd =
    typeof rawInput.cwd === "string" && rawInput.cwd.trim().length > 0 && rawInput.cwd.trim() !== ".";
  let sandboxDir: string | null = null;
  let effectiveCwd: string;
  if (hasExplicitCwd) {
    effectiveCwd = path.resolve(ctxCwd || process.cwd(), String(rawInput.cwd));
    if (isInsideVaultDirectory(effectiveCwd)) {
      return fail("perf_budget input.cwd must not point inside a holdout vault directory");
    }
  } else {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-perf-cli-"));
    effectiveCwd = sandboxDir;
  }

  const samples: PerfSample[] = [];
  let lastOutputHash: string | undefined;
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
      const { candidateOutputHash, ...sample } = await measureCliRun(
        targetCmd,
        finalArgs,
        run === runs ? { ...cliOptions, captureHash: true } : cliOptions
      );
      if (candidateOutputHash) lastOutputHash = candidateOutputHash;
      samples.push({ run, ...sample });
    }
  } finally {
    if (sandboxDir) {
      fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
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
        durationMs: round2(Math.max(0, performance.now() - overallStarted)),
        ...(lastOutputHash ? { candidateOutputHash: lastOutputHash } : {})
      }
    },
    safeCtxVars,
    extraSecrets
  );
}

export const verifyInvariant = verifyPerfBudget;
