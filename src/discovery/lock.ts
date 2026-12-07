/**
 * One-Command Refactor Safety Lock engine for vibecode-anything.
 *
 * Snapshots a working application's executable behavior into `.vibecode/contract.json`,
 * `.vibecode/SPEC.md`, external vault holdouts, and `.vibecode/lock.json` before
 * refactoring, dependency upgrades, or stack migrations — providing cryptographic
 * contract-tamper detection and workspace source-drift tracking with zero runtime deps.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { splitCommand } from "../core/exec.js";
import { validateHttpUrlNoSsrf } from "../core/net-security.js";
import { VALID_DOMAINS, VALID_SLICE_STATUSES, makeDefaultContract } from "../core/schema.js";
import {
  ANSI,
  FORBIDDEN_OBJECT_KEYS,
  STRICT_CONTROL_CHARS_RE,
  hasCrossPlatformPathEscape,
  isInsideVaultDirectory,
  isPathWithinDir,
  isRecordSafe,
  isSecretRelativePath,
  redactSensitiveText,
  styleAnsi
} from "../core/security.js";
import { deriveDefaultSlices } from "../core/slices.js";
import { writeSpecFile } from "../core/spec-writer.js";
import {
  CONTRACT_FILE,
  SPEC_FILE,
  readContract,
  readHoldouts,
  resolveWorkspace,
  writeContract,
  writeLastReport
} from "../core/store.js";
import { detectDomain, ingest } from "../ingestors/index.js";
import { isSensitiveHeader } from "../ingestors/trace.js";
import { verifyContract } from "../oracles/index.js";
import type {
  ApiEndpointOption,
  ContractSlice,
  Domain,
  GateStatus,
  HttpWorkflowInput,
  IngestDeps,
  IngestDomain,
  IngestOptions,
  Invariant,
  OracleContext,
  ParityReport,
  ProbeSpec,
  VerifyDeps,
  WebFlowOption,
  WebRouteOption
} from "../core/types.js";

export const LOCK_FILE = path.join(".vibecode", "lock.json");

export type LockBaselineGate = GateStatus | "unverified";

export interface LockDiscoverHint {
  domain?: IngestDomain;
  source?: string;
  target?: string;
  name?: string;
  entryFiles?: string[];
}

export interface LockManifest {
  schemaVersion: "1.0.0";
  lockedAt: string;
  name: string;
  domain: Domain;
  source: string;
  target?: string;
  contractSha256: string;
  canonicalContractSha256?: string;
  visibleInvariants: number;
  holdoutInvariants: number;
  baselineVerified: boolean;
  baselineGate: LockBaselineGate;
  baselineHardParity: number | null;
  baselineSoftParity: number | null;
  sourceFingerprint: string;
  fingerprintedFiles: string[];
  verifyCommand: string;
}

export interface LockProjectOptions {
  cwd?: string;
  source?: string;
  sourceArgv?: string[];
  domain?: IngestDomain | string;
  target?: string;
  targetArgv?: string[];
  name?: string;
  force?: boolean;
  strict?: boolean;
  noSpec?: boolean;
  noVerify?: boolean;
  noDefaultProbes?: boolean;
  allowDegraded?: boolean;
  device?: string;
  probes?: Array<string | string[] | ProbeSpec> | string | ProbeSpec;
  holdoutProbes?: Array<string | string[] | ProbeSpec> | string | ProbeSpec;
  routes?: Array<string | WebRouteOption>;
  flow?: WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | null;
  endpoints?: Array<string | ApiEndpointOption> | null;
  baseUrl?: string;
  headers?: Record<string, string>;
  storageState?: string;
  fsDiff?: boolean;
  crawlDepth?: number;
  holdoutRoutes?: string[];
  env?: Record<string, string>;
  slices?: ContractSlice[] | boolean;
  discoverHint?: LockDiscoverHint;
}

export interface LockDeps extends VerifyDeps {
  ingestDeps?: IngestDeps;
  fetchJson?: IngestDeps["fetchJson"];
  tmpDir?: string;
  timeoutMs?: number;
}

export interface LockProjectResult {
  ok: boolean;
  manifest: LockManifest;
  contractPath: string;
  lockPath?: string;
  specPath?: string;
  baselineReport?: ParityReport;
  warnings: string[];
  nextSteps: string[];
}

export interface LockCheckResult {
  exists: boolean;
  valid: boolean;
  contractTampered: boolean;
  sourceChanged: boolean;
  currentContractSha256?: string;
  lockedContractSha256?: string;
  currentSourceFingerprint?: string;
  lockedSourceFingerprint?: string;
  manifest?: LockManifest;
  issues: string[];
}

export interface FormatPrettyLockOptions {
  color?: boolean;
}

const MAX_FINGERPRINT_FILES = 25;
const MAX_FINGERPRINT_FILE_BYTES = 1024 * 1024;
const MAX_LOCK_FILE_BYTES = 1024 * 1024;
const MAX_LOCK_FINGERPRINTED_ENTRIES = 100;
const MAX_LOCK_NAME_LENGTH = 256;
const MAX_LOCK_COMMAND_LENGTH = 4096;
const MAX_LOCK_PATH_LENGTH = 512;
const MAX_LOCK_DATE_LENGTH = 64;
const MAX_CANONICAL_CONTRACT_BYTES = 16 * 1024 * 1024;
const MAX_CANONICAL_JSON_DEPTH = 64;
const MAX_SLICE_NOTES_LENGTH = 4096;
const MAX_EXPORT_WALK_DEPTH = 6;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const DANGEROUS_KEYS = FORBIDDEN_OBJECT_KEYS;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_NON_WS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;
const WINDOWS_DRIVE_ANY_RE = /^[A-Za-z]:/;
const SHELL_UNSAFE_BIN_PATH_RE = /[\x00-\x1f\x7f$`;&|<>()'"\\!%^*?~#{}[\]]/;
const SAFE_BIN_NAME_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const MUTABLE_SLICE_FIELDS = new Set(["status", "lastVerifiedAt", "lastScore", "notes"]);
const ALLOWED_SLICE_FIELDS = new Set([
  "id",
  "title",
  "description",
  "invariantIds",
  "dependsOn",
  "status",
  "lastVerifiedAt",
  "lastScore",
  "notes"
]);

const STANDARD_MANIFEST_FILES = ["package.json", "tsconfig.json", "pyproject.toml", "Cargo.toml", "go.mod", "Makefile"] as const;
const COMMON_ENTRY_FILES = [
  "src/index.ts", "src/index.mts", "src/index.js", "src/index.mjs", "src/index.cjs",
  "src/main.ts", "src/main.js", "src/cli.ts", "src/cli.js",
  "index.ts", "index.js", "index.mjs", "index.cjs",
  "main.py", "app.py", "src/main.rs", "src/lib.rs", "main.go"
] as const;
const IGNORED_PATH_SEGMENTS = new Set([".git", "node_modules", ".vibecode", ".vibecode-vault"]);
const INTERPRETER_TOKENS = new Set([
  "node", "node.exe", "python", "python3", "py", "tsx", "ts-node", "npx", "npm", "pnpm", "yarn",
  "deno", "bun", "ruby", "perl", "bash", "sh", "zsh", "pwsh", "powershell", "cmd", "cmd.exe", "php", "java", "go", "cargo"
]);
const API_SPEC_LOCK_DOMAINS = new Set([
  "api",
  "postman",
  "curl",
  "graphql",
  "http-file",
  "insomnia",
  "bruno",
  "asyncapi",
  "proto",
  "openrpc"
]);
const VALID_BASELINE_GATES = new Set<LockBaselineGate>(["pass", "pass_with_warnings", "fail", "incomplete", "unverified"]);
const SENSITIVE_META_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api[-_]?key|apikey|secret|client[-_]?secret|password|passwd|token|jwt|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|auth|sig|signature|private[-_]?key|session[-_]?id)$/i;

const isRecord = isRecordSafe;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixRelative(rootReal: string, targetReal: string): string {
  return path.relative(rootReal, targetReal).replace(/\\/g, "/");
}

function resolveCanonicalDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

interface PathInspection {
  exists: boolean;
  isSymlink: boolean;
  isFile: boolean;
  isDirectory: boolean;
  size: number;
}

function inspectPathNoFollow(filePath: string): PathInspection {
  try {
    const lstat = fs.lstatSync(filePath);
    return {
      exists: true,
      isSymlink: lstat.isSymbolicLink(),
      isFile: lstat.isFile(),
      isDirectory: lstat.isDirectory(),
      size: lstat.size
    };
  } catch {
    return { exists: false, isSymlink: false, isFile: false, isDirectory: false, size: 0 };
  }
}

function inspectVibecodeDirSafety(rootDir: string, rootReal: string): string | null {
  const vibecodeDir = path.join(rootDir, ".vibecode");
  const info = inspectPathNoFollow(vibecodeDir);
  if (!info.exists) return null;
  if (info.isSymlink) return "Refusing to operate on symlinked .vibecode directory.";
  if (!info.isDirectory) return "Invalid .vibecode path: expected a directory.";
  try {
    if (!isPathWithinDir(fs.realpathSync(vibecodeDir), rootReal)) {
      return "Refusing to operate on .vibecode directory resolving outside workspace root.";
    }
  } catch {
    return "Failed to resolve .vibecode directory.";
  }
  return null;
}

function isSecretOrExcludedRelativePath(posixRel: string): boolean {
  if (!posixRel || posixRel === "." || posixRel.startsWith("/") || posixRel.startsWith("..")) return true;
  if (posixRel.split("/").some((s) => !s || s === "." || s === "..")) return true;
  return isSecretRelativePath(posixRel, { allowEnvExample: false, ignoredSegments: IGNORED_PATH_SEGMENTS });
}

const style = styleAnsi;

export function resolveLockPath(cwd = process.cwd()): string {
  return path.join(path.resolve(cwd), LOCK_FILE);
}

export function computeFileSha256(filePath: string): string {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) {
    throw new VibecodeError("CONFIG_INVALID", "Invalid file path for SHA-256 computation.");
  }
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new VibecodeError("NOT_FOUND", `File not found for SHA-256 computation: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new VibecodeError("CONFIG_INVALID", `Expected regular file for SHA-256 computation: ${filePath}`);
  }
  const buf = fs.readFileSync(resolved);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function stableJsonStringify(value: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (depth > MAX_CANONICAL_JSON_DEPTH) {
    throw new Error("Canonical JSON depth limit exceeded.");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (seen.has(value)) {
    throw new Error("Circular reference in canonical JSON.");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? "null" : stableJsonStringify(item, depth + 1, seen))).join(",")}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort(compareAscii);
    const parts: string[] = [];
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const val = rec[key];
      if (val === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableJsonStringify(val, depth + 1, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function isValidSliceNotes(notes: unknown): boolean {
  if (notes === undefined) return true;
  if (typeof notes !== "string" || notes.length > MAX_SLICE_NOTES_LENGTH) return false;
  if (CONTROL_CHAR_NON_WS_RE.test(notes)) return false;
  return redactSensitiveText(notes) === notes;
}

function isValidSliceVerifiedAt(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_LOCK_DATE_LENGTH &&
    !CONTROL_CHAR_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function inspectCanonicalContract(contractPath: string): { sha256: string; hasValidSlices: boolean } | null {
  if (typeof contractPath !== "string" || !contractPath || contractPath.includes("\0")) return null;
  let parsed: unknown;
  try {
    const resolved = path.resolve(contractPath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_CANONICAL_CONTRACT_BYTES) return null;
    parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const canonical = Object.create(null) as Record<string, unknown>;
  let hasValidSlices = false;
  let hasDangerousTopKey = false;
  for (const key of Object.keys(parsed)) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
    if (DANGEROUS_KEYS.has(key)) {
      hasDangerousTopKey = true;
    }
    if (key === "slices" && Array.isArray(parsed.slices)) {
      let slicesValid = parsed.slices.length > 0;
      canonical.slices = parsed.slices.map((entry) => {
        if (!isRecord(entry)) {
          slicesValid = false;
          return entry;
        }
        const id = getOwn(entry, "id");
        const title = getOwn(entry, "title");
        const invariantIds = getOwn(entry, "invariantIds");
        const status = getOwn(entry, "status");
        const lastVerifiedAt = getOwn(entry, "lastVerifiedAt");
        const lastScore = getOwn(entry, "lastScore");
        const notes = getOwn(entry, "notes");
        if (
          typeof id !== "string" ||
          !id.trim() ||
          typeof title !== "string" ||
          !title.trim() ||
          !Array.isArray(invariantIds) ||
          (status !== undefined && (typeof status !== "string" || !VALID_SLICE_STATUSES.has(status))) ||
          !isValidSliceVerifiedAt(lastVerifiedAt) ||
          (lastScore !== undefined &&
            (typeof lastScore !== "number" || !Number.isFinite(lastScore) || lastScore < 0 || lastScore > 1)) ||
          !isValidSliceNotes(notes)
        ) {
          slicesValid = false;
        }
        const cleaned = Object.create(null) as Record<string, unknown>;
        for (const sk of Object.keys(entry)) {
          if (!Object.prototype.hasOwnProperty.call(entry, sk)) continue;
          if (DANGEROUS_KEYS.has(sk) || !ALLOWED_SLICE_FIELDS.has(sk)) {
            slicesValid = false;
          }
          if (!MUTABLE_SLICE_FIELDS.has(sk)) {
            cleaned[sk] = entry[sk];
          }
        }
        return cleaned;
      });
      hasValidSlices = slicesValid;
    } else {
      canonical[key] = parsed[key];
    }
  }

  let serialized: string;
  try {
    serialized = stableJsonStringify(canonical);
  } catch {
    return null;
  }

  return {
    sha256: crypto.createHash("sha256").update(serialized, "utf8").digest("hex"),
    hasValidSlices: hasValidSlices && !hasDangerousTopKey
  };
}

/**
 * Computes a deterministic SHA-256 hash of `.vibecode/contract.json` after stripping
 * ONLY mutable slice progress fields (`status`, `lastVerifiedAt`, `lastScore`, `notes`)
 * from `slices[]`, preserving all contract invariants, thresholds, target metadata, and
 * immutable slice definitions verbatim.
 */
export function computeCanonicalContractSha256(contractPath: string): string | null {
  return inspectCanonicalContract(contractPath)?.sha256 ?? null;
}

export function redactLockValue(value: string): string {
  return redactSensitiveText(value);
}

function readPackageJsonSafe(rootDir: string, rootReal: string): Record<string, unknown> | null {
  const safePkg = resolveSafeWorkspaceFile(rootDir, rootReal, "package.json", MAX_FINGERPRINT_FILE_BYTES);
  if (!safePkg) return null;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(safePkg.realPath, "utf8"));
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

function extractExportTargetPaths(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_EXPORT_WALK_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && !trimmed.includes("*")) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractExportTargetPaths(item, out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    const prioritizedKeys = ["import", "default", "node", "require", "module"];
    const visited = new Set<string>();
    for (const key of prioritizedKeys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        visited.add(key);
        extractExportTargetPaths(value[key], out, depth + 1);
      }
    }
    for (const [key, entry] of Object.entries(value)) {
      if (visited.has(key) || key === "types" || DANGEROUS_KEYS.has(key)) continue;
      extractExportTargetPaths(entry, out, depth + 1);
    }
    if (Object.prototype.hasOwnProperty.call(value, "types")) {
      extractExportTargetPaths(value.types, out, depth + 1);
    }
  }
}

function collectPackageEntryCandidates(pkg: Record<string, unknown> | null): {
  bins: string[];
  entries: string[];
} {
  const bins: string[] = [];
  const entries: string[] = [];
  if (!pkg) return { bins, entries };

  if (Object.prototype.hasOwnProperty.call(pkg, "bin")) {
    if (typeof pkg.bin === "string" && pkg.bin.trim()) {
      bins.push(pkg.bin.trim());
    } else if (isRecord(pkg.bin)) {
      for (const [binKey, val] of Object.entries(pkg.bin)) {
        if (DANGEROUS_KEYS.has(binKey) || !SAFE_BIN_NAME_RE.test(binKey)) continue;
        if (typeof val === "string" && val.trim()) bins.push(val.trim());
      }
    }
  }

  for (const field of ["main", "module"] as const) {
    if (!Object.prototype.hasOwnProperty.call(pkg, field)) continue;
    const v = pkg[field];
    if (typeof v === "string" && v.trim()) entries.push(v.trim());
  }

  if (Object.prototype.hasOwnProperty.call(pkg, "exports") && pkg.exports !== undefined) {
    extractExportTargetPaths(pkg.exports, entries);
  }

  return { bins, entries };
}

function resolveSafeWorkspaceFile(
  rootDir: string,
  rootReal: string,
  candidatePath: string,
  maxBytes?: number
): { posixRel: string; realPath: string } | null {
  if (typeof candidatePath !== "string" || hasCrossPlatformPathEscape(candidatePath)) return null;
  const trimmed = candidatePath.trim();
  if (!trimmed) return null;

  // Normalize Windows separators for relative paths so `src\\index.ts` and `..\\..\\` behave consistently across OSes.
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  const normalizedInput = !isWinAbs && !path.isAbsolute(trimmed) ? trimmed.replace(/\\/g, "/") : trimmed;
  const absCandidate = path.resolve(rootDir, normalizedInput);
  let lstat: fs.Stats;
  let realPath: string;
  let stat: fs.Stats;
  try {
    lstat = fs.lstatSync(absCandidate);
    realPath = fs.realpathSync(absCandidate);
    if (!isPathWithinDir(realPath, rootReal) || isInsideVaultDirectory(absCandidate) || isInsideVaultDirectory(realPath)) {
      return null;
    }
    stat = lstat.isSymbolicLink() ? fs.statSync(realPath) : lstat;
  } catch {
    return null;
  }

  if (!stat.isFile() || (typeof maxBytes === "number" && stat.size > maxBytes)) return null;
  const posixRel = toPosixRelative(rootReal, realPath);
  if (isSecretOrExcludedRelativePath(posixRel)) return null;
  return { posixRel, realPath };
}

function resolveSafeExternalSourceFile(
  candidatePath: string,
  maxBytes?: number
): { label: string; realPath: string } | null {
  if (typeof candidatePath !== "string" || STRICT_CONTROL_CHARS_RE.test(candidatePath)) return null;
  const trimmed = candidatePath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  if (trimmed.replace(/\\/g, "/").split("/").includes("..")) return null;
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync(trimmed);
    if (isInsideVaultDirectory(trimmed) || isInsideVaultDirectory(realPath)) return null;
    stat = fs.statSync(realPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || (typeof maxBytes === "number" && stat.size > maxBytes)) return null;
  const baseName = path.basename(realPath);
  if (!baseName || isSecretOrExcludedRelativePath(baseName)) return null;
  const pathHash = crypto.createHash("sha256").update(process.platform === "win32" ? realPath.toLowerCase() : realPath, "utf8").digest("hex").slice(0, 8);
  return { label: `external/${pathHash}-${baseName}`, realPath };
}

export function computeWorkspaceFingerprint(
  cwd: string,
  extraFiles: string[] = [],
  options: { allowExternalFiles?: boolean; fallbackRef?: string } = {}
): { sha256: string; files: string[] } {
  const rootDir = path.resolve(cwd);
  const rootReal = resolveCanonicalDir(rootDir);
  const selected = new Map<string, string>();

  const tryAdd = (candidate: string, allowExternal = false): void => {
    if (selected.size >= MAX_FINGERPRINT_FILES) return;
    const resolved = resolveSafeWorkspaceFile(rootDir, rootReal, candidate, MAX_FINGERPRINT_FILE_BYTES);
    if (resolved) {
      if (!selected.has(resolved.posixRel)) {
        selected.set(resolved.posixRel, resolved.realPath);
      }
      return;
    }
    if (allowExternal) {
      const ext = resolveSafeExternalSourceFile(candidate, MAX_FINGERPRINT_FILE_BYTES);
      if (ext && !selected.has(ext.label)) {
        selected.set(ext.label, ext.realPath);
      }
    }
  };

  for (const manifestFile of STANDARD_MANIFEST_FILES) {
    tryAdd(manifestFile);
  }

  for (const extra of extraFiles) {
    if (typeof extra === "string") tryAdd(extra, options.allowExternalFiles === true);
  }

  const pkg = readPackageJsonSafe(rootDir, rootReal);
  const { bins, entries } = collectPackageEntryCandidates(pkg);
  for (const binFile of bins) tryAdd(binFile);
  for (const entryFile of entries) tryAdd(entryFile);
  for (const commonFile of COMMON_ENTRY_FILES) tryAdd(commonFile);

  const sortedFiles = [...selected.keys()].sort(compareAscii);
  const hash = crypto.createHash("sha256");
  const hashedFiles: string[] = [];
  for (const rel of sortedFiles) {
    const absPath = selected.get(rel);
    if (!absPath) continue;
    let buf: Buffer;
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size > MAX_FINGERPRINT_FILE_BYTES) continue;
      buf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    hashedFiles.push(rel);
    hash.update(`${rel}\0${buf.length}\0`, "utf8");
    hash.update(buf);
    hash.update("\n", "utf8");
  }

  if (hashedFiles.length === 0 && typeof options.fallbackRef === "string" && options.fallbackRef.length > 0) {
    hash.update(`source-ref\0${options.fallbackRef}\n`, "utf8");
  }

  return {
    sha256: hash.digest("hex"),
    files: hashedFiles
  };
}

function detectDomainWithCwd(
  rootDir: string,
  source: string,
  options: LockProjectOptions
): IngestDomain {
  const trimmed = source.trim();
  if (/^wss?:\/\//i.test(trimmed)) {
    return "stream";
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (Array.isArray(options.endpoints) && options.endpoints.length > 0) {
      return "api";
    }
    return "web";
  }
  const absCandidate = path.resolve(rootDir, trimmed);
  if (fs.existsSync(absCandidate)) {
    return detectDomain(absCandidate);
  }
  return detectDomain(trimmed);
}

function inferDefaultTarget(
  domain: IngestDomain | string,
  source: string,
  rootDir: string,
  baseUrl?: string
): string | undefined {
  const normalized = String(domain).trim().toLowerCase();
  const trimmedSource = source.trim();
  const trimmedBaseUrl = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : undefined;

  if (
    normalized === "cli" ||
    normalized === "script" ||
    normalized === "test" ||
    normalized === "android" ||
    normalized === "mcp"
  ) {
    return trimmedSource || undefined;
  }
  if (normalized === "repo") {
    return trimmedSource ? path.resolve(rootDir, trimmedSource) : rootDir;
  }
  if (normalized === "web" || normalized === "url") {
    if (/^https?:\/\//i.test(trimmedSource)) return trimmedSource;
    return trimmedBaseUrl;
  }
  if (normalized === "stream") {
    if (/^(?:https?|wss?):\/\//i.test(trimmedSource)) return trimmedSource;
    return trimmedBaseUrl;
  }
  if (API_SPEC_LOCK_DOMAINS.has(normalized)) {
    if (/^https?:\/\//i.test(trimmedSource)) return trimmedSource;
    return trimmedBaseUrl;
  }
  return undefined;
}

function formatNodeCommandForBin(posixRel: string): string | null {
  if (!posixRel || SHELL_UNSAFE_BIN_PATH_RE.test(posixRel)) return null;
  return /\s/.test(posixRel) ? `node "${posixRel}"` : `node ${posixRel}`;
}

function sanitizeProjectName(raw: string): string {
  const cleaned = redactLockValue(raw.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim()).slice(0, MAX_LOCK_NAME_LENGTH);
  return cleaned || "workspace";
}

function resolveProjectName(
  rootDir: string,
  options: LockProjectOptions,
  pkg: Record<string, unknown> | null
): string {
  if (typeof options.name === "string" && options.name.trim()) return sanitizeProjectName(options.name);
  if (typeof options.discoverHint?.name === "string" && options.discoverHint.name.trim()) {
    return sanitizeProjectName(options.discoverHint.name);
  }
  if (pkg && Object.prototype.hasOwnProperty.call(pkg, "name") && typeof pkg.name === "string" && pkg.name.trim()) {
    return sanitizeProjectName(pkg.name);
  }
  return sanitizeProjectName(path.basename(rootDir) || "workspace");
}

export function autoInferLockTarget(
  cwd: string,
  options: LockProjectOptions = {}
): { domain: IngestDomain; source: string; target?: string; name: string } {
  const rootDir = path.resolve(cwd);
  const rootReal = resolveCanonicalDir(rootDir);
  const pkg = readPackageJsonSafe(rootDir, rootReal);
  const name = resolveProjectName(rootDir, options, pkg);
  const explicitDomain =
    typeof options.domain === "string" && options.domain.trim()
      ? (options.domain.trim() as IngestDomain)
      : undefined;
  if (typeof options.source === "string" && options.source.includes("\0")) {
    throw new VibecodeError("CONFIG_INVALID", "Lock source must not contain NUL bytes.");
  }
  if (typeof options.target === "string" && options.target.includes("\0")) {
    throw new VibecodeError("CONFIG_INVALID", "Lock target must not contain NUL bytes.");
  }
  const explicitTarget =
    typeof options.target === "string" && options.target.trim() ? options.target.trim() : undefined;

  // 0. Explicit source provided by caller
  if (typeof options.source === "string" && options.source.trim()) {
    const source = options.source.trim();
    const domain = explicitDomain ?? detectDomainWithCwd(rootDir, source, options);
    const target = explicitTarget ?? inferDefaultTarget(domain, source, rootDir, options.baseUrl);
    return {
      domain,
      source,
      ...(target ? { target } : {}),
      name
    };
  }

  // 1. Discover hint provided by caller (e.g. from discoverProject())
  const hint = options.discoverHint;
  if (hint) {
    if (typeof hint.source === "string" && hint.source.trim() && !CONTROL_CHAR_RE.test(hint.source)) {
      const source = hint.source.trim();
      const domain = explicitDomain ?? hint.domain ?? detectDomainWithCwd(rootDir, source, options);
      const hintTarget =
        typeof hint.target === "string" && hint.target.trim() && !CONTROL_CHAR_RE.test(hint.target)
          ? hint.target.trim()
          : undefined;
      const target = explicitTarget ?? hintTarget ?? inferDefaultTarget(domain, source, rootDir, options.baseUrl);
      return {
        domain,
        source,
        ...(target ? { target } : {}),
        name
      };
    }
    if (
      typeof hint.target === "string" &&
      !CONTROL_CHAR_RE.test(hint.target) &&
      /^(?:https?|wss?):\/\//i.test(hint.target.trim())
    ) {
      const urlTarget = hint.target.trim();
      const domain: IngestDomain =
        explicitDomain ??
        hint.domain ??
        (/^wss?:\/\//i.test(urlTarget)
          ? "stream"
          : Array.isArray(options.endpoints) && options.endpoints.length > 0
            ? "api"
            : "web");
      return {
        domain,
        source: urlTarget,
        target: explicitTarget ?? urlTarget,
        name
      };
    }
  }

  // 2. Inspect package.json bin / main / exports and common repo entrypoints
  const { bins, entries } = collectPackageEntryCandidates(pkg);

  if (!explicitDomain || explicitDomain === "cli" || explicitDomain === "script") {
    for (const binCandidate of bins) {
      const resolved = resolveSafeWorkspaceFile(rootDir, rootReal, binCandidate);
      if (resolved) {
        const command = formatNodeCommandForBin(resolved.posixRel);
        if (!command) continue;
        return {
          domain: explicitDomain ?? "cli",
          source: command,
          target: explicitTarget ?? command,
          name
        };
      }
    }
  }

  if (!explicitDomain || explicitDomain === "repo") {
    const repoCandidates = [
      ...entries,
      "src/index.ts",
      "src/index.mts",
      "src/index.js",
      "src/index.mjs",
      "src/index.cjs",
      "index.ts",
      "index.js",
      "index.mjs",
      "index.cjs"
    ];
    for (const entryCandidate of repoCandidates) {
      const resolved = resolveSafeWorkspaceFile(rootDir, rootReal, entryCandidate);
      if (resolved) {
        return {
          domain: "repo",
          source: rootDir,
          target: explicitTarget ?? rootDir,
          name
        };
      }
    }
  }

  // 3. Explicit HTTP(S) or WS(S) target URL
  if (explicitTarget && /^(?:https?|wss?):\/\//i.test(explicitTarget)) {
    const domain: IngestDomain =
      explicitDomain ??
      (/^wss?:\/\//i.test(explicitTarget)
        ? "stream"
        : Array.isArray(options.endpoints) && options.endpoints.length > 0
          ? "api"
          : "web");
    return {
      domain,
      source: explicitTarget,
      target: explicitTarget,
      name
    };
  }

  throw new VibecodeError(
    "TARGET_MISSING",
    "Could not auto-infer an executable lock target in this workspace. Pass --source \"<command|url|dir|spec>\" or --target \"http://...\" to lock behavior.",
    {
      fallbackHint:
        'Examples: vibecode-anything lock --source "node dist/cli.js" | vibecode-anything lock --source . --domain repo | vibecode-anything lock --target http://localhost:3000'
    }
  );
}

function sanitizeInvariantForLock(inv: Invariant): Invariant {
  const next: Invariant = { ...inv };
  if (typeof next.description === "string") {
    next.description = redactLockValue(next.description);
  }
  if (isRecord(next.input)) {
    const cleanInput: Record<string, unknown> = { ...next.input };
    if (typeof cleanInput.url === "string") {
      cleanInput.url = redactLockValue(cleanInput.url);
    }
    if (typeof cleanInput.path === "string") {
      cleanInput.path = redactLockValue(cleanInput.path);
    }
    if (isRecord(cleanInput.headers)) {
      const cleanHeaders: Record<string, unknown> = {};
      for (const [hk, hv] of Object.entries(cleanInput.headers)) {
        if (DANGEROUS_KEYS.has(hk) || isSensitiveHeader(hk) || SENSITIVE_META_KEY_RE.test(hk)) continue;
        cleanHeaders[hk] = typeof hv === "string" ? redactLockValue(hv) : hv;
      }
      cleanInput.headers = cleanHeaders;
    }
    if (isRecord(cleanInput.query)) {
      const cleanQuery: Record<string, unknown> = {};
      for (const [qk, qv] of Object.entries(cleanInput.query)) {
        if (DANGEROUS_KEYS.has(qk) || SENSITIVE_META_KEY_RE.test(qk)) continue;
        cleanQuery[qk] = typeof qv === "string" ? redactLockValue(qv) : qv;
      }
      if (Object.keys(cleanQuery).length > 0) {
        cleanInput.query = cleanQuery;
      } else {
        delete cleanInput.query;
      }
    }
    next.input = cleanInput as Invariant["input"];
  }
  return next;
}

function sanitizeSliceForLock(slice: ContractSlice): ContractSlice {
  const cleanNotes =
    typeof slice.notes === "string"
      ? redactLockValue(slice.notes).slice(0, MAX_SLICE_NOTES_LENGTH)
      : undefined;
  return {
    id: slice.id,
    title: redactLockValue(slice.title),
    invariantIds: Array.isArray(slice.invariantIds) ? [...slice.invariantIds] : [],
    status: slice.status,
    ...(typeof slice.description === "string" ? { description: redactLockValue(slice.description) } : {}),
    ...(Array.isArray(slice.dependsOn) ? { dependsOn: [...slice.dependsOn] } : {}),
    ...(typeof slice.lastVerifiedAt === "string" ? { lastVerifiedAt: slice.lastVerifiedAt } : {}),
    ...(typeof slice.lastScore === "number" ? { lastScore: slice.lastScore } : {}),
    ...(cleanNotes !== undefined ? { notes: cleanNotes } : {})
  };
}

function sanitizeSourceMetaValue(value: unknown, depth: number): unknown {
  if (depth > 5) return "[REDACTED]";
  if (typeof value === "string") return redactLockValue(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeSourceMetaValue(item, depth + 1));
  if (isRecord(value)) return sanitizeSourceMeta(value, depth + 1);
  return value;
}

function sanitizeSourceMeta(meta: Record<string, unknown> | undefined, depth = 0): Record<string, unknown> {
  if (!isRecord(meta) || depth > 5) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (DANGEROUS_KEYS.has(key) || value === undefined) continue;
    if (SENSITIVE_META_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = sanitizeSourceMetaValue(value, depth);
  }
  return out;
}

function collectCommandFileCandidates(command: string | undefined): string[] {
  if (!command || /^(?:https?|wss?):\/\//i.test(command.trim())) return [];
  const out: string[] = [];
  for (const token of splitCommand(command)) {
    if (!token || token.startsWith("-")) continue;
    if (/^(?:https?|wss?):\/\//i.test(token)) continue;
    if (INTERPRETER_TOKENS.has(path.basename(token).toLowerCase())) continue;
    out.push(token);
  }
  return out;
}

function hasSensitiveHeaders(headers: Record<string, string> | undefined): boolean {
  if (!isRecord(headers)) return false;
  return Object.keys(headers).some((key) => isSensitiveHeader(key));
}

function hasDangerousShellMetachars(value: string): boolean {
  if (CONTROL_CHAR_RE.test(value)) return true;
  if (/[`$;|<>'!()]/.test(value)) return true;
  // Allow Windows path backslashes (e.g. C:\dir\tool.exe) while blocking trailing/escape abuse.
  if (value.includes("\\")) {
    const isSafeWinPathValue = /^[A-Za-z0-9_./:\\@ +"-]+$/.test(value) && !value.includes("\\\\\\");
    if (!isSafeWinPathValue) return true;
  }
  if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(value)) return true;
  if (value.includes("&")) {
    // Allow `&` strictly inside an HTTP(S) or WS(S) URL query string (`?k=v&k2=v2`) with no adjacent whitespace.
    const isHttpOrWsUrl = /^(?:https?|wss?):\/\/[^\s]+$/i.test(value);
    const qIdx = value.indexOf("?");
    const firstAmp = value.indexOf("&");
    if (!isHttpOrWsUrl || qIdx < 0 || firstAmp < qIdx || value.includes("&&")) return true;
    const queryPart = value.slice(qIdx + 1);
    if (!/^[A-Za-z0-9_.~:+/@[\]=%&-]+$/.test(queryPart)) return true;
    for (const pair of queryPart.split("&")) {
      if (!pair.includes("=")) return true;
    }
  }
  if (value.includes('"')) {
    const quoteCount = (value.match(/"/g) ?? []).length;
    if (quoteCount % 2 !== 0) return true;
    // Allow quotes only for clean space-wrapping path tokens (e.g. `node "C:\bin\my cli.mjs"`).
    if (!/^[A-Za-z0-9_./:\\@ +-]*(?:"[A-Za-z0-9_./:\\@ +-]+"[A-Za-z0-9_./:\\@ +-]*)+$/.test(value)) {
      return true;
    }
  }
  return false;
}

function buildVerifyCommand(
  domain: Domain,
  rootDir: string,
  verifyTarget: string | undefined,
  strict: boolean
): { command: string; sanitizedUnsafeTarget: boolean } {
  let displayTarget = "<target>";
  let sanitizedUnsafeTarget = false;
  if (verifyTarget) {
    if (domain === "repo" && path.resolve(rootDir, verifyTarget) === rootDir) {
      displayTarget = ".";
    } else {
      const redacted = redactLockValue(verifyTarget);
      if (hasDangerousShellMetachars(redacted) || hasDangerousShellMetachars(verifyTarget)) {
        displayTarget = "<target>";
        sanitizedUnsafeTarget = true;
      } else {
        displayTarget = redacted;
      }
    }
  }
  const escaped = displayTarget.replace(CONTROL_CHAR_GLOBAL_RE, " ").replace(/[\\"$`!]/g, "\\$&");
  const strictSuffix = strict ? " --strict" : "";
  return {
    command: redactLockValue(`vibecode-anything verify --target "${escaped}"${strictSuffix}`),
    sanitizedUnsafeTarget
  };
}

function writeLockManifestAtomic(
  lockPath: string,
  manifest: LockManifest,
  rootDir: string,
  rootReal: string
): void {
  const dirIssue = inspectVibecodeDirSafety(rootDir, rootReal);
  if (dirIssue) {
    throw new VibecodeError("CONFIG_INVALID", dirIssue);
  }
  const existingLock = inspectPathNoFollow(lockPath);
  if (existingLock.isSymlink) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to write symlinked ${LOCK_FILE}.`);
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const postMkdirIssue = inspectVibecodeDirSafety(rootDir, rootReal);
  if (postMkdirIssue) {
    throw new VibecodeError("CONFIG_INVALID", postMkdirIssue);
  }
  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = `${lockPath}.${uniqueSuffix}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx"
    });
    let renamed = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, lockPath);
        renamed = true;
        break;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
          continue;
        }
        throw err;
      }
    }
    if (!renamed) throw lastErr;
  } catch (err: unknown) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

const activeWorkspaceLocks = new Map<string, Promise<void>>();

async function withWorkspaceLock<T>(rootReal: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const previous = activeWorkspaceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  activeWorkspaceLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (activeWorkspaceLocks.get(key) === chained) {
      activeWorkspaceLocks.delete(key);
    }
  }
}

export async function lockProject(
  options: LockProjectOptions = {},
  deps: LockDeps = {}
): Promise<LockProjectResult> {
  const rootDir = path.resolve(options.cwd ?? process.cwd());
  const rootReal = resolveCanonicalDir(rootDir);
  return withWorkspaceLock(rootReal, () => lockProjectUnlocked(rootDir, rootReal, options, deps));
}

async function lockProjectUnlocked(
  rootDir: string,
  rootReal: string,
  options: LockProjectOptions,
  deps: LockDeps
): Promise<LockProjectResult> {
  const workspace = resolveWorkspace(rootDir);
  const lockPath = resolveLockPath(rootDir);

  const dirIssue = inspectVibecodeDirSafety(rootDir, rootReal);
  if (dirIssue) {
    throw new VibecodeError("CONFIG_INVALID", dirIssue);
  }

  const lockInfo = inspectPathNoFollow(lockPath);
  const contractInfo = inspectPathNoFollow(workspace.contractPath);
  if (lockInfo.isSymlink) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to operate on symlinked ${LOCK_FILE}.`);
  }
  if (lockInfo.exists && !lockInfo.isFile) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to overwrite non-file ${LOCK_FILE}.`);
  }
  if (contractInfo.isSymlink) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to operate on symlinked ${CONTRACT_FILE}.`);
  }
  if (contractInfo.exists && !contractInfo.isFile) {
    throw new VibecodeError("CONFIG_INVALID", `Refusing to overwrite non-file ${CONTRACT_FILE}.`);
  }

  if (!options.force && (lockInfo.exists || contractInfo.exists)) {
    const existing = lockInfo.exists ? LOCK_FILE : CONTRACT_FILE;
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Refactor lock or contract already exists at ${existing}. Use --force to overwrite.`
    );
  }

  const inferred = autoInferLockTarget(rootDir, options);
  const verifyTarget =
    (typeof options.target === "string" && options.target.trim() ? options.target.trim() : undefined) ??
    inferred.target;
  if (inferred.domain === "stream" && verifyTarget) {
    validateHttpUrlNoSsrf(verifyTarget, {
      allowWs: true,
      errorCode: "CONFIG_INVALID",
      label: "Lock target URL"
    });
  }
  const offlineSpecOnly =
    !verifyTarget &&
    !/^https?:\/\//i.test(inferred.source.trim()) &&
    API_SPEC_LOCK_DOMAINS.has(inferred.domain);
  const warnings: string[] = [];

  const ingestOptions: IngestOptions = {
    domain: inferred.domain,
    source: inferred.source,
    name: inferred.name,
    cwd: rootDir,
    ...(offlineSpecOnly ? { offline: true } : {}),
    ...(options.sourceArgv && options.sourceArgv.length > 0 ? { sourceArgv: options.sourceArgv } : {}),
    ...(options.probes !== undefined ? { probes: options.probes } : {}),
    ...(options.holdoutProbes !== undefined ? { holdoutProbes: options.holdoutProbes } : {}),
    ...(options.noDefaultProbes === true ? { noDefaultProbes: true } : {}),
    ...(options.allowDegraded === true ? { allowDegraded: true } : {}),
    ...(options.device ? { device: options.device } : {}),
    ...(options.routes !== undefined ? { routes: options.routes } : {}),
    ...(options.flow !== undefined ? { flow: options.flow } : {}),
    ...(options.endpoints !== undefined ? { endpoints: options.endpoints } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.storageState !== undefined ? { storageState: options.storageState } : {}),
    ...(options.fsDiff === true ? { fsDiff: true } : {}),
    ...(options.crawlDepth !== undefined ? { crawlDepth: options.crawlDepth } : {}),
    ...(options.holdoutRoutes && options.holdoutRoutes.length > 0 ? { holdoutRoutes: options.holdoutRoutes } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.noSpec === true ? { noSpec: true } : {})
  };

  const adaptedFetchRoute =
    deps.ingestDeps?.fetchRoute ??
    (deps.fetchRoute
      ? (
          url: string,
          _viewport?: { width: number; height: number },
          timeoutMs?: number,
          headers?: Record<string, string>
        ) => deps.fetchRoute!(url, timeoutMs, headers)
      : undefined);

  const ingestDeps: IngestDeps = {
    ...(deps.ingestDeps ?? {}),
    ...(deps.sharp !== undefined ? { sharp: deps.sharp } : {}),
    ...(deps.playwright !== undefined ? { playwright: deps.playwright } : {}),
    ...(deps.ffmpegAdapter !== undefined ? { ffmpegAdapter: deps.ffmpegAdapter } : {}),
    ...(deps.adbExec !== undefined ? { adbExec: deps.adbExec } : {}),
    ...(adaptedFetchRoute ? { fetchRoute: adaptedFetchRoute } : {}),
    ...((deps.fetchJson ?? deps.fetchWithTimeout) ? { fetchJson: deps.fetchJson ?? deps.fetchWithTimeout } : {}),
    ...(deps.tmpDir !== undefined ? { tmpDir: deps.tmpDir } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {})
  };

  const ingested = await ingest(ingestOptions, ingestDeps);
  for (const w of ingested.warnings || []) {
    warnings.push(redactLockValue(w.message));
  }

  const redactedSource = redactLockValue(inferred.source);
  const contract = makeDefaultContract({
    name: inferred.name,
    domain: ingested.domain,
    source: redactedSource
  });
  const invDomains = (ingested.invariants || [])
    .map((inv) => inv.domain)
    .filter((dom) => VALID_DOMAINS.has(dom));
  contract.target.domains = [
    ...new Set([ingested.domain, ...invDomains].filter((dom) => VALID_DOMAINS.has(dom)))
  ] as Domain[];
  contract.target.sources = (ingested.sources || []).map((src) => ({
    ...src,
    ref: redactLockValue(src.ref),
    meta: sanitizeSourceMeta(src.meta)
  }));
  contract.artifacts = ingested.artifacts;
  contract.invariants = (ingested.invariants || []).map(sanitizeInvariantForLock);
  if (options.slices === true) {
    const derived = deriveDefaultSlices(contract);
    if (derived.length > 0) contract.slices = derived;
  } else if (Array.isArray(options.slices) && options.slices.length > 0) {
    contract.slices = options.slices.map(sanitizeSliceForLock);
  }

  const contractPath = writeContract(contract, rootDir, {
    force: Boolean(options.force),
    replaceHoldouts: true
  });

  const persistedContract = readContract(rootDir);
  const holdouts = readHoldouts(rootDir);
  const visibleInvariants = persistedContract.invariants.length;
  const holdoutInvariants = holdouts.length;

  const specPath = options.noSpec
    ? undefined
    : writeSpecFile(rootDir, { contract: persistedContract, holdoutCount: holdoutInvariants });

  const extraFingerprintFiles: string[] = [];
  if (Array.isArray(options.discoverHint?.entryFiles)) {
    extraFingerprintFiles.push(...options.discoverHint.entryFiles);
  }
  extraFingerprintFiles.push(...collectCommandFileCandidates(inferred.source));
  extraFingerprintFiles.push(...collectCommandFileCandidates(inferred.target));
  for (const inv of persistedContract.invariants) {
    if (inv.type === "repo_exports") {
      if (typeof inv.input?.modulePath === "string" && inv.input.modulePath.trim()) {
        extraFingerprintFiles.push(inv.input.modulePath.trim());
      }
      if (Array.isArray(inv.expected?.filesPresent)) {
        for (const rel of inv.expected.filesPresent) {
          if (typeof rel === "string" && rel.trim()) extraFingerprintFiles.push(rel.trim());
        }
      }
    }
  }

  const fingerprint = computeWorkspaceFingerprint(rootDir, extraFingerprintFiles, {
    allowExternalFiles: true,
    fallbackRef: redactedSource
  });
  if (fingerprint.files.length === 0) {
    warnings.push("No local source files found to fingerprint; sourceFingerprint tracks the source reference.");
  }

  let baselineVerified = false;
  let baselineGate: LockBaselineGate = "unverified";
  let baselineHardParity: number | null = null;
  let baselineSoftParity: number | null = null;
  let baselineReport: ParityReport | undefined;
  let ok = true;

  if (options.noVerify === true) {
    warnings.push("Baseline self-verification was skipped (--no-verify). Run verify to confirm baseline parity.");
  } else if (!verifyTarget) {
    warnings.push(
      "No runnable target available for offline spec lock; baseline self-verification was skipped. Run verify with --target once your implementation is running."
    );
  } else {
    const resolvedTargetArgv =
      options.targetArgv && options.targetArgv.length > 0
        ? options.targetArgv
        : !options.target && options.sourceArgv && options.sourceArgv.length > 0
          ? options.sourceArgv
          : undefined;
    const ctx: OracleContext = {
      target: verifyTarget,
      ...(resolvedTargetArgv ? { targetArgv: resolvedTargetArgv } : {}),
      ...(options.device ? { device: options.device } : {}),
      cwd: rootDir,
      contract: persistedContract,
      artifactsDir: workspace.artifactsDir,
      cacheDir: workspace.cacheDir,
      strict: options.strict === true,
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.storageState ? { storageState: options.storageState } : {}),
      runtimeCache: {}
    };

    baselineReport = await verifyContract(persistedContract, ctx, deps);
    writeLastReport(baselineReport, rootDir);
    baselineGate = baselineReport.gate.status;
    baselineHardParity = baselineReport.hard.parity;
    baselineSoftParity = baselineReport.soft.parity;

    if (baselineReport.gate.passed) {
      baselineVerified = true;
      if (baselineGate === "pass_with_warnings") {
        warnings.push("Baseline self-verification passed with soft invariant warnings.");
      }
    } else {
      ok = false;
      baselineVerified = false;
      const reasonSummary =
        baselineReport.gate.reasons.length > 0
          ? baselineReport.gate.reasons.map((r) => redactLockValue(r)).join("; ")
          : `gate=${baselineGate}`;
      warnings.push(
        `Baseline self-verification failed (${reasonSummary}). ${LOCK_FILE} was NOT written so the lock never records a broken baseline.`
      );
    }
  }

  const contractSha256 = computeFileSha256(contractPath);
  const canonicalInfo = inspectCanonicalContract(contractPath);
  const canonicalContractSha256 = canonicalInfo?.hasValidSlices ? canonicalInfo.sha256 : undefined;
  const redactedTarget =
    verifyTarget !== undefined
      ? ingested.domain === "repo" && path.resolve(rootDir, verifyTarget) === rootDir
        ? "."
        : redactLockValue(verifyTarget)
      : undefined;
  const verifyBuilt = buildVerifyCommand(ingested.domain, rootDir, verifyTarget, options.strict === true);
  const verifyCommand = verifyBuilt.command;
  if (verifyBuilt.sanitizedUnsafeTarget) {
    warnings.push("Target contains shell metacharacters; omitted from verifyCommand placeholder for safety.");
  }

  const manifest: LockManifest = {
    schemaVersion: "1.0.0",
    lockedAt: new Date().toISOString(),
    name: sanitizeProjectName(inferred.name),
    domain: ingested.domain,
    source: redactedSource,
    ...(redactedTarget !== undefined ? { target: redactedTarget } : {}),
    contractSha256,
    ...(canonicalContractSha256 ? { canonicalContractSha256 } : {}),
    visibleInvariants,
    holdoutInvariants,
    baselineVerified,
    baselineGate,
    baselineHardParity,
    baselineSoftParity,
    sourceFingerprint: fingerprint.sha256,
    fingerprintedFiles: fingerprint.files,
    verifyCommand
  };

  if (ok) {
    writeLockManifestAtomic(lockPath, manifest, rootDir, rootReal);
  } else if (inspectPathNoFollow(lockPath).isFile) {
    fs.rmSync(lockPath, { force: true });
  }

  const nextSteps: string[] = ok
    ? [
        `Perform your refactor, upgrade, or migration edits without modifying ${CONTRACT_FILE}.`,
        `Prove zero regressions with: ${verifyCommand}`,
        "Check contract tamper & source drift status with: vibecode-anything lock --check"
      ]
    : [
        "Inspect failing baseline invariants in .vibecode/last-report.json and resolve nondeterminism or target errors.",
        "Re-run lock with --force once the baseline target passes cleanly."
      ];

  if (ok && hasSensitiveHeaders(options.headers)) {
    nextSteps.push(
      'Sensitive headers were redacted from the lock; supply them at runtime via --header "<Name>: <value>" during verify.'
    );
  }

  return {
    ok,
    manifest,
    contractPath,
    ...(ok ? { lockPath } : {}),
    ...(specPath ? { specPath } : {}),
    ...(baselineReport ? { baselineReport } : {}),
    warnings,
    nextSteps
  };
}

function getOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function isValidFingerprintedEntry(entry: unknown): entry is string {
  if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_LOCK_PATH_LENGTH) {
    return false;
  }
  if (
    hasCrossPlatformPathEscape(entry) ||
    path.isAbsolute(entry) ||
    entry.startsWith("/") ||
    WINDOWS_DRIVE_ANY_RE.test(entry)
  ) {
    return false;
  }
  const normalized = entry.replace(/\\/g, "/");
  return !normalized.split("/").includes("..") && !isSecretOrExcludedRelativePath(normalized);
}

function validateLockManifest(raw: unknown): { manifest?: LockManifest; issues: string[] } {
  const issues: string[] = [];
  if (!isRecord(raw)) {
    return { issues: [`Invalid ${LOCK_FILE}: root value must be a JSON object.`] };
  }

  const schemaVersion = getOwn(raw, "schemaVersion");
  const lockedAt = getOwn(raw, "lockedAt");
  const name = getOwn(raw, "name");
  const domain = getOwn(raw, "domain");
  const source = getOwn(raw, "source");
  const target = getOwn(raw, "target");
  const contractSha256 = getOwn(raw, "contractSha256");
  const canonicalContractSha256 = getOwn(raw, "canonicalContractSha256");
  const visibleInvariants = getOwn(raw, "visibleInvariants");
  const holdoutInvariants = getOwn(raw, "holdoutInvariants");
  const baselineVerified = getOwn(raw, "baselineVerified");
  const baselineGate = getOwn(raw, "baselineGate");
  const baselineHardParity = getOwn(raw, "baselineHardParity");
  const baselineSoftParity = getOwn(raw, "baselineSoftParity");
  const sourceFingerprint = getOwn(raw, "sourceFingerprint");
  const fingerprintedFiles = getOwn(raw, "fingerprintedFiles");
  const verifyCommand = getOwn(raw, "verifyCommand");

  if (schemaVersion !== "1.0.0") {
    issues.push(`Unsupported or missing schemaVersion in ${LOCK_FILE}: expected "1.0.0".`);
  }
  if (
    typeof lockedAt !== "string" ||
    !lockedAt.trim() ||
    lockedAt.length > MAX_LOCK_DATE_LENGTH ||
    CONTROL_CHAR_RE.test(lockedAt) ||
    !Number.isFinite(Date.parse(lockedAt))
  ) {
    issues.push(`Missing or invalid lockedAt in ${LOCK_FILE}.`);
  }
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > MAX_LOCK_NAME_LENGTH ||
    CONTROL_CHAR_RE.test(name)
  ) {
    issues.push(`Missing or invalid name in ${LOCK_FILE}.`);
  }
  if (typeof domain !== "string" || !VALID_DOMAINS.has(domain)) {
    issues.push(`Invalid domain in ${LOCK_FILE}: ${String(domain)}.`);
  }
  if (typeof source !== "string" || source.length > MAX_LOCK_COMMAND_LENGTH || source.includes("\0")) {
    issues.push(`Missing or invalid source in ${LOCK_FILE}.`);
  }
  if (
    target !== undefined &&
    (typeof target !== "string" || target.length > MAX_LOCK_COMMAND_LENGTH || STRICT_CONTROL_CHARS_RE.test(target))
  ) {
    issues.push(`Invalid target in ${LOCK_FILE}: must be a safe string when present.`);
  }
  if (typeof contractSha256 !== "string" || !SHA256_HEX_RE.test(contractSha256)) {
    issues.push(`Missing or invalid contractSha256 in ${LOCK_FILE}.`);
  }
  if (
    canonicalContractSha256 !== undefined &&
    (typeof canonicalContractSha256 !== "string" || !SHA256_HEX_RE.test(canonicalContractSha256))
  ) {
    issues.push(`Invalid canonicalContractSha256 in ${LOCK_FILE}.`);
  }
  if (
    typeof visibleInvariants !== "number" ||
    !Number.isSafeInteger(visibleInvariants) ||
    visibleInvariants < 0
  ) {
    issues.push(`Invalid visibleInvariants in ${LOCK_FILE}.`);
  }
  if (
    typeof holdoutInvariants !== "number" ||
    !Number.isSafeInteger(holdoutInvariants) ||
    holdoutInvariants < 0
  ) {
    issues.push(`Invalid holdoutInvariants in ${LOCK_FILE}.`);
  }
  if (typeof baselineVerified !== "boolean") {
    issues.push(`Invalid baselineVerified in ${LOCK_FILE}.`);
  }
  if (
    typeof baselineGate !== "string" ||
    !VALID_BASELINE_GATES.has(baselineGate as LockBaselineGate)
  ) {
    issues.push(`Invalid baselineGate in ${LOCK_FILE}: ${String(baselineGate)}.`);
  } else if (typeof baselineVerified === "boolean") {
    const gatePassed = baselineGate === "pass" || baselineGate === "pass_with_warnings";
    if (baselineVerified !== gatePassed) {
      issues.push(
        `Inconsistent baselineVerified (${String(baselineVerified)}) and baselineGate (${baselineGate}) in ${LOCK_FILE}.`
      );
    }
  }
  if (
    baselineHardParity !== null &&
    (typeof baselineHardParity !== "number" ||
      !Number.isFinite(baselineHardParity) ||
      baselineHardParity < 0 ||
      baselineHardParity > 1)
  ) {
    issues.push(`Invalid baselineHardParity in ${LOCK_FILE}.`);
  }
  if (
    baselineSoftParity !== null &&
    (typeof baselineSoftParity !== "number" ||
      !Number.isFinite(baselineSoftParity) ||
      baselineSoftParity < 0 ||
      baselineSoftParity > 1)
  ) {
    issues.push(`Invalid baselineSoftParity in ${LOCK_FILE}.`);
  }
  if (typeof sourceFingerprint !== "string" || !SHA256_HEX_RE.test(sourceFingerprint)) {
    issues.push(`Missing or invalid sourceFingerprint in ${LOCK_FILE}.`);
  }
  if (
    !Array.isArray(fingerprintedFiles) ||
    fingerprintedFiles.length > MAX_LOCK_FINGERPRINTED_ENTRIES ||
    !fingerprintedFiles.every(isValidFingerprintedEntry)
  ) {
    issues.push(`Invalid fingerprintedFiles in ${LOCK_FILE}: must be an array of safe relative paths.`);
  }
  if (
    typeof verifyCommand !== "string" ||
    verifyCommand.length > MAX_LOCK_COMMAND_LENGTH ||
    CONTROL_CHAR_RE.test(verifyCommand)
  ) {
    issues.push(`Missing or invalid verifyCommand in ${LOCK_FILE}.`);
  }

  if (issues.length > 0) {
    return { issues };
  }

  // Reconstruct a clean plain LockManifest object (strips any `__proto__` or unknown attacker keys).
  const cleanManifest: LockManifest = {
    schemaVersion: "1.0.0",
    lockedAt: lockedAt as string,
    name: name as string,
    domain: domain as Domain,
    source: source as string,
    ...(target !== undefined ? { target: target as string } : {}),
    contractSha256: contractSha256 as string,
    ...(canonicalContractSha256 !== undefined ? { canonicalContractSha256: canonicalContractSha256 as string } : {}),
    visibleInvariants: visibleInvariants as number,
    holdoutInvariants: holdoutInvariants as number,
    baselineVerified: baselineVerified as boolean,
    baselineGate: baselineGate as LockBaselineGate,
    baselineHardParity: baselineHardParity as number | null,
    baselineSoftParity: baselineSoftParity as number | null,
    sourceFingerprint: sourceFingerprint as string,
    fingerprintedFiles: (fingerprintedFiles as string[]).map((p) => p.replace(/\\/g, "/")),
    verifyCommand: verifyCommand as string
  };

  return {
    manifest: cleanManifest,
    issues: []
  };
}

function parseLockManifestFile(
  lockPath: string,
  rootDir: string,
  rootReal: string
): {
  exists: boolean;
  manifest?: LockManifest;
  issues: string[];
} {
  const dirIssue = inspectVibecodeDirSafety(rootDir, rootReal);
  if (dirIssue) {
    return { exists: true, issues: [dirIssue] };
  }

  const info = inspectPathNoFollow(lockPath);
  if (!info.exists) {
    return { exists: false, issues: [] };
  }
  if (info.isSymlink) {
    return {
      exists: true,
      issues: [`Refusing to read symlinked ${LOCK_FILE}.`]
    };
  }
  if (!info.isFile) {
    return {
      exists: true,
      issues: [`Invalid ${LOCK_FILE}: expected a regular file.`]
    };
  }
  if (info.size > MAX_LOCK_FILE_BYTES) {
    return {
      exists: true,
      issues: [`Invalid ${LOCK_FILE}: file exceeds maximum allowed size (${MAX_LOCK_FILE_BYTES} bytes).`]
    };
  }
  try {
    const realLockPath = fs.realpathSync(lockPath);
    if (!isPathWithinDir(realLockPath, rootReal)) {
      return {
        exists: true,
        issues: [`Refusing to read ${LOCK_FILE} resolving outside workspace root.`]
      };
    }
  } catch (err: unknown) {
    return {
      exists: true,
      issues: [`Failed to resolve ${LOCK_FILE}: ${errorMessage(err)}`]
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (err: unknown) {
    return {
      exists: true,
      issues: [`Failed to parse ${LOCK_FILE}: ${errorMessage(err)}`]
    };
  }
  const validated = validateLockManifest(raw);
  return {
    exists: true,
    ...(validated.manifest ? { manifest: validated.manifest } : {}),
    issues: validated.issues
  };
}

export function readLockManifest(cwd = process.cwd()): LockManifest | null {
  const rootDir = path.resolve(cwd);
  const rootReal = resolveCanonicalDir(rootDir);
  const parsed = parseLockManifestFile(resolveLockPath(rootDir), rootDir, rootReal);
  return parsed.manifest ?? null;
}

export function checkLockStatus(cwd = process.cwd()): LockCheckResult {
  const rootDir = path.resolve(cwd);
  const rootReal = resolveCanonicalDir(rootDir);
  const lockPath = resolveLockPath(rootDir);
  const workspace = resolveWorkspace(rootDir);
  const parsed = parseLockManifestFile(lockPath, rootDir, rootReal);

  if (!parsed.exists) {
    return {
      exists: false,
      valid: false,
      contractTampered: false,
      sourceChanged: false,
      issues: [`No refactor safety lock found at ${LOCK_FILE}. Run 'vibecode-anything lock' first.`]
    };
  }

  if (!parsed.manifest || parsed.issues.length > 0) {
    return {
      exists: true,
      valid: false,
      contractTampered: false,
      sourceChanged: false,
      issues: parsed.issues
    };
  }

  const manifest = parsed.manifest;
  const issues: string[] = [];
  let contractTampered = false;
  let currentContractSha256: string | undefined;

  if (manifest.baselineGate === "fail") {
    issues.push(`${LOCK_FILE} records a failed baseline gate.`);
  }

  const contractInfo = inspectPathNoFollow(workspace.contractPath);
  if (!contractInfo.exists) {
    contractTampered = true;
    issues.push(`Locked contract ${CONTRACT_FILE} is missing — contract was deleted or moved after locking.`);
  } else if (contractInfo.isSymlink) {
    contractTampered = true;
    issues.push(`Refusing to verify symlinked ${CONTRACT_FILE} — contract integrity compromised.`);
  } else if (!contractInfo.isFile) {
    contractTampered = true;
    issues.push(`Invalid ${CONTRACT_FILE}: expected a regular file.`);
  } else {
    try {
      const contractReal = fs.realpathSync(workspace.contractPath);
      if (!isPathWithinDir(contractReal, rootReal)) {
        contractTampered = true;
        issues.push(`Refusing to verify ${CONTRACT_FILE} resolving outside workspace root.`);
      } else {
        currentContractSha256 = computeFileSha256(contractReal);
        const rawMatches = currentContractSha256.toLowerCase() === manifest.contractSha256.toLowerCase();
        if (manifest.canonicalContractSha256) {
          const canonical = inspectCanonicalContract(contractReal);
          const canonicalMatches =
            Boolean(canonical?.hasValidSlices) &&
            canonical!.sha256.toLowerCase() === manifest.canonicalContractSha256.toLowerCase();
          if (!canonicalMatches) {
            contractTampered = true;
            issues.push(
              rawMatches
                ? `Contract tamper detected: ${LOCK_FILE} canonicalContractSha256 does not match ${CONTRACT_FILE} canonical slice integrity.`
                : `Contract tamper detected: ${CONTRACT_FILE} SHA-256 (${currentContractSha256.slice(0, 12)}) does not match locked SHA-256 (${manifest.contractSha256.slice(0, 12)}).`
            );
          }
        } else if (!rawMatches) {
          contractTampered = true;
          issues.push(
            `Contract tamper detected: ${CONTRACT_FILE} SHA-256 (${currentContractSha256.slice(0, 12)}) does not match locked SHA-256 (${manifest.contractSha256.slice(0, 12)}).`
          );
        }
      }
    } catch (err: unknown) {
      contractTampered = true;
      issues.push(`Failed to hash ${CONTRACT_FILE}: ${errorMessage(err)}`);
    }
  }

  const extraCheckFiles = [
    ...manifest.fingerprintedFiles.filter((f) => !f.startsWith("external/")),
    ...collectCommandFileCandidates(manifest.source),
    ...(manifest.target ? collectCommandFileCandidates(manifest.target) : [])
  ];
  const hasExternalEntries = manifest.fingerprintedFiles.some((f) => f.startsWith("external/"));
  const currentFingerprint = computeWorkspaceFingerprint(rootDir, extraCheckFiles, {
    allowExternalFiles: hasExternalEntries,
    fallbackRef: manifest.source
  });
  const sourceChanged =
    currentFingerprint.sha256.toLowerCase() !== manifest.sourceFingerprint.toLowerCase();

  const valid = !contractTampered && issues.length === 0;

  return {
    exists: true,
    valid,
    contractTampered,
    sourceChanged,
    ...(currentContractSha256 ? { currentContractSha256 } : {}),
    lockedContractSha256: manifest.contractSha256,
    currentSourceFingerprint: currentFingerprint.sha256,
    lockedSourceFingerprint: manifest.sourceFingerprint,
    manifest,
    issues
  };
}

function formatParityPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${(Math.max(0, Math.min(1, value)) * 100).toFixed(1)}%`;
}

export function formatPrettyLock(
  result: LockProjectResult,
  options: FormatPrettyLockOptions = {}
): string {
  const useColor = options.color === true;
  const m = result.manifest;
  const lines: string[] = [];

  const badge = !result.ok
    ? { label: "[LOCK FAILED]", color: `${ANSI.bold}${ANSI.red}` }
    : !m.baselineVerified
      ? { label: "[LOCKED (UNVERIFIED)]", color: `${ANSI.bold}${ANSI.yellow}` }
      : m.baselineGate === "pass_with_warnings"
        ? { label: "[LOCKED WITH WARNINGS]", color: `${ANSI.bold}${ANSI.yellow}` }
        : { label: "[LOCKED]", color: `${ANSI.bold}${ANSI.green}` };

  lines.push(
    `${style("vibecode-anything lock", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${style(badge.label, badge.color, useColor)} ${style(redactLockValue(m.name), ANSI.bold, useColor)}`
  );

  const sourceSafe = redactLockValue(m.source);
  const targetPart = m.target ? ` | Target: ${redactLockValue(m.target)}` : "";
  lines.push(`Domain: ${m.domain} | Source: ${sourceSafe}${targetPart}`);
  lines.push(
    `Invariants: ${m.visibleInvariants} visible, ${m.holdoutInvariants} holdouts (external vault)`
  );

  const baselineDetails =
    m.baselineHardParity !== null
      ? ` (hard ${formatParityPercent(m.baselineHardParity)}, soft ${formatParityPercent(m.baselineSoftParity)})`
      : "";
  const baselineColor = !result.ok
    ? ANSI.red
    : m.baselineVerified
      ? m.baselineGate === "pass_with_warnings"
        ? ANSI.yellow
        : ANSI.green
      : ANSI.yellow;
  lines.push(`Baseline: ${style(m.baselineGate, baselineColor, useColor)}${baselineDetails}`);

  lines.push(`Contract SHA-256: ${style(m.contractSha256.slice(0, 16) + "...", ANSI.dim, useColor)}`);
  lines.push(
    `Source Fingerprint: ${style(m.sourceFingerprint.slice(0, 16) + "...", ANSI.dim, useColor)} (${m.fingerprintedFiles.length} ${m.fingerprintedFiles.length === 1 ? "file" : "files"})`
  );

  const fileParts = [CONTRACT_FILE];
  if (result.specPath) fileParts.push(SPEC_FILE);
  if (result.ok) fileParts.push(LOCK_FILE);
  lines.push(`Files: ${fileParts.join(", ")}`);
  lines.push(`Verify: ${style(redactLockValue(m.verifyCommand), ANSI.cyan, useColor)}`);

  if (result.warnings.length > 0) {
    lines.push("");
    lines.push(style(`Warnings (${result.warnings.length}):`, `${ANSI.bold}${ANSI.yellow}`, useColor));
    for (const warning of result.warnings) {
      lines.push(`  - ${redactLockValue(warning)}`);
    }
  }

  if (result.nextSteps.length > 0) {
    lines.push("");
    lines.push(style("Next steps:", ANSI.bold, useColor));
    result.nextSteps.forEach((step, idx) => {
      lines.push(`  ${idx + 1}. ${redactLockValue(step)}`);
    });
  }

  return lines.join("\n");
}

export function formatPrettyLockCheck(
  result: LockCheckResult,
  options: FormatPrettyLockOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const badge = !result.exists
    ? { label: "[NO LOCK]", color: `${ANSI.bold}${ANSI.yellow}` }
    : result.contractTampered
      ? { label: "[TAMPERED]", color: `${ANSI.bold}${ANSI.red}` }
      : !result.valid
        ? { label: "[INVALID]", color: `${ANSI.bold}${ANSI.red}` }
        : result.sourceChanged
          ? { label: "[LOCK VALID - SOURCE CHANGED]", color: `${ANSI.bold}${ANSI.cyan}` }
          : { label: "[LOCK VALID - CLEAN]", color: `${ANSI.bold}${ANSI.green}` };

  lines.push(
    `${style("vibecode-anything lock --check", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${style(badge.label, badge.color, useColor)}`
  );

  if (result.manifest) {
    const m = result.manifest;
    lines.push(
      `Project: ${style(redactLockValue(m.name), ANSI.bold, useColor)} (${m.domain}) | Locked: ${m.lockedAt}`
    );

    const integrityText = result.contractTampered
      ? style("TAMPERED", `${ANSI.bold}${ANSI.red}`, useColor)
      : style("INTACT", ANSI.green, useColor);
    const shaInfo =
      result.lockedContractSha256 && result.currentContractSha256
        ? ` (locked=${result.lockedContractSha256.slice(0, 12)}, current=${result.currentContractSha256.slice(0, 12)})`
        : result.lockedContractSha256
          ? ` (locked=${result.lockedContractSha256.slice(0, 12)}, current=missing)`
          : "";
    lines.push(`Contract Integrity: ${integrityText}${shaInfo}`);

    const driftText = result.sourceChanged
      ? style("CHANGED (refactor edits detected — run verify)", ANSI.yellow, useColor)
      : style("UNCHANGED", ANSI.green, useColor);
    lines.push(`Source Drift: ${driftText}`);
    lines.push(
      `Invariants: ${m.visibleInvariants} visible, ${m.holdoutInvariants} holdouts | Baseline: ${m.baselineGate}`
    );
    lines.push(`Verify: ${style(redactLockValue(m.verifyCommand), ANSI.cyan, useColor)}`);
  }

  if (result.issues.length > 0) {
    lines.push("");
    lines.push(style(`Issues (${result.issues.length}):`, `${ANSI.bold}${ANSI.red}`, useColor));
    for (const issue of result.issues) {
      lines.push(`  - ${redactLockValue(issue)}`);
    }
  }

  return lines.join("\n");
}
