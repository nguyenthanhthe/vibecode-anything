/**
 * Zero-dependency Project Intelligence & Auto-Discovery engine for `vibecode-anything`.
 *
 * Safely inspects a project workspace (with strict depth/file/size bounds, symlink
 * traversal protection, and zero-secret guarantees) to detect ecosystems, manifests,
 * frameworks, entrypoints, HTTP/web routes, API spec artifacts, inferred ports,
 * suggested domains/slices, and ready-to-run `lock` / `ingest` commands.
 */

import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import type { Domain, IngestDomain } from "../core/types.js";
import {
  MAX_ROUTE_FILE_BYTES,
  extractFileSystemRoutes,
  extractRoutesFromSource,
  safeReadTextFile
} from "./routes.js";
import type { DiscoveredRoute } from "./routes.js";

export type { DiscoveredRoute, RouteKind } from "./routes.js";

export const DEFAULT_MAX_DEPTH = 6;
export const MAX_ALLOWED_DEPTH = 12;
export const DEFAULT_MAX_FILES = 500;
export const MAX_ALLOWED_FILES = 2000;
export const MAX_ALLOWED_FILE_BYTES = 1024 * 1024;

export const IGNORED_DISCOVERY_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".vibecode",
  "dist",
  "build",
  "out",
  ".next",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  "coverage",
  ".turbo",
  ".cache"
]);

export type FrameworkEcosystem = "node" | "python" | "rust" | "go" | "generic";
export type FrameworkCategory = "api" | "web" | "fullstack" | "cli";
export type EntrypointKind = "cli" | "repo" | "server" | "script";
export type SpecKind = "openapi" | "graphql" | "postman" | "http-file" | "har";
export type ManifestKind =
  | "package.json"
  | "pyproject.toml"
  | "requirements.txt"
  | "Cargo.toml"
  | "go.mod"
  | "Makefile";

export interface DiscoveredManifest {
  kind: ManifestKind;
  path: string;
  name?: string;
  version?: string;
  scripts?: Record<string, string>;
  targets?: string[];
}

export interface DiscoveredFramework {
  id: string;
  name: string;
  ecosystem: FrameworkEcosystem;
  category: FrameworkCategory;
  evidence: string[];
}

export interface DiscoveredEntrypoint {
  kind: EntrypointKind;
  name: string;
  path?: string;
  command?: string;
  source: string;
}

export interface DiscoveredSpec {
  kind: SpecKind;
  path: string;
  ingestDomain: IngestDomain;
  format?: string;
}

export interface DiscoveredSliceSuggestion {
  id: string;
  title: string;
  domain: Domain;
  priority: number;
  items: string[];
  reason: string;
}

export interface DiscoveryCommandSuggestion {
  label: string;
  action: "lock" | "ingest";
  domain: IngestDomain;
  command: string;
  reason: string;
}

export interface DiscoveryScanStats {
  filesScanned: number;
  directoriesVisited: number;
  truncated: boolean;
  symlinksSkipped: number;
  oversizedFilesSkipped: number;
}

export interface ProjectDiscoveryReport {
  ok: true;
  schemaVersion: "1.0.0";
  rootDir: string;
  projectName: string;
  ecosystems: string[];
  manifests: DiscoveredManifest[];
  frameworks: DiscoveredFramework[];
  entrypoints: DiscoveredEntrypoint[];
  routes: DiscoveredRoute[];
  specs: DiscoveredSpec[];
  ports: number[];
  suggestedDomains: Domain[];
  primaryDomain: Domain | null;
  slices: DiscoveredSliceSuggestion[];
  commands: DiscoveryCommandSuggestion[];
  stats: DiscoveryScanStats;
  warnings: string[];
}

export interface DiscoverProjectOptions {
  maxDepth?: number;
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface FormatPrettyDiscoveryOptions {
  color?: boolean;
  maxRoutes?: number;
  maxCommands?: number;
}

interface ScannedFile {
  absPath: string;
  relPath: string;
  baseName: string;
  ext: string;
  size: number;
}

interface FrameworkMeta {
  id: string;
  name: string;
  ecosystem: FrameworkEcosystem;
  category: FrameworkCategory;
}

const FRAMEWORK_CATALOG: Readonly<Record<string, FrameworkMeta>> = {
  express: { id: "express", name: "Express", ecosystem: "node", category: "api" },
  fastify: { id: "fastify", name: "Fastify", ecosystem: "node", category: "api" },
  hono: { id: "hono", name: "Hono", ecosystem: "node", category: "api" },
  koa: { id: "koa", name: "Koa", ecosystem: "node", category: "api" },
  nextjs: { id: "nextjs", name: "Next.js", ecosystem: "node", category: "fullstack" },
  vite: { id: "vite", name: "Vite", ecosystem: "node", category: "web" },
  react: { id: "react", name: "React", ecosystem: "node", category: "web" },
  vue: { id: "vue", name: "Vue", ecosystem: "node", category: "web" },
  svelte: { id: "svelte", name: "Svelte", ecosystem: "node", category: "web" },
  nestjs: { id: "nestjs", name: "NestJS", ecosystem: "node", category: "api" },
  commander: { id: "commander", name: "Commander", ecosystem: "node", category: "cli" },
  yargs: { id: "yargs", name: "Yargs", ecosystem: "node", category: "cli" },
  cac: { id: "cac", name: "CAC", ecosystem: "node", category: "cli" },
  fastapi: { id: "fastapi", name: "FastAPI", ecosystem: "python", category: "api" },
  flask: { id: "flask", name: "Flask", ecosystem: "python", category: "api" },
  django: { id: "django", name: "Django", ecosystem: "python", category: "fullstack" },
  typer: { id: "typer", name: "Typer", ecosystem: "python", category: "cli" },
  click: { id: "click", name: "Click", ecosystem: "python", category: "cli" },
  axum: { id: "axum", name: "Axum", ecosystem: "rust", category: "api" },
  actix: { id: "actix", name: "Actix", ecosystem: "rust", category: "api" },
  clap: { id: "clap", name: "Clap", ecosystem: "rust", category: "cli" },
  gin: { id: "gin", name: "Gin", ecosystem: "go", category: "api" },
  fiber: { id: "fiber", name: "Fiber", ecosystem: "go", category: "api" },
  cobra: { id: "cobra", name: "Cobra", ecosystem: "go", category: "cli" }
};

const NODE_DEP_TO_FRAMEWORK: Readonly<Record<string, string>> = {
  express: "express",
  fastify: "fastify",
  hono: "hono",
  koa: "koa",
  "@koa/router": "koa",
  "koa-router": "koa",
  next: "nextjs",
  vite: "vite",
  react: "react",
  "react-dom": "react",
  vue: "vue",
  nuxt: "vue",
  svelte: "svelte",
  "@sveltejs/kit": "svelte",
  "@nestjs/core": "nestjs",
  "@nestjs/common": "nestjs",
  commander: "commander",
  yargs: "yargs",
  cac: "cac"
};

const PYTHON_DEP_TO_FRAMEWORK: Readonly<Record<string, string>> = {
  fastapi: "fastapi",
  flask: "flask",
  django: "django",
  typer: "typer",
  click: "click"
};

const RUST_DEP_TO_FRAMEWORK: Readonly<Record<string, string>> = {
  axum: "axum",
  "actix-web": "actix",
  actix: "actix",
  clap: "clap"
};

const ENV_EXAMPLE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const SECRET_EXACT_NAMES = new Set([
  ".envrc",
  ".npmrc",
  ".pypirc",
  ".netrc",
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
const SECRET_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".crt"]);
const DANGEROUS_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXCLUDED_MANIFEST_SEGMENTS = new Set([".git", ".vibecode", ".vibecode-vault", "node_modules"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)/;
const SHELL_UNSAFE_PATH_RE = /[\x00-\x1f\x7f$`;&|<>()'"\\!%^*?~#{}[\]]/;
const SHELL_UNSAFE_COMMAND_ARG_RE = /[\x00-\x1f\x7f$`;&|<>()'"\\!%]/;
const SAFE_BIN_NAME_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const SAFE_CARGO_BIN_NAME_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_PY_SCRIPT_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_PY_ENTRY_TARGET_RE = /^[A-Za-z0-9_.:-]+$/;
const MAX_DISPLAY_NAME_LENGTH = 256;

const SOURCE_SCAN_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".py",
  ".go",
  ".rs"
]);

const ROUTE_SOURCE_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".py"
]);

const SKIP_JSON_SPEC_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.check.json",
  "tsconfig.build.json",
  "jsconfig.json",
  "composer.json",
  "deno.json",
  "deno.jsonc"
]);

const NOTABLE_SCRIPT_NAMES = new Set([
  "dev",
  "start",
  "serve",
  "server",
  "preview",
  "api",
  "web",
  "cli",
  "run"
]);

const COMMON_REPO_ENTRY_FILES = new Set([
  "src/index.ts",
  "src/index.js",
  "src/index.mts",
  "src/index.mjs",
  "index.ts",
  "index.js",
  "src/lib.rs"
]);

const TEST_OR_FIXTURE_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures)\//i;
const TEST_FILENAME_RE = /\.(?:test|spec|stories|d)\.[a-z0-9]+$/i;
const EXAMPLE_PATH_RE = /(?:^|\/)(?:examples?|demos?|samples?|benchmarks?)\//i;
const MAKEFILE_NAMES = new Set(["makefile", "gnumakefile"]);
const REQUIREMENTS_FILE_RE = /^requirements(?:-[a-z0-9._-]+)?\.txt$/i;

const OPENAPI_YAML_HEADER_RE = /^\s*(?:openapi|swagger)\s*:/m;
const ENV_PORT_LINE_RE = /^\s*(?:export\s+)?(?:[A-Z0-9_]*_)?PORT\s*=\s*["']?(\d{1,5})["']?\s*(?:#.*)?$/;

// Bounded, linear-time (ReDoS-safe) port extraction patterns.
const PORT_LISTEN_RE = /\.listen\(\s*(?:process\.env\.[A-Z0-9_]{1,64}\s*(?:\|\||\?\?)\s*)?(\d{1,5})\b/g;
const PORT_LISTEN_OBJ_RE = /\.listen\(\s*\{[^{}]{0,120}\bport\s*:\s*(?:Number\()?\s*(\d{1,5})\b/g;
const PORT_ENV_ASSIGN_RE = /\b(?:[A-Z0-9_]{0,64}_)?PORT\s*=\s*["']?(\d{1,5})["']?/g;
const PORT_FALLBACK_RE = /\bPORT\s*(?:\|\||\?\?)\s*["']?(\d{1,5})["']?/g;
const PORT_KV_RE = /\bport\s*[:=]\s*["']?(\d{1,5})["']?/gi;
const PORT_FLAG_RE = /--port(?:=|\s+)(\d{1,5})\b/g;
const PORT_SHORT_FLAG_RE =
  /\b(?:uvicorn|gunicorn|flask|next|vite|fastapi|serve|http-server)\b[^\r\n;]{0,120}\s-p\s+(\d{1,5})\b/g;
const PORT_LOCALHOST_RE = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})\b/g;
const PORT_GO_LISTEN_RE = /ListenAndServe\(\s*"[^":\r\n]{0,40}:(\d{1,5})"/g;
const PORT_PY_ENV_RE = /os\.(?:getenv|environ\.get)\(\s*["']PORT["']\s*,\s*["']?(\d{1,5})["']?\s*\)/g;

const SERVER_LISTEN_HINT_RE =
  /(?:\.listen\(|createServer\(|uvicorn\.run\(|app\.run\(|Bun\.serve\(|Deno\.serve\(|ListenAndServe\(|axum::serve\(|HttpServer::new\()/;

// Secret sanitization for displayed scripts/commands (ReDoS-safe, defense-in-depth).
const SANITIZE_VAULT_RE =
  /(?:^|(?<=[\s"'`<>()[\]{}]))[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const SANITIZE_VAULT_FILE_RE =
  /(?:^|(?<=[\s"'`<>()[\]{}]))(?:[A-Za-z]:\\|\/|\.?\.?[\\/])[^\s"'`<>()[\]{}]*holdouts?(?:-[A-Za-z0-9._-]+)?\.json/gi;
const SANITIZE_URL_AUTH_RE = /(\b[a-z][a-z0-9+.-]{0,24}:\/\/)([^@\s"'`<>/?#]{1,512})(@)/gi;
const SANITIZE_ENV_SECRET_RE =
  /(\b[A-Z0-9_]{0,64}(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|AUTH_KEY|CLIENT_SECRET|ACCESS_KEY|JWT|SESSION_KEY|CREDENTIAL)[A-Z0-9_]{0,32}\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`;|&]+)/gi;
const SANITIZE_COOKIE_RE =
  /(["']?\b(?:set-cookie|cookie)\b["']?\s*[:=]\s*["']?)([^\r\n"'`}]+)/gi;
const SANITIZE_HEADER_SECRET_RE =
  /(\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|api[_-]?key|apikey)\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic|token|digest|apikey)\s+)?[^\s'",;})&#]+)/gi;
const SANITIZE_BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{3,})/gi;
const SANITIZE_BASIC_RE = /(\bBasic\s+)([A-Za-z0-9._~+/=-]{6,}|[^:\s"'`<>]+:[^\s"'`<>]+)/gi;
const SANITIZE_QUERY_SECRET_RE =
  /([?&](?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|key|x[-_]api[-_]key|x[-_]auth[-_]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)=)([^&#\s"'`<>]+)/gi;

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

function ownLookup<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeDisplayName(value: string): string {
  return sanitizeText(value.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim()).slice(0, MAX_DISPLAY_NAME_LENGTH);
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function canonicalFsKey(absPath: string): string {
  return process.platform === "win32" ? absPath.toLowerCase() : absPath;
}

function isInsideRoot(targetRealPath: string, rootRealPath: string): boolean {
  const rootCmp = canonicalFsKey(rootRealPath);
  const targetCmp = canonicalFsKey(targetRealPath);
  const rel = path.relative(rootCmp, targetCmp);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === "..") return false;
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) return false;
  return true;
}

function toPosixRel(rootDir: string, absPath: string): string {
  const rel = path.relative(rootDir, absPath);
  return rel.split(path.sep).join("/").replace(/^\.\//, "");
}

function normalizeRelPosix(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function hasIgnoredPathSegment(posixRel: string, ignored: ReadonlySet<string>): boolean {
  for (const segment of posixRel.split("/")) {
    if (segment && ignored.has(segment)) return true;
  }
  return false;
}

function resolveSafeWorkspaceRelPath(
  baseDirAbs: string,
  candidate: string,
  realRoot: string
): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed) || UNC_PREFIX_RE.test(trimmed) || trimmed.startsWith("/")) {
    return null;
  }

  // Normalize backslashes before resolving so `..\\..\\evil.sh` is rejected on POSIX as well as Windows.
  const posixCandidate = trimmed.replace(/\\/g, "/");
  const resolved = path.resolve(baseDirAbs, posixCandidate);
  if (!isInsideRoot(resolved, realRoot)) return null;

  let targetExists = false;
  try {
    const lstat = fs.lstatSync(resolved);
    targetExists = true;
    let targetReal: string;
    try {
      targetReal = fs.realpathSync(resolved);
    } catch {
      // Broken symlink or unreadable target -> reject.
      return null;
    }
    if (!isInsideRoot(targetReal, realRoot)) return null;
    let targetStat: fs.Stats;
    try {
      targetStat = lstat.isSymbolicLink() ? fs.statSync(targetReal) : lstat;
    } catch {
      return null;
    }
    if (!targetStat.isFile()) return null;
    const realRel = toPosixRel(realRoot, targetReal);
    if (
      !realRel ||
      realRel === "." ||
      hasIgnoredPathSegment(realRel, EXCLUDED_MANIFEST_SEGMENTS) ||
      isSecretFilePath(path.posix.basename(realRel), realRel)
    ) {
      return null;
    }
  } catch {
    targetExists = false;
  }

  if (!targetExists) {
    // Walk up to nearest existing ancestor so symlinked parent directories (`escape-link/not-built.js`) cannot escape.
    let ancestor = resolved;
    while (true) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
      try {
        const ancestorReal = fs.realpathSync(ancestor);
        if (!isInsideRoot(ancestorReal, realRoot)) return null;
        break;
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }

  const rel = toPosixRel(realRoot, resolved);
  if (
    !rel ||
    rel === "." ||
    rel.split("/").includes("..") ||
    hasIgnoredPathSegment(rel, EXCLUDED_MANIFEST_SEGMENTS) ||
    isSecretFilePath(path.posix.basename(rel), rel)
  ) {
    return null;
  }
  return rel;
}

function isEnvExampleFile(baseName: string): boolean {
  return ENV_EXAMPLE_NAMES.has(baseName.toLowerCase());
}

function isSecretFilePath(baseName: string, relPath: string): boolean {
  const lowerName = baseName.toLowerCase();
  const lowerRel = relPath.toLowerCase();
  if (isEnvExampleFile(lowerName)) return false;
  if (lowerName === ".env" || lowerName.startsWith(".env.")) return true;
  if (SECRET_EXACT_NAMES.has(lowerName)) return true;
  const ext = path.posix.extname(lowerName);
  if (SECRET_EXTS.has(ext)) return true;
  if (lowerRel.includes(".vibecode-vault")) return true;
  if (lowerName === "holdouts.json" || /^holdout-[a-z0-9._-]+\.json$/i.test(lowerName)) return true;
  if (lowerName.includes(".secret")) return true;
  return false;
}

function isTestOrFixturePath(relPath: string): boolean {
  return TEST_OR_FIXTURE_PATH_RE.test(relPath) || TEST_FILENAME_RE.test(relPath);
}

function sanitizeText(text: string): string {
  let out = String(text ?? "");

  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (envVault) {
    const resolvedVault = path.resolve(envVault);
    let realVault: string | undefined;
    try {
      realVault = fs.realpathSync(resolvedVault);
    } catch {
      realVault = undefined;
    }
    const vaultVariants = new Set<string>([
      envVault,
      resolvedVault,
      envVault.replace(/\\/g, "/"),
      resolvedVault.replace(/\\/g, "/"),
      ...(realVault ? [realVault, realVault.replace(/\\/g, "/")] : [])
    ]);
    for (const variant of vaultVariants) {
      if (!variant || variant.length < 3 || variant === "." || variant === "..") continue;
      if (path.parse(variant).root === variant) continue;
      const needle = process.platform === "win32" ? variant.toLowerCase() : variant;
      const haystack = process.platform === "win32" ? out.toLowerCase() : out;
      if (!haystack.includes(needle)) continue;
      const re = new RegExp(
        `${escapeRegExp(variant)}[^\\s"'\`<>()[\\]{}]{0,512}`,
        process.platform === "win32" ? "gi" : "g"
      );
      out = out.replace(re, "[REDACTED_VAULT]");
    }
  }

  const lower = out.toLowerCase();
  if (lower.includes(".vibecode-vault")) {
    out = out.replace(SANITIZE_VAULT_RE, "[REDACTED_VAULT]");
  }
  if (lower.includes("holdout")) {
    out = out.replace(SANITIZE_VAULT_FILE_RE, "[REDACTED_VAULT]");
  }
  if (out.includes("://")) {
    out = out.replace(SANITIZE_URL_AUTH_RE, "$1[REDACTED]$3");
  }
  out = out
    .replace(SANITIZE_ENV_SECRET_RE, "$1[REDACTED]")
    .replace(SANITIZE_QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(SANITIZE_COOKIE_RE, "$1[REDACTED]")
    .replace(SANITIZE_HEADER_SECRET_RE, "$1[REDACTED]")
    .replace(SANITIZE_BEARER_RE, "$1[REDACTED]")
    .replace(SANITIZE_BASIC_RE, "$1[REDACTED]");
  return out;
}

function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function collectRegexPorts(text: string, regex: RegExp, ports: Set<number>): void {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const port = Number.parseInt(match[1], 10);
    if (isValidTcpPort(port)) ports.add(port);
  }
}

function extractPortsFromText(text: string, ports: Set<number>, mode: "script" | "source" | "env-example"): void {
  if (!text) return;

  if (mode === "env-example") {
    for (const line of text.split(/\r\n|\r|\n/)) {
      const m = ENV_PORT_LINE_RE.exec(line);
      if (m) {
        const port = Number.parseInt(m[1], 10);
        if (isValidTcpPort(port)) ports.add(port);
      }
    }
    return;
  }

  collectRegexPorts(text, PORT_FLAG_RE, ports);
  collectRegexPorts(text, PORT_SHORT_FLAG_RE, ports);
  collectRegexPorts(text, PORT_ENV_ASSIGN_RE, ports);
  collectRegexPorts(text, PORT_LOCALHOST_RE, ports);

  if (mode === "source") {
    collectRegexPorts(text, PORT_LISTEN_RE, ports);
    collectRegexPorts(text, PORT_LISTEN_OBJ_RE, ports);
    collectRegexPorts(text, PORT_FALLBACK_RE, ports);
    collectRegexPorts(text, PORT_KV_RE, ports);
    collectRegexPorts(text, PORT_GO_LISTEN_RE, ports);
    collectRegexPorts(text, PORT_PY_ENV_RE, ports);
  }
}

function isRuntimeCodePath(p: string): boolean {
  const lower = p.toLowerCase();
  return !lower.endsWith(".d.ts") && !lower.endsWith(".d.mts") && !lower.endsWith(".d.cts");
}

function extractPackageExportsTargets(exportsField: unknown, out: string[], depth = 0): void {
  if (depth > 6 || exportsField === null || exportsField === undefined) return;
  if (typeof exportsField === "string") {
    if (isRuntimeCodePath(exportsField)) out.push(exportsField);
    return;
  }
  if (Array.isArray(exportsField)) {
    for (const item of exportsField) extractPackageExportsTargets(item, out, depth + 1);
    return;
  }
  if (!isRecord(exportsField)) return;

  const keys = Object.keys(exportsField).filter((k) => !DANGEROUS_OBJECT_KEYS.has(k));
  const isSubpathMap = keys.some((k) => k.startsWith("."));
  if (isSubpathMap) {
    // Prefer root `.` export first, then remaining subpaths in deterministic order.
    const sorted = [...keys].sort((a, b) => {
      if (a === ".") return -1;
      if (b === ".") return 1;
      return a.localeCompare(b);
    });
    for (const subpath of sorted) {
      if (subpath.includes("*")) continue;
      extractPackageExportsTargets(exportsField[subpath], out, depth + 1);
    }
    return;
  }

  // Conditional exports object: prefer runtime targets before fallback, never `types`.
  const priorityKeys = ["import", "node", "default", "require", "module"];
  for (const key of priorityKeys) {
    if (Object.prototype.hasOwnProperty.call(exportsField, key)) {
      const before = out.length;
      extractPackageExportsTargets(exportsField[key], out, depth + 1);
      if (out.length > before) return;
    }
  }
}

function buildCliCommandForFile(relPath: string): string | null {
  if (SHELL_UNSAFE_PATH_RE.test(relPath)) return null;
  const ext = path.posix.extname(relPath).toLowerCase();
  const quoted = /\s/.test(relPath) ? `"${relPath}"` : relPath;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts" || ext === ".mts") {
    return `node ${quoted}`;
  }
  if (ext === ".py") return `python ${quoted}`;
  if (ext === ".sh") return `sh ${quoted}`;
  return `./${quoted}`;
}

function stripTomlInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function parseTomlQuotedString(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function extractPythonDepName(spec: string): string | null {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("-")) return null;
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(trimmed);
  return match ? match[1].toLowerCase() : null;
}

interface ParsedPyproject {
  name?: string;
  version?: string;
  deps: Set<string>;
  scripts: Record<string, string>;
}

function parsePyprojectToml(content: string): ParsedPyproject {
  const result: ParsedPyproject = { deps: new Set(), scripts: {} };
  let section = "";
  let inDepsArray = false;

  for (const rawLine of content.split(/\r\n|\r|\n/)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]") && !inDepsArray) {
      section = line.replace(/^\[+|\]+$/g, "").trim().toLowerCase();
      continue;
    }

    if (inDepsArray) {
      for (const match of line.matchAll(/["']([^"']+)["']/g)) {
        const dep = extractPythonDepName(match[1]);
        if (dep && !DANGEROUS_OBJECT_KEYS.has(dep)) result.deps.add(dep);
      }
      if (line.includes("]")) inDepsArray = false;
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    const keyLower = key.toLowerCase();
    const val = line.slice(eqIdx + 1).trim();

    if (section === "project" || section === "tool.poetry") {
      if (keyLower === "name" && !result.name) {
        result.name = parseTomlQuotedString(val) ?? undefined;
      } else if (keyLower === "version" && !result.version) {
        result.version = parseTomlQuotedString(val) ?? undefined;
      } else if (keyLower === "dependencies" && val.startsWith("[")) {
        for (const match of val.matchAll(/["']([^"']+)["']/g)) {
          const dep = extractPythonDepName(match[1]);
          if (dep && !DANGEROUS_OBJECT_KEYS.has(dep)) result.deps.add(dep);
        }
        if (!val.includes("]")) inDepsArray = true;
      }
    } else if (section === "tool.poetry.dependencies" || section.startsWith("tool.poetry.group.")) {
      if (keyLower !== "python" && !DANGEROUS_OBJECT_KEYS.has(keyLower)) result.deps.add(keyLower);
    } else if (section === "project.optional-dependencies") {
      if (val.startsWith("[")) {
        for (const match of val.matchAll(/["']([^"']+)["']/g)) {
          const dep = extractPythonDepName(match[1]);
          if (dep && !DANGEROUS_OBJECT_KEYS.has(dep)) result.deps.add(dep);
        }
        if (!val.includes("]")) inDepsArray = true;
      }
    } else if (section === "project.scripts" || section === "tool.poetry.scripts") {
      const target = parseTomlQuotedString(val);
      if (target && !DANGEROUS_OBJECT_KEYS.has(key) && SAFE_PY_SCRIPT_NAME_RE.test(key)) {
        result.scripts[key] = sanitizeText(target.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim());
      }
    }
  }

  return result;
}

function parseRequirementsTxt(content: string): Set<string> {
  const deps = new Set<string>();
  for (const rawLine of content.split(/\r\n|\r|\n/)) {
    const clean = rawLine.split("#")[0].trim();
    const dep = extractPythonDepName(clean);
    if (dep && !DANGEROUS_OBJECT_KEYS.has(dep)) deps.add(dep);
  }
  return deps;
}

interface ParsedCargoToml {
  name?: string;
  version?: string;
  deps: Set<string>;
  bins: Array<{ name: string; path?: string }>;
}

function parseCargoToml(content: string): ParsedCargoToml {
  const result: ParsedCargoToml = { deps: new Set(), bins: [] };
  let section = "";
  let currentBin: { name?: string; path?: string } | null = null;

  const flushBin = (): void => {
    if (currentBin && currentBin.name) {
      result.bins.push({ name: currentBin.name, ...(currentBin.path ? { path: currentBin.path } : {}) });
    }
    currentBin = null;
  };

  for (const rawLine of content.split(/\r\n|\r|\n/)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith("[[") && line.endsWith("]]")) {
      flushBin();
      section = line.slice(2, -2).trim().toLowerCase();
      if (section === "bin") currentBin = {};
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      flushBin();
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    const keyLower = key.toLowerCase();
    const val = line.slice(eqIdx + 1).trim();

    if (section === "package") {
      if (keyLower === "name" && !result.name) result.name = parseTomlQuotedString(val) ?? undefined;
      if (keyLower === "version" && !result.version) result.version = parseTomlQuotedString(val) ?? undefined;
    } else if (section === "dependencies" || section === "dev-dependencies" || section === "build-dependencies") {
      if (!DANGEROUS_OBJECT_KEYS.has(keyLower)) result.deps.add(keyLower);
    } else if (section === "bin" && currentBin) {
      if (keyLower === "name") currentBin.name = parseTomlQuotedString(val) ?? undefined;
      if (keyLower === "path") currentBin.path = parseTomlQuotedString(val) ?? undefined;
    }
  }
  flushBin();

  return result;
}

interface ParsedGoMod {
  modulePath?: string;
  requires: string[];
}

function parseGoMod(content: string): ParsedGoMod {
  const result: ParsedGoMod = { requires: [] };
  let inRequireBlock = false;

  for (const rawLine of content.split(/\r\n|\r|\n/)) {
    const clean = rawLine.split("//")[0].trim();
    if (!clean) continue;

    if (inRequireBlock) {
      if (clean === ")") {
        inRequireBlock = false;
        continue;
      }
      const mod = clean.split(/\s+/)[0];
      if (mod) result.requires.push(mod);
      continue;
    }

    if (clean.startsWith("module ")) {
      const mod = clean.slice(7).trim().replace(/^["']|["']$/g, "");
      if (mod) result.modulePath = mod;
      continue;
    }

    if (clean === "require (" || clean.startsWith("require (")) {
      inRequireBlock = true;
      continue;
    }

    if (clean.startsWith("require ")) {
      const mod = clean.slice(8).trim().split(/\s+/)[0];
      if (mod) result.requires.push(mod);
    }
  }

  return result;
}

function parseMakefileTargets(content: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  const targetRe = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?![=:])/;

  for (const rawLine of content.split(/\r\n|\r|\n/)) {
    if (!rawLine || rawLine.startsWith("\t") || rawLine.startsWith(" ") || rawLine.startsWith("#")) {
      continue;
    }
    const match = targetRe.exec(rawLine);
    if (!match) continue;
    const target = match[1];
    if (!seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  }

  return targets;
}

function detectSpecsFromJson(doc: unknown, relPath: string): DiscoveredSpec | null {
  if (!isRecord(doc)) return null;

  // OpenAPI / Swagger JSON
  if (
    (Object.prototype.hasOwnProperty.call(doc, "openapi") && typeof doc.openapi === "string") ||
    (Object.prototype.hasOwnProperty.call(doc, "swagger") && typeof doc.swagger === "string")
  ) {
    return {
      kind: "openapi",
      path: relPath,
      ingestDomain: "api",
      format: "json"
    };
  }

  // Postman Collection v2.x
  if (Object.prototype.hasOwnProperty.call(doc, "info") && isRecord(doc.info)) {
    const schemaStr =
      Object.prototype.hasOwnProperty.call(doc.info, "schema") && typeof doc.info.schema === "string"
        ? doc.info.schema
        : "";
    if (
      (Object.prototype.hasOwnProperty.call(doc.info, "_postman_id") && typeof doc.info._postman_id === "string") ||
      schemaStr.includes("schema.getpostman.com")
    ) {
      return {
        kind: "postman",
        path: relPath,
        ingestDomain: "postman",
        format: "json"
      };
    }
  }

  // GraphQL Introspection JSON
  const schemaObj =
    Object.prototype.hasOwnProperty.call(doc, "data") &&
    isRecord(doc.data) &&
    Object.prototype.hasOwnProperty.call(doc.data, "__schema") &&
    isRecord(doc.data.__schema)
      ? doc.data.__schema
      : Object.prototype.hasOwnProperty.call(doc, "__schema") && isRecord(doc.__schema)
        ? doc.__schema
        : null;
  if (schemaObj && Object.prototype.hasOwnProperty.call(schemaObj, "types") && Array.isArray(schemaObj.types)) {
    return {
      kind: "graphql",
      path: relPath,
      ingestDomain: "graphql",
      format: "introspection-json"
    };
  }

  return null;
}

function detectFrameworksFromSourceImports(
  content: string,
  ext: string,
  relPath: string,
  addFramework: (id: string, evidence: string) => void
): void {
  if (ext === ".py") {
    if (/^\s*(?:from\s+fastapi\b|import\s+fastapi\b)/m.test(content)) addFramework("fastapi", `import in ${relPath}`);
    if (/^\s*(?:from\s+flask\b|import\s+flask\b)/m.test(content)) addFramework("flask", `import in ${relPath}`);
    if (/^\s*(?:from\s+django\b|import\s+django\b)/m.test(content)) addFramework("django", `import in ${relPath}`);
    if (/^\s*(?:from\s+typer\b|import\s+typer\b)/m.test(content)) addFramework("typer", `import in ${relPath}`);
    if (/^\s*(?:from\s+click\b|import\s+click\b)/m.test(content)) addFramework("click", `import in ${relPath}`);
    return;
  }

  if (ext === ".rs") {
    if (/^\s*use\s+axum\b/m.test(content)) addFramework("axum", `import in ${relPath}`);
    if (/^\s*use\s+actix_web\b/m.test(content)) addFramework("actix", `import in ${relPath}`);
    if (/^\s*use\s+clap\b/m.test(content)) addFramework("clap", `import in ${relPath}`);
    return;
  }

  if (ext === ".go") {
    if (/^\s*(?:import\s+)?(?:[A-Za-z0-9_.]+\s+)?"github\.com\/gin-gonic\/gin"/m.test(content)) {
      addFramework("gin", `import in ${relPath}`);
    }
    if (/^\s*(?:import\s+)?(?:[A-Za-z0-9_.]+\s+)?"github\.com\/gofiber\/fiber(?:\/[^"]*)?"/m.test(content)) {
      addFramework("fiber", `import in ${relPath}`);
    }
    if (/^\s*(?:import\s+)?(?:[A-Za-z0-9_.]+\s+)?"github\.com\/spf13\/cobra"/m.test(content)) {
      addFramework("cobra", `import in ${relPath}`);
    }
    return;
  }

  // Line-anchored JS/TS imports and CommonJS requires so string literals never trigger false positives.
  const jsImportChecks: ReadonlyArray<[string, RegExp]> = [
    [
      "express",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["']express["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["']express["']\s*\))/m
    ],
    [
      "fastify",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["']fastify["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["']fastify["']\s*\))/m
    ],
    [
      "hono",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["']hono(?:\/[^"']*)?["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["']hono["']\s*\))/m
    ],
    [
      "koa",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["'](?:koa|@koa\/router|koa-router)["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["'](?:koa|@koa\/router|koa-router)["']\s*\))/m
    ],
    ["nestjs", /^\s*import\b[^\r\n;]{0,160}\bfrom\s+["']@nestjs\/(?:core|common)["']/m],
    [
      "commander",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["']commander["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["']commander["']\s*\))/m
    ],
    [
      "yargs",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["']yargs(?:\/[^"']*)?["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["']yargs["']\s*\))/m
    ],
    [
      "cac",
      /^\s*(?:import\b[^\r\n;]{0,160}\bfrom\s+["']cac["']|(?:const|let|var)\b[^\r\n;]{0,80}=\s*require\(\s*["']cac["']\s*\))/m
    ]
  ];
  for (const [fwId, pattern] of jsImportChecks) {
    if (pattern.test(content)) addFramework(fwId, `import in ${relPath}`);
  }
}

function isShellSafeCommandArg(value: string): boolean {
  if (!value || CONTROL_CHAR_RE.test(value)) return false;
  return !SHELL_UNSAFE_COMMAND_ARG_RE.test(value);
}

function isShellSafeCliSource(value: string): boolean {
  if (!value || CONTROL_CHAR_RE.test(value)) return false;
  // Allow only clean space-wrapping double quotes like `node "dir with space/cli.js"`, never shell metacharacters.
  if (/[`$;|&<>'\\!%()]/.test(value)) return false;
  const quoteCount = (value.match(/"/g) ?? []).length;
  if (quoteCount % 2 !== 0) return false;
  return true;
}

function shellQuote(value: string): string {
  const clean = sanitizeText(value.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim());
  if (/^[A-Za-z0-9_./:@-]+$/.test(clean)) return clean;
  return `"${clean.replace(/[\\"$`!]/g, "\\$&")}"`;
}

function slugifySliceSuffix(value: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || "core";
}

function buildDomainRanking(params: {
  frameworks: readonly DiscoveredFramework[];
  entrypoints: readonly DiscoveredEntrypoint[];
  routes: readonly DiscoveredRoute[];
  specs: readonly DiscoveredSpec[];
  manifests: readonly DiscoveredManifest[];
}): Domain[] {
  const scores: Record<"cli" | "api" | "web" | "repo", number> = {
    cli: 0,
    api: 0,
    web: 0,
    repo: 0
  };

  const hasRootCliBin = params.entrypoints.some(
    (e) => e.kind === "cli" && (e.source === "package.json" || e.source === "pyproject.toml" || e.source === "Cargo.toml")
  );
  if (hasRootCliBin) scores.cli += 12;
  else if (params.entrypoints.some((e) => e.kind === "cli")) scores.cli += 8;
  if (params.frameworks.some((f) => f.category === "cli")) scores.cli += 6;

  const nonExampleApiRoutes = params.routes.filter((r) => r.kind === "api" && !EXAMPLE_PATH_RE.test(r.source));
  const exampleApiRoutes = params.routes.filter((r) => r.kind === "api" && EXAMPLE_PATH_RE.test(r.source));
  const nonExampleSpecs = params.specs.filter((s) => !EXAMPLE_PATH_RE.test(s.path));
  const exampleSpecs = params.specs.filter((s) => EXAMPLE_PATH_RE.test(s.path));

  if (nonExampleApiRoutes.length > 0) scores.api += 11;
  else if (exampleApiRoutes.length > 0) scores.api += 3;
  if (nonExampleSpecs.length > 0) scores.api += 9;
  else if (exampleSpecs.length > 0) scores.api += 3;
  if (params.frameworks.some((f) => f.category === "api")) scores.api += 10;
  if (params.frameworks.some((f) => f.category === "fullstack") && nonExampleApiRoutes.length > 0) scores.api += 4;

  const nonExampleWebRoutes = params.routes.filter((r) => r.kind === "web" && !EXAMPLE_PATH_RE.test(r.source));
  if (nonExampleWebRoutes.length > 0) scores.web += 11;
  if (params.frameworks.some((f) => f.category === "web" || f.category === "fullstack")) scores.web += 9;

  const hasRepoEntry = params.entrypoints.some((e) => e.kind === "repo");
  if (hasRepoEntry) scores.repo += 8;
  else if (params.manifests.length > 0 && scores.cli === 0 && scores.api === 0 && scores.web === 0) {
    scores.repo += 4;
  }

  const tieBreakOrder: ReadonlyArray<"cli" | "api" | "web" | "repo"> = ["cli", "api", "web", "repo"];
  return tieBreakOrder
    .filter((d) => scores[d] > 0)
    .sort((a, b) => {
      if (scores[b] !== scores[a]) return scores[b] - scores[a];
      return tieBreakOrder.indexOf(a) - tieBreakOrder.indexOf(b);
    });
}

function buildSliceSuggestions(params: {
  suggestedDomains: readonly Domain[];
  entrypoints: readonly DiscoveredEntrypoint[];
  routes: readonly DiscoveredRoute[];
  specs: readonly DiscoveredSpec[];
  frameworks: readonly DiscoveredFramework[];
}): DiscoveredSliceSuggestion[] {
  const slices: DiscoveredSliceSuggestion[] = [];
  const domainRank = (d: Domain): number => {
    const idx = params.suggestedDomains.indexOf(d);
    return idx >= 0 ? idx : 99;
  };

  const cliEntries = params.entrypoints.filter((e) => e.kind === "cli");
  if (cliEntries.length > 0) {
    slices.push({
      id: "slice-cli",
      title: "CLI Entrypoints & Commands",
      domain: "cli",
      priority: 0,
      items: cliEntries.map((e) => e.command ?? e.path ?? e.name),
      reason: `Detected ${cliEntries.length} CLI entrypoint${cliEntries.length === 1 ? "" : "s"}.`
    });
  }

  if (params.specs.length > 0) {
    slices.push({
      id: "slice-api-specs",
      title: "API Spec Contracts",
      domain: "api",
      priority: 0,
      items: params.specs.map((s) => `${s.kind}:${s.path}`),
      reason: `Detected ${params.specs.length} machine-readable API spec artifact${params.specs.length === 1 ? "" : "s"}.`
    });
  }

  const apiRoutes = params.routes.filter((r) => r.kind === "api");
  if (apiRoutes.length > 0) {
    if (apiRoutes.length <= 10) {
      slices.push({
        id: "slice-api-routes",
        title: "HTTP API Routes",
        domain: "api",
        priority: 0,
        items: apiRoutes.map((r) => `${r.method} ${r.path}`),
        reason: `Statically extracted ${apiRoutes.length} HTTP API route${apiRoutes.length === 1 ? "" : "s"}.`
      });
    } else {
      const grouped = new Map<string, DiscoveredRoute[]>();
      for (const route of apiRoutes) {
        const seg = route.path.split("/").filter(Boolean)[0] ?? "root";
        const group = grouped.get(seg);
        if (group) group.push(route);
        else grouped.set(seg, [route]);
      }
      const sortedGroups = [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 6);
      for (const [groupName, groupRoutes] of sortedGroups) {
        slices.push({
          id: `slice-api-${slugifySliceSuffix(groupName)}`,
          title: `API Routes (/${groupName === "root" ? "" : groupName})`,
          domain: "api",
          priority: 0,
          items: groupRoutes.slice(0, 20).map((r) => `${r.method} ${r.path}`),
          reason: `Grouped ${groupRoutes.length} API route${groupRoutes.length === 1 ? "" : "s"} under /${groupName === "root" ? "" : groupName}.`
        });
      }
    }
  }

  const webRoutes = params.routes.filter((r) => r.kind === "web");
  const hasWebFramework = params.frameworks.some((f) => f.category === "web" || f.category === "fullstack");
  if (webRoutes.length > 0 || hasWebFramework) {
    slices.push({
      id: "slice-web-pages",
      title: "Web Pages & UI Routes",
      domain: "web",
      priority: 0,
      items: webRoutes.length > 0 ? webRoutes.slice(0, 20).map((r) => `${r.method} ${r.path}`) : ["GET /"],
      reason:
        webRoutes.length > 0
          ? `Discovered ${webRoutes.length} web page route${webRoutes.length === 1 ? "" : "s"}.`
          : "Detected frontend web framework."
    });
  }

  const repoEntries = params.entrypoints.filter((e) => e.kind === "repo");
  if (repoEntries.length > 0) {
    slices.push({
      id: "slice-repo-exports",
      title: "Public Module Exports",
      domain: "repo",
      priority: 0,
      items: repoEntries.map((e) => e.path ?? e.name),
      reason: `Detected ${repoEntries.length} package/module export entrypoint${repoEntries.length === 1 ? "" : "s"}.`
    });
  }

  slices.sort((a, b) => {
    const ra = domainRank(a.domain);
    const rb = domainRank(b.domain);
    if (ra !== rb) return ra - rb;
    return a.id.localeCompare(b.id);
  });

  return slices.map((slice, idx) => ({ ...slice, priority: idx + 1 }));
}

function buildCommandSuggestions(params: {
  suggestedDomains: readonly Domain[];
  entrypoints: readonly DiscoveredEntrypoint[];
  routes: readonly DiscoveredRoute[];
  specs: readonly DiscoveredSpec[];
  ports: readonly number[];
  frameworks: readonly DiscoveredFramework[];
}): DiscoveryCommandSuggestion[] {
  const raw: DiscoveryCommandSuggestion[] = [];
  const seenCmds = new Set<string>();
  const primaryPort = params.ports[0] ?? 3000;
  const baseUrl = `http://127.0.0.1:${primaryPort}`;
  const hasInferredPort = params.ports.length > 0;

  const pushCmd = (entry: DiscoveryCommandSuggestion): void => {
    const safeEntry: DiscoveryCommandSuggestion = {
      ...entry,
      label: sanitizeText(entry.label),
      command: sanitizeText(entry.command),
      reason: sanitizeText(entry.reason)
    };
    if (seenCmds.has(safeEntry.command)) return;
    seenCmds.add(safeEntry.command);
    raw.push(safeEntry);
  };

  // 1. CLI commands
  const primaryCli = params.entrypoints.find((e) => e.kind === "cli");
  if (primaryCli) {
    const cliSource = primaryCli.command ?? primaryCli.path ?? primaryCli.name;
    if (isShellSafeCliSource(cliSource)) {
      pushCmd({
        label: `Lock CLI baseline (${primaryCli.name})`,
        action: "lock",
        domain: "cli",
        command: `vibecode-anything lock --domain cli --source ${shellQuote(cliSource)}`,
        reason: `Snapshot golden CLI behavior from ${primaryCli.source}.`
      });
      pushCmd({
        label: `Ingest CLI contract (${primaryCli.name})`,
        action: "ingest",
        domain: "cli",
        command: `vibecode-anything ingest --domain cli --source ${shellQuote(cliSource)}`,
        reason: `Capture CLI stdout/stderr/exit invariants from ${primaryCli.source}.`
      });
    }
  }

  // 2. Spec artifact commands (prefer non-example specs first, covering each distinct spec kind)
  const orderedSpecs = [...params.specs].sort((a, b) => {
    const aEx = EXAMPLE_PATH_RE.test(a.path) ? 1 : 0;
    const bEx = EXAMPLE_PATH_RE.test(b.path) ? 1 : 0;
    if (aEx !== bEx) return aEx - bEx;
    return a.path.localeCompare(b.path);
  });

  const selectedSpecs: DiscoveredSpec[] = [];
  const seenSpecKinds = new Set<SpecKind>();
  for (const spec of orderedSpecs) {
    if (!seenSpecKinds.has(spec.kind)) {
      seenSpecKinds.add(spec.kind);
      selectedSpecs.push(spec);
    }
  }
  for (const spec of orderedSpecs) {
    if (selectedSpecs.length >= 6) break;
    if (!selectedSpecs.includes(spec)) selectedSpecs.push(spec);
  }

  for (const spec of selectedSpecs) {
    if (!isShellSafeCommandArg(spec.path)) continue;
    const baseUrlFlag = hasInferredPort ? ` --base-url ${shellQuote(baseUrl)}` : "";
    if (spec.kind === "openapi") {
      pushCmd({
        label: `Lock OpenAPI contract (${spec.path})`,
        action: "lock",
        domain: "api",
        command: `vibecode-anything lock --domain api --source ${shellQuote(spec.path)}${baseUrlFlag}`,
        reason: `Lock API contract generated from OpenAPI spec ${spec.path}.`
      });
      pushCmd({
        label: `Ingest OpenAPI spec (${spec.path})`,
        action: "ingest",
        domain: "api",
        command: `vibecode-anything ingest --domain api --source ${shellQuote(spec.path)}${baseUrlFlag}`,
        reason: `Generate HTTP invariants directly from ${spec.path}.`
      });
    } else if (spec.kind === "har") {
      pushCmd({
        label: `Ingest HAR trace (${spec.path})`,
        action: "ingest",
        domain: "api",
        command: `vibecode-anything ingest --domain api --from-har ${shellQuote(spec.path)}`,
        reason: `Convert captured HAR traffic ${spec.path} into API invariants.`
      });
    } else {
      pushCmd({
        label: `Ingest ${spec.kind} artifact (${spec.path})`,
        action: "ingest",
        domain: spec.ingestDomain,
        command: `vibecode-anything ingest --domain ${spec.ingestDomain} --source ${shellQuote(spec.path)}${baseUrlFlag}`,
        reason: `Generate API contract from ${spec.kind} file ${spec.path}.`
      });
    }
  }

  // 3. Live API server commands (when API routes detected)
  const apiRoutes = params.routes.filter((r) => r.kind === "api" && !EXAMPLE_PATH_RE.test(r.source));
  if (apiRoutes.length > 0) {
    pushCmd({
      label: `Lock live API server (${baseUrl})`,
      action: "lock",
      domain: "api",
      command: `vibecode-anything lock --domain api --source ${shellQuote(baseUrl)}`,
      reason: `Lock ${apiRoutes.length} discovered HTTP route${apiRoutes.length === 1 ? "" : "s"} against running server.`
    });
    if (orderedSpecs.length === 0) {
      pushCmd({
        label: `Ingest live API server (${baseUrl})`,
        action: "ingest",
        domain: "api",
        command: `vibecode-anything ingest --domain api --source ${shellQuote(baseUrl)}`,
        reason: `Probe running API server on port ${primaryPort}.`
      });
    }
  }

  // 4. Web page commands
  const webRoutes = params.routes.filter((r) => r.kind === "web" && !EXAMPLE_PATH_RE.test(r.source));
  const hasWebFramework = params.frameworks.some((f) => f.category === "web" || f.category === "fullstack");
  if (webRoutes.length > 0 || hasWebFramework) {
    const staticWebPaths = [
      ...new Set(
        webRoutes
          .map((r) => r.path)
          .filter((p) => !p.includes(":") && !p.includes("*") && isShellSafeCommandArg(p))
      )
    ].slice(0, 3);
    const routeFlags = staticWebPaths.map((p) => ` --route ${shellQuote(p)}`).join("");
    pushCmd({
      label: `Lock web routes (${baseUrl})`,
      action: "lock",
      domain: "web",
      command: `vibecode-anything lock --domain web --source ${shellQuote(baseUrl)}${routeFlags}`,
      reason: "Lock rendered web route landmarks and layout parity before refactoring."
    });
    pushCmd({
      label: `Ingest web routes (${baseUrl})`,
      action: "ingest",
      domain: "web",
      command: `vibecode-anything ingest --domain web --source ${shellQuote(baseUrl)}${routeFlags}`,
      reason: "Capture web route snapshots from local dev server."
    });
  }

  // 5. Repo export commands
  if (params.entrypoints.some((e) => e.kind === "repo") || params.suggestedDomains.includes("repo")) {
    pushCmd({
      label: "Lock public repo exports",
      action: "lock",
      domain: "repo",
      command: "vibecode-anything lock --domain repo --source .",
      reason: "Lock exported module symbols to catch accidental breaking API changes."
    });
    pushCmd({
      label: "Ingest public repo exports",
      action: "ingest",
      domain: "repo",
      command: "vibecode-anything ingest --domain repo --source .",
      reason: "Snapshot exported package/module API surface."
    });
  }

  const domainOrder = (d: IngestDomain): number => {
    const mapped: Domain =
      d === "graphql" || d === "postman" || d === "http-file" || d === "curl"
        ? "api"
        : d === "cli" || d === "api" || d === "web" || d === "repo"
          ? d
          : "api";
    const idx = params.suggestedDomains.indexOf(mapped);
    return idx >= 0 ? idx : 99;
  };

  raw.sort((a, b) => {
    const da = domainOrder(a.domain);
    const db = domainOrder(b.domain);
    if (da !== db) return da - db;
    if (a.action !== b.action) return a.action === "lock" ? -1 : 1;
    return a.command.localeCompare(b.command);
  });

  return raw;
}

/**
 * Synchronously inspect a project workspace and produce a structured, zero-secret
 * discovery report with frameworks, entrypoints, static routes, spec artifacts,
 * inferred ports, suggested domains, slice plan, and ready-to-run commands.
 */
export function discoverProject(
  rootDir: string = process.cwd(),
  options: DiscoverProjectOptions = {}
): ProjectDiscoveryReport {
  const resolvedRoot = path.resolve(rootDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(resolvedRoot);
  } catch (err: unknown) {
    throw new VibecodeError("TARGET_MISSING", `Discovery root directory not found: ${resolvedRoot}`, {
      details: errorMessage(err)
    });
  }
  if (!rootStat.isDirectory()) {
    throw new VibecodeError("TARGET_MISSING", `Discovery root path is not a directory: ${resolvedRoot}`);
  }

  const realRoot = fs.realpathSync(resolvedRoot);
  const maxDepth = clampInt(options.maxDepth, DEFAULT_MAX_DEPTH, 0, MAX_ALLOWED_DEPTH);
  const maxFiles = clampInt(options.maxFiles, DEFAULT_MAX_FILES, 1, MAX_ALLOWED_FILES);
  const maxFileBytes = clampInt(options.maxFileBytes, MAX_ROUTE_FILE_BYTES, 1024, MAX_ALLOWED_FILE_BYTES);
  const maxDirectories = Math.max(maxFiles * 4, 2000);

  const stats: DiscoveryScanStats = {
    filesScanned: 0,
    directoriesVisited: 0,
    truncated: false,
    symlinksSkipped: 0,
    oversizedFilesSkipped: 0
  };
  const warnings: string[] = [];
  const pushWarning = (msg: string): void => {
    warnings.push(sanitizeText(msg));
  };

  // Breadth-first traversal so root manifests and top-level files are always discovered first.
  const scannedFiles: ScannedFile[] = [];
  const visitedRealDirs = new Set<string>([canonicalFsKey(realRoot)]);
  const queue: Array<{ absDir: string; depth: number }> = [{ absDir: realRoot, depth: 0 }];
  let queueIdx = 0;

  while (queueIdx < queue.length && !stats.truncated) {
    if (stats.directoriesVisited >= maxDirectories) {
      stats.truncated = true;
      break;
    }
    const current = queue[queueIdx++]!;
    stats.directoriesVisited++;

    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      const absPath = path.join(current.absDir, entry.name);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(absPath);
      } catch {
        continue;
      }

      if (lstat.isSymbolicLink()) {
        let targetReal: string;
        let targetStat: fs.Stats;
        try {
          targetReal = fs.realpathSync(absPath);
          targetStat = fs.statSync(targetReal);
        } catch {
          stats.symlinksSkipped++;
          continue;
        }
        if (!isInsideRoot(targetReal, realRoot)) {
          stats.symlinksSkipped++;
          continue;
        }
        const targetRel = toPosixRel(realRoot, targetReal);
        if (hasIgnoredPathSegment(targetRel, IGNORED_DISCOVERY_DIRS)) {
          stats.symlinksSkipped++;
          continue;
        }
        if (targetStat.isDirectory()) {
          if (IGNORED_DISCOVERY_DIRS.has(entry.name)) {
            stats.symlinksSkipped++;
            continue;
          }
          const dirKey = canonicalFsKey(targetReal);
          if (visitedRealDirs.has(dirKey)) {
            stats.symlinksSkipped++;
            continue;
          }
          if (current.depth < maxDepth) {
            visitedRealDirs.add(dirKey);
            queue.push({ absDir: absPath, depth: current.depth + 1 });
          }
          continue;
        }
        if (targetStat.isFile()) {
          // Never follow an internal symlink disguised under a harmless name into a secret file (e.g. `src/a.ts -> ../.env`).
          if (isSecretFilePath(path.posix.basename(targetRel), targetRel)) {
            stats.symlinksSkipped++;
            continue;
          }
          if (scannedFiles.length >= maxFiles) {
            stats.truncated = true;
            break;
          }
          const relPath = toPosixRel(realRoot, absPath);
          scannedFiles.push({
            absPath,
            relPath,
            baseName: entry.name,
            ext: path.posix.extname(entry.name).toLowerCase(),
            size: targetStat.size
          });
        }
        continue;
      }

      if (lstat.isDirectory()) {
        if (IGNORED_DISCOVERY_DIRS.has(entry.name)) continue;
        if (current.depth < maxDepth) {
          let dirReal: string;
          try {
            dirReal = fs.realpathSync(absPath);
          } catch {
            continue;
          }
          if (!isInsideRoot(dirReal, realRoot)) {
            stats.symlinksSkipped++;
            continue;
          }
          const dirKey = canonicalFsKey(dirReal);
          if (visitedRealDirs.has(dirKey)) {
            stats.symlinksSkipped++;
            continue;
          }
          visitedRealDirs.add(dirKey);
          queue.push({ absDir: absPath, depth: current.depth + 1 });
        }
        continue;
      }

      if (lstat.isFile()) {
        if (scannedFiles.length >= maxFiles) {
          stats.truncated = true;
          break;
        }
        const relPath = toPosixRel(realRoot, absPath);
        scannedFiles.push({
          absPath,
          relPath,
          baseName: entry.name,
          ext: path.posix.extname(entry.name).toLowerCase(),
          size: lstat.size
        });
      }
    }
  }

  stats.filesScanned = scannedFiles.length;

  const fileByRel = new Map<string, ScannedFile>();
  const textCache = new Map<string, string | null>();
  const oversizedRecorded = new Set<string>();

  for (const f of scannedFiles) fileByRel.set(f.relPath, f);

  const readScannedText = (file: ScannedFile): string | null => {
    if (isSecretFilePath(file.baseName, file.relPath)) return null;
    if (textCache.has(file.relPath)) return textCache.get(file.relPath) ?? null;
    if (file.size > maxFileBytes) {
      if (!oversizedRecorded.has(file.relPath)) {
        oversizedRecorded.add(file.relPath);
        stats.oversizedFilesSkipped++;
      }
      textCache.set(file.relPath, null);
      return null;
    }
    const text = safeReadTextFile(file.absPath, maxFileBytes);
    textCache.set(file.relPath, text);
    return text;
  };

  const ecosystemsSet = new Set<string>();
  const manifests: DiscoveredManifest[] = [];
  const frameworkEvidence = new Map<string, Set<string>>();
  const entrypoints: DiscoveredEntrypoint[] = [];
  const seenEntrypoints = new Set<string>();
  const specs: DiscoveredSpec[] = [];
  const seenSpecs = new Set<string>();
  const portsSet = new Set<number>();
  const rawRoutes: DiscoveredRoute[] = [];

  let detectedProjectName: string | undefined;

  const addFramework = (id: string, evidence: string): void => {
    if (!ownLookup(FRAMEWORK_CATALOG, id)) return;
    let set = frameworkEvidence.get(id);
    if (!set) {
      set = new Set<string>();
      frameworkEvidence.set(id, set);
    }
    set.add(evidence);
  };

  const addEntrypoint = (entry: DiscoveredEntrypoint): void => {
    const key = `${entry.kind}|${entry.name}|${entry.path ?? ""}|${entry.command ?? ""}`;
    if (seenEntrypoints.has(key)) return;
    seenEntrypoints.add(key);
    entrypoints.push(entry);
  };

  const addSpec = (spec: DiscoveredSpec): void => {
    const key = `${spec.kind}|${spec.path}`;
    if (seenSpecs.has(key)) return;
    seenSpecs.add(key);
    specs.push(spec);
  };

  // Pass 1: Manifests, config markers, env templates, and spec artifacts
  for (const file of scannedFiles) {
    const lowerBase = file.baseName.toLowerCase();

    if (isSecretFilePath(file.baseName, file.relPath)) continue;

    // Safe PORT-only extraction from `.env.example` / `.env.sample` / `.env.template`
    if (isEnvExampleFile(lowerBase)) {
      const content = readScannedText(file);
      if (content) extractPortsFromText(content, portsSet, "env-example");
      continue;
    }

    // Config-file framework hints
    if (/^next\.config\.(?:js|mjs|cjs|ts|mts)$/i.test(lowerBase)) {
      ecosystemsSet.add("node");
      addFramework("nextjs", file.relPath);
    } else if (/^vite\.config\.(?:js|mjs|cjs|ts|mts)$/i.test(lowerBase)) {
      ecosystemsSet.add("node");
      addFramework("vite", file.relPath);
    } else if (/^svelte\.config\.(?:js|mjs|cjs|ts)$/i.test(lowerBase)) {
      ecosystemsSet.add("node");
      addFramework("svelte", file.relPath);
    } else if (/^nuxt\.config\.(?:js|mjs|ts)$/i.test(lowerBase)) {
      ecosystemsSet.add("node");
      addFramework("vue", file.relPath);
    } else if (lowerBase === "manage.py") {
      ecosystemsSet.add("python");
      const content = readScannedText(file);
      if (content && content.includes("django")) addFramework("django", file.relPath);
    }

    // package.json
    if (lowerBase === "package.json") {
      if (isTestOrFixturePath(file.relPath) || EXAMPLE_PATH_RE.test(file.relPath)) continue;
      ecosystemsSet.add("node");
      const content = readScannedText(file);
      if (!content) continue;
      let pkg: unknown;
      try {
        pkg = JSON.parse(content);
      } catch (err: unknown) {
        pushWarning(`Malformed JSON in ${file.relPath}: ${errorMessage(err)}`);
        continue;
      }
      if (!isRecord(pkg)) {
        pushWarning(`Expected JSON object in ${file.relPath}.`);
        continue;
      }

      const rawPkgName =
        Object.prototype.hasOwnProperty.call(pkg, "name") && typeof pkg.name === "string" && pkg.name.trim()
          ? sanitizeDisplayName(pkg.name)
          : undefined;
      const pkgName = rawPkgName || undefined;
      const rawPkgVersion =
        Object.prototype.hasOwnProperty.call(pkg, "version") && typeof pkg.version === "string" && pkg.version.trim()
          ? sanitizeDisplayName(pkg.version)
          : undefined;
      const pkgVersion = rawPkgVersion || undefined;
      if (file.relPath === "package.json" && pkgName) detectedProjectName = pkgName;

      const sanitizedScripts: Record<string, string> = {};
      if (Object.prototype.hasOwnProperty.call(pkg, "scripts") && isRecord(pkg.scripts)) {
        for (const [scriptName, scriptVal] of Object.entries(pkg.scripts)) {
          if (DANGEROUS_OBJECT_KEYS.has(scriptName) || typeof scriptVal !== "string") continue;
          const cleanCmd = sanitizeText(scriptVal.trim());
          sanitizedScripts[scriptName] = cleanCmd;
          extractPortsFromText(scriptVal, portsSet, "script");
          if (NOTABLE_SCRIPT_NAMES.has(scriptName.toLowerCase())) {
            addEntrypoint({
              kind: "script",
              name: scriptName,
              command: cleanCmd,
              source: file.relPath
            });
          }
        }
      }

      manifests.push({
        kind: "package.json",
        path: file.relPath,
        ...(pkgName ? { name: pkgName } : {}),
        ...(pkgVersion ? { version: pkgVersion } : {}),
        ...(Object.keys(sanitizedScripts).length > 0 ? { scripts: sanitizedScripts } : {})
      });

      const pkgDirAbs = path.dirname(file.absPath);

      // CLI bins
      if (Object.prototype.hasOwnProperty.call(pkg, "bin") && typeof pkg.bin === "string" && pkg.bin.trim()) {
        const relBin = resolveSafeWorkspaceRelPath(pkgDirAbs, pkg.bin, realRoot);
        if (relBin) {
          const cmd = buildCliCommandForFile(relBin);
          const candidateName = pkgName ?? path.posix.basename(relBin, path.posix.extname(relBin));
          const safeBinName = SAFE_BIN_NAME_RE.test(candidateName)
            ? candidateName
            : path.posix.basename(relBin, path.posix.extname(relBin));
          if (cmd && SAFE_BIN_NAME_RE.test(safeBinName) && !DANGEROUS_OBJECT_KEYS.has(safeBinName)) {
            addEntrypoint({
              kind: "cli",
              name: safeBinName,
              path: relBin,
              command: cmd,
              source: file.relPath
            });
          } else {
            pushWarning(`Skipped unsafe CLI bin entrypoint in ${file.relPath}.`);
          }
        }
      } else if (Object.prototype.hasOwnProperty.call(pkg, "bin") && isRecord(pkg.bin)) {
        for (const [binName, binTarget] of Object.entries(pkg.bin)) {
          if (DANGEROUS_OBJECT_KEYS.has(binName) || typeof binTarget !== "string" || !binTarget.trim()) continue;
          if (!SAFE_BIN_NAME_RE.test(binName)) {
            pushWarning(`Skipped unsafe CLI bin name in ${file.relPath}.`);
            continue;
          }
          const relBin = resolveSafeWorkspaceRelPath(pkgDirAbs, binTarget, realRoot);
          if (relBin) {
            const cmd = buildCliCommandForFile(relBin);
            if (cmd) {
              addEntrypoint({
                kind: "cli",
                name: binName,
                path: relBin,
                command: cmd,
                source: file.relPath
              });
            } else {
              pushWarning(`Skipped unsafe CLI bin path in ${file.relPath}.`);
            }
          }
        }
      }

      // Repo export entry files (`exports`, `main`, `module`)
      const exportTargets: string[] = [];
      if (Object.prototype.hasOwnProperty.call(pkg, "exports") && pkg.exports !== undefined) {
        extractPackageExportsTargets(pkg.exports, exportTargets);
      }
      if (
        Object.prototype.hasOwnProperty.call(pkg, "main") &&
        typeof pkg.main === "string" &&
        pkg.main.trim() &&
        isRuntimeCodePath(pkg.main)
      ) {
        exportTargets.push(pkg.main.trim());
      }
      if (
        Object.prototype.hasOwnProperty.call(pkg, "module") &&
        typeof pkg.module === "string" &&
        pkg.module.trim() &&
        isRuntimeCodePath(pkg.module)
      ) {
        exportTargets.push(pkg.module.trim());
      }
      for (const target of exportTargets) {
        const relEntry = resolveSafeWorkspaceRelPath(pkgDirAbs, target, realRoot);
        if (relEntry) {
          addEntrypoint({
            kind: "repo",
            name: pkgName ?? path.posix.basename(relEntry),
            path: relEntry,
            source: file.relPath
          });
        }
      }

      // Dependencies -> framework detection
      const depBlocks = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies];
      for (const block of depBlocks) {
        if (!isRecord(block)) continue;
        for (const depName of Object.keys(block)) {
          if (DANGEROUS_OBJECT_KEYS.has(depName)) continue;
          const fwId = ownLookup(NODE_DEP_TO_FRAMEWORK, depName.toLowerCase());
          if (fwId) addFramework(fwId, `${depName} in ${file.relPath}`);
        }
      }
      continue;
    }

    // pyproject.toml
    if (lowerBase === "pyproject.toml") {
      ecosystemsSet.add("python");
      const content = readScannedText(file);
      if (!content) continue;
      const parsed = parsePyprojectToml(content);
      const pyName = parsed.name ? sanitizeDisplayName(parsed.name) : undefined;
      const pyVersion = parsed.version ? sanitizeDisplayName(parsed.version) : undefined;
      if (file.relPath === "pyproject.toml" && pyName && !detectedProjectName) {
        detectedProjectName = pyName;
      }
      manifests.push({
        kind: "pyproject.toml",
        path: file.relPath,
        ...(pyName ? { name: pyName } : {}),
        ...(pyVersion ? { version: pyVersion } : {}),
        ...(Object.keys(parsed.scripts).length > 0 ? { scripts: parsed.scripts } : {})
      });
      for (const dep of parsed.deps) {
        const fwId = ownLookup(PYTHON_DEP_TO_FRAMEWORK, dep);
        if (fwId) addFramework(fwId, `${dep} in ${file.relPath}`);
      }
      for (const [scriptName, target] of Object.entries(parsed.scripts)) {
        if (DANGEROUS_OBJECT_KEYS.has(scriptName) || !SAFE_PY_SCRIPT_NAME_RE.test(scriptName)) continue;
        const safeTarget = SAFE_PY_ENTRY_TARGET_RE.test(target) && !target.includes("..") ? target : undefined;
        addEntrypoint({
          kind: "cli",
          name: scriptName,
          command: scriptName,
          ...(safeTarget ? { path: safeTarget } : {}),
          source: file.relPath
        });
      }
      continue;
    }

    // requirements*.txt
    if (REQUIREMENTS_FILE_RE.test(lowerBase)) {
      ecosystemsSet.add("python");
      const content = readScannedText(file);
      if (!content) continue;
      const deps = parseRequirementsTxt(content);
      manifests.push({ kind: "requirements.txt", path: file.relPath });
      for (const dep of deps) {
        const fwId = ownLookup(PYTHON_DEP_TO_FRAMEWORK, dep);
        if (fwId) addFramework(fwId, `${dep} in ${file.relPath}`);
      }
      continue;
    }

    // Cargo.toml
    if (lowerBase === "cargo.toml") {
      ecosystemsSet.add("rust");
      const content = readScannedText(file);
      if (!content) continue;
      const parsed = parseCargoToml(content);
      const cargoName = parsed.name ? sanitizeDisplayName(parsed.name) : undefined;
      const cargoVersion = parsed.version ? sanitizeDisplayName(parsed.version) : undefined;
      if (file.relPath === "Cargo.toml" && cargoName && !detectedProjectName) {
        detectedProjectName = cargoName;
      }
      manifests.push({
        kind: "Cargo.toml",
        path: file.relPath,
        ...(cargoName ? { name: cargoName } : {}),
        ...(cargoVersion ? { version: cargoVersion } : {})
      });
      for (const dep of parsed.deps) {
        const fwId = ownLookup(RUST_DEP_TO_FRAMEWORK, dep);
        if (fwId) addFramework(fwId, `${dep} in ${file.relPath}`);
      }
      const cargoDirAbs = path.dirname(file.absPath);
      for (const bin of parsed.bins) {
        if (!SAFE_CARGO_BIN_NAME_RE.test(bin.name) || DANGEROUS_OBJECT_KEYS.has(bin.name)) {
          pushWarning(`Skipped unsafe Cargo bin name in ${file.relPath}.`);
          continue;
        }
        const relBin = bin.path ? resolveSafeWorkspaceRelPath(cargoDirAbs, bin.path, realRoot) : undefined;
        if (bin.path && !relBin) {
          pushWarning(`Skipped unsafe Cargo bin path in ${file.relPath}.`);
          continue;
        }
        addEntrypoint({
          kind: "cli",
          name: bin.name,
          ...(relBin ? { path: relBin } : {}),
          command: `cargo run --bin ${bin.name}`,
          source: file.relPath
        });
      }
      continue;
    }

    // go.mod
    if (lowerBase === "go.mod") {
      ecosystemsSet.add("go");
      const content = readScannedText(file);
      if (!content) continue;
      const parsed = parseGoMod(content);
      const safeModPath = parsed.modulePath ? sanitizeDisplayName(parsed.modulePath) : undefined;
      const shortName = safeModPath ? safeModPath.split("/").filter(Boolean).pop() : undefined;
      if (file.relPath === "go.mod" && shortName && !detectedProjectName) {
        detectedProjectName = shortName;
      }
      manifests.push({
        kind: "go.mod",
        path: file.relPath,
        ...(safeModPath ? { name: safeModPath } : {})
      });
      for (const req of parsed.requires) {
        if (req.startsWith("github.com/gin-gonic/gin")) addFramework("gin", `${req} in ${file.relPath}`);
        if (req.startsWith("github.com/gofiber/fiber")) addFramework("fiber", `${req} in ${file.relPath}`);
        if (req.startsWith("github.com/spf13/cobra")) addFramework("cobra", `${req} in ${file.relPath}`);
      }
      continue;
    }

    // Makefile
    if (MAKEFILE_NAMES.has(lowerBase)) {
      const content = readScannedText(file);
      if (!content) continue;
      const targets = parseMakefileTargets(content);
      extractPortsFromText(content, portsSet, "script");
      manifests.push({
        kind: "Makefile",
        path: file.relPath,
        ...(targets.length > 0 ? { targets } : {})
      });
      for (const target of targets) {
        if (NOTABLE_SCRIPT_NAMES.has(target.toLowerCase())) {
          addEntrypoint({
            kind: "script",
            name: `make:${target}`,
            command: `make ${target}`,
            source: file.relPath
          });
        }
      }
      continue;
    }

    // Spec artifacts by extension
    if (file.ext === ".graphql" || file.ext === ".gql") {
      addSpec({ kind: "graphql", path: file.relPath, ingestDomain: "graphql", format: "sdl" });
      continue;
    }
    if (file.ext === ".http" || file.ext === ".rest") {
      addSpec({ kind: "http-file", path: file.relPath, ingestDomain: "http-file", format: file.ext.slice(1) });
      continue;
    }
    if (file.ext === ".har") {
      addSpec({ kind: "har", path: file.relPath, ingestDomain: "api", format: "har" });
      continue;
    }
    if (file.ext === ".yaml" || file.ext === ".yml") {
      const content = readScannedText(file);
      if (content && OPENAPI_YAML_HEADER_RE.test(content)) {
        addSpec({ kind: "openapi", path: file.relPath, ingestDomain: "api", format: "yaml" });
      }
      continue;
    }
    if (file.ext === ".json" && !SKIP_JSON_SPEC_NAMES.has(lowerBase) && !isTestOrFixturePath(file.relPath)) {
      const content = readScannedText(file);
      if (!content) continue;
      // Fast pre-filter before JSON.parse so unrelated config JSON files stay cheap.
      if (
        !content.includes('"openapi"') &&
        !content.includes('"swagger"') &&
        !content.includes('"_postman_id"') &&
        !content.includes("schema.getpostman.com") &&
        !content.includes('"__schema"')
      ) {
        continue;
      }
      try {
        const doc: unknown = JSON.parse(content);
        const spec = detectSpecsFromJson(doc, file.relPath);
        if (spec) addSpec(spec);
      } catch (err: unknown) {
        pushWarning(`Malformed JSON in ${file.relPath}: ${errorMessage(err)}`);
      }
    }
  }

  // Pass 2: Next.js filesystem routes (App Router & Pages Router)
  const fsRoutes = extractFileSystemRoutes(
    scannedFiles.map((f) => f.relPath),
    (relPath) => {
      const normalized = normalizeRelPosix(relPath);
      const file = fileByRel.get(normalized);
      return file ? readScannedText(file) : null;
    }
  );
  if (fsRoutes.length > 0) {
    ecosystemsSet.add("node");
    addFramework("nextjs", fsRoutes[0].source);
    for (const r of fsRoutes) rawRoutes.push(r);
  }

  // Pass 3: Source file scanning (routes, ports, imports, repo/server entrypoints)
  for (const file of scannedFiles) {
    if (isSecretFilePath(file.baseName, file.relPath)) continue;

    // Infer ecosystems from source file extensions when manifests are absent
    if (file.ext === ".py") ecosystemsSet.add("python");
    else if (file.ext === ".rs") ecosystemsSet.add("rust");
    else if (file.ext === ".go") ecosystemsSet.add("go");
    else if (file.ext === ".ts" || file.ext === ".tsx" || file.ext === ".mts" || file.ext === ".js" || file.ext === ".mjs") {
      ecosystemsSet.add("node");
    }

    if (COMMON_REPO_ENTRY_FILES.has(file.relPath)) {
      addEntrypoint({
        kind: "repo",
        name: path.posix.basename(file.relPath),
        path: file.relPath,
        source: file.relPath
      });
    }

    if (!SOURCE_SCAN_EXTS.has(file.ext)) continue;
    if (isTestOrFixturePath(file.relPath)) continue;

    const content = readScannedText(file);
    if (!content) continue;

    detectFrameworksFromSourceImports(content, file.ext, file.relPath, addFramework);
    extractPortsFromText(content, portsSet, "source");

    let fileHasRoutes = false;
    if (ROUTE_SOURCE_EXTS.has(file.ext)) {
      const extracted = extractRoutesFromSource(content, file.relPath);
      if (extracted.length > 0) {
        fileHasRoutes = true;
        for (const r of extracted) {
          rawRoutes.push({ ...r, path: sanitizeText(r.path) });
          if (r.framework && ownLookup(FRAMEWORK_CATALOG, r.framework)) {
            addFramework(r.framework, `route in ${file.relPath}`);
          }
        }
      }
    }

    if (!EXAMPLE_PATH_RE.test(file.relPath) && (fileHasRoutes || SERVER_LISTEN_HINT_RE.test(content))) {
      addEntrypoint({
        kind: "server",
        name: path.posix.basename(file.relPath),
        path: file.relPath,
        source: file.relPath
      });
    }
  }

  // Deduplicate & sort routes deterministically
  const routeSeen = new Set<string>();
  const routes: DiscoveredRoute[] = [];
  for (const r of rawRoutes) {
    const key = `${r.kind}|${r.method}|${r.path}|${r.source}`;
    if (routeSeen.has(key)) continue;
    routeSeen.add(key);
    routes.push(r);
  }
  routes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.method !== b.method) return a.method.localeCompare(b.method);
    return a.source.localeCompare(b.source);
  });

  // Finalize sorted collections
  const frameworks: DiscoveredFramework[] = [...frameworkEvidence.entries()]
    .map(([id, ev]) => ({
      ...FRAMEWORK_CATALOG[id],
      evidence: [...ev].sort((a, b) => a.localeCompare(b))
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  manifests.sort((a, b) => a.path.localeCompare(b.path));
  specs.sort((a, b) => a.path.localeCompare(b.path));

  const entrypointOrder: Readonly<Record<EntrypointKind, number>> = {
    cli: 0,
    server: 1,
    repo: 2,
    script: 3
  };
  entrypoints.sort((a, b) => {
    if (entrypointOrder[a.kind] !== entrypointOrder[b.kind]) {
      return entrypointOrder[a.kind] - entrypointOrder[b.kind];
    }
    const pa = a.path ?? a.name;
    const pb = b.path ?? b.name;
    if (pa !== pb) return pa.localeCompare(pb);
    return a.name.localeCompare(b.name);
  });

  const ports = [...portsSet].sort((a, b) => a - b);
  const ecosystems = [...ecosystemsSet].sort((a, b) => a.localeCompare(b));
  const suggestedDomains = buildDomainRanking({ frameworks, entrypoints, routes, specs, manifests });
  const primaryDomain = suggestedDomains[0] ?? null;
  const slices = buildSliceSuggestions({ suggestedDomains, entrypoints, routes, specs, frameworks });
  const commands = buildCommandSuggestions({
    suggestedDomains,
    entrypoints,
    routes,
    specs,
    ports,
    frameworks
  });

  const projectName = sanitizeDisplayName(detectedProjectName ?? (path.basename(realRoot) || "project")) || "project";

  return {
    ok: true,
    schemaVersion: "1.0.0",
    rootDir: realRoot.split(path.sep).join("/"),
    projectName,
    ecosystems,
    manifests,
    frameworks,
    entrypoints,
    routes,
    specs,
    ports,
    suggestedDomains,
    primaryDomain,
    slices,
    commands,
    stats,
    warnings
  };
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function methodColor(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
    case "HEAD":
    case "OPTIONS":
      return ANSI.green;
    case "POST":
      return ANSI.cyan;
    case "PUT":
    case "PATCH":
      return ANSI.yellow;
    case "DELETE":
      return ANSI.red;
    default:
      return ANSI.bold;
  }
}

/**
 * Render a concise, human-friendly terminal summary for `vibecode-anything discover --pretty`.
 */
export function formatPrettyDiscovery(
  report: ProjectDiscoveryReport,
  options: FormatPrettyDiscoveryOptions = {}
): string {
  const useColor = options.color === true;
  const maxRoutes = clampInt(options.maxRoutes, 20, 1, 200);
  const maxCommands = clampInt(options.maxCommands, 8, 1, 50);
  const lines: string[] = [];

  const domainBadge = report.primaryDomain
    ? style(`[${report.primaryDomain.toUpperCase()}]`, `${ANSI.bold}${ANSI.green}`, useColor)
    : style("[UNKNOWN]", `${ANSI.bold}${ANSI.yellow}`, useColor);

  lines.push(
    `${style("vibecode-anything discover", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${style(sanitizeText(report.projectName), ANSI.bold, useColor)} ${domainBadge}`
  );
  lines.push(
    `Ecosystems: ${report.ecosystems.length > 0 ? report.ecosystems.join(", ") : "none"} | Domains: ${report.suggestedDomains.length > 0 ? report.suggestedDomains.join(", ") : "none"} | Ports: ${report.ports.length > 0 ? report.ports.join(", ") : "none"}`
  );

  if (report.frameworks.length > 0) {
    const fwSummary = report.frameworks.map((f) => `${f.name} (${f.category})`).join(", ");
    lines.push(`Frameworks: ${fwSummary}`);
  }

  if (report.manifests.length > 0) {
    const mfSummary = report.manifests
      .map((m) => (m.targets && m.targets.length > 0 ? `${m.path} (${m.targets.length} targets)` : m.path))
      .join(", ");
    lines.push(`Manifests: ${mfSummary}`);
  }

  if (report.entrypoints.length > 0) {
    lines.push("");
    lines.push(style(`Entrypoints (${report.entrypoints.length}):`, ANSI.bold, useColor));
    for (const ep of report.entrypoints.slice(0, 12)) {
      const kindTag = style(`[${ep.kind.toUpperCase()}]`.padEnd(8), ANSI.cyan, useColor);
      const detail = sanitizeText(
        ep.path && ep.command ? `${ep.path} -> ${ep.command}` : ep.path ?? ep.command ?? ep.name
      );
      lines.push(`  ${kindTag} ${sanitizeText(ep.name)} ${style(`(${detail})`, ANSI.dim, useColor)}`);
    }
    if (report.entrypoints.length > 12) {
      lines.push(style(`  ... and ${report.entrypoints.length - 12} more`, ANSI.dim, useColor));
    }
  }

  if (report.specs.length > 0) {
    lines.push("");
    lines.push(style(`Spec Artifacts (${report.specs.length}):`, ANSI.bold, useColor));
    for (const spec of report.specs) {
      const badge = style(`[${spec.kind.toUpperCase()}]`.padEnd(11), ANSI.green, useColor);
      lines.push(`  ${badge} ${spec.path} ${style(`(domain: ${spec.ingestDomain})`, ANSI.dim, useColor)}`);
    }
  }

  if (report.routes.length > 0) {
    lines.push("");
    lines.push(style(`Discovered Routes (${report.routes.length}):`, ANSI.bold, useColor));
    for (const route of report.routes.slice(0, maxRoutes)) {
      const m = style(route.method.padEnd(7), `${ANSI.bold}${methodColor(route.method)}`, useColor);
      const meta = route.framework ? `${route.source} [${route.framework}]` : route.source;
      lines.push(`  ${m} ${sanitizeText(route.path)} ${style(`(${meta})`, ANSI.dim, useColor)}`);
    }
    if (report.routes.length > maxRoutes) {
      lines.push(style(`  ... and ${report.routes.length - maxRoutes} more`, ANSI.dim, useColor));
    }
  }

  if (report.slices.length > 0) {
    lines.push("");
    lines.push(style(`Suggested Slices (${report.slices.length}):`, ANSI.bold, useColor));
    for (const slice of report.slices) {
      lines.push(
        `  ${slice.priority}. ${style(slice.id, ANSI.bold, useColor)} ${style(`[${slice.domain}]`, ANSI.cyan, useColor)} ${slice.title} ${style(`(${slice.items.length} items)`, ANSI.dim, useColor)}`
      );
    }
  }

  if (report.commands.length > 0) {
    lines.push("");
    lines.push(style("Ready-to-Run Commands:", ANSI.bold, useColor));
    for (const cmd of report.commands.slice(0, maxCommands)) {
      const actionTag = style(
        `[${cmd.action.toUpperCase()}]`.padEnd(8),
        cmd.action === "lock" ? `${ANSI.bold}${ANSI.green}` : `${ANSI.bold}${ANSI.cyan}`,
        useColor
      );
      lines.push(`  ${actionTag} ${sanitizeText(cmd.command)}`);
    }
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push(style(`Warnings (${report.warnings.length}):`, `${ANSI.bold}${ANSI.yellow}`, useColor));
    for (const warn of report.warnings) {
      lines.push(`  ${style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, useColor)} ${sanitizeText(warn)}`);
    }
  }

  lines.push("");
  const truncNote = report.stats.truncated ? " (truncated at maxFiles)" : "";
  lines.push(
    style(
      `Scan: ${report.stats.filesScanned} files in ${report.stats.directoriesVisited} dirs${truncNote}, ${report.stats.symlinksSkipped} symlinks skipped, ${report.stats.oversizedFilesSkipped} oversized skipped.`,
      ANSI.dim,
      useColor
    )
  );

  return lines.join("\n");
}
