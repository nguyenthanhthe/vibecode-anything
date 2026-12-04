import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonSchema } from "./types.js";

export type SchemaExportFormat = "zod" | "json-schema" | "typescript";

export interface ExportSchemaOptions {
  format?: SchemaExportFormat;
  title?: string;
  strict?: boolean;
  includeSkippedComments?: boolean;
}

export interface ExportSchemaResult {
  format: SchemaExportFormat;
  content: string;
  fileExtension: string;
  schemaCount: number;
  skippedInvariants: Array<{ id: string; reason: string }>;
  warnings: string[];
  outPath?: string;
}

const VALID_FORMATS = new Set<string>(["zod", "json-schema", "typescript"]);
const MAX_SCHEMA_DEPTH = 12;
const MAX_BODY_DEPTH = 12;
const MAX_SCHEMA_PROPERTIES = 128;
const MAX_ENUM_VALUES = 128;
const MAX_TUPLE_ITEMS = 32;
const MAX_PATTERN_LENGTH = 512;
const MAX_ARRAY_INFER_SAMPLES = 16;

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const SENSITIVE_HEADER_RE =
  /(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|session[_-]?token|csrf|xsrf|secret|token|passwd|password|passphrase|credential|bearer)/i;

const SENSITIVE_QUERY_RE =
  /(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|passphrase|jwt|session[_-]?id|session|private[_-]?key|authorization|cookie|csrf|xsrf|credential|credentials|bearer|(?:^|[_-])(?:auth|sig|signature)(?:$|[_-]))/i;

// Matches common secret fields and mid-name env/config secret keys without false-positiving on words like `author`.
const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf|auth(?:orization|entication|[_-]?(?:token|header|key|secret|code|pass))|(?:^|[_-])auth(?:$|[_-]))/i;

const AUTH_SCHEME_VALUE_RE = /(?:^|[\s"'=+])(?:bearer|basic|token|digest|apikey)(?:\s+|\+)[^\s&]+/i;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE = /\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{3,}/gi;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|[A-Za-z0-9._~+/:-]{4,}={0,2})/gi;
const INLINE_COOKIE_HEADER_RE =
  /\b(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;|]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s,\r\n;|]+)*/gi;
const INLINE_AUTH_HEADER_RE =
  /\b(Authorization|Proxy-Authorization)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+(?:\[REDACTED\]|[^\s,;|]+)|[A-Za-z0-9._-]+\s+[^\s,;|]+|[^\s,;|]+)/gi;
const INLINE_SENSITIVE_ASSIGNMENT_RE =
  /\b([A-Za-z0-9_.-]*(?:secret|token|password|passwd|passphrase|api[_-]?key|apikey|private[_-]?key|access[_-]?key|credential|authorization|cookie|bearer|csrf|xsrf|jwt|session(?:[_-]?id)?)[A-Za-z0-9_.-]*)(["']?)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;'"`<>]+)/gi;

const TS_RESERVED_AND_GLOBALS = new Set<string>([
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
  "Object", "Function", "Boolean", "Symbol", "Error", "EvalError", "RangeError",
  "ReferenceError", "SyntaxError", "TypeError", "URIError", "AggregateError",
  "Number", "BigInt", "Math", "Date", "String", "RegExp", "Array", "Int8Array",
  "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "Map", "Set", "WeakMap", "WeakSet", "ArrayBuffer", "SharedArrayBuffer",
  "DataView", "Atomics", "JSON", "Promise", "Reflect", "Proxy", "Intl",
  "Record", "Partial", "Required", "Readonly", "Pick", "Omit", "Exclude",
  "Extract", "NonNullable", "Parameters", "ConstructorParameters", "ReturnType",
  "InstanceType", "Awaited", "ReadonlyArray", "ReadonlySet", "ReadonlyMap",
  "URL", "URLSearchParams", "Request", "Response", "Headers", "Fetch",
  "RequestInit", "ResponseInit", "ReadableStream", "WritableStream",
  "TransformStream", "AbortController", "AbortSignal", "Buffer", "Blob", "File",
  "FormData", "Event", "EventTarget", "Console", "Process", "Global", "Window",
  "Document", "Node", "Finite", "NaN", "isFinite", "isNaN", "z", "Schema"
]);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

type SchemaEntryKind =
  | "http-query"
  | "http-request"
  | "http-response"
  | "cli-stdin"
  | "cli-stdout";

interface CompiledSchemaEntry {
  name: string;
  invariantId: string;
  kind: SchemaEntryKind;
  description: string;
  schema: JsonSchema;
  rootSchema: JsonSchema;
}

interface GuardHelperUsage {
  hasOwn: boolean;
  isSafeRecord: boolean;
  hasOnlyAllowedKeys: boolean;
  deepEqual: boolean;
  formatCheck: boolean;
  uniqueItems: boolean;
}

// ============================================================================
// Core Guards & Secret/Breakout Sanitization
// ============================================================================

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
  if (!trimmed) return false;
  return isSensitiveHeader(trimmed) || SENSITIVE_HEADER_RE.test(trimmed);
}

function isSensitiveQueryName(name: string): boolean {
  const trimmed = String(name).trim();
  if (!trimmed) return false;
  return (
    isSensitiveQueryParam(trimmed) ||
    SENSITIVE_QUERY_RE.test(trimmed) ||
    isSensitiveHeaderName(trimmed)
  );
}

function isSecretFieldName(name: string): boolean {
  const trimmed = String(name).trim();
  if (!trimmed) return false;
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

function scrubInlineSecretsOnly(raw: string): string {
  return redactVaultPaths(raw)
    .replace(URL_BASIC_AUTH_RE, "$1")
    .replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]")
    .replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]")
    .replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]")
    .replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]")
    .replace(INLINE_COOKIE_HEADER_RE, "$1: [REDACTED]")
    .replace(INLINE_AUTH_HEADER_RE, "$1: [REDACTED]")
    .replace(INLINE_SENSITIVE_ASSIGNMENT_RE, (_m, key: string, q: string, sep: string) =>
      q ? `${key}${q}${sep}"[REDACTED]"` : `${key}${sep}[REDACTED]`
    );
}

function sanitizeUrlInText(rawUrl: string): string {
  const withoutVault = redactVaultPaths(rawUrl);
  const withoutAuth = withoutVault.replace(URL_BASIC_AUTH_RE, "$1");
  const filterParams = (entries: Iterable<[string, string]>): string => {
    const safeParams = new URLSearchParams();
    for (const [k, v] of entries) {
      const trimmedKey = k.trim();
      if (!trimmedKey || isForbiddenKey(trimmedKey) || isSensitiveQueryName(trimmedKey)) continue;
      if (isAuthSchemeValue(v) || /\.vibecode-vault/i.test(v)) continue;
      const scrubbed = scrubInlineSecretsOnly(v);
      if (/\[REDACTED/i.test(scrubbed)) continue;
      safeParams.append(k, scrubbed);
    }
    return safeParams.toString();
  };
  try {
    const parsed = new URL(withoutAuth);
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    const serialized = filterParams(parsed.searchParams.entries());
    parsed.search = serialized ? `?${serialized}` : "";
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
  const noNul = raw.replace(/[\0\u2028\u2029]/g, "");
  const noVault = redactVaultPaths(noNul);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  return scrubInlineSecretsOnly(noUrls);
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

function tsString(raw: string): string {
  return JSON.stringify(raw)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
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

function sanitizeRegexPattern(raw: unknown, warnings?: string[]): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  if (raw.includes("\0") || raw.length > MAX_PATTERN_LENGTH) {
    warnings?.push("Dropped unsafe or excessively long regex pattern from exported schema.");
    return undefined;
  }
  const hasSecret =
    VAULT_PATH_RE.test(raw) ||
    URL_BASIC_AUTH_RE.test(raw) ||
    INLINE_BEARER_TOKEN_RE.test(raw) ||
    INLINE_BASIC_TOKEN_RE.test(raw) ||
    INLINE_SCHEME_TOKEN_RE.test(raw) ||
    INLINE_DIGEST_TOKEN_RE.test(raw) ||
    INLINE_SENSITIVE_ASSIGNMENT_RE.test(raw);
  VAULT_PATH_RE.lastIndex = 0;
  URL_BASIC_AUTH_RE.lastIndex = 0;
  INLINE_BEARER_TOKEN_RE.lastIndex = 0;
  INLINE_BASIC_TOKEN_RE.lastIndex = 0;
  INLINE_SCHEME_TOKEN_RE.lastIndex = 0;
  INLINE_DIGEST_TOKEN_RE.lastIndex = 0;
  INLINE_SENSITIVE_ASSIGNMENT_RE.lastIndex = 0;
  if (hasSecret) {
    warnings?.push("Dropped regex pattern containing sensitive secret or vault path.");
    return undefined;
  }
  const cleaned = raw.replace(/[\r\n\u2028\u2029]/g, "");
  if (!cleaned) return undefined;
  try {
    // Validate syntax at codegen time so emitted code never throws a SyntaxError.
    new RegExp(cleaned);
    return cleaned;
  } catch {
    warnings?.push("Dropped invalid regex pattern from exported schema.");
    return undefined;
  }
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
        // Fall through to plain string scrubbing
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
    const rawObj = value as Record<string, unknown>;
    for (const key of Object.keys(rawObj)) {
      if (isForbiddenKey(key)) continue;
      if (isSecretFieldName(key)) continue;
      const cleanKey = sanitizeText(key).replace(/\0/g, "");
      if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
      const rawVal = rawObj[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      out[cleanKey] = sanitizeJsonValue(rawVal, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function refPointsToSecret(ref: string): boolean {
  if (!ref.startsWith("#/")) return true;
  const segments = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  for (const seg of segments) {
    if (!seg || isForbiddenKey(seg) || isSecretFieldName(seg)) {
      return true;
    }
  }
  return false;
}

function sanitizeSchemaNode(
  schema: unknown,
  depth = 0,
  seen = new Set<object>(),
  warnings?: string[]
): JsonSchema | undefined {
  if (!isRecord(schema)) return undefined;
  if (depth >= MAX_SCHEMA_DEPTH) {
    warnings?.push(`Schema nesting exceeded maximum depth (${MAX_SCHEMA_DEPTH}); truncated branch.`);
    return {};
  }
  if (seen.has(schema)) {
    warnings?.push("Detected circular schema object reference; replaced cycle with empty schema.");
    return {};
  }

  seen.add(schema);
  try {
    const out: JsonSchema = {};
    let propCount = 0;

    for (const key of Object.keys(schema)) {
      if (isForbiddenKey(key)) continue;
      // Never retain raw examples or defaults in exported schemas.
      if (key === "example" || key === "examples" || key === "default") continue;

      const val = schema[key];
      if (val === undefined) continue;

      if (key === "type") {
        const VALID_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
        if (typeof val === "string") {
          const cleanType = sanitizeText(val).trim();
          if (VALID_SCHEMA_TYPES.has(cleanType)) out.type = cleanType;
        } else if (Array.isArray(val)) {
          const types = val
            .filter((t): t is string => typeof t === "string")
            .map((t) => sanitizeText(t).trim())
            .filter((t) => VALID_SCHEMA_TYPES.has(t));
          if (types.length > 0) out.type = [...new Set(types)];
        }
      } else if (key === "nullable" && typeof val === "boolean") {
        out.nullable = val;
      } else if (key === "format" && typeof val === "string") {
        const fmt = sanitizeSingleLineText(val, 64);
        if (fmt) out.format = fmt;
      } else if (key === "description" && typeof val === "string") {
        const desc = sanitizeSingleLineText(val, 240);
        if (desc) out.description = desc;
      } else if (key === "title" && typeof val === "string") {
        const t = sanitizeSingleLineText(val, 120);
        if (t) out.title = t;
      } else if (key === "$ref" && typeof val === "string") {
        const cleanRef = sanitizeSingleLineText(val, 200);
        if (cleanRef.startsWith("#/") && !refPointsToSecret(cleanRef)) {
          out.$ref = cleanRef;
        }
      } else if (
        (key === "minLength" ||
          key === "maxLength" ||
          key === "minItems" ||
          key === "maxItems" ||
          key === "minProperties" ||
          key === "maxProperties") &&
        typeof val === "number" &&
        Number.isInteger(val) &&
        val >= 0
      ) {
        out[key] = val;
      } else if (
        (key === "minimum" ||
          key === "maximum" ||
          key === "exclusiveMinimum" ||
          key === "exclusiveMaximum") &&
        typeof val === "number" &&
        Number.isFinite(val)
      ) {
        out[key] = val;
      } else if (key === "multipleOf" && typeof val === "number" && Number.isFinite(val) && val > 0) {
        out.multipleOf = val;
      } else if (key === "uniqueItems" && typeof val === "boolean") {
        out.uniqueItems = val;
      } else if (key === "pattern") {
        const pat = sanitizeRegexPattern(val, warnings);
        if (pat !== undefined) out.pattern = pat;
      } else if (key === "required" && Array.isArray(val)) {
        const reqs: string[] = [];
        for (const item of val) {
          if (typeof item !== "string" || item.length === 0) continue;
          const cleanReq = sanitizeText(item).replace(/[\0\u2028\u2029]/g, "");
          if (
            !cleanReq ||
            isForbiddenKey(item) ||
            isForbiddenKey(cleanReq) ||
            isSecretFieldName(item) ||
            isSecretFieldName(cleanReq) ||
            /\.vibecode-vault|\[REDACTED/i.test(cleanReq) ||
            isAuthSchemeValue(item)
          ) {
            continue;
          }
          if (!reqs.includes(cleanReq)) reqs.push(cleanReq);
        }
        if (reqs.length > 0) out.required = reqs;
      } else if (key === "properties" && isRecord(val)) {
        const props: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey) || isSecretFieldName(propKey)) continue;
          if (propCount >= MAX_SCHEMA_PROPERTIES) break;
          const cleanPropKey = sanitizeText(propKey).replace(/\0/g, "");
          if (!cleanPropKey || isForbiddenKey(cleanPropKey) || isSecretFieldName(cleanPropKey)) {
            continue;
          }
          propCount += 1;
          const sanitizedProp = sanitizeSchemaNode(val[propKey], depth + 1, seen, warnings);
          props[cleanPropKey] = sanitizedProp ?? {};
        }
        out.properties = props;
      } else if (key === "additionalProperties") {
        if (typeof val === "boolean") {
          out.additionalProperties = val;
        } else if (isRecord(val)) {
          out.additionalProperties = sanitizeSchemaNode(val, depth + 1, seen, warnings) ?? {};
        }
      } else if (key === "items") {
        if (Array.isArray(val)) {
          out.items = val
            .slice(0, MAX_TUPLE_ITEMS)
            .map((item) => sanitizeSchemaNode(item, depth + 1, seen, warnings) ?? {});
        } else if (isRecord(val)) {
          out.items = sanitizeSchemaNode(val, depth + 1, seen, warnings) ?? {};
        }
      } else if (key === "prefixItems" && Array.isArray(val)) {
        out.prefixItems = val
          .slice(0, MAX_TUPLE_ITEMS)
          .map((item) => sanitizeSchemaNode(item, depth + 1, seen, warnings) ?? {});
      } else if (key === "allOf" || key === "anyOf" || key === "oneOf") {
        if (Array.isArray(val)) {
          const branches = val
            .map((item) => sanitizeSchemaNode(item, depth + 1, seen, warnings))
            .filter((item): item is JsonSchema => item !== undefined);
          if (branches.length > 0) out[key] = branches;
        }
      } else if (key === "not" && isRecord(val)) {
        const notSchema = sanitizeSchemaNode(val, depth + 1, seen, warnings);
        if (notSchema) out.not = notSchema;
      } else if (key === "const") {
        out.const = sanitizeJsonValue(val, depth + 1, seen);
      } else if (key === "enum" && Array.isArray(val)) {
        const cleanedEnum = val
          .slice(0, MAX_ENUM_VALUES)
          .map((item) => sanitizeJsonValue(item, depth + 1, seen))
          .filter((item) => item !== undefined);
        if (cleanedEnum.length > 0) out.enum = cleanedEnum;
      } else if ((key === "$defs" || key === "definitions") && isRecord(val)) {
        const defs: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const defKey of Object.keys(val)) {
          if (isForbiddenKey(defKey) || isSecretFieldName(defKey)) continue;
          const cleanDefKey = sanitizeText(defKey).replace(/\0/g, "");
          if (!cleanDefKey || isForbiddenKey(cleanDefKey) || isSecretFieldName(cleanDefKey)) {
            continue;
          }
          const defSchema = sanitizeSchemaNode(val[defKey], depth + 1, seen, warnings);
          if (defSchema) defs[cleanDefKey] = defSchema;
        }
        out[key] = defs;
      }
    }

    // Ensure `required` never references a property that was dropped as secret/forbidden.
    if (Array.isArray(out.required) && isRecord(out.properties)) {
      const kept = out.required.filter((reqKey) => hasOwn(out.properties!, reqKey));
      if (kept.length > 0) {
        out.required = kept;
      } else {
        delete out.required;
      }
    }

    return out;
  } finally {
    seen.delete(schema);
  }
}

function resolveLocalRef(rootSchema: JsonSchema | undefined, ref: string): JsonSchema | undefined {
  if (!rootSchema || !ref.startsWith("#/") || refPointsToSecret(ref)) return undefined;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = rootSchema;
  for (const part of parts) {
    if (!part || isForbiddenKey(part) || isSecretFieldName(part)) return undefined;
    if (!isRecord(current) || !hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return isRecord(current) ? (current as JsonSchema) : undefined;
}

// ============================================================================
// Schema Inference from Sample Payloads
// ============================================================================

function mergeInferredSchemas(schemas: readonly JsonSchema[]): JsonSchema {
  if (schemas.length === 0) return {};
  if (schemas.length === 1) return schemas[0];

  const allObjects = schemas.every((s) => s.type === "object" && isRecord(s.properties));
  if (allObjects) {
    const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    const counts = new Map<string, number>();
    for (const s of schemas) {
      const props = s.properties!;
      for (const k of Object.keys(props)) {
        if (isForbiddenKey(k) || isSecretFieldName(k)) continue;
        counts.set(k, (counts.get(k) ?? 0) + 1);
        if (!hasOwn(properties, k)) {
          properties[k] = props[k];
        } else if (properties[k].type === "integer" && props[k].type === "number") {
          properties[k] = { type: "number" };
        }
      }
    }
    const required = [...counts.entries()]
      .filter(([, count]) => count === schemas.length)
      .map(([k]) => k);
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {})
    };
  }

  const primitiveTypes = new Set<string>();
  let allPrimitive = true;
  for (const s of schemas) {
    if (
      typeof s.type === "string" &&
      (s.type === "string" ||
        s.type === "number" ||
        s.type === "integer" ||
        s.type === "boolean" ||
        s.type === "null")
    ) {
      primitiveTypes.add(s.type);
    } else {
      allPrimitive = false;
      break;
    }
  }
  if (allPrimitive) {
    if (primitiveTypes.has("number") && primitiveTypes.has("integer")) {
      primitiveTypes.delete("integer");
    }
    const types = [...primitiveTypes];
    return types.length === 1 ? { type: types[0] } : { type: types };
  }

  return schemas[0];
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
      const sampleSchemas = value
        .slice(0, MAX_ARRAY_INFER_SAMPLES)
        .map((item) => inferSchemaFromValue(item, depth + 1, seen));
      return { type: "array", items: mergeInferredSchemas(sampleSchemas) };
    }
    const obj = value as Record<string, unknown>;
    const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    const required: string[] = [];
    let count = 0;
    for (const key of Object.keys(obj)) {
      if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
      if (count >= MAX_SCHEMA_PROPERTIES) break;
      const cleanKey = sanitizeText(key).replace(/\0/g, "");
      if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
      const val = obj[key];
      if (val === undefined) continue;
      count += 1;
      required.push(cleanKey);
      properties[cleanKey] = inferSchemaFromValue(val, depth + 1, seen);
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

// ============================================================================
// Identifier Allocation & Naming
// ============================================================================

function splitToAsciiWords(raw: string): string[] {
  const cleaned = sanitizeSingleLineText(raw, 160);
  if (!cleaned) return [];
  const withSpaces = cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!withSpaces) return [];
  return withSpaces
    .split(/\s+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 0)
    .slice(0, 10);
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
    joined = `Schema${joined}`;
  }
  return joined || fallback;
}

function allocateSchemaName(
  baseWords: readonly string[],
  suffix: string,
  usedNames: Set<string>
): string {
  let base = toPascalCase(baseWords, "ContractItem");
  if (TS_RESERVED_AND_GLOBALS.has(base) || isForbiddenKey(base)) {
    base = `${base}Model`;
  }
  const cleanSuffix = suffix.replace(/[^A-Za-z0-9]/g, "");
  let candidate = base.endsWith(cleanSuffix) ? base : `${base}${cleanSuffix}`;
  if (
    !candidate ||
    /^[0-9]/.test(candidate) ||
    TS_RESERVED_AND_GLOBALS.has(candidate) ||
    TS_RESERVED_AND_GLOBALS.has(`is${candidate}`) ||
    isForbiddenKey(candidate)
  ) {
    candidate = `${candidate || "Item"}Model`;
  }

  let unique = candidate;
  let seq = 2;
  while (
    usedNames.has(unique) ||
    TS_RESERVED_AND_GLOBALS.has(unique) ||
    TS_RESERVED_AND_GLOBALS.has(`is${unique}`)
  ) {
    unique = `${candidate}${seq}`;
    seq += 1;
  }
  usedNames.add(unique);
  return unique;
}

function deriveBaseWordsFromInvariant(inv: Invariant, fallbackWords: readonly string[]): string[] {
  const idWords = splitToAsciiWords(typeof inv.id === "string" ? inv.id : "");
  const trimmed =
    idWords.length > 1 && (idWords[0] === "inv" || idWords[0] === "http" || idWords[0] === "cli")
      ? idWords.slice(1)
      : idWords;
  const hasMeaningfulWord = trimmed.some((w) => /[a-z]/.test(w));
  if (hasMeaningfulWord) {
    return trimmed;
  }
  if (fallbackWords.length > 0) {
    return [...fallbackWords];
  }
  return trimmed.length > 0 ? trimmed : ["item"];
}

// ============================================================================
// HTTP & CLI Invariant Extraction
// ============================================================================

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

  const stripAndSplit = (input: string): { pathname: string; inlineQuery: Array<[string, string]> } => {
    const hashIdx = input.indexOf("#");
    const withoutHash = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
    const qIdx = withoutHash.indexOf("?");
    const pathname = (qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash) || "/";
    const rawQuery = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";
    const inlineQuery: Array<[string, string]> = [];
    if (rawQuery) {
      const params = new URLSearchParams(rawQuery);
      for (const [k, v] of params.entries()) {
        inlineQuery.push([k, v]);
      }
    }
    return { pathname, inlineQuery };
  };

  if (/^https?:\/\//i.test(cleaned)) {
    const withoutAuth = redactVaultPaths(cleaned).replace(URL_BASIC_AUTH_RE, "$1");
    try {
      const parsed = new URL(withoutAuth);
      const inlineQuery: Array<[string, string]> = [];
      for (const [k, v] of parsed.searchParams.entries()) {
        inlineQuery.push([k, v]);
      }
      return { pathname: parsed.pathname || "/", inlineQuery };
    } catch {
      const stripped = withoutAuth.replace(/^https?:\/\/[^/?#]*/i, "") || "/";
      return stripAndSplit(stripped);
    }
  }

  return stripAndSplit(cleaned);
}

function buildQuerySchema(
  inlineQuery: ReadonlyArray<[string, string]>,
  structuredQuery: unknown
): JsonSchema | undefined {
  const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
  const required: string[] = [];

  const registerParam = (rawKey: string, valType: "string" | "number" | "integer" | "boolean", rawVal: string): void => {
    const cleanKey = sanitizeText(rawKey)
      .replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, "")
      .trim();
    if (!cleanKey || isForbiddenKey(cleanKey) || isForbiddenKey(rawKey)) return;
    if (
      isSensitiveQueryName(cleanKey) ||
      isSecretFieldName(cleanKey) ||
      /\.vibecode-vault|\[REDACTED/i.test(cleanKey)
    ) {
      return;
    }
    if (/\.vibecode-vault/i.test(rawVal) || isAuthSchemeValue(rawVal)) return;
    if (!hasOwn(properties, cleanKey)) {
      required.push(cleanKey);
    }
    properties[cleanKey] = { type: valType };
  };

  for (const [k, v] of inlineQuery) {
    registerParam(k, "string", v);
  }

  if (isRecord(structuredQuery)) {
    for (const key of Object.keys(structuredQuery)) {
      if (isForbiddenKey(key)) continue;
      const val = structuredQuery[key];
      if (typeof val === "string") {
        registerParam(key, "string", val);
      } else if (typeof val === "number" && Number.isFinite(val)) {
        registerParam(key, Number.isInteger(val) ? "integer" : "number", String(val));
      } else if (typeof val === "boolean") {
        registerParam(key, "boolean", String(val));
      }
    }
  }

  if (required.length === 0) return undefined;
  return {
    type: "object",
    properties,
    required
  };
}

function tryParseJsonPayload(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return { ok: true, value: parsed };
      }
    } catch {
      return { ok: false };
    }
  }
  return { ok: false };
}

function extractHttpInvariantSchemas(
  inv: Invariant,
  invId: string,
  usedNames: Set<string>,
  warnings: string[]
): CompiledSchemaEntry[] {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};

  const method =
    typeof input.method === "string" && input.method.trim()
      ? sanitizeSingleLineText(input.method, 16).toUpperCase()
      : "GET";
  const rawPath =
    typeof input.path === "string"
      ? input.path
      : typeof input.urlPath === "string"
        ? input.urlPath
        : undefined;
  const { pathname, inlineQuery } = parsePathAndInlineQuery(rawPath);
  const routeWords = [method.toLowerCase(), ...splitToAsciiWords(pathname)];
  const baseWords = deriveBaseWordsFromInvariant(inv, routeWords);
  const descPrefix =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description, 160)
      : `${method} ${sanitizeSingleLineText(pathname, 120)}`;

  const entries: CompiledSchemaEntry[] = [];

  // 1. Query parameters schema
  const querySchema =
    isRecord(input.querySchema)
      ? sanitizeSchemaNode(input.querySchema, 0, new Set<object>(), warnings)
      : buildQuerySchema(inlineQuery, input.query);
  if (querySchema) {
    entries.push({
      name: allocateSchemaName(baseWords, "Query", usedNames),
      invariantId: invId,
      kind: "http-query",
      description: `${descPrefix} (query parameters)`,
      schema: querySchema,
      rootSchema: querySchema
    });
  }

  // 2. Request body schema
  let requestSchema: JsonSchema | undefined;
  if (isRecord(input.requestSchema)) {
    requestSchema = sanitizeSchemaNode(input.requestSchema, 0, new Set<object>(), warnings);
  } else {
    const rawBody = input.body !== undefined ? input.body : input.jsonBody;
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof rawBody === "string") {
        const parsed = tryParseJsonPayload(rawBody);
        if (parsed.ok) {
          requestSchema = inferSchemaFromValue(sanitizeJsonValue(parsed.value));
        }
      } else if (typeof rawBody === "object") {
        requestSchema = inferSchemaFromValue(sanitizeJsonValue(rawBody));
      }
    }
  }
  if (requestSchema) {
    entries.push({
      name: allocateSchemaName(baseWords, "Request", usedNames),
      invariantId: invId,
      kind: "http-request",
      description: `${descPrefix} (request body)`,
      schema: requestSchema,
      rootSchema: requestSchema
    });
  }

  // 3. Expected response schema
  let responseSchema: JsonSchema | undefined;
  if (isRecord(expected.jsonSchema)) {
    responseSchema = sanitizeSchemaNode(expected.jsonSchema, 0, new Set<object>(), warnings);
  } else if (expected.jsonSubset !== undefined) {
    responseSchema = inferSchemaFromValue(sanitizeJsonValue(expected.jsonSubset));
  } else if (typeof expected.bodyExact === "string") {
    const parsed = tryParseJsonPayload(expected.bodyExact);
    if (parsed.ok) {
      responseSchema = inferSchemaFromValue(sanitizeJsonValue(parsed.value));
    }
  }
  if (responseSchema) {
    entries.push({
      name: allocateSchemaName(baseWords, "Response", usedNames),
      invariantId: invId,
      kind: "http-response",
      description: `${descPrefix} (response body)`,
      schema: responseSchema,
      rootSchema: responseSchema
    });
  }

  return entries;
}

function extractCliInvariantSchemas(
  inv: Invariant,
  invId: string,
  usedNames: Set<string>,
  warnings: string[]
): CompiledSchemaEntry[] {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};

  const argWords = Array.isArray(input.args)
    ? splitToAsciiWords(
        input.args
          .filter((a): a is string => typeof a === "string" && !isSecretFieldName(a) && !isAuthSchemeValue(a))
          .slice(0, 3)
          .join(" ")
      )
    : [];
  const baseWords = deriveBaseWordsFromInvariant(inv, argWords.length > 0 ? ["cli", ...argWords] : ["cli", "command"]);
  const descPrefix =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description, 160)
      : `CLI ${invId}`;

  const entries: CompiledSchemaEntry[] = [];

  // 1. Stdin JSON schema
  let stdinSchema: JsonSchema | undefined;
  if (isRecord(input.stdinSchema)) {
    stdinSchema = sanitizeSchemaNode(input.stdinSchema, 0, new Set<object>(), warnings);
  } else if (typeof input.stdin === "string") {
    const parsed = tryParseJsonPayload(input.stdin);
    if (parsed.ok) {
      stdinSchema = inferSchemaFromValue(sanitizeJsonValue(parsed.value));
    }
  }
  if (stdinSchema) {
    entries.push({
      name: allocateSchemaName(baseWords, "Stdin", usedNames),
      invariantId: invId,
      kind: "cli-stdin",
      description: `${descPrefix} (stdin JSON)`,
      schema: stdinSchema,
      rootSchema: stdinSchema
    });
  }

  // 2. Stdout JSON schema
  let stdoutSchema: JsonSchema | undefined;
  if (isRecord(expected.jsonSchema)) {
    stdoutSchema = sanitizeSchemaNode(expected.jsonSchema, 0, new Set<object>(), warnings);
  } else if (expected.jsonSubset !== undefined) {
    stdoutSchema = inferSchemaFromValue(sanitizeJsonValue(expected.jsonSubset));
  } else {
    const rawStdout =
      typeof expected.stdoutExact === "string"
        ? expected.stdoutExact
        : typeof expected.goldenStdout === "string"
          ? expected.goldenStdout
          : undefined;
    if (rawStdout !== undefined) {
      const parsed = tryParseJsonPayload(rawStdout);
      if (parsed.ok) {
        stdoutSchema = inferSchemaFromValue(sanitizeJsonValue(parsed.value));
      }
    }
  }
  if (stdoutSchema) {
    entries.push({
      name: allocateSchemaName(baseWords, "Stdout", usedNames),
      invariantId: invId,
      kind: "cli-stdout",
      description: `${descPrefix} (stdout JSON)`,
      schema: stdoutSchema,
      rootSchema: stdoutSchema
    });
  }

  return entries;
}

// ============================================================================
// Shared Schema Merging & Dereferencing Helpers
// ============================================================================

function mergeAllOfObjectBranches(
  branches: readonly JsonSchema[],
  rootSchema: JsonSchema | undefined,
  depth = 0,
  seenRefs = new Set<string>()
): { merged: JsonSchema; allObjects: boolean } {
  const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
  const required = new Set<string>();
  let allObjects = branches.length > 0;
  let hasAnyProps = false;

  for (const rawBranch of branches) {
    let branch = rawBranch;
    if (typeof rawBranch.$ref === "string" && depth < MAX_SCHEMA_DEPTH && !seenRefs.has(rawBranch.$ref)) {
      const resolved = resolveLocalRef(rootSchema, rawBranch.$ref);
      if (resolved) branch = resolved;
    }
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
        if (isForbiddenKey(k) || isSecretFieldName(k)) continue;
        properties[k] = branch.properties[k];
        hasAnyProps = true;
      }
    }
    if (Array.isArray(branch.required)) {
      for (const reqKey of branch.required) {
        if (typeof reqKey === "string" && !isForbiddenKey(reqKey) && !isSecretFieldName(reqKey)) {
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

function effectiveSchemaType(schema: JsonSchema): string | undefined {
  if (typeof schema.type === "string") return schema.type;
  if (isRecord(schema.properties) || schema.additionalProperties !== undefined) return "object";
  if (schema.items !== undefined || Array.isArray(schema.prefixItems)) return "array";
  return undefined;
}

// ============================================================================
// 1. JSON Schema Draft 2020-12 Emitter
// ============================================================================

function toPlainJsonObject(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_SCHEMA_DEPTH + 4 || seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toPlainJsonObject(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      out[key] = toPlainJsonObject((value as Record<string, unknown>)[key], depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function materializeJsonSchema(
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  strict: boolean,
  depth = 0,
  seen = new Set<object>(),
  seenRefs = new Set<string>()
): Record<string, unknown> {
  if (!schema || !isRecord(schema)) return {};
  if (depth >= MAX_SCHEMA_DEPTH) return {};
  if (seen.has(schema)) return {};

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      if (seenRefs.has(schema.$ref)) return {};
      const resolved = resolveLocalRef(rootSchema, schema.$ref);
      if (!resolved) return {};
      seenRefs.add(schema.$ref);
      try {
        return materializeJsonSchema(resolved, rootSchema, strict, depth + 1, seen, seenRefs);
      } finally {
        seenRefs.delete(schema.$ref);
      }
    }

    // Merge pure-object allOf branches so strict `additionalProperties: false` works seamlessly with validateJsonSchema().
    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema, depth, seenRefs);
      if (allObjects) {
        const mergedWithMeta: JsonSchema = {
          ...merged,
          ...(schema.nullable ? { nullable: true } : {}),
          ...(typeof schema.description === "string" ? { description: schema.description } : {})
        };
        return materializeJsonSchema(mergedWithMeta, rootSchema, strict, depth + 1, seen, seenRefs);
      }
    }

    const out: Record<string, unknown> = {};
    if (schema.type !== undefined) out.type = schema.type;
    if (schema.nullable === true) out.nullable = true;
    if (typeof schema.title === "string") out.title = schema.title;
    if (typeof schema.description === "string") out.description = schema.description;
    if (typeof schema.format === "string") out.format = schema.format;
    if (schema.const !== undefined) out.const = toPlainJsonObject(schema.const);
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      out.enum = schema.enum.map((item) => toPlainJsonObject(item));
    }

    if (typeof schema.minLength === "number") out.minLength = schema.minLength;
    if (typeof schema.maxLength === "number") out.maxLength = schema.maxLength;
    if (typeof schema.pattern === "string") out.pattern = schema.pattern;
    if (typeof schema.minimum === "number") out.minimum = schema.minimum;
    if (typeof schema.maximum === "number") out.maximum = schema.maximum;
    if (typeof schema.exclusiveMinimum === "number") out.exclusiveMinimum = schema.exclusiveMinimum;
    if (typeof schema.exclusiveMaximum === "number") out.exclusiveMaximum = schema.exclusiveMaximum;
    if (typeof schema.multipleOf === "number") out.multipleOf = schema.multipleOf;
    if (typeof schema.minItems === "number") out.minItems = schema.minItems;
    if (typeof schema.maxItems === "number") out.maxItems = schema.maxItems;
    if (typeof schema.uniqueItems === "boolean") out.uniqueItems = schema.uniqueItems;
    if (typeof schema.minProperties === "number") out.minProperties = schema.minProperties;
    if (typeof schema.maxProperties === "number") out.maxProperties = schema.maxProperties;

    if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
      out.prefixItems = (schema.prefixItems as JsonSchema[]).map((item) =>
        materializeJsonSchema(item, rootSchema, strict, depth + 1, seen, seenRefs)
      );
    }
    if (Array.isArray(schema.items)) {
      out.items = schema.items.map((item) =>
        materializeJsonSchema(item, rootSchema, strict, depth + 1, seen, seenRefs)
      );
    } else if (isRecord(schema.items)) {
      out.items = materializeJsonSchema(schema.items, rootSchema, strict, depth + 1, seen, seenRefs);
    }

    const effType = effectiveSchemaType(schema);
    if (isRecord(schema.properties)) {
      const propsOut: Record<string, unknown> = {};
      for (const k of Object.keys(schema.properties)) {
        if (isForbiddenKey(k) || isSecretFieldName(k)) continue;
        propsOut[k] = materializeJsonSchema(schema.properties[k], rootSchema, strict, depth + 1, seen, seenRefs);
      }
      out.properties = propsOut;
      if (out.type === undefined) out.type = "object";
    }
    if (Array.isArray(schema.required) && schema.required.length > 0) {
      const propsRecord = isRecord(out.properties) ? out.properties : undefined;
      const reqs = schema.required.filter(
        (k) =>
          typeof k === "string" &&
          !isForbiddenKey(k) &&
          !isSecretFieldName(k) &&
          (!propsRecord || hasOwn(propsRecord, k))
      );
      if (reqs.length > 0) out.required = reqs;
    }

    if (effType === "object" || isRecord(out.properties)) {
      if (strict) {
        out.additionalProperties = false;
      } else if (typeof schema.additionalProperties === "boolean") {
        out.additionalProperties = schema.additionalProperties;
      } else if (isRecord(schema.additionalProperties)) {
        out.additionalProperties = materializeJsonSchema(
          schema.additionalProperties,
          rootSchema,
          strict,
          depth + 1,
          seen,
          seenRefs
        );
      }
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      out.allOf = schema.allOf.map((branch) =>
        materializeJsonSchema(branch, rootSchema, strict, depth + 1, seen, seenRefs)
      );
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      out.anyOf = schema.anyOf.map((branch) =>
        materializeJsonSchema(branch, rootSchema, strict, depth + 1, seen, seenRefs)
      );
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      out.oneOf = schema.oneOf.map((branch) =>
        materializeJsonSchema(branch, rootSchema, strict, depth + 1, seen, seenRefs)
      );
    }
    if (isRecord(schema.not)) {
      out.not = materializeJsonSchema(schema.not, rootSchema, strict, depth + 1, seen, seenRefs);
    }

    return out;
  } finally {
    seen.delete(schema);
  }
}

function emitJsonSchemaBundle(
  entries: readonly CompiledSchemaEntry[],
  title: string,
  strict: boolean
): string {
  const defs: Record<string, Record<string, unknown>> = {};
  for (const entry of entries) {
    const materialized = materializeJsonSchema(entry.schema, entry.rootSchema, strict);
    if (!hasOwn(materialized, "description") && entry.description) {
      materialized.description = entry.description;
    }
    defs[entry.name] = materialized;
  }

  const bundle: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title,
    description: "Generated by vibecode-anything contract schema exporter",
    $defs: defs
  };

  return `${JSON.stringify(bundle, null, 2)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")}\n`;
}

// ============================================================================
// 2. Zod Schema Emitter
// ============================================================================

function renderTsLiteral(value: unknown): string | null {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "string") return tsString(value);
  return null;
}

function literalValueToZod(value: unknown, depth = 0): string {
  if (depth >= MAX_SCHEMA_DEPTH) return "z.unknown()";
  const prim = renderTsLiteral(value);
  if (prim !== null) return `z.literal(${prim})`;
  if (Array.isArray(value)) {
    if (value.length === 0) return "z.tuple([])";
    return `z.tuple([${value.slice(0, MAX_TUPLE_ITEMS).map((v) => literalValueToZod(v, depth + 1)).join(", ")}])`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((k) => !isForbiddenKey(k) && !isSecretFieldName(k));
    if (keys.length === 0) return "z.object({}).strict()";
    const fields = keys.map((k) => `${formatTsPropKey(k)}: ${literalValueToZod(value[k], depth + 1)}`);
    return `z.object({ ${fields.join(", ")} }).strict()`;
  }
  return "z.unknown()";
}

function schemaToZod(
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  strict: boolean,
  depth = 0,
  seen = new Set<object>(),
  seenRefs = new Set<string>(),
  indent = 0
): string {
  if (!schema || !isRecord(schema)) return "z.unknown()";
  if (depth >= MAX_SCHEMA_DEPTH) return "z.unknown()";
  if (seen.has(schema)) return "z.unknown()";

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      if (seenRefs.has(schema.$ref)) return "z.unknown()";
      const resolved = resolveLocalRef(rootSchema, schema.$ref);
      if (!resolved) return "z.unknown()";
      seenRefs.add(schema.$ref);
      try {
        return schemaToZod(resolved, rootSchema, strict, depth + 1, seen, seenRefs, indent);
      } finally {
        seenRefs.delete(schema.$ref);
      }
    }

    if (schema.const !== undefined) {
      const expr = literalValueToZod(schema.const, depth + 1);
      return schema.nullable && schema.const !== null ? `${expr}.nullable()` : expr;
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const allStrings = schema.enum.every((item): item is string => typeof item === "string");
      if (allStrings) {
        const uniqueStrings = [...new Set(schema.enum as string[])];
        const expr = `z.enum([${uniqueStrings.map(tsString).join(", ")}])`;
        return schema.nullable ? `${expr}.nullable()` : expr;
      }
      const members = [
        ...new Set(schema.enum.map((item) => literalValueToZod(item, depth + 1)))
      ];
      const hasNull = schema.enum.includes(null);
      let expr: string;
      if (members.length === 1) {
        expr = members[0];
      } else {
        expr = `z.union([${members.join(", ")}])`;
      }
      return schema.nullable && !hasNull ? `${expr}.nullable()` : expr;
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const branches = schema.oneOf.map((b) =>
        schemaToZod(b, rootSchema, strict, depth + 1, seen, seenRefs, indent)
      );
      const expr = branches.length === 1 ? branches[0] : `z.union([${branches.join(", ")}])`;
      return schema.nullable ? `${expr}.nullable()` : expr;
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const branches = schema.anyOf.map((b) =>
        schemaToZod(b, rootSchema, strict, depth + 1, seen, seenRefs, indent)
      );
      const expr = branches.length === 1 ? branches[0] : `z.union([${branches.join(", ")}])`;
      return schema.nullable ? `${expr}.nullable()` : expr;
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema, depth, seenRefs);
      if (allObjects) {
        const expr = schemaToZod(merged, rootSchema, strict, depth + 1, seen, seenRefs, indent);
        return schema.nullable ? `${expr}.nullable()` : expr;
      }
      const branches = schema.allOf.map((b) =>
        schemaToZod(b, rootSchema, strict, depth + 1, seen, seenRefs, indent)
      );
      const expr = branches.reduce((acc, cur) => `${acc}.and(${cur})`);
      return schema.nullable ? `${expr}.nullable()` : expr;
    }

    if (Array.isArray(schema.type) && schema.type.length > 0) {
      const hasNull = schema.type.includes("null");
      const nonNull = schema.type.filter((t) => t !== "null");
      if (nonNull.length === 0) return "z.null()";
      const parts = nonNull.map((singleType) =>
        schemaToZod(
          { ...schema, type: singleType, nullable: false },
          rootSchema,
          strict,
          depth + 1,
          seen,
          seenRefs,
          indent
        )
      );
      const base = parts.length === 1 ? parts[0] : `z.union([${parts.join(", ")}])`;
      return hasNull || schema.nullable ? `${base}.nullable()` : base;
    }

    const effType = effectiveSchemaType(schema);
    let expr: string;

    if (effType === "string") {
      expr = "z.string()";
      if (schema.format === "email") expr += ".email()";
      else if (schema.format === "uuid") expr += ".uuid()";
      else if (schema.format === "uri" || schema.format === "url") expr += ".url()";
      else if (schema.format === "date-time") expr += ".datetime()";
      if (typeof schema.minLength === "number") expr += `.min(${schema.minLength})`;
      if (typeof schema.maxLength === "number") expr += `.max(${schema.maxLength})`;
      if (typeof schema.pattern === "string") {
        expr += `.regex(new RegExp(${tsString(schema.pattern)}))`;
      }
    } else if (effType === "integer" || effType === "number") {
      expr = "z.number()";
      if (effType === "integer") expr += ".int()";
      if (typeof schema.minimum === "number") expr += `.min(${schema.minimum})`;
      if (typeof schema.maximum === "number") expr += `.max(${schema.maximum})`;
      if (typeof schema.exclusiveMinimum === "number") expr += `.gt(${schema.exclusiveMinimum})`;
      if (typeof schema.exclusiveMaximum === "number") expr += `.lt(${schema.exclusiveMaximum})`;
      if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
        expr += `.multipleOf(${schema.multipleOf})`;
      }
    } else if (effType === "boolean") {
      expr = "z.boolean()";
    } else if (effType === "null") {
      return "z.null()";
    } else if (effType === "array") {
      const tupleItems = Array.isArray(schema.prefixItems)
        ? (schema.prefixItems as JsonSchema[])
        : Array.isArray(schema.items)
          ? schema.items
          : undefined;
      if (tupleItems && tupleItems.length > 0) {
        const elems = tupleItems.map((item) =>
          schemaToZod(item, rootSchema, strict, depth + 1, seen, seenRefs, indent)
        );
        expr = `z.tuple([${elems.join(", ")}])`;
      } else {
        const elemExpr = isRecord(schema.items)
          ? schemaToZod(schema.items, rootSchema, strict, depth + 1, seen, seenRefs, indent)
          : "z.unknown()";
        expr = `z.array(${elemExpr})`;
        if (typeof schema.minItems === "number") expr += `.min(${schema.minItems})`;
        if (typeof schema.maxItems === "number") expr += `.max(${schema.maxItems})`;
      }
    } else if (effType === "object") {
      const props = isRecord(schema.properties) ? schema.properties : undefined;
      const propKeys = props
        ? Object.keys(props).filter((k) => !isForbiddenKey(k) && !isSecretFieldName(k))
        : [];
      if (propKeys.length === 0) {
        if (strict || schema.additionalProperties === false) {
          expr = "z.object({}).strict()";
        } else if (isRecord(schema.additionalProperties)) {
          const valExpr = schemaToZod(
            schema.additionalProperties,
            rootSchema,
            strict,
            depth + 1,
            seen,
            seenRefs,
            indent
          );
          expr = `z.record(z.string(), ${valExpr})`;
        } else {
          expr = "z.record(z.string(), z.unknown())";
        }
      } else {
        const reqSet = new Set<string>(
          Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []
        );
        const pad = " ".repeat(indent + 2);
        const closePad = " ".repeat(indent);
        const lines: string[] = ["z.object({"];
        for (const key of propKeys) {
          const propExpr = schemaToZod(props![key], rootSchema, strict, depth + 1, seen, seenRefs, indent + 2);
          const withOpt = reqSet.has(key) ? propExpr : `${propExpr}.optional()`;
          lines.push(`${pad}${formatTsPropKey(key)}: ${withOpt},`);
        }
        lines.push(`${closePad}})`);
        expr = lines.join("\n");
        if (strict || schema.additionalProperties === false) {
          expr += ".strict()";
        } else if (isRecord(schema.additionalProperties)) {
          const catchallExpr = schemaToZod(
            schema.additionalProperties,
            rootSchema,
            strict,
            depth + 1,
            seen,
            seenRefs,
            indent
          );
          expr += `.catchall(${catchallExpr})`;
        }
      }
    } else {
      expr = "z.unknown()";
    }

    if (schema.nullable && expr !== "z.null()" && expr !== "z.unknown()") {
      return `${expr}.nullable()`;
    }
    return expr;
  } finally {
    seen.delete(schema);
  }
}

function emitZodBundle(
  entries: readonly CompiledSchemaEntry[],
  title: string,
  strict: boolean,
  skippedInvariants: ReadonlyArray<{ id: string; reason: string }>,
  includeSkippedComments: boolean
): string {
  const lines: string[] = [
    "// Generated by vibecode-anything -- Zod Schema Bundle",
    `// Title: ${sanitizeSingleLineText(title, 160)}`,
    `// Strict mode: ${strict ? "true" : "false"}`,
    "",
    "import { z } from \"zod\";",
    ""
  ];

  if (entries.length === 0) {
    lines.push("// No exportable HTTP or CLI JSON schemas were found in this contract.");
    lines.push("export {};");
  } else {
    for (const entry of entries) {
      const zodExpr = schemaToZod(entry.schema, entry.rootSchema, strict, 0, new Set<object>(), new Set<string>(), 0);
      lines.push(`// [${entry.kind}] ${sanitizeSingleLineText(entry.invariantId, 80)} -- ${sanitizeSingleLineText(entry.description, 160)}`);
      lines.push(`export const ${entry.name}Schema = ${zodExpr};`);
      lines.push(`export type ${entry.name} = z.infer<typeof ${entry.name}Schema>;`);
      lines.push("");
    }
  }

  if (includeSkippedComments && skippedInvariants.length > 0) {
    lines.push("// Skipped visible invariants:");
    for (const item of skippedInvariants) {
      lines.push(`// - ${sanitizeSingleLineText(item.id, 80)}: ${sanitizeSingleLineText(item.reason, 160)}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

// ============================================================================
// 3. Zero-Dependency TypeScript Types + Runtime Type Guards Emitter
// ============================================================================

function literalValueToTsType(value: unknown, depth = 0): string {
  if (depth >= MAX_SCHEMA_DEPTH) return "unknown";
  const prim = renderTsLiteral(value);
  if (prim !== null) return prim;
  if (Array.isArray(value)) {
    return `[${value.slice(0, MAX_TUPLE_ITEMS).map((v) => literalValueToTsType(v, depth + 1)).join(", ")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((k) => !isForbiddenKey(k) && !isSecretFieldName(k));
    if (keys.length === 0) return "Record<string, never>";
    const fields = keys.map((k) => `${formatTsPropKey(k)}: ${literalValueToTsType(value[k], depth + 1)}`);
    return `{ ${fields.join("; ")} }`;
  }
  return "unknown";
}

function schemaToTsType(
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  strict: boolean,
  depth = 0,
  seen = new Set<object>(),
  seenRefs = new Set<string>(),
  indent = 0
): string {
  if (!schema || !isRecord(schema)) return "unknown";
  if (depth >= MAX_SCHEMA_DEPTH) return "unknown";
  if (seen.has(schema)) return "unknown";

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      if (seenRefs.has(schema.$ref)) return "unknown";
      const resolved = resolveLocalRef(rootSchema, schema.$ref);
      if (!resolved) return "unknown";
      seenRefs.add(schema.$ref);
      try {
        return schemaToTsType(resolved, rootSchema, strict, depth + 1, seen, seenRefs, indent);
      } finally {
        seenRefs.delete(schema.$ref);
      }
    }

    if (schema.const !== undefined) {
      const lit = literalValueToTsType(schema.const, depth + 1);
      return schema.nullable && schema.const !== null ? `(${lit}) | null` : lit;
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const parts = [...new Set(schema.enum.map((item) => literalValueToTsType(item, depth + 1)))];
      const joined = parts.join(" | ");
      return schema.nullable && !parts.includes("null") ? `${joined} | null` : joined;
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const parts = [
        ...new Set(
          schema.oneOf.map((b) => {
            const t = schemaToTsType(b, rootSchema, strict, depth + 1, seen, seenRefs, indent);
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
          schema.anyOf.map((b) => {
            const t = schemaToTsType(b, rootSchema, strict, depth + 1, seen, seenRefs, indent);
            return t.includes(" & ") ? `(${t})` : t;
          })
        )
      ];
      const joined = parts.join(" | ");
      return schema.nullable && !parts.includes("null") ? `(${joined}) | null` : joined;
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema, depth, seenRefs);
      if (allObjects) {
        const mergedType = schemaToTsType(merged, rootSchema, strict, depth + 1, seen, seenRefs, indent);
        return schema.nullable ? `(${mergedType}) | null` : mergedType;
      }
      const parts = [
        ...new Set(
          schema.allOf.map((b) => {
            const t = schemaToTsType(b, rootSchema, strict, depth + 1, seen, seenRefs, indent);
            return t.includes(" | ") ? `(${t})` : t;
          })
        )
      ];
      const joined = parts.join(" & ");
      return schema.nullable ? `(${joined}) | null` : joined;
    }

    if (Array.isArray(schema.type) && schema.type.length > 0) {
      const parts = [
        ...new Set(
          schema.type.map((singleType) =>
            schemaToTsType(
              { ...schema, type: singleType, nullable: false },
              rootSchema,
              strict,
              depth + 1,
              seen,
              seenRefs,
              indent
            )
          )
        )
      ];
      const joined = parts.join(" | ");
      return schema.nullable && !parts.includes("null") ? `${joined} | null` : joined;
    }

    const effType = effectiveSchemaType(schema);
    let result: string;
    if (effType === "string") {
      result = "string";
    } else if (effType === "number" || effType === "integer") {
      result = "number";
    } else if (effType === "boolean") {
      result = "boolean";
    } else if (effType === "null") {
      return "null";
    } else if (effType === "array") {
      const tupleItems = Array.isArray(schema.prefixItems)
        ? (schema.prefixItems as JsonSchema[])
        : Array.isArray(schema.items)
          ? schema.items
          : undefined;
      if (tupleItems && tupleItems.length > 0) {
        const elems = tupleItems.map((item) =>
          schemaToTsType(item, rootSchema, strict, depth + 1, seen, seenRefs, indent)
        );
        result = `[${elems.join(", ")}]`;
      } else if (isRecord(schema.items)) {
        const elemType = schemaToTsType(schema.items, rootSchema, strict, depth + 1, seen, seenRefs, indent);
        result =
          elemType.includes(" | ") || elemType.includes(" & ") || elemType.includes("\n")
            ? `Array<${elemType}>`
            : `${elemType}[]`;
      } else {
        result = "unknown[]";
      }
    } else if (effType === "object") {
      const props = isRecord(schema.properties) ? schema.properties : undefined;
      const propKeys = props
        ? Object.keys(props).filter((k) => !isForbiddenKey(k) && !isSecretFieldName(k))
        : [];
      if (propKeys.length === 0) {
        if (strict || schema.additionalProperties === false) {
          result = "Record<string, never>";
        } else if (isRecord(schema.additionalProperties)) {
          const valType = schemaToTsType(
            schema.additionalProperties,
            rootSchema,
            strict,
            depth + 1,
            seen,
            seenRefs,
            indent
          );
          result = `Record<string, ${valType}>`;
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
          const opt = reqSet.has(key) ? "" : "?";
          const fieldType = schemaToTsType(props![key], rootSchema, strict, depth + 1, seen, seenRefs, indent + 2);
          lines.push(`${pad}${formatTsPropKey(key)}${opt}: ${fieldType};`);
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

function emitTsInterfaceLines(
  name: string,
  schema: JsonSchema,
  rootSchema: JsonSchema,
  strict: boolean
): string[] {
  let target = schema;
  if (typeof schema.$ref === "string") {
    const resolved = resolveLocalRef(rootSchema, schema.$ref);
    if (resolved) target = resolved;
  }
  if (Array.isArray(target.allOf) && target.allOf.length > 0) {
    const { allObjects, merged } = mergeAllOfObjectBranches(target.allOf, rootSchema);
    if (allObjects) target = merged;
  }

  const canBeInterface =
    !schema.nullable &&
    !target.nullable &&
    !Array.isArray(target.oneOf) &&
    !Array.isArray(target.anyOf) &&
    !Array.isArray(target.enum) &&
    target.const === undefined &&
    effectiveSchemaType(target) === "object" &&
    isRecord(target.properties);

  if (canBeInterface) {
    const propKeys = Object.keys(target.properties!).filter((k) => !isForbiddenKey(k) && !isSecretFieldName(k));
    if (propKeys.length > 0) {
      const reqSet = new Set<string>(
        Array.isArray(target.required) ? target.required.filter((r): r is string => typeof r === "string") : []
      );
      const lines = [`export interface ${name} {`];
      for (const key of propKeys) {
        const opt = reqSet.has(key) ? "" : "?";
        const fieldType = schemaToTsType(
          target.properties![key],
          rootSchema,
          strict,
          1,
          new Set<object>(),
          new Set<string>(),
          2
        );
        lines.push(`  ${formatTsPropKey(key)}${opt}: ${fieldType};`);
      }
      lines.push("}");
      return lines;
    }
  }

  const typeExpr = schemaToTsType(schema, rootSchema, strict, 0, new Set<object>(), new Set<string>(), 0);
  return [`export type ${name} = ${typeExpr};`];
}

function schemaToGuardExpr(
  varExpr: string,
  schema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  strict: boolean,
  usage: GuardHelperUsage,
  depth = 0,
  seen = new Set<object>(),
  seenRefs = new Set<string>()
): string {
  if (!schema || !isRecord(schema)) return "true";
  if (depth >= MAX_SCHEMA_DEPTH) return "true";
  if (seen.has(schema)) return "true";

  seen.add(schema);
  try {
    if (typeof schema.$ref === "string") {
      if (seenRefs.has(schema.$ref)) return "true";
      const resolved = resolveLocalRef(rootSchema, schema.$ref);
      if (!resolved) return "true";
      seenRefs.add(schema.$ref);
      try {
        return schemaToGuardExpr(varExpr, resolved, rootSchema, strict, usage, depth + 1, seen, seenRefs);
      } finally {
        seenRefs.delete(schema.$ref);
      }
    }

    const wrapNullable = (innerExpr: string): string =>
      schema.nullable === true ? `(${varExpr} === null || (${innerExpr}))` : innerExpr;

    if (schema.const !== undefined) {
      const prim = renderTsLiteral(schema.const);
      if (prim !== null) {
        return wrapNullable(`${varExpr} === ${prim}`);
      }
      usage.deepEqual = true;
      const serialized = tsString(JSON.stringify(toPlainJsonObject(schema.const)));
      return wrapNullable(`__deepEqual(${varExpr}, JSON.parse(${serialized}))`);
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const checks = schema.enum.map((item) => {
        const prim = renderTsLiteral(item);
        if (prim !== null) return `${varExpr} === ${prim}`;
        usage.deepEqual = true;
        const serialized = tsString(JSON.stringify(toPlainJsonObject(item)));
        return `__deepEqual(${varExpr}, JSON.parse(${serialized}))`;
      });
      return wrapNullable(`(${checks.join(" || ")})`);
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const v = `v${depth}`;
      const branches = schema.oneOf.map((b) =>
        `(${schemaToGuardExpr(v, b, rootSchema, strict, usage, depth + 1, seen, seenRefs)} ? 1 : 0)`
      );
      return wrapNullable(`((${v}: unknown): boolean => (${branches.join(" + ")}) === 1)(${varExpr})`);
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const v = `v${depth}`;
      const branches = schema.anyOf.map((b) =>
        `(${schemaToGuardExpr(v, b, rootSchema, strict, usage, depth + 1, seen, seenRefs)})`
      );
      return wrapNullable(`((${v}: unknown): boolean => ${branches.join(" || ")})(${varExpr})`);
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allObjects, merged } = mergeAllOfObjectBranches(schema.allOf, rootSchema, depth, seenRefs);
      if (allObjects) {
        return wrapNullable(
          schemaToGuardExpr(varExpr, merged, rootSchema, strict, usage, depth + 1, seen, seenRefs)
        );
      }
      const v = `v${depth}`;
      const branches = schema.allOf.map((b) =>
        `(${schemaToGuardExpr(v, b, rootSchema, strict, usage, depth + 1, seen, seenRefs)})`
      );
      return wrapNullable(`((${v}: unknown): boolean => ${branches.join(" && ")})(${varExpr})`);
    }

    if (Array.isArray(schema.type) && schema.type.length > 0) {
      const v = `v${depth}`;
      const checks = schema.type.map((singleType) =>
        `(${schemaToGuardExpr(v, { ...schema, type: singleType, nullable: false }, rootSchema, strict, usage, depth + 1, seen, seenRefs)})`
      );
      return wrapNullable(`((${v}: unknown): boolean => ${checks.join(" || ")})(${varExpr})`);
    }

    const effType = effectiveSchemaType(schema);
    const notClause = isRecord(schema.not)
      ? schemaToGuardExpr(varExpr, schema.not, rootSchema, strict, usage, depth + 1, seen, seenRefs)
      : undefined;

    let expr: string;
    if (effType === "null") {
      expr = `${varExpr} === null`;
    } else if (effType === "boolean") {
      expr = `typeof ${varExpr} === "boolean"`;
    } else if (effType === "string") {
      const checks: string[] = [];
      const sv = `s${depth}`;
      if (typeof schema.minLength === "number") checks.push(`${sv}.length >= ${schema.minLength}`);
      if (typeof schema.maxLength === "number") checks.push(`${sv}.length <= ${schema.maxLength}`);
      if (typeof schema.pattern === "string") {
        checks.push(`new RegExp(${tsString(schema.pattern)}).test(${sv})`);
      }
      if (typeof schema.format === "string" && ["email", "uuid", "date", "date-time", "uri", "ipv4"].includes(schema.format)) {
        usage.formatCheck = true;
        checks.push(`__checkFormat(${sv}, ${tsString(schema.format)})`);
      }
      expr =
        checks.length === 0
          ? `typeof ${varExpr} === "string"`
          : `((${sv}: unknown): boolean => typeof ${sv} === "string" && ${checks.join(" && ")})(${varExpr})`;
    } else if (effType === "integer" || effType === "number") {
      const nv = `n${depth}`;
      const checks: string[] = [
        effType === "integer" ? `Number.isInteger(${nv})` : `Number.isFinite(${nv})`
      ];
      if (typeof schema.minimum === "number") checks.push(`${nv} >= ${schema.minimum}`);
      if (typeof schema.maximum === "number") checks.push(`${nv} <= ${schema.maximum}`);
      if (typeof schema.exclusiveMinimum === "number") checks.push(`${nv} > ${schema.exclusiveMinimum}`);
      if (typeof schema.exclusiveMaximum === "number") checks.push(`${nv} < ${schema.exclusiveMaximum}`);
      if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
        checks.push(`Math.abs(${nv} / ${schema.multipleOf} - Math.round(${nv} / ${schema.multipleOf})) <= 1e-9`);
      }
      expr = `((${nv}: unknown): boolean => typeof ${nv} === "number" && ${checks.join(" && ")})(${varExpr})`;
    } else if (effType === "array") {
      const v = `a${depth}`;
      const stmts: string[] = [`if (!Array.isArray(${v})) return false;`];
      if (typeof schema.minItems === "number") stmts.push(`if (${v}.length < ${schema.minItems}) return false;`);
      if (typeof schema.maxItems === "number") stmts.push(`if (${v}.length > ${schema.maxItems}) return false;`);
      if (schema.uniqueItems === true) {
        usage.uniqueItems = true;
        stmts.push(`if (!__hasUniqueItems(${v})) return false;`);
      }
      const tupleItems = Array.isArray(schema.prefixItems)
        ? (schema.prefixItems as JsonSchema[])
        : Array.isArray(schema.items)
          ? schema.items
          : undefined;
      if (tupleItems && tupleItems.length > 0) {
        stmts.push(`if (${v}.length !== ${tupleItems.length}) return false;`);
        for (let i = 0; i < tupleItems.length; i++) {
          const elemCheck = schemaToGuardExpr(`${v}[${i}]`, tupleItems[i], rootSchema, strict, usage, depth + 1, seen, seenRefs);
          if (elemCheck !== "true") {
            stmts.push(`if (!(${elemCheck})) return false;`);
          }
        }
      } else if (isRecord(schema.items)) {
        const itemVar = `i${depth}`;
        const elemCheck = schemaToGuardExpr(itemVar, schema.items, rootSchema, strict, usage, depth + 1, seen, seenRefs);
        if (elemCheck !== "true") {
          stmts.push(`for (const ${itemVar} of ${v}) { if (!(${elemCheck})) return false; }`);
        }
      }
      stmts.push("return true;");
      expr = `((${v}: unknown): boolean => { ${stmts.join(" ")} })(${varExpr})`;
    } else if (effType === "object") {
      usage.isSafeRecord = true;
      const v = `o${depth}`;
      const stmts: string[] = [`if (!__isSafeRecord(${v})) return false;`];
      if (typeof schema.minProperties === "number") {
        stmts.push(`if (Object.keys(${v}).length < ${schema.minProperties}) return false;`);
      }
      if (typeof schema.maxProperties === "number") {
        stmts.push(`if (Object.keys(${v}).length > ${schema.maxProperties}) return false;`);
      }

      const props = isRecord(schema.properties) ? schema.properties : undefined;
      const propKeys = props
        ? Object.keys(props).filter((k) => !isForbiddenKey(k) && !isSecretFieldName(k))
        : [];
      const reqSet = new Set<string>(
        Array.isArray(schema.required)
          ? schema.required.filter((r): r is string => typeof r === "string" && !isForbiddenKey(r) && !isSecretFieldName(r))
          : []
      );

      if (strict || schema.additionalProperties === false) {
        if (propKeys.length === 0) {
          stmts.push(`if (Object.keys(${v}).length > 0) return false;`);
        } else {
          usage.hasOnlyAllowedKeys = true;
          const allowedLiteral = `[${propKeys.map(tsString).join(", ")}]`;
          stmts.push(`if (!__hasOnlyAllowedKeys(${v}, new Set<string>(${allowedLiteral}))) return false;`);
        }
      } else if (isRecord(schema.additionalProperties)) {
        const kVar = `k${depth}`;
        const addCheck = schemaToGuardExpr(
          `${v}[${kVar}]`,
          schema.additionalProperties,
          rootSchema,
          strict,
          usage,
          depth + 1,
          seen,
          seenRefs
        );
        if (addCheck !== "true") {
          const skipDecl =
            propKeys.length > 0
              ? `const __decl${depth} = new Set<string>([${propKeys.map(tsString).join(", ")}]); `
              : "";
          const skipCond = propKeys.length > 0 ? `if (__decl${depth}.has(${kVar})) continue; ` : "";
          stmts.push(`${skipDecl}for (const ${kVar} of Object.keys(${v})) { ${skipCond}if (!(${addCheck})) return false; }`);
        }
      }

      for (const key of propKeys) {
        usage.hasOwn = true;
        const keyLit = tsString(key);
        const propCheck = schemaToGuardExpr(
          `${v}[${keyLit}]`,
          props![key],
          rootSchema,
          strict,
          usage,
          depth + 1,
          seen,
          seenRefs
        );
        if (reqSet.has(key)) {
          stmts.push(`if (!__hasOwn(${v}, ${keyLit})) return false;`);
          if (propCheck !== "true") {
            stmts.push(`if (!(${propCheck})) return false;`);
          }
        } else if (propCheck !== "true") {
          stmts.push(`if (__hasOwn(${v}, ${keyLit}) && ${v}[${keyLit}] !== undefined && !(${propCheck})) return false;`);
        }
      }

      // Check any required keys not listed in properties
      for (const reqKey of reqSet) {
        if (!propKeys.includes(reqKey)) {
          usage.hasOwn = true;
          stmts.push(`if (!__hasOwn(${v}, ${tsString(reqKey)})) return false;`);
        }
      }

      stmts.push("return true;");
      expr = `((${v}: unknown): boolean => { ${stmts.join(" ")} })(${varExpr})`;
    } else {
      expr = "true";
    }

    if (notClause && notClause !== "true") {
      expr = `((${expr}) && !(${notClause}))`;
    }
    return wrapNullable(expr);
  } finally {
    seen.delete(schema);
  }
}

function buildRuntimeHelpers(usage: GuardHelperUsage): string[] {
  const lines: string[] = [];
  if (usage.isSafeRecord || usage.deepEqual || usage.uniqueItems) {
    lines.push("const __FORBIDDEN_KEYS = new Set<string>([\"__proto__\", \"constructor\", \"prototype\"]);");
    lines.push("");
  }
  if (usage.hasOwn) {
    lines.push("function __hasOwn(obj: Record<string, unknown>, key: string): boolean {");
    lines.push("  return Object.prototype.hasOwnProperty.call(obj, key);");
    lines.push("}");
    lines.push("");
  }
  if (usage.isSafeRecord) {
    lines.push("function __isSafeRecord(value: unknown): value is Record<string, unknown> {");
    lines.push("  if (value === null || typeof value !== \"object\" || Array.isArray(value)) {");
    lines.push("    return false;");
    lines.push("  }");
    lines.push("  for (const key of Object.getOwnPropertyNames(value)) {");
    lines.push("    if (__FORBIDDEN_KEYS.has(key)) {");
    lines.push("      return false;");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return true;");
    lines.push("}");
    lines.push("");
  }
  if (usage.hasOnlyAllowedKeys) {
    lines.push("function __hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {");
    lines.push("  for (const key of Object.keys(obj)) {");
    lines.push("    if (!allowed.has(key)) {");
    lines.push("      return false;");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return true;");
    lines.push("}");
    lines.push("");
  }
  if (usage.deepEqual || usage.uniqueItems) {
    lines.push("function __canonicalJson(value: unknown, depth = 0): string {");
    lines.push("  if (depth > 12) return \"null\";");
    lines.push("  if (value === null) return \"null\";");
    lines.push("  if (typeof value === \"boolean\" || typeof value === \"string\") return JSON.stringify(value);");
    lines.push("  if (typeof value === \"number\") return Number.isFinite(value) ? JSON.stringify(value) : \"null\";");
    lines.push("  if (Array.isArray(value)) return `[${value.map((v) => __canonicalJson(v, depth + 1)).join(\",\")}]`;");
    lines.push("  if (typeof value === \"object\") {");
    lines.push("    const rec = value as Record<string, unknown>;");
    lines.push("    for (const ownKey of Object.getOwnPropertyNames(rec)) {");
    lines.push("      if (__FORBIDDEN_KEYS.has(ownKey)) return \"__FORBIDDEN_OBJECT__\";");
    lines.push("    }");
    lines.push("    const keys = Object.keys(rec).sort();");
    lines.push("    return `{${keys.map((k) => `${JSON.stringify(k)}:${__canonicalJson(rec[k], depth + 1)}`).join(\",\")}}`;");
    lines.push("  }");
    lines.push("  return \"undefined\";");
    lines.push("}");
    lines.push("");
  }
  if (usage.deepEqual) {
    lines.push("function __deepEqual(a: unknown, b: unknown): boolean {");
    lines.push("  return __canonicalJson(a) === __canonicalJson(b);");
    lines.push("}");
    lines.push("");
  }
  if (usage.uniqueItems) {
    lines.push("function __hasUniqueItems(items: readonly unknown[]): boolean {");
    lines.push("  const seen = new Set<string>();");
    lines.push("  for (const item of items) {");
    lines.push("    const key = __canonicalJson(item);");
    lines.push("    if (seen.has(key)) return false;");
    lines.push("    seen.add(key);");
    lines.push("  }");
    lines.push("  return true;");
    lines.push("}");
    lines.push("");
  }
  if (usage.formatCheck) {
    lines.push("const __UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;");
    lines.push("const __EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;");
    lines.push("const __DATE_RE = /^\\d{4}-\\d{2}-\\d{2}$/;");
    lines.push("const __DATETIME_RE = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$/i;");
    lines.push("const __IPV4_RE = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/;");
    lines.push("");
    lines.push("function __checkFormat(value: string, format: string): boolean {");
    lines.push("  if (format === \"uuid\") return __UUID_RE.test(value);");
    lines.push("  if (format === \"email\") return __EMAIL_RE.test(value);");
    lines.push("  if (format === \"date\") return __DATE_RE.test(value) && !Number.isNaN(Date.parse(value));");
    lines.push("  if (format === \"date-time\") return __DATETIME_RE.test(value) && !Number.isNaN(Date.parse(value));");
    lines.push("  if (format === \"uri\") {");
    lines.push("    try { new URL(value); return true; } catch { return false; }");
    lines.push("  }");
    lines.push("  if (format === \"ipv4\") {");
    lines.push("    const m = __IPV4_RE.exec(value);");
    lines.push("    if (!m) return false;");
    lines.push("    for (let i = 1; i <= 4; i++) {");
    lines.push("      const part = m[i];");
    lines.push("      if (part.length > 1 && part.startsWith(\"0\")) return false;");
    lines.push("      const n = Number(part);");
    lines.push("      if (n < 0 || n > 255) return false;");
    lines.push("    }");
    lines.push("    return true;");
    lines.push("  }");
    lines.push("  return true;");
    lines.push("}");
    lines.push("");
  }
  return lines;
}

function emitTypeScriptBundle(
  entries: readonly CompiledSchemaEntry[],
  title: string,
  strict: boolean,
  skippedInvariants: ReadonlyArray<{ id: string; reason: string }>,
  includeSkippedComments: boolean
): string {
  const usage: GuardHelperUsage = {
    hasOwn: false,
    isSafeRecord: false,
    hasOnlyAllowedKeys: false,
    deepEqual: false,
    formatCheck: false,
    uniqueItems: false
  };

  const bodyLines: string[] = [];
  if (entries.length === 0) {
    bodyLines.push("// No exportable HTTP or CLI JSON schemas were found in this contract.");
    bodyLines.push("export {};");
  } else {
    for (const entry of entries) {
      bodyLines.push(`// [${entry.kind}] ${sanitizeSingleLineText(entry.invariantId, 80)} -- ${sanitizeSingleLineText(entry.description, 160)}`);
      bodyLines.push(...emitTsInterfaceLines(entry.name, entry.schema, entry.rootSchema, strict));
      bodyLines.push("");
      const guardExpr = schemaToGuardExpr(
        "value",
        entry.schema,
        entry.rootSchema,
        strict,
        usage,
        0,
        new Set<object>(),
        new Set<string>()
      );
      bodyLines.push(`export function is${entry.name}(value: unknown): value is ${entry.name} {`);
      bodyLines.push(`  return ${guardExpr};`);
      bodyLines.push("}");
      bodyLines.push("");
    }
  }

  const headerLines: string[] = [
    "// Generated by vibecode-anything -- TypeScript Types & Runtime Type Guards",
    `// Title: ${sanitizeSingleLineText(title, 160)}`,
    `// Strict mode: ${strict ? "true" : "false"}`,
    "// Zero external dependencies -- compatible with Node 24 native TypeScript and strict tsc.",
    ""
  ];

  const helperLines = buildRuntimeHelpers(usage);
  const allLines = [...headerLines, ...helperLines, ...bodyLines];

  if (includeSkippedComments && skippedInvariants.length > 0) {
    allLines.push("// Skipped visible invariants:");
    for (const item of skippedInvariants) {
      allLines.push(`// - ${sanitizeSingleLineText(item.id, 80)}: ${sanitizeSingleLineText(item.reason, 160)}`);
    }
    allLines.push("");
  }

  return `${allLines.join("\n").replace(/\n+$/, "")}\n`;
}

// ============================================================================
// Public API
// ============================================================================

function fileExtensionFor(format: SchemaExportFormat): string {
  return format === "json-schema" ? ".json" : ".ts";
}

export function exportContractSchemas(
  contract: ContractV02,
  options: ExportSchemaOptions = {}
): ExportSchemaResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportContractSchemas requires a valid contract object with an invariants array."
    );
  }

  const formatRaw = options.format ?? "zod";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported schema export format "${String(formatRaw)}". Supported formats: zod, json-schema, typescript.`
    );
  }
  const format = formatRaw as SchemaExportFormat;
  const strict = options.strict === true;
  const includeSkippedComments = options.includeSkippedComments !== false;

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()) ||
    "vibecode-contract-schemas";
  const title = sanitizeSingleLineText(rawTitle, 160) || "vibecode-contract-schemas";

  const entries: CompiledSchemaEntry[] = [];
  const skippedInvariants: Array<{ id: string; reason: string }> = [];
  const warnings: string[] = [];
  const usedNames = new Set<string>();

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;

    // 100% Holdout Invisibility: never emit holdout IDs, schemas, comments, counts, or warnings.
    if (inv.holdout === true) {
      continue;
    }

    const invId =
      typeof inv.id === "string" && inv.id.trim()
        ? sanitizeSingleLineText(inv.id.trim(), 80)
        : "unknown";

    if (inv.type === "http") {
      const extracted = extractHttpInvariantSchemas(inv, invId, usedNames, warnings);
      if (extracted.length === 0) {
        skippedInvariants.push({
          id: invId,
          reason: "HTTP invariant has no query, JSON request, or JSON response schema"
        });
      } else {
        entries.push(...extracted);
      }
      continue;
    }

    if (inv.type === "command") {
      const extracted = extractCliInvariantSchemas(inv, invId, usedNames, warnings);
      if (extracted.length === 0) {
        skippedInvariants.push({
          id: invId,
          reason: "CLI invariant has no JSON stdin or stdout schema"
        });
      } else {
        entries.push(...extracted);
      }
      continue;
    }

    const safeType = sanitizeSingleLineText(String(inv.type ?? "unknown"), 48) || "unknown";
    skippedInvariants.push({
      id: invId,
      reason: `Unsupported invariant type "${safeType}"`
    });
  }

  if (entries.length === 0) {
    warnings.push("No exportable HTTP or CLI JSON schemas were found in visible invariants.");
  }

  let content: string;
  if (format === "zod") {
    content = emitZodBundle(entries, title, strict, skippedInvariants, includeSkippedComments);
  } else if (format === "json-schema") {
    content = emitJsonSchemaBundle(entries, title, strict);
  } else {
    content = emitTypeScriptBundle(entries, title, strict, skippedInvariants, includeSkippedComments);
  }

  return {
    format,
    content,
    fileExtension: fileExtensionFor(format),
    schemaCount: entries.length,
    skippedInvariants,
    warnings
  };
}

/**
 * Compile and atomically write exported contract schemas to disk via temp file + rename.
 */
export function writeContractSchemas(
  contract: ContractV02,
  outPath: string,
  options: ExportSchemaOptions = {}
): ExportSchemaResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeContractSchemas requires a valid non-empty outPath without NUL bytes."
    );
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeContractSchemas outPath must point to a file, not a directory."
    );
  }

  const result = exportContractSchemas(contract, options);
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
 * Format a clean, sanitized terminal summary for a schema export result.
 */
export function formatPrettySchemaExport(
  result: ExportSchemaResult,
  outPath?: string,
  color = false
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[SCHEMA EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const formatLabel = style(sanitizeSingleLineText(result.format, 32), ANSI.bold, useColor);
  const extLabel = sanitizeSingleLineText(result.fileExtension, 16);
  lines.push(`${banner} ${formatLabel} (${extLabel})`);

  const effectiveOut =
    (typeof outPath === "string" && outPath.trim()) ||
    (typeof result.outPath === "string" && result.outPath.trim()) ||
    "";
  if (effectiveOut) {
    lines.push(`Output:          ${sanitizeSingleLineText(effectiveOut, 240)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const schemaLabel = result.schemaCount === 1 ? "schema" : "schemas";
  const countText = style(
    `${result.schemaCount} ${schemaLabel}`,
    result.schemaCount > 0 ? ANSI.green : ANSI.yellow,
    useColor
  );
  const summaryParts = [countText];
  if (Array.isArray(result.skippedInvariants) && result.skippedInvariants.length > 0) {
    summaryParts.push(`${result.skippedInvariants.length} skipped`);
  }
  summaryParts.push(`${totalBytes} bytes`);
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, 10)) {
      lines.push(`  - ${style(sanitizeSingleLineText(warning, 200), ANSI.yellow, useColor)}`);
    }
    if (result.warnings.length > 10) {
      lines.push(`  ${style(`... and ${result.warnings.length - 10} more`, ANSI.dim, useColor)}`);
    }
  }

  return lines.join("\n");
}
