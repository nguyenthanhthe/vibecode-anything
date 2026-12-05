/**
 * Zero-dependency, bounded, holdout-opaque verification trend & hotspot ledger
 * persisted at `.vibecode/trends.ndjson`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorCode } from "../core/errors.js";
import {
  STRICT_CONTROL_CHARS_RE,
  clampInt,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  isRecordSafe,
  redactSensitiveText,
  safeIsArray,
  safeLength,
  safeString,
  sanitizeSingleLine
} from "../core/security.js";
import { readContract, readHoldouts } from "../core/store.js";
import type { GateStatus, InvariantStatus, ParityReport } from "../core/types.js";

export const TRENDS_FILE = ".vibecode/trends.ndjson";
export const MAX_TREND_ENTRIES = 200;
export const MAX_TRENDS_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_TREND_WINDOW = 20;
export const DEFAULT_MAX_TREND_BRIEF_CHARS = 1500;

export type TrendInvariantSample = {
  id: string;
  status: InvariantStatus;
  durationMs: number;
};

export type TrendEntry = {
  timestamp: string;
  gitSha?: string;
  gateStatus: GateStatus;
  compositeScore: number;
  hardPassed: number;
  hardTotal: number;
  hardParity: number;
  softPassed: number;
  softTotal: number;
  totalDurationMs: number;
  holdoutCount: number;
  mode?: string;
  affected?: boolean;
  visibleInvariants: TrendInvariantSample[];
};

export type HotspotEntry = {
  id: string;
  runs: number;
  failures: number;
  failRate: number;
  flips: number;
  lastStatus: InvariantStatus;
  avgDurationMs: number;
};

export type LatencyDriftSummary = {
  regressed: boolean;
  baselineMedianMs: number;
  recentMedianMs: number;
  ratio: number;
  deltaMs: number;
  slowestInvariants: Array<{
    id: string;
    baselineMedianMs: number;
    recentMedianMs: number;
    ratio: number;
  }>;
};

export type TrendDirection = "improving" | "stable" | "regressing" | "insufficient_data";

export type TrendReport = {
  runCount: number;
  windowSize: number;
  direction: TrendDirection;
  passRate: number;
  streak: { status: "pass" | "fail" | "none"; count: number };
  latest?: TrendEntry;
  scoreDeltaLast: number;
  scoreDeltaWindow: number;
  scoreSparkline: string;
  durationSparkline: string;
  latencyDrift: LatencyDriftSummary;
  hotspots: HotspotEntry[];
  summaryBrief: string;
};

export type RecordTrendOptions = {
  gitSha?: string;
  mode?: string;
  affected?: boolean;
  maxEntries?: number;
  totalDurationMs?: number;
};

export type AnalyzeTrendsOptions = {
  window?: number;
  maxHotspots?: number;
  maxBriefChars?: number;
};

export type FormatPrettyTrendsOptions = {
  color?: boolean;
};

const SPARK_BLOCKS = "▁▂▃▄▅▆▇█";
const FLAT_NONZERO_SPARK_INDEX = 4;
const DEFAULT_MAX_HOTSPOTS = 10;
const MAX_HOTSPOTS_CAP = 200;
const MAX_SLOWEST_INVARIANTS = 5;
const MAX_PRETTY_HOTSPOTS = 20;
const MAX_BRIEF_CHARS_CAP = 1_000_000;
const MAX_ID_CHARS = 160;
const MAX_META_CHARS = 64;
const MAX_VISIBLE_SAMPLES_PER_ENTRY = 2000;
const MAX_TREND_ARRAY_SCAN = 100_000;
const MAX_INVARIANT_ARRAY_SCAN = 20_000;
const MAX_ID_SANITIZE_CACHE = 4096;
const READ_CHUNK_BYTES = 64 * 1024;
const LATENCY_DRIFT_RATIO_THRESHOLD = 1.5;
const LATENCY_DRIFT_DELTA_MS_THRESHOLD = 25;
const INVARIANT_DRIFT_MIN_RATIO = 1.2;
const TREND_DIRECTION_DELTA_THRESHOLD = 0.02;

const VALID_GATE_STATUSES: ReadonlySet<GateStatus> = new Set([
  "pass",
  "pass_with_warnings",
  "fail",
  "incomplete"
]);

const VALID_INVARIANT_STATUSES: ReadonlySet<InvariantStatus> = new Set([
  "pass",
  "fail",
  "skipped",
  "warn",
  "error"
]);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isRecord = isRecordSafe;

function own(obj: unknown, key: string): unknown {
  if (!isRecord(obj) || isForbiddenObjectKey(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function roundNum(value: number, decimals = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function finiteNonNeg(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return value < 0 ? 0 : value;
}

function finiteNonNegInt(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return value <= 0 ? 0 : Math.floor(value);
}

function toGateStatus(value: unknown, fallback: GateStatus = "fail"): GateStatus {
  return typeof value === "string" && VALID_GATE_STATUSES.has(value as GateStatus)
    ? (value as GateStatus)
    : fallback;
}

function toInvariantStatus(value: unknown, fallback: InvariantStatus = "fail"): InvariantStatus {
  return typeof value === "string" && VALID_INVARIANT_STATUSES.has(value as InvariantStatus)
    ? (value as InvariantStatus)
    : fallback;
}

function isPassingGate(status: GateStatus): boolean {
  return status === "pass" || status === "pass_with_warnings";
}

function isFailureInvariantStatus(status: InvariantStatus): boolean {
  return status === "fail" || status === "error";
}

function isHoldoutResult(result: unknown): boolean {
  if (!isRecord(result)) return false;
  const metrics = own(result, "metrics");
  return (
    own(metrics, "redacted") === true ||
    own(metrics, "holdout") === true ||
    typeof own(metrics, "holdoutHint") === "string" ||
    own(result, "redacted") === true ||
    own(result, "holdout") === true ||
    typeof own(result, "holdoutHint") === "string"
  );
}

function formatPct(ratio: number): string {
  return `${(clamp01(ratio) * 100).toFixed(1)}%`;
}

function formatSignedPct(delta: number): string {
  const safe = Number.isFinite(delta) ? delta : 0;
  const pct = safe * 100;
  if (Math.abs(pct) < 0.05) return "+0.0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function formatMs(ms: number): string {
  const safe = finiteNonNeg(ms, 0);
  return `${roundNum(safe, 1)}ms`;
}

function formatSignedMs(delta: number): string {
  const safe = Number.isFinite(delta) ? roundNum(delta, 1) : 0;
  if (safe === 0) return "+0ms";
  return `${safe > 0 ? "+" : ""}${safe}ms`;
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function computeMedian(values: readonly number[]): number {
  const finite: number[] = [];
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      finite.push(v < 0 ? 0 : v);
    }
  }
  if (finite.length === 0) return 0;
  finite.sort((a, b) => a - b);
  const mid = Math.floor(finite.length / 2);
  const med = finite.length % 2 === 1 ? finite[mid] : (finite[mid - 1] + finite[mid]) / 2;
  return roundNum(med, 3);
}

function computeLatencyRatio(baselineMs: number, recentMs: number): number {
  if (baselineMs > 0) return roundNum(recentMs / baselineMs, 4);
  if (recentMs <= 0) return 1;
  return roundNum(recentMs, 4);
}

/**
 * Maps finite numeric values deterministically to 8-level Unicode sparkline blocks (`▁▂▃▄▅▆▇█`).
 */
export function renderSparkline(
  values: readonly number[],
  options?: { min?: number; max?: number }
): string {
  if (!safeIsArray(values)) return "";
  const finite: number[] = [];
  const len = safeLength(values, MAX_TREND_ARRAY_SCAN);
  for (let i = 0; i < len; i++) {
    let v: unknown;
    try {
      v = values[i];
    } catch {
      continue;
    }
    if (typeof v === "number" && Number.isFinite(v)) {
      finite.push(v);
    }
  }
  if (finite.length === 0) return "";

  let dataMin = finite[0];
  let dataMax = finite[0];
  for (let i = 1; i < finite.length; i++) {
    if (finite[i] < dataMin) dataMin = finite[i];
    if (finite[i] > dataMax) dataMax = finite[i];
  }

  const rawMin = own(options, "min");
  const rawMax = own(options, "max");
  const lo = typeof rawMin === "number" && Number.isFinite(rawMin) ? rawMin : dataMin;
  const hi = typeof rawMax === "number" && Number.isFinite(rawMax) ? rawMax : dataMax;
  const span = hi - lo;

  let out = "";
  const maxIndex = SPARK_BLOCKS.length - 1;
  if (span <= 0) {
    for (let i = 0; i < finite.length; i++) {
      const idx = finite[i] === 0 ? 0 : FLAT_NONZERO_SPARK_INDEX;
      out += SPARK_BLOCKS[idx];
    }
    return out;
  }

  for (let i = 0; i < finite.length; i++) {
    const clamped = Math.max(lo, Math.min(hi, finite[i]));
    const norm = (clamped - lo) / span;
    const idx = Math.max(0, Math.min(maxIndex, Math.round(norm * maxIndex)));
    out += SPARK_BLOCKS[idx];
  }
  return out;
}

/**
 * Extracts a compact, sanitized, holdout-opaque `TrendEntry` from a `ParityReport`.
 */
export function buildTrendEntry(report: ParityReport, options?: RecordTrendOptions): TrendEntry {
  const safeReport = isRecord(report) ? report : {};
  const rawResults = own(safeReport, "results");
  const results = safeIsArray(rawResults) ? rawResults : [];

  let holdoutCount = 0;
  let summedDurationMs = 0;
  let inferredHardPassed = 0;
  let inferredHardTotal = 0;
  let inferredSoftPassed = 0;
  let inferredSoftTotal = 0;
  const visibleInvariants: TrendInvariantSample[] = [];

  const resultsLen = safeLength(results, MAX_INVARIANT_ARRAY_SCAN);
  for (let i = 0; i < resultsLen; i++) {
    let item: unknown;
    try {
      item = results[i];
    } catch {
      continue;
    }
    if (!isRecord(item)) continue;

    const status = toInvariantStatus(own(item, "status"), "fail");
    const durationMs = roundNum(finiteNonNeg(own(item, "durationMs"), 0), 3);
    summedDurationMs += durationMs;

    const severity = own(item, "severity");
    if (severity === "hard") {
      inferredHardTotal++;
      if (status === "pass") inferredHardPassed++;
    } else if (severity === "soft") {
      inferredSoftTotal++;
      if (status === "pass") inferredSoftPassed++;
    }

    if (isHoldoutResult(item)) {
      holdoutCount++;
      continue;
    }

    if (visibleInvariants.length < MAX_VISIBLE_SAMPLES_PER_ENTRY) {
      const cleanId = sanitizeSingleLine(safeString(own(item, "id")), MAX_ID_CHARS);
      if (cleanId) {
        visibleInvariants.push({ id: cleanId, status, durationMs });
      }
    }
  }

  const rawTimestamp = sanitizeSingleLine(safeString(own(safeReport, "timestamp")), MAX_META_CHARS);
  const timestamp = rawTimestamp || new Date().toISOString();

  const gateObj = own(safeReport, "gate");
  const gateFallback: GateStatus = own(gateObj, "passed") === true ? "pass" : "fail";
  const gateStatus = toGateStatus(own(gateObj, "status"), gateFallback);

  const hardObj = own(safeReport, "hard");
  const hardPassed = finiteNonNegInt(own(hardObj, "passed"), inferredHardPassed);
  const hardTotal = finiteNonNegInt(own(hardObj, "total"), inferredHardTotal);
  const rawHardParity = own(hardObj, "parity");
  const hardParity = roundNum(
    typeof rawHardParity === "number" && Number.isFinite(rawHardParity)
      ? clamp01(rawHardParity)
      : hardTotal > 0
        ? clamp01(hardPassed / hardTotal)
        : 1,
    6
  );

  const softObj = own(safeReport, "soft");
  const softPassed = finiteNonNegInt(own(softObj, "passed"), inferredSoftPassed);
  const softTotal = finiteNonNegInt(own(softObj, "total"), inferredSoftTotal);

  const compositeScore = roundNum(clamp01(own(safeReport, "compositeScore")), 6);

  const optTotalDuration = own(options, "totalDurationMs");
  const totalDurationMs = roundNum(
    typeof optTotalDuration === "number" && Number.isFinite(optTotalDuration) && optTotalDuration >= 0
      ? optTotalDuration
      : summedDurationMs,
    3
  );

  const gitSha = sanitizeSingleLine(safeString(own(options, "gitSha")), MAX_META_CHARS);
  const mode = sanitizeSingleLine(safeString(own(options, "mode")), MAX_META_CHARS);
  const optAffected = own(options, "affected");

  return {
    timestamp,
    ...(gitSha ? { gitSha } : {}),
    gateStatus,
    compositeScore,
    hardPassed,
    hardTotal,
    hardParity,
    softPassed,
    softTotal,
    totalDurationMs,
    holdoutCount,
    ...(mode ? { mode } : {}),
    ...(typeof optAffected === "boolean" ? { affected: optAffected } : {}),
    visibleInvariants
  };
}

function resolveRealOrAncestor(
  absPath: string,
  hopsLeft = 16,
  visited = new Set<string>()
): string {
  const normKey = process.platform === "win32" ? absPath.toLowerCase() : absPath;
  if (visited.has(normKey)) {
    throw configInvalid("Trends ledger symlink cycle detected.");
  }
  if (hopsLeft < 0) {
    throw configInvalid("Trends ledger symlink chain exceeded maximum resolution depth.");
  }
  visited.add(normKey);

  let probe = absPath;
  const trailing: string[] = [];
  for (let steps = 0; steps < 64; steps++) {
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(probe);
    } catch (err: unknown) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        trailing.push(path.basename(probe));
        probe = parent;
        continue;
      }
      throw configInvalid(`Trends ledger path could not be verified safely (${code ?? "FS_ERROR"}).`);
    }

    if (lstat.isSymbolicLink()) {
      let linkTarget: string;
      try {
        linkTarget = fs.readlinkSync(probe);
      } catch {
        throw configInvalid("Trends ledger symlink could not be resolved safely.");
      }
      const nextBase = path.resolve(path.dirname(probe), linkTarget);
      const nextFull = trailing.length > 0 ? path.join(nextBase, ...trailing.reverse()) : nextBase;
      return resolveRealOrAncestor(nextFull, hopsLeft - 1, visited);
    }

    try {
      const realAncestor = fs.realpathSync(probe);
      return trailing.length > 0 ? path.join(realAncestor, ...trailing.reverse()) : realAncestor;
    } catch (err: unknown) {
      const code = errorCode(err);
      throw configInvalid(`Trends ledger path could not be resolved safely (${code ?? "FS_ERROR"}).`);
    }
  }
  return absPath;
}

function configInvalid(message: string): VibecodeError {
  return new VibecodeError("CONFIG_INVALID", message);
}

function checkSymlinkConfinement(targetPath: string, realCwd: string, label: string): fs.Stats | null {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch (err: unknown) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw configInvalid(`Unable to inspect ${label}: ${code ?? "FS_ERROR"}`);
  }

  if (isInsideVaultDirectory(targetPath)) {
    throw configInvalid(`${label} must not be inside a holdout vault directory.`);
  }

  if (lstat.isSymbolicLink()) {
    const visited = new Set<string>();
    let cursor = targetPath;
    for (let hop = 0; hop < 16; hop++) {
      const cursorKey = process.platform === "win32" ? cursor.toLowerCase() : cursor;
      if (visited.has(cursorKey)) {
        throw configInvalid(`${label} symlink cycle detected.`);
      }
      visited.add(cursorKey);

      let curStat: fs.Stats;
      try {
        curStat = fs.lstatSync(cursor);
      } catch (err: unknown) {
        const code = errorCode(err);
        if (code === "ENOENT" || code === "ENOTDIR") break;
        throw configInvalid(`${label} symlink could not be verified safely.`);
      }
      if (!curStat.isSymbolicLink()) break;

      let linkTarget: string;
      try {
        linkTarget = fs.readlinkSync(cursor);
      } catch {
        throw configInvalid(`${label} symlink could not be resolved safely.`);
      }
      const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
      const realLink = resolveRealOrAncestor(resolvedLink);
      if (isInsideVaultDirectory(resolvedLink) || isInsideVaultDirectory(realLink)) {
        throw configInvalid(`${label} symlink must not point inside a holdout vault directory.`);
      }
      if (
        !isPathWithinDir(realLink, realCwd, { allowEqual: false }) ||
        !isPathWithinDir(resolveRealOrAncestor(cursor), realCwd, { allowEqual: false })
      ) {
        throw configInvalid(`${label} symlink escapes the workspace root.`);
      }
      cursor = resolvedLink;
      if (hop === 15) {
        throw configInvalid(`${label} symlink chain exceeded maximum resolution depth.`);
      }
    }
    try {
      const realTarget = fs.realpathSync(targetPath);
      if (isInsideVaultDirectory(realTarget)) {
        throw configInvalid(`${label} symlink resolves inside a holdout vault directory.`);
      }
      if (!isPathWithinDir(realTarget, realCwd, { allowEqual: false })) {
        throw configInvalid(`${label} symlink escapes the workspace root.`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      const code = errorCode(err);
      if (code === "ENOENT") {
        throw configInvalid(`${label} must not be a dangling symlink.`);
      }
      throw configInvalid(`${label} symlink could not be verified safely.`);
    }
  } else {
    try {
      const realTarget = fs.realpathSync(targetPath);
      if (isInsideVaultDirectory(realTarget)) {
        throw configInvalid(`${label} resolves inside a holdout vault directory.`);
      }
      if (!isPathWithinDir(realTarget, realCwd, { allowEqual: false })) {
        throw configInvalid(`${label} escapes the workspace root.`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      throw configInvalid(`Unable to resolve ${label} inside workspace.`);
    }
  }

  return lstat;
}

function resolveConfinedTrendsPaths(cwd: string): {
  resolvedCwd: string;
  realCwd: string;
  vibecodeDir: string;
  trendsPath: string;
  fileLstat: fs.Stats | null;
} {
  if (typeof cwd !== "string" || !cwd.trim() || STRICT_CONTROL_CHARS_RE.test(cwd)) {
    throw configInvalid("Workspace directory for trends ledger must be a valid path string.");
  }

  const resolvedCwd = path.resolve(cwd);
  const realCwd = resolveRealOrAncestor(resolvedCwd);
  if (isInsideVaultDirectory(resolvedCwd) || isInsideVaultDirectory(realCwd)) {
    throw configInvalid("Trends ledger workspace must not be inside a holdout vault directory.");
  }

  const parts = TRENDS_FILE.split("/");
  const vibecodeDir = path.join(resolvedCwd, parts[0]);
  const trendsPath = path.join(resolvedCwd, ...parts);

  if (
    !isPathWithinDir(vibecodeDir, resolvedCwd, { allowEqual: false }) ||
    !isPathWithinDir(trendsPath, resolvedCwd, { allowEqual: false })
  ) {
    throw configInvalid("Trends ledger path escapes the workspace root.");
  }
  if (isInsideVaultDirectory(vibecodeDir) || isInsideVaultDirectory(trendsPath)) {
    throw configInvalid("Trends ledger path must not be inside a holdout vault directory.");
  }

  const dirLstat = checkSymlinkConfinement(vibecodeDir, realCwd, ".vibecode directory");
  if (dirLstat) {
    try {
      const dirStat = fs.statSync(vibecodeDir);
      if (!dirStat.isDirectory()) {
        throw configInvalid(".vibecode path exists and is not a directory.");
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      if (errorCode(err) !== "ENOENT") {
        throw configInvalid(".vibecode directory is inaccessible.");
      }
    }
  }

  const fileLstat = checkSymlinkConfinement(trendsPath, realCwd, TRENDS_FILE);
  if (fileLstat) {
    try {
      const fileStat = fs.statSync(trendsPath);
      if (!fileStat.isFile()) {
        throw configInvalid(`${TRENDS_FILE} must be a regular file.`);
      }
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      if (errorCode(err) !== "ENOENT") {
        throw configInvalid(`${TRENDS_FILE} is inaccessible.`);
      }
    }
  }

  return { resolvedCwd, realCwd, vibecodeDir, trendsPath, fileLstat };
}

function parseJsonSafely(line: string): unknown {
  return JSON.parse(line, (key, value) => (isForbiddenObjectKey(key) ? undefined : value));
}

function sanitizeCachedId(rawId: string, cache?: Map<string, string>): string {
  if (cache) {
    const hit = cache.get(rawId);
    if (hit !== undefined) return hit;
  }
  const clean = sanitizeSingleLine(rawId, MAX_ID_CHARS);
  if (cache && cache.size < MAX_ID_SANITIZE_CACHE) {
    cache.set(rawId, clean);
  }
  return clean;
}

function normalizeTrendEntry(raw: unknown, idCache?: Map<string, string>): TrendEntry | null {
  if (!isRecord(raw)) return null;

  const rawTs = own(raw, "timestamp");
  const rawGate = own(raw, "gateStatus");
  const rawScore = own(raw, "compositeScore");
  if (
    typeof rawTs !== "string" ||
    typeof rawGate !== "string" ||
    !VALID_GATE_STATUSES.has(rawGate as GateStatus) ||
    typeof rawScore !== "number" ||
    !Number.isFinite(rawScore)
  ) {
    return null;
  }

  const timestamp = sanitizeSingleLine(rawTs, MAX_META_CHARS);
  if (!timestamp) return null;

  const hardPassed = finiteNonNegInt(own(raw, "hardPassed"), 0);
  const hardTotal = finiteNonNegInt(own(raw, "hardTotal"), 0);
  const rawHardParity = own(raw, "hardParity");
  const hardParity = roundNum(
    typeof rawHardParity === "number" && Number.isFinite(rawHardParity)
      ? clamp01(rawHardParity)
      : hardTotal > 0
        ? clamp01(hardPassed / hardTotal)
        : 1,
    6
  );

  const softPassed = finiteNonNegInt(own(raw, "softPassed"), 0);
  const softTotal = finiteNonNegInt(own(raw, "softTotal"), 0);
  const totalDurationMs = roundNum(finiteNonNeg(own(raw, "totalDurationMs"), 0), 3);
  const holdoutCount = finiteNonNegInt(own(raw, "holdoutCount"), 0);

  const gitSha = sanitizeSingleLine(safeString(own(raw, "gitSha")), MAX_META_CHARS);
  const mode = sanitizeSingleLine(safeString(own(raw, "mode")), MAX_META_CHARS);
  const rawAffected = own(raw, "affected");

  const visibleInvariants: TrendInvariantSample[] = [];
  const rawVisible = own(raw, "visibleInvariants");
  if (safeIsArray(rawVisible)) {
    const rawVisibleLen = safeLength(rawVisible, MAX_INVARIANT_ARRAY_SCAN);
    for (let i = 0; i < rawVisibleLen && visibleInvariants.length < MAX_VISIBLE_SAMPLES_PER_ENTRY; i++) {
      let sample: unknown;
      try {
        sample = rawVisible[i];
      } catch {
        continue;
      }
      if (!isRecord(sample)) continue;
      if (isHoldoutResult(sample)) continue;
      const rawId = own(sample, "id");
      const rawStatus = own(sample, "status");
      if (typeof rawId !== "string" || typeof rawStatus !== "string") continue;
      if (!VALID_INVARIANT_STATUSES.has(rawStatus as InvariantStatus)) continue;
      const id = sanitizeCachedId(rawId, idCache);
      if (!id) continue;
      const durationMs = roundNum(finiteNonNeg(own(sample, "durationMs"), 0), 3);
      visibleInvariants.push({ id, status: rawStatus as InvariantStatus, durationMs });
    }
  }

  return {
    timestamp,
    ...(gitSha ? { gitSha } : {}),
    gateStatus: rawGate as GateStatus,
    compositeScore: roundNum(clamp01(rawScore), 6),
    hardPassed,
    hardTotal,
    hardParity,
    softPassed,
    softTotal,
    totalDurationMs,
    holdoutCount,
    ...(mode ? { mode } : {}),
    ...(typeof rawAffected === "boolean" ? { affected: rawAffected } : {}),
    visibleInvariants
  };
}

function readBoundedFileUtf8(fd: number, maxBytes: number): string {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  while (true) {
    const remaining = maxBytes - totalBytes + 1;
    const toRead = Math.min(scratch.length, remaining);
    const n = fs.readSync(fd, scratch, 0, toRead, null);
    if (n <= 0) break;
    totalBytes += n;
    if (totalBytes > maxBytes) {
      throw configInvalid(`${TRENDS_FILE} exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    chunks.push(Buffer.from(scratch.subarray(0, n)));
  }
  return chunks.length === 0 ? "" : Buffer.concat(chunks, totalBytes).toString("utf8");
}

/**
 * Reads chronological trend entries from `.vibecode/trends.ndjson`.
 * Rejects symlink escapes, vault paths, and oversized files (> 4 MiB) with `VibecodeError("CONFIG_INVALID")`.
 */
export function readTrendEntries(cwd: string, options?: { limit?: number }): TrendEntry[] {
  const { trendsPath, fileLstat } = resolveConfinedTrendsPaths(cwd);

  const noFollowFlag =
    typeof fs.constants.O_NOFOLLOW === "number" && (!fileLstat || !fileLstat.isSymbolicLink())
      ? fs.constants.O_NOFOLLOW
      : 0;
  let fd: number;
  try {
    fd = fs.openSync(trendsPath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (err: unknown) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw configInvalid(`Unable to read ${TRENDS_FILE}: ${code ?? "FS_ERROR"}`);
  }

  let content: string;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw configInvalid(`${TRENDS_FILE} must be a regular file.`);
    }
    if (stat.size > MAX_TRENDS_FILE_BYTES) {
      throw configInvalid(
        `${TRENDS_FILE} exceeds maximum allowed size of ${MAX_TRENDS_FILE_BYTES} bytes.`
      );
    }
    content = readBoundedFileUtf8(fd, MAX_TRENDS_FILE_BYTES);
  } finally {
    fs.closeSync(fd);
  }

  const entries: TrendEntry[] = [];
  const idCache = new Map<string, string>();
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = parseJsonSafely(line);
    } catch {
      continue;
    }
    const normalized = normalizeTrendEntry(parsed, idCache);
    if (normalized) entries.push(normalized);
  }

  const rawLimit = own(options, "limit");
  if (typeof rawLimit === "number" && Number.isFinite(rawLimit)) {
    const limit = Math.floor(rawLimit);
    if (limit <= 0) return [];
    return entries.slice(-limit);
  }
  return entries;
}

function serializeBoundedNdjson(entries: TrendEntry[]): { entries: TrendEntry[]; payload: string } {
  const serialized = entries.map((e) => JSON.stringify(e));
  let start = 0;
  let totalBytes = serialized.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);

  while (totalBytes > MAX_TRENDS_FILE_BYTES && start < serialized.length - 1) {
    totalBytes -= Buffer.byteLength(serialized[start], "utf8") + 1;
    start++;
  }

  const keptEntries = start > 0 ? entries.slice(start) : entries;
  const keptLines = start > 0 ? serialized.slice(start) : serialized;

  if (totalBytes > MAX_TRENDS_FILE_BYTES && keptEntries.length === 1) {
    const compact: TrendEntry = { ...keptEntries[0], visibleInvariants: [] };
    const compactLine = JSON.stringify(compact);
    return { entries: [compact], payload: `${compactLine}\n` };
  }

  return { entries: keptEntries, payload: `${keptLines.join("\n")}\n` };
}

/**
 * Appends a sanitized, holdout-opaque trend entry to `.vibecode/trends.ndjson`
 * with bounded rotation and atomic `.tmp` + `renameSync` persistence.
 */
export function appendTrendEntry(
  cwd: string,
  report: ParityReport,
  options?: RecordTrendOptions
): { path: string; entry: TrendEntry; totalEntries: number } {
  const { resolvedCwd, realCwd, vibecodeDir, trendsPath } = resolveConfinedTrendsPaths(cwd);
  const existing = readTrendEntries(cwd);
  let safeReport = report;
  try {
    const knownHoldouts = new Set<string>();
    for (const h of readHoldouts(resolvedCwd)) {
      knownHoldouts.add(h.id);
    }
    const contractFile = path.join(resolvedCwd, ".vibecode", "contract.json");
    if (fs.existsSync(contractFile)) {
      const c = readContract(resolvedCwd);
      for (const inv of c.invariants) {
        if (inv.holdout === true) knownHoldouts.add(inv.id);
      }
    }
    if (knownHoldouts.size > 0 && isRecord(report) && safeIsArray(own(report, "results"))) {
      const rawResults = own(report, "results") as unknown[];
      safeReport = {
        ...report,
        results: rawResults.map((item) => {
          if (!isRecord(item)) return item;
          const id = own(item, "id");
          if (typeof id === "string" && knownHoldouts.has(id) && !isHoldoutResult(item)) {
            const metrics = own(item, "metrics");
            return {
              ...item,
              metrics: {
                ...(isRecord(metrics) ? metrics : {}),
                holdout: true,
                redacted: true
              }
            };
          }
          return item;
        })
      } as ParityReport;
    }
  } catch {
    // Best-effort defense-in-depth: missing/invalid vault or contract never blocks trend persistence.
  }
  const entry = buildTrendEntry(safeReport, options);
  const maxEntries = clampInt(own(options, "maxEntries"), MAX_TREND_ENTRIES, 1, MAX_TREND_ENTRIES);

  const combined = [...existing, entry];
  const trimmed = combined.length > maxEntries ? combined.slice(-maxEntries) : combined;
  const { entries: finalEntries, payload } = serializeBoundedNdjson(trimmed);

  fs.mkdirSync(vibecodeDir, { recursive: true });
  checkSymlinkConfinement(vibecodeDir, realCwd, ".vibecode directory");

  const tmpPath = `${trendsPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let wroteTmp = false;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", flag: "wx" });
    wroteTmp = true;
    // Re-verify confinement right before atomic swap to narrow TOCTOU windows.
    checkSymlinkConfinement(vibecodeDir, realCwd, ".vibecode directory");
    checkSymlinkConfinement(trendsPath, realCwd, TRENDS_FILE);
    fs.renameSync(tmpPath, trendsPath);
  } catch (err: unknown) {
    if (wroteTmp) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp file cleanup error
      }
    }
    throw err;
  }

  return {
    path: trendsPath,
    entry: finalEntries[finalEntries.length - 1],
    totalEntries: finalEntries.length
  };
}

function buildLatencyDrift(windowed: readonly TrendEntry[]): LatencyDriftSummary {
  if (windowed.length < 4) {
    const med = computeMedian(windowed.map((e) => e.totalDurationMs));
    return {
      regressed: false,
      baselineMedianMs: med,
      recentMedianMs: med,
      ratio: 1,
      deltaMs: 0,
      slowestInvariants: []
    };
  }

  const splitIdx = Math.floor(windowed.length / 2);
  const baselineEntries = windowed.slice(0, splitIdx);
  const recentEntries = windowed.slice(splitIdx);

  const baselineMedianMs = computeMedian(baselineEntries.map((e) => e.totalDurationMs));
  const recentMedianMs = computeMedian(recentEntries.map((e) => e.totalDurationMs));
  const deltaMs = roundNum(recentMedianMs - baselineMedianMs, 3);
  const ratio = computeLatencyRatio(baselineMedianMs, recentMedianMs);
  const regressed =
    recentMedianMs >= roundNum(baselineMedianMs * LATENCY_DRIFT_RATIO_THRESHOLD, 6) &&
    deltaMs >= LATENCY_DRIFT_DELTA_MS_THRESHOLD;

  const baselineById = new Map<string, number[]>();
  for (const entry of baselineEntries) {
    for (const sample of entry.visibleInvariants) {
      let arr = baselineById.get(sample.id);
      if (!arr) {
        arr = [];
        baselineById.set(sample.id, arr);
      }
      arr.push(sample.durationMs);
    }
  }

  const recentById = new Map<string, number[]>();
  for (const entry of recentEntries) {
    for (const sample of entry.visibleInvariants) {
      let arr = recentById.get(sample.id);
      if (!arr) {
        arr = [];
        recentById.set(sample.id, arr);
      }
      arr.push(sample.durationMs);
    }
  }

  const slowestInvariants: LatencyDriftSummary["slowestInvariants"] = [];
  for (const [id, recentDurs] of recentById.entries()) {
    const baseDurs = baselineById.get(id);
    if (!baseDurs || baseDurs.length === 0) continue;
    const invBase = computeMedian(baseDurs);
    const invRecent = computeMedian(recentDurs);
    if (invRecent <= invBase) continue;
    const invRatio = computeLatencyRatio(invBase, invRecent);
    if (invRatio < INVARIANT_DRIFT_MIN_RATIO) continue;
    slowestInvariants.push({
      id,
      baselineMedianMs: invBase,
      recentMedianMs: invRecent,
      ratio: invRatio
    });
  }

  slowestInvariants.sort((a, b) => b.ratio - a.ratio || cmp(a.id, b.id));

  return {
    regressed,
    baselineMedianMs,
    recentMedianMs,
    ratio,
    deltaMs,
    slowestInvariants: slowestInvariants.slice(0, MAX_SLOWEST_INVARIANTS)
  };
}

function buildHotspots(windowed: readonly TrendEntry[], maxHotspots: number): HotspotEntry[] {
  if (maxHotspots <= 0 || windowed.length === 0) return [];

  const agg = new Map<
    string,
    {
      runs: number;
      failures: number;
      flips: number;
      lastStatus: InvariantStatus;
      totalDurationMs: number;
    }
  >();

  for (const entry of windowed) {
    for (const sample of entry.visibleInvariants) {
      const existing = agg.get(sample.id);
      const isFail = isFailureInvariantStatus(sample.status);
      if (!existing) {
        agg.set(sample.id, {
          runs: 1,
          failures: isFail ? 1 : 0,
          flips: 0,
          lastStatus: sample.status,
          totalDurationMs: sample.durationMs
        });
      } else {
        const prevPassed = existing.lastStatus === "pass";
        const currPassed = sample.status === "pass";
        if (prevPassed !== currPassed) existing.flips++;
        existing.runs++;
        if (isFail) existing.failures++;
        existing.lastStatus = sample.status;
        existing.totalDurationMs += sample.durationMs;
      }
    }
  }

  const hotspots: HotspotEntry[] = [];
  for (const [id, state] of agg.entries()) {
    if (state.failures === 0 && state.flips === 0) continue;
    hotspots.push({
      id,
      runs: state.runs,
      failures: state.failures,
      failRate: roundNum(state.runs > 0 ? state.failures / state.runs : 0, 6),
      flips: state.flips,
      lastStatus: state.lastStatus,
      avgDurationMs: roundNum(state.runs > 0 ? state.totalDurationMs / state.runs : 0, 3)
    });
  }

  hotspots.sort(
    (a, b) =>
      b.flips - a.flips ||
      b.failures - a.failures ||
      b.failRate - a.failRate ||
      cmp(a.id, b.id)
  );

  return hotspots.slice(0, maxHotspots);
}

function buildSummaryBrief(
  report: Omit<TrendReport, "summaryBrief">,
  maxBriefChars: number
): string {
  const lines: string[] = [];
  if (report.windowSize === 0 || !report.latest) {
    lines.push(
      "Verification trends: 0 runs (insufficient_data). Run verification to start recording parity trends and hotspots."
    );
  } else {
    const streakLabel =
      report.streak.status === "none" ? "none" : `${report.streak.count} ${report.streak.status}`;
    const totalLabel = report.runCount > report.windowSize ? `/${report.runCount} total` : "";
    lines.push(
      `Verification trends: ${report.windowSize}${totalLabel} run(s), direction=${report.direction}, passRate=${formatPct(report.passRate)}, streak=${streakLabel}`
    );

    const latest = report.latest;
    const latestExtras: string[] = [];
    if (latest.gitSha) latestExtras.push(`sha=${latest.gitSha}`);
    if (latest.mode) latestExtras.push(`mode=${latest.mode}`);
    if (latest.holdoutCount > 0) latestExtras.push(`holdouts=${latest.holdoutCount}`);
    lines.push(
      `Latest: gate=${latest.gateStatus}, score=${formatPct(latest.compositeScore)} (last ${formatSignedPct(report.scoreDeltaLast)}, window ${formatSignedPct(report.scoreDeltaWindow)}), hard=${latest.hardPassed}/${latest.hardTotal}, duration=${formatMs(latest.totalDurationMs)}${latestExtras.length > 0 ? `, ${latestExtras.join(", ")}` : ""}`
    );
    lines.push(`Sparklines: score=${report.scoreSparkline} | latency=${report.durationSparkline}`);

    const drift = report.latencyDrift;
    if (drift.regressed) {
      lines.push(
        `Latency drift ALERT: median ${formatMs(drift.baselineMedianMs)} -> ${formatMs(drift.recentMedianMs)} (${drift.ratio.toFixed(2)}x, ${formatSignedMs(drift.deltaMs)})`
      );
    }
    if (drift.slowestInvariants.length > 0) {
      const slow = drift.slowestInvariants
        .map((s) => `${s.id} (${formatMs(s.baselineMedianMs)}->${formatMs(s.recentMedianMs)}, ${s.ratio.toFixed(2)}x)`)
        .join(", ");
      lines.push(`Drifting invariants: ${slow}`);
    }

    if (report.hotspots.length > 0) {
      lines.push(`Hotspots (${report.hotspots.length}):`);
      for (const h of report.hotspots) {
        lines.push(
          `- ${h.id}: fail=${h.failures}/${h.runs} (${formatPct(h.failRate)}), flips=${h.flips}, last=${h.lastStatus}, avg=${formatMs(h.avgDurationMs)}`
        );
      }
    }
  }

  const scrubbed = redactSensitiveText(lines.join("\n")).trim();
  if (scrubbed.length <= maxBriefChars) return scrubbed;
  if (maxBriefChars <= 3) return scrubbed.slice(0, maxBriefChars);
  return `${scrubbed.slice(0, maxBriefChars - 3).trimEnd()}...`;
}

/**
 * Analyzes chronological verification trend entries over a bounded sliding window.
 */
export function analyzeTrends(
  entries: readonly TrendEntry[],
  options?: AnalyzeTrendsOptions
): TrendReport {
  const validEntries: TrendEntry[] = [];
  const idCache = new Map<string, string>();
  if (safeIsArray(entries)) {
    const entriesLen = safeLength(entries, MAX_TREND_ARRAY_SCAN);
    for (let i = 0; i < entriesLen; i++) {
      let raw: unknown;
      try {
        raw = entries[i];
      } catch {
        continue;
      }
      const normalized = normalizeTrendEntry(raw, idCache);
      if (normalized) validEntries.push(normalized);
    }
  }

  const requestedWindow = clampInt(own(options, "window"), DEFAULT_TREND_WINDOW, 1, MAX_TREND_ENTRIES);
  const rawMaxHotspots = own(options, "maxHotspots");
  const maxHotspots =
    typeof rawMaxHotspots === "number" && Number.isFinite(rawMaxHotspots) && rawMaxHotspots >= 0
      ? Math.min(MAX_HOTSPOTS_CAP, Math.floor(rawMaxHotspots))
      : DEFAULT_MAX_HOTSPOTS;
  const rawMaxBrief = own(options, "maxBriefChars");
  const maxBriefChars =
    typeof rawMaxBrief === "number" && Number.isFinite(rawMaxBrief) && rawMaxBrief > 0
      ? Math.min(MAX_BRIEF_CHARS_CAP, Math.floor(rawMaxBrief))
      : DEFAULT_MAX_TREND_BRIEF_CHARS;

  const windowed = validEntries.slice(-requestedWindow);
  const runCount = validEntries.length;
  const windowSize = windowed.length;
  const latest = windowSize > 0 ? windowed[windowSize - 1] : undefined;

  let passedCount = 0;
  for (const e of windowed) {
    if (isPassingGate(e.gateStatus)) passedCount++;
  }
  const passRate = windowSize > 0 ? roundNum(passedCount / windowSize, 6) : 0;

  let streak: TrendReport["streak"] = { status: "none", count: 0 };
  if (latest) {
    if (isPassingGate(latest.gateStatus)) {
      let count = 0;
      for (let i = windowSize - 1; i >= 0; i--) {
        if (isPassingGate(windowed[i].gateStatus)) count++;
        else break;
      }
      streak = { status: "pass", count };
    } else if (latest.gateStatus === "fail") {
      let count = 0;
      for (let i = windowSize - 1; i >= 0; i--) {
        if (windowed[i].gateStatus === "fail") count++;
        else break;
      }
      streak = { status: "fail", count };
    }
  }

  const scoreDeltaLast =
    windowSize >= 2
      ? roundNum(windowed[windowSize - 1].compositeScore - windowed[windowSize - 2].compositeScore, 6)
      : 0;
  const scoreDeltaWindow =
    windowSize >= 2
      ? roundNum(windowed[windowSize - 1].compositeScore - windowed[0].compositeScore, 6)
      : 0;

  let direction: TrendDirection;
  if (windowSize < 2) {
    direction = "insufficient_data";
  } else if (scoreDeltaWindow >= TREND_DIRECTION_DELTA_THRESHOLD) {
    direction = "improving";
  } else if (scoreDeltaWindow <= -TREND_DIRECTION_DELTA_THRESHOLD) {
    direction = "regressing";
  } else {
    direction = "stable";
  }

  const scoreSparkline = renderSparkline(
    windowed.map((e) => e.compositeScore),
    { min: 0, max: 1 }
  );
  const durationSparkline = renderSparkline(windowed.map((e) => e.totalDurationMs));
  const latencyDrift = buildLatencyDrift(windowed);
  const hotspots = buildHotspots(windowed, maxHotspots);

  const base: Omit<TrendReport, "summaryBrief"> = {
    runCount,
    windowSize,
    direction,
    passRate,
    streak,
    ...(latest ? { latest } : {}),
    scoreDeltaLast,
    scoreDeltaWindow,
    scoreSparkline,
    durationSparkline,
    latencyDrift,
    hotspots
  };

  return {
    ...base,
    summaryBrief: buildSummaryBrief(base, maxBriefChars)
  };
}

function directionColor(direction: string): string {
  if (direction === "improving") return `${ANSI.bold}${ANSI.green}`;
  if (direction === "regressing") return `${ANSI.bold}${ANSI.red}`;
  if (direction === "stable") return `${ANSI.bold}${ANSI.cyan}`;
  return ANSI.dim;
}

/**
 * Formats a `TrendReport` as a clean terminal dashboard with optional ANSI coloring.
 */
export function formatPrettyTrends(
  report: TrendReport,
  options?: FormatPrettyTrendsOptions
): string {
  const useColor = own(options, "color") === true;
  const safeReport = isRecord(report) ? report : {};

  const runCount = finiteNonNegInt(own(safeReport, "runCount"), 0);
  const windowSize = finiteNonNegInt(own(safeReport, "windowSize"), 0);
  const rawDirection = sanitizeSingleLine(safeString(own(safeReport, "direction")) || "insufficient_data", 32);
  const passRate = clamp01(own(safeReport, "passRate"));

  const badge = style("[TRENDS]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const dirText = style(rawDirection.toUpperCase(), directionColor(rawDirection), useColor);
  const countScope =
    runCount > windowSize ? `${windowSize} window / ${runCount} total` : `${windowSize} run${windowSize === 1 ? "" : "s"}`;

  const lines: string[] = [`${badge} ${countScope} | direction: ${dirText}`];

  if (windowSize === 0) {
    lines.push("No verification runs recorded yet.");
    return lines.join("\n");
  }

  const streakObj = own(safeReport, "streak");
  const streakStatus = sanitizeSingleLine(safeString(own(streakObj, "status")) || "none", 16);
  const streakCount = finiteNonNegInt(own(streakObj, "count"), 0);
  const streakRaw = streakStatus === "none" || streakCount === 0 ? "none" : `${streakCount} ${streakStatus}`;
  const streakTone =
    streakStatus === "pass" ? ANSI.green : streakStatus === "fail" ? ANSI.red : ANSI.dim;

  lines.push(
    `Pass rate: ${style(formatPct(passRate), passRate >= 0.9 ? ANSI.green : passRate >= 0.7 ? ANSI.yellow : ANSI.red, useColor)} | Streak: ${style(streakRaw, streakTone, useColor)}`
  );

  const latest = own(safeReport, "latest");
  const rawScoreDeltaLast = own(safeReport, "scoreDeltaLast");
  const scoreDeltaLast =
    typeof rawScoreDeltaLast === "number" && Number.isFinite(rawScoreDeltaLast)
      ? rawScoreDeltaLast
      : 0;
  const rawScoreDeltaWindow = own(safeReport, "scoreDeltaWindow");
  const scoreDeltaWindow =
    typeof rawScoreDeltaWindow === "number" && Number.isFinite(rawScoreDeltaWindow)
      ? rawScoreDeltaWindow
      : 0;

  if (isRecord(latest)) {
    const gate = sanitizeSingleLine(safeString(own(latest, "gateStatus")) || "unknown", 32);
    const gateTone =
      gate === "pass"
        ? ANSI.green
        : gate === "pass_with_warnings"
          ? ANSI.yellow
          : ANSI.red;
    const score = clamp01(own(latest, "compositeScore"));
    const hardPassed = finiteNonNegInt(own(latest, "hardPassed"), 0);
    const hardTotal = finiteNonNegInt(own(latest, "hardTotal"), 0);
    const totalDurationMs = finiteNonNeg(own(latest, "totalDurationMs"), 0);
    const holdoutCount = finiteNonNegInt(own(latest, "holdoutCount"), 0);
    const gitSha = sanitizeSingleLine(safeString(own(latest, "gitSha")), MAX_META_CHARS);
    const mode = sanitizeSingleLine(safeString(own(latest, "mode")), MAX_META_CHARS);

    const metaParts: string[] = [`hard ${hardPassed}/${hardTotal}`, formatMs(totalDurationMs)];
    if (holdoutCount > 0) metaParts.push(`holdouts ${holdoutCount}`);
    if (gitSha) metaParts.push(`sha ${gitSha}`);
    if (mode) metaParts.push(`mode ${mode}`);

    lines.push(
      `Latest: ${style(gate.toUpperCase(), `${ANSI.bold}${gateTone}`, useColor)} | Score: ${formatPct(score)} (last ${formatSignedPct(scoreDeltaLast)}, window ${formatSignedPct(scoreDeltaWindow)}) | ${metaParts.join(", ")}`
    );
  }

  const scoreSpark = sanitizeSingleLine(safeString(own(safeReport, "scoreSparkline")), MAX_TREND_ENTRIES);
  const durSpark = sanitizeSingleLine(safeString(own(safeReport, "durationSparkline")), MAX_TREND_ENTRIES);
  lines.push(`Score sparkline:   ${scoreSpark || "(none)"}`);
  lines.push(`Latency sparkline: ${durSpark || "(none)"}`);

  const driftObj = own(safeReport, "latencyDrift");
  const driftRegressed = own(driftObj, "regressed") === true;
  const baseMed = finiteNonNeg(own(driftObj, "baselineMedianMs"), 0);
  const recentMed = finiteNonNeg(own(driftObj, "recentMedianMs"), 0);
  const driftRatioRaw = own(driftObj, "ratio");
  const driftRatio = typeof driftRatioRaw === "number" && Number.isFinite(driftRatioRaw) ? driftRatioRaw : 1;
  const driftDeltaRaw = own(driftObj, "deltaMs");
  const driftDelta = typeof driftDeltaRaw === "number" && Number.isFinite(driftDeltaRaw) ? driftDeltaRaw : 0;

  const driftLabel = driftRegressed
    ? style("REGRESSED", `${ANSI.bold}${ANSI.red}`, useColor)
    : style("OK", ANSI.green, useColor);
  lines.push(
    `Latency drift: ${driftLabel} (${formatMs(baseMed)} -> ${formatMs(recentMed)}, ${driftRatio.toFixed(2)}x, ${formatSignedMs(driftDelta)})`
  );

  const rawSlowest = own(driftObj, "slowestInvariants");
  const rawSlowestLen = safeIsArray(rawSlowest) ? safeLength(rawSlowest, MAX_INVARIANT_ARRAY_SCAN) : 0;
  if (safeIsArray(rawSlowest) && rawSlowestLen > 0) {
    const slowestLines: string[] = [];
    for (let i = 0; i < rawSlowestLen && slowestLines.length < MAX_SLOWEST_INVARIANTS; i++) {
      let item: unknown;
      try {
        item = rawSlowest[i];
      } catch {
        continue;
      }
      if (!isRecord(item) || isHoldoutResult(item)) continue;
      const id = sanitizeSingleLine(safeString(own(item, "id")), MAX_ID_CHARS);
      if (!id) continue;
      const b = finiteNonNeg(own(item, "baselineMedianMs"), 0);
      const r = finiteNonNeg(own(item, "recentMedianMs"), 0);
      const ratRaw = own(item, "ratio");
      const rat = typeof ratRaw === "number" && Number.isFinite(ratRaw) ? ratRaw : 1;
      slowestLines.push(`  - ${id}: ${formatMs(b)} -> ${formatMs(r)} (${rat.toFixed(2)}x)`);
    }
    if (slowestLines.length > 0) {
      lines.push("Slowest drifting invariants:");
      lines.push(...slowestLines);
    }
  }

  const rawHotspots = own(safeReport, "hotspots");
  const hotspotLines: string[] = [];
  if (safeIsArray(rawHotspots)) {
    const rawHotspotsLen = safeLength(rawHotspots, MAX_INVARIANT_ARRAY_SCAN);
    for (let i = 0; i < rawHotspotsLen && hotspotLines.length < MAX_PRETTY_HOTSPOTS; i++) {
      let item: unknown;
      try {
        item = rawHotspots[i];
      } catch {
        continue;
      }
      if (!isRecord(item) || isHoldoutResult(item)) continue;
      const id = sanitizeSingleLine(safeString(own(item, "id")), MAX_ID_CHARS);
      if (!id) continue;
      const runs = finiteNonNegInt(own(item, "runs"), 0);
      const failures = finiteNonNegInt(own(item, "failures"), 0);
      const failRate = clamp01(own(item, "failRate"));
      const flips = finiteNonNegInt(own(item, "flips"), 0);
      const lastStatus = sanitizeSingleLine(safeString(own(item, "lastStatus")) || "unknown", 16);
      const avgDurationMs = finiteNonNeg(own(item, "avgDurationMs"), 0);
      const tag = flips > 0
        ? style("FLAKY", `${ANSI.bold}${ANSI.yellow}`, useColor)
        : style("CHRONIC", `${ANSI.bold}${ANSI.red}`, useColor);
      hotspotLines.push(
        `  - [${tag}] ${id}: fail ${failures}/${runs} (${formatPct(failRate)}), flips ${flips}, last ${lastStatus}, avg ${formatMs(avgDurationMs)}`
      );
    }
  }

  if (hotspotLines.length === 0) {
    lines.push("Hotspots: none (all visible invariants stable)");
  } else {
    lines.push(`Hotspots (${hotspotLines.length}):`);
    lines.push(...hotspotLines);
  }

  return lines.join("\n");
}
