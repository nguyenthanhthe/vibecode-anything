import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { serializeYaml } from "./openapi-export.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonPathAssertion, JsonSchema } from "./types.js";

export type LoadExportFormat = "k6" | "artillery" | "node-bench";

export interface ExportLoadOptions {
  format?: LoadExportFormat;
  title?: string;
  baseUrl?: string;
  strict?: boolean;
  vus?: number;
  durationSec?: number;
  iterations?: number;
  includeWebRoutes?: boolean;
  includeSkippedComments?: boolean;
}

export interface ExportLoadResult {
  format: LoadExportFormat;
  content: string;
  fileExtension: string;
  scenarioCount: number;
  skippedInvariants: Array<{ id: string; reason: string }>;
  warnings: string[];
}

interface SanitizedRequestBody {
  isJson: boolean;
  text: string;
  parsedJson?: unknown;
}

interface SanitizedSchemaCheck {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, SanitizedSchemaCheck>;
  items?: SanitizedSchemaCheck;
  enum?: unknown[];
  const?: unknown;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

interface SanitizedJsonPathCheck {
  path: string;
  equals?: unknown;
  matches?: string;
}

interface NormalizedLoadScenario {
  id: string;
  label: string;
  invariantType: "http" | "web_route";
  method: string;
  pathname: string;
  requestPath: string;
  query: Array<[string, string]>;
  headers: Array<[string, string]>;
  body?: SanitizedRequestBody;
  expectedStatuses: number[];
  expectedHeaders: Array<[string, string]>;
  bodyExact?: string;
  bodyContains: string[];
  jsonSubset?: unknown;
  jsonSchema?: SanitizedSchemaCheck;
  jsonPaths: SanitizedJsonPathCheck[];
  maxLatencyMs?: number;
}

interface SanitizeDiagnostics {
  hadCircular: boolean;
  hadDepthLimit: boolean;
}

interface LoadRunConfig {
  title: string;
  baseUrl: string;
  strict: boolean;
  vus: number;
  durationSec: number;
  iterations: number;
  explicitDuration: boolean;
  explicitIterations: boolean;
  includeSkippedComments: boolean;
  p95ThresholdMs: number;
  p99ThresholdMs: number;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8080";
const DEFAULT_TITLE = "vibecode-load-suite";
const DEFAULT_VUS = 10;
const DEFAULT_DURATION_SEC = 30;
const DEFAULT_NODE_BENCH_ITERATIONS = 20;
const MAX_VUS = 10000;
const MAX_DURATION_SEC = 86400;
const MAX_ITERATIONS = 1000000;
const MAX_JSON_DEPTH = 24;
const MAX_SCHEMA_DEPTH = 12;
const MAX_SCHEMA_KEYS = 100;
const MAX_ARRAY_ITEMS = 128;
const MAX_REGEX_LENGTH = 256;
const MAX_PRETTY_WARNINGS = 10;
const MAX_PRETTY_SKIPPED = 12;

const STRICT_DEFAULT_P95_MS = 250;
const STRICT_DEFAULT_P99_MS = 500;
const RELAXED_DEFAULT_P95_MS = 1000;
const RELAXED_DEFAULT_P99_MS = 2000;

const VALID_FORMATS = new Set<string>(["k6", "artillery", "node-bench"]);
const SUPPORTED_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);
const BODY_HTTP_METHODS = new Set<string>(["POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const TRANSPORT_SKIP_HEADERS = new Set<string>([
  "content-length",
  "transfer-encoding",
  "connection",
  "host"
]);

const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_CONTROL_CHAR_RE = /[\r\n\0\x00-\x08\x0b-\x1f\x7f\u2028\u2029]/;
const CONTROL_CHAR_STRIP_RE = /[\r\n\u2028\u2029\x00-\x1f\x7f]+/g;

const SENSITIVE_HEADER_NAME_RE =
  /(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|apikey|token|secret|bearer|csrf|xsrf|password|passwd|passphrase|credential|private[-_]?key|session[-_]?id|jwt|(?:^|[-_])auth(?:$|[-_]))/i;

const SENSITIVE_QUERY_NAME_RE =
  /(?:token|api[-_]?key|apikey|secret|password|passwd|passphrase|jwt|session[-_]?id|private[-_]?key|authorization|cookie|csrf|xsrf|bearer|credential|(?:^|[-_])(?:auth|sig|signature)(?:$|[-_]))/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf)/i;

const AUTH_SCHEME_VALUE_RE =
  /(?:^|\s)(?:bearer|basic|token|apikey)\s+\S+|(?:^|\s)digest\s+(?:[a-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")|[a-z0-9._~+/:-]{6,})/i;

const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const INLINE_BEARER_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE =
  /\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{4,}/gi;
const INLINE_DIGEST_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|[A-Za-z0-9._~+/:-]{6,}={0,2})/gi;
const INLINE_COOKIE_RE =
  /\b(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;|]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s,\r\n;|]+)*/gi;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+(?:\[REDACTED\]|[^\s,;|]+)|[A-Za-z0-9._-]+\s+[^\s,;|]+|[^\s,;|]+)/gi;
const INLINE_KV_SECRET_RE =
  /\b([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?id|password|passwd|passphrase|secret|token|jwt|credentials?|authorization|cookie|csrf[_-]?token|xsrf[_-]?token)[A-Za-z0-9_.-]*)(["']?)\s*([:=])\s*(?:"([^"]*)"|'([^']*)'|([^\s,;&"'`<>]+))/gi;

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

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function stripControlAndTrim(raw: string): string {
  return String(raw).replace(CONTROL_CHAR_STRIP_RE, "").trim();
}

function isSensitiveHeaderName(name: string): boolean {
  const normalized = stripControlAndTrim(name);
  if (!normalized) return false;
  return isSensitiveHeader(normalized) || SENSITIVE_HEADER_NAME_RE.test(normalized);
}

function isSensitiveQueryName(name: string): boolean {
  const normalized = stripControlAndTrim(name);
  if (!normalized) return false;
  return (
    isSensitiveQueryParam(normalized) ||
    SENSITIVE_QUERY_NAME_RE.test(normalized) ||
    isSensitiveHeaderName(normalized)
  );
}

function isSecretFieldName(name: string): boolean {
  const normalized = stripControlAndTrim(name);
  if (!normalized) return false;
  return (
    SECRET_FIELD_NAME_RE.test(normalized) ||
    isSensitiveHeaderName(normalized) ||
    isSensitiveQueryName(normalized)
  );
}

function hasAuthSchemeValue(value: string): boolean {
  return AUTH_SCHEME_VALUE_RE.test(value);
}

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT]");
}

function scrubInlineKvSecrets(text: string): string {
  return text.replace(
    INLINE_KV_SECRET_RE,
    (full: string, key: string, q: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? "";
      if (val === "[REDACTED]" || val === "[REDACTED_VAULT]") return full;
      return q ? `${key}${q}${sep}"[REDACTED]"` : `${key}${sep}[REDACTED]`;
    }
  );
}

function sanitizeUrlInText(rawUrl: string): string {
  const withoutVault = redactVaultPaths(rawUrl);
  const withoutAuth = withoutVault.replace(URL_BASIC_AUTH_RE, "$1");
  const filterParams = (entries: Iterable<[string, string]>): string => {
    const safeParams = new URLSearchParams();
    for (const [k, v] of entries) {
      const cleanK = stripControlAndTrim(k);
      if (!cleanK || isForbiddenKey(cleanK) || isSensitiveQueryName(cleanK)) continue;
      if (hasAuthSchemeValue(v) || /\.vibecode-vault/i.test(v)) continue;
      const scrubbed = scrubInlineKvSecrets(redactVaultPaths(v));
      if (/\[REDACTED/i.test(scrubbed)) continue;
      safeParams.append(cleanK, scrubbed);
    }
    return safeParams.toString();
  };
  try {
    const parsed = new URL(withoutAuth);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "[REDACTED_URL]";
    }
    parsed.username = "";
    parsed.password = "";
    const serialized = filterParams(parsed.searchParams.entries());
    parsed.search = serialized ? `?${serialized}` : "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    const cleanFallback = withoutAuth.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#@]*@+/, "$1");
    const hashIdx = cleanFallback.indexOf("#");
    const noHash = hashIdx >= 0 ? cleanFallback.slice(0, hashIdx) : cleanFallback;
    const qIdx = noHash.indexOf("?");
    if (qIdx < 0) return noHash;
    const basePart = noHash.slice(0, qIdx);
    const serialized = filterParams(new URLSearchParams(noHash.slice(qIdx + 1)).entries());
    return serialized ? `${basePart}?${serialized}` : basePart;
  }
}

function sanitizeText(raw: string): string {
  const noDangerous = raw.replace(/[\0\u2028\u2029]/g, "");
  const noVault = redactVaultPaths(noDangerous);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noBearer = noBasicAuth.replace(INLINE_BEARER_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  const noDigest = noScheme.replace(INLINE_DIGEST_RE, "$1 [REDACTED]");
  const noCookie = noDigest.replace(INLINE_COOKIE_RE, "$1: [REDACTED]");
  const noSensHdr = noCookie.replace(INLINE_SENSITIVE_HEADER_RE, "$1: [REDACTED]");
  return scrubInlineKvSecrets(noSensHdr);
}

function sanitizeSingleLine(raw: string): string {
  return sanitizeText(raw)
    .replace(CONTROL_CHAR_STRIP_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeCommentLine(raw: string): string {
  return sanitizeSingleLine(raw)
    .replace(/\*\//g, "* /")
    .replace(/\/\*/g, "/ *");
}

function safeJsLiteral(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return "null";
  return json
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/</g, "\\u003c")
    .replace(/\*\//g, "*\\/");
}

function sanitizeBaseUrl(raw: string): string | null {
  if (HEADER_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\.vibecode-vault/i.test(trimmed)) return null;
  const withoutAuth = redactVaultPaths(trimmed).replace(URL_BASIC_AUTH_RE, "$1");
  try {
    const parsed = new URL(withoutAuth);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function resolveBaseUrl(
  contract: ContractV02,
  options: ExportLoadOptions,
  warnings: string[]
): string {
  if (typeof options.baseUrl === "string" && options.baseUrl.trim()) {
    const sanitized = sanitizeBaseUrl(options.baseUrl);
    if (sanitized) return sanitized;
    warnings.push(`Rejected unsafe or invalid baseUrl option; falling back to ${DEFAULT_BASE_URL}.`);
    return DEFAULT_BASE_URL;
  }

  if (
    isRecord(contract.target) &&
    Array.isArray(contract.target.sources) &&
    contract.target.sources.length > 0
  ) {
    const firstSource = contract.target.sources[0];
    if (isRecord(firstSource)) {
      if (typeof firstSource.ref === "string" && /^https?:\/\//i.test(firstSource.ref.trim())) {
        const sanitized = sanitizeBaseUrl(firstSource.ref);
        if (sanitized) return sanitized;
      }
      if (
        isRecord(firstSource.meta) &&
        typeof firstSource.meta.baseUrl === "string" &&
        /^https?:\/\//i.test(firstSource.meta.baseUrl.trim())
      ) {
        const sanitized = sanitizeBaseUrl(firstSource.meta.baseUrl);
        if (sanitized) return sanitized;
      }
    }
  }

  return DEFAULT_BASE_URL;
}

function sanitizePathname(rawPathname: string): string {
  const noControl = sanitizeText(rawPathname)
    .replace(CONTROL_CHAR_STRIP_RE, "")
    .trim();
  if (!noControl) return "/";
  const encodedSpaces = noControl.replace(/\s+/g, "%20");
  const stack: string[] = [];
  for (const seg of encodedSpaces.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack.length === 0 ? "/" : `/${stack.join("/")}`;
}

function splitRelativePathAndQuery(raw: string): {
  pathname: string;
  inlineQuery: Array<[string, string]>;
} {
  const hashIdx = raw.indexOf("#");
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = withoutHash.indexOf("?");
  const rawPathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const rawQueryPart = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  const inlineQuery: Array<[string, string]> = [];
  if (rawQueryPart) {
    const params = new URLSearchParams(rawQueryPart);
    for (const [k, v] of params.entries()) {
      inlineQuery.push([k, v]);
    }
  }
  return {
    pathname: sanitizePathname(rawPathPart),
    inlineQuery
  };
}

function parsePathAndInlineQuery(
  rawPath: string | undefined,
  warnings: string[],
  invId: string
): { pathname: string; inlineQuery: Array<[string, string]> } {
  if (typeof rawPath !== "string") {
    return { pathname: "/", inlineQuery: [] };
  }
  const cleaned = rawPath.replace(CONTROL_CHAR_STRIP_RE, "").trim();
  if (!cleaned) {
    return { pathname: "/", inlineQuery: [] };
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      warnings.push(`Rejected non-HTTP URL scheme in invariant ${invId}; defaulted path to "/".`);
      return { pathname: "/", inlineQuery: [] };
    }
    const withoutAuth = redactVaultPaths(cleaned).replace(URL_BASIC_AUTH_RE, "$1");
    try {
      const parsed = new URL(withoutAuth);
      const inlineQuery: Array<[string, string]> = [];
      for (const [k, v] of parsed.searchParams.entries()) {
        inlineQuery.push([k, v]);
      }
      return {
        pathname: sanitizePathname(parsed.pathname || "/"),
        inlineQuery
      };
    } catch {
      const stripped = withoutAuth.replace(/^https?:\/\/[^/?#]*/i, "") || "/";
      return splitRelativePathAndQuery(stripped);
    }
  }

  return splitRelativePathAndQuery(cleaned);
}

function sanitizeQueryEntries(
  inlineQuery: ReadonlyArray<[string, string]>,
  structuredQuery: unknown
): Array<[string, string]> {
  const merged = new Map<string, string>();

  const consider = (rawKey: string, rawVal: string): void => {
    const cleanKey = stripControlAndTrim(rawKey);
    if (!cleanKey || isForbiddenKey(cleanKey)) return;
    if (isSensitiveQueryName(cleanKey) || /\.vibecode-vault/i.test(cleanKey)) return;
    if (HEADER_CONTROL_CHAR_RE.test(rawVal)) return;
    const trimmedVal = rawVal.trim();
    if (hasAuthSchemeValue(trimmedVal) || /\.vibecode-vault/i.test(trimmedVal)) return;
    const cleanVal = sanitizeText(trimmedVal).replace(CONTROL_CHAR_STRIP_RE, "");
    merged.set(cleanKey, cleanVal);
  };

  for (const [k, v] of inlineQuery) {
    consider(k, v);
  }

  if (isRecord(structuredQuery)) {
    for (const key of Object.keys(structuredQuery)) {
      if (isForbiddenKey(key)) continue;
      const val = structuredQuery[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        if (typeof val === "number" && !Number.isFinite(val)) continue;
        consider(key, String(val));
      }
    }
  }

  return [...merged.entries()];
}

function sanitizeHeaders(
  rawHeaders: unknown,
  isRequest: boolean,
  warnings: string[],
  invId: string
): Array<[string, string]> {
  if (!isRecord(rawHeaders)) return [];
  const byLower = new Map<string, [string, string]>();

  for (const rawKey of Object.keys(rawHeaders)) {
    if (isForbiddenKey(rawKey)) continue;
    const rawVal = rawHeaders[rawKey];
    if (rawVal === undefined || rawVal === null) continue;
    const rawValStr = String(rawVal);

    // Reject CRLF, NUL, line-separators, and control characters in header names or values.
    if (HEADER_CONTROL_CHAR_RE.test(rawKey) || HEADER_CONTROL_CHAR_RE.test(rawValStr)) {
      warnings.push(`Dropped unsafe header with control characters in invariant ${invId}.`);
      continue;
    }

    const trimmedKey = rawKey.trim();
    if (!trimmedKey || isForbiddenKey(trimmedKey) || !HEADER_NAME_TOKEN_RE.test(trimmedKey)) {
      continue;
    }

    // Post-trim forbidden header stripping.
    if (isSensitiveHeaderName(trimmedKey)) continue;

    const lowerKey = trimmedKey.toLowerCase();
    if (isRequest && TRANSPORT_SKIP_HEADERS.has(lowerKey)) continue;

    const trimmedVal = rawValStr.trim();
    if (!trimmedVal) continue;
    if (hasAuthSchemeValue(trimmedVal) || /\.vibecode-vault/i.test(trimmedVal)) continue;

    const cleanVal = sanitizeSingleLine(trimmedVal);
    if (!cleanVal || cleanVal.includes("[REDACTED]")) continue;

    byLower.set(lowerKey, [trimmedKey, cleanVal]);
  }

  return [...byLower.values()];
}

function sanitizeJsonValue(
  value: unknown,
  depth: number,
  seen: Set<object>,
  diag: SanitizeDiagnostics
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      depth < MAX_JSON_DEPTH &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          return JSON.stringify(sanitizeJsonValue(parsed, depth + 1, seen, diag));
        }
      } catch {
        // Not JSON; fall through to text sanitization.
      }
    }
    return sanitizeText(value);
  }
  if (depth >= MAX_JSON_DEPTH) {
    diag.hadDepthLimit = true;
    return "[TRUNCATED]";
  }
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) {
    diag.hadCircular = true;
    return "[CIRCULAR]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value
        .slice(0, MAX_ARRAY_ITEMS)
        .map((item) => sanitizeJsonValue(item, depth + 1, seen, diag));
    }
    const out: Record<string, unknown> = {};
    let keyCount = 0;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (keyCount >= MAX_SCHEMA_KEYS) break;
      if (isForbiddenKey(key)) continue;
      const cleanKey = sanitizeSingleLine(key);
      if (!cleanKey || isForbiddenKey(cleanKey)) continue;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      keyCount += 1;
      if (isSecretFieldName(cleanKey)) {
        out[cleanKey] = "[REDACTED]";
      } else {
        out[cleanKey] = sanitizeJsonValue(rawVal, depth + 1, seen, diag);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeRequestBody(
  rawBody: unknown,
  diag: SanitizeDiagnostics
): SanitizedRequestBody | undefined {
  if (rawBody === undefined || rawBody === null) return undefined;

  if (typeof rawBody === "string") {
    if (rawBody.length === 0) return undefined;
    const trimmed = rawBody.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          const sanitized = sanitizeJsonValue(parsed, 0, new Set<object>(), diag);
          return {
            isJson: true,
            text: JSON.stringify(sanitized),
            parsedJson: sanitized
          };
        }
      } catch {
        // Fall through to plain text sanitization.
      }
    }
    const cleanText = sanitizeText(rawBody);
    if (!cleanText) return undefined;
    return {
      isJson: false,
      text: cleanText
    };
  }

  if (typeof rawBody === "object") {
    const sanitized = sanitizeJsonValue(rawBody, 0, new Set<object>(), diag);
    return {
      isJson: true,
      text: JSON.stringify(sanitized),
      parsedJson: sanitized
    };
  }

  if (typeof rawBody === "boolean" || typeof rawBody === "number") {
    const val = typeof rawBody === "number" && !Number.isFinite(rawBody) ? null : rawBody;
    return {
      isJson: true,
      text: JSON.stringify(val),
      parsedJson: val
    };
  }

  return undefined;
}

function sanitizeSchemaCheck(
  rawSchema: unknown,
  depth: number,
  seen: Set<object>,
  diag: SanitizeDiagnostics
): SanitizedSchemaCheck | undefined {
  if (!isRecord(rawSchema)) return undefined;
  if (depth >= MAX_SCHEMA_DEPTH) {
    diag.hadDepthLimit = true;
    return undefined;
  }
  if (seen.has(rawSchema)) {
    diag.hadCircular = true;
    return undefined;
  }

  seen.add(rawSchema);
  try {
    const schema = rawSchema as JsonSchema;
    const out: SanitizedSchemaCheck = {};
    const validTypes = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

    if (typeof schema.type === "string" && validTypes.has(schema.type)) {
      out.type = schema.type;
    } else if (Array.isArray(schema.type)) {
      const filtered = schema.type.filter((t): t is string => typeof t === "string" && validTypes.has(t));
      if (filtered.length > 0) out.type = filtered;
    }

    if (isRecord(schema.properties)) {
      const props: Record<string, SanitizedSchemaCheck> = {};
      let count = 0;
      for (const key of Object.keys(schema.properties)) {
        if (count >= MAX_SCHEMA_KEYS) break;
        if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
        const cleanKey = sanitizeSingleLine(key);
        if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
        const sub = sanitizeSchemaCheck(schema.properties[key], depth + 1, seen, diag);
        if (sub) {
          props[cleanKey] = sub;
          count += 1;
        }
      }
      if (Object.keys(props).length > 0) out.properties = props;
    }

    if (Array.isArray(schema.required)) {
      const reqKeys: string[] = [];
      for (const item of schema.required) {
        if (typeof item !== "string") continue;
        if (isForbiddenKey(item) || isSecretFieldName(item)) continue;
        const clean = sanitizeSingleLine(item);
        if (!clean || isForbiddenKey(clean) || isSecretFieldName(clean)) continue;
        if (out.properties && !Object.prototype.hasOwnProperty.call(out.properties, clean)) continue;
        if (!reqKeys.includes(clean)) reqKeys.push(clean);
      }
      if (reqKeys.length > 0) out.required = reqKeys;
    }

    if (isRecord(schema.items)) {
      const itemSchema = sanitizeSchemaCheck(schema.items, depth + 1, seen, diag);
      if (itemSchema) out.items = itemSchema;
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      out.enum = schema.enum
        .slice(0, MAX_ARRAY_ITEMS)
        .map((v) => sanitizeJsonValue(v, depth + 1, seen, diag));
    }

    if (schema.const !== undefined) {
      out.const = sanitizeJsonValue(schema.const, depth + 1, seen, diag);
    }

    const numericKeys = [
      "minLength",
      "maxLength",
      "minimum",
      "maximum",
      "minItems",
      "maxItems"
    ] as const;
    for (const nk of numericKeys) {
      const v = schema[nk];
      if (typeof v === "number" && Number.isFinite(v)) {
        out[nk] = v;
      }
    }

    return Object.keys(out).length > 0 ? out : undefined;
  } finally {
    seen.delete(rawSchema);
  }
}

function isSafeJsonPathExpr(expr: string): boolean {
  if (!expr || HEADER_CONTROL_CHAR_RE.test(expr)) return false;
  const segments = expr.replace(/^\$\.?/, "").split(/[.\[\]]+/);
  for (const seg of segments) {
    const cleaned = seg.replace(/^["']|["']$/g, "");
    if (isForbiddenKey(cleaned)) return false;
  }
  return true;
}

function sanitizeJsonPaths(
  rawPaths: unknown,
  diag: SanitizeDiagnostics
): SanitizedJsonPathCheck[] {
  if (!Array.isArray(rawPaths)) return [];
  const out: SanitizedJsonPathCheck[] = [];

  for (const item of rawPaths) {
    if (!isRecord(item)) continue;
    const jp = item as unknown as JsonPathAssertion;
    if (typeof jp.path !== "string") continue;
    const cleanPath = sanitizeSingleLine(jp.path);
    if (!cleanPath || !isSafeJsonPathExpr(cleanPath)) continue;

    const entry: SanitizedJsonPathCheck = { path: cleanPath };
    const segs = cleanPath
      .replace(/^\$\.?/, "")
      .split(/[.\[\]]+/)
      .map((s) => s.replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    const hasSecretSegment = segs.some((seg) => isSecretFieldName(seg));
    if (jp.equals !== undefined) {
      entry.equals = hasSecretSegment
        ? "[REDACTED]"
        : sanitizeJsonValue(jp.equals, 0, new Set<object>(), diag);
    }
    if (
      !hasSecretSegment &&
      typeof jp.matches === "string" &&
      jp.matches.length > 0 &&
      jp.matches.length <= MAX_REGEX_LENGTH
    ) {
      const cleanMatch = sanitizeSingleLine(jp.matches);
      if (cleanMatch) entry.matches = cleanMatch;
    }
    out.push(entry);
  }

  return out;
}

function extractExpectedStatuses(rawStatus: unknown): number[] {
  const isValid = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599;

  if (isValid(rawStatus)) return [rawStatus];
  if (Array.isArray(rawStatus)) {
    const out: number[] = [];
    for (const item of rawStatus) {
      if (isValid(item) && !out.includes(item)) out.push(item);
    }
    return out;
  }
  return [];
}

function buildQueryString(query: ReadonlyArray<[string, string]>): string {
  if (query.length === 0) return "";
  const params = new URLSearchParams();
  for (const [k, v] of query) {
    params.append(k, v);
  }
  return params.toString();
}

function extractBodyContains(expected: Record<string, unknown>, invType: "http" | "web_route"): string[] {
  const needles: string[] = [];
  const pushClean = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const clean = sanitizeSingleLine(raw);
    if (clean && !needles.includes(clean)) {
      needles.push(clean);
    }
  };

  if (typeof expected.bodyContains === "string") {
    pushClean(expected.bodyContains);
  } else if (Array.isArray(expected.bodyContains)) {
    for (const item of expected.bodyContains) {
      pushClean(item);
    }
  }

  if (invType === "web_route") {
    if (typeof expected.titleContains === "string" && !/[&<>"']/.test(expected.titleContains)) {
      pushClean(expected.titleContains);
    }
    if (Array.isArray(expected.visibleText)) {
      for (const item of expected.visibleText) {
        if (typeof item === "string" && !/[&<>"']/.test(item)) {
          pushClean(item);
        }
      }
    }
  }

  return needles;
}

function normalizeScenario(
  inv: Invariant,
  invType: "http" | "web_route",
  fallbackId: string,
  warnings: string[]
): { scenario?: NormalizedLoadScenario; skipReason?: string } {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};
  const id = sanitizeSingleLine(
    typeof inv.id === "string" && inv.id.trim() ? inv.id.trim() : fallbackId
  ) || fallbackId;

  let method = "GET";
  if (invType === "http") {
    const rawMethod =
      typeof input.method === "string" && stripControlAndTrim(input.method)
        ? stripControlAndTrim(input.method).toUpperCase()
        : "GET";
    if (!SUPPORTED_HTTP_METHODS.has(rawMethod)) {
      return { skipReason: `unsupported HTTP method: ${sanitizeSingleLine(rawMethod)}` };
    }
    method = rawMethod;
  }

  const rawPath =
    invType === "web_route"
      ? (typeof input.urlPath === "string" && input.urlPath.trim() ? input.urlPath : undefined) ??
        (typeof input.path === "string" && input.path.trim() ? input.path : undefined)
      : (typeof input.path === "string" && input.path.trim() ? input.path : undefined) ??
        (typeof input.urlPath === "string" && input.urlPath.trim() ? input.urlPath : undefined);

  const { pathname, inlineQuery } = parsePathAndInlineQuery(rawPath, warnings, id);
  const query = sanitizeQueryEntries(inlineQuery, input.query);
  const qs = buildQueryString(query);
  const requestPath = qs ? `${pathname}?${qs}` : pathname;

  const headers = sanitizeHeaders(input.headers, true, warnings, id);
  const expectedHeaders = sanitizeHeaders(expected.headers, false, warnings, id);

  const diag: SanitizeDiagnostics = { hadCircular: false, hadDepthLimit: false };

  let body: SanitizedRequestBody | undefined;
  if (invType === "http" && BODY_HTTP_METHODS.has(method)) {
    body = sanitizeRequestBody(input.body, diag);
    if (body?.isJson && !headers.some(([k]) => k.toLowerCase() === "content-type")) {
      headers.push(["Content-Type", "application/json"]);
    }
  }

  const expectedStatuses = extractExpectedStatuses(expected.status);
  if (expectedStatuses.length === 0 && invType === "web_route") {
    expectedStatuses.push(200);
  }

  let bodyExact: string | undefined;
  if (typeof expected.bodyExact === "string" && expected.bodyExact.length > 0) {
    const sanitizedExact = sanitizeRequestBody(expected.bodyExact, diag);
    if (sanitizedExact) {
      bodyExact = sanitizedExact.text;
    }
  }

  const bodyContains = extractBodyContains(expected, invType);

  let jsonSubset: unknown;
  if (expected.jsonSubset !== undefined) {
    jsonSubset = sanitizeJsonValue(expected.jsonSubset, 0, new Set<object>(), diag);
  }

  let jsonSchema: SanitizedSchemaCheck | undefined;
  if (isRecord(expected.jsonSchema)) {
    jsonSchema = sanitizeSchemaCheck(expected.jsonSchema, 0, new Set<object>(), diag);
  }

  const jsonPaths = sanitizeJsonPaths(expected.jsonPaths, diag);

  let maxLatencyMs: number | undefined;
  if (
    typeof expected.maxLatencyMs === "number" &&
    Number.isFinite(expected.maxLatencyMs) &&
    expected.maxLatencyMs > 0
  ) {
    maxLatencyMs = Math.round(expected.maxLatencyMs);
  }

  if (diag.hadCircular) {
    warnings.push(`Sanitized circular reference in invariant ${id}.`);
  }
  if (diag.hadDepthLimit) {
    warnings.push(`Truncated deeply nested payload or schema in invariant ${id}.`);
  }

  const rawDesc =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLine(inv.description)
      : "";
  const label = rawDesc ? `${id}: ${rawDesc}` : `${id}: ${method} ${pathname}`;

  return {
    scenario: {
      id,
      label,
      invariantType: invType,
      method,
      pathname,
      requestPath,
      query,
      headers,
      ...(body ? { body } : {}),
      expectedStatuses,
      expectedHeaders,
      ...(bodyExact !== undefined ? { bodyExact } : {}),
      bodyContains,
      ...(jsonSubset !== undefined ? { jsonSubset } : {}),
      ...(jsonSchema ? { jsonSchema } : {}),
      jsonPaths,
      ...(maxLatencyMs !== undefined ? { maxLatencyMs } : {})
    }
  };
}

function validatePositiveInt(
  value: number | undefined,
  name: string,
  fallback: number,
  max: number
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `exportLoadSuite option "${name}" must be an integer between 1 and ${max}.`
    );
  }
  return value;
}

function resolveLatencyThresholds(
  scenarios: readonly NormalizedLoadScenario[],
  strict: boolean
): { p95ThresholdMs: number; p99ThresholdMs: number } {
  let minContractBudget: number | undefined;
  for (const s of scenarios) {
    if (s.maxLatencyMs !== undefined) {
      minContractBudget =
        minContractBudget === undefined
          ? s.maxLatencyMs
          : Math.min(minContractBudget, s.maxLatencyMs);
    }
  }

  if (strict) {
    const p95 =
      minContractBudget !== undefined
        ? Math.min(STRICT_DEFAULT_P95_MS, minContractBudget)
        : STRICT_DEFAULT_P95_MS;
    const p99 = Math.max(p95, Math.min(STRICT_DEFAULT_P99_MS, p95 * 2));
    return { p95ThresholdMs: p95, p99ThresholdMs: p99 };
  }

  const p95 =
    minContractBudget !== undefined
      ? Math.min(RELAXED_DEFAULT_P95_MS, minContractBudget)
      : RELAXED_DEFAULT_P95_MS;
  const p99 = Math.max(p95, Math.min(RELAXED_DEFAULT_P99_MS, p95 * 2));
  return { p95ThresholdMs: p95, p99ThresholdMs: p99 };
}

function buildHeadersObject(headers: ReadonlyArray<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of headers) {
    if (isForbiddenKey(k)) continue;
    out[k] = v;
  }
  return out;
}

function emitK6Suite(
  scenarios: readonly NormalizedLoadScenario[],
  cfg: LoadRunConfig,
  skippedInvariants: ReadonlyArray<{ id: string; reason: string }>,
  warnings: string[]
): string {
  const lines: string[] = [];
  lines.push(`// Generated by vibecode-anything load-export (k6)`);
  lines.push(`// Suite: ${sanitizeCommentLine(cfg.title)}`);
  lines.push(`// Target override: API_BASE_URL (default: ${sanitizeCommentLine(cfg.baseUrl)})`);
  lines.push(`// Auth override:   API_AUTH_HEADER (never hardcoded)`);

  if (cfg.includeSkippedComments && skippedInvariants.length > 0) {
    const summary = skippedInvariants
      .map((s) => `${sanitizeCommentLine(s.id)} (${sanitizeCommentLine(s.reason)})`)
      .join(", ");
    lines.push(`// Skipped invariants (${skippedInvariants.length}): ${summary}`);
  }

  lines.push("");
  lines.push(`import http from "k6/http";`);
  lines.push(`import { check, group } from "k6";`);
  lines.push("");
  lines.push(`const DEFAULT_BASE_URL = ${safeJsLiteral(cfg.baseUrl)};`);
  lines.push(`const BASE_URL = String(__ENV.API_BASE_URL || DEFAULT_BASE_URL).replace(/\\/+$/, "");`);
  lines.push(`const AUTH_HEADER = String(__ENV.API_AUTH_HEADER || "");`);
  lines.push("");

  const k6Options: Record<string, unknown> = {
    vus: cfg.vus
  };
  if (cfg.explicitIterations && !cfg.explicitDuration) {
    k6Options.iterations = cfg.iterations;
  } else {
    k6Options.duration = `${cfg.durationSec}s`;
    if (cfg.explicitIterations && cfg.explicitDuration) {
      warnings.push("k6 top-level options cannot combine duration and iterations; emitted duration.");
    }
  }

  k6Options.thresholds = cfg.strict
    ? {
        http_req_failed: ["rate==0"],
        http_req_duration: [`p(95)<${cfg.p95ThresholdMs}`, `p(99)<${cfg.p99ThresholdMs}`],
        checks: ["rate==1"]
      }
    : {
        http_req_failed: ["rate<0.05"],
        http_req_duration: [`p(95)<${cfg.p95ThresholdMs}`],
        checks: ["rate>0.95"]
      };

  lines.push(`export const options = ${JSON.stringify(k6Options, null, 2)};`);
  lines.push("");

  lines.push(`const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);`);
  lines.push("");
  lines.push(`function buildHeaders(baseHeaders) {`);
  lines.push(`  const out = {};`);
  lines.push(`  if (baseHeaders && typeof baseHeaders === "object") {`);
  lines.push(`    for (const key of Object.keys(baseHeaders)) {`);
  lines.push(`      if (!FORBIDDEN_KEYS.has(key)) out[key] = baseHeaders[key];`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (AUTH_HEADER) {`);
  lines.push(`    out["Authorization"] = AUTH_HEADER;`);
  lines.push(`  }`);
  lines.push(`  return out;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function tryParseJson(res) {`);
  lines.push(`  try {`);
  lines.push(`    return { ok: true, value: res.json() };`);
  lines.push(`  } catch {`);
  lines.push(`    return { ok: false, value: null };`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function hasOwn(obj, key) {`);
  lines.push(`  return obj !== null && typeof obj === "object" && !FORBIDDEN_KEYS.has(key) && Object.prototype.hasOwnProperty.call(obj, key);`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function matchesSubset(actual, expected) {`);
  lines.push(`  if (expected === null || typeof expected !== "object") {`);
  lines.push(`    return Object.is(actual, expected);`);
  lines.push(`  }`);
  lines.push(`  if (Array.isArray(expected)) {`);
  lines.push(`    if (!Array.isArray(actual) || actual.length < expected.length) return false;`);
  lines.push(`    for (let i = 0; i < expected.length; i++) {`);
  lines.push(`      if (!matchesSubset(actual[i], expected[i])) return false;`);
  lines.push(`    }`);
  lines.push(`    return true;`);
  lines.push(`  }`);
  lines.push(`  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;`);
  lines.push(`  for (const key of Object.keys(expected)) {`);
  lines.push(`    if (FORBIDDEN_KEYS.has(key)) continue;`);
  lines.push(`    if (!hasOwn(actual, key)) return false;`);
  lines.push(`    if (!matchesSubset(actual[key], expected[key])) return false;`);
  lines.push(`  }`);
  lines.push(`  return true;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function matchesType(value, expectedType) {`);
  lines.push(`  const allowed = Array.isArray(expectedType) ? expectedType : [expectedType];`);
  lines.push(`  return allowed.some((t) => {`);
  lines.push(`    if (t === "null") return value === null;`);
  lines.push(`    if (t === "array") return Array.isArray(value);`);
  lines.push(`    if (t === "object") return value !== null && typeof value === "object" && !Array.isArray(value);`);
  lines.push(`    if (t === "integer") return typeof value === "number" && Number.isInteger(value);`);
  lines.push(`    return typeof value === t;`);
  lines.push(`  });`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function matchesSchema(value, schema) {`);
  lines.push(`  if (!schema || typeof schema !== "object") return true;`);
  lines.push(`  if (schema.type && !matchesType(value, schema.type)) return false;`);
  lines.push(`  if (Object.prototype.hasOwnProperty.call(schema, "const") && !matchesSubset(value, schema.const)) return false;`);
  lines.push(`  if (Array.isArray(schema.enum) && !schema.enum.some((e) => matchesSubset(value, e))) return false;`);
  lines.push(`  if (Array.isArray(schema.required)) {`);
  lines.push(`    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;`);
  lines.push(`    for (const key of schema.required) {`);
  lines.push(`      if (!hasOwn(value, key)) return false;`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (schema.properties && value !== null && typeof value === "object" && !Array.isArray(value)) {`);
  lines.push(`    for (const key of Object.keys(schema.properties)) {`);
  lines.push(`      if (hasOwn(value, key) && !matchesSchema(value[key], schema.properties[key])) return false;`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (schema.items && Array.isArray(value)) {`);
  lines.push(`    for (const item of value) {`);
  lines.push(`      if (!matchesSchema(item, schema.items)) return false;`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  return true;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function queryJsonPath(root, expr) {`);
  lines.push(`  const cleaned = String(expr || "").replace(/^\\$\\.?/, "");`);
  lines.push(`  if (!cleaned) return { found: true, value: root };`);
  lines.push(`  const tokens = [];`);
  lines.push(`  const re = /([^.\\[\\]]+)|\\[(\\d+|"[^"]*"|'[^']*')\\]/g;`);
  lines.push(`  let m;`);
  lines.push(`  while ((m = re.exec(cleaned)) !== null) {`);
  lines.push(`    const raw = m[1] !== undefined ? m[1] : m[2];`);
  lines.push(`    tokens.push(raw.replace(/^["']|["']$/g, ""));`);
  lines.push(`  }`);
  lines.push(`  let cur = root;`);
  lines.push(`  for (const token of tokens) {`);
  lines.push(`    if (FORBIDDEN_KEYS.has(token) || cur === null || typeof cur !== "object") {`);
  lines.push(`      return { found: false, value: undefined };`);
  lines.push(`    }`);
  lines.push(`    if (Array.isArray(cur)) {`);
  lines.push(`      const idx = Number.parseInt(token, 10);`);
  lines.push(`      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false, value: undefined };`);
  lines.push(`      cur = cur[idx];`);
  lines.push(`    } else {`);
  lines.push(`      if (!hasOwn(cur, token)) return { found: false, value: undefined };`);
  lines.push(`      cur = cur[token];`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  return { found: true, value: cur };`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function getHeaderCI(headers, name) {`);
  lines.push(`  if (!headers || typeof headers !== "object") return undefined;`);
  lines.push(`  const target = name.toLowerCase();`);
  lines.push(`  for (const key of Object.keys(headers)) {`);
  lines.push(`    if (key.toLowerCase() === target) return String(headers[key]);`);
  lines.push(`  }`);
  lines.push(`  return undefined;`);
  lines.push(`}`);
  lines.push("");

  const serializedScenarios = scenarios.map((s) => ({
    id: s.id,
    label: s.label,
    method: s.method,
    requestPath: s.requestPath,
    headers: buildHeadersObject(s.headers),
    body: s.body ? s.body.text : null,
    expectedStatuses: s.expectedStatuses,
    expectedHeaders: s.expectedHeaders,
    bodyExact: s.bodyExact ?? null,
    bodyContains: s.bodyContains,
    jsonSubset: s.jsonSubset !== undefined ? s.jsonSubset : null,
    hasJsonSubset: s.jsonSubset !== undefined,
    jsonSchema: s.jsonSchema ?? null,
    jsonPaths: s.jsonPaths,
    maxLatencyMs: s.maxLatencyMs ?? null
  }));

  lines.push(`const SCENARIOS = ${safeJsLiteral(serializedScenarios)};`);
  lines.push("");
  lines.push(`export default function () {`);
  lines.push(`  for (const sc of SCENARIOS) {`);
  lines.push(`    group(sc.label, () => {`);
  lines.push(`      const url = BASE_URL + sc.requestPath;`);
  lines.push(`      const res = http.request(sc.method, url, sc.body, {`);
  lines.push(`        headers: buildHeaders(sc.headers),`);
  lines.push(`        tags: { scenario: sc.id }`);
  lines.push(`      });`);
  lines.push(`      const checks = {};`);
  lines.push(`      if (sc.expectedStatuses.length > 0) {`);
  lines.push(`        checks["status matches contract"] = (r) => sc.expectedStatuses.includes(r.status);`);
  lines.push(`      } else {`);
  lines.push(`        checks["status is 2xx/3xx"] = (r) => r.status >= 200 && r.status < 400;`);
  lines.push(`      }`);
  lines.push(`      for (const [hName, hVal] of sc.expectedHeaders) {`);
  lines.push(`        checks["header " + hName] = (r) => {`);
  lines.push(`          const actual = getHeaderCI(r.headers, hName);`);
  lines.push(`          return typeof actual === "string" && actual.toLowerCase().includes(hVal.toLowerCase());`);
  lines.push(`        };`);
  lines.push(`      }`);
  lines.push(`      if (sc.bodyExact !== null) {`);
  lines.push(`        checks["body matches exact"] = (r) => String(r.body ?? "") === sc.bodyExact;`);
  lines.push(`      }`);
  lines.push(`      for (const needle of sc.bodyContains) {`);
  lines.push(`        checks["body contains " + needle] = (r) => String(r.body ?? "").includes(needle);`);
  lines.push(`      }`);
  lines.push(`      const needsJson = sc.hasJsonSubset || sc.jsonSchema !== null || sc.jsonPaths.length > 0;`);
  lines.push(`      if (needsJson) {`);
  lines.push(`        const parsed = tryParseJson(res);`);
  lines.push(`        checks["valid JSON body"] = () => parsed.ok;`);
  lines.push(`        if (sc.hasJsonSubset) {`);
  lines.push(`          checks["matches jsonSubset"] = () => parsed.ok && matchesSubset(parsed.value, sc.jsonSubset);`);
  lines.push(`        }`);
  lines.push(`        if (sc.jsonSchema !== null) {`);
  lines.push(`          checks["matches jsonSchema"] = () => parsed.ok && matchesSchema(parsed.value, sc.jsonSchema);`);
  lines.push(`        }`);
  lines.push(`        for (const jp of sc.jsonPaths) {`);
  lines.push(`          checks["jsonPath " + jp.path] = () => {`);
  lines.push(`            if (!parsed.ok) return false;`);
  lines.push(`            const q = queryJsonPath(parsed.value, jp.path);`);
  lines.push(`            if (!q.found) return false;`);
  lines.push(`            if (Object.prototype.hasOwnProperty.call(jp, "equals") && !matchesSubset(q.value, jp.equals)) return false;`);
  lines.push(`            if (typeof jp.matches === "string") {`);
  lines.push(`              try { return new RegExp(jp.matches).test(String(q.value ?? "")); } catch { return false; }`);
  lines.push(`            }`);
  lines.push(`            return true;`);
  lines.push(`          };`);
  lines.push(`        }`);
  lines.push(`      }`);
  lines.push(`      if (typeof sc.maxLatencyMs === "number") {`);
  lines.push(`        checks["latency <= " + sc.maxLatencyMs + "ms"] = (r) => Boolean(r.timings && r.timings.duration <= sc.maxLatencyMs);`);
  lines.push(`      }`);
  lines.push(`      check(res, checks);`);
  lines.push(`    });`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push("");

  return lines.join("\n");
}

function normalizeArtilleryJsonPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("$")) return trimmed;
  return trimmed.startsWith("[") ? `$${trimmed}` : `$.${trimmed}`;
}

function escapeRegexpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function emitArtillerySuite(
  scenarios: readonly NormalizedLoadScenario[],
  cfg: LoadRunConfig,
  skippedInvariants: ReadonlyArray<{ id: string; reason: string }>
): string {
  const phase: Record<string, unknown> = {
    duration: cfg.durationSec,
    name: "Contract load phase"
  };
  if (cfg.explicitIterations && !cfg.explicitDuration) {
    phase.arrivalCount = cfg.iterations;
    phase.maxVusers = cfg.vus;
  } else {
    phase.arrivalRate = cfg.vus;
  }

  const configObj: Record<string, unknown> = {
    target: "{{$processEnvironment.API_BASE_URL}}",
    phases: [phase],
    defaults: {
      headers: {
        Authorization: "{{$processEnvironment.API_AUTH_HEADER}}"
      }
    },
    plugins: {
      expect: {}
    }
  };

  if (cfg.strict) {
    configObj.ensure = {
      maxErrorRate: 0,
      p95: cfg.p95ThresholdMs,
      p99: cfg.p99ThresholdMs,
      thresholds: [
        { "http.response_time.p95": cfg.p95ThresholdMs },
        { "http.response_time.p99": cfg.p99ThresholdMs }
      ]
    };
  }

  const artilleryScenarios = scenarios.map((sc, scIdx) => {
    const stepConfig: Record<string, unknown> = {
      url: sc.requestPath
    };

    const reqHeaders = buildHeadersObject(sc.headers);
    if (Object.keys(reqHeaders).length > 0) {
      stepConfig.headers = reqHeaders;
    }

    if (sc.body) {
      if (sc.body.isJson && sc.body.parsedJson !== undefined) {
        stepConfig.json = sc.body.parsedJson;
      } else {
        stepConfig.body = sc.body.text;
      }
    }

    const captures: Array<Record<string, unknown>> = [];
    const expects: Array<Record<string, unknown>> = [];
    const seenProps = new Set<string>();
    let captureIdx = 0;

    if (sc.expectedStatuses.length === 1) {
      expects.push({ statusCode: sc.expectedStatuses[0] });
    } else if (sc.expectedStatuses.length > 1) {
      expects.push({ statusCode: sc.expectedStatuses });
    }

    for (const [hName, hVal] of sc.expectedHeaders) {
      if (hName.toLowerCase() === "content-type") {
        expects.push({ contentType: hVal.split(";")[0]?.trim() || hVal });
      } else {
        expects.push({ headerEquals: [hName, hVal] });
      }
    }

    if (isRecord(sc.jsonSubset)) {
      for (const [key, val] of Object.entries(sc.jsonSubset)) {
        if (isForbiddenKey(key)) continue;
        if (!seenProps.has(key)) {
          expects.push({ hasProperty: key });
          seenProps.add(key);
        }
        if (
          typeof val === "string" ||
          typeof val === "number" ||
          typeof val === "boolean"
        ) {
          const varName = `s${scIdx}_field_${captureIdx++}`;
          const jsonPropExpr = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
            ? `$.${key}`
            : `$[${JSON.stringify(key)}]`;
          captures.push({ json: jsonPropExpr, as: varName });
          expects.push({ equals: [`{{ ${varName} }}`, val] });
        }
      }
    }

    if (sc.jsonSchema?.required) {
      for (const reqKey of sc.jsonSchema.required) {
        if (isForbiddenKey(reqKey) || seenProps.has(reqKey)) continue;
        expects.push({ hasProperty: reqKey });
        seenProps.add(reqKey);
      }
    }

    for (const jp of sc.jsonPaths) {
      const varName = `s${scIdx}_jp_${captureIdx++}`;
      const jsonExpr = normalizeArtilleryJsonPath(jp.path);
      captures.push({ json: jsonExpr, as: varName });
      if (jp.equals !== undefined) {
        if (
          typeof jp.equals === "string" ||
          typeof jp.equals === "number" ||
          typeof jp.equals === "boolean"
        ) {
          expects.push({ equals: [`{{ ${varName} }}`, jp.equals] });
        }
      } else if (jp.matches) {
        expects.push({ matchesRegexp: jp.matches });
      }
    }

    for (const needle of sc.bodyContains) {
      expects.push({ matchesRegexp: escapeRegexpLiteral(needle) });
    }

    if (captures.length > 0) {
      stepConfig.capture = captures;
    }
    if (expects.length > 0) {
      stepConfig.expect = expects;
    }

    const methodLower = sc.method.toLowerCase();
    const flowStep: Record<string, unknown> = {};
    flowStep[methodLower] = stepConfig;

    return {
      name: sc.label,
      flow: [flowStep]
    };
  });

  const doc: Record<string, unknown> = {
    config: configObj,
    scenarios: artilleryScenarios
  };

  const commentLines: string[] = [
    `# Generated by vibecode-anything load-export (artillery)`,
    `# Suite: ${sanitizeCommentLine(cfg.title)}`,
    `# Default target (set API_BASE_URL): ${sanitizeCommentLine(cfg.baseUrl)}`,
    `# Optional auth header: API_AUTH_HEADER`
  ];

  if (cfg.includeSkippedComments && skippedInvariants.length > 0) {
    const summary = skippedInvariants
      .map((s) => `${sanitizeCommentLine(s.id)} (${sanitizeCommentLine(s.reason)})`)
      .join(", ");
    commentLines.push(`# Skipped invariants (${skippedInvariants.length}): ${summary}`);
  }

  return `${commentLines.join("\n")}\n${serializeYaml(doc)}`;
}

function emitNodeBenchSuite(
  scenarios: readonly NormalizedLoadScenario[],
  cfg: LoadRunConfig,
  skippedInvariants: ReadonlyArray<{ id: string; reason: string }>
): string {
  const lines: string[] = [];
  lines.push(`// Generated by vibecode-anything load-export (node-bench)`);
  lines.push(`// Suite: ${sanitizeCommentLine(cfg.title)}`);
  lines.push(`// Runtime env: API_BASE_URL, API_AUTH_HEADER, LOAD_VUS, LOAD_ITERATIONS, LOAD_TIMEOUT_MS`);

  if (cfg.includeSkippedComments && skippedInvariants.length > 0) {
    const summary = skippedInvariants
      .map((s) => `${sanitizeCommentLine(s.id)} (${sanitizeCommentLine(s.reason)})`)
      .join(", ");
    lines.push(`// Skipped invariants (${skippedInvariants.length}): ${summary}`);
  }

  const serializedScenarios = scenarios.map((s) => ({
    id: s.id,
    label: s.label,
    method: s.method,
    requestPath: s.requestPath,
    headers: buildHeadersObject(s.headers),
    body: s.body ? s.body.text : null,
    expectedStatuses: s.expectedStatuses,
    expectedHeaders: s.expectedHeaders,
    bodyExact: s.bodyExact ?? null,
    bodyContains: s.bodyContains,
    jsonSubset: s.jsonSubset !== undefined ? s.jsonSubset : null,
    hasJsonSubset: s.jsonSubset !== undefined,
    jsonSchema: s.jsonSchema ?? null,
    jsonPaths: s.jsonPaths,
    maxLatencyMs: s.maxLatencyMs ?? null
  }));

  lines.push("");
  lines.push(`const SUITE_TITLE = ${safeJsLiteral(cfg.title)};`);
  lines.push(`const DEFAULT_BASE_URL = ${safeJsLiteral(cfg.baseUrl)};`);
  lines.push(`const STRICT = ${cfg.strict ? "true" : "false"};`);
  lines.push(`const DEFAULT_VUS = ${cfg.vus};`);
  lines.push(`const DEFAULT_ITERATIONS = ${cfg.iterations};`);
  lines.push(`const MAX_P95_MS = ${cfg.p95ThresholdMs};`);
  lines.push(`const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);`);
  lines.push(`const SCENARIOS = ${safeJsLiteral(serializedScenarios)};`);
  lines.push("");
  lines.push(`function parsePositiveInt(raw, fallback) {`);
  lines.push(`  const parsed = Number.parseInt(String(raw || ""), 10);`);
  lines.push(`  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function hasOwn(obj, key) {`);
  lines.push(`  return obj !== null && typeof obj === "object" && !FORBIDDEN_KEYS.has(key) && Object.prototype.hasOwnProperty.call(obj, key);`);
  lines.push(`}`);
  lines.push("");
  lines.push('const HEADER_NAME_RE = /^[!#$%&\'*+\\-.^_`|~0-9A-Za-z]+$/;');
  lines.push("");
  lines.push("function parseAuthHeader(rawAuth) {");
  lines.push('  if (typeof rawAuth !== "string" || !rawAuth.trim()) return null;');
  lines.push("  if (/[\\r\\n\\0]/.test(rawAuth)) {");
  lines.push('    throw new Error("Invalid API_AUTH_HEADER: control characters are not allowed.");');
  lines.push("  }");
  lines.push("  const trimmed = rawAuth.trim();");
  lines.push('  const colonIdx = trimmed.indexOf(":");');
  lines.push("  if (colonIdx >= 0) {");
  lines.push("    const name = trimmed.slice(0, colonIdx).trim();");
  lines.push("    const value = trimmed.slice(colonIdx + 1).trim();");
  lines.push("    if (!HEADER_NAME_RE.test(name) || FORBIDDEN_KEYS.has(name) || FORBIDDEN_KEYS.has(name.toLowerCase()) || !value) {");
  lines.push('      throw new Error("Invalid API_AUTH_HEADER: forbidden or malformed header name/value.");');
  lines.push("    }");
  lines.push("    return { name, value };");
  lines.push("  }");
  lines.push('  return { name: "Authorization", value: trimmed };');
  lines.push("}");
  lines.push("");
  lines.push("function parseTargetBaseUrl(rawUrl) {");
  lines.push('  const parsed = new URL(String(rawUrl || "").trim());');
  lines.push('  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {');
  lines.push('    throw new Error("Invalid API_BASE_URL protocol: only http: and https: are allowed.");');
  lines.push("  }");
  lines.push('  parsed.username = "";');
  lines.push('  parsed.password = "";');
  lines.push('  parsed.search = "";');
  lines.push('  parsed.hash = "";');
  lines.push('  const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\\/+$/, "");');
  lines.push("  const safeBaseUrl = parsed.origin + cleanPath;");
  lines.push('  const basePrefix = cleanPath ? cleanPath + "/" : "/";');
  lines.push('  const baseExact = cleanPath || "/";');
  lines.push("  return { safeBaseUrl, baseOrigin: parsed.origin, basePrefix, baseExact };");
  lines.push("}");
  lines.push("");
  lines.push(`function buildHeaders(baseHeaders, parsedAuth) {`);
  lines.push(`  const out = Object.create(null);`);
  lines.push(`  if (baseHeaders && typeof baseHeaders === "object") {`);
  lines.push(`    for (const key of Object.keys(baseHeaders)) {`);
  lines.push(`      if (!FORBIDDEN_KEYS.has(key)) out[key] = baseHeaders[key];`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (parsedAuth) {`);
  lines.push(`    const lower = parsedAuth.name.toLowerCase();`);
  lines.push(`    for (const existing of Object.keys(out)) {`);
  lines.push(`      if (existing.toLowerCase() === lower) {`);
  lines.push(`        delete out[existing];`);
  lines.push(`      }`);
  lines.push(`    }`);
  lines.push(`    out[parsedAuth.name] = parsedAuth.value;`);
  lines.push(`  }`);
  lines.push(`  return out;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function matchesSubset(actual, expected) {`);
  lines.push(`  if (expected === null || typeof expected !== "object") {`);
  lines.push(`    return Object.is(actual, expected);`);
  lines.push(`  }`);
  lines.push(`  if (Array.isArray(expected)) {`);
  lines.push(`    if (!Array.isArray(actual) || actual.length < expected.length) return false;`);
  lines.push(`    for (let i = 0; i < expected.length; i++) {`);
  lines.push(`      if (!matchesSubset(actual[i], expected[i])) return false;`);
  lines.push(`    }`);
  lines.push(`    return true;`);
  lines.push(`  }`);
  lines.push(`  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;`);
  lines.push(`  for (const key of Object.keys(expected)) {`);
  lines.push(`    if (FORBIDDEN_KEYS.has(key)) continue;`);
  lines.push(`    if (!hasOwn(actual, key)) return false;`);
  lines.push(`    if (!matchesSubset(actual[key], expected[key])) return false;`);
  lines.push(`  }`);
  lines.push(`  return true;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function matchesType(value, expectedType) {`);
  lines.push(`  const allowed = Array.isArray(expectedType) ? expectedType : [expectedType];`);
  lines.push(`  return allowed.some((t) => {`);
  lines.push(`    if (t === "null") return value === null;`);
  lines.push(`    if (t === "array") return Array.isArray(value);`);
  lines.push(`    if (t === "object") return value !== null && typeof value === "object" && !Array.isArray(value);`);
  lines.push(`    if (t === "integer") return typeof value === "number" && Number.isInteger(value);`);
  lines.push(`    return typeof value === t;`);
  lines.push(`  });`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function matchesSchema(value, schema) {`);
  lines.push(`  if (!schema || typeof schema !== "object") return true;`);
  lines.push(`  if (schema.type && !matchesType(value, schema.type)) return false;`);
  lines.push(`  if (hasOwn(schema, "const") && !matchesSubset(value, schema.const)) return false;`);
  lines.push(`  if (Array.isArray(schema.enum) && !schema.enum.some((e) => matchesSubset(value, e))) return false;`);
  lines.push(`  if (typeof value === "string") {`);
  lines.push(`    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;`);
  lines.push(`    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;`);
  lines.push(`  }`);
  lines.push(`  if (typeof value === "number") {`);
  lines.push(`    if (typeof schema.minimum === "number" && value < schema.minimum) return false;`);
  lines.push(`    if (typeof schema.maximum === "number" && value > schema.maximum) return false;`);
  lines.push(`  }`);
  lines.push(`  if (Array.isArray(value)) {`);
  lines.push(`    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;`);
  lines.push(`    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;`);
  lines.push(`    if (schema.items) {`);
  lines.push(`      for (const item of value) {`);
  lines.push(`        if (!matchesSchema(item, schema.items)) return false;`);
  lines.push(`      }`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (Array.isArray(schema.required)) {`);
  lines.push(`    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;`);
  lines.push(`    for (const key of schema.required) {`);
  lines.push(`      if (!hasOwn(value, key)) return false;`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (schema.properties && value !== null && typeof value === "object" && !Array.isArray(value)) {`);
  lines.push(`    for (const key of Object.keys(schema.properties)) {`);
  lines.push(`      if (hasOwn(value, key) && !matchesSchema(value[key], schema.properties[key])) return false;`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  return true;`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function queryJsonPath(root, expr) {`);
  lines.push(`  const cleaned = String(expr || "").replace(/^\\$\\.?/, "");`);
  lines.push(`  if (!cleaned) return { found: true, value: root };`);
  lines.push(`  const tokens = [];`);
  lines.push(`  const re = /([^.\\[\\]]+)|\\[(\\d+|"[^"]*"|'[^']*')\\]/g;`);
  lines.push(`  let m;`);
  lines.push(`  while ((m = re.exec(cleaned)) !== null) {`);
  lines.push(`    const raw = m[1] !== undefined ? m[1] : m[2];`);
  lines.push(`    tokens.push(raw.replace(/^["']|["']$/g, ""));`);
  lines.push(`  }`);
  lines.push(`  let cur = root;`);
  lines.push(`  for (const token of tokens) {`);
  lines.push(`    if (FORBIDDEN_KEYS.has(token) || cur === null || typeof cur !== "object") {`);
  lines.push(`      return { found: false, value: undefined };`);
  lines.push(`    }`);
  lines.push(`    if (Array.isArray(cur)) {`);
  lines.push(`      const idx = Number.parseInt(token, 10);`);
  lines.push(`      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false, value: undefined };`);
  lines.push(`      cur = cur[idx];`);
  lines.push(`    } else {`);
  lines.push(`      if (!hasOwn(cur, token)) return { found: false, value: undefined };`);
  lines.push(`      cur = cur[token];`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  return { found: true, value: cur };`);
  lines.push(`}`);
  lines.push("");
  lines.push(`function percentile(sorted, p) {`);
  lines.push(`  if (sorted.length === 0) return 0;`);
  lines.push(`  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));`);
  lines.push(`  return Number(sorted[idx].toFixed(3));`);
  lines.push(`}`);
  lines.push("");
  lines.push(`async function executeScenario(sc, baseInfo, parsedAuth, timeoutMs) {`);
  lines.push(`  const targetUrl = new URL(baseInfo.safeBaseUrl + sc.requestPath);`);
  lines.push('  if (targetUrl.origin !== baseInfo.baseOrigin || (baseInfo.basePrefix !== "/" && targetUrl.pathname !== baseInfo.baseExact && !targetUrl.pathname.startsWith(baseInfo.basePrefix))) {');
  lines.push('    throw new Error("Resolved request URL escapes configured API_BASE_URL base path.");');
  lines.push("  }");
  lines.push(`  const init = {`);
  lines.push(`    method: sc.method,`);
  lines.push(`    headers: buildHeaders(sc.headers, parsedAuth),`);
  lines.push(`    signal: AbortSignal.timeout(timeoutMs)`);
  lines.push(`  };`);
  lines.push(`  if (sc.body !== null && sc.method !== "GET" && sc.method !== "HEAD") {`);
  lines.push(`    init.body = sc.body;`);
  lines.push(`  }`);
  lines.push(`  const t0 = performance.now();`);
  lines.push(`  let res;`);
  lines.push(`  let rawText = "";`);
  lines.push(`  try {`);
  lines.push(`    res = await fetch(targetUrl.toString(), init);`);
  lines.push(`    rawText = await res.text();`);
  lines.push(`  } catch (err) {`);
  lines.push(`    const durationMs = performance.now() - t0;`);
  lines.push(`    return { ok: false, durationMs, error: sc.id + ": request error: " + (err && err.message ? err.message : String(err)) };`);
  lines.push(`  }`);
  lines.push(`  const durationMs = performance.now() - t0;`);
  lines.push(`  const errors = [];`);
  lines.push(`  if (sc.expectedStatuses.length > 0) {`);
  lines.push(`    if (!sc.expectedStatuses.includes(res.status)) {`);
  lines.push(`      errors.push("expected status " + sc.expectedStatuses.join("|") + ", got " + res.status);`);
  lines.push(`    }`);
  lines.push(`  } else if (res.status < 200 || res.status >= 400) {`);
  lines.push(`    errors.push("unexpected status " + res.status);`);
  lines.push(`  }`);
  lines.push(`  for (const [hName, hVal] of sc.expectedHeaders) {`);
  lines.push(`    const actual = res.headers.get(hName);`);
  lines.push(`    if (typeof actual !== "string" || !actual.toLowerCase().includes(hVal.toLowerCase())) {`);
  lines.push(`      errors.push("header " + hName + " mismatch");`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (sc.bodyExact !== null && rawText !== sc.bodyExact) {`);
  lines.push(`    errors.push("bodyExact mismatch");`);
  lines.push(`  }`);
  lines.push(`  for (const needle of sc.bodyContains) {`);
  lines.push(`    if (!rawText.includes(needle)) {`);
  lines.push(`      errors.push("body missing substring: " + needle);`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  const needsJson = sc.hasJsonSubset || sc.jsonSchema !== null || sc.jsonPaths.length > 0;`);
  lines.push(`  if (needsJson) {`);
  lines.push(`    let parsed;`);
  lines.push(`    let jsonOk = true;`);
  lines.push(`    try {`);
  lines.push(`      parsed = JSON.parse(rawText);`);
  lines.push(`    } catch {`);
  lines.push(`      jsonOk = false;`);
  lines.push(`      errors.push("invalid JSON response body");`);
  lines.push(`    }`);
  lines.push(`    if (jsonOk) {`);
  lines.push(`      if (sc.hasJsonSubset && !matchesSubset(parsed, sc.jsonSubset)) {`);
  lines.push(`        errors.push("jsonSubset mismatch");`);
  lines.push(`      }`);
  lines.push(`      if (sc.jsonSchema !== null && !matchesSchema(parsed, sc.jsonSchema)) {`);
  lines.push(`        errors.push("jsonSchema mismatch");`);
  lines.push(`      }`);
  lines.push(`      for (const jp of sc.jsonPaths) {`);
  lines.push(`        const q = queryJsonPath(parsed, jp.path);`);
  lines.push(`        if (!q.found) {`);
  lines.push(`          errors.push("jsonPath missing: " + jp.path);`);
  lines.push(`          continue;`);
  lines.push(`        }`);
  lines.push(`        if (hasOwn(jp, "equals") && !matchesSubset(q.value, jp.equals)) {`);
  lines.push(`          errors.push("jsonPath equals mismatch: " + jp.path);`);
  lines.push(`        }`);
  lines.push(`        if (typeof jp.matches === "string") {`);
  lines.push(`          try {`);
  lines.push(`            if (!new RegExp(jp.matches).test(String(q.value ?? ""))) {`);
  lines.push(`              errors.push("jsonPath regex mismatch: " + jp.path);`);
  lines.push(`            }`);
  lines.push(`          } catch {`);
  lines.push(`            errors.push("invalid jsonPath regex: " + jp.path);`);
  lines.push(`          }`);
  lines.push(`        }`);
  lines.push(`      }`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  if (typeof sc.maxLatencyMs === "number" && durationMs > sc.maxLatencyMs) {`);
  lines.push(`    errors.push("latency " + durationMs.toFixed(1) + "ms exceeded " + sc.maxLatencyMs + "ms");`);
  lines.push(`  }`);
  lines.push(`  return { ok: errors.length === 0, durationMs, error: errors.length > 0 ? sc.id + ": " + errors.join("; ") : null };`);
  lines.push(`}`);
  lines.push("");
  lines.push(`async function main() {`);
  lines.push(`  const rawBaseUrl = String(process.env.API_BASE_URL || DEFAULT_BASE_URL);`);
  lines.push(`  const rawAuthHeader = process.env.API_AUTH_HEADER;`);
  lines.push(`  let baseInfo;`);
  lines.push(`  let parsedAuth;`);
  lines.push(`  try {`);
  lines.push(`    baseInfo = parseTargetBaseUrl(rawBaseUrl);`);
  lines.push(`    parsedAuth = parseAuthHeader(rawAuthHeader);`);
  lines.push(`  } catch (err) {`);
  lines.push(`    const msg = err && err.message ? err.message : String(err);`);
  lines.push(`    console.error(msg);`);
  lines.push(`    process.exitCode = 1;`);
  lines.push(`    return;`);
  lines.push(`  }`);
  lines.push(`  const baseUrl = baseInfo.safeBaseUrl;`);
  lines.push(`  const vus = parsePositiveInt(process.env.LOAD_VUS, DEFAULT_VUS);`);
  lines.push(`  const iterations = parsePositiveInt(process.env.LOAD_ITERATIONS, DEFAULT_ITERATIONS);`);
  lines.push(`  const timeoutMs = parsePositiveInt(process.env.LOAD_TIMEOUT_MS, 15000);`);
  lines.push(`  const latencies = [];`);
  lines.push(`  const failures = [];`);
  lines.push(`  let passedRequests = 0;`);
  lines.push(`  let failedRequests = 0;`);
  lines.push(`  let nextIteration = 0;`);
  lines.push(`  const wallStart = performance.now();`);
  lines.push(`  const workerCount = SCENARIOS.length === 0 ? 0 : Math.min(vus, iterations);`);
  lines.push(`  async function worker() {`);
  lines.push(`    while (true) {`);
  lines.push(`      const iter = nextIteration++;`);
  lines.push(`      if (iter >= iterations) break;`);
  lines.push(`      for (const sc of SCENARIOS) {`);
  lines.push(`        const outcome = await executeScenario(sc, baseInfo, parsedAuth, timeoutMs);`);
  lines.push(`        latencies.push(outcome.durationMs);`);
  lines.push(`        if (outcome.ok) {`);
  lines.push(`          passedRequests += 1;`);
  lines.push(`        } else {`);
  lines.push(`          failedRequests += 1;`);
  lines.push(`          if (failures.length < 20 && outcome.error) failures.push(outcome.error);`);
  lines.push(`        }`);
  lines.push(`      }`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  await Promise.all(Array.from({ length: workerCount }, () => worker()));`);
  lines.push(`  const wallDurationMs = Math.max(0.001, performance.now() - wallStart);`);
  lines.push(`  latencies.sort((a, b) => a - b);`);
  lines.push(`  const totalRequests = passedRequests + failedRequests;`);
  lines.push(`  const avgMs = latencies.length > 0 ? latencies.reduce((acc, v) => acc + v, 0) / latencies.length : 0;`);
  lines.push(`  const latencyMs = {`);
  lines.push(`    min: latencies.length > 0 ? Number(latencies[0].toFixed(3)) : 0,`);
  lines.push(`    p50: percentile(latencies, 50),`);
  lines.push(`    p95: percentile(latencies, 95),`);
  lines.push(`    p99: percentile(latencies, 99),`);
  lines.push(`    max: latencies.length > 0 ? Number(latencies[latencies.length - 1].toFixed(3)) : 0,`);
  lines.push(`    avg: Number(avgMs.toFixed(3))`);
  lines.push(`  };`);
  lines.push(`  const errorRate = totalRequests > 0 ? Number((failedRequests / totalRequests).toFixed(6)) : 0;`);
  lines.push(`  const rps = Number((totalRequests / (wallDurationMs / 1000)).toFixed(2));`);
  lines.push(`  const thresholdPassed = failedRequests === 0 && (!STRICT || latencyMs.p95 <= MAX_P95_MS);`);
  lines.push(`  const summary = {`);
  lines.push(`    title: SUITE_TITLE,`);
  lines.push(`    format: "node-bench",`);
  lines.push(`    baseUrl,`);
  lines.push(`    strict: STRICT,`);
  lines.push(`    vus,`);
  lines.push(`    iterations,`);
  lines.push(`    scenarios: SCENARIOS.length,`);
  lines.push(`    totalRequests,`);
  lines.push(`    passedRequests,`);
  lines.push(`    failedRequests,`);
  lines.push(`    errorRate,`);
  lines.push(`    durationMs: Number(wallDurationMs.toFixed(2)),`);
  lines.push(`    rps,`);
  lines.push(`    latencyMs,`);
  lines.push(`    thresholds: {`);
  lines.push(`      maxErrorRate: 0,`);
  lines.push(`      maxP95Ms: MAX_P95_MS,`);
  lines.push(`      passed: thresholdPassed`);
  lines.push(`    },`);
  lines.push(`    failures`);
  lines.push(`  };`);
  lines.push(`  console.log(JSON.stringify(summary, null, 2));`);
  lines.push(`  if (!thresholdPassed) {`);
  lines.push(`    process.exitCode = 1;`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push("");
  lines.push(`main().catch((err) => {`);
  lines.push(`  console.error(err && err.message ? err.message : String(err));`);
  lines.push(`  process.exitCode = 1;`);
  lines.push(`});`);
  lines.push("");

  return lines.join("\n");
}

function fileExtensionFor(format: LoadExportFormat): string {
  if (format === "k6") return ".js";
  if (format === "artillery") return ".yml";
  return ".mjs";
}

/**
 * Compile visible HTTP (and optional web_route) invariants into a load/performance suite
 * for Grafana k6, Artillery v2, or a self-contained zero-dependency Node benchmark runner.
 */
export function exportLoadSuite(
  contract: ContractV02,
  options: ExportLoadOptions = {}
): ExportLoadResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportLoadSuite requires a valid contract object with an invariants array."
    );
  }

  const formatRaw = options.format ?? "k6";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported load export format "${String(formatRaw)}". Supported formats: k6, artillery, node-bench.`
    );
  }
  const format = formatRaw as LoadExportFormat;
  const strict = options.strict === true;
  const includeWebRoutes = options.includeWebRoutes !== false;
  const includeSkippedComments = options.includeSkippedComments !== false;

  const vus = validatePositiveInt(options.vus, "vus", DEFAULT_VUS, MAX_VUS);
  const durationSec = validatePositiveInt(
    options.durationSec,
    "durationSec",
    DEFAULT_DURATION_SEC,
    MAX_DURATION_SEC
  );
  const defaultIterations = Math.max(vus, DEFAULT_NODE_BENCH_ITERATIONS);
  const iterations = validatePositiveInt(
    options.iterations,
    "iterations",
    defaultIterations,
    MAX_ITERATIONS
  );

  const warnings: string[] = [];
  const baseUrl = resolveBaseUrl(contract, options, warnings);

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) &&
      typeof contract.target.name === "string" &&
      contract.target.name.trim()) ||
    DEFAULT_TITLE;
  const title = sanitizeSingleLine(rawTitle) || DEFAULT_TITLE;

  const scenarios: NormalizedLoadScenario[] = [];
  const skippedInvariants: Array<{ id: string; reason: string }> = [];

  for (let i = 0; i < contract.invariants.length; i++) {
    const inv = contract.invariants[i];
    if (!isRecord(inv)) continue;

    // 100% Holdout Invisibility: holdouts never appear in scenarios, skippedInvariants, warnings, or comments.
    if (inv.holdout === true) {
      continue;
    }

    const fallbackId = `inv-${i + 1}`;
    const invId =
      sanitizeSingleLine(typeof inv.id === "string" && inv.id.trim() ? inv.id.trim() : fallbackId) ||
      fallbackId;
    const invType = typeof inv.type === "string" ? inv.type : "unknown";

    if (invType === "http") {
      const normalized = normalizeScenario(inv, "http", fallbackId, warnings);
      if (normalized.scenario) {
        scenarios.push(normalized.scenario);
      } else {
        skippedInvariants.push({
          id: invId,
          reason: normalized.skipReason || "invalid HTTP invariant"
        });
      }
      continue;
    }

    if (invType === "web_route") {
      if (!includeWebRoutes) {
        skippedInvariants.push({
          id: invId,
          reason: "web_route excluded (includeWebRoutes=false)"
        });
        continue;
      }
      const normalized = normalizeScenario(inv, "web_route", fallbackId, warnings);
      if (normalized.scenario) {
        scenarios.push(normalized.scenario);
      } else {
        skippedInvariants.push({
          id: invId,
          reason: normalized.skipReason || "invalid web_route invariant"
        });
      }
      continue;
    }

    skippedInvariants.push({
      id: invId,
      reason: `unsupported invariant type: ${sanitizeSingleLine(invType) || "unknown"}`
    });
  }

  if (scenarios.length === 0) {
    warnings.push("No exportable HTTP or web_route invariants found in contract.");
  }

  const { p95ThresholdMs, p99ThresholdMs } = resolveLatencyThresholds(scenarios, strict);

  const runConfig: LoadRunConfig = {
    title,
    baseUrl,
    strict,
    vus,
    durationSec,
    iterations,
    explicitDuration: options.durationSec !== undefined,
    explicitIterations: options.iterations !== undefined,
    includeSkippedComments,
    p95ThresholdMs,
    p99ThresholdMs
  };

  let content: string;
  if (format === "k6") {
    content = emitK6Suite(scenarios, runConfig, skippedInvariants, warnings);
  } else if (format === "artillery") {
    content = emitArtillerySuite(scenarios, runConfig, skippedInvariants);
  } else {
    content = emitNodeBenchSuite(scenarios, runConfig, skippedInvariants);
  }

  return {
    format,
    content,
    fileExtension: fileExtensionFor(format),
    scenarioCount: scenarios.length,
    skippedInvariants,
    warnings
  };
}

/**
 * Export and atomically write a load-testing suite to disk (temp file + rename in target directory).
 */
export function writeLoadSuite(
  contract: ContractV02,
  outPath: string,
  options: ExportLoadOptions = {}
): ExportLoadResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeLoadSuite requires a valid non-empty outPath without NUL bytes."
    );
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Cannot write load suite: "${resolvedOut}" is a directory.`,
      { fallbackHint: "Pass a file path rather than a directory." }
    );
  }
  const result = exportLoadSuite(contract, options);
  const parentDir = path.dirname(resolvedOut);
  fs.mkdirSync(parentDir, { recursive: true });

  const tmpPath = path.join(
    parentDir,
    `.${path.basename(resolvedOut)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );

  try {
    fs.writeFileSync(tmpPath, result.content, "utf8");
    fs.renameSync(tmpPath, resolvedOut);
  } catch (err: unknown) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return result;
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

/**
 * Format a concise, sanitized terminal summary for a load-suite export result.
 */
export function formatPrettyLoadExport(
  result: ExportLoadResult,
  outPath?: string,
  color?: boolean
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[LOAD EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const fmtLabel = style(`${result.format} (${result.fileExtension})`, ANSI.bold, useColor);
  lines.push(`${banner} ${fmtLabel}`);

  if (typeof outPath === "string" && outPath.trim().length > 0) {
    lines.push(`Output:          ${sanitizeSingleLine(outPath)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const scenarioLabel = result.scenarioCount === 1 ? "scenario" : "scenarios";
  const summaryParts = [`${result.scenarioCount} ${scenarioLabel}`];
  if (result.skippedInvariants.length > 0) {
    summaryParts.push(`${result.skippedInvariants.length} skipped`);
  }
  summaryParts.push(`${totalBytes} bytes`);
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (result.skippedInvariants.length > 0) {
    lines.push("Skipped:");
    for (const item of result.skippedInvariants.slice(0, MAX_PRETTY_SKIPPED)) {
      const safeId = sanitizeSingleLine(item.id) || "unknown";
      const safeReason = sanitizeSingleLine(item.reason) || "skipped";
      lines.push(`  - ${safeId}: ${style(safeReason, ANSI.dim, useColor)}`);
    }
    if (result.skippedInvariants.length > MAX_PRETTY_SKIPPED) {
      lines.push(
        `  ${style(`... and ${result.skippedInvariants.length - MAX_PRETTY_SKIPPED} more`, ANSI.dim, useColor)}`
      );
    }
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(`  - ${style(sanitizeSingleLine(warning), ANSI.yellow, useColor)}`);
    }
    if (result.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${style(`... and ${result.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
