import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { splitCommand } from "./exec.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonSchema } from "./types.js";

export type McpExportFormat = "node-mjs" | "ts";

export interface ExportMcpOptions {
  format?: McpExportFormat;
  title?: string;
  serverName?: string;
  baseUrl?: string;
  includeCli?: boolean;
  includeHttp?: boolean;
  includeSkippedComments?: boolean;
}

export interface ExportMcpResult {
  format: McpExportFormat;
  suggestedFilename: string;
  content: string;
  exportedCount: number;
  skippedCount: number;
  warnings: string[];
  toolNames: string[];
  baseUrl: string;
  outPath?: string;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8080";
const DEFAULT_SERVER_NAME = "vibecode-mcp-server";
const GENERATED_SERVER_VERSION = "0.1.0";
const MAX_SCHEMA_DEPTH = 12;
const MAX_BODY_DEPTH = 16;
const MAX_SCHEMA_PROPERTIES = 128;
const MAX_TOOL_NAME_LEN = 64;
const MAX_SERVER_NAME_LEN = 64;
const MAX_CLI_BASE_ARGS = 64;

const VALID_FORMATS = new Set<string>(["node-mjs", "ts"]);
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
const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SAFE_PATH_PARAM_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

const SENSITIVE_HEADER_RE =
  /(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|session[_-]?token|csrf|xsrf|secret|token|passwd|password|passphrase|credential|bearer)/i;

const SENSITIVE_QUERY_RE =
  /(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|passphrase|auth|jwt|session[_-]?id|session|sig|signature|private[_-]?key|authorization|cookie|csrf|xsrf|credential|credentials|bearer)/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf)/i;

const SENSITIVE_CLI_FLAG_RE =
  /^--?(?:token|api[_-]?key|apikey|password|passwd|passphrase|secret|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|session[_-]?id|csrf[_-]?token|xsrf[_-]?token|csrf|xsrf|cookie|authorization|bearer|private[_-]?key|credential|credentials)(?:=.*)?$/i;

const AUTH_SCHEME_VALUE_RE = /^\s*(?:bearer|basic|token|digest|apikey)\s+\S+/i;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE =
  /\b([bB][aA][sS][iI][cC])\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9._~+/=-]|[A-Z]))[A-Za-z0-9._~+/=-]{4,}/g;
const INLINE_SCHEME_TOKEN_RE =
  /\b([tT][oO][kK][eE][nN]|[aA][pP][iI][kK][eE][yY])\s+(?=[A-Za-z0-9._~+/=:-]*(?:[0-9._~+/=:-]|[A-Z]))[A-Za-z0-9._~+/=:-]{4,}/g;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|[A-Za-z0-9._~+/:-]{6,})/gi;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(?:(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s,\r\n;]+)*|(Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+(?:\[REDACTED\]|[^\s,;]+)|[^\s,;]+))/gi;
const INLINE_SENSITIVE_QUERY_RE = /([?&])([^=&\s#]+)=([^&\s#]+)/g;
const INLINE_SENSITIVE_ENV_RE =
  /\b([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;`"']+)/g;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

interface NormalizedHttpTool {
  kind: "http";
  name: string;
  invariantId: string;
  description: string;
  method: string;
  pathname: string;
  pathParams: string[];
  defaultQuery: Array<[string, string]>;
  defaultHeaders: Array<[string, string]>;
  hasBody: boolean;
  expectedStatuses: number[];
  inputSchema: JsonSchema;
}

interface NormalizedCliTool {
  kind: "cli";
  name: string;
  invariantId: string;
  description: string;
  executable: string;
  baseArgs: string[];
  expectedExitCodes: number[];
  inputSchema: JsonSchema;
}

type NormalizedTool = NormalizedHttpTool | NormalizedCliTool;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = String(name).trim();
  return isSensitiveHeader(trimmed) || SENSITIVE_HEADER_RE.test(trimmed);
}

function isSensitiveQueryName(name: string): boolean {
  const trimmed = String(name).trim();
  return (
    isSensitiveQueryParam(trimmed) ||
    SENSITIVE_QUERY_RE.test(trimmed) ||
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
    parsed.hash = "";
    const safeParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      const trimmedKey = k.trim();
      if (!trimmedKey || isForbiddenKey(trimmedKey) || isSensitiveQueryName(trimmedKey)) continue;
      if (isAuthSchemeValue(v) || /\.vibecode-vault/i.test(v)) continue;
      safeParams.append(k, redactVaultPaths(v));
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    return parsed.toString();
  } catch {
    const hashIdx = withoutAuth.indexOf("#");
    const noHash = hashIdx >= 0 ? withoutAuth.slice(0, hashIdx) : withoutAuth;
    return noHash.replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, key: string) =>
      isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
    );
  }
}

function sanitizeText(raw: string): string {
  const noNul = raw.replace(/\0/g, "");
  const noVault = redactVaultPaths(noNul);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noSensQuery = noBasicAuth.replace(
    INLINE_SENSITIVE_QUERY_RE,
    (match, sep: string, key: string) =>
      isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
  );
  const noBearer = noSensQuery.replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  const noDigest = noScheme.replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
  const noSensHeader = noDigest.replace(INLINE_SENSITIVE_HEADER_RE, (_m, cookieHdr, otherHdr) =>
    `${cookieHdr || otherHdr}: [REDACTED]`
  );
  return noSensHeader.replace(INLINE_SENSITIVE_ENV_RE, (match, key: string) =>
    isSecretFieldName(key) ? `${key}=[REDACTED]` : match
  );
}

function sanitizeSingleLineText(raw: string, maxLen = 200): string {
  const cleaned = sanitizeText(raw)
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\*\//g, "* /")
    .replace(/\$\{/g, "$ {")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

function sanitizeBaseUrl(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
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

function resolveBaseUrl(contract: ContractV02, options: ExportMcpOptions): string {
  if (typeof options.baseUrl === "string" && options.baseUrl.trim()) {
    const sanitized = sanitizeBaseUrl(options.baseUrl);
    if (sanitized) return sanitized;
  }

  if (isRecord(contract.target) && Array.isArray(contract.target.sources)) {
    for (const src of contract.target.sources) {
      if (!isRecord(src)) continue;
      if (typeof src.ref === "string" && /^https?:\/\//i.test(src.ref.trim())) {
        const sanitized = sanitizeBaseUrl(src.ref);
        if (sanitized) return sanitized;
      }
      if (
        isRecord(src.meta) &&
        typeof src.meta.baseUrl === "string" &&
        /^https?:\/\//i.test(src.meta.baseUrl.trim())
      ) {
        const sanitized = sanitizeBaseUrl(src.meta.baseUrl);
        if (sanitized) return sanitized;
      }
    }
  }

  return DEFAULT_BASE_URL;
}

function sanitizeServerName(raw: string | undefined): string {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_SERVER_NAME;
  const cleaned = sanitizeSingleLineText(raw, MAX_SERVER_NAME_LEN)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, MAX_SERVER_NAME_LEN);
  if (!cleaned || isForbiddenKey(cleaned)) return DEFAULT_SERVER_NAME;
  return cleaned;
}

function splitToAsciiWords(raw: string): string[] {
  const cleaned = sanitizeText(raw)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter((w) => w.length > 0);
}

function allocateToolName(tokens: string[], fallback: string, used: Set<string>): string {
  const joined = tokens
    .join("_")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");

  let base = joined || fallback;
  if (!/^[a-z0-9]/.test(base)) {
    base = `${fallback}_${base}`.replace(/_+/g, "_");
  }
  if (isForbiddenKey(base)) {
    base = `${fallback}_tool`;
  }
  base = base.slice(0, MAX_TOOL_NAME_LEN).replace(/[_-]+$/, "") || fallback;

  let candidate = base;
  let seq = 2;
  while (used.has(candidate) || isForbiddenKey(candidate)) {
    const suffix = `_${seq}`;
    const maxPrefix = MAX_TOOL_NAME_LEN - suffix.length;
    const prefix = base.slice(0, maxPrefix).replace(/[_-]+$/, "") || fallback;
    candidate = `${prefix}${suffix}`;
    seq += 1;
  }
  used.add(candidate);
  return candidate;
}

function sanitizePathname(rawPathname: string): string {
  const noHash = rawPathname.split("#")[0] ?? "";
  const noControl = sanitizeText(noHash)
    .replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "")
    .trim();
  if (!noControl) return "/";
  const encodedSpaces = noControl.replace(/\s+/g, "%20");
  const rawSegments = encodedSpaces.split("/");
  const stack: string[] = [];
  for (const seg of rawSegments) {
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

function parsePathAndInlineQuery(rawPath: string | undefined): {
  pathname: string;
  inlineQuery: Array<[string, string]>;
} {
  if (typeof rawPath !== "string") {
    return { pathname: "/", inlineQuery: [] };
  }
  const cleaned = rawPath.replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
  if (!cleaned) {
    return { pathname: "/", inlineQuery: [] };
  }

  if (/^https?:\/\//i.test(cleaned)) {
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

function extractPathParams(pathname: string): string[] {
  const found = new Set<string>();
  const segments = pathname.split("/");
  for (const segment of segments) {
    let candidate: string | null = null;
    if (segment.startsWith("{") && segment.endsWith("}") && segment.length > 2) {
      candidate = segment.slice(1, -1);
    } else if (segment.startsWith(":") && segment.length > 1) {
      candidate = segment.slice(1);
    }
    if (
      candidate &&
      SAFE_PATH_PARAM_RE.test(candidate) &&
      !isForbiddenKey(candidate) &&
      !isSecretFieldName(candidate)
    ) {
      found.add(candidate);
    }
  }
  return [...found];
}

function sanitizeQueryEntries(
  inlineQuery: ReadonlyArray<[string, string]>,
  structuredQuery: unknown
): Array<[string, string]> {
  const merged = new Map<string, string>();

  const consider = (rawKey: string, rawVal: string): void => {
    const cleanKey = rawKey.replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
    if (!cleanKey || isForbiddenKey(cleanKey)) return;
    if (isSensitiveQueryName(cleanKey) || /\.vibecode-vault/i.test(cleanKey)) return;
    if (/\.vibecode-vault/i.test(rawVal) || isAuthSchemeValue(rawVal)) return;
    const cleanVal = sanitizeText(rawVal).replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "");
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
    const cleanKey = rawKey.replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
    if (!cleanKey || !HEADER_NAME_TOKEN_RE.test(cleanKey)) continue;
    if (isSensitiveHeaderName(cleanKey) || /\.vibecode-vault/i.test(cleanKey)) continue;

    const rawVal = rawHeaders[rawKey];
    if (rawVal === undefined || rawVal === null) continue;
    const singleLineVal = String(rawVal)
      .replace(/\0/g, "")
      .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
      .trim();
    if (!singleLineVal || singleLineVal === "[REDACTED]") continue;
    if (isAuthSchemeValue(singleLineVal) || /\.vibecode-vault/i.test(singleLineVal)) continue;

    const cleanVal = sanitizeText(singleLineVal)
      .replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, " ")
      .trim();
    if (!cleanVal) continue;

    byLower.set(cleanKey.toLowerCase(), [cleanKey, cleanVal]);
  }

  return [...byLower.values()];
}

function extractExpectedStatuses(rawStatus: unknown): number[] {
  const valid = new Set<number>();
  const isValid = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599;
  if (isValid(rawStatus)) {
    valid.add(rawStatus);
  } else if (Array.isArray(rawStatus)) {
    for (const item of rawStatus) {
      if (isValid(item)) valid.add(item);
    }
  }
  return [...valid];
}

function extractExpectedExitCodes(rawExitCode: unknown): number[] {
  const valid = new Set<number>();
  const isValid = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255;
  if (isValid(rawExitCode)) {
    valid.add(rawExitCode);
  } else if (Array.isArray(rawExitCode)) {
    for (const item of rawExitCode) {
      if (isValid(item)) valid.add(item);
    }
  }
  return [...valid];
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return sanitizeText(value);
  if (depth >= MAX_BODY_DEPTH) return null;
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return null;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJsonValue(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      if (isSecretFieldName(key)) {
        out[key] = typeof rawVal === "object" && rawVal !== null
          ? sanitizeJsonValue(rawVal, depth + 1, seen)
          : "[REDACTED]";
      } else {
        out[key] = sanitizeJsonValue(rawVal, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeSchemaNode(
  schema: unknown,
  inSecretField = false,
  depth = 0,
  seen = new Set<object>()
): JsonSchema | undefined {
  if (!isRecord(schema)) return undefined;
  if (depth >= MAX_SCHEMA_DEPTH) return {};
  if (seen.has(schema)) return {};

  seen.add(schema);
  try {
    const out: JsonSchema = {};
    let propCount = 0;

    for (const key of Object.keys(schema)) {
      if (isForbiddenKey(key)) continue;
      // Never retain example/examples/default values in generated MCP schemas.
      if (key === "example" || key === "examples" || key === "default") continue;
      if (inSecretField && (key === "const" || key === "enum")) continue;

      const val = schema[key];
      if (val === undefined) continue;

      if (key === "type") {
        if (typeof val === "string") {
          out.type = val;
        } else if (Array.isArray(val)) {
          const types = val.filter((t): t is string => typeof t === "string");
          if (types.length > 0) out.type = types;
        }
      } else if (key === "description" && typeof val === "string") {
        const cleanDesc = sanitizeSingleLineText(val, 160);
        if (cleanDesc) out.description = cleanDesc;
      } else if (key === "nullable" && typeof val === "boolean") {
        out.nullable = val;
      } else if (key === "format" && typeof val === "string") {
        out.format = sanitizeSingleLineText(val, 64);
      } else if (key === "required" && Array.isArray(val)) {
        const reqs = val.filter(
          (item): item is string =>
            typeof item === "string" &&
            !isForbiddenKey(item) &&
            !/\.vibecode-vault/i.test(item)
        );
        if (reqs.length > 0) out.required = [...new Set(reqs)];
      } else if (key === "properties" && isRecord(val)) {
        const props: Record<string, JsonSchema> = {};
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey)) continue;
          if (propCount >= MAX_SCHEMA_PROPERTIES) break;
          const cleanPropKey = redactVaultPaths(propKey).replace(/[\r\n\0\u2028\u2029]+/g, "");
          if (!cleanPropKey || isForbiddenKey(cleanPropKey)) continue;
          propCount += 1;
          const sanitizedProp = sanitizeSchemaNode(
            val[propKey],
            inSecretField || isSecretFieldName(propKey) || isSecretFieldName(cleanPropKey),
            depth + 1,
            seen
          );
          props[cleanPropKey] = sanitizedProp ?? {};
        }
        out.properties = props;
      } else if (key === "additionalProperties") {
        if (typeof val === "boolean") {
          out.additionalProperties = val;
        } else if (isRecord(val)) {
          out.additionalProperties = sanitizeSchemaNode(val, inSecretField, depth + 1, seen) ?? {};
        }
      } else if (key === "items") {
        if (Array.isArray(val)) {
          out.items = val
            .map((item) => sanitizeSchemaNode(item, inSecretField, depth + 1, seen) ?? {})
            .slice(0, 32);
        } else if (isRecord(val)) {
          out.items = sanitizeSchemaNode(val, inSecretField, depth + 1, seen) ?? {};
        }
      } else if (key === "allOf" || key === "anyOf" || key === "oneOf") {
        if (Array.isArray(val)) {
          const branches = val
            .map((item) => sanitizeSchemaNode(item, inSecretField, depth + 1, seen))
            .filter((item): item is JsonSchema => item !== undefined);
          if (branches.length > 0) out[key] = branches;
        }
      } else if (key === "const") {
        out.const = sanitizeJsonValue(val, depth + 1, seen);
      } else if (key === "enum" && Array.isArray(val)) {
        out.enum = val.map((item) => sanitizeJsonValue(item, depth + 1, seen));
      } else if (
        (key === "minimum" || key === "maximum" || key === "minLength" || key === "maxLength" || key === "minItems" || key === "maxItems") &&
        typeof val === "number" &&
        Number.isFinite(val)
      ) {
        out[key] = val;
      }
    }

    return out;
  } finally {
    seen.delete(schema);
  }
}

function inferSchemaFromValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): JsonSchema {
  if (depth >= MAX_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") {
    return { type: Number.isInteger(value) ? "integer" : "number" };
  }
  if (typeof value === "string") return { type: "string" };
  if (typeof value !== "object") return {};
  if (seen.has(value)) return {};

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return { type: "array", items: {} };
      return { type: "array", items: inferSchemaFromValue(value[0], depth + 1, seen) };
    }
    const obj = value as Record<string, unknown>;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    let count = 0;
    for (const key of Object.keys(obj)) {
      if (isForbiddenKey(key)) continue;
      if (count >= MAX_SCHEMA_PROPERTIES) break;
      const cleanKey = redactVaultPaths(key).replace(/[\r\n\0\u2028\u2029]+/g, "");
      if (!cleanKey || isForbiddenKey(cleanKey)) continue;
      count += 1;
      const val = obj[key];
      properties[cleanKey] = inferSchemaFromValue(val, depth + 1, seen);
      if (val !== undefined && val !== null) {
        required.push(cleanKey);
      }
    }
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {})
    };
  } finally {
    seen.delete(value);
  }
}

function buildHttpInputSchema(
  pathParams: string[],
  defaultQuery: Array<[string, string]>,
  hasBody: boolean,
  requestBodySchema?: JsonSchema
): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];

  if (pathParams.length > 0) {
    const pathProps: Record<string, JsonSchema> = {};
    for (const p of pathParams) {
      pathProps[p] = { type: "string", description: `Path parameter "${p}".` };
    }
    properties.path = {
      type: "object",
      description: "Required URL path parameters.",
      properties: pathProps,
      required: [...pathParams],
      additionalProperties: false
    };
    required.push("path");
  }

  const queryProps: Record<string, JsonSchema> = {};
  for (const [k] of defaultQuery) {
    queryProps[k] = { type: "string" };
  }
  properties.query = {
    type: "object",
    description: "Optional query string parameters.",
    ...(Object.keys(queryProps).length > 0 ? { properties: queryProps } : {}),
    additionalProperties: { type: "string" }
  };

  if (hasBody) {
    properties.body =
      requestBodySchema && Object.keys(requestBodySchema).length > 0
        ? requestBodySchema
        : { type: "object", description: "Optional JSON request body." };
  }

  properties.headers = {
    type: "object",
    description: "Optional extra HTTP headers (sensitive auth should use MCP_AUTH_HEADER).",
    additionalProperties: { type: "string" }
  };

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false
  };
}

function buildCliInputSchema(): JsonSchema {
  return {
    type: "object",
    properties: {
      args: {
        type: "array",
        description: "Optional extra CLI arguments appended after the command template.",
        items: { type: "string" },
        maxItems: 64
      },
      flags: {
        type: "object",
        description: "Optional CLI flags converted to --key value (or --key for true).",
        additionalProperties: {
          oneOf: [{ type: "string" }, { type: "boolean" }]
        }
      },
      stdin: {
        type: "string",
        description: "Optional UTF-8 standard input payload."
      }
    },
    additionalProperties: false
  };
}

function deriveHttpToolTokens(method: string, pathname: string, id: string): string[] {
  const methodWord = method.toLowerCase();
  const pathWords = splitToAsciiWords(pathname);
  if (pathWords.length > 0) {
    return [methodWord, ...pathWords];
  }
  const idWords = splitToAsciiWords(id).filter((w) => w !== "inv" && w !== "http");
  if (idWords.length > 0) {
    return idWords[0] === methodWord ? idWords : [methodWord, ...idWords];
  }
  return [methodWord, "root"];
}

function deriveCliToolTokens(id: string, invariantArgs: string[]): string[] {
  const idWords = splitToAsciiWords(id).filter((w) => w !== "inv");
  if (idWords.length > 0) {
    return idWords[0] === "cli" ? idWords : ["cli", ...idWords];
  }
  const argWords = splitToAsciiWords(invariantArgs.slice(0, 3).join(" "));
  if (argWords.length > 0) {
    return ["cli", ...argWords];
  }
  return ["cli", "run"];
}

function normalizeHttpInvariant(
  inv: Invariant,
  usedToolNames: Set<string>
): NormalizedHttpTool | null {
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
  const pathParams = extractPathParams(pathname);
  const defaultQuery = sanitizeQueryEntries(inlineQuery, input.query);
  const defaultHeaders = sanitizeHeaders(input.headers);

  let hasBody = false;
  let requestBodySchema: JsonSchema | undefined;
  if (BODY_HTTP_METHODS.has(methodRaw)) {
    if (input.body !== undefined && input.body !== null) {
      hasBody = true;
      if (typeof input.body === "string") {
        const trimmed = input.body.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            requestBodySchema = sanitizeSchemaNode(inferSchemaFromValue(sanitizeJsonValue(parsed)));
          } catch {
            requestBodySchema = { type: "string" };
          }
        } else {
          requestBodySchema = { type: "string" };
        }
      } else {
        requestBodySchema = sanitizeSchemaNode(inferSchemaFromValue(sanitizeJsonValue(input.body)));
      }
    } else if (methodRaw === "POST" || methodRaw === "PUT" || methodRaw === "PATCH") {
      hasBody = true;
    }
  }

  const expectedStatuses = extractExpectedStatuses(expected.status);
  const invariantId =
    typeof inv.id === "string" && inv.id.trim()
      ? sanitizeSingleLineText(inv.id.trim(), 80)
      : "http";
  const rawDesc =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description.trim(), 180)
      : `${methodRaw} ${pathname}`;
  const description = rawDesc || `${methodRaw} ${pathname}`;

  const name = allocateToolName(
    deriveHttpToolTokens(methodRaw, pathname, invariantId),
    "http_tool",
    usedToolNames
  );

  const inputSchema = buildHttpInputSchema(pathParams, defaultQuery, hasBody, requestBodySchema);

  return {
    kind: "http",
    name,
    invariantId,
    description,
    method: methodRaw,
    pathname,
    pathParams,
    defaultQuery,
    defaultHeaders,
    hasBody,
    expectedStatuses,
    inputSchema
  };
}

function isSensitiveCliValue(raw: string): boolean {
  if (/\.vibecode-vault/i.test(raw) || isAuthSchemeValue(raw)) return true;
  const kvMatch = raw.match(/^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*[:=]/);
  if (kvMatch && kvMatch[1] && (isSensitiveHeaderName(kvMatch[1]) || isSensitiveQueryName(kvMatch[1]))) {
    return true;
  }
  return false;
}

function sanitizeCliArgList(rawArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const raw = rawArgs[i];
    if (typeof raw !== "string") continue;
    const noControl = raw.replace(/[\r\n\0\u2028\u2029]+/g, "");
    if (!noControl) continue;
    if (isSensitiveCliValue(noControl)) continue;
    const flagName = noControl.split("=")[0]?.replace(/^-{1,2}/, "") ?? "";
    if (
      SENSITIVE_CLI_FLAG_RE.test(noControl) ||
      (noControl.startsWith("-") && flagName.length > 0 && isSecretFieldName(flagName))
    ) {
      if (!noControl.includes("=")) {
        i += 1;
      }
      continue;
    }
    if ((noControl === "-H" || noControl === "--header") && i + 1 < rawArgs.length) {
      const nextRaw = String(rawArgs[i + 1] ?? "").replace(/[\r\n\0\u2028\u2029]+/g, "");
      if (isSensitiveCliValue(nextRaw)) {
        i += 1;
        continue;
      }
    }
    const sanitized = sanitizeText(noControl);
    if (!sanitized || isSensitiveCliValue(sanitized)) continue;
    out.push(sanitized);
    if (out.length >= MAX_CLI_BASE_ARGS) break;
  }
  return out;
}

function resolveCliCommandTokens(inv: Invariant, contract: ContractV02): string[] | null {
  const input = isRecord(inv.input) ? inv.input : {};

  if (typeof input.command === "string" && input.command.trim()) {
    const tokens = splitCommand(input.command.trim());
    if (tokens.length > 0) return tokens;
  } else if (Array.isArray(input.command)) {
    const tokens = input.command.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
    if (tokens.length > 0) return tokens;
  }

  const sources =
    isRecord(contract.target) && Array.isArray(contract.target.sources)
      ? contract.target.sources
      : [];

  const extractFromSource = (src: unknown): string[] | null => {
    if (!isRecord(src)) return null;
    if (isRecord(src.meta) && typeof src.meta.command === "string" && src.meta.command.trim()) {
      const tokens = splitCommand(src.meta.command.trim());
      if (tokens.length > 0) return tokens;
    }
    if (typeof src.ref === "string" && src.ref.trim() && !/^https?:\/\//i.test(src.ref.trim())) {
      const kind = typeof src.kind === "string" ? src.kind.toLowerCase() : "";
      if (kind === "cli" || kind === "script" || kind === "command" || kind === "") {
        const tokens = splitCommand(src.ref.trim());
        if (tokens.length > 0) return tokens;
      }
    }
    return null;
  };

  if (typeof inv.sourceId === "string" && inv.sourceId.trim()) {
    const matched = sources.find((s) => isRecord(s) && s.id === inv.sourceId);
    const tokens = extractFromSource(matched);
    if (tokens) return tokens;
  }

  for (const src of sources) {
    const tokens = extractFromSource(src);
    if (tokens) return tokens;
  }

  return null;
}

function normalizeCliInvariant(
  inv: Invariant,
  contract: ContractV02,
  usedToolNames: Set<string>
): NormalizedCliTool | null {
  const cmdTokens = resolveCliCommandTokens(inv, contract);
  if (!cmdTokens || cmdTokens.length === 0) {
    return null;
  }

  const rawExecutable = cmdTokens[0] ?? "";
  const cleanExecutable = rawExecutable.replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
  if (
    !cleanExecutable ||
    /\.vibecode-vault/i.test(cleanExecutable) ||
    isAuthSchemeValue(cleanExecutable)
  ) {
    return null;
  }

  const sourceBaseArgs = sanitizeCliArgList(cmdTokens.slice(1));
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};
  const rawInvArgs = Array.isArray(input.args)
    ? input.args.filter((a): a is string => typeof a === "string")
    : [];
  const invariantArgs = sanitizeCliArgList(rawInvArgs);
  const baseArgs = [...sourceBaseArgs, ...invariantArgs].slice(0, MAX_CLI_BASE_ARGS);

  const invariantId =
    typeof inv.id === "string" && inv.id.trim()
      ? sanitizeSingleLineText(inv.id.trim(), 80)
      : "cli";
  const rawDesc =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description.trim(), 180)
      : `Run CLI command (${invariantId})`;
  const description = rawDesc || `Run CLI command (${invariantId})`;

  const name = allocateToolName(
    deriveCliToolTokens(invariantId, invariantArgs),
    "cli_tool",
    usedToolNames
  );

  return {
    kind: "cli",
    name,
    invariantId,
    description,
    executable: cleanExecutable,
    baseArgs,
    expectedExitCodes: extractExpectedExitCodes(expected.exitCode),
    inputSchema: buildCliInputSchema()
  };
}

function jsString(raw: string): string {
  return JSON.stringify(raw)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/\$\{/g, "\\u0024{")
    .replace(/<\//g, "<\\/");
}

function jsJsonLiteral(value: unknown, indent = 2): string {
  const serialized = JSON.stringify(value, null, indent) ?? "null";
  return serialized
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/\$\{/g, "\\u0024{")
    .replace(/<\//g, "<\\/");
}

function suggestedFilenameFor(format: McpExportFormat): string {
  return format === "ts" ? "mcp-server.ts" : "mcp-server.mjs";
}

function emitMcpServerCode(params: {
  format: McpExportFormat;
  title: string;
  serverName: string;
  baseUrl: string;
  tools: NormalizedTool[];
  skippedIds: string[];
  includeSkippedComments: boolean;
}): string {
  const { format, title, serverName, baseUrl, tools, skippedIds, includeSkippedComments } = params;
  const isTs = format === "ts";
  const hasHttpTools = tools.some((t) => t.kind === "http");
  const hasCliTools = tools.some((t) => t.kind === "cli");

  const lines: string[] = [];

  lines.push("#!/usr/bin/env node");
  lines.push("// Generated by vibecode-anything — Standalone zero-dependency stdio MCP server.");
  lines.push(`// Title: ${sanitizeSingleLineText(title, 120)}`);
  lines.push(`// Server: ${serverName} (${format})`);
  lines.push(`// Default HTTP Base URL: ${baseUrl}`);
  lines.push("// Runtime env: MCP_TARGET_URL (override HTTP base URL), MCP_AUTH_HEADER (optional runtime auth header).");
  if (includeSkippedComments && skippedIds.length > 0) {
    lines.push(`// Skipped non-exported invariants (${skippedIds.length}):`);
    for (const id of skippedIds) {
      lines.push(`//   - ${sanitizeSingleLineText(id, 100)}`);
    }
  }
  lines.push("");

  lines.push('import readline from "node:readline";');
  if (hasCliTools) {
    lines.push('import { spawnSync } from "node:child_process";');
  }
  lines.push("");

  if (isTs) {
    lines.push("interface JsonRpcError {");
    lines.push("  code: number;");
    lines.push("  message: string;");
    lines.push("  data?: unknown;");
    lines.push("}");
    lines.push("");
    lines.push("interface JsonRpcResponse {");
    lines.push('  jsonrpc: "2.0";');
    lines.push("  id: string | number | null;");
    lines.push("  result?: unknown;");
    lines.push("  error?: JsonRpcError;");
    lines.push("}");
    lines.push("");
    lines.push("interface PublicToolDef {");
    lines.push("  name: string;");
    lines.push("  description: string;");
    lines.push("  inputSchema: Record<string, unknown>;");
    lines.push("}");
    lines.push("");
    lines.push("interface HttpToolSpec extends PublicToolDef {");
    lines.push('  kind: "http";');
    lines.push("  method: string;");
    lines.push("  pathname: string;");
    lines.push("  pathParams: readonly string[];");
    lines.push("  defaultQuery: ReadonlyArray<readonly [string, string]>;");
    lines.push("  defaultHeaders: ReadonlyArray<readonly [string, string]>;");
    lines.push("  hasBody: boolean;");
    lines.push("  expectedStatuses: readonly number[];");
    lines.push("}");
    lines.push("");
    lines.push("interface CliToolSpec extends PublicToolDef {");
    lines.push('  kind: "cli";');
    lines.push("  executable: string;");
    lines.push("  baseArgs: readonly string[];");
    lines.push("  expectedExitCodes: readonly number[];");
    lines.push("}");
    lines.push("");
    lines.push("type ToolSpec = HttpToolSpec | CliToolSpec;");
    lines.push("");
    lines.push("interface McpToolCallResult {");
    lines.push('  content: Array<{ type: "text"; text: string }>;');
    lines.push("  isError?: boolean;");
    lines.push("}");
    lines.push("");
  }

  lines.push(`const SERVER_NAME = ${jsString(serverName)};`);
  lines.push(`const SERVER_VERSION = ${jsString(GENERATED_SERVER_VERSION)};`);
  lines.push(`const DEFAULT_BASE_URL = ${jsString(baseUrl)};`);
  lines.push('const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];');
  lines.push("");
  lines.push("const PARSE_ERROR = -32700;");
  lines.push("const INVALID_REQUEST = -32600;");
  lines.push("const METHOD_NOT_FOUND = -32601;");
  lines.push("const INVALID_PARAMS = -32602;");
  lines.push("const INTERNAL_ERROR = -32603;");
  lines.push("");
  lines.push('const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);'.replace(isTs ? "" : "<string>", ""));
  lines.push("const MAX_ARG_DEPTH = 16;");
  if (hasHttpTools) {
    lines.push("const HTTP_TIMEOUT_MS = 15000;");
    lines.push("const MAX_HTTP_BODY_BYTES = 1024 * 1024;");
    lines.push("const HEADER_NAME_RE = /^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$/;");
  }
  if (hasCliTools) {
    lines.push("const CLI_TIMEOUT_MS = 15000;");
    lines.push("const MAX_CLI_ARGS = 64;");
    lines.push("const MAX_CLI_ARG_LEN = 4096;");
    lines.push("const MAX_CLI_STDIN_BYTES = 256 * 1024;");
    lines.push("const MAX_CLI_BUFFER = 4 * 1024 * 1024;");
    lines.push("const SAFE_FLAG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;");
  }
  lines.push("");

  const serializedTools = tools.map((tool) => {
    if (tool.kind === "http") {
      return {
        kind: "http",
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        method: tool.method,
        pathname: tool.pathname,
        pathParams: tool.pathParams,
        defaultQuery: tool.defaultQuery,
        defaultHeaders: tool.defaultHeaders,
        hasBody: tool.hasBody,
        expectedStatuses: tool.expectedStatuses
      };
    }
    return {
      kind: "cli",
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      executable: tool.executable,
      baseArgs: tool.baseArgs,
      expectedExitCodes: tool.expectedExitCodes
    };
  });

  if (isTs) {
    lines.push(`const TOOLS: readonly ToolSpec[] = ${jsJsonLiteral(serializedTools, 2)};`);
    lines.push("");
    lines.push("const PUBLIC_TOOLS: readonly PublicToolDef[] = TOOLS.map((tool) => ({");
    lines.push("  name: tool.name,");
    lines.push("  description: tool.description,");
    lines.push("  inputSchema: tool.inputSchema");
    lines.push("}));");
    lines.push("");
    lines.push("const TOOL_MAP = new Map<string, ToolSpec>(TOOLS.map((tool) => [tool.name, tool]));");
  } else {
    lines.push(`const TOOLS = ${jsJsonLiteral(serializedTools, 2)};`);
    lines.push("");
    lines.push("const PUBLIC_TOOLS = TOOLS.map((tool) => ({");
    lines.push("  name: tool.name,");
    lines.push("  description: tool.description,");
    lines.push("  inputSchema: tool.inputSchema");
    lines.push("}));");
    lines.push("");
    lines.push("const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]));");
  }
  lines.push("");

  // Utility helpers
  lines.push(
    isTs
      ? "function isPlainObject(value: unknown): value is Record<string, unknown> {"
      : "function isPlainObject(value) {"
  );
  lines.push('  return value !== null && typeof value === "object" && !Array.isArray(value);');
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "function hasOwn(obj: Record<string, unknown>, key: string): boolean {"
      : "function hasOwn(obj, key) {"
  );
  lines.push("  return Object.prototype.hasOwnProperty.call(obj, key);");
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "function findForbiddenKey(value: unknown, depth = 0): string | null {"
      : "function findForbiddenKey(value, depth = 0) {"
  );
  lines.push('  if (depth > MAX_ARG_DEPTH) return "max_depth_exceeded";');
  lines.push('  if (value === null || typeof value !== "object") return null;');
  lines.push("  if (Array.isArray(value)) {");
  lines.push("    for (const item of value) {");
  lines.push("      const bad = findForbiddenKey(item, depth + 1);");
  lines.push("      if (bad) return bad;");
  lines.push("    }");
  lines.push("    return null;");
  lines.push("  }");
  lines.push("  const rec = value" + (isTs ? " as Record<string, unknown>" : "") + ";");
  lines.push("  for (const key of Object.getOwnPropertyNames(rec)) {");
  lines.push("    if (FORBIDDEN_KEYS.has(key)) return key;");
  lines.push("    const bad = findForbiddenKey(rec[key], depth + 1);");
  lines.push("    if (bad) return bad;");
  lines.push("  }");
  lines.push("  return null;");
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "function toErrorMessage(err: unknown): string {"
      : "function toErrorMessage(err) {"
  );
  lines.push('  if (err instanceof Error) return err.message;');
  lines.push('  return typeof err === "string" ? err : String(err);');
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "function makeTextResult(payload: unknown, isError = false): McpToolCallResult {"
      : "function makeTextResult(payload, isError = false) {"
  );
  lines.push('  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);');
  lines.push("  return {");
  lines.push('    content: [{ type: "text", text }],');
  lines.push("    ...(isError ? { isError: true } : {})");
  lines.push("  };");
  lines.push("}");
  lines.push("");

  if (hasHttpTools) {
    lines.push(
      isTs
        ? "function resolveTargetBaseUrl(): string {"
        : "function resolveTargetBaseUrl() {"
    );
    lines.push('  const raw = (process.env.MCP_TARGET_URL || DEFAULT_BASE_URL).trim();');
    lines.push("  let parsed" + (isTs ? ": URL" : "") + ";");
    lines.push("  try {");
    lines.push("    parsed = new URL(raw);");
    lines.push("  } catch {");
    lines.push('    throw new Error("Invalid MCP_TARGET_URL: must be an absolute http(s) URL.");');
    lines.push("  }");
    lines.push('  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {');
    lines.push('    throw new Error("Invalid MCP_TARGET_URL protocol: only http: and https: are allowed.");');
    lines.push("  }");
    lines.push('  const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\\/+$/, "");');
    lines.push("  return parsed.origin + cleanPath;");
    lines.push("}");
    lines.push("");

    lines.push(
      isTs
        ? "function deleteHeaderCaseInsensitive(headers: Record<string, string>, targetName: string): void {"
        : "function deleteHeaderCaseInsensitive(headers, targetName) {"
    );
    lines.push("  const lower = targetName.toLowerCase();");
    lines.push("  for (const existing of Object.keys(headers)) {");
    lines.push("    if (existing.toLowerCase() === lower) {");
    lines.push("      delete headers[existing];");
    lines.push("    }");
    lines.push("  }");
    lines.push("}");
    lines.push("");

    lines.push(
      isTs
        ? "function applyAuthHeader(headers: Record<string, string>): void {"
        : "function applyAuthHeader(headers) {"
    );
    lines.push('  const rawAuth = process.env.MCP_AUTH_HEADER;');
    lines.push('  if (typeof rawAuth !== "string" || !rawAuth.trim()) return;');
    lines.push("  if (/[\\r\\n\\0]/.test(rawAuth)) {");
    lines.push('    throw new Error("Invalid MCP_AUTH_HEADER: control characters are not allowed.");');
    lines.push("  }");
    lines.push("  const trimmed = rawAuth.trim();");
    lines.push('  const colonIdx = trimmed.indexOf(":");');
    lines.push("  if (colonIdx >= 0) {");
    lines.push("    const headerName = trimmed.slice(0, colonIdx).trim();");
    lines.push("    const headerValue = trimmed.slice(colonIdx + 1).trim();");
    lines.push("    if (!HEADER_NAME_RE.test(headerName) || FORBIDDEN_KEYS.has(headerName) || FORBIDDEN_KEYS.has(headerName.toLowerCase()) || headerValue.length === 0) {");
    lines.push('      throw new Error("Invalid MCP_AUTH_HEADER: forbidden or malformed header name/value.");');
    lines.push("    }");
    lines.push("    deleteHeaderCaseInsensitive(headers, headerName);");
    lines.push("    headers[headerName] = headerValue;");
    lines.push("    return;");
    lines.push("  }");
    lines.push('  deleteHeaderCaseInsensitive(headers, "Authorization");');
    lines.push('  headers["Authorization"] = trimmed;');
    lines.push("}");
    lines.push("");

    lines.push(
      isTs
        ? "async function executeHttpTool(tool: HttpToolSpec, args: Record<string, unknown>): Promise<McpToolCallResult> {"
        : "async function executeHttpTool(tool, args) {"
    );
    lines.push("  const baseUrl = resolveTargetBaseUrl();");
    lines.push("  const baseParsed = new URL(baseUrl);");
    lines.push('  const basePrefix = baseParsed.pathname === "/" ? "/" : baseParsed.pathname.replace(/\\/+$/, "") + "/";');
    lines.push("  let resolvedPath = tool.pathname;");
    lines.push("  if (tool.pathParams.length > 0) {");
    lines.push("    const rawPathArgs = args.path;");
    lines.push("    if (!isPlainObject(rawPathArgs)) {");
    lines.push('      throw new Error("Missing required path parameters object.");');
    lines.push("    }");
    lines.push("    const paramValues" + (isTs ? ": Record<string, string>" : "") + " = Object.create(null)" + (isTs ? " as Record<string, string>" : "") + ";");
    lines.push("    for (const paramName of tool.pathParams) {");
    lines.push("      if (!hasOwn(rawPathArgs, paramName)) {");
    lines.push('        throw new Error("Missing required path parameter: " + paramName);');
    lines.push("      }");
    lines.push("      const rawVal = rawPathArgs[paramName];");
    lines.push('      if (typeof rawVal !== "string" && typeof rawVal !== "number") {');
    lines.push('        throw new Error("Path parameter must be a string or number: " + paramName);');
    lines.push("      }");
    lines.push("      const strVal = String(rawVal);");
    lines.push('      if (!strVal || strVal === "." || strVal === ".." || /[\\r\\n\\0]/.test(strVal)) {');
    lines.push('        throw new Error("Invalid path parameter value: " + paramName);');
    lines.push("      }");
    lines.push("      paramValues[paramName] = encodeURIComponent(strVal);");
    lines.push("    }");
    lines.push('    resolvedPath = tool.pathname.split("/").map((seg) => {');
    lines.push('      if (seg.startsWith("{") && seg.endsWith("}")) {');
    lines.push("        const key = seg.slice(1, -1);");
    lines.push("        if (hasOwn(paramValues, key)) return paramValues[key];");
    lines.push('      } else if (seg.startsWith(":")) {');
    lines.push("        const key = seg.slice(1);");
    lines.push("        if (hasOwn(paramValues, key)) return paramValues[key];");
    lines.push("      }");
    lines.push("      return seg;");
    lines.push('    }).join("/");');
    lines.push("  }");
    lines.push("");
    lines.push("  const url = new URL(baseUrl + resolvedPath);");
    lines.push('  const baseExact = basePrefix === "/" ? "/" : basePrefix.slice(0, -1);');
    lines.push('  if (url.origin !== baseParsed.origin || (basePrefix !== "/" && url.pathname !== baseExact && !url.pathname.startsWith(basePrefix))) {');
    lines.push('    throw new Error("Resolved request URL escapes configured MCP_TARGET_URL base path.");');
    lines.push("  }");
    lines.push("  for (const [k, v] of tool.defaultQuery) {");
    lines.push("    url.searchParams.set(k, v);");
    lines.push("  }");
    lines.push("  if (args.query !== undefined) {");
    lines.push("    if (!isPlainObject(args.query)) {");
    lines.push('      throw new Error("query must be a plain object.");');
    lines.push("    }");
    lines.push("    for (const key of Object.keys(args.query)) {");
    lines.push("      if (FORBIDDEN_KEYS.has(key)) continue;");
    lines.push("      const val = args.query[key];");
    lines.push("      if (val === undefined || val === null) continue;");
    lines.push('      if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {');
    lines.push('        throw new Error("Query parameter must be scalar: " + key);');
    lines.push("      }");
    lines.push("      url.searchParams.set(key, String(val));");
    lines.push("    }");
    lines.push("  }");
    lines.push("");
    lines.push("  const headers" + (isTs ? ": Record<string, string>" : "") + " = Object.create(null)" + (isTs ? " as Record<string, string>" : "") + ";");
    lines.push("  for (const [k, v] of tool.defaultHeaders) {");
    lines.push("    headers[k] = v;");
    lines.push("  }");
    lines.push("  if (args.headers !== undefined) {");
    lines.push("    if (!isPlainObject(args.headers)) {");
    lines.push('      throw new Error("headers must be a plain object.");');
    lines.push("    }");
    lines.push("    for (const key of Object.keys(args.headers)) {");
    lines.push("      if (FORBIDDEN_KEYS.has(key) || !HEADER_NAME_RE.test(key)) {");
    lines.push('        throw new Error("Invalid HTTP header name: " + key);');
    lines.push("      }");
    lines.push("      const val = args.headers[key];");
    lines.push('      if (typeof val !== "string" || /[\\r\\n\\0]/.test(val)) {');
    lines.push('        throw new Error("Invalid HTTP header value for: " + key);');
    lines.push("      }");
    lines.push("      deleteHeaderCaseInsensitive(headers, key);");
    lines.push("      headers[key] = val;");
    lines.push("    }");
    lines.push("  }");
    lines.push("  applyAuthHeader(headers);");
    lines.push("");
    lines.push("  let requestBody" + (isTs ? ": string | undefined" : "") + ";");
    lines.push("  if (tool.hasBody && args.body !== undefined) {");
    lines.push('    if (typeof args.body === "string") {');
    lines.push("      requestBody = args.body;");
    lines.push("    } else {");
    lines.push("      requestBody = JSON.stringify(args.body);");
    lines.push('      const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");');
    lines.push('      if (!hasContentType) headers["Content-Type"] = "application/json";');
    lines.push("    }");
    lines.push("  }");
    lines.push("");
    lines.push("  const res = await fetch(url.toString(), {");
    lines.push("    method: tool.method,");
    lines.push("    headers,");
    lines.push("    ...(requestBody !== undefined ? { body: requestBody } : {}),");
    lines.push("    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)");
    lines.push("  });");
    lines.push('  const contentType = res.headers.get("content-type") || "";');
    lines.push("  const rawText = await res.text();");
    lines.push("  const truncated = rawText.length > MAX_HTTP_BODY_BYTES;");
    lines.push("  const textBody = truncated ? rawText.slice(0, MAX_HTTP_BODY_BYTES) : rawText;");
    lines.push("  let parsedBody" + (isTs ? ": unknown" : "") + " = textBody;");
    lines.push('  if (!truncated && (contentType.toLowerCase().includes("json") || /^\\s*[{\\[]/.test(textBody))) {');
    lines.push("    try {");
    lines.push("      parsedBody = JSON.parse(textBody);");
    lines.push("    } catch {");
    lines.push("      parsedBody = textBody;");
    lines.push("    }");
    lines.push("  }");
    lines.push("  const expectedOk = tool.expectedStatuses.length > 0 ? tool.expectedStatuses.includes(res.status) : res.ok;");
    lines.push("  return makeTextResult(");
    lines.push("    {");
    lines.push("      ok: expectedOk,");
    lines.push("      status: res.status,");
    lines.push("      statusText: res.statusText,");
    lines.push("      url: url.toString(),");
    lines.push("      contentType,");
    lines.push("      ...(truncated ? { truncated: true } : {}),");
    lines.push("      body: parsedBody");
    lines.push("    },");
    lines.push("    !expectedOk");
    lines.push("  );");
    lines.push("}");
    lines.push("");
  }

  if (hasCliTools) {
    lines.push(
      isTs
        ? "function executeCliTool(tool: CliToolSpec, args: Record<string, unknown>): McpToolCallResult {"
        : "function executeCliTool(tool, args) {"
    );
    lines.push("  const userArgs" + (isTs ? ": string[]" : "") + " = [];");
    lines.push("  if (args.args !== undefined) {");
    lines.push("    if (!Array.isArray(args.args)) {");
    lines.push('      throw new Error("args must be an array of strings.");');
    lines.push("    }");
    lines.push("    if (args.args.length > MAX_CLI_ARGS) {");
    lines.push('      throw new Error("Too many CLI arguments (max " + MAX_CLI_ARGS + ").");');
    lines.push("    }");
    lines.push("    for (const item of args.args) {");
    lines.push('      if (typeof item !== "string") throw new Error("Every CLI argument must be a string.");');
    lines.push('      if (item.includes("\\0")) throw new Error("CLI argument cannot contain NUL bytes.");');
    lines.push('      if (item.length > MAX_CLI_ARG_LEN) throw new Error("CLI argument exceeds max length.");');
    lines.push("      userArgs.push(item);");
    lines.push("    }");
    lines.push("  }");
    lines.push("  if (args.flags !== undefined) {");
    lines.push("    if (!isPlainObject(args.flags)) {");
    lines.push('      throw new Error("flags must be a plain object.");');
    lines.push("    }");
    lines.push("    for (const key of Object.keys(args.flags)) {");
    lines.push("      if (FORBIDDEN_KEYS.has(key) || !SAFE_FLAG_NAME_RE.test(key)) {");
    lines.push('        throw new Error("Invalid CLI flag name: " + key);');
    lines.push("      }");
    lines.push("      const val = args.flags[key];");
    lines.push("      if (val === false || val === undefined) continue;");
    lines.push('      const flagToken = key.length === 1 ? "-" + key : "--" + key;');
    lines.push("      if (val === true) {");
    lines.push("        userArgs.push(flagToken);");
    lines.push('      } else if (typeof val === "string") {');
    lines.push('        if (val.includes("\\0") || val.length > MAX_CLI_ARG_LEN) throw new Error("Invalid CLI flag value: " + key);');
    lines.push("        userArgs.push(flagToken, val);");
    lines.push("      } else {");
    lines.push('        throw new Error("CLI flag value must be string or boolean: " + key);');
    lines.push("      }");
    lines.push("      if (userArgs.length > MAX_CLI_ARGS) {");
    lines.push('        throw new Error("Too many CLI arguments (max " + MAX_CLI_ARGS + ").");');
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push("");
    lines.push("  let stdinPayload" + (isTs ? ": string | undefined" : "") + ";");
    lines.push("  if (args.stdin !== undefined) {");
    lines.push('    if (typeof args.stdin !== "string") throw new Error("stdin must be a string.");');
    lines.push("    if (Buffer.byteLength(args.stdin, \"utf8\") > MAX_CLI_STDIN_BYTES) {");
    lines.push('      throw new Error("stdin exceeds maximum allowed size.");');
    lines.push("    }");
    lines.push("    stdinPayload = args.stdin;");
    lines.push("  }");
    lines.push("");
    lines.push("  const argList = [...tool.baseArgs, ...userArgs];");
    lines.push("  const res = spawnSync(tool.executable, argList, {");
    lines.push("    shell: false,");
    lines.push('    encoding: "utf8",');
    lines.push("    timeout: CLI_TIMEOUT_MS,");
    lines.push("    windowsHide: true,");
    lines.push("    maxBuffer: MAX_CLI_BUFFER,");
    lines.push("    ...(stdinPayload !== undefined ? { input: stdinPayload } : {})");
    lines.push("  });");
    if (isTs) {
      lines.push('  const errCode = res.error && "code" in res.error && typeof (res.error as NodeJS.ErrnoException).code === "string" ? (res.error as NodeJS.ErrnoException).code : undefined;');
    } else {
      lines.push('  const errCode = res.error && typeof res.error.code === "string" ? res.error.code : undefined;');
    }
    lines.push('  const timedOut = errCode === "ETIMEDOUT";');
    lines.push("  const exitCode = typeof res.status === \"number\" ? res.status : null;");
    lines.push("  const expectedOk =");
    lines.push("    !res.error &&");
    lines.push("    (tool.expectedExitCodes.length > 0");
    lines.push("      ? exitCode !== null && tool.expectedExitCodes.includes(exitCode)");
    lines.push("      : exitCode === 0);");
    lines.push("  return makeTextResult(");
    lines.push("    {");
    lines.push("      ok: expectedOk,");
    lines.push("      exitCode,");
    lines.push('      stdout: typeof res.stdout === "string" ? res.stdout : "",');
    lines.push('      stderr: typeof res.stderr === "string" ? res.stderr : "",');
    lines.push("      signal: res.signal ?? null,");
    lines.push("      timedOut,");
    lines.push("      ...(res.error ? { error: res.error.message } : {})");
    lines.push("    },");
    lines.push("    !expectedOk");
    lines.push("  );");
    lines.push("}");
    lines.push("");
  }

  // Dispatch handleSingle & handleMessage
  lines.push(
    isTs
      ? "async function handleSingle(msg: unknown): Promise<JsonRpcResponse | null> {"
      : "async function handleSingle(msg) {"
  );
  lines.push("  const rec = isPlainObject(msg) ? msg : null;");
  lines.push('  const rawId = rec && hasOwn(rec, "id") ? rec.id : undefined;');
  lines.push("  const hasId = rawId !== undefined;");
  lines.push(
    '  const validId = rawId === undefined || rawId === null || typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId));'
  );
  lines.push(
    "  const errorId" +
      (isTs ? ": string | number | null" : "") +
      ' = validId && rawId !== undefined ? (rawId' +
      (isTs ? " as string | number | null" : "") +
      ") : null;"
  );
  lines.push(
    isTs
      ? "  const fail = (code: number, message: string): JsonRpcResponse | null =>"
      : "  const fail = (code, message) =>"
  );
  lines.push('    hasId ? { jsonrpc: "2.0", id: errorId, error: { code, message } } : null;');
  lines.push(
    isTs
      ? "  const reply = (result: unknown): JsonRpcResponse | null =>"
      : "  const reply = (result) =>"
  );
  lines.push('    hasId ? { jsonrpc: "2.0", id: errorId, result } : null;');
  lines.push("");
  lines.push("  if (!validId) {");
  lines.push('    return { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid Request: id must be a string, number, or null" } };');
  lines.push("  }");
  lines.push('  if (!rec || typeof rec.method !== "string" || rec.method.length === 0) {');
  lines.push('    return { jsonrpc: "2.0", id: errorId, error: { code: INVALID_REQUEST, message: "Invalid Request: expected a JSON-RPC 2.0 object with a method" } };');
  lines.push("  }");
  lines.push('  if (rec.jsonrpc !== undefined && rec.jsonrpc !== "2.0") {');
  lines.push('    return { jsonrpc: "2.0", id: errorId, error: { code: INVALID_REQUEST, message: \'Invalid Request: jsonrpc must be "2.0"\' } };');
  lines.push("  }");
  lines.push("  const badRequestKey = findForbiddenKey(rec);");
  lines.push("  if (badRequestKey) {");
  lines.push('    return fail(INVALID_PARAMS, "Forbidden key in JSON-RPC request: " + badRequestKey);');
  lines.push("  }");
  lines.push("");
  lines.push("  switch (rec.method) {");
  lines.push('    case "initialize": {');
  lines.push("      const params = isPlainObject(rec.params) ? rec.params : null;");
  lines.push('      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;');
  lines.push("      const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)");
  lines.push("        ? requested");
  lines.push("        : SUPPORTED_PROTOCOL_VERSIONS[0];");
  lines.push("      return reply({");
  lines.push("        protocolVersion,");
  lines.push("        capabilities: {");
  lines.push("          tools: { listChanged: false }");
  lines.push("        },");
  lines.push("        serverInfo: {");
  lines.push("          name: SERVER_NAME,");
  lines.push("          version: SERVER_VERSION");
  lines.push("        }");
  lines.push("      });");
  lines.push("    }");
  lines.push('    case "notifications/initialized":');
  lines.push('    case "notifications/cancelled":');
  lines.push("      return null;");
  lines.push('    case "ping":');
  lines.push("      return reply({});");
  lines.push('    case "tools/list":');
  lines.push("      return reply({ tools: PUBLIC_TOOLS });");
  lines.push('    case "tools/call": {');
  lines.push("      if (!isPlainObject(rec.params)) {");
  lines.push('        return fail(INVALID_PARAMS, "tools/call params must be an object");');
  lines.push("      }");
  lines.push("      const toolName = rec.params.name;");
  lines.push('      if (typeof toolName !== "string" || !toolName || FORBIDDEN_KEYS.has(toolName)) {');
  lines.push('        return fail(INVALID_PARAMS, "tools/call requires a valid params.name");');
  lines.push("      }");
  lines.push("      const rawArgs = rec.params.arguments;");
  lines.push("      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {");
  lines.push('        return fail(INVALID_PARAMS, "tools/call params.arguments must be a plain object");');
  lines.push("      }");
  lines.push("      const args = (rawArgs" + (isTs ? " as Record<string, unknown> | undefined" : "") + ") || {};");
  lines.push("      const badKey = findForbiddenKey(args);");
  lines.push("      if (badKey) {");
  lines.push('        return fail(INVALID_PARAMS, "Forbidden key in tool arguments: " + badKey);');
  lines.push("      }");
  lines.push("      const tool = TOOL_MAP.get(toolName);");
  lines.push("      if (!tool) {");
  lines.push('        return fail(INVALID_PARAMS, "Unknown tool: " + toolName);');
  lines.push("      }");
  lines.push("      try {");
  if (hasHttpTools && hasCliTools) {
    lines.push('        const result = tool.kind === "http" ? await executeHttpTool(tool, args) : executeCliTool(tool, args);');
    lines.push("        return reply(result);");
  } else if (hasHttpTools) {
    lines.push('        if (tool.kind === "http") {');
    lines.push("          return reply(await executeHttpTool(tool, args));");
    lines.push("        }");
    lines.push('        return fail(INTERNAL_ERROR, "Unsupported tool kind");');
  } else if (hasCliTools) {
    lines.push('        if (tool.kind === "cli") {');
    lines.push("          return reply(executeCliTool(tool, args));");
    lines.push("        }");
    lines.push('        return fail(INTERNAL_ERROR, "Unsupported tool kind");');
  } else {
    lines.push('        return fail(INVALID_PARAMS, "Unknown tool: " + toolName);');
  }
  lines.push("      } catch (err" + (isTs ? ": unknown" : "") + ") {");
  lines.push("        return reply(makeTextResult({ ok: false, tool: toolName, error: toErrorMessage(err) }, true));");
  lines.push("      }");
  lines.push("    }");
  lines.push("    default:");
  lines.push('      return fail(METHOD_NOT_FOUND, "Method not found: " + rec.method);');
  lines.push("  }");
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "async function handleMessage(msg: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {"
      : "async function handleMessage(msg) {"
  );
  lines.push("  if (Array.isArray(msg)) {");
  lines.push("    if (msg.length === 0) {");
  lines.push('      return { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid Request: empty batch" } };');
  lines.push("    }");
  lines.push("    const out" + (isTs ? ": JsonRpcResponse[]" : "") + " = [];");
  lines.push("    for (const item of msg) {");
  lines.push("      const res = await handleSingle(item);");
  lines.push("      if (res) out.push(res);");
  lines.push("    }");
  lines.push("    return out.length > 0 ? out : null;");
  lines.push("  }");
  lines.push("  return handleSingle(msg);");
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "function writeMessage(payload: JsonRpcResponse | JsonRpcResponse[]): void {"
      : "function writeMessage(payload) {"
  );
  lines.push('  process.stdout.write(JSON.stringify(payload) + "\\n");');
  lines.push("}");
  lines.push("");

  lines.push(
    isTs
      ? "async function processLine(line: string): Promise<void> {"
      : "async function processLine(line) {"
  );
  lines.push("  const trimmed = line.trim();");
  lines.push("  if (!trimmed) return;");
  lines.push("  let msg" + (isTs ? ": unknown" : "") + ";");
  lines.push("  try {");
  lines.push("    msg = JSON.parse(trimmed);");
  lines.push("  } catch (err" + (isTs ? ": unknown" : "") + ") {");
  lines.push('    writeMessage({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Parse error: " + toErrorMessage(err) } });');
  lines.push("    return;");
  lines.push("  }");
  lines.push("  try {");
  lines.push("    const response = await handleMessage(msg);");
  lines.push("    if (response) writeMessage(response);");
  lines.push("  } catch (err" + (isTs ? ": unknown" : "") + ") {");
  lines.push("    const rec = isPlainObject(msg) ? msg : null;");
  lines.push('    const id' + (isTs ? ": string | number | null" : "") + ' = rec && (typeof rec.id === "string" || typeof rec.id === "number") ? rec.id : null;');
  lines.push('    writeMessage({ jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message: "Internal error: " + toErrorMessage(err) } });');
  lines.push("  }");
  lines.push("}");
  lines.push("");

  lines.push("function startStdioServer()" + (isTs ? ": void" : "") + " {");
  lines.push("  const rl = readline.createInterface({");
  lines.push("    input: process.stdin,");
  lines.push("    crlfDelay: Infinity,");
  lines.push("    terminal: false");
  lines.push("  });");
  lines.push("  let queue = Promise.resolve();");
  lines.push('  rl.on("line", (line' + (isTs ? ": string" : "") + ") => {");
  lines.push("    queue = queue.then(() => processLine(line)).catch((err" + (isTs ? ": unknown" : "") + ") => {");
  lines.push('      process.stderr.write("mcp-server error: " + toErrorMessage(err) + "\\n");');
  lines.push("    });");
  lines.push("  });");
  lines.push("}");
  lines.push("");
  lines.push("startStdioServer();");
  lines.push("");

  return lines.join("\n");
}

/**
 * Compile visible HTTP and CLI invariants from a v0.2 contract into a standalone,
 * zero-dependency runnable stdio JSON-RPC 2.0 MCP server.
 */
export function exportMcpServer(
  contract: ContractV02,
  options: ExportMcpOptions = {}
): ExportMcpResult {
  if (!isRecord(contract)) {
    throw new VibecodeError("CONTRACT_INVALID", "exportMcpServer requires a valid contract object.");
  }

  const format: McpExportFormat = options.format ?? "node-mjs";
  if (!VALID_FORMATS.has(format)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported MCP server export format "${String(format)}". Expected "node-mjs" or "ts".`
    );
  }

  const includeHttp = options.includeHttp !== false;
  const includeCli = options.includeCli !== false;
  const includeSkippedComments = options.includeSkippedComments !== false;

  const targetName =
    isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()
      ? contract.target.name.trim()
      : DEFAULT_SERVER_NAME;
  const serverName = sanitizeServerName(options.serverName ?? targetName);
  const title = sanitizeSingleLineText(options.title ?? `${targetName} MCP Server`, 120) || "MCP Server";
  const baseUrl = resolveBaseUrl(contract, options);

  const tools: NormalizedTool[] = [];
  const skippedIds: string[] = [];
  const warnings: string[] = [];
  const usedToolNames = new Set<string>();

  const invariants = Array.isArray(contract.invariants) ? contract.invariants : [];
  for (const inv of invariants) {
    if (!isRecord(inv)) continue;

    // Holdout invariants MUST remain completely invisible: no tools, comments, counts, or warnings.
    if (inv.holdout === true) {
      continue;
    }

    const invId =
      typeof inv.id === "string" && inv.id.trim()
        ? sanitizeSingleLineText(inv.id.trim(), 80)
        : "unknown";

    if (inv.type === "http") {
      if (!includeHttp) {
        skippedIds.push(invId);
        continue;
      }
      const normalized = normalizeHttpInvariant(inv, usedToolNames);
      if (!normalized) {
        skippedIds.push(invId);
        warnings.push(`Skipped HTTP invariant "${invId}" due to unsupported HTTP method.`);
        continue;
      }
      tools.push(normalized);
      continue;
    }

    if (inv.type === "command") {
      if (!includeCli) {
        skippedIds.push(invId);
        continue;
      }
      const normalized = normalizeCliInvariant(inv, contract, usedToolNames);
      if (!normalized) {
        skippedIds.push(invId);
        warnings.push(`Skipped CLI invariant "${invId}" because no safe CLI executable could be resolved.`);
        continue;
      }
      tools.push(normalized);
      continue;
    }

    skippedIds.push(invId);
  }

  if (tools.length === 0) {
    warnings.push("No visible HTTP or CLI invariants exported; generated empty MCP server scaffold.");
  }

  const content = emitMcpServerCode({
    format,
    title,
    serverName,
    baseUrl,
    tools,
    skippedIds,
    includeSkippedComments
  });

  return {
    format,
    suggestedFilename: suggestedFilenameFor(format),
    content,
    exportedCount: tools.length,
    skippedCount: skippedIds.length,
    warnings,
    toolNames: tools.map((t) => t.name),
    baseUrl
  };
}

/**
 * Generate and atomically write a standalone stdio MCP server file to disk via temp file + rename.
 */
export function writeMcpServer(
  contract: ContractV02,
  outPath: string,
  options: ExportMcpOptions = {}
): ExportMcpResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeMcpServer requires a valid non-empty outPath without NUL bytes."
    );
  }

  const trimmedPath = outPath.trim();
  const resolvedOut = path.resolve(trimmedPath);
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeMcpServer outPath must point to a file, not a directory."
    );
  }

  const result = exportMcpServer(contract, options);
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

function style(text: string, codes: string, useColor: boolean): string {
  return useColor ? `${codes}${text}${ANSI.reset}` : text;
}

/**
 * Render a pure ASCII/ANSI terminal summary for an MCP server export with zero raw secrets or vault paths.
 */
export function formatPrettyMcpExport(
  result: ExportMcpResult,
  outPath?: string,
  color = false
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[MCP SERVER]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const fmt = style(sanitizeSingleLineText(result.format, 32), ANSI.bold, useColor);
  const filename = sanitizeSingleLineText(result.suggestedFilename, 64);
  lines.push(`${banner} ${fmt} (${filename})`);

  const safeBaseUrl = sanitizeBaseUrl(result.baseUrl) ?? sanitizeSingleLineText(result.baseUrl, 160);
  lines.push(`Base URL:        ${safeBaseUrl}`);

  const effectiveOutPath = outPath ?? result.outPath;
  if (typeof effectiveOutPath === "string" && effectiveOutPath.trim()) {
    lines.push(`Output:          ${sanitizeSingleLineText(effectiveOutPath, 240)}`);
  }

  const countText = style(
    `${result.exportedCount} ${result.exportedCount === 1 ? "tool" : "tools"}`,
    result.exportedCount > 0 ? ANSI.green : ANSI.yellow,
    useColor
  );
  const summaryParts = [countText];
  if (result.skippedCount > 0) {
    summaryParts.push(`${result.skippedCount} skipped`);
  }
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (Array.isArray(result.toolNames) && result.toolNames.length > 0) {
    const maxShown = 16;
    const shown = result.toolNames.slice(0, maxShown).map((t) => sanitizeSingleLineText(t, 64));
    const suffix =
      result.toolNames.length > maxShown
        ? `, ... (+${result.toolNames.length - maxShown} more)`
        : "";
    lines.push(`Tools:           ${shown.join(", ")}${suffix}`);
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, 10)) {
      const cleanWarning = sanitizeSingleLineText(warning, 200);
      lines.push(`  - ${style(cleanWarning, ANSI.yellow, useColor)}`);
    }
  }

  return lines.join("\n");
}
