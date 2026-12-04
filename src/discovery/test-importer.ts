/**
 * Zero-dependency, strictly O(N) static Test-Suite-to-Contract Importer for `vibecode-anything`.
 *
 * Statically scans JS/TS (`node:test`, Jest, Vitest, Supertest) and Python (`pytest`) test suites
 * WITHOUT ever executing untrusted code (`eval`, `vm`, `import()`, or spawning user test files),
 * extracting HTTP (`type: "http"`) and CLI (`type: "command"`) behavioral invariants, scrubbing
 * secrets, grouping suites into slices, and partitioning negative/boundary tests into holdouts.
 */

import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { assertValidContract, makeDefaultContract, normalizeContract } from "../core/schema.js";
import {
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  isSecretRelativePath,
  redactSensitiveText,
  sanitizeSingleLine,
  stripTerminalEscapes
} from "../core/security.js";
import { writeSpecFile } from "../core/spec-writer.js";
import { CONTRACT_FILE, resolveWorkspace, writeContract } from "../core/store.js";
import type {
  ContractSlice,
  ContractV02,
  Domain,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonPathAssertion
} from "../core/types.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";

export type TestFramework = "node-test" | "jest" | "vitest" | "supertest" | "pytest" | "unknown";

export interface ImportedTestCase {
  id: string;
  title: string;
  suite?: string;
  file: string;
  line: number;
  framework: TestFramework;
  kind: "http" | "command";
  holdoutCandidate: boolean;
  invariant: Invariant;
}

export interface ParsedTestFile {
  file: string;
  framework: TestFramework;
  cases: ImportedTestCase[];
  warnings: string[];
  skippedTests: number;
}

export interface ImportTestsOptions {
  cwd?: string;
  name?: string;
  baseUrl?: string;
  target?: string;
  force?: boolean;
  noSpec?: boolean;
  partitionHoldouts?: boolean;
  maxFiles?: number;
  maxFileBytes?: number;
  maxInvariants?: number;
}

export interface ImportTestsResult {
  contract: ContractV02;
  holdoutCount: number;
  filesScanned: number;
  frameworks: TestFramework[];
  warnings: string[];
  importedCount: number;
  contractPath?: string;
  specPath?: string;
}

export const MAX_IMPORT_TEST_FILES = 200;
export const MAX_IMPORT_TEST_FILE_BYTES = 512 * 1024;
export const MAX_IMPORT_INVARIANTS = 500;
export const MAX_IMPORT_SCAN_DEPTH = 8;

const MAX_SUITE_NESTING_DEPTH = 12;
const MAX_LITERAL_DEPTH = 12;
const MAX_LITERAL_ENTRIES = 128;
const MAX_SCOPE_BINDINGS = 96;
const MAX_TEMPLATE_DEPTH = 8;
const MAX_GENERIC_TOKENS = 48;
const MAX_CALLS_PER_TEST = 128;

const ALLOWED_IMPORT_OPTION_KEYS: ReadonlySet<string> = new Set([
  "cwd",
  "name",
  "baseUrl",
  "target",
  "force",
  "noSpec",
  "partitionHoldouts",
  "maxFiles",
  "maxFileBytes",
  "maxInvariants"
]);

const SKIPPED_SCAN_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".vibecode",
  ".venv",
  "venv",
  "__pycache__"
]);

const JS_TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;
const PY_TEST_FILE_RE = /(?:^test_.*\.py$|_test\.py$)/i;

const EXTRA_SENSITIVE_HEADER_RE =
  /^(?:api[_-]?key|apikey|x-[a-z0-9-]*(?:key|token|secret|auth|cookie|session|credential|password|csrf|xsrf|sig(?:nature)?)|csrf[_-]?token|xsrf[_-]?token|www-authenticate|proxy-authenticate|authentication|auth-token|access-token|refresh-token|session-token|private-key)$/i;

const EXTRA_SENSITIVE_QUERY_PARAM_RE =
  /^(?:csrf[_-]?token|xsrf[_-]?token|session[_-]?token|secret[_-]?key|access[_-]?key|cookie|set[_-]?cookie|authorization|bearer|passphrase|credential|x-[a-z0-9-]*(?:key|token|secret|auth|csrf|xsrf))$/i;

const SENSITIVE_CLI_FLAG_RE =
  /^--?(?:api[-_]?key|apikey|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|csrf[-_]?token|xsrf[-_]?token|session[-_]?(?:id|token)|token|secret|client[-_]?secret|webhook[-_]?secret|password|passwd|passphrase|private[-_]?key|cookie|bearer|jwt|credential)$/i;

const SIMPLE_TEMPLATE_EXPR_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,80}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CONTROL_RE = /[\x00-\x1f\x7f]/;

const HOLDOUT_TITLE_RE =
  /(?:^|[\s_\-/])(?:invalid|error|reject|fail|unauth|forbidden|not[\s_-]?found|missing|edge|bad)/i;

const VALID_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);

const HTTP_METHOD_NAME_MAP: ReadonlyMap<string, string> = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["del", "DELETE"],
  ["head", "HEAD"],
  ["options", "OPTIONS"]
]);

const PY_HTTP_RECEIVERS: ReadonlySet<string> = new Set([
  "requests",
  "httpx",
  "client",
  "test_client",
  "api_client",
  "async_client",
  "http_client",
  "session",
  "app_client"
]);

const CLI_INTERPRETERS: ReadonlySet<string> = new Set([
  "node",
  "nodejs",
  "python",
  "python3",
  "py",
  "tsx",
  "ts-node",
  "npx",
  "bun",
  "deno"
]);

const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|sh|bash)$/i;
const VALID_JSONPATH_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;
const CRLF_RE = /[\r\n]/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const URL_BASIC_AUTH_RE = /([a-z][a-z0-9+.-]{0,24}:\/\/)([^@\s"'`<>/?#]{1,512})(@)/gi;

const REGEX_PREV_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "else",
  "do"
]);

const REGEX_PREV_PUNCT: ReadonlySet<string> = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">"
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

type TemplatePart =
  | { kind: "text"; value: string }
  | { kind: "expr"; value: string };

type JsTokenKind = "ident" | "string" | "template" | "number" | "regex" | "punct" | "op";

interface JsToken {
  kind: JsTokenKind;
  value: string;
  line: number;
  parts?: TemplatePart[];
}

type PyTokenKind = "ident" | "string" | "fstring" | "number" | "punct" | "op";

interface PyToken {
  kind: PyTokenKind;
  value: string;
  line: number;
  col: number;
  parts?: TemplatePart[];
}

type StaticValue =
  | { ok: true; value: unknown; isScriptPath?: boolean }
  | { ok: false };

interface MutableHttpCall {
  kind: "http";
  line: number;
  responseVar?: string;
  bodyVars: Set<string>;
  textVars: Set<string>;
  method: string;
  rawUrl: string;
  query: Record<string, string | number | boolean>;
  headers: Record<string, string>;
  body?: unknown;
  hasBody: boolean;
  status?: number | number[];
  jsonSubset?: Record<string, unknown> | unknown[];
  jsonPaths: JsonPathAssertion[];
  bodyContains: string[];
  bodyExact?: string;
  expectedHeaders: Record<string, string>;
  hadSecretStripped: boolean;
}

interface MutableCliCall {
  kind: "command";
  line: number;
  resultVar?: string;
  stdoutVars: Set<string>;
  jsonVars: Set<string>;
  args: string[];
  stdin?: string;
  exitCode?: number | number[];
  stdoutContains: string[];
  stdoutNotContains: string[];
  stdoutExact?: string;
  stdoutRegex: string[];
  stderrContains: string[];
  stderrExact?: string;
  jsonSubset?: Record<string, unknown> | unknown[];
  jsonPaths: JsonPathAssertion[];
  isExecSync: boolean;
  expectsThrow: boolean;
}

type MutableCall = MutableHttpCall | MutableCliCall;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function defineOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainObjectSafe(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeReadImportOptions(raw: unknown): ImportTestsOptions {
  if (raw === undefined) return {};
  try {
    if (!isPlainObjectSafe(raw)) {
      throw new VibecodeError("CONFIG_INVALID", "Import options must be a plain object.");
    }
    const out: ImportTestsOptions = {};
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (isForbiddenObjectKey(key)) {
        throw new VibecodeError("CONFIG_INVALID", `Forbidden option key ${JSON.stringify(sanitizeSingleLine(key, 64))}.`);
      }
      const desc = Object.getOwnPropertyDescriptor(raw, key);
      if (!desc) continue;
      if (!("value" in desc)) {
        throw new VibecodeError("CONFIG_INVALID", `Accessor property ${JSON.stringify(sanitizeSingleLine(key, 64))} is not allowed in import options.`);
      }
      if (!ALLOWED_IMPORT_OPTION_KEYS.has(key)) continue;
      defineOwn(out as Record<string, unknown>, key, desc.value);
    }
    return out;
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONFIG_INVALID", `Import options could not be read safely: ${sanitizeSingleLine(errorMessage(err), 160)}`);
  }
}

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = stripTerminalEscapes(String(name ?? "")).trim();
  if (!trimmed) return true;
  return isSensitiveHeader(trimmed) || EXTRA_SENSITIVE_HEADER_RE.test(trimmed);
}

function isSensitiveQueryParamName(name: string): boolean {
  const trimmed = stripTerminalEscapes(String(name ?? "")).trim();
  if (!trimmed) return true;
  return isSensitiveQueryParam(trimmed) || EXTRA_SENSITIVE_QUERY_PARAM_RE.test(trimmed);
}

function isDisguisedSecretTestFile(relPath: string): boolean {
  if (isSecretRelativePath(relPath)) return true;
  const normalized = relPath.replace(/\\/g, "/");
  const baseName = path.posix.basename(normalized);
  if (!baseName) return true;
  // Strip JS/TS `.test.<ext>` / `.spec.<ext>` and Python `test_*.py` / `*_test.py` wrappers
  // so disguised secret files (`test_.env.py`, `id_rsa.test.js`, `server.pem.spec.ts`) are rejected.
  const jsStem = baseName.replace(JS_TEST_FILE_RE, "");
  if (jsStem && jsStem !== baseName && (isSecretRelativePath(jsStem) || hasVaultOrHoldoutSegment(jsStem))) {
    return true;
  }
  if (/\.py$/i.test(baseName)) {
    let pyStem = baseName.replace(/\.py$/i, "");
    pyStem = pyStem.replace(/^test_/i, "").replace(/_test$/i, "");
    if (pyStem && pyStem !== baseName && (isSecretRelativePath(pyStem) || hasVaultOrHoldoutSegment(pyStem))) {
      return true;
    }
  }
  return false;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isPyIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isPyIdentPart(code: number): boolean {
  return isPyIdentStart(code) || (code >= 48 && code <= 57);
}

function stripLeadingBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function toPosixRel(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).split(path.sep).join("/").replace(/^\.\//, "");
}

function canonicalFsKey(absPath: string): string {
  return process.platform === "win32" ? absPath.toLowerCase() : absPath;
}

function slugify(text: string, maxLen = 48): string {
  const clean = sanitizeSingleLine(text, 200)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) return "case";
  const clipped = clean.length > maxLen ? clean.slice(0, maxLen).replace(/-+$/g, "") : clean;
  return clipped || "case";
}

function makeUniqueId(base: string, used: Set<string>, counters?: Map<string, number>): string {
  if (!used.has(base)) {
    used.add(base);
    counters?.set(base, 2);
    return base;
  }
  let suffix = counters?.get(base) ?? 2;
  while (used.has(`${base}-${suffix}`)) suffix++;
  const unique = `${base}-${suffix}`;
  used.add(unique);
  counters?.set(base, suffix + 1);
  return unique;
}

function scrubString(text: string): string {
  return redactSensitiveText(stripTerminalEscapes(text));
}

const SENSITIVE_BODY_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[_-]?key|apikey|client[_-]?secret|webhook[_-]?secret|signing[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|csrf[_-]?token|xsrf[_-]?token|session[_-]?(?:id|token)|password|passwd|passphrase|secret|token|jwt|credential|bearer|x-[a-z0-9-]*(?:key|token|secret|auth|cookie|session|csrf|xsrf))$/i;
const SAFE_PLACEHOLDER_VALUE_RE = /^(?:\[REDACTED[^\]]*\]|\{\{[^{}]+\}\})$/i;

function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_LITERAL_DEPTH) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const limit = Math.min(value.length, MAX_LITERAL_ENTRIES);
    for (let i = 0; i < limit; i++) {
      const item = scrubValue(value[i], depth + 1);
      if (item !== undefined) out.push(item);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= MAX_LITERAL_ENTRIES) break;
      if (isForbiddenObjectKey(k)) continue;
      const strippedKey = stripTerminalEscapes(k).trim();
      if (!strippedKey || isForbiddenObjectKey(strippedKey)) continue;
      const safeKey = scrubString(strippedKey).trim();
      if (!safeKey || isForbiddenObjectKey(safeKey)) continue;
      if (
        (SENSITIVE_BODY_KEY_RE.test(strippedKey) || SENSITIVE_BODY_KEY_RE.test(safeKey)) &&
        typeof v === "string" &&
        v.trim().length > 0 &&
        !SAFE_PLACEHOLDER_VALUE_RE.test(v.trim())
      ) {
        defineOwn(out, safeKey, "[REDACTED]");
        count++;
        continue;
      }
      const scrubbed = scrubValue(v, depth + 1);
      if (scrubbed !== undefined) {
        defineOwn(out, safeKey, scrubbed);
        count++;
      }
    }
    return out;
  }
  return undefined;
}

function sanitizeHeadersObject(raw: Record<string, unknown>): { headers: Record<string, string>; stripped: boolean } {
  const headers: Record<string, string> = {};
  let stripped = false;
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (count >= MAX_LITERAL_ENTRIES) break;
    if (isForbiddenObjectKey(rawKey)) continue;
    const strippedKey = stripTerminalEscapes(rawKey).trim();
    if (!strippedKey || CRLF_RE.test(strippedKey) || isForbiddenObjectKey(strippedKey)) continue;
    if (isSensitiveHeaderName(strippedKey)) {
      stripped = true;
      continue;
    }
    const key = scrubString(strippedKey).trim();
    if (!key || key !== strippedKey || CRLF_RE.test(key) || isForbiddenObjectKey(key) || isSensitiveHeaderName(key)) {
      stripped = true;
      continue;
    }
    if (typeof rawVal !== "string" && typeof rawVal !== "number" && typeof rawVal !== "boolean") continue;
    const strVal = String(rawVal);
    if (CRLF_RE.test(strVal)) continue;
    const cleaned = scrubString(strVal);
    if (cleaned !== strVal || key !== strippedKey) stripped = true;
    defineOwn(headers, key, cleaned);
    count++;
  }
  return { headers, stripped };
}

function setSanitizedExpectedHeader(
  target: Record<string, string>,
  rawName: string,
  rawVal: string
): boolean {
  if (Object.keys(target).length >= MAX_LITERAL_ENTRIES) return false;
  if (isForbiddenObjectKey(rawName)) return false;
  const strippedName = stripTerminalEscapes(rawName).trim();
  if (!strippedName || CRLF_RE.test(strippedName) || isForbiddenObjectKey(strippedName)) return false;
  if (isSensitiveHeaderName(strippedName)) return false;
  const cleanName = scrubString(strippedName).trim().toLowerCase();
  if (
    !cleanName ||
    cleanName !== strippedName.toLowerCase() ||
    CRLF_RE.test(cleanName) ||
    isForbiddenObjectKey(cleanName) ||
    isSensitiveHeaderName(cleanName)
  ) {
    return false;
  }
  if (CRLF_RE.test(rawVal)) return false;
  const cleanVal = scrubString(rawVal);
  if (!cleanVal) return false;
  defineOwn(target, cleanName, cleanVal);
  return true;
}

function sanitizeQueryRecord(
  raw: Record<string, unknown>
): { query: Record<string, string | number | boolean>; stripped: boolean } {
  const query: Record<string, string | number | boolean> = {};
  let stripped = false;
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (count >= MAX_LITERAL_ENTRIES) break;
    if (isForbiddenObjectKey(rawKey)) continue;
    const strippedKey = stripTerminalEscapes(rawKey).trim();
    if (!strippedKey || CRLF_RE.test(strippedKey) || isForbiddenObjectKey(strippedKey)) continue;
    if (isSensitiveQueryParamName(strippedKey)) {
      stripped = true;
      continue;
    }
    const key = scrubString(strippedKey).trim();
    if (!key || key !== strippedKey || CRLF_RE.test(key) || isForbiddenObjectKey(key) || isSensitiveQueryParamName(key)) {
      stripped = true;
      continue;
    }
    if (key !== strippedKey) stripped = true;
    if (typeof rawVal === "string") {
      const cleaned = scrubString(rawVal);
      if (cleaned !== rawVal) stripped = true;
      defineOwn(query, key, cleaned);
      count++;
    } else if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      defineOwn(query, key, rawVal);
      count++;
    } else if (typeof rawVal === "boolean") {
      defineOwn(query, key, rawVal);
      count++;
    }
  }
  return { query, stripped };
}

function extractSafeQueryEntries(
  params: URLSearchParams,
  out: Record<string, string>
): boolean {
  let stripped = false;
  let count = 0;
  for (const [rawK, v] of params.entries()) {
    if (count >= MAX_LITERAL_ENTRIES) break;
    if (!rawK || isForbiddenObjectKey(rawK)) continue;
    const strippedK = stripTerminalEscapes(rawK).trim();
    if (!strippedK || CRLF_RE.test(strippedK) || isForbiddenObjectKey(strippedK)) continue;
    if (isSensitiveQueryParamName(strippedK)) {
      stripped = true;
      continue;
    }
    const safeK = scrubString(strippedK).trim();
    if (!safeK || safeK !== strippedK || CRLF_RE.test(safeK) || isForbiddenObjectKey(safeK) || isSensitiveQueryParamName(safeK)) {
      stripped = true;
      continue;
    }
    const safeV = scrubString(v);
    if (safeV !== v || safeK !== strippedK) stripped = true;
    defineOwn(out, safeK, safeV);
    count++;
  }
  return stripped;
}

function normalizeHttpUrlAndQuery(
  rawUrl: string,
  baseUrl?: string
): { path: string; query: Record<string, string>; strippedSecret: boolean } {
  let strippedSecret = false;
  const cleanedRaw = stripTerminalEscapes(rawUrl).trim();
  if (!cleanedRaw) return { path: "/", query: {}, strippedSecret: false };

  let candidate = cleanedRaw;
  // Strip leading unresolved template/base prefixes like `${BASE_URL}/api` or `{BASE_URL}/api`
  if (candidate.startsWith("${")) {
    const endBrace = candidate.indexOf("}");
    if (endBrace > 1) {
      candidate = candidate.slice(endBrace + 1);
    }
  } else if (candidate.startsWith("{")) {
    const endBrace = candidate.indexOf("}");
    if (endBrace > 1) {
      candidate = candidate.slice(endBrace + 1);
    }
  }

  // Strip configured baseUrl prefix if present
  if (baseUrl) {
    const normBase = baseUrl.trim().replace(/\/+$/, "");
    if (normBase && candidate.startsWith(normBase)) {
      const rest = candidate.slice(normBase.length);
      if (!rest || rest.startsWith("/") || rest.startsWith("?")) {
        candidate = rest || "/";
      }
    }
  }

  // Detect embedded basic auth before stripping
  URL_BASIC_AUTH_RE.lastIndex = 0;
  if (URL_BASIC_AUTH_RE.test(candidate)) {
    strippedSecret = true;
    URL_BASIC_AUTH_RE.lastIndex = 0;
    candidate = candidate.replace(URL_BASIC_AUTH_RE, "$1");
  }

  const query: Record<string, string> = {};
  let pathname = "/";

  if (HTTP_SCHEME_RE.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (parsed.username || parsed.password) strippedSecret = true;
      pathname = parsed.pathname || "/";
      if (extractSafeQueryEntries(parsed.searchParams, query)) {
        strippedSecret = true;
      }
    } catch {
      const slashAfterScheme = candidate.indexOf("/", candidate.indexOf("://") + 3);
      const rawTail = slashAfterScheme >= 0 ? candidate.slice(slashAfterScheme) : "/";
      const hashIdx = rawTail.indexOf("#");
      const noHash = hashIdx >= 0 ? rawTail.slice(0, hashIdx) : rawTail;
      const qIdx = noHash.indexOf("?");
      pathname = qIdx >= 0 ? noHash.slice(0, qIdx) || "/" : noHash || "/";
      const rawSearch = qIdx >= 0 ? noHash.slice(qIdx + 1) : "";
      if (rawSearch && extractSafeQueryEntries(new URLSearchParams(rawSearch), query)) {
        strippedSecret = true;
      }
    }
  } else {
    const hashIdx = candidate.indexOf("#");
    const noHash = hashIdx >= 0 ? candidate.slice(0, hashIdx) : candidate;
    const qIdx = noHash.indexOf("?");
    const rawPath = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    const rawSearch = qIdx >= 0 ? noHash.slice(qIdx + 1) : "";
    pathname = rawPath ? (rawPath.startsWith("/") ? rawPath : `/${rawPath}`) : "/";
    if (rawSearch && extractSafeQueryEntries(new URLSearchParams(rawSearch), query)) {
      strippedSecret = true;
    }
  }

  const scrubbedPath = scrubString(pathname).replace(/[\r\n\t]+/g, "");
  if (scrubbedPath !== pathname) strippedSecret = true;
  const finalPath = scrubbedPath.startsWith("/") ? scrubbedPath : `/${scrubbedPath}`;
  return { path: finalPath, query, strippedSecret };
}

function formatJsonPath(segments: ReadonlyArray<string | number>): string | null {
  let out = "$";
  for (const seg of segments) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else {
      if (isForbiddenObjectKey(seg)) return null;
      const safeSeg = scrubString(seg);
      if (!safeSeg || isForbiddenObjectKey(safeSeg)) return null;
      if (VALID_JSONPATH_IDENT_RE.test(safeSeg)) {
        out += `.${safeSeg}`;
      } else {
        out += `[${JSON.stringify(safeSeg)}]`;
      }
    }
  }
  return out;
}

function scrubJsonPathTargetValue(segments: ReadonlyArray<string | number>, value: unknown): unknown {
  const scrubbed = scrubValue(value);
  if (scrubbed === undefined) return undefined;
  const lastSeg = segments[segments.length - 1];
  if (
    typeof lastSeg === "string" &&
    SENSITIVE_BODY_KEY_RE.test(stripTerminalEscapes(lastSeg).trim()) &&
    typeof scrubbed === "string" &&
    scrubbed.trim().length > 0 &&
    !SAFE_PLACEHOLDER_VALUE_RE.test(scrubbed.trim())
  ) {
    return "[REDACTED]";
  }
  return scrubbed;
}

function isHoldoutTitle(title: string): boolean {
  const spaced = title.replace(/([a-z])([A-Z])/g, "$1 $2");
  return HOLDOUT_TITLE_RE.test(spaced);
}

function isHoldoutCandidateCase(
  title: string,
  kind: "http" | "command",
  expected: InvariantExpected
): boolean {
  if (kind === "http") {
    if (typeof expected.status === "number" && expected.status >= 400) return true;
    if (Array.isArray(expected.status) && expected.status.length > 0 && expected.status.every((s) => s >= 400)) {
      return true;
    }
  } else {
    if (typeof expected.exitCode === "number" && expected.exitCode !== 0) return true;
    if (Array.isArray(expected.exitCode) && expected.exitCode.length > 0 && expected.exitCode.every((c) => c !== 0)) {
      return true;
    }
  }
  return isHoldoutTitle(title);
}

function computeMatchingClosers(
  tokens: ReadonlyArray<{ kind: string; value: string }>,
  openChar: string,
  closeChar: string
): Int32Array {
  const match = new Int32Array(tokens.length);
  match.fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "punct") continue;
    if (tok.value === openChar) {
      stack.push(i);
    } else if (tok.value === closeChar && stack.length > 0) {
      const openIdx = stack.pop()!;
      match[openIdx] = i;
    }
  }
  return match;
}

function decodeEscapeChar(source: string, idx: number): { char: string; advance: number } {
  const esc = source[idx];
  switch (esc) {
    case "n":
      return { char: "\n", advance: 2 };
    case "r":
      return { char: "\r", advance: 2 };
    case "t":
      return { char: "\t", advance: 2 };
    case "b":
      return { char: "\b", advance: 2 };
    case "f":
      return { char: "\f", advance: 2 };
    case "0":
      return { char: "\0", advance: 2 };
    case "\\":
    case '"':
    case "'":
    case "`":
      return { char: esc, advance: 2 };
    case "x": {
      const hex = source.slice(idx + 1, idx + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), advance: 4 };
      }
      return { char: "x", advance: 2 };
    }
    case "u": {
      if (source[idx + 1] === "{") {
        const closeBrace = source.indexOf("}", idx + 2);
        if (closeBrace > idx + 2 && closeBrace - (idx + 2) <= 6) {
          const hex = source.slice(idx + 2, closeBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = Number.parseInt(hex, 16);
            if (cp >= 0 && cp <= 0x10ffff) {
              return { char: String.fromCodePoint(cp), advance: closeBrace - idx + 2 };
            }
          }
        }
        return { char: "u", advance: 2 };
      }
      const hex = source.slice(idx + 1, idx + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), advance: 6 };
      }
      return { char: "u", advance: 2 };
    }
    default:
      return { char: esc ?? "", advance: 2 };
  }
}

function canStartJsRegex(prev: JsToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "punct" || prev.kind === "op") {
    return REGEX_PREV_PUNCT.has(prev.value);
  }
  if (prev.kind === "ident") {
    return REGEX_PREV_KEYWORDS.has(prev.value);
  }
  return false;
}

/**
 * Single-pass O(N) JS/TS tokenizer handling comments, strings, regexes, numbers,
 * operators, and template literals with preserved interpolation parts.
 */
function tokenizeJsTs(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = source.charCodeAt(i);

    if (ch === 32 || ch === 9 || ch === 12 || ch === 11) {
      i++;
      continue;
    }
    if (ch === 13) {
      line++;
      i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    if (ch === 10) {
      line++;
      i++;
      continue;
    }

    // Comments / regex / division
    if (ch === 47) {
      const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;
      if (next === 47) {
        i += 2;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 10 || c === 13) break;
          i++;
        }
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 13) {
            line++;
            i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            continue;
          }
          if (c === 10) {
            line++;
            i++;
            continue;
          }
          if (c === 42 && i + 1 < len && source.charCodeAt(i + 1) === 47) {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      if (canStartJsRegex(tokens[tokens.length - 1])) {
        const startLine = line;
        i++;
        const bodyStart = i;
        let inClass = false;
        let bodyEnd = i;
        let closed = false;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 10 || c === 13) break;
          if (c === 92) {
            if (i + 1 >= len) {
              i++;
              break;
            }
            const nc = source.charCodeAt(i + 1);
            if (nc === 10 || nc === 13) {
              i++;
              break;
            }
            i += 2;
            continue;
          }
          if (c === 91) inClass = true;
          else if (c === 93) inClass = false;
          else if (c === 47 && !inClass) {
            bodyEnd = i;
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (closed) {
          while (i < len && isIdentStart(source.charCodeAt(i))) i++;
          tokens.push({ kind: "regex", value: source.slice(bodyStart, bodyEnd), line: startLine });
        } else {
          tokens.push({ kind: "op", value: "/", line: startLine });
        }
        continue;
      }
      tokens.push({ kind: "op", value: "/", line });
      i++;
      continue;
    }

    // Single or double quoted strings
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const startLine = line;
      i++;
      let out = "";
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          const esc = source.charCodeAt(i + 1);
          if (esc === 13) {
            line++;
            i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
            continue;
          }
          if (esc === 10) {
            line++;
            i += 2;
            continue;
          }
          const dec = decodeEscapeChar(source, i + 1);
          out += dec.char;
          i += dec.advance;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === 13) {
          line++;
          i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
          break;
        }
        if (c === 10) {
          line++;
          i++;
          break;
        }
        out += source[i];
        i++;
      }
      tokens.push({ kind: "string", value: out, line: startLine });
      continue;
    }

    // Template literal `...`
    if (ch === 96) {
      const startLine = line;
      i++;
      const parts: TemplatePart[] = [];
      let textBuf = "";
      let hasExpr = false;

      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          const esc = source.charCodeAt(i + 1);
          if (esc === 13) {
            line++;
            i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
            continue;
          }
          if (esc === 10) {
            line++;
            i += 2;
            continue;
          }
          const dec = decodeEscapeChar(source, i + 1);
          textBuf += dec.char;
          i += dec.advance;
          continue;
        }
        if (c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
          hasExpr = true;
          if (textBuf) {
            parts.push({ kind: "text", value: textBuf });
            textBuf = "";
          }
          i += 2;
          const exprStart = i;
          let braceDepth = 1;
          let tplDepth = 0;
          while (i < len && braceDepth > 0) {
            const ic = source.charCodeAt(i);
            if (ic === 13) {
              line++;
              i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
              continue;
            }
            if (ic === 10) {
              line++;
              i++;
              continue;
            }
            if (ic === 92) {
              i += 2;
              continue;
            }
            if (ic === 34 || ic === 39) {
              const q = ic;
              i++;
              while (i < len) {
                const sc = source.charCodeAt(i);
                if (sc === 92) {
                  i += 2;
                  continue;
                }
                if (sc === 13) {
                  line++;
                  i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
                  break;
                }
                if (sc === 10) {
                  line++;
                  i++;
                  break;
                }
                if (sc === q) {
                  i++;
                  break;
                }
                i++;
              }
              continue;
            }
            if (ic === 96 && tplDepth < MAX_TEMPLATE_DEPTH) {
              tplDepth++;
              i++;
              while (i < len) {
                const sc = source.charCodeAt(i);
                if (sc === 92) {
                  i += 2;
                  continue;
                }
                if (sc === 13) {
                  line++;
                  i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
                  continue;
                }
                if (sc === 10) {
                  line++;
                  i++;
                  continue;
                }
                if (sc === 96) {
                  i++;
                  break;
                }
                i++;
              }
              tplDepth--;
              continue;
            }
            if (ic === 123) braceDepth++;
            else if (ic === 125) {
              braceDepth--;
              if (braceDepth === 0) {
                const exprText = source.slice(exprStart, i).trim();
                parts.push({ kind: "expr", value: exprText });
                i++;
                break;
              }
            }
            i++;
          }
          continue;
        }
        if (c === 96) {
          i++;
          break;
        }
        if (c === 13) {
          line++;
          i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
          textBuf += "\n";
          continue;
        }
        if (c === 10) line++;
        textBuf += source[i];
        i++;
      }

      if (!hasExpr) {
        tokens.push({ kind: "string", value: textBuf, line: startLine });
      } else {
        if (textBuf) parts.push({ kind: "text", value: textBuf });
        tokens.push({ kind: "template", value: "", line: startLine, parts });
      }
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }

    // Numbers
    if (ch >= 48 && ch <= 57) {
      const start = i;
      i++;
      while (i < len) {
        const nc = source.charCodeAt(i);
        if ((nc >= 48 && nc <= 57) || nc === 46 || nc === 95 || nc === 101 || nc === 69) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }

    // Multi-char operators: =>, ===, !==, ==, !=, <=, >=, &&, ||, ??
    const s = source[i];
    const nextChar = i + 1 < len ? source[i + 1] : "";
    const next2Char = i + 2 < len ? source[i + 2] : "";
    if (s === "=" && nextChar === ">") {
      tokens.push({ kind: "op", value: "=>", line });
      i += 2;
      continue;
    }
    if ((s === "=" || s === "!") && nextChar === "=" && next2Char === "=") {
      tokens.push({ kind: "op", value: `${s}==`, line });
      i += 3;
      continue;
    }
    if (
      ((s === "=" || s === "!" || s === "<" || s === ">") && nextChar === "=") ||
      (s === "&" && nextChar === "&") ||
      (s === "|" && nextChar === "|") ||
      (s === "?" && nextChar === "?")
    ) {
      tokens.push({ kind: "op", value: `${s}${nextChar}`, line });
      i += 2;
      continue;
    }

    if (
      s === "." ||
      s === "(" ||
      s === ")" ||
      s === "{" ||
      s === "}" ||
      s === "[" ||
      s === "]" ||
      s === "," ||
      s === ";" ||
      s === ":" ||
      s === "<" ||
      s === ">"
    ) {
      tokens.push({ kind: "punct", value: s, line });
    } else {
      tokens.push({ kind: "op", value: s, line });
    }
    i++;
  }

  return tokens;
}

function parseFstringParts(raw: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let textBuf = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i];
    if (ch === "{") {
      if (i + 1 < len && raw[i + 1] === "{") {
        textBuf += "{";
        i += 2;
        continue;
      }
      if (textBuf) {
        parts.push({ kind: "text", value: textBuf });
        textBuf = "";
      }
      i++;
      const start = i;
      let depth = 1;
      while (i < len && depth > 0) {
        if (raw[i] === "{") depth++;
        else if (raw[i] === "}") {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      const exprRaw = raw.slice(start, i);
      const colonIdx = exprRaw.indexOf(":");
      const exprClean = (colonIdx >= 0 ? exprRaw.slice(0, colonIdx) : exprRaw).trim();
      parts.push({ kind: "expr", value: exprClean });
      if (i < len && raw[i] === "}") i++;
      continue;
    }
    if (ch === "}" && i + 1 < len && raw[i + 1] === "}") {
      textBuf += "}";
      i += 2;
      continue;
    }
    textBuf += ch;
    i++;
  }
  if (textBuf) parts.push({ kind: "text", value: textBuf });
  return parts;
}

/**
 * Single-pass O(N) Python tokenizer preserving line numbers, column indentation,
 * strings, f-strings, triple-quoted strings, numbers, and comparison operators.
 */
function tokenizePython(source: string): PyToken[] {
  const tokens: PyToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  while (i < len) {
    const ch = source.charCodeAt(i);

    if (ch === 32 || ch === 9 || ch === 12) {
      i++;
      continue;
    }
    if (ch === 13) {
      line++;
      i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      lineStart = i;
      continue;
    }
    if (ch === 10) {
      line++;
      i++;
      lineStart = i;
      continue;
    }
    // Line continuation backslash
    if (ch === 92) {
      if (i + 1 < len && source.charCodeAt(i + 1) === 13) {
        line++;
        i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
        lineStart = i;
        continue;
      }
      if (i + 1 < len && source.charCodeAt(i + 1) === 10) {
        line++;
        i += 2;
        lineStart = i;
        continue;
      }
      i++;
      continue;
    }

    // Comment #
    if (ch === 35) {
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 10 || c === 13) break;
        i++;
      }
      continue;
    }

    const col = i - lineStart;

    // Optional string prefix (r, u, b, f, fr, rf, br, rb)
    let prefixLen = 0;
    if (isPyIdentStart(ch)) {
      let j = i;
      while (j < len && j - i < 2) {
        const lower = source[j].toLowerCase();
        if (lower === "r" || lower === "u" || lower === "b" || lower === "f") {
          j++;
        } else {
          break;
        }
      }
      if (j > i && j < len && (source.charCodeAt(j) === 34 || source.charCodeAt(j) === 39)) {
        prefixLen = j - i;
      }
    }

    const quotePos = i + prefixLen;
    const quoteChar = quotePos < len ? source.charCodeAt(quotePos) : 0;
    if (quoteChar === 34 || quoteChar === 39) {
      const startLine = line;
      const prefix = prefixLen > 0 ? source.slice(i, i + prefixLen).toLowerCase() : "";
      const isF = prefix.includes("f");
      const isRaw = prefix.includes("r");
      const isTriple =
        quotePos + 2 < len &&
        source.charCodeAt(quotePos + 1) === quoteChar &&
        source.charCodeAt(quotePos + 2) === quoteChar;

      i = quotePos + (isTriple ? 3 : 1);
      let out = "";
      if (isTriple) {
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 && i + 1 < len && !isRaw) {
            const esc = source.charCodeAt(i + 1);
            if (esc === 13) {
              line++;
              i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
              lineStart = i;
              continue;
            }
            if (esc === 10) {
              line++;
              i += 2;
              lineStart = i;
              continue;
            }
            const dec = decodeEscapeChar(source, i + 1);
            if (out.length < 4096) out += dec.char;
            i += dec.advance;
            continue;
          }
          if (
            c === quoteChar &&
            i + 2 < len &&
            source.charCodeAt(i + 1) === quoteChar &&
            source.charCodeAt(i + 2) === quoteChar
          ) {
            i += 3;
            break;
          }
          if (c === 13) {
            line++;
            i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            lineStart = i;
            if (out.length < 4096) out += "\n";
            continue;
          }
          if (c === 10) {
            line++;
            i++;
            lineStart = i;
            if (out.length < 4096) out += "\n";
            continue;
          }
          if (out.length < 4096) out += source[i];
          i++;
        }
      } else {
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 && i + 1 < len) {
            const esc = source.charCodeAt(i + 1);
            if (esc === 13) {
              line++;
              i += i + 2 < len && source.charCodeAt(i + 2) === 10 ? 3 : 2;
              lineStart = i;
              continue;
            }
            if (esc === 10) {
              line++;
              i += 2;
              lineStart = i;
              continue;
            }
            if (isRaw) {
              out += source[i] + source[i + 1];
              i += 2;
            } else {
              const dec = decodeEscapeChar(source, i + 1);
              out += dec.char;
              i += dec.advance;
            }
            continue;
          }
          if (c === quoteChar) {
            i++;
            break;
          }
          if (c === 13) {
            line++;
            i += i + 1 < len && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            lineStart = i;
            break;
          }
          if (c === 10) {
            line++;
            i++;
            lineStart = i;
            break;
          }
          out += source[i];
          i++;
        }
      }
      if (isF && out.includes("{")) {
        tokens.push({ kind: "fstring", value: out, line: startLine, col, parts: parseFstringParts(out) });
      } else {
        tokens.push({ kind: "string", value: out, line: startLine, col });
      }
      continue;
    }

    // Identifiers
    if (isPyIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isPyIdentPart(source.charCodeAt(i))) i++;
      tokens.push({ kind: "ident", value: source.slice(start, i), line, col });
      continue;
    }

    // Numbers
    if (ch >= 48 && ch <= 57) {
      const start = i;
      i++;
      while (i < len) {
        const nc = source.charCodeAt(i);
        if ((nc >= 48 && nc <= 57) || nc === 46 || nc === 95 || nc === 101 || nc === 69) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "number", value: source.slice(start, i), line, col });
      continue;
    }

    const s = source[i];
    const nextChar = i + 1 < len ? source[i + 1] : "";
    if ((s === "=" || s === "!" || s === "<" || s === ">") && nextChar === "=") {
      tokens.push({ kind: "op", value: `${s}=`, line, col });
      i += 2;
      continue;
    }
    if (
      s === "@" ||
      s === "." ||
      s === "(" ||
      s === ")" ||
      s === "[" ||
      s === "]" ||
      s === "{" ||
      s === "}" ||
      s === "," ||
      s === ":"
    ) {
      tokens.push({ kind: "punct", value: s, line, col });
    } else {
      tokens.push({ kind: "op", value: s, line, col });
    }
    i++;
  }

  return tokens;
}

function detectPythonFromText(text: string, lowerPath: string): boolean {
  if (lowerPath.endsWith(".py")) return true;
  const isJsExt = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i.test(lowerPath);
  if (isJsExt) return false;
  return (
    /(?:^|\r?\n)[ \t]*(?:import[ \t]+pytest\b|from[ \t]+pytest\b)/.test(text) ||
    /(?:^|\r?\n)[ \t]*(?:async[ \t]+)?def[ \t]+test_[A-Za-z0-9_]*[ \t]*\(/.test(text) ||
    (/(?:^|\r?\n)[ \t]*(?:import[ \t]+(?:requests|httpx)\b|from[ \t]+(?:requests|httpx)\b)/.test(text) &&
      !/(?:^|\r?\n)[ \t]*(?:import[ \t]+[^ \t\r\n][^\r\n]{0,200}[ \t]from[ \t]+["']|const[ \t]+|let[ \t]+)/.test(text))
  );
}

function detectJsFrameworkFromTokens(tokens: readonly JsToken[]): TestFramework {
  let hasVitest = false;
  let hasNodeTest = false;
  let hasNodeAssert = false;
  let hasSupertestImport = false;
  let hasJestGlobals = false;
  let hasTestCall = false;
  let hasExpectCall = false;
  let hasSupertestChain = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "string") {
      const prev = i > 0 ? tokens[i - 1] : undefined;
      const prev2 = i > 1 ? tokens[i - 2] : undefined;
      const isImportSource =
        (prev?.kind === "ident" && prev.value === "from") ||
        (prev?.kind === "punct" && prev.value === "(" && prev2?.kind === "ident" && (prev2.value === "require" || prev2.value === "import"));
      if (isImportSource) {
        if (tok.value === "vitest" || tok.value.startsWith("vitest/")) hasVitest = true;
        else if (tok.value === "node:test") hasNodeTest = true;
        else if (tok.value === "node:assert" || tok.value === "node:assert/strict") hasNodeAssert = true;
        else if (tok.value === "supertest") hasSupertestImport = true;
        else if (tok.value === "@jest/globals" || tok.value === "jest") hasJestGlobals = true;
      }
      continue;
    }

    if (tok.kind === "ident") {
      const next = tokens[i + 1];
      if (
        (tok.value === "describe" || tok.value === "it" || tok.value === "test") &&
        next &&
        next.kind === "punct" &&
        (next.value === "(" || next.value === ".")
      ) {
        hasTestCall = true;
      } else if (tok.value === "expect" && next && next.kind === "punct" && next.value === "(") {
        const prev = i > 0 ? tokens[i - 1] : undefined;
        if (prev?.kind === "punct" && prev.value === ".") {
          hasSupertestChain = true;
        } else {
          hasExpectCall = true;
        }
      } else if (tok.value === "request" && next && next.kind === "punct" && next.value === "(") {
        const limit = Math.min(tokens.length, i + 12);
        for (let j = i + 2; j < limit - 1; j++) {
          if (
            tokens[j].kind === "punct" &&
            tokens[j].value === "." &&
            tokens[j + 1].kind === "ident" &&
            HTTP_METHOD_NAME_MAP.has(tokens[j + 1].value.toLowerCase())
          ) {
            hasSupertestChain = true;
            break;
          }
        }
      }
    }
  }

  if (hasVitest) return "vitest";
  if (hasNodeTest) return "node-test";
  if (hasSupertestImport) return "supertest";
  if (hasJestGlobals || (hasTestCall && hasExpectCall)) return hasSupertestChain ? "supertest" : "jest";
  if (hasSupertestChain) return "supertest";
  if (hasTestCall && hasNodeAssert) return "node-test";
  return "unknown";
}

/** Detect test framework statically from source text and optional file path in O(N). */
export function detectTestFramework(source: string, filePath?: string): TestFramework {
  const text = typeof source === "string" ? source : "";
  const lowerPath = typeof filePath === "string" ? filePath.trim().toLowerCase() : "";

  if (detectPythonFromText(text, lowerPath)) {
    return "pytest";
  }

  const tokens = tokenizeJsTs(text);
  return detectJsFrameworkFromTokens(tokens);
}

// ============================================================================
// JS/TS Static Value & Expression Helpers
// ============================================================================

interface JsScanContext {
  tokens: readonly JsToken[];
  matchingParen: Int32Array;
  matchingBrace: Int32Array;
  matchingBracket: Int32Array;
}

function skipOptionalTypeArgs(tokens: readonly JsToken[], startIndex: number): number {
  if (startIndex >= tokens.length || tokens[startIndex].kind !== "punct" || tokens[startIndex].value !== "<") {
    return startIndex;
  }
  let depth = 0;
  const limit = Math.min(tokens.length, startIndex + MAX_GENERIC_TOKENS);
  for (let idx = startIndex; idx < limit; idx++) {
    const tok = tokens[idx];
    if (tok.kind === "punct") {
      if (tok.value === ";") return startIndex;
      if (tok.value === "<") depth++;
      else if (tok.value === ">") {
        depth--;
        if (depth === 0) return idx + 1;
      }
    }
  }
  return startIndex;
}

function splitTopLevelArgs(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number
): Array<{ start: number; end: number }> {
  const args: Array<{ start: number; end: number }> = [];
  let argStart = startIdx;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = ctx.tokens[i];
    if (tok.kind === "punct") {
      if (tok.value === "(") {
        const close = ctx.matchingParen[i];
        if (close > i && close < endIdx) {
          i = close;
          continue;
        }
        break;
      }
      if (tok.value === "{") {
        const close = ctx.matchingBrace[i];
        if (close > i && close < endIdx) {
          i = close;
          continue;
        }
        break;
      }
      if (tok.value === "[") {
        const close = ctx.matchingBracket[i];
        if (close > i && close < endIdx) {
          i = close;
          continue;
        }
        break;
      }
      if (tok.value === ",") {
        if (i > argStart) args.push({ start: argStart, end: i });
        argStart = i + 1;
      }
    }
  }
  if (endIdx > argStart) args.push({ start: argStart, end: endIdx });
  return args;
}

function resolveTemplateParts(
  parts: readonly TemplatePart[],
  bindings: ReadonlyMap<string, StaticValue>
): string {
  let out = "";
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    if (part.kind === "text") {
      out += part.value;
      continue;
    }
    const expr = part.value.trim();
    const bound = bindings.get(expr);
    if (bound && bound.ok && (typeof bound.value === "string" || typeof bound.value === "number" || typeof bound.value === "boolean")) {
      out += String(bound.value);
      continue;
    }
    // Leading baseUrl-like interpolation before `/...` resolves to empty prefix
    const nextPart = parts[idx + 1];
    if (idx === 0 && nextPart && nextPart.kind === "text" && (nextPart.value.startsWith("/") || nextPart.value.startsWith("?"))) {
      continue;
    }
    if (SIMPLE_TEMPLATE_EXPR_RE.test(expr)) {
      out += `\${${expr}}`;
    } else {
      out += "[expr]";
    }
  }
  return out;
}

function evalJsExpr(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>,
  depth = 0
): StaticValue {
  if (depth > MAX_LITERAL_DEPTH) return { ok: false };

  // Strip surrounding parens / `await` / trailing TS `as Type`
  let s = startIdx;
  let e = endIdx;
  while (s < e && ctx.tokens[s].kind === "ident" && ctx.tokens[s].value === "await") s++;
  while (
    s + 1 < e &&
    ctx.tokens[s].kind === "punct" &&
    ctx.tokens[s].value === "(" &&
    ctx.matchingParen[s] === e - 1
  ) {
    s++;
    e--;
  }
  // Strip top-level trailing `as ...`
  for (let i = s; i < e; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "punct" && t.value === "(" && ctx.matchingParen[i] > i) {
      i = ctx.matchingParen[i];
      continue;
    }
    if (t.kind === "punct" && t.value === "{" && ctx.matchingBrace[i] > i) {
      i = ctx.matchingBrace[i];
      continue;
    }
    if (t.kind === "punct" && t.value === "[" && ctx.matchingBracket[i] > i) {
      i = ctx.matchingBracket[i];
      continue;
    }
    if (t.kind === "ident" && t.value === "as") {
      e = i;
      break;
    }
  }
  if (s >= e) return { ok: false };

  // Check for top-level `+` string concatenation
  const plusPositions: number[] = [];
  for (let i = s; i < e; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < e) {
        i = ctx.matchingParen[i];
        continue;
      }
      if (t.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < e) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (t.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < e) {
        i = ctx.matchingBracket[i];
        continue;
      }
    } else if (t.kind === "op" && t.value === "+" && i > s) {
      plusPositions.push(i);
      if (plusPositions.length > 16) return { ok: false };
    }
  }
  if (plusPositions.length > 0) {
    let acc = "";
    let segStart = s;
    const cuts = [...plusPositions, e];
    let anyString = false;
    for (let c = 0; c < cuts.length; c++) {
      const segEnd = cuts[c];
      const partVal = evalJsExpr(ctx, segStart, segEnd, bindings, depth + 1);
      if (partVal.ok && (typeof partVal.value === "string" || typeof partVal.value === "number")) {
        if (typeof partVal.value === "string") anyString = true;
        acc += String(partVal.value);
      } else if (c === 0 && segEnd - segStart === 1 && ctx.tokens[segStart].kind === "ident") {
        // Unresolved leading BASE_URL + "/path" -> keep suffix path
      } else {
        return { ok: false };
      }
      segStart = segEnd + 1;
    }
    if (anyString) return { ok: true, value: acc };
    return { ok: false };
  }

  const first = ctx.tokens[s];

  // Single token literals
  if (e - s === 1) {
    if (first.kind === "string") return { ok: true, value: first.value };
    if (first.kind === "template" && first.parts) {
      return { ok: true, value: resolveTemplateParts(first.parts, bindings) };
    }
    if (first.kind === "number") {
      const n = Number(first.value.replace(/_/g, ""));
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
    }
    if (first.kind === "ident") {
      if (first.value === "true") return { ok: true, value: true };
      if (first.value === "false") return { ok: true, value: false };
      if (first.value === "null") return { ok: true, value: null };
      const bound = bindings.get(first.value);
      if (bound) return bound;
      return { ok: false };
    }
    return { ok: false };
  }

  // Negative/positive numbers: `-1`, `+200`
  if (e - s === 2 && first.kind === "op" && (first.value === "-" || first.value === "+") && ctx.tokens[s + 1].kind === "number") {
    const n = Number(ctx.tokens[s + 1].value.replace(/_/g, ""));
    if (!Number.isFinite(n)) return { ok: false };
    return { ok: true, value: first.value === "-" ? -n : n };
  }

  // Object literal `{ ... }`
  if (first.kind === "punct" && first.value === "{" && ctx.matchingBrace[s] === e - 1) {
    const obj: Record<string, unknown> = {};
    let entries = 0;
    let i = s + 1;
    const close = e - 1;
    while (i < close && entries < MAX_LITERAL_ENTRIES) {
      if (ctx.tokens[i].kind === "punct" && ctx.tokens[i].value === ",") {
        i++;
        continue;
      }
      const keyTok = ctx.tokens[i];
      let key: string | null = null;
      let nextIdx = i + 1;
      if (keyTok.kind === "ident" || keyTok.kind === "string" || keyTok.kind === "number") {
        key = keyTok.value;
      } else if (keyTok.kind === "punct" && keyTok.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < close) {
        const keyEval = evalJsExpr(ctx, i + 1, ctx.matchingBracket[i], bindings, depth + 1);
        if (keyEval.ok && typeof keyEval.value === "string") key = keyEval.value;
        nextIdx = ctx.matchingBracket[i] + 1;
      } else {
        // Skip unsupported property (e.g. spread `...other`) until next top-level comma
        i = advanceToNextTopLevelComma(ctx, i, close) + 1;
        continue;
      }

      // Shorthand property `{ name }` or `{ name, ... }`
      if (nextIdx >= close || (ctx.tokens[nextIdx].kind === "punct" && ctx.tokens[nextIdx].value === ",")) {
        const cleanKey = key ? stripTerminalEscapes(key).trim() : "";
        if (key && cleanKey && !isForbiddenObjectKey(key) && !isForbiddenObjectKey(cleanKey)) {
          const bound = bindings.get(key);
          if (bound && bound.ok) {
            defineOwn(obj, key, bound.value);
            entries++;
          }
        }
        i = nextIdx + 1;
        continue;
      }

      if (ctx.tokens[nextIdx].kind !== "punct" || ctx.tokens[nextIdx].value !== ":") {
        i = advanceToNextTopLevelComma(ctx, nextIdx, close) + 1;
        continue;
      }

      const valStart = nextIdx + 1;
      const valEnd = advanceToNextTopLevelComma(ctx, valStart, close);
      const cleanKey = key ? stripTerminalEscapes(key).trim() : "";
      if (key && cleanKey && !isForbiddenObjectKey(key) && !isForbiddenObjectKey(cleanKey)) {
        const val = evalJsExpr(ctx, valStart, valEnd, bindings, depth + 1);
        if (val.ok) {
          defineOwn(obj, key, val.value);
          entries++;
        }
      }
      i = valEnd + 1;
    }
    return { ok: true, value: obj };
  }

  // Static array join: `["a", "b"].join("_")`
  if (first.kind === "punct" && first.value === "[") {
    const closeB = ctx.matchingBracket[s];
    if (
      closeB > s &&
      closeB + 4 < e &&
      ctx.tokens[closeB + 1].kind === "punct" &&
      ctx.tokens[closeB + 1].value === "." &&
      ctx.tokens[closeB + 2].kind === "ident" &&
      ctx.tokens[closeB + 2].value === "join" &&
      ctx.tokens[closeB + 3].kind === "punct" &&
      ctx.tokens[closeB + 3].value === "(" &&
      ctx.matchingParen[closeB + 3] === e - 1
    ) {
      const arrEval = evalJsExpr(ctx, s, closeB + 1, bindings, depth + 1);
      if (arrEval.ok && Array.isArray(arrEval.value) && arrEval.value.every((v) => typeof v === "string" || typeof v === "number")) {
        const joinArgs = splitTopLevelArgs(ctx, closeB + 4, e - 1);
        let sep = ",";
        if (joinArgs.length >= 1) {
          const sepEval = evalJsExpr(ctx, joinArgs[0].start, joinArgs[0].end, bindings, depth + 1);
          if (!sepEval.ok || typeof sepEval.value !== "string") return { ok: false };
          sep = sepEval.value;
        }
        return { ok: true, value: arrEval.value.map(String).join(sep) };
      }
    }
  }

  // Array literal `[ ... ]`
  if (first.kind === "punct" && first.value === "[" && ctx.matchingBracket[s] === e - 1) {
    const arr: unknown[] = [];
    const items = splitTopLevelArgs(ctx, s + 1, e - 1);
    const limit = Math.min(items.length, MAX_LITERAL_ENTRIES);
    for (let idx = 0; idx < limit; idx++) {
      const item = items[idx];
      const val = evalJsExpr(ctx, item.start, item.end, bindings, depth + 1);
      if (val.ok) {
        arr.push(val.value);
      } else {
        // Preserve identifier/expression markers for script-path stripping in CLI args arrays
        const firstTok = ctx.tokens[item.start];
        if (idx <= 1 && isLikelyScriptPathExpr(ctx, item.start, item.end, bindings)) {
          arr.push("__SCRIPT_PATH__");
        } else if (firstTok.kind === "ident" && item.end - item.start === 1) {
          return { ok: false };
        } else {
          return { ok: false };
        }
      }
    }
    return { ok: true, value: arr };
  }

  // `JSON.stringify(x)`
  if (
    s + 4 < e &&
    first.kind === "ident" &&
    first.value === "JSON" &&
    ctx.tokens[s + 1].kind === "punct" &&
    ctx.tokens[s + 1].value === "." &&
    ctx.tokens[s + 2].kind === "ident" &&
    ctx.tokens[s + 2].value === "stringify" &&
    ctx.tokens[s + 3].kind === "punct" &&
    ctx.tokens[s + 3].value === "(" &&
    ctx.matchingParen[s + 3] === e - 1
  ) {
    const args = splitTopLevelArgs(ctx, s + 4, e - 1);
    if (args.length >= 1) {
      return evalJsExpr(ctx, args[0].start, args[0].end, bindings, depth + 1);
    }
  }

  // `new URL(path, base?)`
  if (
    s + 3 < e &&
    first.kind === "ident" &&
    first.value === "new" &&
    ctx.tokens[s + 1].kind === "ident" &&
    ctx.tokens[s + 1].value === "URL" &&
    ctx.tokens[s + 2].kind === "punct" &&
    ctx.tokens[s + 2].value === "(" &&
    ctx.matchingParen[s + 2] === e - 1
  ) {
    const args = splitTopLevelArgs(ctx, s + 3, e - 1);
    if (args.length >= 1) {
      const p = evalJsExpr(ctx, args[0].start, args[0].end, bindings, depth + 1);
      if (p.ok && typeof p.value === "string") {
        return { ok: true, value: p.value };
      }
    }
  }

  // `new Headers({ ... })`
  if (
    s + 3 < e &&
    first.kind === "ident" &&
    first.value === "new" &&
    ctx.tokens[s + 1].kind === "ident" &&
    ctx.tokens[s + 1].value === "Headers" &&
    ctx.tokens[s + 2].kind === "punct" &&
    ctx.tokens[s + 2].value === "(" &&
    ctx.matchingParen[s + 2] === e - 1
  ) {
    const args = splitTopLevelArgs(ctx, s + 3, e - 1);
    if (args.length >= 1) {
      return evalJsExpr(ctx, args[0].start, args[0].end, bindings, depth + 1);
    }
  }

  // `path.join(...)` / `path.resolve(...)` / `fileURLToPath(...)` -> mark as script path
  if (isLikelyScriptPathExpr(ctx, s, e, bindings)) {
    return { ok: true, value: "__SCRIPT_PATH__", isScriptPath: true };
  }

  return { ok: false };
}

function advanceToNextTopLevelComma(ctx: JsScanContext, startIdx: number, endIdx: number): number {
  for (let i = startIdx; i < endIdx; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < endIdx) {
        i = ctx.matchingParen[i];
        continue;
      }
      if (t.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < endIdx) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (t.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < endIdx) {
        i = ctx.matchingBracket[i];
        continue;
      }
      if (t.value === ",") return i;
    }
  }
  return endIdx;
}

function isLikelyScriptPathExpr(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>
): boolean {
  if (startIdx >= endIdx) return false;
  const first = ctx.tokens[startIdx];
  if (endIdx - startIdx === 1 && first.kind === "ident") {
    const bound = bindings.get(first.value);
    if (bound?.ok && (bound.isScriptPath || (typeof bound.value === "string" && SCRIPT_FILE_EXT_RE.test(bound.value)))) {
      return true;
    }
    return /(?:cli|bin|script|entry|app|tool|path|file)/i.test(first.value);
  }
  if (
    first.kind === "ident" &&
    (first.value === "path" || first.value === "fileURLToPath")
  ) {
    return true;
  }
  // Check if any string token in a short call ends with `.js/.mjs/.ts/.py`
  const limit = Math.min(endIdx, startIdx + 12);
  for (let i = startIdx; i < limit; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "string" && SCRIPT_FILE_EXT_RE.test(t.value)) return true;
  }
  return false;
}

function isProcessExecPathExpr(tokens: readonly JsToken[], startIdx: number, endIdx: number): boolean {
  return (
    endIdx - startIdx === 3 &&
    tokens[startIdx].kind === "ident" &&
    tokens[startIdx].value === "process" &&
    tokens[startIdx + 1].kind === "punct" &&
    tokens[startIdx + 1].value === "." &&
    tokens[startIdx + 2].kind === "ident" &&
    tokens[startIdx + 2].value === "execPath"
  );
}

function scrubCliArgsList(rawArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "__SCRIPT_PATH__") continue;
    const prev = out.length > 0 ? out[out.length - 1] : "";
    const cleanedPrev = stripTerminalEscapes(prev).trim();
    if (SENSITIVE_CLI_FLAG_RE.test(cleanedPrev) && !a.startsWith("-") && !SAFE_PLACEHOLDER_VALUE_RE.test(a.trim())) {
      out.push("[REDACTED]");
      continue;
    }
    if ((cleanedPrev === "-H" || cleanedPrev === "--header") && a.includes(":")) {
      const colonIdx = a.indexOf(":");
      const hName = a.slice(0, colonIdx);
      if (isSensitiveHeaderName(hName)) {
        out.push(`${stripTerminalEscapes(hName).trim()}: [REDACTED]`);
        continue;
      }
    }
    out.push(scrubString(a));
  }
  return out;
}

function normalizeCliArgs(cmdRaw: string | null, rawArgs: readonly string[], cmdWasInterpreter: boolean): string[] {
  const args = rawArgs.slice();
  const cmdBase = cmdRaw ? path.posix.basename(cmdRaw.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "") : "";
  const isInterp = cmdWasInterpreter || CLI_INTERPRETERS.has(cmdBase);

  // Strip leading interpreter token if duplicated inside args
  while (args.length > 0 && CLI_INTERPRETERS.has(args[0].toLowerCase())) {
    args.shift();
  }

  // Strip Node/Python runtime flags right before a script path (e.g. `python3 -m pkg ...`, `node --no-warnings cli.js ...`)
  if (isInterp && args.length >= 2 && args[0] === "-m" && !args[1].startsWith("-")) {
    args.splice(0, 2);
  }

  // Strip script path token (`.js/.mjs/.cjs/.ts/.mts/.py` or `__SCRIPT_PATH__`)
  if (args.length > 0) {
    const first = args[0];
    if (
      first === "__SCRIPT_PATH__" ||
      (isInterp && (SCRIPT_FILE_EXT_RE.test(first) || first.includes("/") || first.includes("\\")))
    ) {
      args.shift();
    } else if (
      isInterp &&
      first.startsWith("--") &&
      args.length >= 2 &&
      (args[1] === "__SCRIPT_PATH__" || SCRIPT_FILE_EXT_RE.test(args[1]))
    ) {
      args.splice(0, 2);
    }
  }

  return scrubCliArgsList(args);
}

function collectJsScopeBindings(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number,
  parentBindings: ReadonlyMap<string, StaticValue>
): Map<string, StaticValue> {
  const bindings = new Map<string, StaticValue>(parentBindings);
  for (let i = startIdx; i < endIdx && bindings.size < MAX_SCOPE_BINDINGS; i++) {
    const tok = ctx.tokens[i];
    // Skip nested blocks `{ ... }` and call args `( ... )` so we only read top-level declarations of this scope
    if (tok.kind === "punct") {
      if (tok.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < endIdx) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (tok.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < endIdx) {
        i = ctx.matchingParen[i];
        continue;
      }
      continue;
    }
    if (tok.kind === "ident" && (tok.value === "const" || tok.value === "let" || tok.value === "var")) {
      const nameTok = ctx.tokens[i + 1];
      if (!nameTok || nameTok.kind !== "ident") continue;
      // Optional TS type annotation `: Type` before `=` (bounded scan)
      let eqIdx = i + 2;
      if (eqIdx < endIdx && ctx.tokens[eqIdx].kind === "punct" && ctx.tokens[eqIdx].value === ":") {
        const typeLimit = Math.min(endIdx, eqIdx + 32);
        while (
          eqIdx < typeLimit &&
          !(ctx.tokens[eqIdx].kind === "op" && ctx.tokens[eqIdx].value === "=") &&
          !(ctx.tokens[eqIdx].kind === "punct" && ctx.tokens[eqIdx].value === ";")
        ) {
          if (ctx.tokens[eqIdx].kind === "punct" && ctx.tokens[eqIdx].value === "{" && ctx.matchingBrace[eqIdx] > eqIdx) {
            eqIdx = ctx.matchingBrace[eqIdx];
          }
          eqIdx++;
        }
      }
      if (eqIdx >= endIdx || ctx.tokens[eqIdx].kind !== "op" || ctx.tokens[eqIdx].value !== "=") continue;

      const exprStart = eqIdx + 1;
      const exprEnd = findJsStatementEnd(ctx, exprStart, endIdx);
      const val = evalJsExpr(ctx, exprStart, exprEnd, bindings, 0);
      if (val.ok) {
        bindings.set(nameTok.value, val);
      }
      i = exprEnd;
    }
  }
  return bindings;
}

function findJsStatementEnd(ctx: JsScanContext, startIdx: number, endIdx: number, maxSteps = 256): number {
  let i = startIdx;
  let steps = 0;
  while (i < endIdx && steps < maxSteps) {
    steps++;
    const t = ctx.tokens[i];
    if (t.kind === "punct") {
      if (t.value === ";") return i;
      if (t.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < endIdx) {
        i = ctx.matchingParen[i] + 1;
        continue;
      }
      if (t.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < endIdx) {
        i = ctx.matchingBrace[i] + 1;
        continue;
      }
      if (t.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < endIdx) {
        i = ctx.matchingBracket[i] + 1;
        continue;
      }
    }
    if (i > startIdx && t.kind === "ident" && (t.value === "const" || t.value === "let" || t.value === "var")) {
      return i;
    }
    // Statement break on newline before a new statement keyword
    if (i > startIdx && t.line > ctx.tokens[i - 1].line && t.kind === "ident") {
      const prev = ctx.tokens[i - 1];
      if (
        prev.kind !== "op" &&
        !(prev.kind === "punct" && (prev.value === "." || prev.value === "," || prev.value === ":" || prev.value === "(" || prev.value === "[" || prev.value === "{"))
      ) {
        if (
          t.value === "await" ||
          t.value === "expect" ||
          t.value === "assert" ||
          t.value === "return" ||
          t.value === "if" ||
          t.value === "try" ||
          t.value === "test" ||
          t.value === "it" ||
          t.value === "describe"
        ) {
          return i;
        }
      }
    }
    i++;
  }
  return Math.min(i, endIdx);
}

interface JsMemberPath {
  rootVar: string;
  segments: Array<string | number>;
  isTrimmed: boolean;
  isJsonCall: boolean;
  isTextCall: boolean;
  headerGetKey?: string;
}

function parseJsMemberPath(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>
): JsMemberPath | null {
  let s = startIdx;
  let e = endIdx;
  while (s < e && ctx.tokens[s].kind === "ident" && ctx.tokens[s].value === "await") s++;
  while (
    s + 1 < e &&
    ctx.tokens[s].kind === "punct" &&
    ctx.tokens[s].value === "(" &&
    ctx.matchingParen[s] === e - 1
  ) {
    s++;
    e--;
  }
  // Strip trailing TS `as Type` at top level
  for (let i = s; i < e; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "punct" && t.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < e) {
      i = ctx.matchingParen[i];
      continue;
    }
    if (t.kind === "punct" && t.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < e) {
      i = ctx.matchingBracket[i];
      continue;
    }
    if (t.kind === "ident" && t.value === "as") {
      e = i;
      break;
    }
  }
  while (
    s + 1 < e &&
    ctx.tokens[s].kind === "punct" &&
    ctx.tokens[s].value === "(" &&
    ctx.matchingParen[s] === e - 1
  ) {
    s++;
    e--;
  }
  if (s >= e) return null;

  // Handle `JSON.parse(res.stdout)` or `JSON.parse(text)`
  if (
    s + 4 < e &&
    ctx.tokens[s].kind === "ident" &&
    ctx.tokens[s].value === "JSON" &&
    ctx.tokens[s + 1].kind === "punct" &&
    ctx.tokens[s + 1].value === "." &&
    ctx.tokens[s + 2].kind === "ident" &&
    ctx.tokens[s + 2].value === "parse" &&
    ctx.tokens[s + 3].kind === "punct" &&
    ctx.tokens[s + 3].value === "(" &&
    ctx.matchingParen[s + 3] === e - 1
  ) {
    const inner = parseJsMemberPath(ctx, s + 4, e - 1, bindings);
    if (inner) {
      return { ...inner, isJsonCall: true };
    }
    return null;
  }

  if (ctx.tokens[s].kind !== "ident") return null;
  const rootVar = ctx.tokens[s].value;
  const segments: Array<string | number> = [];
  let isTrimmed = false;
  let isJsonCall = false;
  let isTextCall = false;
  let headerGetKey: string | undefined;

  let i = s + 1;
  while (i < e) {
    const tok = ctx.tokens[i];
    if (tok.kind === "punct" && tok.value === "." && i + 1 < e && ctx.tokens[i + 1].kind === "ident") {
      const prop = ctx.tokens[i + 1].value;
      const afterProp = i + 2;
      if (afterProp < e && ctx.tokens[afterProp].kind === "punct" && ctx.tokens[afterProp].value === "(") {
        const closeP = ctx.matchingParen[afterProp];
        if (closeP <= afterProp || closeP >= e) return null;
        if (prop === "json") {
          isJsonCall = true;
        } else if (prop === "text") {
          isTextCall = true;
        } else if (prop === "trim" || prop === "toString") {
          if (prop === "trim") isTrimmed = true;
        } else if (prop === "get" && segments.length === 1 && segments[0] === "headers") {
          const arg = evalJsExpr(ctx, afterProp + 1, closeP, bindings);
          if (arg.ok && typeof arg.value === "string") {
            headerGetKey = arg.value;
          }
        } else {
          return null;
        }
        i = closeP + 1;
        continue;
      }
      segments.push(prop);
      i += 2;
      continue;
    }
    if (tok.kind === "punct" && tok.value === "[") {
      const closeB = ctx.matchingBracket[i];
      if (closeB <= i || closeB >= e) return null;
      const idxVal = evalJsExpr(ctx, i + 1, closeB, bindings);
      if (idxVal.ok && (typeof idxVal.value === "string" || typeof idxVal.value === "number")) {
        segments.push(idxVal.value);
        i = closeB + 1;
        continue;
      }
      return null;
    }
    return null;
  }

  return { rootVar, segments, isTrimmed, isJsonCall, isTextCall, headerGetKey };
}

function mergeJsonSubset(
  existing: Record<string, unknown> | unknown[] | undefined,
  incoming: unknown
): Record<string, unknown> | unknown[] | undefined {
  const scrubbed = scrubValue(incoming);
  if (Array.isArray(scrubbed)) return scrubbed;
  if (!isPlainRecord(scrubbed)) return existing;
  if (isPlainRecord(existing)) {
    let count = Object.keys(existing).length;
    for (const [k, v] of Object.entries(scrubbed)) {
      if (isForbiddenObjectKey(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(existing, k)) {
        if (count >= MAX_LITERAL_ENTRIES) break;
        count++;
      }
      defineOwn(existing, k, v);
    }
    return existing;
  }
  return scrubbed;
}

function mergeBoundedRecord<T>(target: Record<string, T>, source: Record<string, T>): void {
  let count = Object.keys(target).length;
  for (const [k, v] of Object.entries(source)) {
    if (isForbiddenObjectKey(k)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, k)) {
      if (count >= MAX_LITERAL_ENTRIES) break;
      count++;
    }
    defineOwn(target, k, v);
  }
}

function pushUniqueJsonPath(list: JsonPathAssertion[], assertion: JsonPathAssertion): void {
  if (list.length >= 64) return;
  const key = `${assertion.path}\0${JSON.stringify(assertion.equals)}\0${assertion.matches ?? ""}`;
  for (const item of list) {
    const existingKey = `${item.path}\0${JSON.stringify(item.equals)}\0${item.matches ?? ""}`;
    if (existingKey === key) return;
  }
  list.push(assertion);
}

function pushUniqueString(list: string[], value: string): void {
  if (list.length >= 64) return;
  const scrubbed = scrubString(value);
  if (!scrubbed) return;
  if (!list.includes(scrubbed)) list.push(scrubbed);
}

function parseStatusNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) return val;
  return null;
}

function parseExitCodeNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= 255) return val;
  return null;
}

function findAssignedVarBefore(tokens: readonly JsToken[], callStartIdx: number, blockStart: number): string | undefined {
  let idx = callStartIdx - 1;
  if (idx >= blockStart && tokens[idx].kind === "ident" && tokens[idx].value === "await") idx--;
  if (idx >= blockStart && tokens[idx].kind === "op" && tokens[idx].value === "=") {
    idx--;
    // Direct assignment: `const res = ...` or `res = ...`
    if (idx >= blockStart && tokens[idx].kind === "ident") {
      const prev = idx > blockStart ? tokens[idx - 1] : undefined;
      if (!prev || prev.kind === "ident" && (prev.value === "const" || prev.value === "let" || prev.value === "var") || prev.kind === "punct" && prev.value === ";") {
        return tokens[idx].value;
      }
      // Check for TS type annotation `const res: Response = ...`
      const floor = Math.max(blockStart, idx - 16);
      for (let k = idx - 1; k >= floor + 1; k--) {
        if (tokens[k].kind === "punct" && tokens[k].value === ":" && tokens[k - 1].kind === "ident") {
          return tokens[k - 1].value;
        }
        if (tokens[k].kind === "punct" && tokens[k].value === ";") break;
      }
      return tokens[idx].value;
    }
  }
  return undefined;
}

function findMatchingCallForVar(
  calls: readonly MutableCall[],
  varName: string,
  callByVar?: ReadonlyMap<string, MutableCall>
): MutableCall | undefined {
  if (callByVar) {
    const direct = callByVar.get(varName);
    if (direct) return direct;
    return calls[calls.length - 1];
  }
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    if (c.kind === "http") {
      if (c.responseVar === varName || c.bodyVars.has(varName) || c.textVars.has(varName)) return c;
    } else {
      if (c.resultVar === varName || c.stdoutVars.has(varName) || c.jsonVars.has(varName)) return c;
    }
  }
  return calls[calls.length - 1];
}

function applyEqualityAssertionToCall(
  call: MutableCall,
  pathInfo: JsMemberPath,
  rhsVal: StaticValue,
  matcher: "eq" | "deep" | "subset" | "contain" | "notContain" | "match",
  regexPattern?: string
): void {
  const { rootVar, segments, isTrimmed, isJsonCall, isTextCall, headerGetKey } = pathInfo;

  if (call.kind === "http") {
    const isResp = call.responseVar === rootVar || rootVar === "res" || rootVar === "response" || rootVar === "resp" || rootVar === "r";
    const isBodyRoot =
      call.bodyVars.has(rootVar) ||
      (isResp && (isJsonCall || segments[0] === "body" || segments[0] === "data")) ||
      rootVar === "body" ||
      rootVar === "data" ||
      rootVar === "json" ||
      rootVar === "payload";
    const isTextRoot =
      call.textVars.has(rootVar) ||
      (isResp && (isTextCall || segments[0] === "text")) ||
      rootVar === "text";

    // Header assertion: `res.headers.get("content-type")` or `res.headers["content-type"]`
    if (isResp && segments[0] === "headers") {
      const hKey = headerGetKey ?? (typeof segments[1] === "string" ? segments[1] : undefined);
      if (hKey) {
        const expectedVal = regexPattern ?? (rhsVal.ok && typeof rhsVal.value === "string" ? rhsVal.value : undefined);
        if (expectedVal) {
          setSanitizedExpectedHeader(call.expectedHeaders, hKey, expectedVal);
        }
      }
      return;
    }

    // Status assertion: `res.status`, `res.statusCode`
    if (isResp && segments.length === 1 && (segments[0] === "status" || segments[0] === "statusCode")) {
      if (matcher === "eq" && rhsVal.ok) {
        const code = parseStatusNumber(rhsVal.value);
        if (code !== null) call.status = code;
      }
      return;
    }

    // `res.ok === true`
    if (isResp && segments.length === 1 && segments[0] === "ok" && matcher === "eq" && rhsVal.ok && rhsVal.value === true) {
      if (call.status === undefined) call.status = 200;
      return;
    }

    // Body JSON assertions
    if (isBodyRoot) {
      const jsonSegs =
        isResp && (segments[0] === "body" || segments[0] === "data")
          ? segments.slice(1)
          : segments;

      if (jsonSegs.length === 0) {
        if ((matcher === "subset" || matcher === "deep" || matcher === "eq") && rhsVal.ok) {
          if (isPlainRecord(rhsVal.value) || Array.isArray(rhsVal.value)) {
            call.jsonSubset = mergeJsonSubset(call.jsonSubset, rhsVal.value);
          }
        }
        return;
      }

      const jsonPath = formatJsonPath(jsonSegs);
      if (!jsonPath) return;
      if (matcher === "match" && regexPattern) {
        pushUniqueJsonPath(call.jsonPaths, { path: jsonPath, matches: scrubString(regexPattern) });
      } else if ((matcher === "eq" || matcher === "deep") && rhsVal.ok) {
        const scrubbed = scrubJsonPathTargetValue(jsonSegs, rhsVal.value);
        if (scrubbed !== undefined) {
          pushUniqueJsonPath(call.jsonPaths, { path: jsonPath, equals: scrubbed });
        }
      } else if (matcher === "subset" && rhsVal.ok && isPlainRecord(rhsVal.value)) {
        // Wrap nested subset under the property path if all segments are string keys
        if (jsonSegs.every((seg) => typeof seg === "string")) {
          let wrapped: Record<string, unknown> = scrubValue(rhsVal.value) as Record<string, unknown>;
          for (let k = jsonSegs.length - 1; k >= 0; k--) {
            const rawSeg = String(jsonSegs[k]);
            if (isForbiddenObjectKey(rawSeg)) return;
            const key = scrubString(rawSeg);
            if (!key || isForbiddenObjectKey(key)) return;
            const nextWrap: Record<string, unknown> = {};
            defineOwn(nextWrap, key, wrapped);
            wrapped = nextWrap;
          }
          call.jsonSubset = mergeJsonSubset(call.jsonSubset, wrapped);
        }
      }
      return;
    }

    // Text assertions
    if (isTextRoot && segments.length <= 1) {
      if (matcher === "contain" && rhsVal.ok && typeof rhsVal.value === "string") {
        pushUniqueString(call.bodyContains, rhsVal.value);
      } else if (matcher === "eq" && rhsVal.ok && typeof rhsVal.value === "string") {
        if (isTrimmed) pushUniqueString(call.bodyContains, rhsVal.value);
        else call.bodyExact = scrubString(rhsVal.value);
      }
      return;
    }
    return;
  }

  // CLI command assertions
  const isRes =
    call.resultVar === rootVar ||
    rootVar === "res" ||
    rootVar === "result" ||
    rootVar === "proc" ||
    rootVar === "child" ||
    rootVar === "err" ||
    rootVar === "error";
  const isStdoutRoot =
    call.stdoutVars.has(rootVar) ||
    (isRes && segments[0] === "stdout") ||
    rootVar === "stdout" ||
    rootVar === "out" ||
    rootVar === "output";
  const isStderrRoot = (isRes && segments[0] === "stderr") || rootVar === "stderr";
  const isJsonRoot = call.jsonVars.has(rootVar) || (isStdoutRoot && isJsonCall);

  if (isRes && segments.length === 1 && (segments[0] === "status" || segments[0] === "exitCode" || segments[0] === "code")) {
    if (matcher === "eq" && rhsVal.ok) {
      const code = parseExitCodeNumber(rhsVal.value);
      if (code !== null) call.exitCode = code;
    }
    return;
  }

  if (isJsonRoot) {
    const jsonSegs = isRes && segments[0] === "stdout" ? segments.slice(1) : segments;
    if (jsonSegs.length === 0) {
      if ((matcher === "subset" || matcher === "deep" || matcher === "eq") && rhsVal.ok) {
        if (isPlainRecord(rhsVal.value) || Array.isArray(rhsVal.value)) {
          call.jsonSubset = mergeJsonSubset(call.jsonSubset, rhsVal.value);
        }
      }
    } else {
      const jsonPath = formatJsonPath(jsonSegs);
      if (!jsonPath) return;
      if (matcher === "match" && regexPattern) {
        pushUniqueJsonPath(call.jsonPaths, { path: jsonPath, matches: scrubString(regexPattern) });
      } else if ((matcher === "eq" || matcher === "deep") && rhsVal.ok) {
        const scrubbed = scrubJsonPathTargetValue(jsonSegs, rhsVal.value);
        if (scrubbed !== undefined) {
          pushUniqueJsonPath(call.jsonPaths, { path: jsonPath, equals: scrubbed });
        }
      }
    }
    return;
  }

  if (isStdoutRoot) {
    if (matcher === "contain" && rhsVal.ok && typeof rhsVal.value === "string") {
      pushUniqueString(call.stdoutContains, rhsVal.value);
    } else if (matcher === "notContain" && rhsVal.ok && typeof rhsVal.value === "string") {
      pushUniqueString(call.stdoutNotContains, rhsVal.value);
    } else if (matcher === "match" && regexPattern) {
      pushUniqueString(call.stdoutRegex, regexPattern);
    } else if (matcher === "eq" && rhsVal.ok && typeof rhsVal.value === "string") {
      if (isTrimmed) pushUniqueString(call.stdoutContains, rhsVal.value);
      else call.stdoutExact = scrubString(rhsVal.value);
    }
    return;
  }

  if (isStderrRoot) {
    if (matcher === "contain" && rhsVal.ok && typeof rhsVal.value === "string") {
      pushUniqueString(call.stderrContains, rhsVal.value);
    } else if (matcher === "eq" && rhsVal.ok && typeof rhsVal.value === "string") {
      if (isTrimmed) pushUniqueString(call.stderrContains, rhsVal.value);
      else call.stderrExact = scrubString(rhsVal.value);
    }
  }
}

function finalizeCallsToCases(
  calls: readonly MutableCall[],
  meta: {
    title: string;
    suite?: string;
    file: string;
    line: number;
    framework: TestFramework;
    baseUrl?: string;
    usedIds: Set<string>;
    idCounters?: Map<string, number>;
  }
): ImportedTestCase[] {
  const cases: ImportedTestCase[] = [];

  for (let idx = 0; idx < calls.length; idx++) {
    const call = calls[idx];
    const caseTitle = calls.length > 1 ? `${meta.title} (#${idx + 1})` : meta.title;
    const cleanTitle = sanitizeSingleLine(caseTitle, 180) || "imported-test";
    const cleanSuite = meta.suite ? sanitizeSingleLine(meta.suite, 120) : undefined;
    const idBase = `inv-test-${slugify(cleanSuite ? `${cleanSuite}-${cleanTitle}` : cleanTitle)}`;

    if (call.kind === "http") {
      const normalized = normalizeHttpUrlAndQuery(call.rawUrl, meta.baseUrl);
      const mergedQuery: Record<string, string | number | boolean> = { ...normalized.query, ...call.query };
      const input: InvariantInput = {
        method: call.method,
        path: normalized.path
      };
      if (Object.keys(mergedQuery).length > 0) input.query = mergedQuery;
      if (Object.keys(call.headers).length > 0) input.headers = call.headers;
      if (call.hasBody && call.body !== undefined) {
        const scrubbedBody = scrubValue(call.body);
        if (scrubbedBody !== undefined) input.body = scrubbedBody;
      }

      const expected: InvariantExpected = {};
      if (call.status !== undefined) expected.status = call.status;
      if (call.jsonSubset !== undefined) expected.jsonSubset = call.jsonSubset;
      if (call.jsonPaths.length > 0) expected.jsonPaths = call.jsonPaths;
      if (call.bodyContains.length > 0) expected.bodyContains = call.bodyContains;
      if (call.bodyExact !== undefined) expected.bodyExact = call.bodyExact;
      if (Object.keys(call.expectedHeaders).length > 0) expected.headers = call.expectedHeaders;

      // Avoid emitting empty weak assertions
      if (Object.keys(expected).length === 0) continue;

      const id = makeUniqueId(idBase, meta.usedIds, meta.idCounters);
      const holdoutCandidate = isHoldoutCandidateCase(cleanTitle, "http", expected);
      const tags = ["imported", meta.framework, "api"];
      if (cleanSuite) tags.push(`suite:${slugify(cleanSuite, 32)}`);
      if (holdoutCandidate) tags.push("holdout-candidate");

      const invariant: Invariant = {
        id,
        domain: "api",
        type: "http",
        severity: "hard",
        description: sanitizeSingleLine(
          cleanSuite ? `[${cleanSuite}] ${cleanTitle} (${call.method} ${normalized.path})` : `${cleanTitle} (${call.method} ${normalized.path})`,
          240
        ),
        tags,
        sourceId: "src-1",
        input,
        expected,
        tolerance: {}
      };

      cases.push({
        id,
        title: cleanTitle,
        ...(cleanSuite ? { suite: cleanSuite } : {}),
        file: meta.file,
        line: meta.line,
        framework: meta.framework,
        kind: "http",
        holdoutCandidate,
        invariant
      });
    } else {
      const input: InvariantInput = {
        args: call.args
      };
      if (call.stdin !== undefined) input.stdin = scrubString(call.stdin);

      const expected: InvariantExpected = {};
      const hasStdoutAssertion =
        call.stdoutContains.length > 0 ||
        call.stdoutNotContains.length > 0 ||
        call.stdoutExact !== undefined ||
        call.stdoutRegex.length > 0 ||
        call.jsonSubset !== undefined ||
        call.jsonPaths.length > 0;
      const hasStderrAssertion = call.stderrContains.length > 0 || call.stderrExact !== undefined;

      if (call.exitCode !== undefined) {
        expected.exitCode = call.exitCode;
      } else if (hasStdoutAssertion && !call.expectsThrow) {
        // Default exitCode 0 only when paired with a stdout assertion
        expected.exitCode = 0;
      } else if (call.expectsThrow) {
        expected.exitCode = 1;
      }

      if (call.stdoutContains.length > 0) expected.stdoutContains = call.stdoutContains;
      if (call.stdoutNotContains.length > 0) expected.stdoutNotContains = call.stdoutNotContains;
      if (call.stdoutExact !== undefined) expected.stdoutExact = call.stdoutExact;
      if (call.stdoutRegex.length > 0) expected.stdoutRegex = call.stdoutRegex;
      if (call.stderrContains.length > 0) expected.stderrContains = call.stderrContains;
      if (call.stderrExact !== undefined) expected.stderrExact = call.stderrExact;
      if (call.jsonSubset !== undefined) expected.jsonSubset = call.jsonSubset;
      if (call.jsonPaths.length > 0) expected.jsonPaths = call.jsonPaths;

      if (Object.keys(expected).length === 0) continue;

      const id = makeUniqueId(idBase, meta.usedIds, meta.idCounters);
      const holdoutCandidate = isHoldoutCandidateCase(cleanTitle, "command", expected);
      const tags = ["imported", meta.framework, "cli"];
      if (cleanSuite) tags.push(`suite:${slugify(cleanSuite, 32)}`);
      if (holdoutCandidate) tags.push("holdout-candidate");

      const invariant: Invariant = {
        id,
        domain: "cli",
        type: "command",
        severity: "hard",
        description: sanitizeSingleLine(
          cleanSuite ? `[${cleanSuite}] ${cleanTitle}` : cleanTitle,
          240
        ),
        tags,
        sourceId: "src-1",
        input,
        expected,
        tolerance: {}
      };

      cases.push({
        id,
        title: cleanTitle,
        ...(cleanSuite ? { suite: cleanSuite } : {}),
        file: meta.file,
        line: meta.line,
        framework: meta.framework,
        kind: "command",
        holdoutCandidate,
        invariant
      });
    }
  }

  return cases;
}

/** Extract HTTP and CLI calls + assertions inside a single JS/TS test block in O(block_tokens). */
function analyzeJsTestBlock(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number,
  parentBindings: ReadonlyMap<string, StaticValue>
): MutableCall[] {
  const bindings = collectJsScopeBindings(ctx, startIdx, endIdx, parentBindings);
  const calls: MutableCall[] = [];
  const callByVar = new Map<string, MutableCall>();
  let lastCliCall: MutableCliCall | undefined;
  const { tokens, matchingParen } = ctx;

  const registerCall = (call: MutableCall): void => {
    if (calls.length >= MAX_CALLS_PER_TEST) return;
    calls.push(call);
    if (call.kind === "http") {
      if (call.responseVar) callByVar.set(call.responseVar, call);
    } else {
      lastCliCall = call;
      if (call.resultVar) callByVar.set(call.resultVar, call);
      for (const v of call.stdoutVars) callByVar.set(v, call);
    }
  };

  // Pass 1: Discover HTTP (`fetch`, Supertest `request(...)`, `axios`) & CLI (`execFileSync`, `spawnSync`) calls
  // plus variable bindings (`const body = await res.json()`, `const text = await res.text()`, `const parsed = JSON.parse(res.stdout)`).
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i];
    if (tok.kind !== "ident") continue;

    // 1a. `fetch(url, init?)`
    if (tok.value === "fetch") {
      const prev = i > startIdx ? tokens[i - 1] : undefined;
      const isGlobalFetch =
        !prev ||
        prev.kind !== "punct" ||
        prev.value !== "." ||
        (i >= startIdx + 2 &&
          tokens[i - 2].kind === "ident" &&
          (tokens[i - 2].value === "global" || tokens[i - 2].value === "globalThis" || tokens[i - 2].value === "window"));
      const openP = skipOptionalTypeArgs(tokens, i + 1);
      if (isGlobalFetch && openP < endIdx && tokens[openP].kind === "punct" && tokens[openP].value === "(") {
        const closeP = matchingParen[openP];
        if (closeP > openP && closeP < endIdx) {
          const args = splitTopLevelArgs(ctx, openP + 1, closeP);
          if (args.length >= 1) {
            const urlVal = evalJsExpr(ctx, args[0].start, args[0].end, bindings);
            if (urlVal.ok && typeof urlVal.value === "string" && urlVal.value.trim()) {
              let method = "GET";
              let headers: Record<string, string> = {};
              let body: unknown = undefined;
              let hasBody = false;
              let hadSecretStripped = false;

              if (args.length >= 2) {
                const initVal = evalJsExpr(ctx, args[1].start, args[1].end, bindings);
                if (initVal.ok && isPlainRecord(initVal.value)) {
                  if (typeof initVal.value.method === "string") {
                    const upper = initVal.value.method.trim().toUpperCase();
                    if (VALID_HTTP_METHODS.has(upper)) method = upper;
                  }
                  if (isPlainRecord(initVal.value.headers)) {
                    const sh = sanitizeHeadersObject(initVal.value.headers);
                    headers = sh.headers;
                    hadSecretStripped = sh.stripped;
                  }
                  if (initVal.value.body !== undefined && initVal.value.body !== null) {
                    hasBody = true;
                    body = initVal.value.body;
                    if (typeof body === "string") {
                      const trimmed = body.trim();
                      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
                        try {
                          body = JSON.parse(trimmed);
                        } catch {
                          // keep raw string
                        }
                      }
                    }
                  }
                }
              }

              const callStart = prev?.kind === "punct" && prev.value === "." ? i - 2 : i;
              const responseVar = findAssignedVarBefore(tokens, callStart, startIdx);
              registerCall({
                kind: "http",
                line: tok.line,
                responseVar,
                bodyVars: new Set<string>(),
                textVars: new Set<string>(),
                method,
                rawUrl: urlVal.value,
                query: {},
                headers,
                body,
                hasBody,
                jsonPaths: [],
                bodyContains: [],
                expectedHeaders: {},
                hadSecretStripped
              });
              i = closeP;
              continue;
            }
          }
        }
      }
    }

    // 1b. Supertest `request(app).get("/path").set(...).send(...).expect(...)`
    if (tok.value === "request" || tok.value === "supertest" || tok.value === "agent") {
      const prev = i > startIdx ? tokens[i - 1] : undefined;
      if (prev?.kind === "punct" && prev.value === ".") continue;
      const openP = i + 1;
      let chainCursor = -1;
      if (openP < endIdx && tokens[openP].kind === "punct" && tokens[openP].value === "(") {
        const closeP = matchingParen[openP];
        if (closeP > openP && closeP < endIdx) {
          chainCursor = closeP + 1;
        }
      } else if (tok.value === "agent" && openP < endIdx && tokens[openP].kind === "punct" && tokens[openP].value === ".") {
        chainCursor = openP;
      }

      if (chainCursor !== -1 && chainCursor + 2 < endIdx && tokens[chainCursor].kind === "punct" && tokens[chainCursor].value === ".") {
        const verbTok = tokens[chainCursor + 1];
        const verbOpen = skipOptionalTypeArgs(tokens, chainCursor + 2);
        const mappedMethod = verbTok?.kind === "ident" ? HTTP_METHOD_NAME_MAP.get(verbTok.value.toLowerCase()) : undefined;
        if (mappedMethod && verbOpen < endIdx && tokens[verbOpen].kind === "punct" && tokens[verbOpen].value === "(") {
          const verbClose = matchingParen[verbOpen];
          if (verbClose > verbOpen && verbClose < endIdx) {
            const verbArgs = splitTopLevelArgs(ctx, verbOpen + 1, verbClose);
            const pathVal = verbArgs.length >= 1 ? evalJsExpr(ctx, verbArgs[0].start, verbArgs[0].end, bindings) : ({ ok: false } as const);
            if (pathVal.ok && typeof pathVal.value === "string" && pathVal.value.trim()) {
              const call: MutableHttpCall = {
                kind: "http",
                line: tok.line,
                responseVar: findAssignedVarBefore(tokens, i, startIdx),
                bodyVars: new Set<string>(),
                textVars: new Set<string>(),
                method: mappedMethod,
                rawUrl: pathVal.value,
                query: {},
                headers: {},
                hasBody: false,
                jsonPaths: [],
                bodyContains: [],
                expectedHeaders: {},
                hadSecretStripped: false
              };

              // Walk chained Supertest calls: `.set()`, `.query()`, `.send()`, `.expect()`, `.auth()`
              let cur = verbClose + 1;
              let headerCount = Object.keys(call.headers).length;
              let queryCount = Object.keys(call.query).length;
              let subsetCount = isPlainRecord(call.jsonSubset) ? Object.keys(call.jsonSubset).length : 0;
              let sendCount = 0;
              while (cur + 2 < endIdx && tokens[cur].kind === "punct" && tokens[cur].value === ".") {
                const mTok = tokens[cur + 1];
                if (!mTok || mTok.kind !== "ident") break;
                const mOpen = skipOptionalTypeArgs(tokens, cur + 2);
                if (mOpen >= endIdx || tokens[mOpen].kind !== "punct" || tokens[mOpen].value !== "(") break;
                const mClose = matchingParen[mOpen];
                if (mClose <= mOpen || mClose >= endIdx) break;
                const mName = mTok.value;

                // O(1) short-circuit once bounded buckets are already saturated so 5,000+ chains stay strictly linear
                if (mName === "query" && queryCount >= MAX_LITERAL_ENTRIES) {
                  cur = mClose + 1;
                  continue;
                }
                if ((mName === "set" || mName === "header") && headerCount >= MAX_LITERAL_ENTRIES) {
                  cur = mClose + 1;
                  continue;
                }
                if (mName === "send" && sendCount >= MAX_LITERAL_ENTRIES) {
                  cur = mClose + 1;
                  continue;
                }
                if (
                  mName === "expect" &&
                  subsetCount >= MAX_LITERAL_ENTRIES &&
                  mOpen + 1 < mClose &&
                  tokens[mOpen + 1].kind === "punct" &&
                  tokens[mOpen + 1].value === "{"
                ) {
                  cur = mClose + 1;
                  continue;
                }

                const mArgs = splitTopLevelArgs(ctx, mOpen + 1, mClose);

                if (mName === "set" || mName === "header") {
                  if (mArgs.length >= 2) {
                    const k = evalJsExpr(ctx, mArgs[0].start, mArgs[0].end, bindings);
                    const v = evalJsExpr(ctx, mArgs[1].start, mArgs[1].end, bindings);
                    if (k.ok && typeof k.value === "string" && v.ok) {
                      const rawObj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
                      defineOwn(rawObj, k.value, v.value);
                      const sh = sanitizeHeadersObject(rawObj);
                      mergeBoundedRecord(call.headers, sh.headers);
                      headerCount = Object.keys(call.headers).length;
                      if (sh.stripped) call.hadSecretStripped = true;
                    }
                  } else if (mArgs.length === 1) {
                    const obj = evalJsExpr(ctx, mArgs[0].start, mArgs[0].end, bindings);
                    if (obj.ok && isPlainRecord(obj.value)) {
                      const sh = sanitizeHeadersObject(obj.value);
                      mergeBoundedRecord(call.headers, sh.headers);
                      headerCount = Object.keys(call.headers).length;
                      if (sh.stripped) call.hadSecretStripped = true;
                    }
                  }
                } else if (mName === "auth") {
                  call.hadSecretStripped = true;
                } else if (mName === "query" && mArgs.length >= 1) {
                  const qv = evalJsExpr(ctx, mArgs[0].start, mArgs[0].end, bindings);
                  if (qv.ok && isPlainRecord(qv.value)) {
                    const sq = sanitizeQueryRecord(qv.value);
                    mergeBoundedRecord(call.query, sq.query);
                    queryCount = Object.keys(call.query).length;
                    if (sq.stripped) call.hadSecretStripped = true;
                  } else if (qv.ok && typeof qv.value === "string") {
                    const params = new URLSearchParams(qv.value);
                    const rec: Record<string, string> = {};
                    if (extractSafeQueryEntries(params, rec)) call.hadSecretStripped = true;
                    mergeBoundedRecord(call.query, rec);
                    queryCount = Object.keys(call.query).length;
                  }
                } else if (mName === "send" && mArgs.length >= 1) {
                  sendCount++;
                  const sv = evalJsExpr(ctx, mArgs[0].start, mArgs[0].end, bindings);
                  if (sv.ok && sv.value !== undefined) {
                    call.hasBody = true;
                    call.body = sv.value;
                  }
                } else if (mName === "expect" && mArgs.length >= 1) {
                  const a0 = evalJsExpr(ctx, mArgs[0].start, mArgs[0].end, bindings);
                  if (a0.ok && typeof a0.value === "number") {
                    const st = parseStatusNumber(a0.value);
                    if (st !== null) call.status = st;
                    if (mArgs.length >= 2) {
                      const a1 = evalJsExpr(ctx, mArgs[1].start, mArgs[1].end, bindings);
                      if (a1.ok) {
                        if (isPlainRecord(a1.value) || Array.isArray(a1.value)) {
                          call.jsonSubset = mergeJsonSubset(call.jsonSubset, a1.value);
                          if (isPlainRecord(call.jsonSubset)) subsetCount = Object.keys(call.jsonSubset).length;
                        } else if (typeof a1.value === "string") {
                          pushUniqueString(call.bodyContains, a1.value);
                        }
                      }
                    }
                  } else if (a0.ok && (isPlainRecord(a0.value) || Array.isArray(a0.value))) {
                    call.jsonSubset = mergeJsonSubset(call.jsonSubset, a0.value);
                    if (isPlainRecord(call.jsonSubset)) subsetCount = Object.keys(call.jsonSubset).length;
                  } else if (a0.ok && typeof a0.value === "string" && mArgs.length >= 2) {
                    const hName = a0.value;
                    const a1Tok = tokens[mArgs[1].start];
                    if (mArgs[1].end - mArgs[1].start === 1 && a1Tok.kind === "regex") {
                      setSanitizedExpectedHeader(call.expectedHeaders, hName, a1Tok.value);
                    } else {
                      const a1 = evalJsExpr(ctx, mArgs[1].start, mArgs[1].end, bindings);
                      if (a1.ok && typeof a1.value === "string") {
                        setSanitizedExpectedHeader(call.expectedHeaders, hName, a1.value);
                      }
                    }
                  }
                }
                cur = mClose + 1;
              }

              registerCall(call);
              i = cur - 1;
              continue;
            }
          }
        }
      }
    }

    // 1c. Axios `axios.get/post/put/patch/delete(...)` or `axios({ method, url, ... })`
    if (tok.value === "axios") {
      const next = tokens[i + 1];
      if (next?.kind === "punct" && next.value === "." && i + 2 < endIdx && tokens[i + 2].kind === "ident") {
        const verbName = tokens[i + 2].value.toLowerCase();
        const mapped = HTTP_METHOD_NAME_MAP.get(verbName);
        const openP = skipOptionalTypeArgs(tokens, i + 3);
        if (mapped && openP < endIdx && tokens[openP].kind === "punct" && tokens[openP].value === "(") {
          const closeP = matchingParen[openP];
          if (closeP > openP && closeP < endIdx) {
            const args = splitTopLevelArgs(ctx, openP + 1, closeP);
            const urlVal = args.length >= 1 ? evalJsExpr(ctx, args[0].start, args[0].end, bindings) : ({ ok: false } as const);
            if (urlVal.ok && typeof urlVal.value === "string" && urlVal.value.trim()) {
              const hasPayloadArg = mapped === "POST" || mapped === "PUT" || mapped === "PATCH";
              let body: unknown = undefined;
              let hasBody = false;
              let headers: Record<string, string> = {};
              const query: Record<string, string | number | boolean> = {};
              let hadSecretStripped = false;

              if (hasPayloadArg && args.length >= 2) {
                const bv = evalJsExpr(ctx, args[1].start, args[1].end, bindings);
                if (bv.ok && bv.value !== undefined) {
                  hasBody = true;
                  body = bv.value;
                }
              }
              const cfgArgIdx = hasPayloadArg ? 2 : 1;
              if (args.length > cfgArgIdx) {
                const cfgVal = evalJsExpr(ctx, args[cfgArgIdx].start, args[cfgArgIdx].end, bindings);
                if (cfgVal.ok && isPlainRecord(cfgVal.value)) {
                  if (isPlainRecord(cfgVal.value.headers)) {
                    const sh = sanitizeHeadersObject(cfgVal.value.headers);
                    headers = sh.headers;
                    hadSecretStripped = sh.stripped;
                  }
                  if (isPlainRecord(cfgVal.value.params)) {
                    const sq = sanitizeQueryRecord(cfgVal.value.params);
                    Object.assign(query, sq.query);
                    if (sq.stripped) hadSecretStripped = true;
                  }
                }
              }

              registerCall({
                kind: "http",
                line: tok.line,
                responseVar: findAssignedVarBefore(tokens, i, startIdx),
                bodyVars: new Set<string>(),
                textVars: new Set<string>(),
                method: mapped,
                rawUrl: urlVal.value,
                query,
                headers,
                body,
                hasBody,
                jsonPaths: [],
                bodyContains: [],
                expectedHeaders: {},
                hadSecretStripped
              });
              i = closeP;
              continue;
            }
          }
        }
      } else if (next?.kind === "punct" && next.value === "(") {
        const closeP = matchingParen[i + 1];
        if (closeP > i + 1 && closeP < endIdx) {
          const args = splitTopLevelArgs(ctx, i + 2, closeP);
          const cfgVal = args.length >= 1 ? evalJsExpr(ctx, args[0].start, args[0].end, bindings) : ({ ok: false } as const);
          if (cfgVal.ok && isPlainRecord(cfgVal.value) && typeof cfgVal.value.url === "string") {
            const rawMethod = typeof cfgVal.value.method === "string" ? cfgVal.value.method.trim().toUpperCase() : "GET";
            const method = VALID_HTTP_METHODS.has(rawMethod) ? rawMethod : "GET";
            const headersRes = isPlainRecord(cfgVal.value.headers)
              ? sanitizeHeadersObject(cfgVal.value.headers)
              : { headers: {}, stripped: false };
            const queryRes = isPlainRecord(cfgVal.value.params)
              ? sanitizeQueryRecord(cfgVal.value.params)
              : { query: {}, stripped: false };
            registerCall({
              kind: "http",
              line: tok.line,
              responseVar: findAssignedVarBefore(tokens, i, startIdx),
              bodyVars: new Set<string>(),
              textVars: new Set<string>(),
              method,
              rawUrl: cfgVal.value.url,
              query: queryRes.query,
              headers: headersRes.headers,
              body: cfgVal.value.data,
              hasBody: cfgVal.value.data !== undefined,
              jsonPaths: [],
              bodyContains: [],
              expectedHeaders: {},
              hadSecretStripped: headersRes.stripped || queryRes.stripped
            });
            i = closeP;
            continue;
          }
        }
      }
    }

    // 1d. CLI `execFileSync(cmd, args?, opts?)` / `spawnSync(cmd, args?, opts?)`
    if (tok.value === "execFileSync" || tok.value === "spawnSync") {
      const openP = skipOptionalTypeArgs(tokens, i + 1);
      if (openP < endIdx && tokens[openP].kind === "punct" && tokens[openP].value === "(") {
        const closeP = matchingParen[openP];
        if (closeP > openP && closeP < endIdx) {
          const args = splitTopLevelArgs(ctx, openP + 1, closeP);
          if (args.length >= 1) {
            const cmdIsExecPath = isProcessExecPathExpr(tokens, args[0].start, args[0].end);
            const cmdEval = cmdIsExecPath ? { ok: true as const, value: "node" } : evalJsExpr(ctx, args[0].start, args[0].end, bindings);
            const cmdStr = cmdEval.ok && typeof cmdEval.value === "string" ? cmdEval.value : null;

            let rawCliArgs: string[] | null = null;
            let stdin: string | undefined;
            if (args.length >= 2) {
              const arrEval = evalJsExpr(ctx, args[1].start, args[1].end, bindings);
              if (arrEval.ok && Array.isArray(arrEval.value)) {
                rawCliArgs = arrEval.value.map((x) => String(x));
              }
            } else {
              rawCliArgs = [];
            }

            if (args.length >= 3) {
              const optsEval = evalJsExpr(ctx, args[2].start, args[2].end, bindings);
              if (optsEval.ok && isPlainRecord(optsEval.value) && typeof optsEval.value.input === "string") {
                stdin = optsEval.value.input;
              }
            }

            if (rawCliArgs !== null) {
              const callStart = i > startIdx && tokens[i - 1].kind === "punct" && tokens[i - 1].value === "." ? i - 2 : i;
              const assigned = findAssignedVarBefore(tokens, callStart, startIdx);
              const isExecSync = tok.value === "execFileSync";
              const cliCall: MutableCliCall = {
                kind: "command",
                line: tok.line,
                resultVar: isExecSync ? undefined : assigned,
                stdoutVars: new Set<string>(isExecSync && assigned ? [assigned] : []),
                jsonVars: new Set<string>(),
                args: normalizeCliArgs(cmdStr, rawCliArgs, cmdIsExecPath),
                ...(stdin !== undefined ? { stdin } : {}),
                stdoutContains: [],
                stdoutNotContains: [],
                stdoutRegex: [],
                stderrContains: [],
                jsonPaths: [],
                isExecSync,
                expectsThrow: false
              };
              registerCall(cliCall);
              i = closeP;
              continue;
            }
          }
        }
      }
    }

    // 1e. Track derived variables: `const body = await res.json()`, `const text = await res.text()`, `const parsed = JSON.parse(res.stdout)`
    if ((tok.value === "const" || tok.value === "let" || tok.value === "var") && i + 3 < endIdx) {
      const varTok = tokens[i + 1];
      let eqIdx = i + 2;
      if (varTok.kind === "ident") {
        if (tokens[eqIdx]?.kind === "punct" && tokens[eqIdx].value === ":") {
          const typeLimit = Math.min(endIdx, eqIdx + 24);
          while (
            eqIdx < typeLimit &&
            !(tokens[eqIdx].kind === "op" && tokens[eqIdx].value === "=") &&
            !(tokens[eqIdx].kind === "punct" && tokens[eqIdx].value === ";")
          ) {
            eqIdx++;
          }
        }
        if (eqIdx < endIdx && tokens[eqIdx].kind === "op" && tokens[eqIdx].value === "=") {
          const rhsStart = eqIdx + 1;
          const rhsEnd = findJsStatementEnd(ctx, rhsStart, Math.min(endIdx, rhsStart + 32), 32);
          const mp = parseJsMemberPath(ctx, rhsStart, rhsEnd, bindings);
          if (mp) {
            const owner = findMatchingCallForVar(calls, mp.rootVar, callByVar);
            if (owner) {
              if (owner.kind === "http") {
                if (mp.isJsonCall || (mp.segments.length === 1 && (mp.segments[0] === "body" || mp.segments[0] === "data"))) {
                  owner.bodyVars.add(varTok.value);
                  callByVar.set(varTok.value, owner);
                } else if (mp.isTextCall || (mp.segments.length === 1 && mp.segments[0] === "text")) {
                  owner.textVars.add(varTok.value);
                  callByVar.set(varTok.value, owner);
                }
              } else {
                if (mp.isJsonCall) {
                  owner.jsonVars.add(varTok.value);
                  callByVar.set(varTok.value, owner);
                } else if (mp.segments.length === 1 && mp.segments[0] === "stdout") {
                  owner.stdoutVars.add(varTok.value);
                  callByVar.set(varTok.value, owner);
                }
              }
            }
          }
        }
      }
    }
  }

  if (calls.length === 0) return calls;

  // Pass 2: Extract assertions (`expect(...)`, `assert.*(...)`) and bind them to discovered calls
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i];
    if (tok.kind !== "ident") continue;

    // 2a. Jest / Vitest `expect(lhs)[.not].matcher(rhs)`
    if (tok.value === "expect" && !(i > startIdx && tokens[i - 1].kind === "punct" && tokens[i - 1].value === ".")) {
      const openP = i + 1;
      if (openP >= endIdx || tokens[openP].kind !== "punct" || tokens[openP].value !== "(") continue;
      const closeP = matchingParen[openP];
      if (closeP <= openP || closeP >= endIdx) continue;

      let cur = closeP + 1;
      let negated = false;
      if (cur + 1 < endIdx && tokens[cur].kind === "punct" && tokens[cur].value === "." && tokens[cur + 1].kind === "ident" && tokens[cur + 1].value === "not") {
        negated = true;
        cur += 2;
      }
      if (cur + 2 >= endIdx || tokens[cur].kind !== "punct" || tokens[cur].value !== "." || tokens[cur + 1].kind !== "ident") continue;
      const matcherName = tokens[cur + 1].value;
      const mOpen = skipOptionalTypeArgs(tokens, cur + 2);
      if (mOpen >= endIdx || tokens[mOpen].kind !== "punct" || tokens[mOpen].value !== "(") continue;
      const mClose = matchingParen[mOpen];
      if (mClose <= mOpen || mClose >= endIdx) continue;

      const lhsArgs = splitTopLevelArgs(ctx, openP + 1, closeP);
      const rhsArgs = splitTopLevelArgs(ctx, mOpen + 1, mClose);
      if (lhsArgs.length !== 1) continue;

      // Special case: `expect([200, 201]).toContain(res.status)`
      if (!negated && matcherName === "toContain" && rhsArgs.length === 1) {
        const lhsVal = evalJsExpr(ctx, lhsArgs[0].start, lhsArgs[0].end, bindings);
        const rhsPath = parseJsMemberPath(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
        if (lhsVal.ok && Array.isArray(lhsVal.value) && rhsPath) {
          const targetCall = findMatchingCallForVar(calls, rhsPath.rootVar, callByVar);
          if (targetCall?.kind === "http" && rhsPath.segments.length === 1 && (rhsPath.segments[0] === "status" || rhsPath.segments[0] === "statusCode")) {
            const codes = lhsVal.value.map(parseStatusNumber).filter((c): c is number => c !== null);
            if (codes.length > 0) targetCall.status = codes.length === 1 ? codes[0] : codes;
          } else if (targetCall?.kind === "command" && rhsPath.segments.length === 1 && (rhsPath.segments[0] === "status" || rhsPath.segments[0] === "exitCode")) {
            const codes = lhsVal.value.map(parseExitCodeNumber).filter((c): c is number => c !== null);
            if (codes.length > 0) targetCall.exitCode = codes.length === 1 ? codes[0] : codes;
          }
          i = mClose;
          continue;
        }
      }

      // Special case: `expect(() => execFileSync(...)).toThrow(...)`
      if (!negated && matcherName === "toThrow") {
        const lastCli = lastCliCall;
        if (lastCli) {
          lastCli.expectsThrow = true;
          if (rhsArgs.length >= 1) {
            const tok0 = tokens[rhsArgs[0].start];
            if (rhsArgs[0].end - rhsArgs[0].start === 1 && tok0.kind === "regex") {
              pushUniqueString(lastCli.stderrContains, tok0.value);
            } else {
              const v = evalJsExpr(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
              if (v.ok && typeof v.value === "string") pushUniqueString(lastCli.stderrContains, v.value);
            }
          }
        }
        i = mClose;
        continue;
      }

      const lhsPath = parseJsMemberPath(ctx, lhsArgs[0].start, lhsArgs[0].end, bindings);
      if (!lhsPath) {
        i = mClose;
        continue;
      }
      const targetCall = findMatchingCallForVar(calls, lhsPath.rootVar, callByVar);
      if (!targetCall) {
        i = mClose;
        continue;
      }

      if (negated) {
        if (matcherName === "toContain" && rhsArgs.length >= 1) {
          const rhsVal = evalJsExpr(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
          applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, "notContain");
        }
        i = mClose;
        continue;
      }

      if ((matcherName === "toBe" || matcherName === "toEqual" || matcherName === "toStrictEqual") && rhsArgs.length >= 1) {
        const rhsVal = evalJsExpr(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
        applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, matcherName === "toBe" ? "eq" : "deep");
      } else if (matcherName === "toMatchObject" && rhsArgs.length >= 1) {
        const rhsVal = evalJsExpr(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
        applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, "subset");
      } else if (matcherName === "toContain" && rhsArgs.length >= 1) {
        const rhsVal = evalJsExpr(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
        applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, "contain");
      } else if (matcherName === "toMatch" && rhsArgs.length >= 1) {
        const rTok = tokens[rhsArgs[0].start];
        if (rhsArgs[0].end - rhsArgs[0].start === 1 && rTok.kind === "regex") {
          applyEqualityAssertionToCall(targetCall, lhsPath, { ok: false }, "match", rTok.value);
        } else {
          const rhsVal = evalJsExpr(ctx, rhsArgs[0].start, rhsArgs[0].end, bindings);
          if (rhsVal.ok && typeof rhsVal.value === "string") {
            applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, "match", rhsVal.value);
          }
        }
      }
      i = mClose;
      continue;
    }

    // 2b. Node `assert.strictEqual / equal / deepStrictEqual / deepEqual / ok / match / throws` (or bare destructured imports)
    let assertMethod: string | null = null;
    let openP = -1;
    if (tok.value === "assert") {
      if (i + 2 < endIdx && tokens[i + 1].kind === "punct" && tokens[i + 1].value === "." && tokens[i + 2].kind === "ident") {
        assertMethod = tokens[i + 2].value;
        openP = skipOptionalTypeArgs(tokens, i + 3);
      } else if (i + 1 < endIdx && tokens[i + 1].kind === "punct" && tokens[i + 1].value === "(") {
        assertMethod = "ok";
        openP = i + 1;
      }
    } else if (
      (tok.value === "strictEqual" || tok.value === "deepStrictEqual" || tok.value === "deepEqual") &&
      !(i > startIdx && tokens[i - 1].kind === "punct" && tokens[i - 1].value === ".")
    ) {
      assertMethod = tok.value;
      openP = skipOptionalTypeArgs(tokens, i + 1);
    }

    if (assertMethod && openP >= 0 && openP < endIdx && tokens[openP].kind === "punct" && tokens[openP].value === "(") {
      const closeP = matchingParen[openP];
      if (closeP <= openP || closeP >= endIdx) continue;
      const args = splitTopLevelArgs(ctx, openP + 1, closeP);

      if ((assertMethod === "strictEqual" || assertMethod === "equal" || assertMethod === "deepStrictEqual" || assertMethod === "deepEqual") && args.length >= 2) {
        const mode = assertMethod === "deepStrictEqual" || assertMethod === "deepEqual" ? "deep" : "eq";
        const lhsPath = parseJsMemberPath(ctx, args[0].start, args[0].end, bindings);
        const rhsVal = evalJsExpr(ctx, args[1].start, args[1].end, bindings);
        if (lhsPath && rhsVal.ok) {
          const targetCall = findMatchingCallForVar(calls, lhsPath.rootVar, callByVar);
          if (targetCall) applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, mode);
        } else {
          // Support reversed order: `assert.strictEqual(200, res.status)`
          const rhsPath = parseJsMemberPath(ctx, args[1].start, args[1].end, bindings);
          const lhsVal = evalJsExpr(ctx, args[0].start, args[0].end, bindings);
          if (rhsPath && lhsVal.ok) {
            const targetCall = findMatchingCallForVar(calls, rhsPath.rootVar, callByVar);
            if (targetCall) applyEqualityAssertionToCall(targetCall, rhsPath, lhsVal, mode);
          }
        }
      } else if (assertMethod === "match" && args.length >= 2) {
        const lhsPath = parseJsMemberPath(ctx, args[0].start, args[0].end, bindings);
        const rTok = tokens[args[1].start];
        if (lhsPath && args[1].end - args[1].start === 1 && rTok.kind === "regex") {
          const targetCall = findMatchingCallForVar(calls, lhsPath.rootVar, callByVar);
          if (targetCall) applyEqualityAssertionToCall(targetCall, lhsPath, { ok: false }, "match", rTok.value);
        }
      } else if (assertMethod === "ok" && args.length >= 1) {
        handleJsAssertOkExpr(ctx, args[0].start, args[0].end, bindings, calls, callByVar);
      } else if (assertMethod === "throws") {
        const lastCli = lastCliCall;
        if (lastCli) {
          lastCli.expectsThrow = true;
          if (args.length >= 2) {
            const rTok = tokens[args[1].start];
            if (args[1].end - args[1].start === 1 && rTok.kind === "regex") {
              pushUniqueString(lastCli.stderrContains, rTok.value);
            }
          }
        }
      }

      i = closeP;
    }
  }

  return calls;
}

function handleJsAssertOkExpr(
  ctx: JsScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>,
  calls: readonly MutableCall[],
  callByVar?: ReadonlyMap<string, MutableCall>
): void {
  const { tokens, matchingParen, matchingBracket } = ctx;
  // Check for `.includes(...)` at top level: `text.includes("ok")`, `res.stdout.includes("ok")`, `[200, 201].includes(res.status)`
  let includesDot = -1;
  for (let i = startIdx; i < endIdx; i++) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && matchingParen[i] > i && matchingParen[i] < endIdx) {
        i = matchingParen[i];
        continue;
      }
      if (t.value === "[" && matchingBracket[i] > i && matchingBracket[i] < endIdx) {
        i = matchingBracket[i];
        continue;
      }
      if (
        t.value === "." &&
        i + 2 < endIdx &&
        tokens[i + 1].kind === "ident" &&
        tokens[i + 1].value === "includes" &&
        tokens[i + 2].kind === "punct" &&
        tokens[i + 2].value === "("
      ) {
        includesDot = i;
        break;
      }
    }
  }

  if (includesDot > startIdx) {
    const openP = includesDot + 2;
    const closeP = matchingParen[openP];
    if (closeP > openP && closeP < endIdx) {
      const argSlice = splitTopLevelArgs(ctx, openP + 1, closeP);
      if (argSlice.length === 1) {
        const negated = tokens[startIdx].kind === "op" && tokens[startIdx].value === "!";
        const recvStart = negated ? startIdx + 1 : startIdx;
        // Case A: `[200, 201].includes(res.status)`
        const recvVal = evalJsExpr(ctx, recvStart, includesDot, bindings);
        const argPath = parseJsMemberPath(ctx, argSlice[0].start, argSlice[0].end, bindings);
        if (!negated && recvVal.ok && Array.isArray(recvVal.value) && argPath) {
          const targetCall = findMatchingCallForVar(calls, argPath.rootVar, callByVar);
          if (targetCall?.kind === "http" && argPath.segments.length === 1 && (argPath.segments[0] === "status" || argPath.segments[0] === "statusCode")) {
            const codes = recvVal.value.map(parseStatusNumber).filter((c): c is number => c !== null);
            if (codes.length > 0) targetCall.status = codes.length === 1 ? codes[0] : codes;
          }
          return;
        }
        // Case B: `res.stdout.includes("ok")` or `text.includes("ok")`
        const recvPath = parseJsMemberPath(ctx, recvStart, includesDot, bindings);
        const argVal = evalJsExpr(ctx, argSlice[0].start, argSlice[0].end, bindings);
        if (recvPath && argVal.ok && typeof argVal.value === "string") {
          const targetCall = findMatchingCallForVar(calls, recvPath.rootVar, callByVar);
          if (targetCall) {
            applyEqualityAssertionToCall(targetCall, recvPath, argVal, negated ? "notContain" : "contain");
          }
          return;
        }
      }
    }
  }

  // Check for top-level `===` / `==`
  for (let i = startIdx; i < endIdx; i++) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && matchingParen[i] > i && matchingParen[i] < endIdx) {
        i = matchingParen[i];
        continue;
      }
      if (t.value === "[" && matchingBracket[i] > i && matchingBracket[i] < endIdx) {
        i = matchingBracket[i];
        continue;
      }
    }
    if (t.kind === "op" && (t.value === "===" || t.value === "==")) {
      const lhsPath = parseJsMemberPath(ctx, startIdx, i, bindings);
      const rhsVal = evalJsExpr(ctx, i + 1, endIdx, bindings);
      if (lhsPath && rhsVal.ok) {
        const targetCall = findMatchingCallForVar(calls, lhsPath.rootVar, callByVar);
        if (targetCall) applyEqualityAssertionToCall(targetCall, lhsPath, rhsVal, "eq");
      }
      return;
    }
  }

  // Plain `assert.ok(res.ok)`
  const plainPath = parseJsMemberPath(ctx, startIdx, endIdx, bindings);
  if (plainPath && plainPath.segments.length === 1 && plainPath.segments[0] === "ok") {
    const targetCall = findMatchingCallForVar(calls, plainPath.rootVar, callByVar);
    if (targetCall?.kind === "http" && targetCall.status === undefined) {
      targetCall.status = 200;
    }
  }
}

function findJsCallbackBody(
  ctx: JsScanContext,
  argStart: number,
  argEnd: number
): { bodyStart: number; bodyEnd: number } | null {
  const { tokens, matchingParen, matchingBrace } = ctx;
  for (let i = argStart; i < argEnd; i++) {
    const t = tokens[i];
    if (t.kind === "op" && t.value === "=>") {
      const next = i + 1;
      if (next >= argEnd) return null;
      if (tokens[next].kind === "punct" && tokens[next].value === "{") {
        const close = matchingBrace[next];
        if (close > next && close < argEnd) return { bodyStart: next + 1, bodyEnd: close };
        return null;
      }
      return { bodyStart: next, bodyEnd: argEnd };
    }
    if (t.kind === "ident" && t.value === "function") {
      let cur = i + 1;
      if (cur < argEnd && tokens[cur].kind === "ident") cur++;
      if (cur < argEnd && tokens[cur].kind === "punct" && tokens[cur].value === "(") {
        const closeP = matchingParen[cur];
        if (closeP > cur && closeP < argEnd) {
          cur = closeP + 1;
          // Skip optional TS return type `: Promise<void>` (bounded)
          const retLimit = Math.min(argEnd, cur + 32);
          while (cur < retLimit && !(tokens[cur].kind === "punct" && tokens[cur].value === "{")) cur++;
          if (cur < argEnd && tokens[cur].kind === "punct" && tokens[cur].value === "{") {
            const closeB = matchingBrace[cur];
            if (closeB > cur && closeB < argEnd) return { bodyStart: cur + 1, bodyEnd: closeB };
          }
        }
      }
      return null;
    }
    if (t.kind === "punct" && t.value === "(" && matchingParen[i] > i && matchingParen[i] < argEnd) {
      i = matchingParen[i];
    }
  }
  return null;
}

function parseJsTestSuite(
  tokens: readonly JsToken[],
  filePath: string,
  framework: TestFramework,
  options: { baseUrl?: string; maxInvariants: number }
): ParsedTestFile {
  const ctx: JsScanContext = {
    tokens,
    matchingParen: computeMatchingClosers(tokens, "(", ")"),
    matchingBrace: computeMatchingClosers(tokens, "{", "}"),
    matchingBracket: computeMatchingClosers(tokens, "[", "]")
  };

  const cases: ImportedTestCase[] = [];
  const warnings: string[] = [];
  const usedIds = new Set<string>();
  const idCounters = new Map<string, number>();
  let skippedTests = 0;
  let capped = false;

  const scanRange = (
    startIdx: number,
    endIdx: number,
    suiteStack: readonly string[],
    parentBindings: ReadonlyMap<string, StaticValue>,
    depth: number
  ): void => {
    if (depth > MAX_SUITE_NESTING_DEPTH || capped) return;
    const scopeBindings = collectJsScopeBindings(ctx, startIdx, endIdx, parentBindings);

    for (let i = startIdx; i < endIdx; i++) {
      if (cases.length >= options.maxInvariants) {
        if (!capped) {
          capped = true;
          warnings.push(`Reached max invariant cap (${options.maxInvariants}) while parsing ${sanitizeSingleLine(filePath)}.`);
        }
        return;
      }

      const tok = tokens[i];
      if (tok.kind === "punct" && tok.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < endIdx) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (tok.kind !== "ident") continue;

      const prev = i > startIdx ? tokens[i - 1] : undefined;
      const isDotSubtest =
        prev?.kind === "punct" &&
        prev.value === "." &&
        i >= startIdx + 2 &&
        tokens[i - 2].kind === "ident" &&
        (tokens[i - 2].value === "t" || tokens[i - 2].value === "ctx") &&
        tok.value === "test";

      if (prev?.kind === "punct" && prev.value === "." && !isDotSubtest) continue;

      let callKind: "describe" | "test" | null = null;
      let isSkipped = false;
      let openP = -1;

      if (tok.value === "describe" || tok.value === "suite") {
        callKind = "describe";
      } else if (tok.value === "xdescribe" || tok.value === "fdescribe") {
        callKind = "describe";
        isSkipped = tok.value === "xdescribe";
      } else if (tok.value === "test" || tok.value === "it") {
        callKind = "test";
      } else if (tok.value === "xit" || tok.value === "xtest" || tok.value === "fit") {
        callKind = "test";
        isSkipped = tok.value === "xit" || tok.value === "xtest";
      }

      if (!callKind) continue;

      let cur = i + 1;
      // Handle `.only`, `.skip`, `.todo`, `.concurrent`, `.sequential`
      while (cur + 1 < endIdx && tokens[cur].kind === "punct" && tokens[cur].value === "." && tokens[cur + 1].kind === "ident") {
        const mod = tokens[cur + 1].value;
        if (mod === "skip" || mod === "todo") {
          isSkipped = true;
        } else if (mod !== "only" && mod !== "concurrent" && mod !== "sequential") {
          callKind = null;
          break;
        }
        cur += 2;
      }
      if (!callKind) continue;

      openP = skipOptionalTypeArgs(tokens, cur);
      if (openP >= endIdx || tokens[openP].kind !== "punct" || tokens[openP].value !== "(") continue;
      const closeP = ctx.matchingParen[openP];
      if (closeP <= openP || closeP >= endIdx) continue;

      const args = splitTopLevelArgs(ctx, openP + 1, closeP);
      if (args.length < 1) {
        i = closeP;
        continue;
      }
      const titleEval = evalJsExpr(ctx, args[0].start, args[0].end, scopeBindings);
      if (!titleEval.ok || typeof titleEval.value !== "string" || !titleEval.value.trim()) {
        i = closeP;
        continue;
      }
      const title = titleEval.value.trim();

      if (isSkipped) {
        skippedTests++;
        i = closeP;
        continue;
      }

      // Callback is usually arg 1, or arg 2 if arg 1 is `{ timeout: ... }` options (node:test)
      let cbBody: { bodyStart: number; bodyEnd: number } | null = null;
      for (let a = args.length - 1; a >= 1; a--) {
        cbBody = findJsCallbackBody(ctx, args[a].start, args[a].end);
        if (cbBody) break;
      }
      if (!cbBody) {
        i = closeP;
        continue;
      }

      if (callKind === "describe") {
        scanRange(cbBody.bodyStart, cbBody.bodyEnd, [...suiteStack, title], scopeBindings, depth + 1);
      } else {
        const calls = analyzeJsTestBlock(ctx, cbBody.bodyStart, cbBody.bodyEnd, scopeBindings);
        if (calls.length > 0) {
          const produced = finalizeCallsToCases(calls, {
            title,
            suite: suiteStack.length > 0 ? suiteStack.join(" / ") : undefined,
            file: filePath,
            line: tok.line,
            framework,
            baseUrl: options.baseUrl,
            usedIds,
            idCounters
          });
          if (produced.length > 0) {
            for (const c of produced) {
              if (cases.length >= options.maxInvariants) break;
              cases.push(c);
            }
          } else {
            skippedTests++;
          }
        } else {
          // Check for nested `t.test("subtest", ...)` inside `node:test`
          const beforeLen = cases.length;
          scanRange(cbBody.bodyStart, cbBody.bodyEnd, [...suiteStack, title], scopeBindings, depth + 1);
          if (cases.length === beforeLen) {
            skippedTests++;
          }
        }
      }

      i = closeP;
    }
  };

  scanRange(0, tokens.length, [], new Map<string, StaticValue>(), 0);

  return {
    file: filePath,
    framework,
    cases,
    warnings,
    skippedTests
  };
}

// ============================================================================
// Python (pytest) O(N) Static Parser
// ============================================================================

interface PyScanContext {
  tokens: readonly PyToken[];
  matchingParen: Int32Array;
  matchingBrace: Int32Array;
  matchingBracket: Int32Array;
}

interface PyStatement {
  start: number;
  end: number;
  line: number;
  indent: number;
}

function splitPythonStatements(ctx: PyScanContext): PyStatement[] {
  const { tokens } = ctx;
  const stmts: PyStatement[] = [];
  if (tokens.length === 0) return stmts;

  let depth = 0;
  let stmtStart = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (i > stmtStart && depth === 0 && tok.line > tokens[i - 1].line) {
      stmts.push({
        start: stmtStart,
        end: i,
        line: tokens[stmtStart].line,
        indent: tokens[stmtStart].col
      });
      stmtStart = i;
    }
    if (tok.kind === "punct") {
      if (tok.value === "(" || tok.value === "[" || tok.value === "{") depth++;
      else if (tok.value === ")" || tok.value === "]" || tok.value === "}") depth = Math.max(0, depth - 1);
    }
  }
  if (stmtStart < tokens.length) {
    stmts.push({
      start: stmtStart,
      end: tokens.length,
      line: tokens[stmtStart].line,
      indent: tokens[stmtStart].col
    });
  }
  return stmts;
}

function splitPyTopLevelArgs(
  ctx: PyScanContext,
  startIdx: number,
  endIdx: number
): Array<{ start: number; end: number }> {
  const args: Array<{ start: number; end: number }> = [];
  let argStart = startIdx;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = ctx.tokens[i];
    if (tok.kind === "punct") {
      if (tok.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < endIdx) {
        i = ctx.matchingParen[i];
        continue;
      }
      if (tok.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < endIdx) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (tok.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < endIdx) {
        i = ctx.matchingBracket[i];
        continue;
      }
      if (tok.value === ",") {
        if (i > argStart) args.push({ start: argStart, end: i });
        argStart = i + 1;
      }
    }
  }
  if (endIdx > argStart) args.push({ start: argStart, end: endIdx });
  return args;
}

function advanceToNextPyComma(ctx: PyScanContext, startIdx: number, endIdx: number): number {
  for (let i = startIdx; i < endIdx; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < endIdx) {
        i = ctx.matchingParen[i];
        continue;
      }
      if (t.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < endIdx) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (t.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < endIdx) {
        i = ctx.matchingBracket[i];
        continue;
      }
      if (t.value === ",") return i;
    }
  }
  return endIdx;
}

function evalPyExpr(
  ctx: PyScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>,
  depth = 0
): StaticValue {
  if (depth > MAX_LITERAL_DEPTH) return { ok: false };
  let s = startIdx;
  let e = endIdx;
  while (s < e && ctx.tokens[s].kind === "ident" && ctx.tokens[s].value === "await") s++;
  if (s >= e) return { ok: false };

  // Tuple `(a, b)` vs single parenthesized expr `(a)`
  if (ctx.tokens[s].kind === "punct" && ctx.tokens[s].value === "(" && ctx.matchingParen[s] === e - 1) {
    const tupleArgs = splitPyTopLevelArgs(ctx, s + 1, e - 1);
    if (tupleArgs.length === 1 && !(e - 2 >= s + 1 && ctx.tokens[e - 2].kind === "punct" && ctx.tokens[e - 2].value === ",")) {
      return evalPyExpr(ctx, tupleArgs[0].start, tupleArgs[0].end, bindings, depth + 1);
    }
    const items: unknown[] = [];
    for (let idx = 0; idx < Math.min(tupleArgs.length, MAX_LITERAL_ENTRIES); idx++) {
      const v = evalPyExpr(ctx, tupleArgs[idx].start, tupleArgs[idx].end, bindings, depth + 1);
      if (!v.ok) return { ok: false };
      items.push(v.value);
    }
    return { ok: true, value: items };
  }

  // Implicit adjacent string concatenation: `"a" "b"`
  if (e - s >= 2) {
    let allStrings = true;
    let concat = "";
    for (let i = s; i < e; i++) {
      const t = ctx.tokens[i];
      if (t.kind === "string") concat += t.value;
      else if (t.kind === "fstring" && t.parts) concat += resolveTemplateParts(t.parts, bindings);
      else {
        allStrings = false;
        break;
      }
    }
    if (allStrings) return { ok: true, value: concat };
  }

  // Top-level `+` string concatenation
  const plusPositions: number[] = [];
  for (let i = s; i < e; i++) {
    const t = ctx.tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && ctx.matchingParen[i] > i && ctx.matchingParen[i] < e) {
        i = ctx.matchingParen[i];
        continue;
      }
      if (t.value === "{" && ctx.matchingBrace[i] > i && ctx.matchingBrace[i] < e) {
        i = ctx.matchingBrace[i];
        continue;
      }
      if (t.value === "[" && ctx.matchingBracket[i] > i && ctx.matchingBracket[i] < e) {
        i = ctx.matchingBracket[i];
        continue;
      }
    } else if (t.kind === "op" && t.value === "+" && i > s) {
      plusPositions.push(i);
      if (plusPositions.length > 16) return { ok: false };
    }
  }
  if (plusPositions.length > 0) {
    let acc = "";
    let segStart = s;
    const cuts = [...plusPositions, e];
    let anyString = false;
    for (let c = 0; c < cuts.length; c++) {
      const segEnd = cuts[c];
      const partVal = evalPyExpr(ctx, segStart, segEnd, bindings, depth + 1);
      if (partVal.ok && (typeof partVal.value === "string" || typeof partVal.value === "number")) {
        if (typeof partVal.value === "string") anyString = true;
        acc += String(partVal.value);
      } else if (c === 0 && segEnd - segStart === 1 && ctx.tokens[segStart].kind === "ident") {
        // Leading BASE_URL + "/path"
      } else {
        return { ok: false };
      }
      segStart = segEnd + 1;
    }
    if (anyString) return { ok: true, value: acc };
    return { ok: false };
  }

  const first = ctx.tokens[s];

  if (e - s === 1) {
    if (first.kind === "string") return { ok: true, value: first.value };
    if (first.kind === "fstring" && first.parts) {
      return { ok: true, value: resolveTemplateParts(first.parts, bindings) };
    }
    if (first.kind === "number") {
      const n = Number(first.value.replace(/_/g, ""));
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
    }
    if (first.kind === "ident") {
      if (first.value === "True") return { ok: true, value: true };
      if (first.value === "False") return { ok: true, value: false };
      if (first.value === "None") return { ok: true, value: null };
      const bound = bindings.get(first.value);
      if (bound) return bound;
      return { ok: false };
    }
    return { ok: false };
  }

  if (e - s === 2 && first.kind === "op" && (first.value === "-" || first.value === "+") && ctx.tokens[s + 1].kind === "number") {
    const n = Number(ctx.tokens[s + 1].value.replace(/_/g, ""));
    if (!Number.isFinite(n)) return { ok: false };
    return { ok: true, value: first.value === "-" ? -n : n };
  }

  // `sys.executable`
  if (
    e - s === 3 &&
    first.kind === "ident" &&
    first.value === "sys" &&
    ctx.tokens[s + 1].kind === "punct" &&
    ctx.tokens[s + 1].value === "." &&
    ctx.tokens[s + 2].kind === "ident" &&
    ctx.tokens[s + 2].value === "executable"
  ) {
    return { ok: true, value: "python3" };
  }

  // Python dict `{ "k": v }`
  if (first.kind === "punct" && first.value === "{" && ctx.matchingBrace[s] === e - 1) {
    const obj: Record<string, unknown> = {};
    let entries = 0;
    let i = s + 1;
    const close = e - 1;
    while (i < close && entries < MAX_LITERAL_ENTRIES) {
      if (ctx.tokens[i].kind === "punct" && ctx.tokens[i].value === ",") {
        i++;
        continue;
      }
      const keyTok = ctx.tokens[i];
      if ((keyTok.kind === "string" || keyTok.kind === "number") && i + 2 <= close && ctx.tokens[i + 1].kind === "punct" && ctx.tokens[i + 1].value === ":") {
        const key = keyTok.value;
        const valStart = i + 2;
        const valEnd = advanceToNextPyComma(ctx, valStart, close);
        const cleanKey = stripTerminalEscapes(key).trim();
        if (cleanKey && !isForbiddenObjectKey(key) && !isForbiddenObjectKey(cleanKey)) {
          const val = evalPyExpr(ctx, valStart, valEnd, bindings, depth + 1);
          if (val.ok) {
            defineOwn(obj, key, val.value);
            entries++;
          }
        }
        i = valEnd + 1;
      } else {
        i = advanceToNextPyComma(ctx, i, close) + 1;
      }
    }
    return { ok: true, value: obj };
  }

  // Python list `[ ... ]`
  if (first.kind === "punct" && first.value === "[" && ctx.matchingBracket[s] === e - 1) {
    const arr: unknown[] = [];
    const items = splitPyTopLevelArgs(ctx, s + 1, e - 1);
    const limit = Math.min(items.length, MAX_LITERAL_ENTRIES);
    for (let idx = 0; idx < limit; idx++) {
      const item = items[idx];
      const val = evalPyExpr(ctx, item.start, item.end, bindings, depth + 1);
      if (val.ok) {
        arr.push(val.value);
      } else if (idx <= 1 && item.end - item.start === 1 && ctx.tokens[item.start].kind === "ident") {
        arr.push("__SCRIPT_PATH__");
      } else {
        return { ok: false };
      }
    }
    return { ok: true, value: arr };
  }

  return { ok: false };
}

interface PyMemberPath {
  rootVar: string;
  segments: Array<string | number>;
  isJsonCall: boolean;
  isStripped: boolean;
}

function parsePyMemberPath(
  ctx: PyScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>
): PyMemberPath | null {
  let s = startIdx;
  let e = endIdx;
  while (
    s + 1 < e &&
    ctx.tokens[s].kind === "punct" &&
    ctx.tokens[s].value === "(" &&
    ctx.matchingParen[s] === e - 1
  ) {
    s++;
    e--;
  }
  if (s >= e) return null;

  // `json.loads(result.stdout)[...]`
  if (
    s + 4 < e &&
    ctx.tokens[s].kind === "ident" &&
    ctx.tokens[s].value === "json" &&
    ctx.tokens[s + 1].kind === "punct" &&
    ctx.tokens[s + 1].value === "." &&
    ctx.tokens[s + 2].kind === "ident" &&
    ctx.tokens[s + 2].value === "loads" &&
    ctx.tokens[s + 3].kind === "punct" &&
    ctx.tokens[s + 3].value === "("
  ) {
    const closeP = ctx.matchingParen[s + 3];
    if (closeP > s + 3 && closeP < e) {
      const inner = parsePyMemberPath(ctx, s + 4, closeP, bindings);
      if (inner) {
        const trailing = parsePyTrailingSegments(ctx, closeP + 1, e, bindings);
        if (!trailing) return null;
        return {
          rootVar: inner.rootVar,
          segments: [...inner.segments, ...trailing.segments],
          isJsonCall: true,
          isStripped: inner.isStripped || trailing.isStripped
        };
      }
    }
  }

  if (ctx.tokens[s].kind !== "ident") return null;
  const rootVar = ctx.tokens[s].value;
  const trailing = parsePyTrailingSegments(ctx, s + 1, e, bindings);
  if (!trailing) return null;
  return {
    rootVar,
    segments: trailing.segments,
    isJsonCall: trailing.isJsonCall,
    isStripped: trailing.isStripped
  };
}

function parsePyTrailingSegments(
  ctx: PyScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>
): { segments: Array<string | number>; isJsonCall: boolean; isStripped: boolean } | null {
  const { tokens, matchingParen, matchingBracket } = ctx;
  const segments: Array<string | number> = [];
  let isJsonCall = false;
  let isStripped = false;
  let i = startIdx;

  while (i < endIdx) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.value === "." && i + 1 < endIdx && tokens[i + 1].kind === "ident") {
      const prop = tokens[i + 1].value;
      const after = i + 2;
      if (after < endIdx && tokens[after].kind === "punct" && tokens[after].value === "(") {
        const closeP = matchingParen[after];
        if (closeP <= after || closeP >= endIdx) return null;
        if (prop === "json") {
          isJsonCall = true;
        } else if (prop === "strip") {
          isStripped = true;
        } else if (prop === "get") {
          const getArgs = splitPyTopLevelArgs(ctx, after + 1, closeP);
          if (getArgs.length >= 1) {
            const k = evalPyExpr(ctx, getArgs[0].start, getArgs[0].end, bindings);
            if (k.ok && typeof k.value === "string") segments.push(k.value);
            else return null;
          } else {
            return null;
          }
        } else {
          return null;
        }
        i = closeP + 1;
        continue;
      }
      segments.push(prop);
      i += 2;
      continue;
    }
    if (tok.kind === "punct" && tok.value === "[") {
      const closeB = matchingBracket[i];
      if (closeB <= i || closeB >= endIdx) return null;
      const idxVal = evalPyExpr(ctx, i + 1, closeB, bindings);
      if (idxVal.ok && (typeof idxVal.value === "string" || typeof idxVal.value === "number")) {
        segments.push(idxVal.value);
        i = closeB + 1;
        continue;
      }
      return null;
    }
    return null;
  }

  return { segments, isJsonCall, isStripped };
}

function normalizePySubprocessArgs(rawArgs: readonly string[]): string[] {
  if (rawArgs.length === 0) return [];
  const args = rawArgs.slice();
  const first = args[0];
  // If first element starts with `-`, keep as-is (synthetic flags-only invocation)
  if (first.startsWith("-")) {
    return scrubCliArgsList(args);
  }
  const firstBase = path.posix.basename(first.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
  const isInterp = CLI_INTERPRETERS.has(firstBase);
  // Strip executable at argv[0]
  args.shift();
  if (isInterp) {
    if (args.length >= 2 && args[0] === "-m" && !args[1].startsWith("-")) {
      args.splice(0, 2);
    } else if (args.length >= 1 && (args[0] === "__SCRIPT_PATH__" || SCRIPT_FILE_EXT_RE.test(args[0]) || args[0].includes("/") || args[0].includes("\\"))) {
      args.shift();
    }
  }
  return scrubCliArgsList(args);
}

function analyzePyTestBody(
  ctx: PyScanContext,
  stmts: readonly PyStatement[],
  parentBindings: ReadonlyMap<string, StaticValue>
): MutableCall[] {
  const { tokens, matchingParen } = ctx;
  const bindings = new Map<string, StaticValue>(parentBindings);
  const calls: MutableCall[] = [];
  const callByVar = new Map<string, MutableCall>();

  const registerPyCall = (call: MutableCall): void => {
    if (calls.length >= MAX_CALLS_PER_TEST) return;
    calls.push(call);
    if (call.kind === "http") {
      if (call.responseVar) callByVar.set(call.responseVar, call);
    } else {
      if (call.resultVar) callByVar.set(call.resultVar, call);
      for (const v of call.stdoutVars) callByVar.set(v, call);
    }
  };

  for (const stmt of stmts) {
    const { start, end, line } = stmt;
    if (start >= end) continue;

    // 1. Assignment `var = expr`
    let rhsStart = start;
    let assignedVar: string | undefined;
    if (
      start + 2 < end &&
      tokens[start].kind === "ident" &&
      tokens[start].value !== "assert" &&
      tokens[start].value !== "return" &&
      tokens[start + 1].kind === "op" &&
      tokens[start + 1].value === "="
    ) {
      assignedVar = tokens[start].value;
      rhsStart = start + 2;
    }

    // 2. Check for HTTP calls: `requests.get(...)`, `httpx.post(...)`, `client.get(...)`, `self.client.post(...)`
    let callDetected = false;
    let scanIdx = rhsStart;
    if (scanIdx < end && tokens[scanIdx].kind === "ident" && tokens[scanIdx].value === "await") scanIdx++;
    if (
      scanIdx + 2 < end &&
      tokens[scanIdx].kind === "ident" &&
      tokens[scanIdx].value === "self" &&
      tokens[scanIdx + 1].kind === "punct" &&
      tokens[scanIdx + 1].value === "."
    ) {
      scanIdx += 2;
    }

    if (
      scanIdx + 3 < end &&
      tokens[scanIdx].kind === "ident" &&
      PY_HTTP_RECEIVERS.has(tokens[scanIdx].value.toLowerCase()) &&
      tokens[scanIdx + 1].kind === "punct" &&
      tokens[scanIdx + 1].value === "." &&
      tokens[scanIdx + 2].kind === "ident" &&
      tokens[scanIdx + 3].kind === "punct" &&
      tokens[scanIdx + 3].value === "("
    ) {
      const mLower = tokens[scanIdx + 2].value.toLowerCase();
      const closeP = matchingParen[scanIdx + 3];
      const directMethod = HTTP_METHOD_NAME_MAP.get(mLower);
      if ((directMethod || mLower === "request") && closeP > scanIdx + 3 && closeP < end) {
        const args = splitPyTopLevelArgs(ctx, scanIdx + 4, closeP);
        let method = directMethod ?? "GET";
        let rawUrl = "";
        let headers: Record<string, string> = {};
        const query: Record<string, string | number | boolean> = {};
        let body: unknown = undefined;
        let hasBody = false;
        let hadSecretStripped = false;
        let positionalIdx = 0;

        for (const arg of args) {
          // Check keyword arg `key=value`
          if (
            arg.start + 2 <= arg.end &&
            tokens[arg.start].kind === "ident" &&
            tokens[arg.start + 1].kind === "op" &&
            tokens[arg.start + 1].value === "="
          ) {
            const kw = tokens[arg.start].value;
            const val = evalPyExpr(ctx, arg.start + 2, arg.end, bindings);
            if (!val.ok) continue;
            if (kw === "url" && typeof val.value === "string") rawUrl = val.value;
            else if (kw === "method" && typeof val.value === "string" && VALID_HTTP_METHODS.has(val.value.toUpperCase())) {
              method = val.value.toUpperCase();
            } else if (kw === "headers" && isPlainRecord(val.value)) {
              const sh = sanitizeHeadersObject(val.value);
              headers = sh.headers;
              if (sh.stripped) hadSecretStripped = true;
            } else if (kw === "params" && isPlainRecord(val.value)) {
              const sq = sanitizeQueryRecord(val.value);
              Object.assign(query, sq.query);
              if (sq.stripped) hadSecretStripped = true;
            } else if ((kw === "json" || kw === "data") && val.value !== undefined) {
              hasBody = true;
              body = val.value;
            } else if (kw === "auth") {
              hadSecretStripped = true;
            }
          } else {
            const val = evalPyExpr(ctx, arg.start, arg.end, bindings);
            if (mLower === "request") {
              if (positionalIdx === 0 && val.ok && typeof val.value === "string" && VALID_HTTP_METHODS.has(val.value.toUpperCase())) {
                method = val.value.toUpperCase();
              } else if (positionalIdx === 1 && val.ok && typeof val.value === "string") {
                rawUrl = val.value;
              }
            } else if (positionalIdx === 0 && val.ok && typeof val.value === "string") {
              rawUrl = val.value;
            }
            positionalIdx++;
          }
        }

        if (rawUrl.trim()) {
          registerPyCall({
            kind: "http",
            line,
            responseVar: assignedVar,
            bodyVars: new Set<string>(),
            textVars: new Set<string>(),
            method,
            rawUrl,
            query,
            headers,
            body,
            hasBody,
            jsonPaths: [],
            bodyContains: [],
            expectedHeaders: {},
            hadSecretStripped
          });
          callDetected = true;
        }
      }
    }

    // 3. Check for CLI call: `subprocess.run([...], ...)` / `subprocess.check_output([...], ...)`
    if (
      !callDetected &&
      scanIdx + 3 < end &&
      tokens[scanIdx].kind === "ident" &&
      tokens[scanIdx].value === "subprocess" &&
      tokens[scanIdx + 1].kind === "punct" &&
      tokens[scanIdx + 1].value === "." &&
      tokens[scanIdx + 2].kind === "ident" &&
      (tokens[scanIdx + 2].value === "run" || tokens[scanIdx + 2].value === "check_output") &&
      tokens[scanIdx + 3].kind === "punct" &&
      tokens[scanIdx + 3].value === "("
    ) {
      const closeP = matchingParen[scanIdx + 3];
      if (closeP > scanIdx + 3 && closeP < end) {
        const args = splitPyTopLevelArgs(ctx, scanIdx + 4, closeP);
        let rawCmdList: string[] | null = null;
        let stdin: string | undefined;

        for (let aIdx = 0; aIdx < args.length; aIdx++) {
          const arg = args[aIdx];
          if (
            arg.start + 2 <= arg.end &&
            tokens[arg.start].kind === "ident" &&
            tokens[arg.start + 1].kind === "op" &&
            tokens[arg.start + 1].value === "="
          ) {
            const kw = tokens[arg.start].value;
            const val = evalPyExpr(ctx, arg.start + 2, arg.end, bindings);
            if (kw === "args" && val.ok && Array.isArray(val.value)) {
              rawCmdList = val.value.map((x) => String(x));
            } else if (kw === "input" && val.ok && typeof val.value === "string") {
              stdin = val.value;
            }
          } else if (aIdx === 0) {
            const val = evalPyExpr(ctx, arg.start, arg.end, bindings);
            if (val.ok && Array.isArray(val.value)) {
              rawCmdList = val.value.map((x) => String(x));
            }
          }
        }

        if (rawCmdList !== null) {
          const isCheckOutput = tokens[scanIdx + 2].value === "check_output";
          registerPyCall({
            kind: "command",
            line,
            resultVar: isCheckOutput ? undefined : assignedVar,
            stdoutVars: new Set<string>(isCheckOutput && assignedVar ? [assignedVar] : []),
            jsonVars: new Set<string>(),
            args: normalizePySubprocessArgs(rawCmdList),
            ...(stdin !== undefined ? { stdin } : {}),
            stdoutContains: [],
            stdoutNotContains: [],
            stdoutRegex: [],
            stderrContains: [],
            jsonPaths: [],
            isExecSync: isCheckOutput,
            expectsThrow: false
          });
          callDetected = true;
        }
      }
    }

    // 4. Derived bindings: `data = resp.json()`, `text = resp.text`, `parsed = json.loads(result.stdout)`, or literal constants
    if (!callDetected && assignedVar) {
      const mp = parsePyMemberPath(ctx, rhsStart, end, bindings);
      if (mp && calls.length > 0) {
        const owner = findMatchingCallForVar(calls, mp.rootVar, callByVar);
        if (owner?.kind === "http") {
          if (mp.isJsonCall) {
            owner.bodyVars.add(assignedVar);
            callByVar.set(assignedVar, owner);
          } else if (mp.segments.length === 1 && mp.segments[0] === "text") {
            owner.textVars.add(assignedVar);
            callByVar.set(assignedVar, owner);
          }
        } else if (owner?.kind === "command") {
          if (mp.isJsonCall) {
            owner.jsonVars.add(assignedVar);
            callByVar.set(assignedVar, owner);
          } else if (mp.segments.length === 1 && mp.segments[0] === "stdout") {
            owner.stdoutVars.add(assignedVar);
            callByVar.set(assignedVar, owner);
          }
        }
      }
      if (bindings.size < MAX_SCOPE_BINDINGS) {
        const lit = evalPyExpr(ctx, rhsStart, end, bindings);
        if (lit.ok) bindings.set(assignedVar, lit);
      }
      continue;
    }

    // 5. Python `assert <expr>` statements
    if (tokens[start].kind === "ident" && tokens[start].value === "assert" && calls.length > 0) {
      // Strip optional trailing `, "failure message"` at top level
      const exprStart = start + 1;
      const exprEnd = advanceToNextPyComma(ctx, exprStart, end);
      handlePyAssertExpr(ctx, exprStart, exprEnd, bindings, calls, callByVar);
      continue;
    }

    // 6. unittest-style `self.assertEqual(a, b)` / `self.assertIn(a, b)`
    if (
      start + 4 < end &&
      tokens[start].kind === "ident" &&
      tokens[start].value === "self" &&
      tokens[start + 1].kind === "punct" &&
      tokens[start + 1].value === "." &&
      tokens[start + 2].kind === "ident" &&
      tokens[start + 3].kind === "punct" &&
      tokens[start + 3].value === "(" &&
      calls.length > 0
    ) {
      const uMethod = tokens[start + 2].value;
      const closeP = matchingParen[start + 3];
      if (closeP > start + 3 && closeP < end) {
        const uArgs = splitPyTopLevelArgs(ctx, start + 4, closeP);
        if (uMethod === "assertEqual" && uArgs.length >= 2) {
          const lhsP = parsePyMemberPath(ctx, uArgs[0].start, uArgs[0].end, bindings);
          const rhsV = evalPyExpr(ctx, uArgs[1].start, uArgs[1].end, bindings);
          if (lhsP && rhsV.ok) applyPyEqualityAssertion(calls, lhsP, rhsV, callByVar);
        } else if (uMethod === "assertIn" && uArgs.length >= 2) {
          const needleV = evalPyExpr(ctx, uArgs[0].start, uArgs[0].end, bindings);
          const hayP = parsePyMemberPath(ctx, uArgs[1].start, uArgs[1].end, bindings);
          if (needleV.ok && typeof needleV.value === "string" && hayP) {
            applyPyContainsAssertion(calls, hayP, needleV.value, false, callByVar);
          }
        }
      }
    }
  }

  return calls;
}

function handlePyAssertExpr(
  ctx: PyScanContext,
  startIdx: number,
  endIdx: number,
  bindings: ReadonlyMap<string, StaticValue>,
  calls: readonly MutableCall[],
  callByVar?: ReadonlyMap<string, MutableCall>
): void {
  const { tokens, matchingParen, matchingBrace, matchingBracket } = ctx;

  // Scan top-level comparison operator: `==`, `is`, `in`, `not in`
  let opIdx = -1;
  let opKind: "==" | "is" | "in" | "not in" | null = null;
  let opLen = 1;

  for (let i = startIdx; i < endIdx; i++) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(" && matchingParen[i] > i && matchingParen[i] < endIdx) {
        i = matchingParen[i];
        continue;
      }
      if (t.value === "{" && matchingBrace[i] > i && matchingBrace[i] < endIdx) {
        i = matchingBrace[i];
        continue;
      }
      if (t.value === "[" && matchingBracket[i] > i && matchingBracket[i] < endIdx) {
        i = matchingBracket[i];
        continue;
      }
    }
    if (t.kind === "op" && t.value === "==") {
      opIdx = i;
      opKind = "==";
      opLen = 1;
      break;
    }
    if (t.kind === "ident" && t.value === "is") {
      if (i + 1 < endIdx && tokens[i + 1].kind === "ident" && tokens[i + 1].value === "not") {
        // Do not invert `is not` assertions
        return;
      }
      opIdx = i;
      opKind = "is";
      opLen = 1;
      break;
    }
    if (t.kind === "ident" && t.value === "not" && i + 1 < endIdx && tokens[i + 1].kind === "ident" && tokens[i + 1].value === "in") {
      opIdx = i;
      opKind = "not in";
      opLen = 2;
      break;
    }
    if (t.kind === "ident" && t.value === "in") {
      opIdx = i;
      opKind = "in";
      opLen = 1;
      break;
    }
  }

  if (opIdx <= startIdx || !opKind) return;

  const rhsStart = opIdx + opLen;
  if (rhsStart >= endIdx) return;

  if (opKind === "==" || opKind === "is") {
    const lhsPath = parsePyMemberPath(ctx, startIdx, opIdx, bindings);
    const rhsVal = evalPyExpr(ctx, rhsStart, endIdx, bindings);
    if (lhsPath && rhsVal.ok) {
      applyPyEqualityAssertion(calls, lhsPath, rhsVal, callByVar);
      return;
    }
    // Reversed order: `assert 200 == resp.status_code`
    const rhsPath = parsePyMemberPath(ctx, rhsStart, endIdx, bindings);
    const lhsVal = evalPyExpr(ctx, startIdx, opIdx, bindings);
    if (rhsPath && lhsVal.ok) {
      applyPyEqualityAssertion(calls, rhsPath, lhsVal, callByVar);
    }
    return;
  }

  if (opKind === "in" || opKind === "not in") {
    // Case A: `assert resp.status_code in (200, 201)` / `assert result.returncode in (0, 1)`
    if (opKind === "in") {
      const lhsPath = parsePyMemberPath(ctx, startIdx, opIdx, bindings);
      const rhsVal = evalPyExpr(ctx, rhsStart, endIdx, bindings);
      if (lhsPath && rhsVal.ok && Array.isArray(rhsVal.value)) {
        const target = findMatchingCallForVar(calls, lhsPath.rootVar, callByVar);
        if (target?.kind === "http" && lhsPath.segments.length === 1 && (lhsPath.segments[0] === "status_code" || lhsPath.segments[0] === "status")) {
          const codes = rhsVal.value.map(parseStatusNumber).filter((c): c is number => c !== null);
          if (codes.length > 0) target.status = codes.length === 1 ? codes[0] : codes;
          return;
        }
        if (target?.kind === "command" && lhsPath.segments.length === 1 && lhsPath.segments[0] === "returncode") {
          const codes = rhsVal.value.map(parseExitCodeNumber).filter((c): c is number => c !== null);
          if (codes.length > 0) target.exitCode = codes.length === 1 ? codes[0] : codes;
          return;
        }
      }
    }

    // Case B: `assert "ok" in resp.text` / `assert "usage" in result.stdout` / `assert "bad" not in result.stdout`
    const needleVal = evalPyExpr(ctx, startIdx, opIdx, bindings);
    const hayPath = parsePyMemberPath(ctx, rhsStart, endIdx, bindings);
    if (needleVal.ok && typeof needleVal.value === "string" && hayPath) {
      applyPyContainsAssertion(calls, hayPath, needleVal.value, opKind === "not in", callByVar);
    }
  }
}

function applyPyEqualityAssertion(
  calls: readonly MutableCall[],
  lhsPath: PyMemberPath,
  rhsVal: StaticValue,
  callByVar?: ReadonlyMap<string, MutableCall>
): void {
  if (!rhsVal.ok) return;
  const target = findMatchingCallForVar(calls, lhsPath.rootVar, callByVar);
  if (!target) return;

  if (target.kind === "http") {
    const isResp =
      target.responseVar === lhsPath.rootVar ||
      lhsPath.rootVar === "resp" ||
      lhsPath.rootVar === "response" ||
      lhsPath.rootVar === "res" ||
      lhsPath.rootVar === "r";

    if (isResp && lhsPath.segments.length === 1 && (lhsPath.segments[0] === "status_code" || lhsPath.segments[0] === "status")) {
      const code = parseStatusNumber(rhsVal.value);
      if (code !== null) target.status = code;
      return;
    }

    const isBodyRoot =
      target.bodyVars.has(lhsPath.rootVar) ||
      (isResp && lhsPath.isJsonCall) ||
      lhsPath.rootVar === "data" ||
      lhsPath.rootVar === "body" ||
      lhsPath.rootVar === "payload";

    if (isBodyRoot) {
      if (lhsPath.segments.length === 0) {
        if (isPlainRecord(rhsVal.value) || Array.isArray(rhsVal.value)) {
          target.jsonSubset = mergeJsonSubset(target.jsonSubset, rhsVal.value);
        }
      } else {
        const jp = formatJsonPath(lhsPath.segments);
        if (jp) {
          const scrubbed = scrubJsonPathTargetValue(lhsPath.segments, rhsVal.value);
          if (scrubbed !== undefined) {
            pushUniqueJsonPath(target.jsonPaths, {
              path: jp,
              equals: scrubbed
            });
          }
        }
      }
      return;
    }

    if (
      (target.textVars.has(lhsPath.rootVar) || (isResp && lhsPath.segments.length === 1 && lhsPath.segments[0] === "text")) &&
      typeof rhsVal.value === "string"
    ) {
      if (lhsPath.isStripped) pushUniqueString(target.bodyContains, rhsVal.value);
      else target.bodyExact = scrubString(rhsVal.value);
    }
    return;
  }

  // CLI assertions
  const isRes =
    target.resultVar === lhsPath.rootVar ||
    lhsPath.rootVar === "result" ||
    lhsPath.rootVar === "proc" ||
    lhsPath.rootVar === "res" ||
    lhsPath.rootVar === "completed";

  if (isRes && lhsPath.segments.length === 1 && lhsPath.segments[0] === "returncode") {
    const code = parseExitCodeNumber(rhsVal.value);
    if (code !== null) target.exitCode = code;
    return;
  }

  if (target.jsonVars.has(lhsPath.rootVar) || lhsPath.isJsonCall) {
    const jsonSegs = isRes && lhsPath.segments[0] === "stdout" ? lhsPath.segments.slice(1) : lhsPath.segments;
    if (jsonSegs.length === 0) {
      if (isPlainRecord(rhsVal.value) || Array.isArray(rhsVal.value)) {
        target.jsonSubset = mergeJsonSubset(target.jsonSubset, rhsVal.value);
      }
    } else {
      const jp = formatJsonPath(jsonSegs);
      if (jp) {
        const scrubbed = scrubJsonPathTargetValue(jsonSegs, rhsVal.value);
        if (scrubbed !== undefined) {
          pushUniqueJsonPath(target.jsonPaths, { path: jp, equals: scrubbed });
        }
      }
    }
    return;
  }

  if (
    (target.stdoutVars.has(lhsPath.rootVar) || (isRes && lhsPath.segments.length === 1 && lhsPath.segments[0] === "stdout")) &&
    typeof rhsVal.value === "string"
  ) {
    if (lhsPath.isStripped) pushUniqueString(target.stdoutContains, rhsVal.value);
    else target.stdoutExact = scrubString(rhsVal.value);
    return;
  }

  if (isRes && lhsPath.segments.length === 1 && lhsPath.segments[0] === "stderr" && typeof rhsVal.value === "string") {
    if (lhsPath.isStripped) pushUniqueString(target.stderrContains, rhsVal.value);
    else target.stderrExact = scrubString(rhsVal.value);
  }
}

function applyPyContainsAssertion(
  calls: readonly MutableCall[],
  hayPath: PyMemberPath,
  needle: string,
  negated: boolean,
  callByVar?: ReadonlyMap<string, MutableCall>
): void {
  const target = findMatchingCallForVar(calls, hayPath.rootVar, callByVar);
  if (!target) return;

  if (target.kind === "http") {
    if (negated) return;
    const isResp =
      target.responseVar === hayPath.rootVar ||
      hayPath.rootVar === "resp" ||
      hayPath.rootVar === "response" ||
      hayPath.rootVar === "res" ||
      hayPath.rootVar === "r";
    if (
      target.textVars.has(hayPath.rootVar) ||
      hayPath.rootVar === "text" ||
      (isResp && hayPath.segments.length === 1 && (hayPath.segments[0] === "text" || hayPath.segments[0] === "content"))
    ) {
      pushUniqueString(target.bodyContains, needle);
    }
    return;
  }

  const isRes =
    target.resultVar === hayPath.rootVar ||
    hayPath.rootVar === "result" ||
    hayPath.rootVar === "proc" ||
    hayPath.rootVar === "res";
  if (
    target.stdoutVars.has(hayPath.rootVar) ||
    hayPath.rootVar === "stdout" ||
    (isRes && hayPath.segments.length === 1 && hayPath.segments[0] === "stdout")
  ) {
    if (negated) pushUniqueString(target.stdoutNotContains, needle);
    else pushUniqueString(target.stdoutContains, needle);
  } else if (!negated && (hayPath.rootVar === "stderr" || (isRes && hayPath.segments.length === 1 && hayPath.segments[0] === "stderr"))) {
    pushUniqueString(target.stderrContains, needle);
  }
}

function isPySkipDecorator(tokens: readonly PyToken[], stmt: PyStatement): boolean {
  if (tokens[stmt.start].kind !== "punct" || tokens[stmt.start].value !== "@") return false;
  for (let i = stmt.start + 1; i < stmt.end; i++) {
    if (tokens[i].kind === "ident" && (tokens[i].value === "skip" || tokens[i].value === "skipif")) {
      return true;
    }
  }
  return false;
}

function parsePythonTestSuite(
  source: string,
  filePath: string,
  options: { baseUrl?: string; maxInvariants: number }
): ParsedTestFile {
  const tokens = tokenizePython(source);
  const ctx: PyScanContext = {
    tokens,
    matchingParen: computeMatchingClosers(tokens, "(", ")"),
    matchingBrace: computeMatchingClosers(tokens, "{", "}"),
    matchingBracket: computeMatchingClosers(tokens, "[", "]")
  };

  const stmts = splitPythonStatements(ctx);
  const moduleBindings = new Map<string, StaticValue>();
  const cases: ImportedTestCase[] = [];
  const warnings: string[] = [];
  const usedIds = new Set<string>();
  const idCounters = new Map<string, number>();
  let skippedTests = 0;

  let currentSuite: { name: string; indent: number } | null = null;
  let pendingSkip = false;
  let pendingSkipIndent = -1;

  for (let sIdx = 0; sIdx < stmts.length; sIdx++) {
    if (cases.length >= options.maxInvariants) {
      warnings.push(`Reached max invariant cap (${options.maxInvariants}) while parsing ${sanitizeSingleLine(filePath)}.`);
      break;
    }

    const stmt = stmts[sIdx];
    const first = tokens[stmt.start];

    if (currentSuite && stmt.indent <= currentSuite.indent) {
      currentSuite = null;
    }
    if (pendingSkip && stmt.indent !== pendingSkipIndent && first.value !== "@") {
      pendingSkip = false;
    }

    // Track decorators (`@pytest.mark.skip`, etc.)
    if (first.kind === "punct" && first.value === "@") {
      if (isPySkipDecorator(tokens, stmt)) {
        pendingSkip = true;
        pendingSkipIndent = stmt.indent;
      }
      continue;
    }

    // Module-level or class-level constant assignments
    if (
      (stmt.indent === 0 || (currentSuite && stmt.indent > currentSuite.indent)) &&
      stmt.start + 2 < stmt.end &&
      first.kind === "ident" &&
      tokens[stmt.start + 1].kind === "op" &&
      tokens[stmt.start + 1].value === "=" &&
      moduleBindings.size < MAX_SCOPE_BINDINGS
    ) {
      const val = evalPyExpr(ctx, stmt.start + 2, stmt.end, moduleBindings);
      if (val.ok) moduleBindings.set(first.value, val);
      continue;
    }

    // Class suite `class TestFoo:`
    if (
      first.kind === "ident" &&
      first.value === "class" &&
      stmt.start + 1 < stmt.end &&
      tokens[stmt.start + 1].kind === "ident"
    ) {
      currentSuite = { name: tokens[stmt.start + 1].value, indent: stmt.indent };
      pendingSkip = false;
      continue;
    }

    // Test function `[async] def test_foo(...):`
    let defIdx = stmt.start;
    if (tokens[defIdx].kind === "ident" && tokens[defIdx].value === "async") defIdx++;
    if (
      defIdx + 1 < stmt.end &&
      tokens[defIdx].kind === "ident" &&
      tokens[defIdx].value === "def" &&
      tokens[defIdx + 1].kind === "ident" &&
      tokens[defIdx + 1].value.startsWith("test_")
    ) {
      const fnName = tokens[defIdx + 1].value;
      const defIndent = stmt.indent;
      const bodyStmts: PyStatement[] = [];
      let nextIdx = sIdx + 1;
      while (nextIdx < stmts.length && stmts[nextIdx].indent > defIndent) {
        bodyStmts.push(stmts[nextIdx]);
        nextIdx++;
      }

      if (pendingSkip) {
        skippedTests++;
        pendingSkip = false;
        sIdx = nextIdx - 1;
        continue;
      }

      const calls = analyzePyTestBody(ctx, bodyStmts, moduleBindings);
      if (calls.length > 0) {
        const produced = finalizeCallsToCases(calls, {
          title: fnName,
          suite: currentSuite?.name,
          file: filePath,
          line: stmt.line,
          framework: "pytest",
          baseUrl: options.baseUrl,
          usedIds,
          idCounters
        });
        if (produced.length > 0) {
          for (const c of produced) {
            if (cases.length >= options.maxInvariants) break;
            cases.push(c);
          }
        } else {
          skippedTests++;
        }
      } else {
        skippedTests++;
      }

      sIdx = nextIdx - 1;
    }
  }

  return {
    file: filePath,
    framework: "pytest",
    cases,
    warnings,
    skippedTests
  };
}

/**
 * Statically parses a single test file's source text in strict O(N) time without
 * executing any untrusted code.
 */
export function parseTestSuiteText(
  source: string,
  filePath = "inline.test.ts",
  options: { baseUrl?: string; maxInvariants?: number } = {}
): ParsedTestFile {
  const safeOpts = safeReadImportOptions(options);
  const safeFile = sanitizeSingleLine(String(filePath || "inline.test.ts").replace(/\\/g, "/"), 260) || "inline.test.ts";
  const text = typeof source === "string" ? stripLeadingBom(source) : "";
  const maxInvariants = clampInt(safeOpts.maxInvariants, MAX_IMPORT_INVARIANTS, 1, MAX_IMPORT_INVARIANTS);
  const lowerFile = safeFile.toLowerCase();

  if (!text.trim()) {
    const framework = detectPythonFromText(text, lowerFile) ? "pytest" : "unknown";
    return { file: safeFile, framework, cases: [], warnings: [], skippedTests: 0 };
  }

  if (detectPythonFromText(text, lowerFile)) {
    return parsePythonTestSuite(text, safeFile, { baseUrl: safeOpts.baseUrl, maxInvariants });
  }

  const tokens = tokenizeJsTs(text);
  const framework = detectJsFrameworkFromTokens(tokens);
  return parseJsTestSuite(tokens, safeFile, framework, { baseUrl: safeOpts.baseUrl, maxInvariants });
}

// ============================================================================
// Safe Bounded Filesystem Scanner
// ============================================================================

function isMatchingTestFileName(baseName: string): boolean {
  return JS_TEST_FILE_RE.test(baseName) || PY_TEST_FILE_RE.test(baseName);
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function safeReadBoundedUtf8(filePath: string, maxBytes: number): { ok: true; text: string } | { ok: false; reason: "oversized" | "binary" | "unreadable"; size?: number } {
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let fd: number | null = null;
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return { ok: false, reason: "unreadable" };
    if (lstat.size > maxBytes) return { ok: false, reason: "oversized", size: lstat.size };
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: "unreadable" };
    if (stat.size > maxBytes) return { ok: false, reason: "oversized", size: stat.size };

    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) return { ok: false, reason: "oversized", size: bytesRead };

    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return { ok: false, reason: "binary" };

    let decoded: string;
    try {
      decoded = STRICT_UTF8_DECODER.decode(slice);
    } catch {
      return { ok: false, reason: "binary" };
    }
    return { ok: true, text: stripLeadingBom(decoded) };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function markVisitedDir(realDir: string, visited: Set<string>): boolean {
  const pathKey = `path:${canonicalFsKey(realDir)}`;
  if (visited.has(pathKey)) return false;
  let devInoKey: string | null = null;
  try {
    const st = fs.statSync(realDir, { bigint: true });
    if (st.ino !== 0n) {
      devInoKey = `ino:${st.dev.toString()}:${st.ino.toString()}`;
      if (visited.has(devInoKey)) return false;
    }
  } catch {
    return false;
  }
  visited.add(pathKey);
  if (devInoKey) visited.add(devInoKey);
  return true;
}

/**
 * Safely scans a test file or directory tree strictly confined within `options.cwd`
 * (or the resolved single-file parent directory when `cwd` is omitted).
 */
export function scanTestSuitePath(
  targetPath: string,
  options: ImportTestsOptions = {}
): { files: ParsedTestFile[]; warnings: string[] } {
  const safeOpts = safeReadImportOptions(options);
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new VibecodeError("CONFIG_INVALID", "Test suite path must be a non-empty string.");
  }
  if (UNSAFE_PATH_CONTROL_RE.test(targetPath)) {
    throw new VibecodeError("CONFIG_INVALID", "Test suite path must not contain NUL or control characters.");
  }
  const trimmedTarget = targetPath.trim();
  if (hasVaultOrHoldoutSegment(trimmedTarget)) {
    throw new VibecodeError("CONFIG_INVALID", "Refusing to scan holdout or vault path.");
  }

  const maxFiles = clampInt(safeOpts.maxFiles, MAX_IMPORT_TEST_FILES, 1, MAX_IMPORT_TEST_FILES);
  const maxFileBytes = clampInt(safeOpts.maxFileBytes, MAX_IMPORT_TEST_FILE_BYTES, 1, MAX_IMPORT_TEST_FILE_BYTES);
  const maxInvariants = clampInt(safeOpts.maxInvariants, MAX_IMPORT_INVARIANTS, 1, MAX_IMPORT_INVARIANTS);

  let realRoot: string;
  let candidateAbs: string;

  if (safeOpts.cwd !== undefined) {
    if (typeof safeOpts.cwd !== "string" || !safeOpts.cwd.trim() || UNSAFE_PATH_CONTROL_RE.test(safeOpts.cwd)) {
      throw new VibecodeError("CONFIG_INVALID", "Workspace cwd must be a non-empty string without control characters.");
    }
    const cwdAbs = path.resolve(safeOpts.cwd);
    if (isInsideVaultDirectory(cwdAbs)) {
      throw new VibecodeError("CONFIG_INVALID", "Refusing to scan inside holdout vault directory.");
    }
    try {
      realRoot = fs.realpathSync(cwdAbs);
    } catch (err: unknown) {
      throw new VibecodeError("NOT_FOUND", `Workspace directory not found: ${sanitizeSingleLine(errorMessage(err))}`);
    }
    if (isInsideVaultDirectory(realRoot)) {
      throw new VibecodeError("CONFIG_INVALID", "Refusing to scan inside holdout vault directory.");
    }
    if (!path.isAbsolute(trimmedTarget) && hasCrossPlatformPathEscape(trimmedTarget)) {
      throw new VibecodeError("CONFIG_INVALID", "Test suite path escapes workspace root.");
    }
    candidateAbs = path.isAbsolute(trimmedTarget) ? path.resolve(trimmedTarget) : path.resolve(realRoot, trimmedTarget);
    if (!isPathWithinDir(candidateAbs, realRoot, { allowEqual: true }) && !isPathWithinDir(candidateAbs, cwdAbs, { allowEqual: true })) {
      throw new VibecodeError("CONFIG_INVALID", "Test suite path escapes workspace root.");
    }
  } else {
    if (hasCrossPlatformPathEscape(trimmedTarget)) {
      throw new VibecodeError("CONFIG_INVALID", "Test suite path contains an invalid traversal escape.");
    }
    if (isInsideVaultDirectory(trimmedTarget)) {
      throw new VibecodeError("CONFIG_INVALID", "Refusing to scan holdout or vault path.");
    }
    candidateAbs = path.resolve(trimmedTarget);
    realRoot = "";
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidateAbs);
  } catch {
    throw new VibecodeError("NOT_FOUND", `Test suite path not found: ${sanitizeSingleLine(trimmedTarget)}`);
  }

  if (isInsideVaultDirectory(candidateAbs)) {
    throw new VibecodeError("CONFIG_INVALID", "Refusing to scan holdout or vault path.");
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidateAbs);
  } catch {
    throw new VibecodeError("CONFIG_INVALID", `Test suite target is an unreadable or broken symlink: ${sanitizeSingleLine(trimmedTarget)}`);
  }

  if (isInsideVaultDirectory(realTarget) || hasVaultOrHoldoutSegment(realTarget)) {
    throw new VibecodeError("CONFIG_INVALID", "Refusing to scan holdout or vault path.");
  }

  const targetStat = lstat.isSymbolicLink() ? fs.statSync(realTarget) : lstat;

  if (!realRoot) {
    if (targetStat.isDirectory()) {
      realRoot = realTarget;
    } else {
      const parentAbs = path.dirname(candidateAbs);
      try {
        realRoot = fs.realpathSync(parentAbs);
      } catch {
        realRoot = path.dirname(realTarget);
      }
    }
  }

  if (!isPathWithinDir(realTarget, realRoot, { allowEqual: true })) {
    throw new VibecodeError("CONFIG_INVALID", "Test suite path resolves outside confined root via symlink.");
  }

  const warnings: string[] = [];
  const parsedFiles: ParsedTestFile[] = [];

  // Single-file mode
  if (targetStat.isFile()) {
    const relPath = toPosixRel(realRoot, realTarget) || path.basename(realTarget);
    if (isDisguisedSecretTestFile(relPath) || isDisguisedSecretTestFile(path.basename(candidateAbs))) {
      throw new VibecodeError("CONFIG_INVALID", "Refusing to scan secret file.");
    }
    const read = safeReadBoundedUtf8(realTarget, maxFileBytes);
    if (!read.ok) {
      if (read.reason === "oversized") {
        warnings.push(
          `Skipped oversized test file ${sanitizeSingleLine(relPath)} (${read.size ?? targetStat.size} bytes > ${maxFileBytes} byte limit).`
        );
      } else {
        warnings.push(`Skipped unreadable or binary test file ${sanitizeSingleLine(relPath)}.`);
      }
      return { files: [], warnings };
    }
    const parsed = parseTestSuiteText(read.text, relPath, {
      baseUrl: safeOpts.baseUrl,
      maxInvariants
    });
    parsedFiles.push(parsed);
    warnings.push(...parsed.warnings);
    return { files: parsedFiles, warnings };
  }

  if (!targetStat.isDirectory()) {
    throw new VibecodeError("CONFIG_INVALID", "Test suite target must be a regular file or directory.");
  }

  // Directory BFS traversal with depth, file-count, symlink-escape, and dev:ino cycle protection
  const visitedDirs = new Set<string>();
  const visitedFiles = new Set<string>();
  markVisitedDir(realTarget, visitedDirs);
  const queue: Array<{ absDir: string; depth: number }> = [{ absDir: realTarget, depth: 0 }];
  let scannedFileCount = 0;
  let totalInvariants = 0;

  while (queue.length > 0 && scannedFileCount < maxFiles) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (scannedFileCount >= maxFiles) {
        warnings.push(`Test file scan limit (${maxFiles}) reached; remaining files skipped.`);
        break;
      }

      if (!entry.name || hasVaultOrHoldoutSegment(entry.name)) continue;
      const absEntry = path.join(current.absDir, entry.name);
      if (isInsideVaultDirectory(absEntry)) continue;

      let entryLstat: fs.Stats;
      try {
        entryLstat = fs.lstatSync(absEntry);
      } catch {
        continue;
      }

      if (entryLstat.isSymbolicLink()) {
        let entryReal: string;
        try {
          entryReal = fs.realpathSync(absEntry);
        } catch {
          warnings.push(`Skipped broken symlink ${sanitizeSingleLine(toPosixRel(realRoot, absEntry))}.`);
          continue;
        }
        if (!isPathWithinDir(entryReal, realRoot, { allowEqual: true }) || isInsideVaultDirectory(entryReal)) {
          warnings.push(`Skipped symlink escaping workspace boundary: ${sanitizeSingleLine(toPosixRel(realRoot, absEntry))}.`);
          continue;
        }
        const realRel = toPosixRel(realRoot, entryReal);
        if (hasVaultOrHoldoutSegment(realRel) || isDisguisedSecretTestFile(realRel)) {
          continue;
        }
        let targetEntryStat: fs.Stats;
        try {
          targetEntryStat = fs.statSync(entryReal);
        } catch {
          continue;
        }
        if (targetEntryStat.isDirectory()) {
          if (SKIPPED_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
          if (!markVisitedDir(entryReal, visitedDirs)) {
            warnings.push(`Skipped circular directory symlink ${sanitizeSingleLine(toPosixRel(realRoot, absEntry))}.`);
            continue;
          }
          if (current.depth < MAX_IMPORT_SCAN_DEPTH) {
            queue.push({ absDir: entryReal, depth: current.depth + 1 });
          }
          continue;
        }
        if (targetEntryStat.isFile()) {
          const displayRel = toPosixRel(realRoot, absEntry);
          if (isDisguisedSecretTestFile(displayRel) || !isMatchingTestFileName(entry.name)) continue;
          const fileKey = canonicalFsKey(entryReal);
          if (visitedFiles.has(fileKey)) continue;
          visitedFiles.add(fileKey);
          scannedFileCount++;
          const remaining = Math.max(1, maxInvariants - totalInvariants);
          if (totalInvariants >= maxInvariants) continue;
          const read = safeReadBoundedUtf8(entryReal, maxFileBytes);
          if (!read.ok) {
            if (read.reason === "oversized") {
              warnings.push(
                `Skipped oversized test file ${sanitizeSingleLine(displayRel)} (${read.size ?? targetEntryStat.size} bytes > ${maxFileBytes} byte limit).`
              );
            } else {
              warnings.push(`Skipped unreadable or binary test file ${sanitizeSingleLine(displayRel)}.`);
            }
            continue;
          }
          const parsed = parseTestSuiteText(read.text, displayRel, {
            baseUrl: safeOpts.baseUrl,
            maxInvariants: remaining
          });
          totalInvariants += parsed.cases.length;
          parsedFiles.push(parsed);
          warnings.push(...parsed.warnings);
        }
        continue;
      }

      if (entryLstat.isDirectory()) {
        if (SKIPPED_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
        let dirReal: string;
        try {
          dirReal = fs.realpathSync(absEntry);
        } catch {
          continue;
        }
        if (!isPathWithinDir(dirReal, realRoot, { allowEqual: true }) || isInsideVaultDirectory(dirReal)) {
          continue;
        }
        if (!markVisitedDir(dirReal, visitedDirs)) continue;
        if (current.depth < MAX_IMPORT_SCAN_DEPTH) {
          queue.push({ absDir: dirReal, depth: current.depth + 1 });
        }
        continue;
      }

      if (entryLstat.isFile()) {
        const relPath = toPosixRel(realRoot, absEntry);
        if (isDisguisedSecretTestFile(relPath) || !isMatchingTestFileName(entry.name)) continue;
        const fileKey = canonicalFsKey(absEntry);
        if (visitedFiles.has(fileKey)) continue;
        visitedFiles.add(fileKey);
        scannedFileCount++;
        if (totalInvariants >= maxInvariants) {
          warnings.push(`Reached global max invariant limit (${maxInvariants}); remaining test files skipped.`);
          break;
        }
        const read = safeReadBoundedUtf8(absEntry, maxFileBytes);
        if (!read.ok) {
          if (read.reason === "oversized") {
            warnings.push(
              `Skipped oversized test file ${sanitizeSingleLine(relPath)} (${read.size ?? entryLstat.size} bytes > ${maxFileBytes} byte limit).`
            );
          } else {
            warnings.push(`Skipped unreadable or binary test file ${sanitizeSingleLine(relPath)}.`);
          }
          continue;
        }
        const remaining = Math.max(1, maxInvariants - totalInvariants);
        const parsed = parseTestSuiteText(read.text, relPath, {
          baseUrl: safeOpts.baseUrl,
          maxInvariants: remaining
        });
        totalInvariants += parsed.cases.length;
        parsedFiles.push(parsed);
        warnings.push(...parsed.warnings);
      }
    }
  }

  return { files: parsedFiles, warnings };
}

// ============================================================================
// Contract Builder, Ingestion & Pretty Formatter
// ============================================================================

function fileStemLabel(filePath: string): string {
  const base = path.posix.basename(filePath.replace(/\\/g, "/"));
  const stripped = base
    .replace(/\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i, "")
    .replace(/^test_/i, "")
    .replace(/_test\.py$/i, "")
    .replace(/\.py$/i, "");
  return stripped || base || "tests";
}

/**
 * Builds a normalized, schema-validated `ContractV02` plus isolated `holdouts`
 * from parsed test files, grouping visible invariants into `slices` by suite/file.
 */
export function buildContractFromTests(
  parsedFiles: ParsedTestFile[],
  options: ImportTestsOptions = {}
): { contract: ContractV02; holdouts: Invariant[]; frameworks: TestFramework[]; warnings: string[] } {
  const safeOpts = safeReadImportOptions(options);
  if (!Array.isArray(parsedFiles)) {
    throw new VibecodeError("CONFIG_INVALID", "parsedFiles must be an array.");
  }
  const maxInvariants = clampInt(safeOpts.maxInvariants, MAX_IMPORT_INVARIANTS, 1, MAX_IMPORT_INVARIANTS);
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const frameworkSet = new Set<TestFramework>();

  interface IndexedCase {
    testCase: ImportedTestCase;
    invariant: Invariant;
    groupTitle: string;
  }

  const allCases: IndexedCase[] = [];
  const globalIds = new Set<string>();
  const globalIdCounters = new Map<string, number>();
  let capped = false;

  for (const pf of parsedFiles) {
    if (pf.framework !== "unknown") frameworkSet.add(pf.framework);
    for (const w of pf.warnings) {
      const clean = sanitizeSingleLine(w, 240);
      if (clean && !seenWarnings.has(clean)) {
        seenWarnings.add(clean);
        warnings.push(clean);
      }
    }
    for (const tc of pf.cases) {
      if (allCases.length >= maxInvariants) {
        if (!capped) {
          capped = true;
          const capWarn = `Contract invariant cap (${maxInvariants}) reached; extra imported tests omitted.`;
          if (!seenWarnings.has(capWarn)) {
            seenWarnings.add(capWarn);
            warnings.push(capWarn);
          }
        }
        break;
      }
      const uniqueId = makeUniqueId(tc.invariant.id || `inv-test-${slugify(tc.title)}`, globalIds, globalIdCounters);
      const clonedInv: Invariant = {
        ...tc.invariant,
        id: uniqueId,
        sourceId: "src-1",
        description: sanitizeSingleLine(tc.invariant.description || tc.title, 240)
      };
      delete clonedInv.holdout;
      delete clonedInv.holdoutHint;

      const groupTitle = tc.suite ? tc.suite : fileStemLabel(tc.file);
      allCases.push({ testCase: tc, invariant: clonedInv, groupTitle });
    }
    if (capped) break;
  }

  const frameworks = [...frameworkSet];
  if (frameworks.length === 0 && parsedFiles.some((pf) => pf.cases.length > 0)) {
    frameworks.push("unknown");
  }

  // Domain calculation: `"api"`, `"cli"`, or primary domain first when mixed
  let apiCount = 0;
  let cliCount = 0;
  for (const item of allCases) {
    if (item.invariant.domain === "api") apiCount++;
    else if (item.invariant.domain === "cli") cliCount++;
  }
  const domains: Domain[] = [];
  if (apiCount > 0 && cliCount > 0) {
    if (cliCount > apiCount) domains.push("cli", "api");
    else domains.push("api", "cli");
  } else if (cliCount > 0) {
    domains.push("cli");
  } else {
    domains.push("api");
  }
  const primaryDomain: Domain = domains[0];

  // Partition negative/boundary holdoutCandidate cases into isolated holdouts
  const total = allCases.length;
  const shouldPartition = safeOpts.partitionHoldouts !== false && total >= 3;
  const maxHoldouts = shouldPartition ? Math.min(total - 1, Math.max(1, Math.floor(total * 0.4))) : 0;

  const holdouts: Invariant[] = [];
  const visibleEntries: IndexedCase[] = [];

  for (const entry of allCases) {
    if (shouldPartition && entry.testCase.holdoutCandidate && holdouts.length < maxHoldouts) {
      holdouts.push({
        ...entry.invariant,
        holdout: true,
        holdoutHint: sanitizeSingleLine(`Imported negative/boundary test from ${entry.testCase.file}:${entry.testCase.line}`, 180)
      });
    } else {
      visibleEntries.push(entry);
    }
  }

  // Group visible invariants into slices by suite/file
  const sliceMap = new Map<string, { title: string; invariantIds: string[] }>();
  const usedSliceIds = new Set<string>();
  const sliceIdCounters = new Map<string, number>();
  const slices: ContractSlice[] = [];

  for (const entry of visibleEntries) {
    const cleanGroup = sanitizeSingleLine(entry.groupTitle, 120) || "tests";
    const key = cleanGroup.toLowerCase();
    let bucket = sliceMap.get(key);
    if (!bucket) {
      bucket = { title: cleanGroup, invariantIds: [] };
      sliceMap.set(key, bucket);
    }
    bucket.invariantIds.push(entry.invariant.id);
  }

  for (const bucket of sliceMap.values()) {
    if (bucket.invariantIds.length === 0) continue;
    const sliceId = makeUniqueId(`slice-${slugify(bucket.title, 40)}`, usedSliceIds, sliceIdCounters);
    slices.push({
      id: sliceId,
      title: bucket.title,
      invariantIds: bucket.invariantIds,
      status: "pending"
    });
  }

  const targetName =
    sanitizeSingleLine(
      safeOpts.name ||
        (parsedFiles.length === 1 ? fileStemLabel(parsedFiles[0].file) : "imported-tests"),
      120
    ) || "imported-tests";

  const sourceRef = sanitizeSingleLine(
    safeOpts.target ||
      safeOpts.baseUrl ||
      (parsedFiles.length === 1 ? parsedFiles[0].file : `tests (${parsedFiles.length} files)`),
    200
  );

  const base = makeDefaultContract({
    name: targetName,
    domain: primaryDomain,
    source: sourceRef
  });

  const rawContract: ContractV02 = {
    ...base,
    generator: {
      name: "vibecode-anything",
      version: "0.4.0",
      adapter: "test-importer"
    },
    target: {
      name: targetName,
      domains,
      sources: [
        {
          id: "src-1",
          kind: primaryDomain,
          ref: sourceRef,
          meta: {
            importer: "static-test-suite",
            frameworks,
            filesScanned: parsedFiles.length
          }
        }
      ]
    },
    invariants: visibleEntries.map((e) => e.invariant),
    ...(slices.length > 0 ? { slices } : {})
  };

  const normalized = normalizeContract(rawContract);
  assertValidContract(normalized);

  return {
    contract: normalized,
    holdouts,
    frameworks,
    warnings
  };
}

/**
 * Scans a test file or directory, builds a normalized contract + isolated holdouts,
 * and (when `options.cwd` is set) writes `.vibecode/contract.json`, vault `holdouts.json`,
 * and `.vibecode/SPEC.md` (unless `options.noSpec` is true).
 */
export async function ingestFromTests(
  sourcePath: string,
  options: ImportTestsOptions = {}
): Promise<ImportTestsResult> {
  const safeOpts = safeReadImportOptions(options);
  if (safeOpts.cwd !== undefined) {
    if (typeof safeOpts.cwd !== "string" || !safeOpts.cwd.trim() || UNSAFE_PATH_CONTROL_RE.test(safeOpts.cwd)) {
      throw new VibecodeError("CONFIG_INVALID", "Workspace cwd must be a non-empty string without control characters.");
    }
    const workspace = resolveWorkspace(safeOpts.cwd);
    if (fs.existsSync(workspace.contractPath) && !safeOpts.force) {
      throw new VibecodeError(
        "CONTRACT_EXISTS",
        `Contract already exists at ${CONTRACT_FILE}. Use force: true (--force) to overwrite.`
      );
    }
  }

  const scanned = scanTestSuitePath(sourcePath, safeOpts);

  const inferredName =
    safeOpts.name ||
    (safeOpts.cwd ? path.basename(path.resolve(safeOpts.cwd)) : fileStemLabel(sourcePath));

  const built = buildContractFromTests(scanned.files, {
    ...safeOpts,
    name: inferredName
  });

  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  for (const w of [...scanned.warnings, ...built.warnings]) {
    const clean = sanitizeSingleLine(w, 240);
    if (clean && !seenWarnings.has(clean)) {
      seenWarnings.add(clean);
      warnings.push(clean);
    }
  }

  let contractPath: string | undefined;
  let specPath: string | undefined;

  if (safeOpts.cwd !== undefined) {
    const workspace = resolveWorkspace(safeOpts.cwd);
    if (fs.existsSync(workspace.contractPath) && !safeOpts.force) {
      throw new VibecodeError(
        "CONTRACT_EXISTS",
        `Contract already exists at ${CONTRACT_FILE}. Use force: true (--force) to overwrite.`
      );
    }

    const contractWithHoldouts: ContractV02 = {
      ...built.contract,
      invariants: [...built.contract.invariants, ...built.holdouts]
    };

    contractPath = writeContract(contractWithHoldouts, safeOpts.cwd, {
      force: Boolean(safeOpts.force),
      replaceHoldouts: true
    });

    if (!safeOpts.noSpec) {
      specPath = writeSpecFile(safeOpts.cwd, {
        contract: built.contract,
        holdoutCount: built.holdouts.length
      });
    }
  }

  return {
    contract: built.contract,
    holdoutCount: built.holdouts.length,
    filesScanned: scanned.files.length,
    frameworks: built.frameworks,
    warnings,
    importedCount: built.contract.invariants.length + built.holdouts.length,
    ...(contractPath ? { contractPath } : {}),
    ...(specPath ? { specPath } : {})
  };
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

/** Formats a human-readable terminal summary of a static test-suite import result. */
export function formatPrettyTestImport(
  result: ImportTestsResult,
  options: { color?: boolean } = {}
): string {
  let useColor = false;
  if (options && typeof options === "object") {
    try {
      const desc = Object.getOwnPropertyDescriptor(options, "color");
      if (desc && "value" in desc && desc.value === true) useColor = true;
    } catch {
      useColor = false;
    }
  }
  const lines: string[] = [];
  const visibleCount = result.contract.invariants.length;
  const badge =
    result.importedCount > 0
      ? style("[OK]", `${ANSI.bold}${ANSI.green}`, useColor)
      : style("[EMPTY]", `${ANSI.bold}${ANSI.yellow}`, useColor);

  lines.push(`${style("vibecode-anything import-tests", `${ANSI.bold}${ANSI.cyan}`, useColor)} ${badge}`);
  lines.push(
    `Target: ${sanitizeSingleLine(result.contract.target.name, 120)} | Domains: ${result.contract.target.domains.join(", ")}`
  );
  lines.push(
    `Files scanned: ${result.filesScanned} | Frameworks: ${result.frameworks.length > 0 ? result.frameworks.join(", ") : "none"}`
  );
  lines.push(
    `Invariants: ${result.importedCount} imported (${visibleCount} visible, ${result.holdoutCount} vault holdouts)`
  );

  const slices = result.contract.slices ?? [];
  if (slices.length > 0) {
    lines.push("");
    lines.push(style(`Slices (${slices.length}):`, ANSI.bold, useColor));
    for (const sl of slices) {
      lines.push(`  - ${sanitizeSingleLine(sl.id, 64)}: ${sanitizeSingleLine(sl.title, 100)} (${sl.invariantIds.length} invariants)`);
    }
  }

  if (result.contractPath || result.specPath) {
    lines.push("");
    if (result.contractPath) lines.push(`Contract: ${sanitizeSingleLine(result.contractPath, 240)}`);
    if (result.specPath) lines.push(`Spec:     ${sanitizeSingleLine(result.specPath, 240)}`);
  }

  if (result.warnings.length > 0) {
    lines.push("");
    lines.push(style(`Warnings (${result.warnings.length}):`, `${ANSI.bold}${ANSI.yellow}`, useColor));
    for (const w of result.warnings) {
      lines.push(`  - ${sanitizeSingleLine(w, 240)}`);
    }
  }

  return lines.join("\n");
}
