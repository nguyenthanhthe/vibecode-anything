import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant } from "./types.js";

export type HttpExportFormat = "http-file" | "curl" | "postman";

export interface ExportHttpOptions {
  format?: HttpExportFormat;
  title?: string;
  baseUrl?: string;
  includeSkippedComments?: boolean;
}

export interface ExportHttpResult {
  format: HttpExportFormat;
  suggestedFilename: string;
  content: string;
  exportedCount: number;
  skippedCount: number;
  skippedIds: string[];
  excludedHoldoutCount: number;
}

export interface WriteHttpExportOptions extends ExportHttpOptions {
  outPath: string;
}

export interface WriteHttpExportResult extends ExportHttpResult {
  outPath: string;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8080";
const MAX_BODY_DEPTH = 32;

const VALID_FORMATS = new Set<string>(["http-file", "curl", "postman"]);
const SUPPORTED_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);
const MUTATING_HTTP_METHODS = new Set<string>(["POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const EXTRA_SENSITIVE_HEADER_RE =
  /^(?:api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]access[_-]token|x[_-]session[_-]token|x[_-]secret|x[_-]csrf[_-]token|x[_-]xsrf[_-]token|csrf[_-]token|xsrf[_-]token|authorization|proxy[_-]authorization|cookie|set[_-]cookie)$/i;

const EXTRA_SENSITIVE_QUERY_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]access[_-]token|x[_-]session[_-]token|x[_-]secret|secret|client[_-]?secret|password|passwd|passphrase|auth|jwt|session[_-]?id|sig|signature|private[_-]?key|authorization|cookie|credential|credentials)$/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer)/i;

const AUTH_SCHEME_VALUE_RE = /^\s*(?:bearer|basic|token|digest|apikey)\s+\S+/i;
const VAULT_PATH_RE = /(?:[A-Za-z]:)?[^\s"'`<>]*\.vibecode-vault[^\s"'`<>]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const INLINE_SCHEME_TOKEN_RE = /\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{6,}/gi;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9._~+/=:-]{6,}|[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*)/gi;

const HTTP_STATUS_TEXT: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  410: "Gone",
  415: "Unsupported Media Type",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout"
};

interface SanitizedBody {
  isJson: boolean;
  compactText: string;
  prettyText: string;
}

interface NormalizedHttpRequest {
  id: string;
  summary: string;
  method: string;
  pathname: string;
  query: Array<[string, string]>;
  headers: Array<[string, string]>;
  body?: SanitizedBody;
  expectedStatus?: number;
  expectedBody?: {
    isJson: boolean;
    text: string;
  };
  expectedContentType?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = String(name).trim();
  return isSensitiveHeader(trimmed) || EXTRA_SENSITIVE_HEADER_RE.test(trimmed);
}

function isSensitiveQueryName(name: string): boolean {
  const trimmed = String(name).trim();
  return (
    isSensitiveQueryParam(trimmed) ||
    EXTRA_SENSITIVE_QUERY_RE.test(trimmed) ||
    isSensitiveHeaderName(trimmed)
  );
}

function isSecretFieldName(name: string): boolean {
  const trimmed = String(name).trim();
  return (
    SECRET_FIELD_NAME_RE.test(trimmed) ||
    isSensitiveHeaderName(trimmed) ||
    isSensitiveQueryName(trimmed)
  );
}

function isAuthSchemeValue(value: string): boolean {
  return AUTH_SCHEME_VALUE_RE.test(value);
}

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT_PATH]");
}

function sanitizeUrlInText(rawUrl: string): string {
  const withoutVault = redactVaultPaths(rawUrl);
  const withoutAuth = withoutVault.replace(URL_BASIC_AUTH_RE, "$1");
  try {
    const parsed = new URL(withoutAuth);
    parsed.username = "";
    parsed.password = "";
    const safeParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      const trimmedKey = k.trim();
      if (!trimmedKey || isForbiddenKey(trimmedKey) || isSensitiveQueryName(trimmedKey)) continue;
      if (isAuthSchemeValue(v)) continue;
      safeParams.append(k, redactVaultPaths(v));
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return withoutAuth.replace(/#.*$/, "");
  }
}

function sanitizeText(raw: string): string {
  const noNul = raw.replace(/\0/g, "");
  const noVault = redactVaultPaths(noNul);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noBearer = noBasicAuth.replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  return noScheme.replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
}

function sanitizeSingleLineText(raw: string): string {
  return sanitizeText(raw)
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeBaseUrl(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n\0]+/g, "").trim();
  if (!cleaned || /\.vibecode-vault/i.test(cleaned)) return null;
  const withoutAuth = redactVaultPaths(cleaned).replace(URL_BASIC_AUTH_RE, "$1");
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

function resolveBaseUrl(contract: ContractV02, options: ExportHttpOptions): string {
  if (typeof options.baseUrl === "string" && options.baseUrl.trim()) {
    const sanitized = sanitizeBaseUrl(options.baseUrl);
    if (sanitized) return sanitized;
  }

  if (isRecord(contract.target) && Array.isArray(contract.target.sources) && contract.target.sources.length > 0) {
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

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      depth < MAX_BODY_DEPTH &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          return JSON.stringify(sanitizeJsonValue(parsed, depth + 1, seen));
        }
      } catch {
        // Not valid JSON; sanitize as plain text below.
      }
    }
    return sanitizeText(value);
  }
  if (depth >= MAX_BODY_DEPTH) return "[TRUNCATED]";
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return "[CIRCULAR]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJsonValue(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      if (isSecretFieldName(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeJsonValue(rawVal, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeRequestBody(rawBody: unknown): SanitizedBody | undefined {
  if (rawBody === undefined || rawBody === null) return undefined;

  if (typeof rawBody === "string") {
    if (rawBody.length === 0) return undefined;
    const trimmed = rawBody.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          const sanitized = sanitizeJsonValue(parsed);
          return {
            isJson: true,
            compactText: JSON.stringify(sanitized),
            prettyText: JSON.stringify(sanitized, null, 2)
          };
        }
      } catch {
        // Fall through to plain text sanitization.
      }
    }
    const cleanText = sanitizeText(rawBody);
    if (cleanText.length === 0) return undefined;
    return {
      isJson: false,
      compactText: cleanText,
      prettyText: cleanText
    };
  }

  if (typeof rawBody === "object") {
    const sanitized = sanitizeJsonValue(rawBody);
    return {
      isJson: true,
      compactText: JSON.stringify(sanitized),
      prettyText: JSON.stringify(sanitized, null, 2)
    };
  }

  if (typeof rawBody === "boolean" || typeof rawBody === "number") {
    const val = typeof rawBody === "number" && !Number.isFinite(rawBody) ? null : rawBody;
    const text = JSON.stringify(val);
    return {
      isJson: true,
      compactText: text,
      prettyText: text
    };
  }

  return undefined;
}

function sanitizePathname(rawPathname: string): string {
  const noControl = sanitizeText(rawPathname)
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "")
    .trim();
  if (!noControl) return "/";
  const encodedSpaces = noControl.replace(/\s+/g, "%20");
  return encodedSpaces.startsWith("/") ? encodedSpaces : `/${encodedSpaces}`;
}

function parsePathAndInlineQuery(rawPath: string | undefined): {
  pathname: string;
  inlineQuery: Array<[string, string]>;
} {
  if (typeof rawPath !== "string") {
    return { pathname: "/", inlineQuery: [] };
  }
  const cleaned = rawPath.replace(/[\r\n\0]+/g, "").trim();
  if (!cleaned) {
    return { pathname: "/", inlineQuery: [] };
  }

  if (/^https?:\/\//i.test(cleaned)) {
    const withoutAuth = cleaned.replace(URL_BASIC_AUTH_RE, "$1");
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

function sanitizeQueryEntries(
  inlineQuery: ReadonlyArray<[string, string]>,
  structuredQuery: unknown
): Array<[string, string]> {
  const merged = new Map<string, string>();

  const consider = (rawKey: string, rawVal: string): void => {
    const cleanKey = rawKey.replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
    if (!cleanKey || isForbiddenKey(cleanKey)) return;
    if (isSensitiveQueryName(cleanKey) || /\.vibecode-vault/i.test(cleanKey)) return;
    const cleanVal = sanitizeText(rawVal).replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "");
    if (isAuthSchemeValue(cleanVal)) return;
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

function sanitizeHeaders(rawHeaders: unknown): Array<[string, string]> {
  if (!isRecord(rawHeaders)) return [];
  const byLower = new Map<string, [string, string]>();

  for (const rawKey of Object.keys(rawHeaders)) {
    if (isForbiddenKey(rawKey)) continue;
    const cleanKey = rawKey.replace(/[\r\n\u2028\u2029\0]+/g, "").trim();
    if (!cleanKey || !HEADER_NAME_TOKEN_RE.test(cleanKey)) continue;
    if (isSensitiveHeaderName(cleanKey)) continue;

    const rawVal = rawHeaders[rawKey];
    if (rawVal === undefined || rawVal === null) continue;
    const singleLineVal = String(rawVal)
      .replace(/\0/g, "")
      .replace(/[\r\n\u2028\u2029]+/g, " ")
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .trim();
    if (!singleLineVal) continue;
    if (isAuthSchemeValue(singleLineVal)) continue;

    const cleanVal = sanitizeText(singleLineVal)
      .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
      .trim();
    if (!cleanVal) continue;

    byLower.set(cleanKey.toLowerCase(), [cleanKey, cleanVal]);
  }

  return [...byLower.values()];
}

function extractPrimaryStatus(rawStatus: unknown): number | undefined {
  const isValid = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599;
  if (isValid(rawStatus)) return rawStatus;
  if (Array.isArray(rawStatus)) {
    for (const item of rawStatus) {
      if (isValid(item)) return item;
    }
  }
  return undefined;
}

function extractMediaType(rawContentType: string | undefined): string | undefined {
  if (typeof rawContentType !== "string") return undefined;
  const base = rawContentType
    .replace(/[\r\n\0]+/g, "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (!base || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(base)) {
    return undefined;
  }
  return base;
}

function normalizeHttpInvariant(inv: Invariant): NormalizedHttpRequest | null {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};

  const methodRaw =
    typeof input.method === "string" && input.method.replace(/[\r\n\0]+/g, "").trim()
      ? input.method.replace(/[\r\n\0]+/g, "").trim().toUpperCase()
      : "GET";

  if (!SUPPORTED_HTTP_METHODS.has(methodRaw)) {
    return null;
  }

  const rawPath =
    typeof input.path === "string"
      ? input.path
      : typeof input.urlPath === "string"
        ? input.urlPath
        : undefined;
  const { pathname, inlineQuery } = parsePathAndInlineQuery(rawPath);
  const query = sanitizeQueryEntries(inlineQuery, input.query);
  const headers = sanitizeHeaders(input.headers);

  let body: SanitizedBody | undefined;
  if (MUTATING_HTTP_METHODS.has(methodRaw)) {
    body = sanitizeRequestBody(input.body);
    if (body?.isJson) {
      const hasContentType = headers.some(([k]) => k.toLowerCase() === "content-type");
      if (!hasContentType) {
        headers.push(["Content-Type", "application/json"]);
      }
    }
  }

  const expectedStatus = extractPrimaryStatus(expected.status);
  let expectedBody: { isJson: boolean; text: string } | undefined;
  if (expected.jsonSubset !== undefined) {
    const sanitizedSubset = sanitizeJsonValue(expected.jsonSubset);
    expectedBody = { isJson: true, text: JSON.stringify(sanitizedSubset) };
  } else if (typeof expected.bodyExact === "string" && expected.bodyExact.length > 0) {
    const sanitizedExact = sanitizeRequestBody(expected.bodyExact);
    if (sanitizedExact) {
      expectedBody = { isJson: sanitizedExact.isJson, text: sanitizedExact.compactText };
    }
  }

  let expectedContentType: string | undefined;
  if (isRecord(expected.headers)) {
    for (const [k, v] of Object.entries(expected.headers)) {
      if (isForbiddenKey(k)) continue;
      if (k.trim().toLowerCase() === "content-type" && typeof v === "string") {
        expectedContentType = extractMediaType(v);
        break;
      }
    }
  }
  if (!expectedContentType && expectedBody?.isJson) {
    expectedContentType = "application/json";
  }

  const id = typeof inv.id === "string" && inv.id.trim() ? inv.id.trim() : "unknown";
  const rawSummary =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description)
      : "";
  const summary = rawSummary || `${methodRaw} ${pathname}`;

  return {
    id,
    summary,
    method: methodRaw,
    pathname,
    query,
    headers,
    ...(body ? { body } : {}),
    ...(expectedStatus !== undefined ? { expectedStatus } : {}),
    ...(expectedBody ? { expectedBody } : {}),
    ...(expectedContentType ? { expectedContentType } : {})
  };
}

function buildQueryString(query: ReadonlyArray<[string, string]>): string {
  if (query.length === 0) return "";
  const params = new URLSearchParams();
  for (const [k, v] of query) {
    params.append(k, v);
  }
  return params.toString();
}

function posixSingleQuote(value: string): string {
  const safe = value.replace(/\0/g, "");
  return `'${safe.replace(/'/g, "'\\''")}'`;
}

function statusReasonPhrase(code: number): string {
  return HTTP_STATUS_TEXT[code] ?? `HTTP ${code}`;
}

function emitHttpFile(
  requests: readonly NormalizedHttpRequest[],
  baseUrl: string,
  title: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string {
  const lines: string[] = [];

  if (includeSkippedComments) {
    lines.push(`# ${title}`);
    if (skippedIds.length > 0) {
      const safeSkipped = skippedIds.map((id) => sanitizeSingleLineText(id) || "unknown").join(", ");
      lines.push(`# Skipped non-HTTP invariants (${skippedIds.length}): ${safeSkipped}`);
    }
  }

  lines.push(`@baseUrl = ${baseUrl}`);

  for (const req of requests) {
    lines.push("");
    lines.push(`### ${req.summary}`);
    const qs = buildQueryString(req.query);
    lines.push(`${req.method} {{baseUrl}}${req.pathname}${qs ? `?${qs}` : ""}`);
    for (const [key, value] of req.headers) {
      lines.push(`${key}: ${value}`);
    }
    if (req.body) {
      lines.push("");
      const safeBodyText = req.body.isJson
        ? req.body.prettyText
        : req.body.prettyText.replace(/^([ \t]*)(#{3,})/gm, "$1\\$2");
      lines.push(safeBodyText);
    }
  }

  return `${lines.join("\n")}\n`;
}

function emitCurlCommands(
  requests: readonly NormalizedHttpRequest[],
  baseUrl: string,
  title: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string {
  const lines: string[] = [];

  if (includeSkippedComments) {
    lines.push(`# ${title}`);
    if (skippedIds.length > 0) {
      const safeSkipped = skippedIds.map((id) => sanitizeSingleLineText(id) || "unknown").join(", ");
      lines.push(`# Skipped non-HTTP invariants (${skippedIds.length}): ${safeSkipped}`);
    }
  }

  for (const req of requests) {
    if (lines.length > 0) {
      lines.push("");
    }
    if (includeSkippedComments) {
      lines.push(`# ${req.summary}`);
    }
    const qs = buildQueryString(req.query);
    const fullUrl = `${baseUrl}${req.pathname}${qs ? `?${qs}` : ""}`;
    const parts: string[] = ["curl", "-X", req.method, posixSingleQuote(fullUrl)];
    for (const [key, value] of req.headers) {
      parts.push("-H", posixSingleQuote(`${key}: ${value}`));
    }
    if (req.body) {
      parts.push("--data-raw", posixSingleQuote(req.body.compactText));
    }
    lines.push(parts.join(" "));
  }

  return `${lines.join("\n")}\n`;
}

function emitPostmanCollection(
  requests: readonly NormalizedHttpRequest[],
  baseUrl: string,
  title: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string {
  const info: Record<string, unknown> = {
    name: title,
    schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
  };

  if (includeSkippedComments && skippedIds.length > 0) {
    const safeSkipped = skippedIds.map((id) => sanitizeSingleLineText(id) || "unknown").join(", ");
    info.description = `Exported by vibecode-anything. Skipped non-HTTP invariants (${skippedIds.length}): ${safeSkipped}`;
  }

  const items = requests.map((req) => {
    const qs = buildQueryString(req.query);
    const rawUrl = `{{baseUrl}}${req.pathname}${qs ? `?${qs}` : ""}`;
    const pathSegments = req.pathname.split("/").filter((seg) => seg.length > 0);

    const requestObj: Record<string, unknown> = {
      method: req.method,
      header: req.headers.map(([key, value]) => ({ key, value })),
      url: {
        raw: rawUrl,
        host: ["{{baseUrl}}"],
        path: pathSegments,
        query: req.query.map(([key, value]) => ({ key, value }))
      }
    };

    if (req.body) {
      requestObj.body = {
        mode: "raw",
        raw: req.body.compactText,
        ...(req.body.isJson ? { options: { raw: { language: "json" } } } : {})
      };
    }

    const responses: Array<Record<string, unknown>> = [];
    if (req.expectedStatus !== undefined || req.expectedBody !== undefined) {
      const code = req.expectedStatus ?? 200;
      const respEntry: Record<string, unknown> = {
        name: `Expected ${code}`,
        code,
        status: statusReasonPhrase(code)
      };
      if (req.expectedContentType) {
        respEntry.header = [{ key: "Content-Type", value: req.expectedContentType }];
      }
      if (req.expectedBody) {
        respEntry.body = req.expectedBody.text;
      }
      responses.push(respEntry);
    }

    return {
      name: req.summary,
      request: requestObj,
      response: responses
    };
  });

  const collection = {
    info,
    variable: [{ key: "baseUrl", value: baseUrl }],
    item: items
  };

  return `${JSON.stringify(collection, null, 2)}\n`;
}

function suggestedFilenameFor(format: HttpExportFormat): string {
  if (format === "http-file") return "vibecode-requests.http";
  if (format === "curl") return "vibecode-requests.curl";
  return "vibecode-postman.collection.json";
}

/**
 * Export visible HTTP invariants from a ContractV02 into `.http`, cURL, or Postman Collection v2.1.0 format.
 */
export function exportHttpCollection(
  contract: ContractV02,
  options: ExportHttpOptions = {}
): ExportHttpResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportHttpCollection requires a valid contract object with an invariants array."
    );
  }

  const formatRaw = options.format ?? "http-file";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported HTTP export format "${String(formatRaw)}". Supported formats: http-file, curl, postman.`
    );
  }
  const format = formatRaw as HttpExportFormat;
  const includeSkippedComments = options.includeSkippedComments !== false;

  const requests: NormalizedHttpRequest[] = [];
  const skippedIds: string[] = [];
  let excludedHoldoutCount = 0;

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;

    if (inv.holdout === true) {
      excludedHoldoutCount += 1;
      continue;
    }

    const invId = typeof inv.id === "string" && inv.id.trim() ? inv.id.trim() : "unknown";
    if (inv.type !== "http") {
      skippedIds.push(invId);
      continue;
    }

    const normalized = normalizeHttpInvariant(inv);
    if (!normalized) {
      skippedIds.push(invId);
      continue;
    }
    requests.push(normalized);
  }

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()) ||
    "vibecode-http-collection";
  const title = sanitizeSingleLineText(rawTitle) || "vibecode-http-collection";
  const baseUrl = resolveBaseUrl(contract, options);

  let content: string;
  if (format === "http-file") {
    content = emitHttpFile(requests, baseUrl, title, skippedIds, includeSkippedComments);
  } else if (format === "curl") {
    content = emitCurlCommands(requests, baseUrl, title, skippedIds, includeSkippedComments);
  } else {
    content = emitPostmanCollection(requests, baseUrl, title, skippedIds, includeSkippedComments);
  }

  return {
    format,
    suggestedFilename: suggestedFilenameFor(format),
    content,
    exportedCount: requests.length,
    skippedCount: skippedIds.length,
    skippedIds,
    excludedHoldoutCount
  };
}

/**
 * Export and atomically write an HTTP collection (`.http`, `.curl`, or Postman v2.1.0 JSON) to disk.
 */
export function writeHttpCollection(
  contract: ContractV02,
  options: WriteHttpExportOptions
): WriteHttpExportResult {
  if (
    !isRecord(options) ||
    typeof options.outPath !== "string" ||
    !options.outPath.trim() ||
    options.outPath.includes("\0")
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeHttpCollection requires a valid non-empty outPath."
    );
  }

  const result = exportHttpCollection(contract, options);
  const resolvedOut = path.resolve(options.outPath.trim());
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

  return {
    ...result,
    outPath: resolvedOut
  };
}
