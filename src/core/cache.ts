import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { splitCommand } from "./exec.js";
import { resolveWorkspace, writeTextFileAtomically } from "./store.js";
import type { Invariant, InvariantResult, OracleContext } from "./types.js";

export const REPLAY_CACHE_SCHEMA_VERSION = "1";
export const REPLAY_CACHE_FILENAME = "replay.json";

const IGNORED_DIRS = new Set([".git", "node_modules", ".vibecode", ".vibecode-vault"]);
const LIVE_URL_RE = /^(?:https?|wss?):\/\//i;

export interface ReplayCacheEntry {
  key: string;
  invariantId: string;
  targetFingerprint: string;
  result: InvariantResult;
  cachedAt: string;
  lastUsedAt: string;
}

export interface ReplayCacheStore {
  schemaVersion: string;
  entries: Record<string, ReplayCacheEntry>;
}

interface HashedFileRecord {
  path: string;
  size: number;
  sha256: string;
}

function canonicalSerialize(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return "null";
  }

  const obj = value as object;
  if (seen.has(obj)) {
    return JSON.stringify("[Circular]");
  }

  if (obj instanceof Date) {
    return JSON.stringify(obj.toISOString());
  }
  if (obj instanceof RegExp) {
    return JSON.stringify(obj.toString());
  }
  if (Buffer.isBuffer(obj)) {
    return JSON.stringify(`buffer:${obj.toString("hex")}`);
  }
  if (ArrayBuffer.isView(obj)) {
    const view = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
    return JSON.stringify(`bytes:${Buffer.from(view).toString("hex")}`);
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const items = obj.map((item) => canonicalSerialize(item, seen));
      return `[${items.join(",")}]`;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const val = record[key];
      if (val === undefined || typeof val === "function" || typeof val === "symbol") {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${canonicalSerialize(val, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Deterministic SHA-256 hex digest over canonical key-sorted JSON.
 */
export function stableHash(value: unknown): string {
  const canonical = canonicalSerialize(value, new Set<object>());
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function normalizeRelPath(baseDir: string, fullPath: string): string {
  const rel = path.relative(baseDir, fullPath);
  return rel.split(path.sep).join("/");
}

function hashSingleFile(fullPath: string, labelPath: string): HashedFileRecord | null {
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(fullPath);
    const sha256 = crypto.createHash("sha256").update(content).digest("hex");
    return {
      path: labelPath,
      size: stat.size,
      sha256
    };
  } catch {
    return null;
  }
}

function collectDirectoryFiles(
  rootDir: string,
  baseForLabels: string,
  visitedPaths: Set<string>,
  out: HashedFileRecord[]
): void {
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const canonicalPath = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
        if (visitedPaths.has(canonicalPath)) continue;
        visitedPaths.add(canonicalPath);
        const record = hashSingleFile(fullPath, normalizeRelPath(baseForLabels, fullPath));
        if (record) out.push(record);
      }
    }
  }
}

function collectTargetPath(
  candidatePath: string,
  baseForLabels: string,
  visitedPaths: Set<string>,
  out: HashedFileRecord[]
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidatePath);
  } catch {
    return;
  }

  if (stat.isDirectory()) {
    collectDirectoryFiles(candidatePath, baseForLabels, visitedPaths, out);
  } else if (stat.isFile()) {
    const canonicalPath = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
    if (visitedPaths.has(canonicalPath)) return;
    visitedPaths.add(canonicalPath);
    const record = hashSingleFile(candidatePath, normalizeRelPath(baseForLabels, candidatePath));
    if (record) out.push(record);
  }
}

function fingerprintStorageState(storageState: string | undefined, cwd: string): unknown {
  if (!storageState) return null;
  const resolved = path.resolve(cwd, storageState);
  try {
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      const content = fs.readFileSync(resolved);
      const sha256 = crypto.createHash("sha256").update(content).digest("hex");
      return {
        path: storageState,
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256
      };
    }
  } catch {
    // Fall through to missing metadata.
  }
  return {
    path: storageState,
    exists: false
  };
}

/**
 * Computes a deterministic SHA-256 fingerprint for a local target and context.
 * Returns `null` for live HTTP/HTTPS URLs so remote targets are never cached.
 */
export function computeTargetFingerprint(
  target: string | undefined,
  cwd = process.cwd(),
  ctx?: Pick<OracleContext, "headers" | "storageState" | "strict" | "wcagLevel">
): string | null {
  const trimmed = String(target ?? "").trim();
  if (!trimmed || LIVE_URL_RE.test(trimmed)) {
    return null;
  }

  const resolvedCwd = path.resolve(cwd);
  const tokens = splitCommand(trimmed);
  const visitedPaths = new Set<string>();
  const files: HashedFileRecord[] = [];

  // Check if target is directly a local file or directory path.
  const directPath = path.resolve(resolvedCwd, trimmed);
  let directStat: fs.Stats | null = null;
  try {
    directStat = fs.statSync(directPath);
  } catch {
    directStat = null;
  }

  if (directStat?.isFile()) {
    collectTargetPath(directPath, resolvedCwd, visitedPaths, files);
  } else if (directStat?.isDirectory()) {
    collectTargetPath(directPath, directPath, visitedPaths, files);
  } else {
    // Local CLI command: hash any path tokens plus workspace files.
    for (const token of tokens) {
      if (!token || LIVE_URL_RE.test(token)) continue;
      const candidates: string[] = [token];
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0 && eqIdx < token.length - 1) {
        candidates.push(token.slice(eqIdx + 1));
      }
      for (const candidate of candidates) {
        const resolved = path.resolve(resolvedCwd, candidate);
        if (fs.existsSync(resolved)) {
          collectTargetPath(resolved, resolvedCwd, visitedPaths, files);
        }
      }
    }

    if (fs.existsSync(resolvedCwd)) {
      collectTargetPath(resolvedCwd, resolvedCwd, visitedPaths, files);
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return stableHash({
    target: trimmed,
    tokens,
    files,
    headers: ctx?.headers ?? null,
    storageState: fingerprintStorageState(ctx?.storageState, resolvedCwd),
    strict: Boolean(ctx?.strict),
    ...(ctx?.wcagLevel !== undefined ? { wcagLevel: ctx.wcagLevel } : {})
  });
}

/**
 * Computes a deterministic SHA-256 cache key for an invariant + target fingerprint.
 */
export function computeInvariantCacheKey(
  invariant: Invariant,
  targetFingerprint: string,
  strict: boolean
): string {
  return stableHash({
    formatVersion: REPLAY_CACHE_SCHEMA_VERSION,
    invariant,
    targetFingerprint,
    strict: Boolean(strict)
  });
}

function emptyStore(): ReplayCacheStore {
  return {
    schemaVersion: REPLAY_CACHE_SCHEMA_VERSION,
    entries: {}
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidCacheEntry(value: unknown): value is ReplayCacheEntry {
  if (!isPlainRecord(value)) return false;
  if (
    typeof value.key !== "string" ||
    typeof value.invariantId !== "string" ||
    typeof value.targetFingerprint !== "string" ||
    typeof value.cachedAt !== "string" ||
    typeof value.lastUsedAt !== "string"
  ) {
    return false;
  }
  if (!isPlainRecord(value.result)) return false;
  if (typeof value.result.id !== "string" || typeof value.result.status !== "string") {
    return false;
  }
  return true;
}

/**
 * Loads `.vibecode/cache/replay.json`. Recovers gracefully with an empty store
 * if the file is missing, unreadable, malformed, or has an incompatible schema.
 */
export function loadReplayCache(workspaceDir: string): ReplayCacheStore {
  const { cacheDir } = resolveWorkspace(workspaceDir);
  const filePath = path.join(cacheDir, REPLAY_CACHE_FILENAME);
  if (!fs.existsSync(filePath)) {
    return emptyStore();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return emptyStore();
  }

  if (!isPlainRecord(parsed)) {
    return emptyStore();
  }
  if (parsed.schemaVersion !== REPLAY_CACHE_SCHEMA_VERSION) {
    return emptyStore();
  }
  if (!isPlainRecord(parsed.entries)) {
    return emptyStore();
  }

  const entries: Record<string, ReplayCacheEntry> = {};
  for (const [key, rawEntry] of Object.entries(parsed.entries)) {
    if (isValidCacheEntry(rawEntry) && rawEntry.key === key) {
      entries[key] = rawEntry;
    }
  }

  return {
    schemaVersion: REPLAY_CACHE_SCHEMA_VERSION,
    entries
  };
}

function parseTimestamp(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Evicts oldest `lastUsedAt` entries above `maxEntries` and atomically writes
 * `.vibecode/cache/replay.json` via `.tmp` + rename.
 */
export function saveReplayCache(
  workspaceDir: string,
  store: ReplayCacheStore,
  maxEntries = 500
): string {
  const { cacheDir } = resolveWorkspace(workspaceDir);
  const filePath = path.join(cacheDir, REPLAY_CACHE_FILENAME);

  const cap = Math.max(0, Math.floor(maxEntries));
  const keys = Object.keys(store.entries);
  if (keys.length > cap) {
    const sorted = keys
      .map((key) => store.entries[key])
      .sort((a, b) => {
        const usedDiff = parseTimestamp(a.lastUsedAt) - parseTimestamp(b.lastUsedAt);
        if (usedDiff !== 0) return usedDiff;
        const createdDiff = parseTimestamp(a.cachedAt) - parseTimestamp(b.cachedAt);
        if (createdDiff !== 0) return createdDiff;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
    const toRemove = sorted.length - cap;
    for (let i = 0; i < toRemove; i++) {
      delete store.entries[sorted[i].key];
    }
  }

  const payload: ReplayCacheStore = {
    schemaVersion: REPLAY_CACHE_SCHEMA_VERSION,
    entries: store.entries
  };

  return writeTextFileAtomically(filePath, JSON.stringify(payload, null, 2) + "\n");
}

/**
 * Looks up a cached passing result for `invariant` under `ctx`.
 * Never returns cached hits for holdout invariants, non-passing results, or live URLs.
 */
export function lookupCachedResult(
  store: ReplayCacheStore,
  invariant: Invariant,
  ctx: OracleContext
): InvariantResult | null {
  if (invariant.holdout === true) {
    return null;
  }

  const targetFingerprint = computeTargetFingerprint(
    ctx.target,
    ctx.cwd ?? process.cwd(),
    {
      headers: ctx.headers,
      storageState: ctx.storageState,
      strict: ctx.strict,
      wcagLevel: ctx.wcagLevel
    }
  );
  if (targetFingerprint === null) {
    return null;
  }

  const key = computeInvariantCacheKey(invariant, targetFingerprint, Boolean(ctx.strict));
  const entry = store.entries[key];
  if (!entry || entry.result.status !== "pass") {
    return null;
  }

  entry.lastUsedAt = new Date().toISOString();

  const cloned = structuredClone(entry.result);
  return {
    ...cloned,
    metrics: {
      ...(cloned.metrics ?? {}),
      cached: true
    },
    durationMs: 0
  };
}

/**
 * Stores a passing non-holdout result for a cacheable local target.
 */
export function storeCachedResult(
  store: ReplayCacheStore,
  invariant: Invariant,
  ctx: OracleContext,
  result: InvariantResult
): boolean {
  if (invariant.holdout === true) {
    return false;
  }
  if (result.status !== "pass") {
    return false;
  }

  const targetFingerprint = computeTargetFingerprint(
    ctx.target,
    ctx.cwd ?? process.cwd(),
    {
      headers: ctx.headers,
      storageState: ctx.storageState,
      strict: ctx.strict,
      wcagLevel: ctx.wcagLevel
    }
  );
  if (targetFingerprint === null) {
    return false;
  }

  const key = computeInvariantCacheKey(invariant, targetFingerprint, Boolean(ctx.strict));
  const now = new Date().toISOString();
  store.entries[key] = {
    key,
    invariantId: invariant.id,
    targetFingerprint,
    result: structuredClone(result),
    cachedAt: now,
    lastUsedAt: now
  };
  return true;
}
