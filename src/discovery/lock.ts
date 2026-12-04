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
import { VALID_DOMAINS, makeDefaultContract } from "../core/schema.js";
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
  CliProbeSpec,
  Domain,
  GateStatus,
  IngestDeps,
  IngestDomain,
  IngestOptions,
  OracleContext,
  ParityReport,
  VerifyDeps,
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
  domain?: IngestDomain | string;
  target?: string;
  name?: string;
  force?: boolean;
  strict?: boolean;
  noSpec?: boolean;
  noVerify?: boolean;
  probes?: Array<string | CliProbeSpec> | string | CliProbeSpec;
  routes?: Array<string | WebRouteOption>;
  endpoints?: Array<string | ApiEndpointOption> | null;
  baseUrl?: string;
  headers?: Record<string, string>;
  storageState?: string;
  fsDiff?: boolean;
  crawlDepth?: number;
  holdoutRoutes?: string[];
  env?: Record<string, string>;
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
  lockPath: string;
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
const MAX_EXPORT_WALK_DEPTH = 6;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const STANDARD_MANIFEST_FILES = [
  "package.json",
  "tsconfig.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "Makefile"
] as const;

const COMMON_ENTRY_FILES = [
  "src/index.ts",
  "src/index.mts",
  "src/index.js",
  "src/index.mjs",
  "src/index.cjs",
  "src/main.ts",
  "src/main.js",
  "src/cli.ts",
  "src/cli.js",
  "index.ts",
  "index.js",
  "index.mjs",
  "index.cjs",
  "main.py",
  "app.py",
  "src/main.rs",
  "src/lib.rs",
  "main.go"
] as const;

const IGNORED_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".vibecode",
  ".vibecode-vault"
]);

const SECRET_FILE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".crt"
]);

const SECRET_FILE_NAMES = new Set([
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".htpasswd",
  "id_rsa",
  "id_ed25519",
  "id_dsa",
  "id_ecdsa",
  "credentials.json",
  "service-account.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.toml",
  "token.json"
]);

const INTERPRETER_TOKENS = new Set([
  "node",
  "node.exe",
  "python",
  "python3",
  "py",
  "tsx",
  "ts-node",
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "deno",
  "bun",
  "ruby",
  "perl",
  "bash",
  "sh",
  "zsh",
  "pwsh",
  "powershell",
  "cmd",
  "cmd.exe",
  "php",
  "java",
  "go",
  "cargo"
]);

const VALID_BASELINE_GATES = new Set<LockBaselineGate>([
  "pass",
  "pass_with_warnings",
  "fail",
  "incomplete",
  "unverified"
]);

const VAULT_DIR_RE = /[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const VAULT_FILE_RE = /(?:[A-Za-z]:\\|\/|\.?\.?[\\/])[^\s"'`<>()[\]{}]*holdouts?(?:-[A-Za-z0-9._-]+)?\.json/gi;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^@\s"'`<>/?#]+)(@)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|key|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)=)([^&#\s"'`<>]+)/gi;
const SENSITIVE_COOKIE_RE =
  /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SENSITIVE_JSON_FIELD_RE =
  /(["']\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|api[_-]?key|apikey|secret|client[_-]?secret|token|jwt|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|private[_-]?key|session[_-]?id)\b["']\s*[:=]\s*["'])([^"'\r\n]+)(["'])/gi;
const SENSITIVE_HEADER_VALUE_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|api[_-]?key|apikey)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{3,})/gi;
const BASIC_TOKEN_RE = /(\bBasic\s+)([A-Za-z0-9._~+/=-]{6,}|[^:\s"'`<>]+:[^\s"'`<>]+)/gi;
const SENSITIVE_META_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api[-_]?key|apikey|secret|client[-_]?secret|password|passwd|token|jwt|access[-_]?token|refresh[-_]?token|id[-_]?token|private[-_]?key|session[-_]?id)$/i;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rootCmp = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const candCmp = process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
  const rel = path.relative(rootCmp, candCmp);
  if (!rel) return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSecretOrExcludedRelativePath(posixRel: string): boolean {
  if (!posixRel || posixRel === "." || posixRel.startsWith("/") || posixRel.startsWith("..")) {
    return true;
  }
  const segments = posixRel.split("/");
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (!segment || segment === "." || segment === "..") return true;
    if (IGNORED_PATH_SEGMENTS.has(lower)) return true;
    if (lower === ".env" || lower.startsWith(".env.")) return true;
  }
  const base = segments[segments.length - 1].toLowerCase();
  if (SECRET_FILE_NAMES.has(base)) return true;
  const ext = path.extname(base);
  if (SECRET_FILE_EXTENSIONS.has(ext)) return true;
  return false;
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

export function resolveLockPath(cwd = process.cwd()): string {
  return path.join(path.resolve(cwd), LOCK_FILE);
}

export function computeFileSha256(filePath: string): string {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new VibecodeError("NOT_FOUND", `File not found for SHA-256 computation: ${filePath}`);
  }
  const buf = fs.readFileSync(resolved);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function redactLockValue(value: string): string {
  let out = String(value ?? "");

  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (envVault) {
    const vaultVariants = new Set<string>([
      envVault,
      path.resolve(envVault),
      envVault.replace(/\\/g, "/"),
      path.resolve(envVault).replace(/\\/g, "/")
    ]);
    for (const variant of vaultVariants) {
      if (!variant) continue;
      const re = new RegExp(`${escapeRegExp(variant)}[^\\s"'\`<>()[\\]{}]*`, process.platform === "win32" ? "gi" : "g");
      out = out.replace(re, "[REDACTED_VAULT]");
    }
  }

  out = out
    .replace(VAULT_DIR_RE, "[REDACTED_VAULT]")
    .replace(VAULT_FILE_RE, "[REDACTED_VAULT]")
    .replace(URL_USERINFO_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]")
    .replace(SENSITIVE_COOKIE_RE, "$1[REDACTED]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(SENSITIVE_HEADER_VALUE_RE, "$1[REDACTED]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
    .replace(BASIC_TOKEN_RE, "$1[REDACTED]");

  return out;
}

function readPackageJsonSafe(rootDir: string): Record<string, unknown> | null {
  const pkgPath = path.join(rootDir, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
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
      if (visited.has(key) || key === "types") continue;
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

  if (typeof pkg.bin === "string" && pkg.bin.trim()) {
    bins.push(pkg.bin.trim());
  } else if (isRecord(pkg.bin)) {
    for (const val of Object.values(pkg.bin)) {
      if (typeof val === "string" && val.trim()) bins.push(val.trim());
    }
  }

  for (const field of ["main", "module"] as const) {
    const v = pkg[field];
    if (typeof v === "string" && v.trim()) entries.push(v.trim());
  }

  if (pkg.exports !== undefined) {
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
  const trimmed = candidatePath.trim();
  if (!trimmed) return null;

  const absCandidate = path.resolve(rootDir, trimmed);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absCandidate);
  } catch {
    return null;
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(absCandidate);
  } catch {
    return null;
  }

  if (!isInsideRoot(rootReal, realPath)) return null;

  let stat: fs.Stats;
  try {
    stat = lstat.isSymbolicLink() ? fs.statSync(realPath) : lstat;
  } catch {
    return null;
  }

  if (!stat.isFile()) return null;
  if (typeof maxBytes === "number" && stat.size > maxBytes) return null;

  const posixRel = toPosixRelative(rootReal, realPath);
  if (isSecretOrExcludedRelativePath(posixRel)) return null;

  return { posixRel, realPath };
}

export function computeWorkspaceFingerprint(
  cwd: string,
  extraFiles: string[] = []
): { sha256: string; files: string[] } {
  const rootDir = path.resolve(cwd);
  const rootReal = resolveCanonicalDir(rootDir);
  const selected = new Map<string, string>();

  const tryAdd = (candidate: string): void => {
    if (selected.size >= MAX_FINGERPRINT_FILES) return;
    const resolved = resolveSafeWorkspaceFile(rootDir, rootReal, candidate, MAX_FINGERPRINT_FILE_BYTES);
    if (!resolved) return;
    if (!selected.has(resolved.posixRel)) {
      selected.set(resolved.posixRel, resolved.realPath);
    }
  };

  for (const manifestFile of STANDARD_MANIFEST_FILES) {
    tryAdd(manifestFile);
  }

  for (const extra of extraFiles) {
    if (typeof extra === "string") tryAdd(extra);
  }

  const pkg = readPackageJsonSafe(rootDir);
  const { bins, entries } = collectPackageEntryCandidates(pkg);
  for (const binFile of bins) tryAdd(binFile);
  for (const entryFile of entries) tryAdd(entryFile);
  for (const commonFile of COMMON_ENTRY_FILES) tryAdd(commonFile);

  const sortedFiles = [...selected.keys()].sort(compareAscii);
  const hash = crypto.createHash("sha256");
  for (const rel of sortedFiles) {
    const absPath = selected.get(rel);
    if (!absPath) continue;
    const buf = fs.readFileSync(absPath);
    hash.update(`${rel}\0${buf.length}\0`, "utf8");
    hash.update(buf);
    hash.update("\n", "utf8");
  }

  return {
    sha256: hash.digest("hex"),
    files: sortedFiles
  };
}

function detectDomainWithCwd(
  rootDir: string,
  source: string,
  options: LockProjectOptions
): IngestDomain {
  const trimmed = source.trim();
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

  if (normalized === "cli" || normalized === "script") {
    return trimmedSource || undefined;
  }
  if (normalized === "repo") {
    return trimmedSource ? path.resolve(rootDir, trimmedSource) : rootDir;
  }
  if (normalized === "web" || normalized === "url") {
    if (/^https?:\/\//i.test(trimmedSource)) return trimmedSource;
    return trimmedBaseUrl;
  }
  if (
    normalized === "api" ||
    normalized === "postman" ||
    normalized === "curl" ||
    normalized === "graphql" ||
    normalized === "http-file"
  ) {
    if (/^https?:\/\//i.test(trimmedSource)) return trimmedSource;
    return trimmedBaseUrl;
  }
  return undefined;
}

function formatNodeCommandForBin(posixRel: string): string {
  return /\s/.test(posixRel) ? `node "${posixRel}"` : `node ${posixRel}`;
}

function resolveProjectName(
  rootDir: string,
  options: LockProjectOptions,
  pkg: Record<string, unknown> | null
): string {
  if (typeof options.name === "string" && options.name.trim()) return options.name.trim();
  if (typeof options.discoverHint?.name === "string" && options.discoverHint.name.trim()) {
    return options.discoverHint.name.trim();
  }
  if (pkg && typeof pkg.name === "string" && pkg.name.trim()) return pkg.name.trim();
  return path.basename(rootDir) || "workspace";
}

export function autoInferLockTarget(
  cwd: string,
  options: LockProjectOptions = {}
): { domain: IngestDomain; source: string; target?: string; name: string } {
  const rootDir = path.resolve(cwd);
  const rootReal = resolveCanonicalDir(rootDir);
  const pkg = readPackageJsonSafe(rootDir);
  const name = resolveProjectName(rootDir, options, pkg);
  const explicitDomain =
    typeof options.domain === "string" && options.domain.trim()
      ? (options.domain.trim() as IngestDomain)
      : undefined;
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
    if (typeof hint.source === "string" && hint.source.trim()) {
      const source = hint.source.trim();
      const domain = explicitDomain ?? hint.domain ?? detectDomainWithCwd(rootDir, source, options);
      const hintTarget =
        typeof hint.target === "string" && hint.target.trim() ? hint.target.trim() : undefined;
      const target = explicitTarget ?? hintTarget ?? inferDefaultTarget(domain, source, rootDir, options.baseUrl);
      return {
        domain,
        source,
        ...(target ? { target } : {}),
        name
      };
    }
    if (typeof hint.target === "string" && /^https?:\/\//i.test(hint.target.trim())) {
      const urlTarget = hint.target.trim();
      const domain: IngestDomain =
        explicitDomain ??
        hint.domain ??
        (Array.isArray(options.endpoints) && options.endpoints.length > 0 ? "api" : "web");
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

  // 3. Explicit HTTP(S) target URL
  if (explicitTarget && /^https?:\/\//i.test(explicitTarget)) {
    const domain: IngestDomain =
      explicitDomain ??
      (Array.isArray(options.endpoints) && options.endpoints.length > 0 ? "api" : "web");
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

function sanitizeSourceMeta(meta: Record<string, unknown> | undefined, depth = 0): Record<string, unknown> {
  if (!isRecord(meta) || depth > 5) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue;
    if (SENSITIVE_META_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (typeof value === "string") {
      out[key] = redactLockValue(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) => (typeof item === "string" ? redactLockValue(item) : item));
    } else if (isRecord(value)) {
      out[key] = sanitizeSourceMeta(value, depth + 1);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function collectCommandFileCandidates(command: string | undefined): string[] {
  if (!command || /^https?:\/\//i.test(command.trim())) return [];
  const out: string[] = [];
  for (const token of splitCommand(command)) {
    if (!token || token.startsWith("-")) continue;
    if (/^https?:\/\//i.test(token)) continue;
    if (INTERPRETER_TOKENS.has(path.basename(token).toLowerCase())) continue;
    out.push(token);
  }
  return out;
}

function hasSensitiveHeaders(headers: Record<string, string> | undefined): boolean {
  if (!isRecord(headers)) return false;
  return Object.keys(headers).some((key) => isSensitiveHeader(key));
}

function buildVerifyCommand(
  domain: Domain,
  rootDir: string,
  verifyTarget: string | undefined,
  strict: boolean
): string {
  let displayTarget = "<target>";
  if (verifyTarget) {
    if (domain === "repo" && path.resolve(rootDir, verifyTarget) === rootDir) {
      displayTarget = ".";
    } else {
      displayTarget = redactLockValue(verifyTarget);
    }
  }
  const escaped = displayTarget.replace(/"/g, '\\"');
  const strictSuffix = strict ? " --strict" : "";
  return redactLockValue(`vibecode-anything verify --target "${escaped}"${strictSuffix}`);
}

function writeLockManifestAtomic(lockPath: string, manifest: LockManifest): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tmpPath = `${lockPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, lockPath);
  } catch (err: unknown) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export async function lockProject(
  options: LockProjectOptions = {},
  deps: LockDeps = {}
): Promise<LockProjectResult> {
  const rootDir = path.resolve(options.cwd ?? process.cwd());
  const workspace = resolveWorkspace(rootDir);
  const lockPath = resolveLockPath(rootDir);

  if (!options.force && (fs.existsSync(lockPath) || fs.existsSync(workspace.contractPath))) {
    const existing = fs.existsSync(lockPath) ? LOCK_FILE : CONTRACT_FILE;
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Refactor lock or contract already exists at ${existing}. Use --force to overwrite.`
    );
  }

  const inferred = autoInferLockTarget(rootDir, options);
  const verifyTarget =
    (typeof options.target === "string" && options.target.trim() ? options.target.trim() : undefined) ??
    inferred.target;
  const offlineSpecOnly =
    !verifyTarget &&
    !/^https?:\/\//i.test(inferred.source.trim()) &&
    (inferred.domain === "api" ||
      inferred.domain === "postman" ||
      inferred.domain === "curl" ||
      inferred.domain === "graphql" ||
      inferred.domain === "http-file");
  const warnings: string[] = [];

  const ingestOptions: IngestOptions = {
    domain: inferred.domain,
    source: inferred.source,
    name: inferred.name,
    cwd: rootDir,
    ...(offlineSpecOnly ? { offline: true } : {}),
    ...(options.probes !== undefined ? { probes: options.probes } : {}),
    ...(options.routes !== undefined ? { routes: options.routes } : {}),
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
  contract.invariants = ingested.invariants;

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

  const fingerprint = computeWorkspaceFingerprint(rootDir, extraFingerprintFiles);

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
    const ctx: OracleContext = {
      target: verifyTarget,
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
  const redactedTarget =
    verifyTarget !== undefined
      ? ingested.domain === "repo" && path.resolve(rootDir, verifyTarget) === rootDir
        ? "."
        : redactLockValue(verifyTarget)
      : undefined;
  const verifyCommand = buildVerifyCommand(ingested.domain, rootDir, verifyTarget, options.strict === true);

  const manifest: LockManifest = {
    schemaVersion: "1.0.0",
    lockedAt: new Date().toISOString(),
    name: inferred.name,
    domain: ingested.domain,
    source: redactedSource,
    ...(redactedTarget !== undefined ? { target: redactedTarget } : {}),
    contractSha256,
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
    writeLockManifestAtomic(lockPath, manifest);
  } else if (fs.existsSync(lockPath)) {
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
    lockPath,
    ...(specPath ? { specPath } : {}),
    ...(baselineReport ? { baselineReport } : {}),
    warnings,
    nextSteps
  };
}

function validateLockManifest(raw: unknown): { manifest?: LockManifest; issues: string[] } {
  const issues: string[] = [];
  if (!isRecord(raw)) {
    return { issues: [`Invalid ${LOCK_FILE}: root value must be a JSON object.`] };
  }

  if (raw.schemaVersion !== "1.0.0") {
    issues.push(`Unsupported or missing schemaVersion in ${LOCK_FILE}: expected "1.0.0".`);
  }
  if (typeof raw.lockedAt !== "string" || !raw.lockedAt.trim()) {
    issues.push(`Missing or invalid lockedAt in ${LOCK_FILE}.`);
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    issues.push(`Missing or invalid name in ${LOCK_FILE}.`);
  }
  if (typeof raw.domain !== "string" || !VALID_DOMAINS.has(raw.domain)) {
    issues.push(`Invalid domain in ${LOCK_FILE}: ${String(raw.domain)}.`);
  }
  if (typeof raw.source !== "string") {
    issues.push(`Missing or invalid source in ${LOCK_FILE}.`);
  }
  if (raw.target !== undefined && typeof raw.target !== "string") {
    issues.push(`Invalid target in ${LOCK_FILE}: must be a string when present.`);
  }
  if (typeof raw.contractSha256 !== "string" || !SHA256_HEX_RE.test(raw.contractSha256)) {
    issues.push(`Missing or invalid contractSha256 in ${LOCK_FILE}.`);
  }
  if (
    typeof raw.visibleInvariants !== "number" ||
    !Number.isInteger(raw.visibleInvariants) ||
    raw.visibleInvariants < 0
  ) {
    issues.push(`Invalid visibleInvariants in ${LOCK_FILE}.`);
  }
  if (
    typeof raw.holdoutInvariants !== "number" ||
    !Number.isInteger(raw.holdoutInvariants) ||
    raw.holdoutInvariants < 0
  ) {
    issues.push(`Invalid holdoutInvariants in ${LOCK_FILE}.`);
  }
  if (typeof raw.baselineVerified !== "boolean") {
    issues.push(`Invalid baselineVerified in ${LOCK_FILE}.`);
  }
  if (
    typeof raw.baselineGate !== "string" ||
    !VALID_BASELINE_GATES.has(raw.baselineGate as LockBaselineGate)
  ) {
    issues.push(`Invalid baselineGate in ${LOCK_FILE}: ${String(raw.baselineGate)}.`);
  }
  if (
    raw.baselineHardParity !== null &&
    (typeof raw.baselineHardParity !== "number" ||
      !Number.isFinite(raw.baselineHardParity) ||
      raw.baselineHardParity < 0 ||
      raw.baselineHardParity > 1)
  ) {
    issues.push(`Invalid baselineHardParity in ${LOCK_FILE}.`);
  }
  if (
    raw.baselineSoftParity !== null &&
    (typeof raw.baselineSoftParity !== "number" ||
      !Number.isFinite(raw.baselineSoftParity) ||
      raw.baselineSoftParity < 0 ||
      raw.baselineSoftParity > 1)
  ) {
    issues.push(`Invalid baselineSoftParity in ${LOCK_FILE}.`);
  }
  if (typeof raw.sourceFingerprint !== "string" || !SHA256_HEX_RE.test(raw.sourceFingerprint)) {
    issues.push(`Missing or invalid sourceFingerprint in ${LOCK_FILE}.`);
  }
  if (
    !Array.isArray(raw.fingerprintedFiles) ||
    !raw.fingerprintedFiles.every(
      (entry) =>
        typeof entry === "string" &&
        entry.length > 0 &&
        !path.isAbsolute(entry) &&
        !entry.split(/[\\/]/).includes("..")
    )
  ) {
    issues.push(`Invalid fingerprintedFiles in ${LOCK_FILE}: must be an array of safe relative paths.`);
  }
  if (typeof raw.verifyCommand !== "string") {
    issues.push(`Missing or invalid verifyCommand in ${LOCK_FILE}.`);
  }

  if (issues.length > 0) {
    return { issues };
  }

  return {
    manifest: raw as unknown as LockManifest,
    issues: []
  };
}

function parseLockManifestFile(lockPath: string): {
  exists: boolean;
  manifest?: LockManifest;
  issues: string[];
} {
  if (!fs.existsSync(lockPath)) {
    return { exists: false, issues: [] };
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
  const parsed = parseLockManifestFile(resolveLockPath(cwd));
  return parsed.manifest ?? null;
}

export function checkLockStatus(cwd = process.cwd()): LockCheckResult {
  const rootDir = path.resolve(cwd);
  const lockPath = resolveLockPath(rootDir);
  const workspace = resolveWorkspace(rootDir);
  const parsed = parseLockManifestFile(lockPath);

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

  if (!fs.existsSync(workspace.contractPath)) {
    contractTampered = true;
    issues.push(`Locked contract ${CONTRACT_FILE} is missing — contract was deleted or moved after locking.`);
  } else {
    currentContractSha256 = computeFileSha256(workspace.contractPath);
    if (currentContractSha256.toLowerCase() !== manifest.contractSha256.toLowerCase()) {
      contractTampered = true;
      issues.push(
        `Contract tamper detected: ${CONTRACT_FILE} SHA-256 (${currentContractSha256.slice(0, 12)}) does not match locked SHA-256 (${manifest.contractSha256.slice(0, 12)}).`
      );
    }
  }

  const currentFingerprint = computeWorkspaceFingerprint(rootDir, manifest.fingerprintedFiles);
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
    `${style("vibecode-anything lock", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${style(badge.label, badge.color, useColor)} ${style(m.name, ANSI.bold, useColor)}`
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
    lines.push(`Project: ${style(m.name, ANSI.bold, useColor)} (${m.domain}) | Locked: ${m.lockedAt}`);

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
