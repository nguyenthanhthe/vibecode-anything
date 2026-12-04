import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { compileMockRoutes } from "./mock-server.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonPathAssertion, JsonSchema } from "./types.js";

export interface ExportHarOptions {
  baseUrl?: string;
  title?: string;
  includeWebRoutes?: boolean;
  includeSkippedComments?: boolean;
  pretty?: boolean;
}

export interface ExportHarResult {
  content: string;
  har: Record<string, unknown>;
  exportedCount: number;
  skippedCount: number;
  warnings: string[];
}

interface HarNameValue {
  name: string;
  value: string;
}

interface HarPostData {
  mimeType: string;
  text: string;
}

interface HarRequest {
  method: string;
  url: string;
  httpVersion: "HTTP/1.1";
  cookies: [];
  headers: HarNameValue[];
  queryString: HarNameValue[];
  postData?: HarPostData;
  headersSize: number;
  bodySize: number;
}

interface HarContent {
  size: number;
  mimeType: string;
  text: string;
}

interface HarResponse {
  status: number;
  statusText: string;
  httpVersion: "HTTP/1.1";
  cookies: [];
  headers: HarNameValue[];
  content: HarContent;
  redirectURL: string;
  headersSize: number;
  bodySize: number;
}

interface HarTimings {
  blocked: number;
  dns: number;
  connect: number;
  send: number;
  wait: number;
  receive: number;
  ssl: number;
}

interface HarEntry {
  pageref?: string;
  startedDateTime: string;
  time: number;
  request: HarRequest;
  response: HarResponse;
  cache: Record<string, never>;
  timings: HarTimings;
  comment?: string;
}

interface HarPage {
  startedDateTime: string;
  id: string;
  title: string;
  pageTimings: {
    onContentLoad: number;
    onLoad: number;
  };
}

interface HarLog {
  version: "1.2";
  creator: {
    name: string;
    version: string;
  };
  pages: HarPage[];
  entries: HarEntry[];
  comment?: string;
}

const HAR_VERSION = "1.2" as const;
const CREATOR_NAME = "vibecode-anything";
const CREATOR_VERSION = "0.4.0";
const DEFAULT_BASE_URL = "http://127.0.0.1:8080";
const DEFAULT_TITLE = "vibecode-har-archive";
const DETERMINISTIC_EPOCH_MS = Date.UTC(2025, 0, 1, 0, 0, 0, 0);
const HAR_INGEST_MAX_BODY_BYTES = 128 * 1024;
const MAX_SCHEMA_DEPTH = 16;
const MAX_BODY_DEPTH = 32;
const MAX_PRETTY_ENTRIES = 20;
const MAX_PRETTY_WARNINGS = 10;

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const TRANSPORT_SKIP_HEADERS = new Set<string>(["content-length", "transfer-encoding", "connection"]);
const BODY_FORBIDDEN_METHODS = new Set<string>(["GET", "HEAD"]);
const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_METHOD_TOKEN_RE = /^[A-Z][A-Z0-9!#$%&'*+\-.^_`|~]*$/;

const SENSITIVE_HEADER_NAME_RE =
  /(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|apikey|token|secret|bearer|csrf|xsrf|password|passwd|passphrase|credential|private[-_]?key|session[-_]?id|jwt|(?:^|[-_])auth(?:$|[-_]))/i;

const EXTRA_SENSITIVE_QUERY_RE =
  /(?:token|api[-_]?key|apikey|secret|password|passwd|passphrase|jwt|session[-_]?id|private[-_]?key|authorization|cookie|csrf|xsrf|bearer|credential|(?:^|[-_])(?:auth|sig|signature)(?:$|[-_]))/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf)/i;

const AUTH_SCHEME_VALUE_RE = /^(?:\s*(?:bearer|basic|token|digest|apikey)\s+\S+)|\bbearer\s+\S+/i;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE =
  /\b(Token|ApiKey|TOKEN|APIKEY|apiKey)\s+[A-Za-z0-9._~+/=:-]{4,}|\b(token)\s+(?=[A-Za-z0-9._~+/=:-]*[0-9A-Z._~+/=:-])[A-Za-z0-9._~+/=:-]{4,}|\b(apikey)\s+[A-Za-z0-9._~+/=:-]{4,}/g;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|[A-Za-z0-9._~+/:-]{6,}={0,2})/gi;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

interface SanitizeDiagnostics {
  hadCircular: boolean;
  hadDepthLimit: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = String(name).trim();
  return isSensitiveHeader(trimmed) || SENSITIVE_HEADER_NAME_RE.test(trimmed);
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

function hasAuthSchemeValue(value: string): boolean {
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
    const hasAuth = Boolean(parsed.username || parsed.password);
    const hasHash = parsed.hash.length > 0;
    let hasModifiedParam = false;
    const safeParams = new URLSearchParams();

    for (const [k, v] of parsed.searchParams.entries()) {
      const trimmedKey = k.trim();
      if (
        !trimmedKey ||
        isForbiddenKey(trimmedKey) ||
        isSensitiveQueryName(trimmedKey) ||
        /\.vibecode-vault/i.test(trimmedKey) ||
        hasAuthSchemeValue(v)
      ) {
        hasModifiedParam = true;
        continue;
      }
      const cleanVal = redactVaultPaths(v);
      if (cleanVal !== v) hasModifiedParam = true;
      safeParams.append(k, cleanVal);
    }

    if (!hasAuth && !hasHash && !hasModifiedParam) {
      return withoutAuth;
    }

    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    return parsed.toString();
  } catch {
    const noHash = withoutAuth.split("#")[0] || withoutAuth;
    const qIdx = noHash.indexOf("?");
    if (qIdx < 0) return noHash;
    const basePart = noHash.slice(0, qIdx);
    const params = new URLSearchParams(noHash.slice(qIdx + 1));
    const safeParams = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      const trimmedKey = k.trim();
      if (
        !trimmedKey ||
        isForbiddenKey(trimmedKey) ||
        isSensitiveQueryName(trimmedKey) ||
        /\.vibecode-vault/i.test(trimmedKey) ||
        hasAuthSchemeValue(v)
      ) {
        continue;
      }
      safeParams.append(k, redactVaultPaths(v));
    }
    const serialized = safeParams.toString();
    return serialized ? `${basePart}?${serialized}` : basePart;
  }
}

function sanitizeText(raw: string): string {
  const noNul = raw.replace(/\0/g, "");
  const noVault = redactVaultPaths(noNul);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noBearer = noBasicAuth.replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(
    INLINE_SCHEME_TOKEN_RE,
    (_m, s1: string, s2: string, s3: string) => `${s1 || s2 || s3} [REDACTED]`
  );
  return noScheme.replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
}

function sanitizeSingleLine(raw: string): string {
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

function resolveBaseUrl(
  contract: ContractV02,
  options: ExportHarOptions,
  warnings: string[]
): string {
  if (typeof options.baseUrl === "string" && options.baseUrl.trim()) {
    const sanitized = sanitizeBaseUrl(options.baseUrl);
    if (sanitized) return sanitized;
    warnings.push("Ignored invalid or unsafe baseUrl option; fell back to contract source or default.");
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
  diag: SanitizeDiagnostics,
  depth = 0,
  seen = new WeakSet<object>()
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
          return JSON.stringify(sanitizeJsonValue(parsed, diag, depth + 1, seen));
        }
      } catch {
        // Fall through to plain text sanitization.
      }
    }
    return sanitizeText(value);
  }
  if (depth >= MAX_BODY_DEPTH) {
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
      return value.map((item) => sanitizeJsonValue(item, diag, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      const cleanKey = sanitizeText(key).replace(/\0/g, "");
      if (!cleanKey || isForbiddenKey(cleanKey)) continue;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      if (isSecretFieldName(key) || isSecretFieldName(cleanKey)) {
        out[cleanKey] = "[REDACTED]";
      } else {
        out[cleanKey] = sanitizeJsonValue(rawVal, diag, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeJsonSchema(
  rawSchema: unknown,
  diag: SanitizeDiagnostics,
  depth = 0,
  seen = new WeakSet<object>(),
  insideSecret = false
): JsonSchema {
  if (!isRecord(rawSchema)) return {};
  if (depth >= MAX_SCHEMA_DEPTH) {
    diag.hadDepthLimit = true;
    return {};
  }
  if (seen.has(rawSchema)) {
    diag.hadCircular = true;
    return {};
  }

  seen.add(rawSchema);
  try {
    const out: JsonSchema = {};
    for (const key of Object.keys(rawSchema)) {
      if (isForbiddenKey(key)) continue;
      const val = rawSchema[key];
      if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;

      if (key === "properties" && isRecord(val)) {
        const props: Record<string, JsonSchema> = {};
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey)) continue;
          const cleanPropKey = sanitizeText(propKey).replace(/\0/g, "");
          if (!cleanPropKey || isForbiddenKey(cleanPropKey)) continue;
          const propSchema = val[propKey];
          if (isRecord(propSchema)) {
            props[cleanPropKey] = sanitizeJsonSchema(
              propSchema,
              diag,
              depth + 1,
              seen,
              insideSecret || isSecretFieldName(propKey) || isSecretFieldName(cleanPropKey)
            );
          }
        }
        out.properties = props;
        continue;
      }

      if (key === "required" && Array.isArray(val)) {
        out.required = val.filter((k): k is string => typeof k === "string" && !isForbiddenKey(k));
        continue;
      }

      if (key === "items") {
        if (Array.isArray(val)) {
          out.items = val.map((item) => sanitizeJsonSchema(item, diag, depth + 1, seen, insideSecret));
        } else if (isRecord(val)) {
          out.items = sanitizeJsonSchema(val, diag, depth + 1, seen, insideSecret);
        }
        continue;
      }

      if (key === "additionalProperties") {
        if (typeof val === "boolean") {
          out.additionalProperties = val;
        } else if (isRecord(val)) {
          out.additionalProperties = sanitizeJsonSchema(val, diag, depth + 1, seen, insideSecret);
        }
        continue;
      }

      if ((key === "allOf" || key === "anyOf" || key === "oneOf") && Array.isArray(val)) {
        out[key] = val
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) => sanitizeJsonSchema(item, diag, depth + 1, seen, insideSecret));
        continue;
      }

      if (key === "not" && isRecord(val)) {
        out.not = sanitizeJsonSchema(val, diag, depth + 1, seen, insideSecret);
        continue;
      }

      if (key === "const" || key === "example" || key === "default") {
        out[key] = insideSecret ? "[REDACTED]" : sanitizeJsonValue(val, diag, depth + 1, seen);
        continue;
      }

      if (key === "enum" && Array.isArray(val)) {
        out.enum = insideSecret
          ? ["[REDACTED]"]
          : val.map((item) => sanitizeJsonValue(item, diag, depth + 1, seen));
        continue;
      }

      if (key === "pattern" && typeof val === "string") {
        if (!insideSecret) {
          out.pattern = sanitizeText(val);
        }
        continue;
      }

      if (typeof val === "string") {
        out[key] = sanitizeText(val);
      } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
        out[key] = val;
      } else if (Array.isArray(val)) {
        out[key] = sanitizeJsonValue(val, diag, depth + 1, seen);
      } else if (isRecord(val)) {
        out[key] = sanitizeJsonSchema(val, diag, depth + 1, seen, insideSecret);
      }
    }
    return out;
  } finally {
    seen.delete(rawSchema);
  }
}

function sanitizeJsonPathAssertions(
  rawPaths: unknown,
  diag: SanitizeDiagnostics
): JsonPathAssertion[] | undefined {
  if (!Array.isArray(rawPaths)) return undefined;
  const out: JsonPathAssertion[] = [];
  for (const item of rawPaths) {
    if (!isRecord(item) || typeof item.path !== "string") continue;
    const cleanPath = sanitizeSingleLine(item.path);
    if (!cleanPath) continue;
    const segments = cleanPath.split(/[.[\]'"]+/).filter(Boolean);
    if (segments.some((seg) => isForbiddenKey(seg))) continue;
    const lastSegment = segments[segments.length - 1] || "";
    const isSecretTarget = isSecretFieldName(lastSegment);

    const next: JsonPathAssertion = { path: cleanPath };
    if (Object.prototype.hasOwnProperty.call(item, "equals")) {
      next.equals = isSecretTarget ? "[REDACTED]" : sanitizeJsonValue(item.equals, diag);
    }
    if (typeof item.matches === "string" && !isSecretTarget) {
      next.matches = sanitizeText(item.matches);
    }
    out.push(next);
  }
  return out;
}

function sanitizeHeaders(
  rawHeaders: unknown,
  skipTransportHeaders: boolean
): HarNameValue[] {
  if (!isRecord(rawHeaders)) return [];
  const byLower = new Map<string, HarNameValue>();

  for (const rawKey of Object.keys(rawHeaders)) {
    const cleanName = rawKey.replace(/[\r\n\u2028\u2029\0\x00-\x1f\x7f]+/g, "").trim();
    if (!cleanName || isForbiddenKey(cleanName) || isForbiddenKey(cleanName.toLowerCase())) continue;
    if (cleanName.startsWith(":") || !HEADER_NAME_TOKEN_RE.test(cleanName)) continue;

    const lower = cleanName.toLowerCase();
    if (skipTransportHeaders && TRANSPORT_SKIP_HEADERS.has(lower)) continue;
    if (isSensitiveHeaderName(cleanName)) continue;

    const rawVal = rawHeaders[rawKey];
    if (rawVal === undefined || rawVal === null) continue;
    const singleLine = String(rawVal)
      .replace(/\0/g, "")
      .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
      .trim();
    if (!singleLine || hasAuthSchemeValue(singleLine)) continue;

    const cleanVal = sanitizeSingleLine(singleLine);
    if (!cleanVal) continue;

    byLower.set(lower, { name: cleanName, value: cleanVal });
  }

  return [...byLower.values()];
}

function sanitizePathname(rawPathname: string): string {
  const noHash = rawPathname.split("#")[0] || "";
  const noControl = sanitizeText(noHash)
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "")
    .trim();
  if (!noControl) return "/";
  const encodedSpaces = noControl.replace(/\s+/g, "%20");
  return encodedSpaces.startsWith("/") ? encodedSpaces : `/${encodedSpaces}`;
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

function sanitizeQueryEntries(
  inlineQuery: ReadonlyArray<[string, string]>,
  structuredQuery: unknown
): HarNameValue[] {
  const merged = new Map<string, string>();

  const consider = (rawKey: string, rawVal: string): void => {
    const cleanKey = rawKey.replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
    if (!cleanKey || isForbiddenKey(cleanKey)) return;
    if (isSensitiveQueryName(cleanKey) || /\.vibecode-vault/i.test(cleanKey)) return;
    if (hasAuthSchemeValue(rawVal)) return;
    const cleanVal = sanitizeText(rawVal).replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "");
    if (hasAuthSchemeValue(cleanVal)) return;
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

  return [...merged.entries()].map(([name, value]) => ({ name, value }));
}

function findHeaderValue(headers: readonly HarNameValue[], target: string): string | undefined {
  const lower = target.toLowerCase();
  for (const h of headers) {
    if (h.name.toLowerCase() === lower) return h.value;
  }
  return undefined;
}

function buildPostData(
  rawBody: unknown,
  reqHeaders: HarNameValue[],
  diag: SanitizeDiagnostics
): HarPostData | undefined {
  if (rawBody === undefined || rawBody === null) return undefined;

  const existingCt = findHeaderValue(reqHeaders, "content-type");

  if (typeof rawBody === "string") {
    if (rawBody.length === 0) return undefined;
    const trimmed = rawBody.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          const sanitized = sanitizeJsonValue(parsed, diag);
          return {
            mimeType: existingCt || "application/json",
            text: JSON.stringify(sanitized)
          };
        }
      } catch {
        // Fall through to plain text.
      }
    }
    if (existingCt && existingCt.toLowerCase().includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(rawBody);
      const safeParams = new URLSearchParams();
      for (const [k, v] of params.entries()) {
        if (isForbiddenKey(k)) continue;
        if (isSecretFieldName(k) || hasAuthSchemeValue(v)) {
          safeParams.append(k, "[REDACTED]");
        } else {
          safeParams.append(k, sanitizeText(v));
        }
      }
      const serialized = safeParams.toString();
      if (!serialized) return undefined;
      return {
        mimeType: existingCt,
        text: serialized
      };
    }
    const cleanText = sanitizeText(rawBody);
    if (cleanText.length === 0) return undefined;
    return {
      mimeType: existingCt || "text/plain; charset=utf-8",
      text: cleanText
    };
  }

  if (typeof rawBody === "object") {
    const sanitized = sanitizeJsonValue(rawBody, diag);
    return {
      mimeType: existingCt || "application/json",
      text: JSON.stringify(sanitized)
    };
  }

  if (typeof rawBody === "boolean" || typeof rawBody === "number") {
    const val = typeof rawBody === "number" && !Number.isFinite(rawBody) ? null : rawBody;
    return {
      mimeType: existingCt || "application/json",
      text: JSON.stringify(val)
    };
  }

  return undefined;
}

function sanitizeResponseBody(
  rawBody: string,
  contentType: string,
  diag: SanitizeDiagnostics
): string {
  if (!rawBody) return "";
  const lowerCt = contentType.toLowerCase();
  const trimmed = rawBody.trim();
  const looksJson =
    lowerCt.includes("json") ||
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")));

  if (looksJson && trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        const sanitized = sanitizeJsonValue(parsed, diag);
        return JSON.stringify(sanitized);
      }
    } catch {
      // Not valid JSON; sanitize as plain text below.
    }
  }

  return sanitizeText(rawBody);
}

function sanitizeInvariantForCompilation(
  inv: Invariant,
  diag: SanitizeDiagnostics
): Invariant {
  const rawInput = isRecord(inv.input) ? inv.input : {};
  const rawExpected = isRecord(inv.expected) ? inv.expected : {};

  const safeHeaders: Record<string, string> = {};
  for (const h of sanitizeHeaders(rawExpected.headers, true)) {
    safeHeaders[h.name.toLowerCase()] = h.value;
  }

  const safeExpected: Invariant["expected"] = {
    ...rawExpected,
    headers: safeHeaders
  };

  if (isRecord(rawExpected.jsonSchema)) {
    safeExpected.jsonSchema = sanitizeJsonSchema(rawExpected.jsonSchema, diag);
  }
  if (rawExpected.jsonSubset !== undefined) {
    safeExpected.jsonSubset = sanitizeJsonValue(rawExpected.jsonSubset, diag);
  }
  if (Array.isArray(rawExpected.jsonPaths)) {
    safeExpected.jsonPaths = sanitizeJsonPathAssertions(rawExpected.jsonPaths, diag);
  }
  if (typeof rawExpected.bodyExact === "string") {
    safeExpected.bodyExact = sanitizeResponseBody(
      rawExpected.bodyExact,
      safeHeaders["content-type"] || "",
      diag
    );
  }
  if (typeof rawExpected.bodyContains === "string") {
    safeExpected.bodyContains = sanitizeText(rawExpected.bodyContains);
  } else if (Array.isArray(rawExpected.bodyContains)) {
    safeExpected.bodyContains = rawExpected.bodyContains.map((s) =>
      typeof s === "string" ? sanitizeText(s) : ""
    );
  }
  if (typeof rawExpected.titleContains === "string") {
    safeExpected.titleContains = sanitizeText(rawExpected.titleContains);
  }

  return {
    ...inv,
    input: { ...rawInput },
    expected: safeExpected
  };
}

function resolveStatusText(status: number): string {
  const fromStdlib = http.STATUS_CODES[status];
  if (typeof fromStdlib === "string" && fromStdlib.length > 0) {
    return fromStdlib;
  }
  if (status >= 200 && status < 300) return "OK";
  if (status >= 300 && status < 400) return "Redirect";
  if (status >= 400 && status < 500) return "Client Error";
  if (status >= 500 && status < 600) return "Server Error";
  return "";
}

function buildEntryUrl(baseUrl: string, pathname: string, queryString: readonly HarNameValue[]): string {
  const params = new URLSearchParams();
  for (const item of queryString) {
    params.append(item.name, item.value);
  }
  const serialized = params.toString();
  const raw = `${baseUrl}${pathname}${serialized ? `?${serialized}` : ""}`;
  try {
    const parsed = new URL(raw);
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return raw.split("#")[0] || raw;
  }
}

/**
 * Export visible HTTP (and optionally web_route) invariants from a ContractV02 into a
 * W3C HAR 1.2 archive compatible with Chrome DevTools, Playwright `page.routeFromHAR`,
 * and lossless `vibecode-anything` HAR re-ingestion.
 */
export function exportHarArchive(
  contract: ContractV02,
  options: ExportHarOptions = {}
): ExportHarResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportHarArchive requires a valid contract object with an invariants array."
    );
  }

  const includeWebRoutes = options.includeWebRoutes !== false;
  const includeSkippedComments = options.includeSkippedComments !== false;
  const pretty = options.pretty !== false;

  const warnings: string[] = [];
  const baseUrl = resolveBaseUrl(contract, options, warnings);

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()) ||
    DEFAULT_TITLE;
  const title = sanitizeSingleLine(rawTitle) || DEFAULT_TITLE;

  const exportableOriginals: Invariant[] = [];
  const exportableSanitized: Invariant[] = [];
  const skippedIds: string[] = [];

  for (let i = 0; i < contract.invariants.length; i++) {
    const inv = contract.invariants[i];
    if (!isRecord(inv)) continue;

    // Holdout zero-leakage: completely invisible in entries, skippedCount, comments, and warnings.
    if (inv.holdout === true) {
      continue;
    }

    const invId = sanitizeSingleLine(
      typeof inv.id === "string" && inv.id.trim() ? inv.id.trim() : `inv-${i + 1}`
    );
    const invType = typeof inv.type === "string" ? inv.type : "";

    if (invType === "http" || (invType === "web_route" && includeWebRoutes)) {
      const diag: SanitizeDiagnostics = { hadCircular: false, hadDepthLimit: false };
      exportableOriginals.push(inv);
      exportableSanitized.push(sanitizeInvariantForCompilation(inv, diag));
      if (diag.hadCircular) {
        warnings.push(`Sanitized circular reference while compiling invariant ${invId}.`);
      }
      if (diag.hadDepthLimit) {
        warnings.push(`Truncated overly deep schema/payload while compiling invariant ${invId}.`);
      }
    } else {
      skippedIds.push(invId);
    }
  }

  const sanitizedTarget: ContractV02["target"] = isRecord(contract.target)
    ? {
        ...contract.target,
        name: sanitizeSingleLine(typeof contract.target.name === "string" ? contract.target.name : title) || title
      }
    : { name: title, domains: ["api"], sources: [] };

  const compiled = compileMockRoutes({
    ...contract,
    target: sanitizedTarget,
    invariants: exportableSanitized
  });

  const entries: HarEntry[] = [];
  const seenKeys = new Set<string>();
  const pageId = "page_1";
  const pageStartedDateTime = new Date(DETERMINISTIC_EPOCH_MS).toISOString();

  for (let idx = 0; idx < compiled.routes.length; idx++) {
    const route = compiled.routes[idx];
    const original = exportableOriginals[idx];
    const rawInput = isRecord(original?.input) ? original.input : {};
    const invId = sanitizeSingleLine(route.invariantId || `inv-${idx + 1}`);
    const diag: SanitizeDiagnostics = { hadCircular: false, hadDepthLimit: false };

    const rawMethod = String(route.method || "GET")
      .replace(/[\r\n\0]+/g, "")
      .trim()
      .toUpperCase();
    const method = HTTP_METHOD_TOKEN_RE.test(rawMethod) ? rawMethod : "GET";

    const rawPath =
      original?.type === "web_route"
        ? (typeof rawInput.urlPath === "string" && rawInput.urlPath.trim() ? rawInput.urlPath : undefined) ??
          (typeof rawInput.path === "string" && rawInput.path.trim() ? rawInput.path : undefined) ??
          route.path
        : (typeof rawInput.path === "string" && rawInput.path.trim() ? rawInput.path : undefined) ??
          (typeof rawInput.urlPath === "string" && rawInput.urlPath.trim() ? rawInput.urlPath : undefined) ??
          route.path;

    const { pathname, inlineQuery } = parsePathAndInlineQuery(rawPath);
    const queryString = sanitizeQueryEntries(inlineQuery, rawInput.query);
    const entryUrl = buildEntryUrl(baseUrl, pathname, queryString);

    const reqHeaders = sanitizeHeaders(rawInput.headers, true);
    let postData: HarPostData | undefined;
    if (!BODY_FORBIDDEN_METHODS.has(method)) {
      postData = buildPostData(rawInput.body, reqHeaders, diag);
      if (postData && !findHeaderValue(reqHeaders, "content-type")) {
        reqHeaders.push({ name: "Content-Type", value: postData.mimeType });
      }
    }

    const reqBodySize = postData ? Buffer.byteLength(postData.text, "utf8") : 0;
    if (reqBodySize > HAR_INGEST_MAX_BODY_BYTES) {
      warnings.push(`Request body for ${method} ${pathname} exceeds 128 KiB (${reqBodySize} bytes).`);
    }

    const cleanContentType =
      sanitizeSingleLine(route.contentType || "application/json; charset=utf-8") ||
      "application/json; charset=utf-8";
    const respHeaders = sanitizeHeaders(route.headers, true);
    const hasRespCt = respHeaders.some((h) => h.name.toLowerCase() === "content-type");
    if (!hasRespCt) {
      respHeaders.push({ name: "Content-Type", value: cleanContentType });
    }

    const isNoBodyStatus = route.status === 204 || route.status === 304;
    const finalBody = isNoBodyStatus
      ? ""
      : sanitizeResponseBody(route.body, cleanContentType, diag);
    const bodyBytes = Buffer.byteLength(finalBody, "utf8");

    if (!isNoBodyStatus) {
      respHeaders.push({ name: "Content-Length", value: String(bodyBytes) });
    }
    if (bodyBytes > HAR_INGEST_MAX_BODY_BYTES) {
      warnings.push(`Response body for ${method} ${pathname} exceeds 128 KiB (${bodyBytes} bytes).`);
    }

    if (diag.hadCircular) {
      warnings.push(`Sanitized circular reference in payload for invariant ${invId}.`);
    }
    if (diag.hadDepthLimit) {
      warnings.push(`Truncated deeply nested payload for invariant ${invId}.`);
    }

    const dedupeKey = `${method} ${entryUrl}`;
    if (seenKeys.has(dedupeKey)) {
      warnings.push(`Duplicate HAR entry for ${method} ${pathname} (${invId}); re-ingestion deduplicates identical requests.`);
    }
    seenKeys.add(dedupeKey);

    const requestObj: HarRequest = {
      method,
      url: entryUrl,
      httpVersion: "HTTP/1.1",
      cookies: [],
      headers: reqHeaders,
      queryString,
      ...(postData ? { postData } : {}),
      headersSize: -1,
      bodySize: reqBodySize
    };

    const responseObj: HarResponse = {
      status: route.status,
      statusText: resolveStatusText(route.status),
      httpVersion: "HTTP/1.1",
      cookies: [],
      headers: respHeaders,
      content: {
        size: bodyBytes,
        mimeType: cleanContentType,
        text: finalBody
      },
      redirectURL: "",
      headersSize: -1,
      bodySize: bodyBytes
    };

    const rawDesc =
      typeof original?.description === "string" && original.description.trim()
        ? sanitizeSingleLine(original.description)
        : "";
    const entryComment = rawDesc ? `${invId}: ${rawDesc}` : invId;

    entries.push({
      pageref: pageId,
      startedDateTime: new Date(DETERMINISTIC_EPOCH_MS + idx * 10).toISOString(),
      time: 1,
      request: requestObj,
      response: responseObj,
      cache: {},
      timings: {
        blocked: -1,
        dns: -1,
        connect: -1,
        send: 0,
        wait: 1,
        receive: 0,
        ssl: -1
      },
      comment: entryComment
    });
  }

  const log: HarLog = {
    version: HAR_VERSION,
    creator: {
      name: CREATOR_NAME,
      version: CREATOR_VERSION
    },
    pages: [
      {
        startedDateTime: pageStartedDateTime,
        id: pageId,
        title,
        pageTimings: {
          onContentLoad: -1,
          onLoad: -1
        }
      }
    ],
    entries
  };

  if (includeSkippedComments && skippedIds.length > 0) {
    log.comment = `Skipped ${skippedIds.length} non-HTTP ${skippedIds.length === 1 ? "invariant" : "invariants"}: ${skippedIds.join(", ")}`;
  }

  const har: Record<string, unknown> = { log };
  const content = `${pretty ? JSON.stringify(har, null, 2) : JSON.stringify(har)}\n`;

  return {
    content,
    har,
    exportedCount: entries.length,
    skippedCount: skippedIds.length,
    warnings
  };
}

/**
 * Export and atomically write a W3C HAR 1.2 archive to disk (temp file + rename in parent dir).
 */
export function writeHarArchive(
  contract: ContractV02,
  outPath: string,
  options: ExportHarOptions = {}
): ExportHarResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeHarArchive requires a valid non-empty outPath without NUL bytes."
    );
  }

  const result = exportHarArchive(contract, options);
  const resolvedOut = path.resolve(outPath.trim());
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
      // ignore cleanup failure
    }
    throw err;
  }

  return result;
}

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

function methodColor(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return ANSI.green;
    case "POST":
    case "PUT":
    case "PATCH":
      return ANSI.yellow;
    case "DELETE":
      return ANSI.red;
    default:
      return ANSI.cyan;
  }
}

function statusColor(status: number): string {
  if (status >= 500) return ANSI.red;
  if (status >= 400) return ANSI.yellow;
  if (status >= 300) return ANSI.cyan;
  return ANSI.green;
}

/**
 * Format a concise, sanitized terminal summary for a HAR 1.2 export result.
 */
export function formatPrettyHarExport(
  result: ExportHarResult,
  outPath?: string,
  color?: boolean
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[HAR EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const specLabel = style("W3C HAR 1.2", ANSI.bold, useColor);
  lines.push(`${banner} ${specLabel}`);

  if (typeof outPath === "string" && outPath.trim().length > 0) {
    lines.push(`Output:          ${sanitizeSingleLine(outPath)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const entryLabel = result.exportedCount === 1 ? "entry" : "entries";
  const summaryParts = [`${result.exportedCount} ${entryLabel}`];
  if (result.skippedCount > 0) {
    summaryParts.push(`${result.skippedCount} skipped`);
  }
  summaryParts.push(`${totalBytes} bytes`);
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  const logObj = isRecord(result.har) && isRecord(result.har.log) ? result.har.log : null;
  const rawEntries = logObj && Array.isArray(logObj.entries) ? logObj.entries : [];

  if (rawEntries.length > 0) {
    lines.push("Entries:");
    const shown = rawEntries.slice(0, MAX_PRETTY_ENTRIES);
    for (const rawEntry of shown) {
      if (!isRecord(rawEntry)) continue;
      const req = isRecord(rawEntry.request) ? rawEntry.request : {};
      const res = isRecord(rawEntry.response) ? rawEntry.response : {};
      const content = isRecord(res.content) ? res.content : {};

      const method = sanitizeSingleLine(typeof req.method === "string" ? req.method : "GET");
      const url = sanitizeSingleLine(typeof req.url === "string" ? req.url : "/");
      const status = typeof res.status === "number" && Number.isFinite(res.status) ? res.status : 200;
      const mimeType = sanitizeSingleLine(typeof content.mimeType === "string" ? content.mimeType : "application/octet-stream");
      const size = typeof content.size === "number" && Number.isFinite(content.size) ? content.size : 0;

      const m = style(method.padEnd(6), `${ANSI.bold}${methodColor(method)}`, useColor);
      const st = style(String(status), statusColor(status), useColor);
      const meta = style(`(${mimeType}, ${size} B)`, ANSI.dim, useColor);
      lines.push(`  - ${m} ${url} -> ${st} ${meta}`);
    }
    if (rawEntries.length > MAX_PRETTY_ENTRIES) {
      lines.push(`  ${style(`... and ${rawEntries.length - MAX_PRETTY_ENTRIES} more`, ANSI.dim, useColor)}`);
    }
  } else {
    lines.push(`Entries:         ${style("none", ANSI.dim, useColor)}`);
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(`  - ${style(sanitizeSingleLine(warning), ANSI.yellow, useColor)}`);
    }
    if (result.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(`  ${style(`... and ${result.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`);
    }
  }

  return lines.join("\n");
}
