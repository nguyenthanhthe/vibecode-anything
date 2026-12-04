import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonSchema } from "./types.js";

export type ClientExportFormat = "ts-fetch" | "python" | "go";

export interface ExportClientOptions {
  format?: ClientExportFormat;
  title?: string;
  baseUrl?: string;
  className?: string;
  packageName?: string;
  includeSkippedComments?: boolean;
}

export interface ExportClientResult {
  format: ClientExportFormat;
  suggestedFilename: string;
  content: string;
  exportedCount: number;
  skippedCount: number;
  warnings: string[];
  baseUrl: string;
  className: string;
  packageName?: string;
  methodNames: string[];
  outPath?: string;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8080";
const MAX_SCHEMA_DEPTH = 12;
const MAX_BODY_DEPTH = 16;
const MAX_SCHEMA_PROPERTIES = 128;

const VALID_FORMATS = new Set<string>(["ts-fetch", "python", "go"]);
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

const SENSITIVE_HEADER_RE =
  /(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|session[_-]?token|csrf|xsrf|secret|token|passwd|password|passphrase|credential|bearer)/i;

const SENSITIVE_QUERY_RE =
  /(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|passphrase|auth|jwt|session[_-]?id|session|sig|signature|private[_-]?key|authorization|cookie|csrf|xsrf|credential|credentials|bearer)/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf)/i;

const AUTH_SCHEME_VALUE_RE = /^\s*(?:bearer|basic|token|digest|apikey)\s+\S+/i;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE = /\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{4,}/gi;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|[A-Za-z0-9._~+/:-]{6,}={0,2})/gi;

const TS_RESERVED_WORDS = new Set<string>([
  "abstract", "any", "as", "asserts", "async", "await", "bigint", "boolean",
  "break", "case", "catch", "class", "const", "constructor", "continue",
  "debugger", "declare", "default", "delete", "do", "else", "enum", "export",
  "extends", "false", "finally", "for", "from", "function", "get", "if",
  "implements", "import", "in", "infer", "instanceof", "interface", "is",
  "keyof", "let", "module", "namespace", "never", "new", "null", "number",
  "object", "of", "package", "private", "protected", "public", "readonly",
  "require", "return", "set", "static", "string", "super", "switch", "symbol",
  "this", "throw", "true", "try", "type", "typeof", "undefined", "unique",
  "unknown", "var", "void", "while", "with", "yield",
  "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty",
  "request", "baseUrl", "defaultHeaders", "fetchImpl", "ClientOptions",
  "RequestOptions", "ApiClientError", "createClient", "Object", "Error", "Function",
  "Promise", "Record", "Omit", "URL", "Map", "Set", "Array", "RequestInit", "Response", "Headers", "ReadableStream"
]);

const PYTHON_RESERVED_WORDS = new Set<string>([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "case", "class", "continue", "def", "del", "elif", "else", "except",
  "finally", "for", "from", "global", "if", "import", "in", "is", "lambda",
  "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while",
  "with", "yield", "self", "cls", "object", "dict", "list", "str", "int",
  "float", "bool", "type", "Any", "Dict", "List", "Optional", "Sequence",
  "TypedDict", "Union", "Literal", "ApiClientError", "ClientConfig",
  "create_client", "__init__", "__proto__", "constructor", "prototype"
]);

const GO_RESERVED_WORDS = new Set<string>([
  "break", "case", "chan", "const", "continue", "default", "defer", "else",
  "fallthrough", "for", "func", "go", "goto", "if", "import", "interface",
  "map", "package", "range", "return", "select", "struct", "switch", "type",
  "var", "main", "init", "any", "bool", "byte", "comparable", "complex64",
  "complex128", "error", "float32", "float64", "int", "int8", "int16", "int32",
  "int64", "rune", "string", "uint", "uint8", "uint16", "uint32", "uint64",
  "uintptr", "true", "false", "iota", "nil", "RequestOptions", "ApiError",
  "Error", "String"
]);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

type ResponseKind = "json" | "text" | "void";

interface NormalizedEndpoint {
  id: string;
  summary: string;
  method: string;
  pathname: string;
  query: Array<[string, string]>;
  headers: Array<[string, string]>;
  hasBody: boolean;
  requestSchema?: JsonSchema;
  expectedStatuses: number[];
  responseKind: ResponseKind;
  responseSchema?: JsonSchema;
  baseNameTokens: string[];
  tsMethodName: string;
  pyMethodName: string;
  goMethodName: string;
  pascalBaseName: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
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
    const qIdx = noHash.indexOf("?");
    if (qIdx < 0) return noHash;
    const basePart = noHash.slice(0, qIdx);
    const params = new URLSearchParams(noHash.slice(qIdx + 1));
    const safeParams = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      const trimmedKey = k.trim();
      if (!trimmedKey || isForbiddenKey(trimmedKey) || isSensitiveQueryName(trimmedKey)) continue;
      if (isAuthSchemeValue(v) || /\.vibecode-vault/i.test(v)) continue;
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
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  return noScheme.replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
}

function sanitizeSingleLineText(raw: string, maxLen = 200): string {
  const cleaned = sanitizeText(raw)
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\*\//g, "* /")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

function sanitizeBaseUrl(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n\0\x00-\x1f\x7f]+/g, "").trim();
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

function resolveBaseUrl(contract: ContractV02, options: ExportClientOptions): string {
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

function sanitizePathname(rawPathname: string): string {
  const noHash = rawPathname.split("#")[0] ?? "";
  const noControl = sanitizeText(noHash)
    .replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "")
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
  const cleaned = rawPath.replace(/[\r\n\0\x00-\x1f\x7f]+/g, "").trim();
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
    const cleanKey = rawKey.replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, "").trim();
    if (!cleanKey || isForbiddenKey(cleanKey) || isForbiddenKey(cleanKey.toLowerCase())) continue;
    if (!HEADER_NAME_TOKEN_RE.test(cleanKey)) continue;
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
        // Fall through to plain text sanitization
      }
    }
    return sanitizeText(value);
  }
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
      const cleanKey = sanitizeText(key).replace(/\0/g, "");
      if (!cleanKey || isForbiddenKey(cleanKey)) continue;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      if (isSecretFieldName(key) || isSecretFieldName(cleanKey)) {
        out[cleanKey] = typeof rawVal === "object" && rawVal !== null
          ? sanitizeJsonValue(rawVal, depth + 1, seen)
          : "[REDACTED]";
      } else {
        out[cleanKey] = sanitizeJsonValue(rawVal, depth + 1, seen);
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
      // Never retain example/examples/default values in generated client schemas.
      if (key === "example" || key === "examples" || key === "default") continue;
      if (inSecretField && (key === "const" || key === "enum" || key === "$ref")) continue;

      const val = schema[key];
      if (val === undefined) continue;

      if (key === "type") {
        if (typeof val === "string") {
          out.type = val;
        } else if (Array.isArray(val)) {
          const types = val.filter((t): t is string => typeof t === "string");
          if (types.length > 0) out.type = types;
        }
      } else if (key === "nullable" && typeof val === "boolean") {
        out.nullable = val;
      } else if (key === "format" && typeof val === "string") {
        out.format = sanitizeSingleLineText(val, 64);
      } else if (key === "$ref" && typeof val === "string") {
        out.$ref = sanitizeSingleLineText(val, 200);
      } else if (key === "required" && Array.isArray(val)) {
        const reqs = val.filter(
          (item): item is string => typeof item === "string" && !isForbiddenKey(item)
        );
        if (reqs.length > 0) out.required = [...new Set(reqs)];
      } else if (key === "properties" && isRecord(val)) {
        const props: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey)) continue;
          if (propCount >= MAX_SCHEMA_PROPERTIES) break;
          const cleanPropKey = sanitizeText(propKey).replace(/\0/g, "");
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
          const tuple = val
            .map((item) => sanitizeSchemaNode(item, inSecretField, depth + 1, seen) ?? {})
            .slice(0, 32);
          out.items = tuple;
        } else if (isRecord(val)) {
          out.items = sanitizeSchemaNode(val, inSecretField, depth + 1, seen) ?? {};
        }
      } else if (key === "prefixItems" && Array.isArray(val)) {
        out.prefixItems = val
          .map((item) => sanitizeSchemaNode(item, inSecretField, depth + 1, seen) ?? {})
          .slice(0, 32);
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
      } else if ((key === "$defs" || key === "definitions") && isRecord(val)) {
        const defs: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const defKey of Object.keys(val)) {
          if (isForbiddenKey(defKey)) continue;
          const cleanDefKey = sanitizeText(defKey).replace(/\0/g, "");
          if (!cleanDefKey || isForbiddenKey(cleanDefKey)) continue;
          const defSchema = sanitizeSchemaNode(
            val[defKey],
            inSecretField || isSecretFieldName(defKey) || isSecretFieldName(cleanDefKey),
            depth + 1,
            seen
          );
          if (defSchema) defs[cleanDefKey] = defSchema;
        }
        out[key] = defs;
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
      const firstSchema = inferSchemaFromValue(value[0], depth + 1, seen);
      return { type: "array", items: firstSchema };
    }
    const obj = value as Record<string, unknown>;
    const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    const required: string[] = [];
    for (const key of Object.keys(obj)) {
      if (isForbiddenKey(key)) continue;
      const cleanKey = sanitizeText(key).replace(/\0/g, "");
      if (!cleanKey || isForbiddenKey(cleanKey)) continue;
      const val = obj[key];
      if (val === undefined) continue;
      required.push(cleanKey);
      if ((isSecretFieldName(key) || isSecretFieldName(cleanKey)) && typeof val === "string") {
        properties[cleanKey] = { type: "string" };
      } else {
        properties[cleanKey] = inferSchemaFromValue(val, depth + 1, seen);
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

function resolveLocalRef(rootSchema: JsonSchema | undefined, ref: string): JsonSchema | undefined {
  if (!rootSchema || !ref.startsWith("#/")) return undefined;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = rootSchema;
  for (const part of parts) {
    if (!part || isForbiddenKey(part) || !isRecord(current) || !hasOwn(current, part)) {
      return undefined;
    }
    current = current[part];
  }
  return isRecord(current) ? (current as JsonSchema) : undefined;
}

// ============================================================================
// Identifier & Escaping Utilities (TS, Python, Go)
// ============================================================================

function splitToAsciiWords(raw: string): string[] {
  const cleaned = sanitizeSingleLineText(raw, 160);
  if (!cleaned) return [];
  const withSpaces = cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!withSpaces) return [];
  return withSpaces
    .split(/\s+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 0)
    .slice(0, 12);
}

function capitalizeWord(word: string): string {
  if (!word) return "";
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function toPascalCase(words: readonly string[], fallback: string): string {
  const clean = words
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ""))
    .filter((w) => w.length > 0);
  if (clean.length === 0) return fallback;
  let joined = clean.map(capitalizeWord).join("");
  if (/^[0-9]/.test(joined)) {
    joined = `Api${joined}`;
  }
  return joined || fallback;
}

function toCamelCase(words: readonly string[], fallback: string): string {
  const clean = words
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ""))
    .filter((w) => w.length > 0);
  if (clean.length === 0) return fallback;
  let joined = clean[0].toLowerCase() + clean.slice(1).map(capitalizeWord).join("");
  if (/^[0-9]/.test(joined)) {
    joined = `op${capitalizeWord(joined)}`;
  }
  return joined || fallback;
}

function toSnakeCase(words: readonly string[], fallback: string): string {
  const clean = words
    .map((w) => w.replace(/[^A-Za-z0-9]/g, "").toLowerCase())
    .filter((w) => w.length > 0);
  if (clean.length === 0) return fallback;
  let joined = clean.join("_");
  if (/^[0-9]/.test(joined)) {
    joined = `op_${joined}`;
  }
  return joined || fallback;
}

function sanitizeClassName(raw: string | undefined, fallbackTitle: string): string {
  const source = typeof raw === "string" && raw.trim() ? raw : fallbackTitle;
  const words = splitToAsciiWords(source);
  let name = toPascalCase(words, "ApiClient");
  if (!raw && !name.endsWith("Client")) {
    name = `${name}Client`;
  }
  if (
    TS_RESERVED_WORDS.has(name) ||
    PYTHON_RESERVED_WORDS.has(name) ||
    GO_RESERVED_WORDS.has(name)
  ) {
    name = `${name}Client`;
  }
  return name;
}

function sanitizeGoPackageName(raw: string | undefined, fallbackTitle: string): string {
  const source = typeof raw === "string" && raw.trim() ? raw : fallbackTitle;
  const words = splitToAsciiWords(source);
  let pkg = words.join("").replace(/[^a-z0-9]/g, "");
  if (!pkg || /^[0-9]/.test(pkg)) {
    pkg = pkg ? `pkg${pkg}` : "apiclient";
  }
  if (GO_RESERVED_WORDS.has(pkg)) {
    pkg = `${pkg}client`;
  }
  return pkg.slice(0, 48);
}

function safeTsIdentifier(candidate: string, fallback: string, used: Set<string>): string {
  let name = candidate.replace(/[^A-Za-z0-9_$]/g, "");
  if (!name || /^[0-9]/.test(name)) {
    name = `${fallback}${name}`;
  }
  if (TS_RESERVED_WORDS.has(name) || isForbiddenKey(name)) {
    name = `${name}Endpoint`;
  }
  let unique = name;
  let seq = 2;
  while (used.has(unique) || TS_RESERVED_WORDS.has(unique)) {
    unique = `${name}${seq}`;
    seq += 1;
  }
  used.add(unique);
  return unique;
}

function safePyIdentifier(candidate: string, fallback: string, used: Set<string>): string {
  let name = candidate.replace(/[^A-Za-z0-9_]/g, "").toLowerCase();
  if (!name || /^[0-9]/.test(name) || name.startsWith("_")) {
    name = `${fallback}_${name.replace(/^_+/, "")}`.replace(/_+$/, "") || fallback;
  }
  if (PYTHON_RESERVED_WORDS.has(name) || isForbiddenKey(name)) {
    name = `${name}_endpoint`;
  }
  let unique = name;
  let seq = 2;
  while (used.has(unique) || PYTHON_RESERVED_WORDS.has(unique)) {
    unique = `${name}_${seq}`;
    seq += 1;
  }
  used.add(unique);
  return unique;
}

function safeGoExportedIdentifier(candidate: string, fallback: string, used: Set<string>): string {
  let name = candidate.replace(/[^A-Za-z0-9]/g, "");
  if (!name || !/^[A-Za-z]/.test(name)) {
    name = `${fallback}${name}`;
  }
  name = name.charAt(0).toUpperCase() + name.slice(1);
  if (GO_RESERVED_WORDS.has(name) || isForbiddenKey(name)) {
    name = `${name}Endpoint`;
  }
  let unique = name;
  let seq = 2;
  while (used.has(unique) || GO_RESERVED_WORDS.has(unique)) {
    unique = `${name}${seq}`;
    seq += 1;
  }
  used.add(unique);
  return unique;
}

function safePyTypeName(candidate: string, fallback: string, used: Set<string>): string {
  let name = candidate.replace(/[^A-Za-z0-9]/g, "");
  if (!name || !/^[A-Za-z]/.test(name)) {
    name = `${fallback}${name}`;
  }
  name = name.charAt(0).toUpperCase() + name.slice(1);
  if (PYTHON_RESERVED_WORDS.has(name) || isForbiddenKey(name)) {
    name = `${name}Model`;
  }
  let unique = name;
  let seq = 2;
  while (used.has(unique) || PYTHON_RESERVED_WORDS.has(unique)) {
    unique = `${name}${seq}`;
    seq += 1;
  }
  used.add(unique);
  return unique;
}

function tsString(raw: string): string {
  return JSON.stringify(raw)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function pyString(raw: string): string {
  let out = "\"";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const code = raw.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === "\"") out += "\\\"";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  out += "\"";
  return out;
}

function goString(raw: string): string {
  let out = "\"";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const code = raw.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === "\"") out += "\\\"";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  out += "\"";
  return out;
}

function safeCommentLine(raw: string, maxLen = 180): string {
  return sanitizeSingleLineText(raw, maxLen);
}

function isSimpleTsPropKey(key: string): boolean {
  return (
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) &&
    !isForbiddenKey(key)
  );
}

function formatTsPropKey(key: string): string {
  return isSimpleTsPropKey(key) ? key : tsString(key);
}

// ============================================================================
// Endpoint Normalization
// ============================================================================

function deriveRouteTokens(method: string, pathname: string, id: string): string[] {
  const methodWord = method.toLowerCase();
  const pathWords = splitToAsciiWords(pathname);
  if (pathWords.length > 0) {
    return [methodWord, ...pathWords];
  }
  const idWords = splitToAsciiWords(id).filter((w) => w !== "inv" && w !== "http");
  if (idWords.length > 0) {
    if (idWords[0] === methodWord) return idWords;
    return [methodWord, ...idWords];
  }
  return [methodWord, "root"];
}

function normalizeHttpInvariant(
  inv: Invariant,
  usedTsMethods: Set<string>,
  usedPyMethods: Set<string>,
  usedGoMethods: Set<string>,
  usedPascalBases: Set<string>
): NormalizedEndpoint | null {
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

  let hasBody = false;
  let requestSchema: JsonSchema | undefined;
  if (BODY_HTTP_METHODS.has(methodRaw)) {
    if (input.body !== undefined && input.body !== null) {
      hasBody = true;
      if (typeof input.body === "string") {
        const trimmed = input.body.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            requestSchema = inferSchemaFromValue(sanitizeJsonValue(parsed));
          } catch {
            requestSchema = { type: "string" };
          }
        } else {
          requestSchema = { type: "string" };
        }
      } else {
        requestSchema = inferSchemaFromValue(sanitizeJsonValue(input.body));
      }
    } else if (methodRaw === "POST" || methodRaw === "PUT" || methodRaw === "PATCH") {
      hasBody = true;
    }
  }

  const expectedStatuses = extractExpectedStatuses(expected.status);

  let expectedContentType: string | undefined;
  if (isRecord(expected.headers)) {
    for (const key of Object.keys(expected.headers)) {
      if (isForbiddenKey(key)) continue;
      if (key.trim().toLowerCase() === "content-type") {
        const val = expected.headers[key];
        if (typeof val === "string") {
          expectedContentType = extractMediaType(val);
          break;
        }
      }
    }
  }

  let responseSchema: JsonSchema | undefined;
  let responseKind: ResponseKind = "json";

  if (expected.jsonSchema !== undefined && isRecord(expected.jsonSchema)) {
    responseSchema = sanitizeSchemaNode(expected.jsonSchema);
    responseKind = "json";
  } else if (expected.jsonSubset !== undefined) {
    responseSchema = inferSchemaFromValue(sanitizeJsonValue(expected.jsonSubset));
    responseKind = "json";
  } else if (typeof expected.bodyExact === "string" && expected.bodyExact.length > 0) {
    const trimmed = expected.bodyExact.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        responseSchema = inferSchemaFromValue(sanitizeJsonValue(parsed));
        responseKind = "json";
      } catch {
        responseSchema = { type: "string" };
        responseKind = "text";
      }
    } else {
      responseSchema = { type: "string" };
      responseKind = "text";
    }
  } else if (
    methodRaw === "HEAD" ||
    (expectedStatuses.length > 0 && expectedStatuses.every((s) => s === 204 || s === 205))
  ) {
    responseKind = "void";
  } else if (
    expectedContentType &&
    !expectedContentType.includes("json") &&
    (expectedContentType.startsWith("text/") || expectedContentType.includes("xml"))
  ) {
    responseKind = "text";
    responseSchema = { type: "string" };
  } else if (
    (typeof expected.bodyContains === "string" && expected.bodyContains.length > 0) ||
    (Array.isArray(expected.bodyContains) && expected.bodyContains.length > 0)
  ) {
    responseKind = "text";
    responseSchema = { type: "string" };
  } else {
    responseKind = "json";
  }

  const id = typeof inv.id === "string" && inv.id.trim()
    ? sanitizeSingleLineText(inv.id.trim(), 80)
    : "unknown";
  const rawSummary =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description, 160)
      : "";
  const summary = rawSummary || `${methodRaw} ${pathname}`;

  const baseNameTokens = deriveRouteTokens(methodRaw, pathname, id);
  const tsMethodName = safeTsIdentifier(toCamelCase(baseNameTokens, "requestEndpoint"), "call", usedTsMethods);
  const pyMethodName = safePyIdentifier(toSnakeCase(baseNameTokens, "request_endpoint"), "call", usedPyMethods);
  const goMethodName = safeGoExportedIdentifier(toPascalCase(baseNameTokens, "RequestEndpoint"), "Call", usedGoMethods);
  let pascalBaseName = safeGoExportedIdentifier(toPascalCase(baseNameTokens, "Endpoint"), "Op", usedPascalBases);
  while (
    usedPascalBases.has(`${pascalBaseName}Query`) ||
    usedPascalBases.has(`${pascalBaseName}Request`) ||
    usedPascalBases.has(`${pascalBaseName}Response`)
  ) {
    pascalBaseName = safeGoExportedIdentifier(`${pascalBaseName}Op`, "Op", usedPascalBases);
  }

  return {
    id,
    summary,
    method: methodRaw,
    pathname,
    query,
    headers,
    hasBody,
    ...(requestSchema ? { requestSchema } : {}),
    expectedStatuses,
    responseKind,
    ...(responseSchema ? { responseSchema } : {}),
    baseNameTokens,
    tsMethodName,
    pyMethodName,
    goMethodName,
    pascalBaseName
  };
}

// ============================================================================
// Shared Schema Merging Helper (for Draft 2020-12 allOf)
// ============================================================================

function mergeAllOfObjectBranches(
  branches: readonly JsonSchema[],
  rootSchema: JsonSchema | undefined
): { merged: JsonSchema; allObjects: boolean } {
  const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
  const required = new Set<string>();
  let allObjects = branches.length > 0;
  let hasAnyProps = false;

  for (const rawBranch of branches) {
    const branch =
      typeof rawBranch.$ref === "string"
        ? (resolveLocalRef(rootSchema, rawBranch.$ref) ?? rawBranch)
        : rawBranch;
    const isObjLike =
      branch.type === "object" ||
      isRecord(branch.properties) ||
      Array.isArray(branch.required);
    if (!isObjLike) {
      allObjects = false;
      break;
    }
    if (isRecord(branch.properties)) {
      for (const k of Object.keys(branch.properties)) {
        if (isForbiddenKey(k)) continue;
        properties[k] = branch.properties[k];
        hasAnyProps = true;
      }
    }
    if (Array.isArray(branch.required)) {
      for (const reqKey of branch.required) {
        if (typeof reqKey === "string" && !isForbiddenKey(reqKey)) {
          required.add(reqKey);
        }
      }
    }
  }

  return {
    allObjects: allObjects && hasAnyProps,
    merged: {
      type: "object",
      properties,
      ...(required.size > 0 ? { required: [...required] } : {})
    }
  };
}

// ============================================================================
// 1. TypeScript (`ts-fetch`) Codegen
// ============================================================================

function renderTsLiteral(value: unknown): string | null {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "string") return tsString(value);
  return null;
}

function schemaToTsType(
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  depth = 0,
  seen = new Set<object>(),
  indent = 0
): string {
  if (!schema || !isRecord(schema)) return "unknown";
  if (depth >= MAX_SCHEMA_DEPTH) return "unknown";
  if (seen.has(schema)) return "unknown";

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      const target = resolveLocalRef(rootSchema, schema.$ref);
      if (target) {
        return schemaToTsType(target, rootSchema, depth + 1, seen, indent);
      }
      return "unknown";
    }

    if (schema.const !== undefined) {
      const lit = renderTsLiteral(schema.const);
      return lit ?? "unknown";
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const lits = [
        ...new Set(
          schema.enum
            .map((item) => renderTsLiteral(item))
            .filter((item): item is string => item !== null)
        )
      ];
      if (lits.length > 0) {
        const union = lits.join(" | ");
        return schema.nullable && !lits.includes("null") ? `${union} | null` : union;
      }
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const parts = [
        ...new Set(
          schema.oneOf.map((branch) => {
            const t = schemaToTsType(branch, rootSchema, depth + 1, seen, indent);
            return t.includes(" & ") ? `(${t})` : t;
          })
        )
      ];
      const joined = parts.join(" | ");
      return schema.nullable && !parts.includes("null") ? `(${joined}) | null` : joined;
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const parts = [
        ...new Set(
          schema.anyOf.map((branch) => {
            const t = schemaToTsType(branch, rootSchema, depth + 1, seen, indent);
            return t.includes(" & ") ? `(${t})` : t;
          })
        )
      ];
      const joined = parts.join(" | ");
      return schema.nullable && !parts.includes("null") ? `(${joined}) | null` : joined;
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema);
      if (allObjects) {
        const mergedType = schemaToTsType(merged, rootSchema, depth + 1, seen, indent);
        return schema.nullable ? `(${mergedType}) | null` : mergedType;
      }
      const parts = [
        ...new Set(
          schema.allOf.map((branch) => {
            const t = schemaToTsType(branch, rootSchema, depth + 1, seen, indent);
            return t.includes(" | ") ? `(${t})` : t;
          })
        )
      ];
      const joined = parts.join(" & ");
      return schema.nullable ? `(${joined}) | null` : joined;
    }

    const rawType = schema.type;
    if (Array.isArray(rawType) && rawType.length > 0) {
      const parts = [
        ...new Set(
          rawType.map((singleType) =>
            schemaToTsType({ ...schema, type: singleType, nullable: false }, rootSchema, depth + 1, seen, indent)
          )
        )
      ];
      const joined = parts.join(" | ");
      return schema.nullable && !parts.includes("null") ? `${joined} | null` : joined;
    }

    const effectiveType =
      typeof rawType === "string"
        ? rawType
        : isRecord(schema.properties) || schema.additionalProperties !== undefined
          ? "object"
          : schema.items !== undefined || Array.isArray(schema.prefixItems)
            ? "array"
            : undefined;

    let result: string;
    if (effectiveType === "string") {
      result = "string";
    } else if (effectiveType === "number" || effectiveType === "integer") {
      result = "number";
    } else if (effectiveType === "boolean") {
      result = "boolean";
    } else if (effectiveType === "null") {
      return "null";
    } else if (effectiveType === "array") {
      const tupleItems = Array.isArray(schema.prefixItems)
        ? (schema.prefixItems as JsonSchema[])
        : Array.isArray(schema.items)
          ? schema.items
          : undefined;
      if (tupleItems && tupleItems.length > 0) {
        const elems = tupleItems.map((item) => schemaToTsType(item, rootSchema, depth + 1, seen, indent));
        result = `[${elems.join(", ")}]`;
      } else if (isRecord(schema.items)) {
        const elemType = schemaToTsType(schema.items, rootSchema, depth + 1, seen, indent);
        result = elemType.includes(" | ") || elemType.includes(" & ") || elemType.includes("\n")
          ? `Array<${elemType}>`
          : `${elemType}[]`;
      } else {
        result = "unknown[]";
      }
    } else if (effectiveType === "object") {
      const props = isRecord(schema.properties) ? schema.properties : undefined;
      const propKeys = props ? Object.keys(props).filter((k) => !isForbiddenKey(k)) : [];
      if (propKeys.length === 0) {
        if (isRecord(schema.additionalProperties)) {
          const valType = schemaToTsType(schema.additionalProperties, rootSchema, depth + 1, seen, indent);
          result = `Record<string, ${valType}>`;
        } else if (schema.additionalProperties === false) {
          result = "Record<string, never>";
        } else {
          result = "Record<string, unknown>";
        }
      } else {
        const reqSet = new Set<string>(
          Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []
        );
        const pad = " ".repeat(indent + 2);
        const closePad = " ".repeat(indent);
        const lines: string[] = ["{"];
        for (const key of propKeys) {
          const optionalMark = reqSet.has(key) ? "" : "?";
          const fieldType = schemaToTsType(props![key], rootSchema, depth + 1, seen, indent + 2);
          lines.push(`${pad}${formatTsPropKey(key)}${optionalMark}: ${fieldType};`);
        }
        lines.push(`${closePad}}`);
        result = lines.join("\n");
      }
    } else {
      result = "unknown";
    }

    if (schema.nullable && result !== "null" && result !== "unknown") {
      return result.includes("\n") || result.includes(" & ") ? `(${result}) | null` : `${result} | null`;
    }
    return result;
  } finally {
    seen.delete(schema);
  }
}

function emitTsObjectInterfaceBody(
  schema: JsonSchema,
  rootSchema: JsonSchema
): string[] | null {
  let target = schema;
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema);
    if (!allObjects) return null;
    target = merged;
  }
  if (
    target.nullable ||
    Array.isArray(target.oneOf) ||
    Array.isArray(target.anyOf) ||
    Array.isArray(target.enum) ||
    target.const !== undefined
  ) {
    return null;
  }
  const effectiveType =
    typeof target.type === "string"
      ? target.type
      : isRecord(target.properties)
        ? "object"
        : undefined;
  if (effectiveType !== "object" || !isRecord(target.properties)) return null;
  const propKeys = Object.keys(target.properties).filter((k) => !isForbiddenKey(k));
  if (propKeys.length === 0) return null;

  const reqSet = new Set<string>(
    Array.isArray(target.required) ? target.required.filter((r): r is string => typeof r === "string") : []
  );
  const lines: string[] = [];
  for (const key of propKeys) {
    const optionalMark = reqSet.has(key) ? "" : "?";
    const fieldType = schemaToTsType(target.properties[key], rootSchema, 1, new Set<object>(), 2);
    lines.push(`  ${formatTsPropKey(key)}${optionalMark}: ${fieldType};`);
  }
  return lines;
}

function emitTypeScriptClient(
  endpoints: readonly NormalizedEndpoint[],
  baseUrl: string,
  title: string,
  className: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string {
  const lines: string[] = [
    "// Generated by vibecode-anything -- Typed Fetch API Client",
    `// Title: ${safeCommentLine(title)}`,
    `// Default base URL: ${safeCommentLine(baseUrl)}`,
    "// Zero external dependencies -- compatible with Node 24 native TypeScript and strict tsc.",
    "",
    "export interface ClientOptions {",
    "  baseUrl?: string;",
    "  headers?: Record<string, string>;",
    "  fetch?: typeof fetch;",
    "}",
    "",
    "export interface RequestOptions<TQuery = Record<string, string | number | boolean | undefined>> {",
    "  query?: TQuery;",
    "  headers?: Record<string, string>;",
    "  init?: Omit<RequestInit, \"method\" | \"headers\" | \"body\">;",
    "}",
    "",
    "export class ApiClientError extends Error {",
    "  readonly status: number;",
    "  readonly expectedStatuses: readonly number[];",
    "  readonly method: string;",
    "  readonly url: string;",
    "  readonly responseBody: string;",
    "",
    "  constructor(",
    "    message: string,",
    "    details: {",
    "      status: number;",
    "      expectedStatuses: readonly number[];",
    "      method: string;",
    "      url: string;",
    "      responseBody: string;",
    "    }",
    "  ) {",
    "    super(message);",
    "    this.name = \"ApiClientError\";",
    "    this.status = details.status;",
    "    this.expectedStatuses = details.expectedStatuses;",
    "    this.method = details.method;",
    "    this.url = details.url;",
    "    this.responseBody = details.responseBody;",
    "  }",
    "}",
    ""
  ];

  // Emit per-endpoint types
  for (const ep of endpoints) {
    if (ep.query.length > 0) {
      lines.push(`export interface ${ep.pascalBaseName}Query {`);
      for (const [qKey] of ep.query) {
        lines.push(`  ${formatTsPropKey(qKey)}?: string | number | boolean;`);
      }
      lines.push("  [key: string]: string | number | boolean | undefined;");
      lines.push("}");
      lines.push("");
    }

    if (ep.hasBody) {
      const reqTypeName = `${ep.pascalBaseName}Request`;
      if (ep.requestSchema) {
        const bodyLines = emitTsObjectInterfaceBody(ep.requestSchema, ep.requestSchema);
        if (bodyLines) {
          lines.push(`export interface ${reqTypeName} {`);
          lines.push(...bodyLines);
          lines.push("}");
        } else {
          const rendered = schemaToTsType(ep.requestSchema, ep.requestSchema, 0, new Set<object>(), 0);
          lines.push(`export type ${reqTypeName} = ${rendered};`);
        }
      } else {
        lines.push(`export type ${reqTypeName} = unknown;`);
      }
      lines.push("");
    }

    const resTypeName = `${ep.pascalBaseName}Response`;
    if (ep.responseKind === "void") {
      lines.push(`export type ${resTypeName} = void;`);
    } else if (ep.responseKind === "text") {
      lines.push(`export type ${resTypeName} = string;`);
    } else if (ep.responseSchema) {
      const resLines = emitTsObjectInterfaceBody(ep.responseSchema, ep.responseSchema);
      if (resLines) {
        lines.push(`export interface ${resTypeName} {`);
        lines.push(...resLines);
        lines.push("}");
      } else {
        const rendered = schemaToTsType(ep.responseSchema, ep.responseSchema, 0, new Set<object>(), 0);
        lines.push(`export type ${resTypeName} = ${rendered};`);
      }
    } else {
      lines.push(`export type ${resTypeName} = unknown;`);
    }
    lines.push("");
  }

  // Emit client class
  lines.push(`export class ${className} {`);
  lines.push("  readonly baseUrl: string;");
  lines.push("  readonly defaultHeaders: Record<string, string>;");
  lines.push("  private readonly fetchImpl: typeof fetch;");
  lines.push("");
  lines.push("  constructor(options: ClientOptions = {}) {");
  lines.push(`    const rawBase = options.baseUrl ?? ${tsString(baseUrl)};`);
  lines.push("    this.baseUrl = rawBase.replace(/\\/+$/, \"\");");
  lines.push("    this.defaultHeaders = {};");
  lines.push("    if (options.headers) {");
  lines.push("      for (const [k, v] of Object.entries(options.headers)) {");
  lines.push("        if (k === \"__proto__\" || k === \"constructor\" || k === \"prototype\") continue;");
  lines.push("        this.defaultHeaders[k] = v;");
  lines.push("      }");
  lines.push("    }");
  lines.push("    this.fetchImpl = options.fetch ?? globalThis.fetch;");
  lines.push("  }");
  lines.push("");
  lines.push("  private async request<T>(");
  lines.push("    method: string,");
  lines.push("    routePath: string,");
  lines.push("    expectedStatuses: readonly number[],");
  lines.push("    responseKind: \"json\" | \"text\" | \"void\",");
  lines.push("    defaultQuery: Record<string, string>,");
  lines.push("    defaultHeaders: Record<string, string>,");
  lines.push("    body?: unknown,");
  lines.push("    options?: {");
  lines.push("      query?: object;");
  lines.push("      headers?: Record<string, string>;");
  lines.push("      init?: Omit<RequestInit, \"method\" | \"headers\" | \"body\">;");
  lines.push("    }");
  lines.push("  ): Promise<T> {");
  lines.push("    const url = new URL(`${this.baseUrl}${routePath}`);");
  lines.push("    const mergedQuery = new Map<string, string>();");
  lines.push("    for (const [k, v] of Object.entries(defaultQuery)) {");
  lines.push("      mergedQuery.set(k, v);");
  lines.push("    }");
  lines.push("    if (options?.query) {");
  lines.push("      for (const [k, v] of Object.entries(options.query as Record<string, unknown>)) {");
  lines.push("        if (k === \"__proto__\" || k === \"constructor\" || k === \"prototype\") continue;");
  lines.push("        if (v === undefined) {");
  lines.push("          mergedQuery.delete(k);");
  lines.push("        } else {");
  lines.push("          mergedQuery.set(k, String(v));");
  lines.push("        }");
  lines.push("      }");
  lines.push("    }");
  lines.push("    for (const [k, v] of mergedQuery.entries()) {");
  lines.push("      url.searchParams.set(k, v);");
  lines.push("    }");
  lines.push("");
  lines.push("    const headers: Record<string, string> = {};");
  lines.push("    const applyHeaders = (src?: Record<string, string>): void => {");
  lines.push("      if (!src) return;");
  lines.push("      for (const [k, v] of Object.entries(src)) {");
  lines.push("        if (k === \"__proto__\" || k === \"constructor\" || k === \"prototype\") continue;");
  lines.push("        headers[k] = v;");
  lines.push("      }");
  lines.push("    };");
  lines.push("    applyHeaders(defaultHeaders);");
  lines.push("    applyHeaders(this.defaultHeaders);");
  lines.push("    applyHeaders(options?.headers);");
  lines.push("");
  lines.push("    let serializedBody: string | undefined;");
  lines.push("    if (body !== undefined) {");
  lines.push("      if (typeof body === \"string\") {");
  lines.push("        serializedBody = body;");
  lines.push("      } else {");
  lines.push("        serializedBody = JSON.stringify(body);");
  lines.push("        const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === \"content-type\");");
  lines.push("        if (!hasContentType) {");
  lines.push("          headers[\"Content-Type\"] = \"application/json\";");
  lines.push("        }");
  lines.push("      }");
  lines.push("    }");
  lines.push("");
  lines.push("    const response = await this.fetchImpl(url.toString(), {");
  lines.push("      ...(options?.init ?? {}),");
  lines.push("      method,");
  lines.push("      headers,");
  lines.push("      ...(serializedBody !== undefined ? { body: serializedBody } : {})");
  lines.push("    });");
  lines.push("");
  lines.push("    const statusOk =");
  lines.push("      expectedStatuses.length > 0");
  lines.push("        ? expectedStatuses.includes(response.status)");
  lines.push("        : response.ok;");
  lines.push("");
  lines.push("    if (!statusOk) {");
  lines.push("      const text = await response.text().catch(() => \"\");");
  lines.push("      const snippet = text.length > 300 ? `${text.slice(0, 300)}...` : text;");
  lines.push("      const expectedDesc = expectedStatuses.length > 0 ? expectedStatuses.join(\", \") : \"2xx\";");
  lines.push("      throw new ApiClientError(");
  lines.push("        `${method} ${routePath} failed: expected status ${expectedDesc}, got ${response.status}${snippet ? ` (${snippet})` : \"\"}`,");
  lines.push("        {");
  lines.push("          status: response.status,");
  lines.push("          expectedStatuses,");
  lines.push("          method,");
  lines.push("          url: url.toString(),");
  lines.push("          responseBody: snippet");
  lines.push("        }");
  lines.push("      );");
  lines.push("    }");
  lines.push("");
  lines.push("    if (responseKind === \"void\" || response.status === 204 || response.status === 205) {");
  lines.push("      return undefined as T;");
  lines.push("    }");
  lines.push("");
  lines.push("    const rawText = await response.text();");
  lines.push("    if (responseKind === \"text\") {");
  lines.push("      return rawText as T;");
  lines.push("    }");
  lines.push("    if (!rawText) {");
  lines.push("      return undefined as T;");
  lines.push("    }");
  lines.push("    return JSON.parse(rawText) as T;");
  lines.push("  }");

  for (const ep of endpoints) {
    const queryType = ep.query.length > 0
      ? `${ep.pascalBaseName}Query`
      : "Record<string, string | number | boolean | undefined>";
    const resType = `${ep.pascalBaseName}Response`;
    const defaultQueryObj = ep.query.length > 0
      ? `{ ${ep.query.map(([k, v]) => `${tsString(k)}: ${tsString(v)}`).join(", ")} }`
      : "{}";
    const defaultHeadersObj = ep.headers.length > 0
      ? `{ ${ep.headers.map(([k, v]) => `${tsString(k)}: ${tsString(v)}`).join(", ")} }`
      : "{}";
    const statusesArr = `[${ep.expectedStatuses.join(", ")}]`;

    lines.push("");
    lines.push(`  /** ${safeCommentLine(ep.summary)} (${ep.method} ${safeCommentLine(ep.pathname)}) */`);
    if (ep.hasBody) {
      const reqType = `${ep.pascalBaseName}Request`;
      lines.push(`  async ${ep.tsMethodName}(body?: ${reqType}, options?: RequestOptions<${queryType}>): Promise<${resType}> {`);
      lines.push(`    return this.request<${resType}>(`);
      lines.push(`      ${tsString(ep.method)},`);
      lines.push(`      ${tsString(ep.pathname)},`);
      lines.push(`      ${statusesArr},`);
      lines.push(`      ${tsString(ep.responseKind)},`);
      lines.push(`      ${defaultQueryObj},`);
      lines.push(`      ${defaultHeadersObj},`);
      lines.push("      body,");
      lines.push("      options");
      lines.push("    );");
      lines.push("  }");
    } else {
      lines.push(`  async ${ep.tsMethodName}(options?: RequestOptions<${queryType}>): Promise<${resType}> {`);
      lines.push(`    return this.request<${resType}>(`);
      lines.push(`      ${tsString(ep.method)},`);
      lines.push(`      ${tsString(ep.pathname)},`);
      lines.push(`      ${statusesArr},`);
      lines.push(`      ${tsString(ep.responseKind)},`);
      lines.push(`      ${defaultQueryObj},`);
      lines.push(`      ${defaultHeadersObj},`);
      lines.push("      undefined,");
      lines.push("      options");
      lines.push("    );");
      lines.push("  }");
    }
  }

  lines.push("}");
  lines.push("");
  lines.push(`export function createClient(options: ClientOptions = {}): ${className} {`);
  lines.push(`  return new ${className}(options);`);
  lines.push("}");

  if (includeSkippedComments && skippedIds.length > 0) {
    lines.push("");
    lines.push(`// Skipped non-HTTP invariants (${skippedIds.length}): ${skippedIds.map((s) => safeCommentLine(s, 60)).join(", ")}`);
  }

  lines.push("");
  return lines.join("\n");
}

// ============================================================================
// 2. Python (`python`) Codegen
// ============================================================================

interface PyTypeContext {
  definitions: string[];
  usedNames: Set<string>;
}

function renderPyLiteral(value: unknown): string | null {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isFinite(value) && Number.isInteger(value) ? String(value) : null;
  if (typeof value === "string") return pyString(value);
  return null;
}

function schemaToPyType(
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  hintName: string,
  ctx: PyTypeContext,
  depth = 0,
  seen = new Set<object>()
): string {
  if (!schema || !isRecord(schema)) return "Any";
  if (depth >= MAX_SCHEMA_DEPTH) return "Any";
  if (seen.has(schema)) return "Any";

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      const target = resolveLocalRef(rootSchema, schema.$ref);
      if (target) {
        return schemaToPyType(target, rootSchema, hintName, ctx, depth + 1, seen);
      }
      return "Any";
    }

    if (schema.const !== undefined) {
      const lit = renderPyLiteral(schema.const);
      if (lit === "None") return "None";
      return lit ? `Literal[${lit}]` : "Any";
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const nonNullLits: string[] = [];
      let hasNull = Boolean(schema.nullable);
      let allRepresentable = true;
      for (const item of schema.enum) {
        if (item === null) {
          hasNull = true;
          continue;
        }
        const lit = renderPyLiteral(item);
        if (!lit) {
          allRepresentable = false;
          break;
        }
        if (!nonNullLits.includes(lit)) nonNullLits.push(lit);
      }
      if (allRepresentable && nonNullLits.length > 0) {
        const base = `Literal[${nonNullLits.join(", ")}]`;
        return hasNull ? `Optional[${base}]` : base;
      }
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const parts = [
        ...new Set(
          schema.oneOf.map((branch, idx) =>
            schemaToPyType(branch, rootSchema, `${hintName}Option${idx + 1}`, ctx, depth + 1, seen)
          )
        )
      ];
      if (schema.nullable && !parts.includes("None")) parts.push("None");
      return parts.length === 1 ? parts[0] : `Union[${parts.join(", ")}]`;
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const parts = [
        ...new Set(
          schema.anyOf.map((branch, idx) =>
            schemaToPyType(branch, rootSchema, `${hintName}Variant${idx + 1}`, ctx, depth + 1, seen)
          )
        )
      ];
      if (schema.nullable && !parts.includes("None")) parts.push("None");
      return parts.length === 1 ? parts[0] : `Union[${parts.join(", ")}]`;
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema);
      if (allObjects) {
        const mergedType = schemaToPyType(merged, rootSchema, hintName, ctx, depth + 1, seen);
        return schema.nullable ? `Optional[${mergedType}]` : mergedType;
      }
      return "Any";
    }

    const rawType = schema.type;
    if (Array.isArray(rawType) && rawType.length > 0) {
      const parts = [
        ...new Set(
          rawType.map((singleType) =>
            schemaToPyType({ ...schema, type: singleType, nullable: false }, rootSchema, hintName, ctx, depth + 1, seen)
          )
        )
      ];
      if (schema.nullable && !parts.includes("None")) parts.push("None");
      return parts.length === 1 ? parts[0] : `Union[${parts.join(", ")}]`;
    }

    const effectiveType =
      typeof rawType === "string"
        ? rawType
        : isRecord(schema.properties) || schema.additionalProperties !== undefined
          ? "object"
          : schema.items !== undefined || Array.isArray(schema.prefixItems)
            ? "array"
            : undefined;

    let result: string;
    if (effectiveType === "string") {
      result = "str";
    } else if (effectiveType === "integer") {
      result = "int";
    } else if (effectiveType === "number") {
      result = "float";
    } else if (effectiveType === "boolean") {
      result = "bool";
    } else if (effectiveType === "null") {
      return "None";
    } else if (effectiveType === "array") {
      if (isRecord(schema.items)) {
        const itemType = schemaToPyType(schema.items, rootSchema, `${hintName}Item`, ctx, depth + 1, seen);
        result = `List[${itemType}]`;
      } else {
        result = "List[Any]";
      }
    } else if (effectiveType === "object") {
      const props = isRecord(schema.properties) ? schema.properties : undefined;
      const propKeys = props ? Object.keys(props).filter((k) => !isForbiddenKey(k)) : [];
      if (propKeys.length === 0) {
        if (isRecord(schema.additionalProperties)) {
          const valType = schemaToPyType(schema.additionalProperties, rootSchema, `${hintName}Value`, ctx, depth + 1, seen);
          result = `Dict[str, ${valType}]`;
        } else {
          result = "Dict[str, Any]";
        }
      } else {
        const typeName = safePyTypeName(hintName, "Model", ctx.usedNames);
        const reqSet = new Set<string>(
          Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []
        );
        const fieldLines: string[] = [];
        for (const propKey of propKeys) {
          const fieldHint = `${typeName}${toPascalCase(splitToAsciiWords(propKey), "Field")}`;
          const baseFieldType = schemaToPyType(props![propKey], rootSchema, fieldHint, ctx, depth + 1, seen);
          const fieldType = reqSet.has(propKey) || baseFieldType === "Any" || baseFieldType.startsWith("Optional[")
            ? baseFieldType
            : `Optional[${baseFieldType}]`;
          fieldLines.push(`    ${pyString(propKey)}: ${fieldType},`);
        }
        const totalFlag = propKeys.every((k) => reqSet.has(k)) ? "True" : "False";
        ctx.definitions.push(
          `${typeName} = TypedDict(${pyString(typeName)}, {\n${fieldLines.join("\n")}\n}, total=${totalFlag})`
        );
        result = typeName;
      }
    } else {
      result = "Any";
    }

    if (schema.nullable && result !== "None" && result !== "Any" && !result.startsWith("Optional[")) {
      return `Optional[${result}]`;
    }
    return result;
  } finally {
    seen.delete(schema);
  }
}

function emitPythonClient(
  endpoints: readonly NormalizedEndpoint[],
  baseUrl: string,
  title: string,
  className: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string {
  const ctx: PyTypeContext = {
    definitions: [],
    usedNames: new Set<string>([className, "ApiClientError", "ClientConfig"])
  };

  const methodMeta: Array<{
    ep: NormalizedEndpoint;
    reqType?: string;
    resType: string;
  }> = [];

  for (const ep of endpoints) {
    let reqType: string | undefined;
    if (ep.hasBody) {
      reqType = ep.requestSchema
        ? schemaToPyType(ep.requestSchema, ep.requestSchema, `${ep.pascalBaseName}Request`, ctx)
        : "Any";
    }

    let resType: string;
    if (ep.responseKind === "void") {
      resType = "None";
    } else if (ep.responseKind === "text") {
      resType = "str";
    } else if (ep.responseSchema) {
      resType = schemaToPyType(ep.responseSchema, ep.responseSchema, `${ep.pascalBaseName}Response`, ctx);
    } else {
      resType = "Any";
    }

    methodMeta.push({ ep, ...(reqType ? { reqType } : {}), resType });
  }

  const lines: string[] = [
    "# Generated by vibecode-anything -- Typed Python API Client",
    `# Title: ${safeCommentLine(title)}`,
    `# Default base URL: ${safeCommentLine(baseUrl)}`,
    "# Zero external dependencies -- uses Python 3 standard library only.",
    "",
    "from __future__ import annotations",
    "",
    "from dataclasses import dataclass, field",
    "import json",
    "from typing import Any, Dict, List, Literal, Optional, Sequence, TypedDict, Union",
    "import urllib.error",
    "import urllib.parse",
    "import urllib.request",
    "",
    "_FORBIDDEN_KEYS = {\"__proto__\", \"constructor\", \"prototype\"}",
    "",
    "",
    "@dataclass",
    "class ApiClientError(Exception):",
    "    message: str",
    "    status: int",
    "    expected_statuses: Sequence[int]",
    "    method: str",
    "    url: str",
    "    response_body: str = \"\"",
    "",
    "    def __post_init__(self) -> None:",
    "        super().__init__(self.message)",
    "",
    "",
    "@dataclass",
    "class ClientConfig:",
    `    base_url: str = ${pyString(baseUrl)}`,
    "    headers: Dict[str, str] = field(default_factory=dict)",
    "    timeout: float = 30.0",
    ""
  ];

  if (ctx.definitions.length > 0) {
    lines.push("");
    for (const def of ctx.definitions) {
      lines.push(def);
      lines.push("");
    }
  }

  lines.push("");
  lines.push(`class ${className}:`);
  lines.push(`    ${pyString(`Typed HTTP client for ${safeCommentLine(title)}.`)}`);
  lines.push("");
  lines.push("    def __init__(");
  lines.push("        self,");
  lines.push(`        base_url: str = ${pyString(baseUrl)},`);
  lines.push("        headers: Optional[Dict[str, str]] = None,");
  lines.push("        timeout: float = 30.0,");
  lines.push("    ) -> None:");
  lines.push("        safe_headers: Dict[str, str] = {}");
  lines.push("        if headers:");
  lines.push("            for k, v in headers.items():");
  lines.push("                if k in _FORBIDDEN_KEYS:");
  lines.push("                    continue");
  lines.push("                safe_headers[str(k)] = str(v)");
  lines.push("        self.config = ClientConfig(");
  lines.push("            base_url=base_url.rstrip(\"/\"),");
  lines.push("            headers=safe_headers,");
  lines.push("            timeout=timeout,");
  lines.push("        )");
  lines.push("");
  lines.push("    def _request(");
  lines.push("        self,");
  lines.push("        method: str,");
  lines.push("        route_path: str,");
  lines.push("        expected_statuses: Sequence[int],");
  lines.push("        response_kind: str,");
  lines.push("        default_query: Dict[str, str],");
  lines.push("        default_headers: Dict[str, str],");
  lines.push("        body: Any = None,");
  lines.push("        query: Optional[Dict[str, Any]] = None,");
  lines.push("        headers: Optional[Dict[str, str]] = None,");
  lines.push("        timeout: Optional[float] = None,");
  lines.push("    ) -> Any:");
  lines.push("        merged_query: Dict[str, str] = dict(default_query)");
  lines.push("        if query:");
  lines.push("            for k, v in query.items():");
  lines.push("                if k in _FORBIDDEN_KEYS:");
  lines.push("                    continue");
  lines.push("                if v is None:");
  lines.push("                    merged_query.pop(k, None)");
  lines.push("                else:");
  lines.push("                    merged_query[str(k)] = str(v)");
  lines.push("        query_string = urllib.parse.urlencode(merged_query) if merged_query else \"\"");
  lines.push("        full_url = f\"{self.config.base_url}{route_path}\"");
  lines.push("        if query_string:");
  lines.push("            full_url = f\"{full_url}?{query_string}\"");
  lines.push("");
  lines.push("        merged_headers: Dict[str, str] = {}");
  lines.push("        for src in (default_headers, self.config.headers, headers or {}):");
  lines.push("            for k, v in src.items():");
  lines.push("                if k in _FORBIDDEN_KEYS:");
  lines.push("                    continue");
  lines.push("                merged_headers[str(k)] = str(v)");
  lines.push("");
  lines.push("        payload: Optional[bytes] = None");
  lines.push("        if body is not None:");
  lines.push("            if isinstance(body, (bytes, bytearray)):");
  lines.push("                payload = bytes(body)");
  lines.push("            elif isinstance(body, str):");
  lines.push("                payload = body.encode(\"utf-8\")");
  lines.push("            else:");
  lines.push("                payload = json.dumps(body).encode(\"utf-8\")");
  lines.push("                if not any(k.lower() == \"content-type\" for k in merged_headers):");
  lines.push("                    merged_headers[\"Content-Type\"] = \"application/json\"");
  lines.push("");
  lines.push("        req = urllib.request.Request(full_url, data=payload, headers=merged_headers, method=method)");
  lines.push("        effective_timeout = self.config.timeout if timeout is None else timeout");
  lines.push("        status_code = 0");
  lines.push("        raw_bytes = b\"\"");
  lines.push("        try:");
  lines.push("            with urllib.request.urlopen(req, timeout=effective_timeout) as resp:");
  lines.push("                status_code = int(resp.status)");
  lines.push("                raw_bytes = resp.read()");
  lines.push("        except urllib.error.HTTPError as exc:");
  lines.push("            status_code = int(exc.code)");
  lines.push("            raw_bytes = exc.read() if exc.fp is not None else b\"\"");
  lines.push("");
  lines.push("        status_ok = (");
  lines.push("            status_code in expected_statuses");
  lines.push("            if expected_statuses");
  lines.push("            else 200 <= status_code < 300");
  lines.push("        )");
  lines.push("        raw_text = raw_bytes.decode(\"utf-8\", errors=\"replace\")");
  lines.push("        if not status_ok:");
  lines.push("            snippet = f\"{raw_text[:300]}...\" if len(raw_text) > 300 else raw_text");
  lines.push("            expected_desc = \", \".join(str(s) for s in expected_statuses) if expected_statuses else \"2xx\"");
  lines.push("            raise ApiClientError(");
  lines.push("                message=f\"{method} {route_path} failed: expected status {expected_desc}, got {status_code}\",");
  lines.push("                status=status_code,");
  lines.push("                expected_statuses=tuple(expected_statuses),");
  lines.push("                method=method,");
  lines.push("                url=full_url,");
  lines.push("                response_body=snippet,");
  lines.push("            )");
  lines.push("");
  lines.push("        if response_kind == \"void\" or status_code in (204, 205):");
  lines.push("            return None");
  lines.push("        if response_kind == \"text\":");
  lines.push("            return raw_text");
  lines.push("        if not raw_text:");
  lines.push("            return None");
  lines.push("        return json.loads(raw_text)");

  for (const { ep, reqType, resType } of methodMeta) {
    const queryDict = ep.query.length > 0
      ? `{${ep.query.map(([k, v]) => `${pyString(k)}: ${pyString(v)}`).join(", ")}}`
      : "{}";
    const headersDict = ep.headers.length > 0
      ? `{${ep.headers.map(([k, v]) => `${pyString(k)}: ${pyString(v)}`).join(", ")}}`
      : "{}";
    const statusesTuple = ep.expectedStatuses.length === 1
      ? `(${ep.expectedStatuses[0]},)`
      : `(${ep.expectedStatuses.join(", ")})`;

    lines.push("");
    if (ep.hasBody) {
      lines.push(`    def ${ep.pyMethodName}(`);
      lines.push("        self,");
      lines.push(`        body: Optional[${reqType ?? "Any"}] = None,`);
      lines.push("        *,");
      lines.push("        query: Optional[Dict[str, Any]] = None,");
      lines.push("        headers: Optional[Dict[str, str]] = None,");
      lines.push("        timeout: Optional[float] = None,");
      lines.push(`    ) -> ${resType}:`);
    } else {
      lines.push(`    def ${ep.pyMethodName}(`);
      lines.push("        self,");
      lines.push("        *,");
      lines.push("        query: Optional[Dict[str, Any]] = None,");
      lines.push("        headers: Optional[Dict[str, str]] = None,");
      lines.push("        timeout: Optional[float] = None,");
      lines.push(`    ) -> ${resType}:`);
    }
    lines.push(`        ${pyString(`${safeCommentLine(ep.summary)} (${ep.method} ${safeCommentLine(ep.pathname)})`)}`);
    lines.push("        return self._request(");
    lines.push(`            method=${pyString(ep.method)},`);
    lines.push(`            route_path=${pyString(ep.pathname)},`);
    lines.push(`            expected_statuses=${statusesTuple},`);
    lines.push(`            response_kind=${pyString(ep.responseKind)},`);
    lines.push(`            default_query=${queryDict},`);
    lines.push(`            default_headers=${headersDict},`);
    lines.push(ep.hasBody ? "            body=body," : "            body=None,");
    lines.push("            query=query,");
    lines.push("            headers=headers,");
    lines.push("            timeout=timeout,");
    lines.push("        )");
  }

  lines.push("");
  lines.push("");
  lines.push("def create_client(");
  lines.push(`    base_url: str = ${pyString(baseUrl)},`);
  lines.push("    headers: Optional[Dict[str, str]] = None,");
  lines.push("    timeout: float = 30.0,");
  lines.push(`) -> ${className}:`);
  lines.push(`    return ${className}(base_url=base_url, headers=headers, timeout=timeout)`);

  if (includeSkippedComments && skippedIds.length > 0) {
    lines.push("");
    lines.push(`# Skipped non-HTTP invariants (${skippedIds.length}): ${skippedIds.map((s) => safeCommentLine(s, 60)).join(", ")}`);
  }

  lines.push("");
  return lines.join("\n");
}

// ============================================================================
// 3. Go (`go`) Codegen
// ============================================================================

interface GoTypeContext {
  definitions: string[];
  usedNames: Set<string>;
}

function formatGoJsonTag(rawKey: string, isOptional: boolean): string {
  // Strip characters that can break Go struct tags or encoding/json tag grammar.
  const safeKey = sanitizeText(rawKey)
    .replace(/[\r\n\0\x00-\x1f\x7f\u2028\u2029`\\,"]/g, "")
    .trim();
  const keyPart = safeKey || "field";
  const tagValue = isOptional ? `${keyPart},omitempty` : keyPart;
  return `\`json:"${tagValue}"\``;
}

function schemaToGoType(
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  hintName: string,
  ctx: GoTypeContext,
  depth = 0,
  seen = new Set<object>()
): { typeName: string; isNamedStruct: boolean } {
  if (!schema || !isRecord(schema)) return { typeName: "any", isNamedStruct: false };
  if (depth >= MAX_SCHEMA_DEPTH) return { typeName: "any", isNamedStruct: false };
  if (seen.has(schema)) return { typeName: "any", isNamedStruct: false };

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      const target = resolveLocalRef(rootSchema, schema.$ref);
      if (target) {
        return schemaToGoType(target, rootSchema, hintName, ctx, depth + 1, seen);
      }
      return { typeName: "any", isNamedStruct: false };
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      if (schema.oneOf.length === 1) {
        return schemaToGoType(schema.oneOf[0], rootSchema, hintName, ctx, depth + 1, seen);
      }
      const nonNull = schema.oneOf.filter((b) => b.type !== "null");
      if (nonNull.length === 1 && schema.oneOf.length === 2) {
        const inner = schemaToGoType(nonNull[0], rootSchema, hintName, ctx, depth + 1, seen);
        return {
          typeName: inner.typeName === "any" || inner.typeName.startsWith("*") ? inner.typeName : `*${inner.typeName}`,
          isNamedStruct: false
        };
      }
      return { typeName: "any", isNamedStruct: false };
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      if (schema.anyOf.length === 1) {
        return schemaToGoType(schema.anyOf[0], rootSchema, hintName, ctx, depth + 1, seen);
      }
      const nonNull = schema.anyOf.filter((b) => b.type !== "null");
      if (nonNull.length === 1 && schema.anyOf.length === 2) {
        const inner = schemaToGoType(nonNull[0], rootSchema, hintName, ctx, depth + 1, seen);
        return {
          typeName: inner.typeName === "any" || inner.typeName.startsWith("*") ? inner.typeName : `*${inner.typeName}`,
          isNamedStruct: false
        };
      }
      return { typeName: "any", isNamedStruct: false };
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema);
      if (allObjects) {
        return schemaToGoType(merged, rootSchema, hintName, ctx, depth + 1, seen);
      }
      return { typeName: "any", isNamedStruct: false };
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const nonNull = schema.enum.filter((v) => v !== null);
      if (nonNull.length > 0) {
        if (nonNull.every((v) => typeof v === "string")) {
          return { typeName: schema.nullable ? "*string" : "string", isNamedStruct: false };
        }
        if (nonNull.every((v) => typeof v === "number" && Number.isInteger(v))) {
          return { typeName: schema.nullable ? "*int64" : "int64", isNamedStruct: false };
        }
        if (nonNull.every((v) => typeof v === "number")) {
          return { typeName: schema.nullable ? "*float64" : "float64", isNamedStruct: false };
        }
        if (nonNull.every((v) => typeof v === "boolean")) {
          return { typeName: schema.nullable ? "*bool" : "bool", isNamedStruct: false };
        }
      }
      return { typeName: "any", isNamedStruct: false };
    }

    if (schema.const !== undefined) {
      if (typeof schema.const === "string") return { typeName: "string", isNamedStruct: false };
      if (typeof schema.const === "boolean") return { typeName: "bool", isNamedStruct: false };
      if (typeof schema.const === "number") {
        return { typeName: Number.isInteger(schema.const) ? "int64" : "float64", isNamedStruct: false };
      }
      return { typeName: "any", isNamedStruct: false };
    }

    const rawType = schema.type;
    if (Array.isArray(rawType) && rawType.length > 0) {
      const nonNull = rawType.filter((t) => t !== "null");
      const hasNull = rawType.includes("null") || Boolean(schema.nullable);
      if (nonNull.length === 1) {
        const inner = schemaToGoType({ ...schema, type: nonNull[0], nullable: false }, rootSchema, hintName, ctx, depth + 1, seen);
        if (hasNull && inner.typeName !== "any" && !inner.typeName.startsWith("*") && !inner.typeName.startsWith("[]") && !inner.typeName.startsWith("map[")) {
          return { typeName: `*${inner.typeName}`, isNamedStruct: false };
        }
        return inner;
      }
      return { typeName: "any", isNamedStruct: false };
    }

    const effectiveType =
      typeof rawType === "string"
        ? rawType
        : isRecord(schema.properties) || schema.additionalProperties !== undefined
          ? "object"
          : schema.items !== undefined || Array.isArray(schema.prefixItems)
            ? "array"
            : undefined;

    if (effectiveType === "string") {
      return { typeName: schema.nullable ? "*string" : "string", isNamedStruct: false };
    }
    if (effectiveType === "integer") {
      return { typeName: schema.nullable ? "*int64" : "int64", isNamedStruct: false };
    }
    if (effectiveType === "number") {
      return { typeName: schema.nullable ? "*float64" : "float64", isNamedStruct: false };
    }
    if (effectiveType === "boolean") {
      return { typeName: schema.nullable ? "*bool" : "bool", isNamedStruct: false };
    }
    if (effectiveType === "null") {
      return { typeName: "any", isNamedStruct: false };
    }
    if (effectiveType === "array") {
      if (isRecord(schema.items)) {
        const elem = schemaToGoType(schema.items, rootSchema, `${hintName}Item`, ctx, depth + 1, seen);
        return { typeName: `[]${elem.typeName}`, isNamedStruct: false };
      }
      return { typeName: "[]any", isNamedStruct: false };
    }
    if (effectiveType === "object") {
      const props = isRecord(schema.properties) ? schema.properties : undefined;
      const propKeys = props ? Object.keys(props).filter((k) => !isForbiddenKey(k)) : [];
      if (propKeys.length === 0) {
        if (isRecord(schema.additionalProperties)) {
          const valType = schemaToGoType(schema.additionalProperties, rootSchema, `${hintName}Value`, ctx, depth + 1, seen);
          return { typeName: `map[string]${valType.typeName}`, isNamedStruct: false };
        }
        return { typeName: "map[string]any", isNamedStruct: false };
      }

      const structName = safeGoExportedIdentifier(hintName, "Model", ctx.usedNames);
      const reqSet = new Set<string>(
        Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []
      );
      const usedFields = new Set<string>();
      const fieldLines: string[] = [];

      for (const propKey of propKeys) {
        const fieldWords = splitToAsciiWords(propKey);
        const fieldName = safeGoExportedIdentifier(toPascalCase(fieldWords, "Field"), "Field", usedFields);
        const isOptional = !reqSet.has(propKey);
        const fieldTypeInfo = schemaToGoType(props![propKey], rootSchema, `${structName}${fieldName}`, ctx, depth + 1, seen);
        let goFieldType = fieldTypeInfo.typeName;
        if (
          isOptional &&
          goFieldType !== "any" &&
          !goFieldType.startsWith("*") &&
          !goFieldType.startsWith("[]") &&
          !goFieldType.startsWith("map[")
        ) {
          goFieldType = `*${goFieldType}`;
        }
        fieldLines.push(`\t${fieldName} ${goFieldType} ${formatGoJsonTag(propKey, isOptional)}`);
      }

      ctx.definitions.push(`type ${structName} struct {\n${fieldLines.join("\n")}\n}`);
      return {
        typeName: schema.nullable ? `*${structName}` : structName,
        isNamedStruct: !schema.nullable
      };
    }

    return { typeName: "any", isNamedStruct: false };
  } finally {
    seen.delete(schema);
  }
}

function emitGoClient(
  endpoints: readonly NormalizedEndpoint[],
  baseUrl: string,
  title: string,
  className: string,
  packageName: string,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string {
  const goStructName = className.endsWith("Client") ? className : `${className}Client`;
  const ctx: GoTypeContext = {
    definitions: [],
    usedNames: new Set<string>([goStructName, "RequestOptions", "ApiError"])
  };

  const methodMeta: Array<{
    ep: NormalizedEndpoint;
    reqType?: string;
    resType: string;
    resIsStruct: boolean;
  }> = [];

  for (const ep of endpoints) {
    let reqType: string | undefined;
    if (ep.hasBody) {
      if (ep.requestSchema) {
        const info = schemaToGoType(ep.requestSchema, ep.requestSchema, `${ep.pascalBaseName}Request`, ctx);
        reqType = info.isNamedStruct ? `*${info.typeName}` : info.typeName;
      } else {
        reqType = "any";
      }
    }

    let resType: string;
    let resIsStruct = false;
    if (ep.responseKind === "void") {
      resType = "";
    } else if (ep.responseKind === "text") {
      resType = "string";
    } else if (ep.responseSchema) {
      const info = schemaToGoType(ep.responseSchema, ep.responseSchema, `${ep.pascalBaseName}Response`, ctx);
      resType = info.typeName;
      resIsStruct = info.isNamedStruct;
    } else {
      resType = "any";
    }

    methodMeta.push({ ep, ...(reqType ? { reqType } : {}), resType, resIsStruct });
  }

  const lines: string[] = [
    "// Generated by vibecode-anything -- Typed Go API Client",
    `// Title: ${safeCommentLine(title)}`,
    `// Default base URL: ${safeCommentLine(baseUrl)}`,
    "// Zero external dependencies -- uses Go standard library only.",
    "",
    `package ${packageName}`,
    "",
    "import (",
    "\t\"bytes\"",
    "\t\"context\"",
    "\t\"encoding/json\"",
    "\t\"fmt\"",
    "\t\"io\"",
    "\t\"net/http\"",
    "\t\"net/url\"",
    "\t\"strings\"",
    ")",
    "",
    "type RequestOptions struct {",
    "\tQuery   map[string]string",
    "\tHeaders map[string]string",
    "}",
    "",
    "type ApiError struct {",
    "\tStatus           int",
    "\tExpectedStatuses []int",
    "\tMethod           string",
    "\tURL              string",
    "\tBody             string",
    "}",
    "",
    "func (e *ApiError) Error() string {",
    "\tif e.Body != \"\" {",
    "\t\treturn fmt.Sprintf(\"%s %s failed: unexpected status %d (%s)\", e.Method, e.URL, e.Status, e.Body)",
    "\t}",
    "\treturn fmt.Sprintf(\"%s %s failed: unexpected status %d\", e.Method, e.URL, e.Status)",
    "}",
    ""
  ];

  for (const def of ctx.definitions) {
    lines.push(def);
    lines.push("");
  }

  lines.push(`type ${goStructName} struct {`);
  lines.push("\tBaseURL        string");
  lines.push("\tDefaultHeaders map[string]string");
  lines.push("\tHTTPClient     *http.Client");
  lines.push("}");
  lines.push("");
  lines.push(`func New${goStructName}(baseUrl string, headers map[string]string) *${goStructName} {`);
  lines.push("\tif strings.TrimSpace(baseUrl) == \"\" {");
  lines.push(`\t\tbaseUrl = ${goString(baseUrl)}`);
  lines.push("\t}");
  lines.push("\tcopied := make(map[string]string, len(headers))");
  lines.push("\tfor k, v := range headers {");
  lines.push("\t\tif k == \"__proto__\" || k == \"constructor\" || k == \"prototype\" {");
  lines.push("\t\t\tcontinue");
  lines.push("\t\t}");
  lines.push("\t\tcopied[k] = v");
  lines.push("\t}");
  lines.push(`\treturn &${goStructName}{`);
  lines.push("\t\tBaseURL:        strings.TrimRight(baseUrl, \"/\"),");
  lines.push("\t\tDefaultHeaders: copied,");
  lines.push("\t\tHTTPClient:     http.DefaultClient,");
  lines.push("\t}");
  lines.push("}");
  lines.push("");
  lines.push(`func (c *${goStructName}) doRequest(`);
  lines.push("\tctx context.Context,");
  lines.push("\tmethod string,");
  lines.push("\troutePath string,");
  lines.push("\texpectedStatuses []int,");
  lines.push("\tdefaultQuery map[string]string,");
  lines.push("\tdefaultHeaders map[string]string,");
  lines.push("\tbody any,");
  lines.push("\topts *RequestOptions,");
  lines.push(") ([]byte, int, error) {");
  lines.push("\tparsedURL, err := url.Parse(c.BaseURL + routePath)");
  lines.push("\tif err != nil {");
  lines.push("\t\treturn nil, 0, err");
  lines.push("\t}");
  lines.push("\tquery := parsedURL.Query()");
  lines.push("\tfor k, v := range defaultQuery {");
  lines.push("\t\tquery.Set(k, v)");
  lines.push("\t}");
  lines.push("\tif opts != nil {");
  lines.push("\t\tfor k, v := range opts.Query {");
  lines.push("\t\t\tif k == \"__proto__\" || k == \"constructor\" || k == \"prototype\" {");
  lines.push("\t\t\t\tcontinue");
  lines.push("\t\t\t}");
  lines.push("\t\t\tquery.Set(k, v)");
  lines.push("\t\t}");
  lines.push("\t}");
  lines.push("\tparsedURL.RawQuery = query.Encode()");
  lines.push("");
  lines.push("\tvar bodyReader io.Reader");
  lines.push("\thasJSONBody := false");
  lines.push("\tif body != nil {");
  lines.push("\t\tif strBody, ok := body.(string); ok {");
  lines.push("\t\t\tbodyReader = strings.NewReader(strBody)");
  lines.push("\t\t} else {");
  lines.push("\t\t\tencoded, marshalErr := json.Marshal(body)");
  lines.push("\t\t\tif marshalErr != nil {");
  lines.push("\t\t\t\treturn nil, 0, marshalErr");
  lines.push("\t\t\t}");
  lines.push("\t\t\tbodyReader = bytes.NewReader(encoded)");
  lines.push("\t\t\thasJSONBody = true");
  lines.push("\t\t}");
  lines.push("\t}");
  lines.push("");
  lines.push("\treq, err := http.NewRequestWithContext(ctx, method, parsedURL.String(), bodyReader)");
  lines.push("\tif err != nil {");
  lines.push("\t\treturn nil, 0, err");
  lines.push("\t}");
  lines.push("\tfor k, v := range defaultHeaders {");
  lines.push("\t\treq.Header.Set(k, v)");
  lines.push("\t}");
  lines.push("\tfor k, v := range c.DefaultHeaders {");
  lines.push("\t\treq.Header.Set(k, v)");
  lines.push("\t}");
  lines.push("\tif opts != nil {");
  lines.push("\t\tfor k, v := range opts.Headers {");
  lines.push("\t\t\tif k == \"__proto__\" || k == \"constructor\" || k == \"prototype\" {");
  lines.push("\t\t\t\tcontinue");
  lines.push("\t\t\t}");
  lines.push("\t\t\treq.Header.Set(k, v)");
  lines.push("\t\t}");
  lines.push("\t}");
  lines.push("\tif hasJSONBody && req.Header.Get(\"Content-Type\") == \"\" {");
  lines.push("\t\treq.Header.Set(\"Content-Type\", \"application/json\")");
  lines.push("\t}");
  lines.push("");
  lines.push("\thttpClient := c.HTTPClient");
  lines.push("\tif httpClient == nil {");
  lines.push("\t\thttpClient = http.DefaultClient");
  lines.push("\t}");
  lines.push("\tresp, err := httpClient.Do(req)");
  lines.push("\tif err != nil {");
  lines.push("\t\treturn nil, 0, err");
  lines.push("\t}");
  lines.push("\tdefer resp.Body.Close()");
  lines.push("");
  lines.push("\trawBody, err := io.ReadAll(resp.Body)");
  lines.push("\tif err != nil {");
  lines.push("\t\treturn nil, resp.StatusCode, err");
  lines.push("\t}");
  lines.push("");
  lines.push("\tstatusOK := false");
  lines.push("\tif len(expectedStatuses) > 0 {");
  lines.push("\t\tfor _, code := range expectedStatuses {");
  lines.push("\t\t\tif resp.StatusCode == code {");
  lines.push("\t\t\t\tstatusOK = true");
  lines.push("\t\t\t\tbreak");
  lines.push("\t\t\t}");
  lines.push("\t\t}");
  lines.push("\t} else {");
  lines.push("\t\tstatusOK = resp.StatusCode >= 200 && resp.StatusCode < 300");
  lines.push("\t}");
  lines.push("\tif !statusOK {");
  lines.push("\t\tsnippet := string(rawBody)");
  lines.push("\t\tif len(snippet) > 300 {");
  lines.push("\t\t\tsnippet = snippet[:300] + \"...\"");
  lines.push("\t\t}");
  lines.push("\t\treturn nil, resp.StatusCode, &ApiError{");
  lines.push("\t\t\tStatus:           resp.StatusCode,");
  lines.push("\t\t\tExpectedStatuses: expectedStatuses,");
  lines.push("\t\t\tMethod:           method,");
  lines.push("\t\t\tURL:              parsedURL.String(),");
  lines.push("\t\t\tBody:             snippet,");
  lines.push("\t\t}");
  lines.push("\t}");
  lines.push("");
  lines.push("\treturn rawBody, resp.StatusCode, nil");
  lines.push("}");

  for (const { ep, reqType, resType, resIsStruct } of methodMeta) {
    const queryMapLit = ep.query.length > 0
      ? `map[string]string{${ep.query.map(([k, v]) => `${goString(k)}: ${goString(v)}`).join(", ")}}`
      : "nil";
    const headersMapLit = ep.headers.length > 0
      ? `map[string]string{${ep.headers.map(([k, v]) => `${goString(k)}: ${goString(v)}`).join(", ")}}`
      : "nil";
    const statusesLit = ep.expectedStatuses.length > 0
      ? `[]int{${ep.expectedStatuses.join(", ")}}`
      : "nil";

    lines.push("");
    lines.push(`// ${ep.goMethodName}: ${safeCommentLine(ep.summary)} (${ep.method} ${safeCommentLine(ep.pathname)})`);
    const sigParams = ep.hasBody
      ? `ctx context.Context, body ${reqType ?? "any"}, opts *RequestOptions`
      : "ctx context.Context, opts *RequestOptions";

    if (ep.responseKind === "void") {
      lines.push(`func (c *${goStructName}) ${ep.goMethodName}(${sigParams}) error {`);
      lines.push(`\t_, _, err := c.doRequest(ctx, ${goString(ep.method)}, ${goString(ep.pathname)}, ${statusesLit}, ${queryMapLit}, ${headersMapLit}, ${ep.hasBody ? "body" : "nil"}, opts)`);
      lines.push("\treturn err");
      lines.push("}");
    } else if (ep.responseKind === "text") {
      lines.push(`func (c *${goStructName}) ${ep.goMethodName}(${sigParams}) (string, error) {`);
      lines.push(`\traw, _, err := c.doRequest(ctx, ${goString(ep.method)}, ${goString(ep.pathname)}, ${statusesLit}, ${queryMapLit}, ${headersMapLit}, ${ep.hasBody ? "body" : "nil"}, opts)`);
      lines.push("\tif err != nil {");
      lines.push("\t\treturn \"\", err");
      lines.push("\t}");
      lines.push("\treturn string(raw), nil");
      lines.push("}");
    } else if (resIsStruct) {
      lines.push(`func (c *${goStructName}) ${ep.goMethodName}(${sigParams}) (*${resType}, error) {`);
      lines.push(`\traw, status, err := c.doRequest(ctx, ${goString(ep.method)}, ${goString(ep.pathname)}, ${statusesLit}, ${queryMapLit}, ${headersMapLit}, ${ep.hasBody ? "body" : "nil"}, opts)`);
      lines.push("\tif err != nil {");
      lines.push("\t\treturn nil, err");
      lines.push("\t}");
      lines.push("\tif status == http.StatusNoContent || len(raw) == 0 {");
      lines.push("\t\treturn nil, nil");
      lines.push("\t}");
      lines.push(`\tvar out ${resType}`);
      lines.push("\tif err := json.Unmarshal(raw, &out); err != nil {");
      lines.push("\t\treturn nil, err");
      lines.push("\t}");
      lines.push("\treturn &out, nil");
      lines.push("}");
    } else {
      lines.push(`func (c *${goStructName}) ${ep.goMethodName}(${sigParams}) (${resType}, error) {`);
      lines.push(`\tvar zero ${resType}`);
      lines.push(`\traw, status, err := c.doRequest(ctx, ${goString(ep.method)}, ${goString(ep.pathname)}, ${statusesLit}, ${queryMapLit}, ${headersMapLit}, ${ep.hasBody ? "body" : "nil"}, opts)`);
      lines.push("\tif err != nil {");
      lines.push("\t\treturn zero, err");
      lines.push("\t}");
      lines.push("\tif status == http.StatusNoContent || len(raw) == 0 {");
      lines.push("\t\treturn zero, nil");
      lines.push("\t}");
      lines.push(`\tvar out ${resType}`);
      lines.push("\tif err := json.Unmarshal(raw, &out); err != nil {");
      lines.push("\t\treturn zero, err");
      lines.push("\t}");
      lines.push("\treturn out, nil");
      lines.push("}");
    }
  }

  if (includeSkippedComments && skippedIds.length > 0) {
    lines.push("");
    lines.push(`// Skipped non-HTTP invariants (${skippedIds.length}): ${skippedIds.map((s) => safeCommentLine(s, 60)).join(", ")}`);
  }

  lines.push("");
  return lines.join("\n");
}

// ============================================================================
// Public API
// ============================================================================

function suggestedFilenameFor(format: ClientExportFormat): string {
  if (format === "ts-fetch") return "vibecode-client.ts";
  if (format === "python") return "vibecode_client.py";
  return "vibecode_client.go";
}

/**
 * Compile visible HTTP invariants from a ContractV02 into a zero-dependency typed API client SDK
 * (`ts-fetch`, `python`, or `go`). Holdout invariants are completely excluded and never disclosed.
 */
export function exportClientCode(
  contract: ContractV02,
  options: ExportClientOptions = {}
): ExportClientResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportClientCode requires a valid contract object with an invariants array."
    );
  }

  const formatRaw = options.format ?? "ts-fetch";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported client export format "${String(formatRaw)}". Supported formats: ts-fetch, python, go.`
    );
  }
  const format = formatRaw as ClientExportFormat;
  const includeSkippedComments = options.includeSkippedComments === true;

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()) ||
    "vibecode-api";
  const title = sanitizeSingleLineText(rawTitle, 120) || "vibecode-api";
  const baseUrl = resolveBaseUrl(contract, options);
  const className = sanitizeClassName(options.className, title);
  const packageName = format === "go" ? sanitizeGoPackageName(options.packageName, title) : undefined;

  const endpoints: NormalizedEndpoint[] = [];
  const skippedIds: string[] = [];
  const warnings: string[] = [];

  const usedTsMethods = new Set<string>();
  const usedPyMethods = new Set<string>();
  const usedGoMethods = new Set<string>();
  const usedPascalBases = new Set<string>([className]);

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;

    // Holdout invariants MUST remain completely invisible: no code, comments, counts, or warnings.
    if (inv.holdout === true) {
      continue;
    }

    const invId =
      typeof inv.id === "string" && inv.id.trim()
        ? sanitizeSingleLineText(inv.id.trim(), 80)
        : "unknown";

    if (inv.type !== "http") {
      skippedIds.push(invId);
      continue;
    }

    const normalized = normalizeHttpInvariant(
      inv,
      usedTsMethods,
      usedPyMethods,
      usedGoMethods,
      usedPascalBases
    );
    if (!normalized) {
      skippedIds.push(invId);
      warnings.push(`Skipped HTTP invariant "${invId}" due to unsupported HTTP method.`);
      continue;
    }

    endpoints.push(normalized);
  }

  if (endpoints.length === 0) {
    warnings.push("No visible HTTP invariants found; generated empty client scaffold.");
  }

  let content: string;
  let methodNames: string[];
  if (format === "ts-fetch") {
    content = emitTypeScriptClient(
      endpoints,
      baseUrl,
      title,
      className,
      skippedIds,
      includeSkippedComments
    );
    methodNames = endpoints.map((ep) => ep.tsMethodName);
  } else if (format === "python") {
    content = emitPythonClient(
      endpoints,
      baseUrl,
      title,
      className,
      skippedIds,
      includeSkippedComments
    );
    methodNames = endpoints.map((ep) => ep.pyMethodName);
  } else {
    content = emitGoClient(
      endpoints,
      baseUrl,
      title,
      className,
      packageName ?? "apiclient",
      skippedIds,
      includeSkippedComments
    );
    methodNames = endpoints.map((ep) => ep.goMethodName);
  }

  return {
    format,
    suggestedFilename: suggestedFilenameFor(format),
    content,
    exportedCount: endpoints.length,
    skippedCount: skippedIds.length,
    warnings,
    baseUrl,
    className,
    ...(packageName ? { packageName } : {}),
    methodNames
  };
}

/**
 * Generate and atomically write a typed API client SDK file to disk via temp file + rename.
 */
export function writeClientCode(
  contract: ContractV02,
  outPath: string,
  options: ExportClientOptions = {}
): ExportClientResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeClientCode requires a valid non-empty outPath without NUL bytes."
    );
  }

  const trimmedPath = outPath.trim();
  const resolvedOut = path.resolve(trimmedPath);
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeClientCode outPath must point to a file, not a directory."
    );
  }

  const result = exportClientCode(contract, options);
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
 * Render a pure ASCII/ANSI terminal summary for a client SDK export with zero raw secrets or vault paths.
 */
export function formatPrettyClientExport(
  result: ExportClientResult,
  outPath?: string,
  color = false
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[CLIENT SDK]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const fmt = style(sanitizeSingleLineText(result.format, 32), ANSI.bold, useColor);
  lines.push(`${banner} ${fmt} (${sanitizeSingleLineText(result.className, 64)})`);

  const safeBaseUrl = sanitizeBaseUrl(result.baseUrl) ?? sanitizeSingleLineText(result.baseUrl, 160);
  lines.push(`Base URL:        ${safeBaseUrl}`);

  if (result.packageName) {
    lines.push(`Package:         ${sanitizeSingleLineText(result.packageName, 64)}`);
  }

  const effectiveOutPath = outPath ?? result.outPath;
  if (typeof effectiveOutPath === "string" && effectiveOutPath.trim()) {
    lines.push(`Output:          ${sanitizeSingleLineText(effectiveOutPath, 240)}`);
  }

  const countText = style(
    `${result.exportedCount} ${result.exportedCount === 1 ? "endpoint" : "endpoints"}`,
    result.exportedCount > 0 ? ANSI.green : ANSI.yellow,
    useColor
  );
  const summaryParts = [countText];
  if (result.skippedCount > 0) {
    summaryParts.push(`${result.skippedCount} skipped`);
  }
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (Array.isArray(result.methodNames) && result.methodNames.length > 0) {
    const maxShown = 16;
    const shown = result.methodNames.slice(0, maxShown).map((m) => sanitizeSingleLineText(m, 64));
    const suffix = result.methodNames.length > maxShown
      ? `, ... (+${result.methodNames.length - maxShown} more)`
      : "";
    lines.push(`Methods:         ${shown.join(", ")}${suffix}`);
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
