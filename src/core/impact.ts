/**
 * Zero-dependency, fail-closed diff-driven impact analysis.
 *
 * Maps changed workspace files (from git or live `watch`) to the contract invariants and
 * slices they can affect. Whenever the mapping cannot be trusted (contract edits, global
 * config/entrypoints, shared hubs, unmapped code, truncated import graphs, oversized
 * inputs) it falls back to a full run instead of silently skipping regressions.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "./errors.js";
import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isInsideVaultDirectory,
  isPathWithinDir,
  redactSensitiveText
} from "./security.js";
import { inferDomainForInvariant } from "./target-map.js";
import type { ContractV02, Domain, Invariant } from "./types.js";

export const MAX_IMPACT_GRAPH_FILES = 1500;
export const MAX_IMPACT_FILE_BYTES = 256 * 1024;
export const MAX_IMPACT_FILES_INPUT = 500;

export type ImpactFallbackReason =
  | "none"
  | "global_config"
  | "shared_hub"
  | "unmapped_code_change"
  | "contract_changed"
  | "empty_selection_full";

export type InvariantImpactMatch = { id: string; domain: Domain; matchedBy: string[]; files: string[] };

export type ImpactAnalysisOptions = {
  cwd?: string;
  graph?: ReadonlyMap<string, ReadonlySet<string>>;
  previousFailedIds?: readonly string[];
  selectAllOnEmpty?: boolean;
  includeSlices?: boolean;
};

export type ImpactAnalysisReport = {
  changedFiles: string[];
  /** Files reached only through reverse imports (importers of changed files), excluding the changed files. */
  transitiveFiles: string[];
  selectedInvariantIds: string[];
  skippedInvariantIds: string[];
  affectedSliceIds: string[];
  fallbackToFull: boolean;
  fallbackReason: ImpactFallbackReason;
  docsOnly: boolean;
  matches: InvariantImpactMatch[];
  summary: { total: number; selected: number; skipped: number; reductionPct: number };
};

export type GitChangedFilesOptions = { baseRef?: string; includeUntracked?: boolean };

const CONTRACT_PATH = ".vibecode/contract.json";
const VIBECODE_EPHEMERAL_FILES: ReadonlySet<string> = new Set([
  ".vibecode/last-report.json",
  ".vibecode/report.html",
  ".vibecode/history.json",
  ".vibecode/cache.json"
]);
const BASE_REF_RE = /^[A-Za-z0-9._/~^-]{1,128}$/;
const SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".vibecode",
  ".vibecode-vault",
  "dist",
  "build",
  "coverage"
]);
const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json"];
const INDEX_FILES = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs"];
const MATCH_KIND_ORDER = ["explicit_path", "route_token", "domain_affinity", "previous_failure"];
const FILE_REF_KEYS = ["file", "path", "module", "modulePath", "svgPath", "statePath", "script", "entry"];
const COMMAND_KEYS = ["command", "cmd", "args"];
const ROUTE_KEYS = ["path", "url", "urlPath", "startPath", "triggerPath", "href", "route", "endpoint"];
const MAX_REF_TOKENS = 256;
const MAX_ROUTE_STRINGS = 512;
const MAX_LIST_IN_PRETTY = 50;
const GLOBAL_BASENAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lockb",
  ".npmrc",
  ".nvmrc",
  ".node-version"
]);
const GLOBAL_CONFIG_RE = /^(?:vite|vitest|next|webpack|rollup|nuxt|astro|svelte)\.config\.[a-z0-9]+$/;
const TSCONFIG_RE = /^(?:ts|js)config(?:[._-][a-z0-9._-]*)?\.json$/;
const ENTRYPOINT_RE = /^(?:src\/)?(?:index|server|app)\.[a-z0-9]+$/;
const GENERIC_STEMS: ReadonlySet<string> = new Set([
  "index", "main", "mod", "app", "server", "src", "lib", "libs", "util", "utils", "helper", "helpers",
  "type", "types", "common", "shared", "core", "config", "constants", "component", "components",
  "page", "pages", "route", "routes", "api", "controller", "controllers", "handler", "handlers",
  "view", "views", "web", "ui", "cli", "bin", "test", "tests", "spec", "specs", "public", "static",
  "assets", "style", "styles", "hooks", "service", "services", "model", "models", "dist", "build",
  "layout", "layouts", "default", "endpoints", "commands", "scripts"
]);
const WEB_AFFINITY_EXTS: ReadonlySet<string> = new Set([".css", ".scss", ".sass", ".less", ".html", ".htm", ".vue", ".svelte"]);
const WEB_AFFINITY_SEGMENTS: ReadonlySet<string> = new Set(["web", "ui", "components", "pages", "views", "styles", "layouts", "public"]);
const CLI_AFFINITY_SEGMENTS: ReadonlySet<string> = new Set(["cli", "bin", "commands"]);
const HTTP_AFFINITY_SEGMENTS: ReadonlySet<string> = new Set(["api", "routes", "controllers", "handlers", "endpoints"]);
const HTTP_TYPES: ReadonlySet<string> = new Set(["http", "http_workflow", "http_stream", "ws_protocol"]);

/** Graphs whose scan hit a size/read bound and therefore may be missing edges. */
const TRUNCATED_GRAPHS = new WeakSet<object>();

// eslint-disable-next-line no-control-regex
const TERMINAL_STRING_SEQ_RE = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c)?/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_CSI_RE = /(?:\x1b\[|\x9b)[0-?]{0,64}[ -/]{0,16}[@-~]/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_ESC_OTHER_RE = /\x1b(?:[ -/]{1,4}[0-~]|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROLS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;
// eslint-disable-next-line no-control-regex
const PATH_CONTROL_RE = /[\x00-\x1f\x7f]/;
const EXTRA_SECRET_TOKEN_RE =
  /(^|[^A-Za-z0-9])(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{10,}|whsec_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|A(?:KIA|SIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})(?![A-Za-z0-9-])/g;
const SIMPLE_SAFE_TEXT_RE = /^[A-Za-z0-9._-]{1,120}$/;
const MAYBE_SENSITIVE_SLUG_RE =
  /holdout|vault|sk[-_]|pk_|rk_|whsec_|gh[pousr]_|github_pat_|aiza|akia|asia|xox|glpat-|eyj/i;
const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "case",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do"
]);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !safeIsArray(value);
}

/** Own-property read that ignores inherited prototype pollution and catches hostile Proxy traps. */
function own(obj: unknown, key: string): unknown {
  if (!isRecord(obj)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "symbol") return value.description ? `Symbol(${value.description})` : "Symbol()";
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

function stripTerminalEscapes(text: string): string {
  let out = text;
  // eslint-disable-next-line no-control-regex
  if (out.includes("\x1b") || /[\x80-\x9f]/.test(out)) {
    out = out.replace(TERMINAL_STRING_SEQ_RE, "");
    out = out.replace(TERMINAL_CSI_RE, "");
    out = out.replace(TERMINAL_ESC_OTHER_RE, "");
  }
  return out.replace(UNSAFE_CONTROLS_RE, "");
}

function scrubText(text: string): string {
  if (!text) return "";
  let out = stripTerminalEscapes(text);
  if (!out) return "";
  out = redactSensitiveText(out);
  out = out.replace(EXTRA_SECRET_TOKEN_RE, "$1[REDACTED]");
  if (out.includes("/") || out.includes("\\")) {
    const lower = out.toLowerCase();
    if (lower.includes("holdout") || lower.includes(".vibecode-vault")) {
      out = out.replace(/[^\s"'`<>()[\]{}=]+/g, (tok) =>
        (tok.includes("/") || tok.includes("\\")) && hasVaultOrHoldoutSegment(tok) ? "[REDACTED_VAULT]" : tok
      );
    }
  }
  return out;
}

function scrubSingleLine(text: string, maxChars?: number): string {
  if (!text) return "";
  if (
    SIMPLE_SAFE_TEXT_RE.test(text) &&
    !MAYBE_SENSITIVE_SLUG_RE.test(text) &&
    (maxChars === undefined || text.length <= maxChars)
  ) {
    const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
    if (!envVault || !text.toLowerCase().includes(envVault.toLowerCase())) {
      return text;
    }
  }
  const trimmed = text.trim();
  const bounded = trimmed.length > 65_536 ? trimmed.slice(0, 65_536) : trimmed;
  const clean = scrubText(bounded).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (typeof maxChars === "number" && maxChars > 0 && clean.length > maxChars) {
    return maxChars <= 3 ? clean.slice(0, maxChars) : `${clean.slice(0, maxChars - 3)}...`;
  }
  return clean;
}

function safeInferDomain(inv: unknown): Domain {
  const rawDomain = own(inv, "domain");
  const rawType = own(inv, "type");
  return inferDomainForInvariant({
    ...(typeof rawDomain === "string" ? { domain: rawDomain as Domain } : {}),
    ...(typeof rawType === "string" ? { type: rawType as Invariant["type"] } : {})
  });
}

function configError(message: string, details?: unknown): VibecodeError {
  return new VibecodeError("CONFIG_INVALID", message, details !== undefined ? { details } : {});
}

function sortedUnique(items: Iterable<string>): string[] {
  return [...new Set(items)].sort(cmp);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function baseName(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx < 0 ? p : p.slice(idx + 1);
}

function extOf(p: string): string {
  return path.posix.extname(p).toLowerCase();
}

/**
 * Normalizes a changed/referenced path to a forward-slash workspace-relative path.
 * Returns null for empty, escaping, absolute (outside `cwd`), or vault/holdout paths.
 */
function normalizeRelPath(raw: unknown, cwd?: string): string | null {
  if (typeof raw !== "string") return null;
  let p = raw.trim();
  if (!p || p.length > 4096 || p.includes("://")) return null;
  const absLike = path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
  if (absLike) {
    if (!cwd || !isPathWithinDir(p, cwd)) return null;
    p = path.relative(path.resolve(cwd), path.resolve(p));
    if (!p) return null;
  }
  if (hasCrossPlatformPathEscape(p)) return null;
  p = path.posix.normalize(p.replace(/\\/g, "/"));
  while (p.startsWith("./")) p = p.slice(2);
  if (p.endsWith("/")) p = p.slice(0, -1);
  if (!p || p === "." || p === ".." || p.startsWith("../") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  if (hasVaultOrHoldoutSegment(p)) return null;
  if (cwd && process.env.VIBECODE_VAULT_DIR?.trim() && isInsideVaultDirectory(path.resolve(cwd, p))) return null;
  return p;
}

function normalizeList(raw: readonly unknown[], cwd?: string): string[] {
  const out = new Set<string>();
  for (const item of raw) {
    const norm = normalizeRelPath(item, cwd);
    if (norm) out.add(norm);
  }
  return [...out].sort(cmp);
}

function isDocFile(p: string): boolean {
  const lower = p.toLowerCase();
  const base = baseName(lower);
  if (lower.startsWith("docs/")) return true;
  if (base === "cmakelists.txt" || /^requirements.*\.txt$/.test(base)) return false; // runtime build inputs
  if (base.endsWith(".md") || base.endsWith(".markdown") || base.endsWith(".txt")) return true;
  return base === "license" || base.startsWith("license.") || base === ".gitignore" || base === ".editorconfig";
}

function isGlobalConfigFile(p: string): boolean {
  const lower = p.toLowerCase();
  const base = baseName(lower);
  if (GLOBAL_BASENAMES.has(base)) return true;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return true;
  if (TSCONFIG_RE.test(base) || GLOBAL_CONFIG_RE.test(base)) return true;
  if (base === ".env" || base.startsWith(".env.")) return true;
  return ENTRYPOINT_RE.test(lower) && !isDocFile(lower);
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

function runGit(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      timeout: 30_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
    });
  } catch (err: unknown) {
    const stderr = (err as { stderr?: unknown })?.stderr;
    const detail = typeof stderr === "string" && stderr.trim() ? stderr : errorMessage(err);
    throw new VibecodeError("EXEC_ERROR", `git ${args[0]} failed: ${scrubSingleLine(detail, 300)}`);
  }
}

function splitNul(out: string): string[] {
  return out.split("\0").filter((s) => s.length > 0);
}

/**
 * Lists changed files (staged + unstaged + optional `baseRef...HEAD` + optional untracked)
 * as sorted, deduplicated, forward-slash paths relative to `cwd`. Never uses a shell.
 */
export function getGitChangedFiles(cwd: string, options: GitChangedFilesOptions = {}): string[] {
  if (typeof cwd !== "string" || !cwd.trim() || PATH_CONTROL_RE.test(cwd)) {
    throw configError("getGitChangedFiles requires a valid working directory.");
  }
  let baseRef: unknown;
  let includeUntracked: unknown;
  if (options !== undefined && options !== null) {
    if (!isRecord(options)) throw configError("getGitChangedFiles options must be an object.");
    try {
      baseRef = Object.prototype.hasOwnProperty.call(options, "baseRef") ? options.baseRef : undefined;
      includeUntracked = Object.prototype.hasOwnProperty.call(options, "includeUntracked")
        ? options.includeUntracked
        : undefined;
    } catch {
      throw configError("getGitChangedFiles options could not be read safely.");
    }
  }
  if (baseRef !== undefined) {
    if (
      typeof baseRef !== "string" ||
      !BASE_REF_RE.test(baseRef) ||
      baseRef.startsWith("-") ||
      baseRef.startsWith("/") ||
      baseRef.startsWith(".") ||
      baseRef.startsWith("^") ||
      baseRef.startsWith("~") ||
      baseRef.includes("..") ||
      baseRef.includes("//") ||
      baseRef.includes("/.") ||
      baseRef.endsWith("/") ||
      baseRef.endsWith(".") ||
      baseRef.endsWith(".lock")
    ) {
      const preview = typeof baseRef === "string" ? scrubSingleLine(baseRef, 80) : typeof baseRef;
      throw configError(
        `Invalid git baseRef ${JSON.stringify(preview)}: must match /^[A-Za-z0-9._/~^-]{1,128}$/ and must not start with "-".`
      );
    }
  }
  const dir = path.resolve(cwd);
  let isDir = false;
  try {
    isDir = fs.statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new VibecodeError("EXEC_ERROR", "git changed-file detection failed: working directory does not exist.");

  const inside = runGit(dir, ["rev-parse", "--is-inside-work-tree"]).trim();
  if (inside !== "true") throw new VibecodeError("EXEC_ERROR", "git changed-file detection failed: not inside a git work tree.");

  const diffBase = ["diff", "--name-only", "--relative", "--no-renames", "--no-ext-diff", "-z"];
  const collected: string[] = [];
  collected.push(...splitNul(runGit(dir, [...diffBase, "--"])));
  collected.push(...splitNul(runGit(dir, [...diffBase, "--cached", "--"])));
  if (baseRef !== undefined) {
    collected.push(...splitNul(runGit(dir, [...diffBase, `${baseRef}...HEAD`, "--"])));
  }
  if (includeUntracked !== false) {
    collected.push(...splitNul(runGit(dir, ["ls-files", "--others", "--exclude-standard", "-z"])));
  }
  return normalizeList(collected, dir);
}

// ---------------------------------------------------------------------------
// import graph
// ---------------------------------------------------------------------------

function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
}

function isIdent(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

const LOOKBACK_LIMIT = 256;

function prevNonSpace(text: string, idx: number): number {
  let k = idx - 1;
  const stop = Math.max(-1, idx - 1 - LOOKBACK_LIMIT);
  while (k > stop && isWs(text.charCodeAt(k))) k--;
  return k > stop ? k : -1;
}

function wordEndingAt(text: string, end: number): string {
  if (end < 0) return "";
  let k = end;
  const stop = Math.max(-1, end - 16);
  while (k > stop && isIdent(text.charCodeAt(k))) k--;
  if (k >= 0 && (isIdent(text.charCodeAt(k)) || text.charCodeAt(k) === 46)) return ""; // too long or `.member`
  return text.slice(k + 1, end + 1);
}

function isImportContext(text: string, quoteIdx: number): boolean {
  const k = prevNonSpace(text, quoteIdx);
  if (k < 0) return false;
  if (text.charCodeAt(k) === 40 /* ( */) {
    const w = wordEndingAt(text, prevNonSpace(text, k));
    return w === "import" || w === "require";
  }
  const w = wordEndingAt(text, k);
  return w === "from" || w === "import";
}

function isLocalSpecifier(s: string): boolean {
  if (!s || s.length > 1024 || s.includes("\0")) return false;
  return s === "." || s === ".." || s.startsWith("./") || s.startsWith("../");
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

/**
 * Extracts static local relative import specifiers (`import/export ... from "./x"`,
 * `import "./x"`, `import("./x")`, `require("./x")`) with a single strict-O(N) linear scan
 * that skips comments, nested template literals (`${...}`), and regex literals.
 */
export function extractLocalImportSpecifiers(source: string): string[] {
  const text = typeof source === "string" ? source : "";
  const n = text.length;
  const out: string[] = [];
  const seen = new Set<string>();
  const templateBraceStack: number[] = [];
  let regexAllowed = true;
  let regexFailLineEnd = -1;
  let i = 0;

  const scanTemplateText = (): void => {
    while (i < n) {
      const ch = text.charCodeAt(i);
      if (ch === 92 /* \ */) {
        i += 2;
        continue;
      }
      if (ch === 96 /* ` */) {
        i++;
        regexAllowed = false;
        return;
      }
      if (ch === 36 /* $ */ && text.charCodeAt(i + 1) === 123 /* { */) {
        i += 2;
        templateBraceStack.push(0);
        regexAllowed = true;
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const c = text.charCodeAt(i);
    if (isWs(c)) {
      i++;
      continue;
    }
    if (c === 47 /* / */) {
      const nx = text.charCodeAt(i + 1);
      if (nx === 47) {
        const e = text.indexOf("\n", i + 2);
        i = e < 0 ? n : e + 1;
        continue;
      }
      if (nx === 42) {
        const e = text.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
        continue;
      }
      if (regexAllowed && i >= regexFailLineEnd) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const ch = text.charCodeAt(j);
          if (ch === 92 /* \ */) {
            const escaped = text.charCodeAt(j + 1);
            if (escaped === 10 || escaped === 13 || j + 1 >= n) break;
            j += 2;
            continue;
          }
          if (ch === 10 || ch === 13) break;
          if (ch === 91 /* [ */) {
            inClass = true;
            j++;
            continue;
          }
          if (ch === 93 /* ] */ && inClass) {
            inClass = false;
            j++;
            continue;
          }
          if (ch === 47 /* / */ && !inClass) {
            closed = true;
            j++;
            break;
          }
          j++;
        }
        if (closed) {
          i = j;
          regexAllowed = false;
          continue;
        }
        // Failed scan reached EOL/EOF without closing `/`; never re-scan this line (guarantees <= 2N).
        regexFailLineEnd = j;
      }
      i++;
      regexAllowed = true;
      continue;
    }
    if (c === 60 /* < */ && text.charCodeAt(i + 1) === 47 /* / */) {
      // JSX closing tag `</tag>` or fragment `</>` is never a `< /regex/`.
      i += 2;
      regexAllowed = false;
      continue;
    }
    if (c === 96 /* ` */) {
      i++;
      scanTemplateText();
      continue;
    }
    if (c === 123 /* { */) {
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1]++;
      i++;
      regexAllowed = true;
      continue;
    }
    if (c === 125 /* } */) {
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1];
        if (top > 0) {
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
          i++;
          regexAllowed = true;
        } else {
          templateBraceStack.pop();
          i++;
          scanTemplateText();
        }
        continue;
      }
      i++;
      regexAllowed = true;
      continue;
    }
    if (c === 39 || c === 34) {
      let j = i + 1;
      let closed = false;
      let escaped = false;
      while (j < n) {
        const ch = text.charCodeAt(j);
        if (ch === 92) {
          escaped = true;
          j += 2;
          continue;
        }
        if (ch === c) {
          closed = true;
          break;
        }
        if (ch === 10 || ch === 13) break;
        j++;
      }
      if (closed && !escaped) {
        const value = text.slice(i + 1, j);
        if (isLocalSpecifier(value) && !seen.has(value) && isImportContext(text, i)) {
          seen.add(value);
          out.push(value);
        }
      }
      i = closed ? j + 1 : Math.min(n, j);
      regexAllowed = false;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdent(text.charCodeAt(j))) j++;
      const len = j - i;
      regexAllowed = len <= 10 && REGEX_PRECEDING_KEYWORDS.has(text.slice(i, j));
      i = j;
      continue;
    }
    if (c >= 48 && c <= 57) {
      let j = i + 1;
      while (j < n) {
        const ch = text.charCodeAt(j);
        if (isIdent(ch) || ch === 46) j++;
        else break;
      }
      i = j;
      regexAllowed = false;
      continue;
    }
    if (c === 41 /* ) */ || c === 93 /* ] */) {
      i++;
      regexAllowed = false;
      continue;
    }
    if ((c === 43 || c === 45) && text.charCodeAt(i + 1) === c) {
      i += 2;
      regexAllowed = false;
      continue;
    }
    if (
      c === 40 || c === 91 || c === 59 || c === 44 || c === 58 || c === 63 || c === 61 ||
      c === 33 || c === 38 || c === 124 || c === 94 || c === 126 || c === 42 || c === 37 ||
      c === 43 || c === 45 || c === 60 || c === 62
    ) {
      i++;
      regexAllowed = true;
      continue;
    }
    i++;
  }
  return out;
}

function resolveLocalImport(fromRel: string, spec: string, files: ReadonlySet<string>): string | null {
  const cleaned = spec.split(/[?#]/)[0] ?? "";
  const dir = path.posix.dirname(fromRel);
  let base = path.posix.normalize(path.posix.join(dir === "." ? "" : dir, cleaned));
  if (base.endsWith("/")) base = base.slice(0, -1);
  if (base === ".") base = "";
  if (base === ".." || base.startsWith("../") || base.startsWith("/")) return null;
  const candidates: string[] = [];
  if (base) {
    candidates.push(base);
    const ext = path.posix.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    if (ext === ".js") candidates.push(`${stem}.ts`, `${stem}.tsx`);
    else if (ext === ".jsx") candidates.push(`${stem}.tsx`);
    else if (ext === ".mjs") candidates.push(`${stem}.mts`);
    else if (ext === ".cjs") candidates.push(`${stem}.cts`);
    for (const e of RESOLVE_EXTS) candidates.push(base + e);
  }
  const prefix = base ? `${base}/` : "";
  for (const idx of INDEX_FILES) candidates.push(prefix + idx);
  for (const cand of candidates) {
    if (files.has(cand)) return cand;
  }
  return null;
}

function readPrefix(abs: string, maxBytes: number): { text: string; truncated: boolean } {
  const fd = fs.openSync(abs, "r");
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { text: "", truncated: true };
    const size = st.size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const read = fs.readSync(fd, buf, off, len - off, off);
      if (read <= 0) break;
      off += read;
    }
    return { text: buf.toString("utf8", 0, off), truncated: size > maxBytes };
  } finally {
    fs.closeSync(fd);
  }
}

/** True when `buildLocalImportGraph` hit a file-count/size/read bound, so edges may be missing. */
export function isImportGraphTruncated(graph: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  return !!graph && typeof graph === "object" && TRUNCATED_GRAPHS.has(graph);
}

/**
 * Bounded BFS scan of `cwd` building `Map<fileRelPosix, Set<importedFileRelPosix>>` from
 * static local relative imports. Skips build/vendor/vault dirs and symlinks escaping `cwd`
 * or targeting vault/holdout/skipped directories or already-visited directories (cycle-safe).
 */
export function buildLocalImportGraph(
  cwd: string,
  options: { maxFiles?: number; maxFileBytes?: number } = {}
): Map<string, Set<string>> {
  if (typeof cwd !== "string" || !cwd.trim() || PATH_CONTROL_RE.test(cwd)) {
    throw configError("buildLocalImportGraph requires a directory.");
  }
  const maxFiles = clampInt(own(options, "maxFiles"), MAX_IMPACT_GRAPH_FILES, 1, 100_000);
  const maxFileBytes = clampInt(own(options, "maxFileBytes"), MAX_IMPACT_FILE_BYTES, 1, 64 * 1024 * 1024);
  const maxEntries = maxFiles * 50;
  const root = path.resolve(cwd);
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
    if (!fs.statSync(rootReal).isDirectory()) throw new Error("not a directory");
  } catch {
    throw configError("Impact graph root is not a readable directory.");
  }
  const dirKey = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const hasActiveVaultEnv = Boolean(process.env.VIBECODE_VAULT_DIR?.trim());
  const visitedRealDirs = new Set<string>([dirKey(rootReal)]);
  const codeFiles: string[] = [];
  const allFiles = new Set<string>();
  const queue: Array<{ rel: string; real: string }> = [{ rel: "", real: rootReal }];
  let truncated = false;
  let entries = 0;

  scan: for (let qi = 0; qi < queue.length; qi++) {
    const current = queue[qi];
    if (!current) continue;
    const relDir = current.rel;
    const absDir = current.real;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      truncated = true;
      continue;
    }
    dirents.sort((a, b) => cmp(a.name, b.name));
    for (const d of dirents) {
      if (++entries > maxEntries) {
        truncated = true;
        break scan;
      }
      const name = d.name;
      if (hasVaultOrHoldoutSegment(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const childAbs = path.join(absDir, name);
      let isDir = d.isDirectory();
      let isFile = d.isFile();
      let resolvedDirReal = childAbs;
      if (d.isSymbolicLink()) {
        let real: string;
        try {
          real = fs.realpathSync(childAbs);
        } catch {
          continue;
        }
        if (!isPathWithinDir(real, rootReal)) continue; // refuse symlinks escaping cwd
        const realRelPosix = path.relative(rootReal, real).replace(/\\/g, "/");
        if (realRelPosix) {
          if (hasVaultOrHoldoutSegment(realRelPosix)) continue; // refuse symlinks into .vibecode-vault / holdouts
          if (realRelPosix.split("/").some((seg) => SKIP_DIRS.has(seg))) continue;
        }
        if (isInsideVaultDirectory(real)) continue;
        try {
          const st = fs.statSync(real);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
        resolvedDirReal = real;
      } else if (hasActiveVaultEnv && isInsideVaultDirectory(childAbs)) {
        continue;
      }
      if (isDir) {
        if (SKIP_DIRS.has(name)) continue;
        const key = dirKey(resolvedDirReal);
        if (visitedRealDirs.has(key)) continue;
        visitedRealDirs.add(key);
        queue.push({ rel, real: resolvedDirReal });
        continue;
      }
      if (!isFile) continue;
      allFiles.add(rel);
      const lowerName = name.toLowerCase();
      if (CODE_EXTS.has(extOf(lowerName)) && !lowerName.endsWith(".min.js")) {
        if (codeFiles.length >= maxFiles) {
          truncated = true;
          continue;
        }
        codeFiles.push(rel);
      }
    }
  }

  const graph = new Map<string, Set<string>>();
  for (const rel of codeFiles) {
    let text = "";
    try {
      const res = readPrefix(path.join(root, ...rel.split("/")), maxFileBytes);
      text = res.text;
      if (res.truncated) truncated = true;
    } catch {
      truncated = true;
    }
    const deps: string[] = [];
    for (const spec of extractLocalImportSpecifiers(text)) {
      const resolved = resolveLocalImport(rel, spec, allFiles);
      if (resolved && resolved !== rel) deps.push(resolved);
    }
    graph.set(rel, new Set(sortedUnique(deps)));
  }
  if (truncated) TRUNCATED_GRAPHS.add(graph);
  return graph;
}

function buildReverseGraph(graph: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string[]> {
  const reverse = new Map<string, string[]>();
  try {
    if (!graph || typeof graph.forEach !== "function") return reverse;
    graph.forEach((deps, importer) => {
      if (typeof importer !== "string" || hasVaultOrHoldoutSegment(importer)) return;
      if (!deps || typeof deps.forEach !== "function") return;
      deps.forEach((dep) => {
        if (typeof dep !== "string" || hasVaultOrHoldoutSegment(dep)) return;
        const list = reverse.get(dep);
        if (list) list.push(importer);
        else reverse.set(dep, [importer]);
      });
    });
  } catch {
    // Hostile or malformed graph maps degrade safely to an empty reverse map.
  }
  return reverse;
}

function countGraphNodes(graph: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const nodes = new Set<string>();
  try {
    if (!graph || typeof graph.forEach !== "function") return nodes;
    graph.forEach((deps, importer) => {
      if (typeof importer === "string" && !hasVaultOrHoldoutSegment(importer)) nodes.add(importer);
      if (deps && typeof deps.forEach === "function") {
        deps.forEach((d) => {
          if (typeof d === "string" && !hasVaultOrHoldoutSegment(d)) nodes.add(d);
        });
      }
    });
  } catch {
    // Ignore hostile graph traps.
  }
  return nodes;
}

function bfsImporters(reverse: ReadonlyMap<string, readonly string[]>, starts: readonly string[]): Set<string> {
  const seen = new Set<string>(starts);
  const queue = [...starts];
  for (let qi = 0; qi < queue.length; qi++) {
    const importers = reverse.get(queue[qi] ?? "");
    if (!importers) continue;
    for (const imp of importers) {
      if (!seen.has(imp)) {
        seen.add(imp);
        queue.push(imp);
      }
    }
  }
  return seen;
}

/** Cycle-safe reverse-import BFS; returns sorted unique paths including the changed files. */
export function collectTransitiveImporters(
  changedFiles: readonly string[],
  graph: ReadonlyMap<string, ReadonlySet<string>>
): string[] {
  let raw: unknown[] = [];
  if (safeIsArray(changedFiles)) {
    try {
      raw = [...changedFiles];
    } catch {
      raw = [];
    }
  }
  const starts = normalizeList(raw);
  return [...bfsImporters(buildReverseGraph(graph), starts)].sort(cmp);
}

// ---------------------------------------------------------------------------
// invariant matching
// ---------------------------------------------------------------------------

interface PreparedInvariant {
  index: number;
  id: string;
  domain: Domain;
  type: string;
  refs: string[];
  routeTokens: string[][];
}

interface FileMatch {
  index: number;
  kind: string;
}

function tokenize(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function looksLikeFileToken(tok: string): boolean {
  if (!tok || tok.includes("://") || tok.startsWith("-")) return false;
  return tok.includes("/") || tok.includes("\\") || /\.[A-Za-z0-9]{1,8}$/.test(tok);
}

function fileTokensFromCommand(value: unknown, push: (tok: string) => void): void {
  const parts: string[] = [];
  const pushSplit = (str: string): void => {
    const bounded = str.length > 8192 ? str.slice(0, 8192) : str;
    for (const piece of bounded.split(/\s+/)) {
      if (parts.length >= MAX_REF_TOKENS) return;
      if (piece) parts.push(piece);
    }
  };
  if (typeof value === "string") {
    pushSplit(value);
  } else if (safeIsArray(value)) {
    try {
      for (const v of value) {
        if (parts.length >= MAX_REF_TOKENS) break;
        if (typeof v === "string") pushSplit(v);
      }
    } catch {
      // Ignore hostile array traps.
    }
  }
  for (let raw of parts) {
    raw = raw.replace(/^['"]+|['"]+$/g, "");
    if (raw.startsWith("-")) {
      const eq = raw.indexOf("=");
      if (eq < 0) continue;
      raw = raw.slice(eq + 1);
    }
    if (looksLikeFileToken(raw)) push(raw);
  }
}

function collectRouteStrings(value: unknown, out: string[], depth: number, seen: WeakSet<object>): void {
  if (out.length >= MAX_ROUTE_STRINGS || depth > 3 || value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (safeIsArray(value)) {
    try {
      let count = 0;
      for (const item of value) {
        if (count++ >= MAX_ROUTE_STRINGS || out.length >= MAX_ROUTE_STRINGS) break;
        collectRouteStrings(item, out, depth + 1, seen);
      }
    } catch {
      // Ignore hostile array traps.
    }
    return;
  }
  if (!isRecord(value)) return;
  for (const key of ROUTE_KEYS) {
    const v = own(value, key);
    if (typeof v === "string" && out.length < MAX_ROUTE_STRINGS) out.push(v.slice(0, 2048));
  }
  for (const nested of ["request", "steps", "finallySteps"]) {
    const nv = own(value, nested);
    if (nv !== undefined) collectRouteStrings(nv, out, depth + 1, seen);
  }
}

function jsToTsVariants(ref: string): string[] {
  const ext = path.posix.extname(ref);
  const stem = ref.slice(0, ref.length - ext.length);
  if (ext === ".js") return [ref, `${stem}.ts`, `${stem}.tsx`];
  if (ext === ".jsx") return [ref, `${stem}.tsx`];
  if (ext === ".mjs") return [ref, `${stem}.mts`];
  if (ext === ".cjs") return [ref, `${stem}.cts`];
  return [ref];
}

function prepareInvariants(
  contract: ContractV02,
  entries: ReadonlyArray<{ inv: Record<string, unknown>; id: string; domain: Domain }>,
  cwd?: string
): PreparedInvariant[] {
  const target = own(contract, "target");
  const rawSources = own(target, "sources");
  const sources: unknown[] = [];
  if (safeIsArray(rawSources)) {
    try {
      for (const s of rawSources) sources.push(s);
    } catch {
      // Ignore hostile sources array traps.
    }
  }
  const sourceRefs = new Map<string, { kind: string; refs: string[] }>();
  for (const src of sources) {
    const srcId = own(src, "id");
    if (typeof srcId !== "string") continue;
    const refs: string[] = [];
    fileTokensFromCommand(own(src, "ref"), (tok) => {
      const norm = normalizeRelPath(tok, cwd);
      if (norm) refs.push(...jsToTsVariants(norm));
    });
    const srcKind = own(src, "kind");
    sourceRefs.set(srcId, { kind: typeof srcKind === "string" ? srcKind : "", refs });
  }

  return entries.map(({ inv, id, domain }, index) => {
    const rawInput = own(inv, "input");
    const input: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
    const refs = new Set<string>();
    const addRef = (raw: unknown): void => {
      const norm = normalizeRelPath(raw, cwd);
      if (norm) for (const v of jsToTsVariants(norm)) refs.add(v);
    };
    // URL paths like "/users" normalize to null unless they are real files inside `cwd`.
    for (const key of FILE_REF_KEYS) addRef(own(input, key));
    for (const key of COMMAND_KEYS) fileTokensFromCommand(own(input, key), addRef);
    const invSourceId = own(inv, "sourceId");
    for (const [srcId, src] of sourceRefs) {
      const applies = typeof invSourceId === "string" ? invSourceId === srcId : src.kind === domain || sources.length === 1;
      if (applies) for (const r of src.refs) refs.add(r);
    }

    const routeStrings: string[] = [];
    collectRouteStrings(input, routeStrings, 0, new WeakSet<object>());
    routeStrings.push(id);
    const desc = own(inv, "description");
    if (typeof desc === "string") routeStrings.push(desc.slice(0, 4096));
    const tags = own(inv, "tags");
    if (safeIsArray(tags)) {
      try {
        let count = 0;
        for (const t of tags) {
          if (count++ >= 64) break;
          if (typeof t === "string") routeStrings.push(t.slice(0, 256));
        }
      } catch {
        // Ignore hostile tags array traps.
      }
    }
    const routeTokens = routeStrings.map(tokenize).filter((t) => t.length > 0);
    const rawType = own(inv, "type");

    return {
      index,
      id,
      domain,
      type: typeof rawType === "string" ? rawType : "",
      refs: [...refs],
      routeTokens
    };
  });
}

function refMatchesFile(ref: string, file: string): boolean {
  return file === ref || file.startsWith(`${ref}/`) || file.endsWith(`/${ref}`);
}

function pluralEq(a: string, b: string): boolean {
  return a === b || `${a}s` === b || a === `${b}s` || `${a}es` === b || a === `${b}es`;
}

function windowMatches(tokens: readonly string[], stem: string): boolean {
  for (let i = 0; i < tokens.length; i++) {
    let acc = "";
    for (let j = i; j < tokens.length; j++) {
      acc += tokens[j];
      if (pluralEq(acc, stem)) return true;
      if (acc.length > stem.length + 2) break;
    }
  }
  return false;
}

/** Route stems for a file: the first dotted basename segment plus up to two non-generic parent dirs. */
function routeStemsForFile(file: string): string[] {
  const segs = file.toLowerCase().split("/");
  const base = segs[segs.length - 1] ?? "";
  const candidates = [base.split(".")[0] ?? "", segs[segs.length - 2] ?? "", segs[segs.length - 3] ?? ""];
  const out: string[] = [];
  for (const cand of candidates) {
    const joined = tokenize(cand).join("");
    if (joined.length >= 3 && !GENERIC_STEMS.has(joined) && !out.includes(joined)) out.push(joined);
  }
  return out;
}

function affinityMatches(file: string, type: string): boolean {
  const lower = file.toLowerCase();
  const segs = lower.split("/");
  const base = segs[segs.length - 1] ?? "";
  const names = new Set<string>(segs.slice(0, -1));
  names.add(base.split(".")[0] ?? "");
  const ext = extOf(base);
  const has = (set: ReadonlySet<string>): boolean => {
    for (const n of names) if (set.has(n)) return true;
    return false;
  };
  if ((WEB_AFFINITY_EXTS.has(ext) || has(WEB_AFFINITY_SEGMENTS)) && (type.startsWith("web_") || type.startsWith("image_"))) return true;
  if (has(CLI_AFFINITY_SEGMENTS) && type === "command") return true;
  if (has(HTTP_AFFINITY_SEGMENTS) && HTTP_TYPES.has(type)) return true;
  if (ext === ".svg" && type === "plugin_svg_a11y") return true;
  if (ext === ".json" && type === "plugin_state_file") return true;
  return false;
}

/** Tiered matching: explicit path + route token first; domain affinity only when nothing more precise matched. */
function matchFile(file: string, prepared: readonly PreparedInvariant[], explicitOnly: boolean): FileMatch[] {
  const out: FileMatch[] = [];
  const stems = explicitOnly ? [] : routeStemsForFile(file);
  for (const inv of prepared) {
    if (inv.refs.some((r) => refMatchesFile(r, file))) out.push({ index: inv.index, kind: "explicit_path" });
    else if (stems.some((s) => inv.routeTokens.some((t) => windowMatches(t, s)))) out.push({ index: inv.index, kind: "route_token" });
  }
  if (out.length > 0 || explicitOnly) return out;
  for (const inv of prepared) {
    if (affinityMatches(file, inv.type)) out.push({ index: inv.index, kind: "domain_affinity" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// analysis
// ---------------------------------------------------------------------------

function isContractFile(p: string): boolean {
  const lower = p.toLowerCase();
  return (
    lower === CONTRACT_PATH ||
    lower.endsWith(`/${CONTRACT_PATH}`) ||
    lower === ".vibecode/contract.lock.json" ||
    lower.endsWith("/.vibecode/contract.lock.json")
  );
}

function isVibecodeEphemeralOutput(p: string): boolean {
  const lower = p.toLowerCase();
  const base = lower.endsWith(".tmp") ? lower.slice(0, -4) : lower;
  if (VIBECODE_EPHEMERAL_FILES.has(base)) return true;
  return lower.startsWith(".vibecode/cache/") || lower.startsWith(".vibecode/artifacts/");
}

/**
 * Maps changed files to impacted invariants/slices with fail-closed fallbacks to a full run.
 */
export function analyzeImpact(
  contract: ContractV02,
  changedFiles: readonly string[],
  options: ImpactAnalysisOptions = {}
): ImpactAnalysisReport {
  const rawInvariants = own(contract, "invariants");
  if (!isRecord(contract) || !safeIsArray(rawInvariants)) {
    throw new VibecodeError("CONTRACT_INVALID", "analyzeImpact requires a contract with an invariants array.");
  }
  const seenIds = new Set<string>();
  const entries: Array<{ inv: Record<string, unknown>; id: string; domain: Domain }> = [];
  try {
    for (const inv of rawInvariants) {
      const id = own(inv, "id");
      if (isRecord(inv) && typeof id === "string" && id && !seenIds.has(id)) {
        seenIds.add(id);
        entries.push({ inv, id, domain: safeInferDomain(inv) });
      }
    }
  } catch {
    throw new VibecodeError("CONTRACT_INVALID", "analyzeImpact could not read contract.invariants safely.");
  }
  const indexById = new Map(entries.map((entry, i) => [entry.id, i] as const));
  const prevFailedSet = new Set<number>();
  const rawPrevFailed = own(options, "previousFailedIds");
  if (safeIsArray(rawPrevFailed)) {
    try {
      for (const id of rawPrevFailed) {
        const idx = typeof id === "string" ? indexById.get(id) : undefined;
        if (idx !== undefined) prevFailedSet.add(idx);
      }
    } catch {
      // Ignore hostile previousFailedIds traps.
    }
  }
  const rawCwd = own(options, "cwd");
  const cwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd : undefined;
  const selectAllOnEmpty = own(options, "selectAllOnEmpty") === true;
  const includeSlices = own(options, "includeSlices") !== false;
  const rawGraph = own(options, "graph") as ReadonlyMap<string, ReadonlySet<string>> | undefined;

  let rawList: unknown[] = [];
  let tooMany = false;
  if (safeIsArray(changedFiles)) {
    try {
      let count = 0;
      for (const item of changedFiles) {
        if (count >= MAX_IMPACT_FILES_INPUT) {
          tooMany = true;
          break;
        }
        rawList.push(item);
        count++;
      }
    } catch {
      rawList = [];
      tooMany = true; // Fail closed if changedFiles array throws during iteration.
    }
  }
  const changed = normalizeList(rawList, cwd).filter((p) => !isVibecodeEphemeralOutput(p));
  const changedSet = new Set(changed);

  const records = new Map<number, { kinds: Set<string>; files: Set<string> }>();
  const record = (index: number, kind: string, file?: string): void => {
    let rec = records.get(index);
    if (!rec) {
      rec = { kinds: new Set(), files: new Set() };
      records.set(index, rec);
    }
    rec.kinds.add(kind);
    if (file) rec.files.add(file);
  };
  for (const idx of prevFailedSet) record(idx, "previous_failure");

  let transitive: string[] = [];
  const finalize = (fallbackReason: ImpactFallbackReason, docsOnly = false): ImpactAnalysisReport => {
    const fallbackToFull = fallbackReason !== "none";
    const selectedIdx = fallbackToFull ? new Set(entries.map((_, i) => i)) : new Set(records.keys());
    const selectedInvariantIds: string[] = [];
    const skippedInvariantIds: string[] = [];
    entries.forEach((entry, i) => (selectedIdx.has(i) ? selectedInvariantIds : skippedInvariantIds).push(entry.id));
    const matches: InvariantImpactMatch[] = [];
    entries.forEach((entry, i) => {
      const rec = records.get(i);
      if (!rec) return;
      matches.push({
        id: scrubSingleLine(entry.id, 240) || `invariant-${i + 1}`,
        domain: entry.domain,
        matchedBy: MATCH_KIND_ORDER.filter((k) => rec.kinds.has(k)),
        files: sortedUnique([...rec.files].map(scrubText))
      });
    });
    const affectedSliceIds: string[] = [];
    const seenSlices = new Set<string>();
    const rawSlices = includeSlices ? own(contract, "slices") : undefined;
    if (safeIsArray(rawSlices)) {
      const selectedIds = new Set(selectedInvariantIds);
      try {
        for (const slice of rawSlices) {
          const sliceId = own(slice, "id");
          const sliceInvIds = own(slice, "invariantIds");
          if (typeof sliceId !== "string" || !safeIsArray(sliceInvIds) || seenSlices.has(sliceId)) continue;
          let hit = false;
          try {
            for (const id of sliceInvIds) {
              if (typeof id === "string" && selectedIds.has(id)) {
                hit = true;
                break;
              }
            }
          } catch {
            hit = false;
          }
          if (hit) {
            seenSlices.add(sliceId);
            affectedSliceIds.push(sliceId);
          }
        }
      } catch {
        // Ignore hostile slices traps.
      }
    }
    const total = entries.length;
    const skipped = skippedInvariantIds.length;
    return {
      changedFiles: changed.map(scrubText),
      transitiveFiles: transitive.map(scrubText),
      selectedInvariantIds,
      skippedInvariantIds,
      affectedSliceIds,
      fallbackToFull,
      fallbackReason,
      docsOnly,
      matches,
      summary: {
        total,
        selected: selectedInvariantIds.length,
        skipped,
        reductionPct: total > 0 ? Math.round((skipped / total) * 1000) / 10 : 0
      }
    };
  };

  // ponytail: an oversized change set is treated as a broad blast radius rather than partially analyzed.
  if (tooMany) return finalize("shared_hub");
  if (changed.some(isContractFile)) return finalize("contract_changed");
  if (changed.some(isGlobalConfigFile)) return finalize("global_config");
  if (changed.length === 0) return finalize(selectAllOnEmpty ? "empty_selection_full" : "none");

  const prepared = prepareInvariants(contract, entries, cwd);
  const docFiles = changed.filter(isDocFile);
  const codeFiles = changed.filter((f) => !isDocFile(f));

  let docMatched = false;
  for (const doc of docFiles) {
    for (const m of matchFile(doc, prepared, true)) {
      docMatched = true;
      record(m.index, m.kind, doc);
    }
  }
  if (codeFiles.length === 0 && !docMatched) return finalize("none", true);

  let graph: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let hasGraphForEach = false;
  try {
    hasGraphForEach = Boolean(rawGraph && typeof rawGraph.forEach === "function");
  } catch {
    hasGraphForEach = false;
  }
  if (hasGraphForEach && rawGraph) graph = rawGraph;
  else if (cwd && codeFiles.length > 0) graph = buildLocalImportGraph(cwd);

  const reverse = buildReverseGraph(graph);
  const nodes = countGraphNodes(graph);
  const fileMatchCache = new Map<string, FileMatch[]>();
  const transitiveSet = new Set<string>();
  let sharedHub = false;
  let unmapped = false;

  for (const file of codeFiles) {
    const closure = bfsImporters(reverse, [file]);
    const matched = new Set<number>();
    let inGraph = 0;
    for (const f of closure) {
      if (nodes.has(f)) inGraph++;
      if (!changedSet.has(f)) transitiveSet.add(f);
      let fm = fileMatchCache.get(f);
      if (!fm) {
        fm = matchFile(f, prepared, isDocFile(f));
        fileMatchCache.set(f, fm);
      }
      for (const m of fm) {
        matched.add(m.index);
        record(m.index, m.kind, f);
      }
    }
    if (matched.size === 0) unmapped = true;
    if (nodes.size >= 6 && inGraph / nodes.size > 0.6) {
      const domains = new Set<Domain>();
      for (const idx of matched) {
        const p = prepared[idx];
        if (p) domains.add(p.domain);
      }
      if (domains.size >= 2) sharedHub = true;
    }
  }
  transitive = [...transitiveSet].sort(cmp);

  if (sharedHub) return finalize("shared_hub");
  if (unmapped || (codeFiles.length > 0 && isImportGraphTruncated(graph))) return finalize("unmapped_code_change");
  if (records.size === 0 && selectAllOnEmpty) return finalize("empty_selection_full");
  return finalize("none");
}

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------

const ANSI = { bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m", reset: "\x1b[0m" };

/** Renders an impact report for terminals: no ANSI unless `color: true`, all dynamic text sanitized. */
export function formatPrettyImpact(report: ImpactAnalysisReport, options: { color?: boolean } = {}): string {
  const color = own(options, "color") === true;
  const paint = (code: string, text: string): string => (color ? `${code}${text}${ANSI.reset}` : text);
  const clean = (v: unknown, max = 240): string => scrubSingleLine(safeString(v), max);
  const list = (items: unknown): string[] => {
    if (!safeIsArray(items)) return [];
    const out: string[] = [];
    try {
      for (const x of items) out.push(clean(x));
    } catch {
      // Ignore hostile array traps.
    }
    return out;
  };
  const r = isRecord(report) ? report : {};
  const rawSummary = own(r, "summary");
  const summary = isRecord(rawSummary) ? rawSummary : { total: 0, selected: 0, skipped: 0, reductionPct: 0 };
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const lines: string[] = [];

  lines.push(
    paint(ANSI.bold, "Impact analysis: ") +
      `${num(own(summary, "selected"))}/${num(own(summary, "total"))} invariants selected, ${num(own(summary, "skipped"))} skipped (${num(own(summary, "reductionPct"))}% reduction)`
  );
  let mode: string;
  if (own(r, "fallbackToFull") === true) mode = paint(ANSI.yellow, `FULL RUN (fallback: ${clean(own(r, "fallbackReason"), 40)})`);
  else if (own(r, "docsOnly") === true) mode = paint(ANSI.green, "docs-only (re-checking previously failed invariants only)");
  else mode = paint(ANSI.green, "targeted");
  lines.push(`Mode: ${mode}`);

  const section = (title: string, items: string[]): void => {
    lines.push(paint(ANSI.cyan, `${title} (${items.length}):`));
    if (items.length === 0) {
      lines.push(paint(ANSI.dim, "  (none)"));
      return;
    }
    for (const item of items.slice(0, MAX_LIST_IN_PRETTY)) lines.push(`  - ${item}`);
    if (items.length > MAX_LIST_IN_PRETTY) lines.push(paint(ANSI.dim, `  ... and ${items.length - MAX_LIST_IN_PRETTY} more`));
  };
  section("Changed files", list(own(r, "changedFiles")));
  const transitiveFiles = list(own(r, "transitiveFiles"));
  if (transitiveFiles.length > 0) section("Transitive importers", transitiveFiles);

  const matchesById = new Map<string, Record<string, unknown>>();
  const rawMatches = own(r, "matches");
  if (safeIsArray(rawMatches)) {
    try {
      for (const m of rawMatches) {
        const mId = own(m, "id");
        if (isRecord(m) && typeof mId === "string") {
          matchesById.set(mId, m);
          const cleanedId = clean(mId);
          if (cleanedId && !matchesById.has(cleanedId)) matchesById.set(cleanedId, m);
        }
      }
    } catch {
      // Ignore hostile matches array traps.
    }
  }
  const selectedIds: unknown[] = [];
  const rawSelected = own(r, "selectedInvariantIds");
  if (safeIsArray(rawSelected)) {
    try {
      for (const id of rawSelected) selectedIds.push(id);
    } catch {
      // Ignore hostile array traps.
    }
  }
  const selectedLines = selectedIds.map((id) => {
    const cleanedId = clean(id);
    const m = (typeof id === "string" ? matchesById.get(id) : undefined) ?? matchesById.get(cleanedId);
    if (!m) return cleanedId;
    const via = list(own(m, "matchedBy")).join(", ");
    const files = list(own(m, "files"));
    const fileText = files.length ? `: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", ..." : ""}` : "";
    return `${cleanedId} [${clean(own(m, "domain"), 20)}] via ${via}${fileText}`;
  });
  section("Selected invariants", selectedLines);
  const slices = list(own(r, "affectedSliceIds"));
  if (slices.length > 0) lines.push(`${paint(ANSI.cyan, "Affected slices:")} ${slices.slice(0, MAX_LIST_IN_PRETTY).join(", ")}`);
  return `${lines.join("\n")}\n`;
}
