import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { queryJsonPath, validateJsonSchema } from "./schema.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type {
  ContractV02,
  Invariant,
  JsonPathAssertion,
  JsonSchema,
  WebInteractiveLandmark,
  WebLandmark
} from "./types.js";

export type ServerExportFormat = "node-http" | "express-ts" | "python-http";

export interface ExportServerOptions {
  format?: ServerExportFormat;
  title?: string;
  port?: number;
  strict?: boolean;
}

export interface ExportServerResult {
  format: ServerExportFormat;
  content: string;
  fileExtension: string;
  defaultFileName: string;
  routeCount: number;
  httpCount: number;
  webCount: number;
  skippedInvariants: Array<{ id: string; reason: string }>;
  warnings: string[];
  outPath?: string;
}

const VALID_FORMATS = new Set<string>(["node-http", "express-ts", "python-http"]);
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

const DEFAULT_PORT = 3000;
const MAX_SCHEMA_DEPTH = 12;
const MAX_SYNTH_NODES = 1024;
const MAX_ARRAY_ITEMS = 32;
const MAX_OBJECT_EXTRA_KEYS = 32;
const MAX_SCHEMA_PROPERTIES = 128;
const MAX_ENUM_VALUES = 64;
const MAX_JSON_PATH_INDEX = 64;
const MAX_PRETTY_WARNINGS = 10;

const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SAFE_PATH_PARAM_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const SAFE_HTML_TAG_RE = /^[a-z][a-z0-9-]*$/;
const DISALLOWED_LANDMARK_TAGS = new Set<string>([
  "html",
  "head",
  "body",
  "title",
  "script",
  "style",
  "iframe",
  "object",
  "embed"
]);
const LANDMARK_EXTRACTOR_TAGS = new Set<string>([
  "header",
  "nav",
  "main",
  "footer",
  "h1",
  "h2",
  "form",
  "table",
  "ul"
]);
const VALID_JSON_SCHEMA_TYPES = new Set<string>([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null"
]);

const SENSITIVE_HEADER_RE =
  /(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|session[_-]?token|csrf|xsrf|secret|token|passwd|password|passphrase|credential|bearer|hmac|signature|signing[_-]?key|private[_-]?key)/i;

const SENSITIVE_QUERY_RE =
  /(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|passphrase|jwt|session[_-]?id|session|private[_-]?key|authorization|cookie|csrf|xsrf|credential|credentials|bearer|hmac|webhook[-_]?secret|(?:^|[_-])(?:auth|sig|signature)(?:$|[_-]))/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf|hmac|signature|auth(?:orization|entication|[_-]?(?:token|header|key|secret|code|pass))|(?:^|[_-])auth(?:$|[_-]))/i;

const AUTH_SCHEME_VALUE_RE = /\b(?:bearer|basic|token|digest|apikey|hmac)\s+\S+/i;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;
const PROTO_REL_BASIC_AUTH_RE = /(^|[\s"'`(])(\/\/)([^/\s"'`<>]+:[^/\s"'`<>]+)@/g;

const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE =
  /\b([Bb][Aa][Ss][Ii][Cc])\s+(?![A-Z]?[a-z]+(?:[\s,.;:]|$))[A-Za-z0-9._~+/=-]{4,}/g;
const INLINE_SCHEME_TOKEN_RE =
  /\b([Tt][Oo][Kk][Ee][Nn]|[Aa][Pp][Ii][Kk][Ee][Yy]|[Hh][Mm][Aa][Cc])\s+(?![A-Z]?[a-z]+(?:[\s,.;:]|$))[A-Za-z0-9._~+/=:-]{4,}/g;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|(?!auth\b|mode\b|header\b)[A-Za-z0-9._~+/:-]{6,})/gi;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(?:(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;]+(?:\s*;\s*[A-Za-z0-9_.-]+(?:=[^\s,\r\n;]+)?)*|(Authorization|Proxy-Authorization)\s*[:=]\s*(?:[A-Za-z][A-Za-z0-9_-]*\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+)|(X-[A-Za-z0-9_-]*(?:API[-_]?Key|Auth[-_]?Token|Access[-_]?Token|Session[-_]?Token|Secret|Token|CSRF[-_]?Token|XSRF[-_]?Token|Signature(?:-\d+)?|HMAC(?:-[A-Za-z0-9]+)?)|CSRF-Token|XSRF-Token)\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest|HMAC)\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+))/gi;
const INLINE_SENSITIVE_QUERY_RE = /([?&])([^=&\s#]+)=([^&\s#]+)/g;
const INLINE_JSON_SECRET_KV_RE =
  /(["'])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:\s*(?:(")(?:\\.|[^"\\\r\n])*"|(')(?:\\.|[^'\\\r\n])*')/g;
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

interface PathSegmentSpec {
  raw: string;
  isParam: boolean;
  paramName?: string;
}

interface RequestSchemaSpec {
  type: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  required?: string[];
  properties?: Record<string, RequestSchemaSpec>;
  items?: RequestSchemaSpec;
  additionalProperties?: boolean;
}

interface CompiledServerRoute {
  id: string;
  kind: "http" | "web_route";
  description: string;
  method: string;
  path: string;
  expressPath: string;
  segments: PathSegmentSpec[];
  staticSegmentCount: number;
  paramCount: number;
  query: Record<string, string>;
  status: number;
  headers: Record<string, string>;
  contentType: string;
  bodyKind: "json" | "text" | "html" | "empty";
  jsonBody?: unknown;
  textBody: string;
  requestSchema?: RequestSchemaSpec;
}

interface NormalizedServerModel {
  title: string;
  targetName: string;
  port: number;
  strict: boolean;
  routes: CompiledServerRoute[];
  httpCount: number;
  webCount: number;
  skippedInvariants: Array<{ id: string; reason: string }>;
  warnings: string[];
}

interface SynthState {
  seen: Set<object>;
  seenRefs: Set<string>;
  nodes: number;
  warnings: string[];
}

// ============================================================================
// Core Guards & Day-1 Secret / Injection / Prototype-Pollution Sanitization
// ============================================================================

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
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
  const segments = trimmed.split(/[.\[\]'"]+/).filter(Boolean);
  for (const seg of segments.length > 0 ? segments : [trimmed]) {
    if (
      SECRET_FIELD_NAME_RE.test(seg) ||
      isSensitiveHeaderName(seg) ||
      isSensitiveQueryName(seg)
    ) {
      return true;
    }
  }
  return false;
}

function isAuthSchemeValue(value: string): boolean {
  return AUTH_SCHEME_VALUE_RE.test(value);
}

function stripControlChars(raw: string): string {
  return raw
    .replace(/\0/g, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u2028\u2029\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT]");
}

function scrubInlineSecrets(text: string): string {
  const noDigest = text.replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
  const noBearer = noDigest.replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]");
  const noBasic = noBearer.replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]");
  const noScheme = noBasic.replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]");
  const noSensHeader = noScheme.replace(
    INLINE_SENSITIVE_HEADER_RE,
    (
      _m,
      cookieHdr: string | undefined,
      authHdr: string | undefined,
      otherHdr: string | undefined
    ) => `${cookieHdr || authHdr || otherHdr}: [REDACTED]`
  );
  const noJsonSecret = noSensHeader.replace(
    INLINE_JSON_SECRET_KV_RE,
    (match, q1: string, key: string, dq: string | undefined, sq: string | undefined) => {
      const q2 = dq ?? sq ?? '"';
      return isSecretFieldName(key) ? `${q1}${key}${q1}: ${q2}[REDACTED]${q2}` : match;
    }
  );
  return noJsonSecret.replace(INLINE_SENSITIVE_ENV_RE, (match, key: string) =>
    isSecretFieldName(key) ? `${key}=[REDACTED]` : match
  );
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
      if (
        !trimmedKey ||
        isForbiddenKey(trimmedKey) ||
        isSensitiveQueryName(trimmedKey) ||
        /\.vibecode-vault/i.test(trimmedKey) ||
        isAuthSchemeValue(trimmedKey) ||
        URL_BASIC_AUTH_RE.test(trimmedKey) ||
        PROTO_REL_BASIC_AUTH_RE.test(trimmedKey)
      ) {
        URL_BASIC_AUTH_RE.lastIndex = 0;
        PROTO_REL_BASIC_AUTH_RE.lastIndex = 0;
        continue;
      }
      URL_BASIC_AUTH_RE.lastIndex = 0;
      PROTO_REL_BASIC_AUTH_RE.lastIndex = 0;
      if (
        isAuthSchemeValue(v) ||
        /\.vibecode-vault/i.test(v) ||
        URL_BASIC_AUTH_RE.test(v) ||
        PROTO_REL_BASIC_AUTH_RE.test(v)
      ) {
        URL_BASIC_AUTH_RE.lastIndex = 0;
        PROTO_REL_BASIC_AUTH_RE.lastIndex = 0;
        continue;
      }
      URL_BASIC_AUTH_RE.lastIndex = 0;
      PROTO_REL_BASIC_AUTH_RE.lastIndex = 0;
      const scrubbedVal = scrubInlineSecrets(redactVaultPaths(v));
      if (scrubbedVal.includes("[REDACTED")) continue;
      safeParams.append(k, scrubbedVal);
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    return parsed.toString();
  } catch {
    const hashIdx = withoutAuth.indexOf("#");
    const noHash = hashIdx >= 0 ? withoutAuth.slice(0, hashIdx) : withoutAuth;
    return noHash
      .replace(URL_BASIC_AUTH_RE, "$1")
      .replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, key: string, val: string) => {
        if (isSensitiveQueryName(key) || isAuthSchemeValue(val) || /\.vibecode-vault/i.test(val)) {
          return `${sep}${key}=[REDACTED]`;
        }
        return match;
      });
  }
}

function sanitizeText(raw: string): string {
  const cleaned = stripControlChars(raw);
  const noVault = redactVaultPaths(cleaned);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls
    .replace(URL_BASIC_AUTH_RE, "$1")
    .replace(PROTO_REL_BASIC_AUTH_RE, "$1$2");
  const noSensQuery = noBasicAuth.replace(
    INLINE_SENSITIVE_QUERY_RE,
    (match, sep: string, key: string, val: string) => {
      if (isSensitiveQueryName(key) || isAuthSchemeValue(val) || /\.vibecode-vault/i.test(val)) {
        return `${sep}${key}=[REDACTED]`;
      }
      return match;
    }
  );
  return scrubInlineSecrets(noSensQuery);
}

function sanitizeSingleLine(raw: string, maxLen = 240): string {
  const cleaned = sanitizeText(raw)
    .replace(/[\r\n\0\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

function sanitizeCommentLine(raw: string, maxLen = 160): string {
  return sanitizeSingleLine(raw, maxLen)
    .replace(/\*\//g, "* /")
    .replace(/\/\*/g, "/ *");
}

function sanitizeHeaderValue(raw: string): string {
  return sanitizeSingleLine(raw, 256)
    .replace(/[^\x09\x20-\x7e\xa0-\xff]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
  warnings?: string[],
  inSecretContext = false
): unknown {
  if (value === null || value === undefined) return value === undefined ? null : null;
  if (typeof value === "boolean") return inSecretContext ? "[REDACTED]" : value;
  if (typeof value === "number") {
    if (inSecretContext) return "[REDACTED]";
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    if (inSecretContext) return "[REDACTED]";
    const trimmed = value.trim();
    if (
      depth < MAX_SCHEMA_DEPTH &&
      ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          return JSON.stringify(sanitizeJsonValue(parsed, depth + 1, seen, warnings, false));
        }
      } catch {
        // fall through to plain text scrubbing
      }
    }
    return sanitizeText(value);
  }
  if (depth >= MAX_SCHEMA_DEPTH) {
    warnings?.push(`Payload nesting exceeded maximum depth (${MAX_SCHEMA_DEPTH}); deeper nodes were truncated.`);
    return null;
  }
  if (typeof value !== "object") return null;
  if (seen.has(value)) {
    warnings?.push("Detected circular payload reference; replaced cycle with null.");
    return null;
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value
        .slice(0, MAX_ARRAY_ITEMS)
        .map((item) => sanitizeJsonValue(item, depth + 1, seen, warnings, inSecretContext));
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let propCount = 0;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      if (propCount >= MAX_SCHEMA_PROPERTIES) break;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") continue;
      const cleanKey = sanitizeText(key).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
      if (!cleanKey || isForbiddenKey(cleanKey)) continue;
      propCount += 1;
      const secretKey = inSecretContext || isSecretFieldName(key) || isSecretFieldName(cleanKey);
      if (secretKey && (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean")) {
        out[cleanKey] = "[REDACTED]";
        continue;
      }
      out[cleanKey] = sanitizeJsonValue(rawVal, depth + 1, seen, warnings, secretKey);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function escapeHtmlText(raw: string): string {
  return stripControlChars(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(raw: string): string {
  return escapeHtmlText(raw)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function safeJsJson(value: unknown, space?: number): string {
  const raw = JSON.stringify(value, null, space) ?? "null";
  return raw
    .replace(/\0/g, "")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/<\//g, "<\\/");
}

function safePyString(raw: string): string {
  let out = '"';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const code = raw.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code === 0) out += "\\x00";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else if (code === 0x2028 || code === 0x2029 || code > 0x7e) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

function toPythonLiteral(value: unknown, indent = 0): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  if (typeof value === "string") return safePyString(value);
  const pad = " ".repeat(indent);
  const innerPad = " ".repeat(indent + 4);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => `${innerPad}${toPythonLiteral(item, indent + 4)}`);
    return `[\n${items.join(",\n")}\n${pad}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([k, v]) => !isForbiddenKey(k) && v !== undefined
    );
    if (entries.length === 0) return "{}";
    const parts = entries.map(
      ([k, v]) => `${innerPad}${safePyString(k)}: ${toPythonLiteral(v, indent + 4)}`
    );
    return `{\n${parts.join(",\n")}\n${pad}}`;
  }
  return "None";
}

// ============================================================================
// Path, Query, Header & Status Normalization
// ============================================================================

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

function parseSegmentSpec(seg: string): PathSegmentSpec {
  if (seg.startsWith("{") && seg.endsWith("}") && seg.length > 2) {
    const inner = seg.slice(1, -1);
    if (SAFE_PATH_PARAM_RE.test(inner) && !isForbiddenKey(inner)) {
      return { raw: seg, isParam: true, paramName: inner };
    }
  } else if (seg.startsWith(":") && seg.length > 1) {
    const inner = seg.slice(1);
    if (SAFE_PATH_PARAM_RE.test(inner) && !isForbiddenKey(inner)) {
      return { raw: seg, isParam: true, paramName: inner };
    }
  }
  return { raw: seg, isParam: false };
}

function compilePathSegments(pathname: string): {
  segments: PathSegmentSpec[];
  expressPath: string;
  staticSegmentCount: number;
  paramCount: number;
} {
  if (pathname === "/") {
    return { segments: [], expressPath: "/", staticSegmentCount: 0, paramCount: 0 };
  }
  const parts = pathname.split("/").filter(Boolean);
  const segments: PathSegmentSpec[] = [];
  const expressParts: string[] = [];
  let staticSegmentCount = 0;
  let paramCount = 0;
  for (const part of parts) {
    const spec = parseSegmentSpec(part);
    segments.push(spec);
    if (spec.isParam && spec.paramName) {
      paramCount += 1;
      expressParts.push(`:${spec.paramName}`);
    } else {
      staticSegmentCount += 1;
      expressParts.push(part);
    }
  }
  return {
    segments,
    expressPath: expressParts.length === 0 ? "/" : `/${expressParts.join("/")}`,
    staticSegmentCount,
    paramCount
  };
}

function sanitizeQueryParamValue(rawKey: string, rawVal: string): [string, string] | null {
  const rawCleanKey = stripControlChars(rawKey).replace(/[\r\n]+/g, "").trim();
  if (!rawCleanKey || isForbiddenKey(rawCleanKey)) return null;
  if (/\.vibecode-vault/i.test(rawCleanKey) || isAuthSchemeValue(rawCleanKey)) return null;
  if (/@/.test(rawCleanKey) && (/:\/\//.test(rawCleanKey) || rawCleanKey.includes("//"))) return null;
  const cleanKey = sanitizeText(rawCleanKey).replace(/[\r\n]+/g, "").trim();
  if (!cleanKey || isForbiddenKey(cleanKey)) return null;
  if (isSensitiveQueryName(cleanKey) || /\.vibecode-vault/i.test(cleanKey) || isAuthSchemeValue(cleanKey)) {
    return null;
  }
  if (/\.vibecode-vault/i.test(rawVal) || isAuthSchemeValue(rawVal)) return null;
  if (/@/.test(rawVal) && (/:\/\//.test(rawVal) || rawVal.includes("//"))) return null;
  const cleanVal = sanitizeText(rawVal).replace(/[\r\n]+/g, "").trim();
  if (isAuthSchemeValue(cleanVal) || cleanVal.includes("[REDACTED")) return null;
  return [cleanKey, cleanVal];
}

function parsePathAndQuery(
  rawPath: string | undefined,
  extraQuery?: Record<string, string | number | boolean>
): { path: string; query: Record<string, string> } {
  let pathname = "/";
  const query: Record<string, string> = Object.create(null) as Record<string, string>;
  const cleaned = typeof rawPath === "string"
    ? stripControlChars(rawPath).replace(/[\r\n]+/g, "").trim()
    : "";

  if (cleaned && !/^(?:javascript|vbscript|data):/i.test(cleaned)) {
    const noVault = redactVaultPaths(cleaned);
    const noAuth = noVault.replace(URL_BASIC_AUTH_RE, "$1");
    if (/^https?:\/\//i.test(noAuth)) {
      try {
        const parsed = new URL(noAuth);
        pathname = sanitizePathname(parsed.pathname || "/");
        for (const [k, v] of parsed.searchParams.entries()) {
          const safe = sanitizeQueryParamValue(k, v);
          if (safe) query[safe[0]] = safe[1];
        }
      } catch {
        const stripped = noAuth.replace(/^https?:\/\/[^/?#]*/i, "") || "/";
        const noHash = stripped.split("#")[0] ?? "/";
        const qIdx = noHash.indexOf("?");
        pathname = sanitizePathname(qIdx >= 0 ? noHash.slice(0, qIdx) : noHash);
        if (qIdx >= 0) {
          const params = new URLSearchParams(noHash.slice(qIdx + 1));
          for (const [k, v] of params.entries()) {
            const safe = sanitizeQueryParamValue(k, v);
            if (safe) query[safe[0]] = safe[1];
          }
        }
      }
    } else {
      const noHash = noAuth.split("#")[0] ?? "/";
      const qIdx = noHash.indexOf("?");
      pathname = sanitizePathname(qIdx >= 0 ? noHash.slice(0, qIdx) : noHash);
      if (qIdx >= 0) {
        const params = new URLSearchParams(noHash.slice(qIdx + 1));
        for (const [k, v] of params.entries()) {
          const safe = sanitizeQueryParamValue(k, v);
          if (safe) query[safe[0]] = safe[1];
        }
      }
    }
  }

  if (isPlainObject(extraQuery)) {
    for (const key of Object.keys(extraQuery)) {
      if (isForbiddenKey(key)) continue;
      const val = extraQuery[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        if (typeof val === "number" && !Number.isFinite(val)) continue;
        const safe = sanitizeQueryParamValue(key, String(val));
        if (safe) query[safe[0]] = safe[1];
      }
    }
  }

  const plainQuery: Record<string, string> = {};
  for (const k of Object.keys(query)) {
    plainQuery[k] = query[k];
  }
  return { path: pathname || "/", query: plainQuery };
}

function resolveExpectedStatus(expectedStatus: number | number[] | undefined): number {
  if (
    typeof expectedStatus === "number" &&
    Number.isInteger(expectedStatus) &&
    expectedStatus >= 100 &&
    expectedStatus <= 599
  ) {
    return expectedStatus;
  }
  if (Array.isArray(expectedStatus)) {
    for (const candidate of expectedStatus) {
      if (
        typeof candidate === "number" &&
        Number.isInteger(candidate) &&
        candidate >= 100 &&
        candidate <= 599
      ) {
        return candidate;
      }
    }
  }
  return 200;
}

function sanitizeResponseHeaders(rawHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(rawHeaders)) return out;
  for (const rawKey of Object.keys(rawHeaders)) {
    if (isForbiddenKey(rawKey)) continue;
    const rawVal = rawHeaders[rawKey];
    if (rawVal === undefined || rawVal === null) continue;
    const key = stripControlChars(rawKey).replace(/[\r\n]+/g, "").trim().toLowerCase();
    if (!key || isForbiddenKey(key) || !HEADER_NAME_TOKEN_RE.test(key)) continue;
    if (TRANSPORT_SKIP_HEADERS.has(key)) continue;
    if (isSensitiveHeaderName(key) || /\.vibecode-vault/i.test(key)) continue;
    const valStr = String(rawVal);
    if (isAuthSchemeValue(valStr) || /\.vibecode-vault/i.test(valStr)) continue;
    const cleaned = sanitizeHeaderValue(valStr);
    if (!cleaned || cleaned === "[REDACTED]" || cleaned.includes("[REDACTED_VAULT]")) continue;
    out[key] = cleaned;
  }
  return out;
}

// ============================================================================
// Draft 2020-12 Schema Sanitization, $ref Resolution & Deterministic Synthesis
// ============================================================================

function canonicalJson(v: unknown, seen = new Set<object>()): string {
  if (v === null) return "null";
  if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "undefined") return "undefined";
  if (Array.isArray(v)) {
    if (seen.has(v)) return '"[Circular]"';
    seen.add(v);
    const parts = v.map((item) => (item === undefined ? "null" : canonicalJson(item, seen)));
    seen.delete(v);
    return `[${parts.join(",")}]`;
  }
  if (typeof v === "object") {
    if (seen.has(v)) return '"[Circular]"';
    seen.add(v);
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (isForbiddenKey(k) || obj[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k], seen)}`);
    }
    seen.delete(v);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(v));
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

function resolveLocalRef(rootSchema: JsonSchema | undefined, ref: string): JsonSchema | undefined {
  if (!rootSchema || !ref.startsWith("#/") || refPointsToSecret(ref)) return undefined;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = rootSchema;
  for (const part of parts) {
    if (!part || isForbiddenKey(part) || isSecretFieldName(part)) return undefined;
    if (!isPlainObject(current) || !hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return isPlainObject(current) ? (current as JsonSchema) : undefined;
}

function sanitizeSchemaForSynthesis(
  schema: unknown,
  depth = 0,
  seen = new Set<object>(),
  budget = { nodes: 0 },
  warnings?: string[],
  inSecretProp = false
): JsonSchema | undefined {
  if (!isPlainObject(schema)) return undefined;
  if (depth >= MAX_SCHEMA_DEPTH) {
    warnings?.push(`Schema nesting exceeded maximum depth (${MAX_SCHEMA_DEPTH}); truncated branch.`);
    return {};
  }
  if (budget.nodes >= MAX_SYNTH_NODES) {
    warnings?.push(`Schema exceeded maximum node budget (${MAX_SYNTH_NODES}); truncated branch.`);
    return {};
  }
  if (seen.has(schema)) {
    warnings?.push("Detected circular schema object reference; replaced cycle with empty schema.");
    return {};
  }

  budget.nodes += 1;
  seen.add(schema);
  try {
    const out: JsonSchema = {};
    for (const key of Object.keys(schema)) {
      if (isForbiddenKey(key)) continue;
      const val = schema[key];
      if (val === undefined) continue;

      if (key === "type") {
        if (typeof val === "string") {
          const cleanType = sanitizeSingleLine(val, 32).toLowerCase();
          if (VALID_JSON_SCHEMA_TYPES.has(cleanType)) out.type = cleanType;
        } else if (Array.isArray(val)) {
          const types = val
            .filter((t): t is string => typeof t === "string")
            .map((t) => sanitizeSingleLine(t, 32).toLowerCase())
            .filter((t) => VALID_JSON_SCHEMA_TYPES.has(t));
          if (types.length > 0) out.type = types;
        }
      } else if (key === "nullable" && typeof val === "boolean") {
        out.nullable = val;
      } else if (key === "format" && typeof val === "string") {
        const fmt = sanitizeSingleLine(val, 64);
        if (fmt) out.format = fmt;
      } else if (key === "$ref" && typeof val === "string") {
        const cleanRef = sanitizeSingleLine(val, 200);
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
      } else if (key === "pattern" && !inSecretProp && typeof val === "string" && val.length <= 256 && !val.includes("\0")) {
        const pat = sanitizeSingleLine(val, 256);
        if (pat && !pat.includes("[REDACTED")) out.pattern = pat;
      } else if (key === "required" && Array.isArray(val)) {
        const reqs = val
          .filter((item): item is string => typeof item === "string" && item.length > 0 && !isForbiddenKey(item))
          .map((item) => sanitizeSingleLine(item, 80))
          .filter((item) => item.length > 0 && !isForbiddenKey(item));
        if (reqs.length > 0) out.required = [...new Set(reqs)];
      } else if (key === "properties" && isPlainObject(val)) {
        const props: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        let count = 0;
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey)) continue;
          if (count >= MAX_SCHEMA_PROPERTIES) break;
          const cleanPropKey = sanitizeText(propKey).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
          if (!cleanPropKey || isForbiddenKey(cleanPropKey)) continue;
          count += 1;
          const propIsSecret = inSecretProp || isSecretFieldName(propKey) || isSecretFieldName(cleanPropKey);
          const sanitizedProp = sanitizeSchemaForSynthesis(
            val[propKey],
            depth + 1,
            seen,
            budget,
            warnings,
            propIsSecret
          );
          props[cleanPropKey] = sanitizedProp ?? {};
        }
        out.properties = props;
      } else if (key === "additionalProperties") {
        if (typeof val === "boolean") {
          out.additionalProperties = val;
        } else if (isPlainObject(val)) {
          out.additionalProperties =
            sanitizeSchemaForSynthesis(val, depth + 1, seen, budget, warnings, inSecretProp) ?? {};
        }
      } else if (key === "items") {
        if (Array.isArray(val)) {
          out.items = val
            .slice(0, MAX_ARRAY_ITEMS)
            .map((item) => sanitizeSchemaForSynthesis(item, depth + 1, seen, budget, warnings, inSecretProp) ?? {});
        } else if (isPlainObject(val)) {
          out.items = sanitizeSchemaForSynthesis(val, depth + 1, seen, budget, warnings, inSecretProp) ?? {};
        }
      } else if (key === "allOf" || key === "anyOf" || key === "oneOf") {
        if (Array.isArray(val)) {
          const branches = val
            .map((item) => sanitizeSchemaForSynthesis(item, depth + 1, seen, budget, warnings, inSecretProp))
            .filter((item): item is JsonSchema => item !== undefined);
          if (branches.length > 0) out[key] = branches;
        }
      } else if (key === "not" && isPlainObject(val)) {
        const notSchema = sanitizeSchemaForSynthesis(val, depth + 1, seen, budget, warnings, inSecretProp);
        if (notSchema) out.not = notSchema;
      } else if (key === "const") {
        out.const = sanitizeJsonValue(val, depth + 1, seen, warnings, inSecretProp);
      } else if (key === "enum" && Array.isArray(val)) {
        const cleanedEnum = val
          .slice(0, MAX_ENUM_VALUES)
          .map((item) => sanitizeJsonValue(item, depth + 1, seen, warnings, inSecretProp));
        if (cleanedEnum.length > 0) out.enum = cleanedEnum;
      } else if ((key === "example" || key === "default") && !inSecretProp) {
        out[key] = sanitizeJsonValue(val, depth + 1, seen, warnings, false);
      } else if ((key === "$defs" || key === "definitions") && isPlainObject(val)) {
        const defs: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const defKey of Object.keys(val)) {
          if (isForbiddenKey(defKey) || isSecretFieldName(defKey)) continue;
          const cleanDefKey = sanitizeText(defKey).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
          if (!cleanDefKey || isForbiddenKey(cleanDefKey) || isSecretFieldName(cleanDefKey)) continue;
          const defSchema = sanitizeSchemaForSynthesis(val[defKey], depth + 1, seen, budget, warnings, false);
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

function mergeTwoSchemas(a: JsonSchema, b: JsonSchema, depth = 0): JsonSchema {
  if (depth >= MAX_SCHEMA_DEPTH) return { ...a };
  const merged: JsonSchema = {};

  const typesA = a.type === undefined ? null : (Array.isArray(a.type) ? a.type : [a.type]);
  const typesB = b.type === undefined ? null : (Array.isArray(b.type) ? b.type : [b.type]);
  if (typesA && typesB) {
    const inter = typesA.filter((t) => typesB.includes(t));
    if (inter.length === 1) merged.type = inter[0];
    else if (inter.length > 1) merged.type = inter;
    else if (typesA.includes("integer") && typesB.includes("number")) merged.type = "integer";
    else if (typesB.includes("integer") && typesA.includes("number")) merged.type = "integer";
    else merged.type = b.type;
  } else if (typesA) {
    merged.type = a.type;
  } else if (typesB) {
    merged.type = b.type;
  }

  if (a.const !== undefined) merged.const = a.const;
  else if (b.const !== undefined) merged.const = b.const;

  if (Array.isArray(a.enum) && Array.isArray(b.enum)) {
    const bSet = new Set(b.enum.map((item) => canonicalJson(item)));
    const inter = a.enum.filter((item) => bSet.has(canonicalJson(item)));
    merged.enum = inter.length > 0 ? inter : a.enum;
  } else if (Array.isArray(a.enum)) {
    merged.enum = a.enum;
  } else if (Array.isArray(b.enum)) {
    merged.enum = b.enum;
  }

  if (typeof a.format === "string") merged.format = a.format;
  if (typeof b.format === "string") merged.format = b.format;
  if (typeof a.pattern === "string") merged.pattern = a.pattern;
  if (typeof b.pattern === "string") merged.pattern = b.pattern;

  if (typeof a.minLength === "number" || typeof b.minLength === "number") {
    merged.minLength = Math.max(a.minLength ?? 0, b.minLength ?? 0);
  }
  if (typeof a.maxLength === "number" || typeof b.maxLength === "number") {
    merged.maxLength = Math.min(a.maxLength ?? Infinity, b.maxLength ?? Infinity);
  }
  if (typeof a.minimum === "number" || typeof b.minimum === "number") {
    merged.minimum = Math.max(a.minimum ?? -Infinity, b.minimum ?? -Infinity);
  }
  if (typeof a.maximum === "number" || typeof b.maximum === "number") {
    merged.maximum = Math.min(a.maximum ?? Infinity, b.maximum ?? Infinity);
  }
  if (typeof a.exclusiveMinimum === "number" || typeof b.exclusiveMinimum === "number") {
    merged.exclusiveMinimum = Math.max(a.exclusiveMinimum ?? -Infinity, b.exclusiveMinimum ?? -Infinity);
  }
  if (typeof a.exclusiveMaximum === "number" || typeof b.exclusiveMaximum === "number") {
    merged.exclusiveMaximum = Math.min(a.exclusiveMaximum ?? Infinity, b.exclusiveMaximum ?? Infinity);
  }
  if (typeof b.multipleOf === "number") merged.multipleOf = b.multipleOf;
  else if (typeof a.multipleOf === "number") merged.multipleOf = a.multipleOf;

  if (typeof a.minItems === "number" || typeof b.minItems === "number") {
    merged.minItems = Math.max(a.minItems ?? 0, b.minItems ?? 0);
  }
  if (typeof a.maxItems === "number" || typeof b.maxItems === "number") {
    merged.maxItems = Math.min(a.maxItems ?? Infinity, b.maxItems ?? Infinity);
  }
  if (a.uniqueItems === true || b.uniqueItems === true) merged.uniqueItems = true;
  if (isPlainObject(a.items) && isPlainObject(b.items)) {
    merged.items = mergeTwoSchemas(a.items as JsonSchema, b.items as JsonSchema, depth + 1);
  } else if (b.items !== undefined) {
    merged.items = b.items;
  } else if (a.items !== undefined) {
    merged.items = a.items;
  }

  if (typeof a.minProperties === "number" || typeof b.minProperties === "number") {
    merged.minProperties = Math.max(a.minProperties ?? 0, b.minProperties ?? 0);
  }
  if (typeof a.maxProperties === "number" || typeof b.maxProperties === "number") {
    merged.maxProperties = Math.min(a.maxProperties ?? Infinity, b.maxProperties ?? Infinity);
  }

  if (Array.isArray(a.required) || Array.isArray(b.required)) {
    const reqSet = new Set<string>();
    for (const k of a.required || []) {
      if (typeof k === "string" && !isForbiddenKey(k)) reqSet.add(k);
    }
    for (const k of b.required || []) {
      if (typeof k === "string" && !isForbiddenKey(k)) reqSet.add(k);
    }
    merged.required = [...reqSet];
  }

  if (isPlainObject(a.properties) || isPlainObject(b.properties)) {
    const props: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    if (isPlainObject(a.properties)) {
      for (const k of Object.keys(a.properties)) {
        if (isForbiddenKey(k)) continue;
        props[k] = a.properties[k] as JsonSchema;
      }
    }
    if (isPlainObject(b.properties)) {
      for (const k of Object.keys(b.properties)) {
        if (isForbiddenKey(k)) continue;
        const sub = b.properties[k];
        if (hasOwn(props, k) && isPlainObject(props[k]) && isPlainObject(sub)) {
          props[k] = mergeTwoSchemas(props[k], sub as JsonSchema, depth + 1);
        } else {
          props[k] = sub as JsonSchema;
        }
      }
    }
    merged.properties = props;
  }

  if (a.additionalProperties === false || b.additionalProperties === false) {
    merged.additionalProperties = false;
  } else if (isPlainObject(a.additionalProperties) && isPlainObject(b.additionalProperties)) {
    merged.additionalProperties = mergeTwoSchemas(
      a.additionalProperties as JsonSchema,
      b.additionalProperties as JsonSchema,
      depth + 1
    );
  } else if (b.additionalProperties !== undefined) {
    merged.additionalProperties = b.additionalProperties;
  } else if (a.additionalProperties !== undefined) {
    merged.additionalProperties = a.additionalProperties;
  }

  if (a.nullable === true && b.nullable === true) merged.nullable = true;
  if (b.example !== undefined) merged.example = b.example;
  else if (a.example !== undefined) merged.example = a.example;
  if (b.default !== undefined) merged.default = b.default;
  else if (a.default !== undefined) merged.default = a.default;

  if (Array.isArray(b.anyOf)) merged.anyOf = b.anyOf;
  else if (Array.isArray(a.anyOf)) merged.anyOf = a.anyOf;
  if (Array.isArray(b.oneOf)) merged.oneOf = b.oneOf;
  else if (Array.isArray(a.oneOf)) merged.oneOf = a.oneOf;
  if (isPlainObject(b.not)) merged.not = b.not;
  else if (isPlainObject(a.not)) merged.not = a.not;
  if (typeof b.$ref === "string") merged.$ref = b.$ref;
  else if (typeof a.$ref === "string") merged.$ref = a.$ref;

  return merged;
}

function flattenAllOf(schema: JsonSchema, rootSchema: JsonSchema, depth = 0): JsonSchema {
  if (depth >= MAX_SCHEMA_DEPTH || !Array.isArray(schema.allOf) || schema.allOf.length === 0) {
    return schema;
  }
  const rest: JsonSchema = {};
  for (const k of Object.keys(schema)) {
    if (k === "allOf" || isForbiddenKey(k)) continue;
    rest[k] = schema[k];
  }
  let acc: JsonSchema = rest;
  for (const sub of schema.allOf) {
    if (!isPlainObject(sub)) continue;
    let resolvedSub = sub as JsonSchema;
    if (typeof resolvedSub.$ref === "string") {
      const target = resolveLocalRef(rootSchema, resolvedSub.$ref);
      if (target) resolvedSub = target;
    }
    const flatSub = flattenAllOf(resolvedSub, rootSchema, depth + 1);
    acc = mergeTwoSchemas(acc, flatSub, depth + 1);
  }
  return acc;
}

function synthesizeStringForRegex(pattern: string): string | null {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    return null;
  }

  const probeCandidates = [
    "sample",
    "active",
    "ok",
    "1",
    "0",
    "123",
    "abc",
    "ABC",
    "item-1",
    "11111111-1111-4111-8111-111111111111",
    "user@example.com",
    "2026-01-15",
    "2026-01-15T00:00:00.000Z",
    "https://example.com/resource",
    "127.0.0.1"
  ];
  for (const c of probeCandidates) {
    if (re.test(c)) return c;
  }

  let src = pattern.trim();
  if (src.startsWith("^")) src = src.slice(1);
  if (src.endsWith("$")) src = src.slice(0, -1);

  if (src.startsWith("(") && src.endsWith(")")) {
    const inner = src.slice(1, -1);
    if (!inner.includes("(") && !inner.includes(")")) {
      src = inner.split("|")[0] ?? inner;
    }
  } else if (!src.includes("(") && src.includes("|")) {
    src = src.split("|")[0] ?? src;
  }

  let out = "";
  let i = 0;
  while (i < src.length && out.length < 64) {
    let token = "";
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      const next = src[i + 1];
      i += 2;
      if (next === "d") token = "1";
      else if (next === "w") token = "a";
      else if (next === "s") token = " ";
      else if (next === "D") token = "a";
      else if (next === "W") token = "-";
      else if (next === "S") token = "a";
      else token = next;
    } else if (ch === "[") {
      const end = src.indexOf("]", i + 1);
      if (end > i) {
        const cls = src.slice(i + 1, end);
        i = end + 1;
        if (cls.startsWith("^")) token = "a";
        else if (cls.includes("0-9")) token = "1";
        else if (cls.includes("a-z") || cls.includes("a-f")) token = "a";
        else if (cls.includes("A-Z") || cls.includes("A-F")) token = "A";
        else token = cls[0] || "a";
      } else {
        i += 1;
        token = "a";
      }
    } else if (ch === "(") {
      const end = src.indexOf(")", i + 1);
      if (end > i) {
        const group = src.slice(i + 1, end).replace(/^\?:/, "");
        i = end + 1;
        token = (group.split("|")[0] || "a").replace(/\\(.)/g, "$1");
      } else {
        i += 1;
      }
    } else if (ch === ".") {
      i += 1;
      token = "a";
    } else if (ch === "^" || ch === "$") {
      i += 1;
      continue;
    } else {
      i += 1;
      token = ch;
    }

    let repeat = 1;
    if (i < src.length) {
      const q = src[i];
      if (q === "+" || q === "*" || q === "?") {
        repeat = 1;
        i += 1;
      } else if (q === "{") {
        const closeBrace = src.indexOf("}", i + 1);
        if (closeBrace > i) {
          const spec = src.slice(i + 1, closeBrace);
          const m = /^(\d+)(?:,(\d*))?$/.exec(spec);
          if (m) {
            repeat = Math.min(Math.max(Number(m[1]), 0), 16);
            i = closeBrace + 1;
          }
        }
      }
      if (i < src.length && src[i] === "?") i += 1;
    }
    out += token.repeat(repeat);
  }

  return re.test(out) ? out : null;
}

function synthesizeString(schema: JsonSchema, variantIndex: number): string {
  if (typeof schema.format === "string") {
    switch (schema.format) {
      case "uuid": {
        if (variantIndex === 0) return "11111111-1111-4111-8111-111111111111";
        const tail = (variantIndex + 1).toString(16).padStart(12, "0").slice(-12);
        return `11111111-1111-4111-8111-${tail}`;
      }
      case "email":
        return variantIndex === 0 ? "user@example.com" : `user${variantIndex}@example.com`;
      case "date": {
        if (variantIndex === 0) return "2026-01-15";
        const offset = 14 + variantIndex;
        const day = (offset % 28) + 1;
        const month = (Math.floor(offset / 28) % 12) + 1;
        return `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
      case "date-time": {
        if (variantIndex === 0) return "2026-01-15T00:00:00.000Z";
        const sec = variantIndex % 60;
        const min = Math.floor(variantIndex / 60) % 60;
        const hr = Math.floor(variantIndex / 3600) % 24;
        return `2026-01-15T${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;
      }
      case "uri":
        return variantIndex === 0 ? "https://example.com/resource" : `https://example.com/resource/${variantIndex}`;
      case "ipv4":
        return variantIndex === 0 ? "127.0.0.1" : `127.0.0.${(variantIndex % 254) + 1}`;
      default:
        break;
    }
  }

  if (typeof schema.pattern === "string") {
    const matched = synthesizeStringForRegex(schema.pattern);
    if (matched !== null) return matched;
  }

  let value = variantIndex === 0 ? "sample" : `sample-${variantIndex}`;
  const minLen =
    typeof schema.minLength === "number" && Number.isFinite(schema.minLength) && schema.minLength > 0
      ? Math.min(Math.ceil(schema.minLength), 256)
      : 0;
  const maxLen =
    typeof schema.maxLength === "number" && Number.isFinite(schema.maxLength) && schema.maxLength >= 0
      ? Math.floor(schema.maxLength)
      : Infinity;

  if (value.length < minLen) {
    const padChar = String.fromCharCode(97 + (variantIndex % 26));
    value = value + padChar.repeat(minLen - value.length);
  }
  if (value.length > maxLen) {
    if (maxLen === 0) {
      value = "";
    } else if (variantIndex > 0) {
      const suffix = variantIndex.toString(36);
      value = suffix.length >= maxLen ? suffix.slice(-maxLen) : value.slice(0, maxLen - suffix.length) + suffix;
    } else {
      value = value.slice(0, maxLen);
    }
  }

  return value;
}

function synthesizeNumber(schema: JsonSchema, isInt: boolean, variantIndex: number): number {
  const hasMin = typeof schema.minimum === "number" && Number.isFinite(schema.minimum);
  const hasMax = typeof schema.maximum === "number" && Number.isFinite(schema.maximum);
  const hasExMin = typeof schema.exclusiveMinimum === "number" && Number.isFinite(schema.exclusiveMinimum);
  const hasExMax = typeof schema.exclusiveMaximum === "number" && Number.isFinite(schema.exclusiveMaximum);
  const step =
    typeof schema.multipleOf === "number" && Number.isFinite(schema.multipleOf) && schema.multipleOf > 0
      ? schema.multipleOf
      : undefined;

  let lo = -Infinity;
  if (hasMin) lo = Math.max(lo, schema.minimum!);
  if (hasExMin) lo = Math.max(lo, isInt ? Math.floor(schema.exclusiveMinimum!) + 1 : schema.exclusiveMinimum!);

  let hi = Infinity;
  if (hasMax) hi = Math.min(hi, schema.maximum!);
  if (hasExMax) hi = Math.min(hi, isInt ? Math.ceil(schema.exclusiveMaximum!) - 1 : schema.exclusiveMaximum!);

  const isValid = (n: number): boolean => {
    if (!Number.isFinite(n)) return false;
    if (isInt && !Number.isInteger(n)) return false;
    if (hasMin && n < schema.minimum!) return false;
    if (hasMax && n > schema.maximum!) return false;
    if (hasExMin && n <= schema.exclusiveMinimum!) return false;
    if (hasExMax && n >= schema.exclusiveMaximum!) return false;
    if (step !== undefined) {
      const q = n / step;
      if (!Number.isFinite(q) || Math.abs(q - Math.round(q)) > 1e-9) return false;
    }
    return true;
  };

  if (step !== undefined) {
    const unitStep = isInt && !Number.isInteger(step) ? Math.max(1, Math.round(step)) : step;
    let kLo = Number.isFinite(lo) ? Math.ceil((lo - 1e-9) / unitStep) : 0;
    if (hasExMin && kLo * unitStep <= schema.exclusiveMinimum!) kLo += 1;
    let kHi = Number.isFinite(hi) ? Math.floor((hi + 1e-9) / unitStep) : Infinity;
    if (hasExMax && Number.isFinite(kHi) && kHi * unitStep >= schema.exclusiveMaximum!) kHi -= 1;

    let k: number;
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      k = Math.max(kLo, Math.min(kLo + variantIndex, kHi));
    } else if (Number.isFinite(lo)) {
      k = kLo + variantIndex;
    } else if (Number.isFinite(hi)) {
      k = kHi - variantIndex;
    } else {
      k = variantIndex + 1;
    }
    const candidate = isInt ? Math.round(k * unitStep) : Number((k * unitStep).toPrecision(12));
    if (isValid(candidate)) return candidate;
  }

  let candidate: number;
  if (Number.isFinite(lo) && Number.isFinite(hi)) {
    if (isInt) {
      candidate = Math.min(Math.ceil(lo) + variantIndex, Math.floor(hi));
    } else {
      const span = hi - lo;
      if (hasExMin || hasExMax) {
        candidate = lo + span * ((variantIndex + 1) / (variantIndex + 2));
      } else {
        candidate = variantIndex === 0 ? lo : Math.min(lo + variantIndex, hi);
      }
    }
  } else if (Number.isFinite(lo)) {
    const base = isInt ? Math.ceil(lo) : hasExMin ? lo + 1 : lo;
    candidate = base + variantIndex;
  } else if (Number.isFinite(hi)) {
    const base = isInt ? Math.floor(hi) : hasExMax ? hi - 1 : hi;
    candidate = base - variantIndex;
  } else {
    candidate = variantIndex + 1;
  }

  return isInt ? Math.round(candidate) : candidate;
}

function inferSchemaType(schema: JsonSchema, isRoot: boolean): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type) && schema.type.length > 0) {
    const primary = schema.type.find((t) => t !== "null");
    return primary || schema.type[0] || (isRoot ? "object" : "string");
  }
  if (
    isPlainObject(schema.properties) ||
    Array.isArray(schema.required) ||
    schema.additionalProperties !== undefined ||
    typeof schema.minProperties === "number" ||
    typeof schema.maxProperties === "number"
  ) {
    return "object";
  }
  if (
    schema.items !== undefined ||
    typeof schema.minItems === "number" ||
    typeof schema.maxItems === "number" ||
    schema.uniqueItems === true
  ) {
    return "array";
  }
  if (
    typeof schema.minimum === "number" ||
    typeof schema.maximum === "number" ||
    typeof schema.exclusiveMinimum === "number" ||
    typeof schema.exclusiveMaximum === "number" ||
    typeof schema.multipleOf === "number"
  ) {
    return "number";
  }
  if (
    typeof schema.minLength === "number" ||
    typeof schema.maxLength === "number" ||
    typeof schema.pattern === "string" ||
    typeof schema.format === "string"
  ) {
    return "string";
  }
  return isRoot ? "object" : "string";
}

function cycleFallbackForSchema(rawSchema: unknown, isRoot: boolean): unknown {
  const primaryType = isPlainObject(rawSchema)
    ? inferSchemaType(rawSchema as JsonSchema, isRoot)
    : isRoot
      ? "object"
      : "string";
  if (primaryType === "object") return {};
  if (primaryType === "array") return [];
  if (primaryType === "integer" || primaryType === "number") return 0;
  if (primaryType === "boolean") return false;
  if (primaryType === "null") return null;
  return "sample";
}

function synthesizeFromJsonSchema(
  rawSchema: JsonSchema,
  rootSchema: JsonSchema,
  depth = 0,
  variantIndex = 0,
  isRoot = true,
  state: SynthState = { seen: new Set<object>(), seenRefs: new Set<string>(), nodes: 0, warnings: [] }
): unknown {
  if (
    depth >= MAX_SCHEMA_DEPTH ||
    !isPlainObject(rawSchema) ||
    state.nodes >= MAX_SYNTH_NODES ||
    state.seen.has(rawSchema)
  ) {
    return cycleFallbackForSchema(rawSchema, isRoot);
  }

  state.nodes += 1;
  state.seen.add(rawSchema);
  try {
    let activeSchema = rawSchema;
    let activeRef: string | null = null;
    if (typeof rawSchema.$ref === "string") {
      const refStr = rawSchema.$ref;
      if (state.seenRefs.has(refStr)) {
        state.warnings.push(`Detected circular $ref "${sanitizeSingleLine(refStr, 80)}"; using fallback value.`);
        return cycleFallbackForSchema(rawSchema, isRoot);
      }
      const target = resolveLocalRef(rootSchema, refStr);
      if (target) {
        activeRef = refStr;
        state.seenRefs.add(refStr);
        const withoutRef: JsonSchema = {};
        for (const k of Object.keys(rawSchema)) {
          if (k === "$ref" || isForbiddenKey(k)) continue;
          withoutRef[k] = rawSchema[k];
        }
        activeSchema = Object.keys(withoutRef).length > 0 ? mergeTwoSchemas(target, withoutRef, depth + 1) : target;
      }
    }

    try {
      const schema = flattenAllOf(activeSchema, rootSchema, depth);

      if (schema.const !== undefined) {
        return sanitizeJsonValue(schema.const, depth + 1, new Set<object>(), state.warnings);
      }

      if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const start = variantIndex % schema.enum.length;
        for (let offset = 0; offset < schema.enum.length; offset++) {
          const candidate = sanitizeJsonValue(
            schema.enum[(start + offset) % schema.enum.length],
            depth + 1,
            new Set<object>(),
            state.warnings
          );
          if (validateJsonSchema(candidate, schema).length === 0) return candidate;
        }
        return sanitizeJsonValue(schema.enum[start], depth + 1, new Set<object>(), state.warnings);
      }

      if (variantIndex === 0 && schema.example !== undefined) {
        const candidate = sanitizeJsonValue(schema.example, depth + 1, new Set<object>(), state.warnings);
        if (validateJsonSchema(candidate, schema).length === 0) return candidate;
      }

      if (variantIndex === 0 && schema.default !== undefined) {
        const candidate = sanitizeJsonValue(schema.default, depth + 1, new Set<object>(), state.warnings);
        if (validateJsonSchema(candidate, schema).length === 0) return candidate;
      }

      if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
        const baseWithoutOneOf: JsonSchema = {};
        for (const k of Object.keys(schema)) {
          if (k === "oneOf" || isForbiddenKey(k)) continue;
          baseWithoutOneOf[k] = schema[k];
        }
        for (const sub of schema.oneOf) {
          if (!isPlainObject(sub) || state.seen.has(sub)) continue;
          const combined = mergeTwoSchemas(baseWithoutOneOf, sub as JsonSchema, depth + 1);
          const candidate = synthesizeFromJsonSchema(combined, rootSchema, depth + 1, variantIndex, isRoot, state);
          if (validateJsonSchema(candidate, schema).length === 0) return candidate;
        }
        const firstSub = schema.oneOf.find((s) => isPlainObject(s) && !state.seen.has(s));
        if (firstSub) {
          return synthesizeFromJsonSchema(
            mergeTwoSchemas(baseWithoutOneOf, firstSub, depth + 1),
            rootSchema,
            depth + 1,
            variantIndex,
            isRoot,
            state
          );
        }
      }

      if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        const baseWithoutAnyOf: JsonSchema = {};
        for (const k of Object.keys(schema)) {
          if (k === "anyOf" || isForbiddenKey(k)) continue;
          baseWithoutAnyOf[k] = schema[k];
        }
        for (const sub of schema.anyOf) {
          if (!isPlainObject(sub) || state.seen.has(sub)) continue;
          const combined = mergeTwoSchemas(baseWithoutAnyOf, sub as JsonSchema, depth + 1);
          const candidate = synthesizeFromJsonSchema(combined, rootSchema, depth + 1, variantIndex, isRoot, state);
          if (validateJsonSchema(candidate, schema).length === 0) return candidate;
        }
        const firstSub = schema.anyOf.find((s) => isPlainObject(s) && !state.seen.has(s));
        if (firstSub) {
          return synthesizeFromJsonSchema(
            mergeTwoSchemas(baseWithoutAnyOf, firstSub, depth + 1),
            rootSchema,
            depth + 1,
            variantIndex,
            isRoot,
            state
          );
        }
      }

      const synthForVariant = (vIdx: number): unknown => {
        const primaryType = inferSchemaType(schema, isRoot);
        switch (primaryType) {
          case "null":
            return null;
          case "boolean":
            return vIdx % 2 === 0;
          case "integer":
            return synthesizeNumber(schema, true, vIdx);
          case "number":
            return synthesizeNumber(schema, false, vIdx);
          case "string":
            return synthesizeString(schema, vIdx);
          case "array": {
            const minItems =
              typeof schema.minItems === "number" && Number.isFinite(schema.minItems) && schema.minItems >= 0
                ? Math.ceil(schema.minItems)
                : 0;
            const maxItems =
              typeof schema.maxItems === "number" && Number.isFinite(schema.maxItems) && schema.maxItems >= 0
                ? Math.floor(schema.maxItems)
                : Infinity;
            let count = minItems;
            if (count === 0 && maxItems > 0 && schema.items !== undefined) count = 1;
            count = Math.min(count, maxItems, MAX_ARRAY_ITEMS);

            const result: unknown[] = [];
            const seenCanon = new Set<string>();
            for (let i = 0; i < count; i++) {
              const itemSchema: JsonSchema = Array.isArray(schema.items)
                ? isPlainObject(schema.items[i])
                  ? (schema.items[i] as JsonSchema)
                  : {}
                : isPlainObject(schema.items)
                  ? (schema.items as JsonSchema)
                  : { type: "string" };
              let attemptVariant = vIdx * MAX_ARRAY_ITEMS + i;
              let item = synthesizeFromJsonSchema(itemSchema, rootSchema, depth + 1, attemptVariant, false, state);
              if (schema.uniqueItems === true) {
                let tries = 0;
                while (seenCanon.has(canonicalJson(item)) && tries < 16) {
                  tries += 1;
                  attemptVariant += 1;
                  item = synthesizeFromJsonSchema(itemSchema, rootSchema, depth + 1, attemptVariant, false, state);
                }
                seenCanon.add(canonicalJson(item));
              }
              result.push(item);
            }
            return result;
          }
          case "object":
          default: {
            const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
            const declaredProps = isPlainObject(schema.properties)
              ? (schema.properties as Record<string, JsonSchema>)
              : {};
            const requiredKeys = Array.isArray(schema.required)
              ? schema.required.filter((k): k is string => typeof k === "string" && !isForbiddenKey(k))
              : [];
            const maxProps =
              typeof schema.maxProperties === "number" && Number.isFinite(schema.maxProperties) && schema.maxProperties >= 0
                ? Math.floor(schema.maxProperties)
                : Infinity;
            const minProps =
              typeof schema.minProperties === "number" && Number.isFinite(schema.minProperties) && schema.minProperties >= 0
                ? Math.min(Math.ceil(schema.minProperties), MAX_OBJECT_EXTRA_KEYS)
                : 0;

            for (const key of requiredKeys) {
              if (Object.keys(out).length >= maxProps) break;
              if (schema.additionalProperties === false && !hasOwn(declaredProps, key)) continue;
              const propSchema = hasOwn(declaredProps, key)
                ? declaredProps[key]
                : isPlainObject(schema.additionalProperties)
                  ? (schema.additionalProperties as JsonSchema)
                  : { type: "string" };
              out[key] = synthesizeFromJsonSchema(propSchema, rootSchema, depth + 1, vIdx, false, state);
            }

            for (const key of Object.keys(declaredProps)) {
              if (Object.keys(out).length >= maxProps) break;
              if (isForbiddenKey(key) || hasOwn(out, key)) continue;
              out[key] = synthesizeFromJsonSchema(declaredProps[key], rootSchema, depth + 1, vIdx, false, state);
            }

            if (schema.additionalProperties !== false && Object.keys(out).length < minProps) {
              const extraSchema: JsonSchema = isPlainObject(schema.additionalProperties)
                ? (schema.additionalProperties as JsonSchema)
                : { type: "string" };
              let idx = 1;
              while (
                Object.keys(out).length < minProps &&
                Object.keys(out).length < maxProps &&
                idx <= MAX_OBJECT_EXTRA_KEYS
              ) {
                const key = `field_${idx}`;
                idx += 1;
                if (!hasOwn(out, key)) {
                  out[key] = synthesizeFromJsonSchema(extraSchema, rootSchema, depth + 1, vIdx + idx, false, state);
                }
              }
            }
            return out;
          }
        }
      };

      let result = synthForVariant(variantIndex);
      if (isPlainObject(schema.not)) {
        for (let attempt = 1; attempt <= 6; attempt++) {
          if (validateJsonSchema(result, schema.not).length > 0) break;
          result = synthForVariant(variantIndex + attempt);
        }
        if (validateJsonSchema(result, schema.not).length === 0 && schema.type === undefined) {
          const fallbacks: unknown[] = ["other", 42, true, [], {}];
          for (const fb of fallbacks) {
            if (validateJsonSchema(fb, schema).length === 0) {
              result = fb;
              break;
            }
          }
        }
      }

      return result;
    } finally {
      if (activeRef !== null) {
        state.seenRefs.delete(activeRef);
      }
    }
  } finally {
    state.seen.delete(rawSchema);
  }
}

function deepMergeJson(base: unknown, overlay: unknown, depth = 0, warnings?: string[]): unknown {
  if (depth >= MAX_SCHEMA_DEPTH) return sanitizeJsonValue(overlay, depth, new Set<object>(), warnings);
  const cleanOverlay = sanitizeJsonValue(overlay, 0, new Set<object>(), warnings);

  if (Array.isArray(cleanOverlay)) {
    if (!Array.isArray(base)) return cleanOverlay;
    const merged = base.slice();
    for (let i = 0; i < cleanOverlay.length; i++) {
      merged[i] = i < merged.length ? deepMergeJson(merged[i], cleanOverlay[i], depth + 1, warnings) : cleanOverlay[i];
    }
    return merged;
  }

  if (isPlainObject(cleanOverlay)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    if (isPlainObject(base)) {
      for (const k of Object.keys(base)) {
        if (!isForbiddenKey(k)) out[k] = base[k];
      }
    }
    for (const k of Object.keys(cleanOverlay)) {
      if (isForbiddenKey(k) || cleanOverlay[k] === undefined) continue;
      out[k] = hasOwn(out, k) ? deepMergeJson(out[k], cleanOverlay[k], depth + 1, warnings) : cleanOverlay[k];
    }
    return out;
  }

  return cleanOverlay;
}

function tokenizeJsonPath(expr: string): Array<string | number> | null {
  if (typeof expr !== "string" || !expr.startsWith("$")) return null;
  const tokens: Array<string | number> = [];
  const re = /\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(\d+)\]|\[(?:"([^"]*)"|'([^']*)')\]/g;
  let i = 1;
  while (i < expr.length) {
    re.lastIndex = i;
    const m = re.exec(expr);
    if (!m || m.index !== i) return null;
    if (m[1] !== undefined) {
      if (isForbiddenKey(m[1])) return null;
      tokens.push(m[1]);
    } else if (m[2] !== undefined) {
      const idx = Number(m[2]);
      if (!Number.isInteger(idx) || idx < 0 || idx > MAX_JSON_PATH_INDEX) return null;
      tokens.push(idx);
    } else if (m[3] !== undefined) {
      if (isForbiddenKey(m[3])) return null;
      tokens.push(m[3]);
    } else if (m[4] !== undefined) {
      if (isForbiddenKey(m[4])) return null;
      tokens.push(m[4]);
    }
    i = re.lastIndex;
  }
  return tokens;
}

function setJsonPathValue(root: unknown, tokens: ReadonlyArray<string | number>, value: unknown): unknown {
  if (tokens.length === 0) return value;

  const first = tokens[0];
  const container: Record<string, unknown> | unknown[] =
    typeof first === "number"
      ? Array.isArray(root)
        ? root
        : []
      : isPlainObject(root)
        ? root
        : (Object.create(null) as Record<string, unknown>);

  let cur: Record<string, unknown> | unknown[] = container;
  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    const nextTok = tokens[i + 1];
    if (typeof tok === "number") {
      const arr = cur as unknown[];
      while (arr.length <= tok) arr.push(null);
      const existing = arr[tok];
      if (typeof nextTok === "number") {
        if (!Array.isArray(existing)) arr[tok] = [];
      } else if (!isPlainObject(existing)) {
        arr[tok] = Object.create(null) as Record<string, unknown>;
      }
      cur = arr[tok] as Record<string, unknown> | unknown[];
    } else {
      const obj = cur as Record<string, unknown>;
      const existing = obj[tok];
      if (typeof nextTok === "number") {
        if (!Array.isArray(existing)) obj[tok] = [];
      } else if (!isPlainObject(existing)) {
        obj[tok] = Object.create(null) as Record<string, unknown>;
      }
      cur = obj[tok] as Record<string, unknown> | unknown[];
    }
  }

  const last = tokens[tokens.length - 1];
  if (typeof last === "number") {
    const arr = cur as unknown[];
    while (arr.length <= last) arr.push(null);
    arr[last] = value;
  } else {
    const obj = cur as Record<string, unknown>;
    obj[last] = value;
  }

  return container;
}

function applyJsonPathAssertions(
  root: unknown,
  assertions: readonly JsonPathAssertion[],
  warnings: string[]
): unknown {
  let current = root;
  for (const assertion of assertions) {
    if (!isPlainObject(assertion) || typeof assertion.path !== "string") continue;
    const tokens = tokenizeJsonPath(assertion.path);
    if (!tokens) continue;

    if (hasOwn(assertion as unknown as Record<string, unknown>, "equals")) {
      const lastTok = tokens[tokens.length - 1];
      const rawVal = assertion.equals;
      const isSecretTok = typeof lastTok === "string" && isSecretFieldName(lastTok);
      const sanitizedVal =
        isSecretTok && (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean")
          ? "[REDACTED]"
          : sanitizeJsonValue(rawVal, 0, new Set<object>(), warnings, isSecretTok);
      current = setJsonPathValue(current, tokens, sanitizedVal);
    } else if (
      hasOwn(assertion as unknown as Record<string, unknown>, "matches") &&
      typeof assertion.matches === "string"
    ) {
      const existing = queryJsonPath(current, assertion.path);
      let alreadyMatches = false;
      if (existing.found) {
        try {
          alreadyMatches = new RegExp(assertion.matches).test(String(existing.value));
        } catch {
          alreadyMatches = false;
        }
      }
      if (!alreadyMatches) {
        const synthesized = synthesizeStringForRegex(assertion.matches) ?? "sample";
        current = setJsonPathValue(current, tokens, sanitizeText(synthesized));
      }
    } else {
      const existing = queryJsonPath(current, assertion.path);
      if (!existing.found) {
        current = setJsonPathValue(current, tokens, "ok");
      }
    }
  }
  return current;
}

// ============================================================================
// Request Schema Inference (for --strict Request Body Validation)
// ============================================================================

function inferRequestSchemaFromValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): RequestSchemaSpec | undefined {
  if (depth >= MAX_SCHEMA_DEPTH) return undefined;
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return { type: "number" };
  }
  if (typeof value === "string") return { type: "string" };
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const firstItem = value.length > 0 ? inferRequestSchemaFromValue(value[0], depth + 1, seen) : undefined;
      return {
        type: "array",
        ...(firstItem ? { items: firstItem } : {})
      };
    }
    const obj = value as Record<string, unknown>;
    const properties: Record<string, RequestSchemaSpec> = {};
    const required: string[] = [];
    let count = 0;
    for (const key of Object.keys(obj)) {
      if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
      if (count >= MAX_SCHEMA_PROPERTIES) break;
      const cleanKey = sanitizeText(key).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
      if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
      const val = obj[key];
      if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;
      const childSpec = inferRequestSchemaFromValue(val, depth + 1, seen);
      if (!childSpec) continue;
      count += 1;
      properties[cleanKey] = childSpec;
      if (val !== null) required.push(cleanKey);
    }
    return {
      type: "object",
      ...(required.length > 0 ? { required } : {}),
      ...(Object.keys(properties).length > 0 ? { properties } : {})
    };
  } finally {
    seen.delete(value);
  }
}

function buildRequestSchemaFromJsonSchema(
  schema: JsonSchema,
  depth = 0,
  seen = new Set<object>()
): RequestSchemaSpec | undefined {
  if (depth >= MAX_SCHEMA_DEPTH || !isPlainObject(schema) || seen.has(schema)) return undefined;
  seen.add(schema);
  try {
    const primaryType = inferSchemaType(schema, depth === 0);
    const normalizedType = (
      VALID_JSON_SCHEMA_TYPES.has(primaryType) ? primaryType : "object"
    ) as RequestSchemaSpec["type"];

    if (normalizedType === "object") {
      const properties: Record<string, RequestSchemaSpec> = {};
      if (isPlainObject(schema.properties)) {
        let count = 0;
        for (const key of Object.keys(schema.properties)) {
          if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
          if (count >= MAX_SCHEMA_PROPERTIES) break;
          const cleanKey = sanitizeText(key).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
          if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
          const propSpec = buildRequestSchemaFromJsonSchema(
            schema.properties[key] as JsonSchema,
            depth + 1,
            seen
          );
          if (propSpec) {
            count += 1;
            properties[cleanKey] = propSpec;
          }
        }
      }
      const required = Array.isArray(schema.required)
        ? schema.required.filter(
            (k): k is string =>
              typeof k === "string" && !isForbiddenKey(k) && !isSecretFieldName(k) && hasOwn(properties, k)
          )
        : [];
      return {
        type: "object",
        ...(required.length > 0 ? { required } : {}),
        ...(Object.keys(properties).length > 0 ? { properties } : {}),
        ...(schema.additionalProperties === false ? { additionalProperties: false } : {})
      };
    }

    if (normalizedType === "array") {
      const itemSpec = isPlainObject(schema.items)
        ? buildRequestSchemaFromJsonSchema(schema.items as JsonSchema, depth + 1, seen)
        : undefined;
      return {
        type: "array",
        ...(itemSpec ? { items: itemSpec } : {})
      };
    }

    return { type: normalizedType };
  } finally {
    seen.delete(schema);
  }
}

function deriveRequestSchema(input: Record<string, unknown>, method: string, warnings: string[]): RequestSchemaSpec | undefined {
  if (!BODY_HTTP_METHODS.has(method)) return undefined;

  const rawSchema = isPlainObject(input.bodySchema)
    ? input.bodySchema
    : isPlainObject(input.jsonSchema)
      ? input.jsonSchema
      : undefined;
  if (rawSchema) {
    const sanitized = sanitizeSchemaForSynthesis(rawSchema, 0, new Set<object>(), { nodes: 0 }, warnings);
    if (sanitized) return buildRequestSchemaFromJsonSchema(sanitized);
  }

  if (input.body !== undefined && input.body !== null) {
    if (typeof input.body === "string") {
      const trimmed = input.body.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed !== null && typeof parsed === "object") {
            return inferRequestSchemaFromValue(parsed);
          }
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    if (typeof input.body === "object") {
      return inferRequestSchemaFromValue(input.body);
    }
  }

  return undefined;
}

// ============================================================================
// HTTP & Web Route Payload Synthesis
// ============================================================================

function inferContentTypeForExactBody(body: string, headerContentType?: string): string {
  if (headerContentType) return headerContentType;
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "application/json; charset=utf-8";
    } catch {
      // not valid JSON
    }
  }
  return "text/plain; charset=utf-8";
}

function synthesizeHttpResponse(
  invariant: Invariant,
  status: number,
  headers: Record<string, string>,
  warnings: string[]
): {
  bodyKind: "json" | "text" | "empty";
  jsonBody?: unknown;
  textBody: string;
  contentType: string;
} {
  const expected = isPlainObject(invariant.expected) ? invariant.expected : {};
  const headerContentType = headers["content-type"];

  if (typeof expected.bodyExact === "string") {
    const rawTrimmed = expected.bodyExact.trim();
    if (rawTrimmed.startsWith("{") || rawTrimmed.startsWith("[")) {
      try {
        const parsedExact: unknown = JSON.parse(rawTrimmed);
        const sanitizedObj = sanitizeJsonValue(parsedExact, 0, new Set<object>(), warnings);
        return {
          bodyKind: "json",
          jsonBody: sanitizedObj,
          textBody: JSON.stringify(sanitizedObj),
          contentType: headerContentType || "application/json; charset=utf-8"
        };
      } catch {
        // fall through to plain text
      }
    }
    const body = sanitizeText(expected.bodyExact);
    return {
      bodyKind: "text",
      textBody: body,
      contentType: inferContentTypeForExactBody(body, headerContentType)
    };
  }

  const hasJsonSchema = isPlainObject(expected.jsonSchema);
  const hasJsonSubset = expected.jsonSubset !== undefined;
  const hasJsonPaths = Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0;

  if (hasJsonSchema || hasJsonSubset || hasJsonPaths) {
    let payload: unknown;
    if (hasJsonSchema) {
      const sanitizedSchema =
        sanitizeSchemaForSynthesis(expected.jsonSchema, 0, new Set<object>(), { nodes: 0 }, warnings) ?? {};
      const state: SynthState = { seen: new Set<object>(), seenRefs: new Set<string>(), nodes: 0, warnings };
      payload = synthesizeFromJsonSchema(sanitizedSchema, sanitizedSchema, 0, 0, true, state);
    } else if (hasJsonSubset) {
      payload = sanitizeJsonValue(expected.jsonSubset, 0, new Set<object>(), warnings);
    } else {
      const firstPath = expected.jsonPaths![0]?.path;
      payload = typeof firstPath === "string" && firstPath.startsWith("$[") ? [] : {};
    }

    if (hasJsonSchema && hasJsonSubset) {
      payload = deepMergeJson(payload, expected.jsonSubset, 0, warnings);
    }

    if (hasJsonPaths) {
      payload = applyJsonPathAssertions(payload, expected.jsonPaths!, warnings);
    }

    payload = sanitizeJsonValue(payload, 0, new Set<object>(), warnings);

    return {
      bodyKind: "json",
      jsonBody: payload,
      textBody: JSON.stringify(payload),
      contentType: headerContentType || "application/json; charset=utf-8"
    };
  }

  const containsList =
    typeof expected.bodyContains === "string"
      ? expected.bodyContains.length > 0
        ? [expected.bodyContains]
        : []
      : Array.isArray(expected.bodyContains)
        ? expected.bodyContains.filter((s): s is string => typeof s === "string" && s.length > 0)
        : [];
  if (containsList.length > 0) {
    return {
      bodyKind: "text",
      textBody: containsList.map((snippet) => sanitizeText(snippet)).join("\n"),
      contentType: headerContentType || "text/plain; charset=utf-8"
    };
  }

  if (status === 204 || status === 304) {
    return {
      bodyKind: "empty",
      textBody: "",
      contentType: headerContentType || "text/plain; charset=utf-8"
    };
  }

  return {
    bodyKind: "json",
    jsonBody: {},
    textBody: "{}",
    contentType: headerContentType || "application/json; charset=utf-8"
  };
}

function renderLandmarkHtml(landmark: WebLandmark, extraInnerHtml = ""): string {
  const rawTag = String(landmark.tag || "").trim().toLowerCase();
  if (!rawTag || !SAFE_HTML_TAG_RE.test(rawTag) || DISALLOWED_LANDMARK_TAGS.has(rawTag)) {
    return "";
  }
  const text =
    typeof landmark.textContains === "string" && landmark.textContains.length > 0
      ? sanitizeText(landmark.textContains)
      : rawTag;
  const escapedText = escapeHtmlText(text);

  if (rawTag === "ul") {
    return `  <ul><li>${escapedText}</li>${extraInnerHtml}</ul>`;
  }
  if (rawTag === "table") {
    return `  <table><tbody><tr><td>${escapedText}</td></tr></tbody></table>`;
  }
  if (rawTag === "form") {
    return `  <form><span>${escapedText}</span>${extraInnerHtml}</form>`;
  }
  return `  <${rawTag}>${escapedText}${extraInnerHtml}</${rawTag}>`;
}

function renderInteractiveLandmarkHtml(item: WebInteractiveLandmark): string {
  const tag = String(item.tag || "").trim().toLowerCase();
  const role = String(item.role || "").trim().toLowerCase();
  const name =
    typeof item.name === "string" && item.name.trim().length > 0 ? sanitizeText(item.name.trim()) : "";
  const ariaAttr = name ? ` aria-label="${escapeHtmlAttr(name)}"` : "";

  if (tag === "a" || (!tag && role === "link")) {
    const roleAttr = role && role !== "link" ? ` role="${escapeHtmlAttr(role)}"` : "";
    return `    <a href="#"${roleAttr}${ariaAttr}>${escapeHtmlText(name || "Link")}</a>`;
  }
  if (tag === "button" || (!tag && role === "button")) {
    const roleAttr = role && role !== "button" ? ` role="${escapeHtmlAttr(role)}"` : "";
    return `    <button type="button"${roleAttr}${ariaAttr}>${escapeHtmlText(name || "Action")}</button>`;
  }
  if (tag === "input" || (!tag && (role === "textbox" || role === "checkbox" || role === "radio"))) {
    const inputType =
      role === "checkbox" ? "checkbox" : role === "radio" ? "radio" : role === "button" ? "button" : "text";
    const placeholderAttr = name ? ` placeholder="${escapeHtmlAttr(name)}"` : "";
    return `    <input type="${inputType}"${ariaAttr}${placeholderAttr} />`;
  }
  if (tag === "select" || (!tag && role === "combobox")) {
    return `    <select${ariaAttr}><option>${escapeHtmlText(name || "Option")}</option></select>`;
  }
  if (tag === "textarea") {
    const placeholderAttr = name ? ` placeholder="${escapeHtmlAttr(name)}"` : "";
    return `    <textarea${ariaAttr}${placeholderAttr}></textarea>`;
  }

  const safeTag = tag && SAFE_HTML_TAG_RE.test(tag) && !DISALLOWED_LANDMARK_TAGS.has(tag) ? tag : "div";
  const roleAttr = role ? ` role="${escapeHtmlAttr(role)}"` : "";
  return `    <${safeTag}${roleAttr}${ariaAttr}>${escapeHtmlText(name || role || "Control")}</${safeTag}>`;
}

function synthesizeWebRouteHtml(fallbackTitle: string, invariant: Invariant): string {
  const expected = isPlainObject(invariant.expected) ? invariant.expected : {};
  const rawTitle =
    (typeof expected.titleContains === "string" && expected.titleContains.length > 0
      ? expected.titleContains
      : undefined) || fallbackTitle;
  const title = sanitizeSingleLine(rawTitle, 160) || "Contract Server";

  const requiredLandmarks = Array.isArray(expected.landmarks)
    ? expected.landmarks.filter(
        (lm): lm is WebLandmark =>
          isPlainObject(lm) &&
          typeof lm.tag === "string" &&
          lm.required !== false &&
          SAFE_HTML_TAG_RE.test(lm.tag.trim().toLowerCase()) &&
          !DISALLOWED_LANDMARK_TAGS.has(lm.tag.trim().toLowerCase())
      )
    : [];

  const interactiveLandmarks = Array.isArray(expected.interactiveLandmarks)
    ? expected.interactiveLandmarks.filter(
        (il): il is WebInteractiveLandmark =>
          isPlainObject(il) && (typeof il.role === "string" || typeof il.tag === "string")
      )
    : [];

  const visibleSnippets: string[] = [];
  if (Array.isArray(expected.visibleText)) {
    for (const s of expected.visibleText) {
      if (typeof s === "string" && s.length > 0) visibleSnippets.push(sanitizeText(s));
    }
  }
  if (typeof expected.bodyContains === "string" && expected.bodyContains.length > 0) {
    visibleSnippets.push(sanitizeText(expected.bodyContains));
  } else if (Array.isArray(expected.bodyContains)) {
    for (const s of expected.bodyContains) {
      if (typeof s === "string" && s.length > 0) visibleSnippets.push(sanitizeText(s));
    }
  }

  const hasMainLandmark = requiredLandmarks.some((lm) => lm.tag.trim().toLowerCase() === "main");
  const hasOnlyParagraphLandmarks =
    requiredLandmarks.length > 0 &&
    requiredLandmarks.every((lm) => !LANDMARK_EXTRACTOR_TAGS.has(lm.tag.trim().toLowerCase()));

  const extraSnippetsHtml = visibleSnippets.map((s) => `    <div>${escapeHtmlText(s)}</div>`).join("\n");
  const interactiveHtml = interactiveLandmarks.map((il) => renderInteractiveLandmarkHtml(il)).join("\n");

  const bodyLines: string[] = [];
  let appendedMainExtras = false;

  for (const lm of requiredLandmarks) {
    const tag = lm.tag.trim().toLowerCase();
    if (tag === "main" && !appendedMainExtras && (extraSnippetsHtml || interactiveHtml)) {
      appendedMainExtras = true;
      const innerParts = [extraSnippetsHtml, interactiveHtml].filter(Boolean).join("\n");
      bodyLines.push(renderLandmarkHtml(lm, `\n${innerParts}\n  `));
    } else {
      const rendered = renderLandmarkHtml(lm);
      if (rendered) bodyLines.push(rendered);
    }
  }

  if (!hasMainLandmark) {
    if (extraSnippetsHtml || interactiveHtml) {
      if (hasOnlyParagraphLandmarks && !extraSnippetsHtml) {
        bodyLines.push(`  <div data-scaffold-controls="true">\n${interactiveHtml}\n  </div>`);
      } else {
        const innerParts = [extraSnippetsHtml, interactiveHtml].filter(Boolean).join("\n");
        bodyLines.push(`  <main>\n${innerParts}\n  </main>`);
      }
    } else if (bodyLines.length === 0) {
      bodyLines.push(`  <main>${escapeHtmlText(title)}</main>`);
    }
  }

  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    `  <title>${escapeHtmlText(title)}</title>`,
    "</head>",
    "<body>",
    ...bodyLines,
    "</body>",
    "</html>"
  ].join("\n");
}

// ============================================================================
// Contract Normalization
// ============================================================================

function normalizeServerModel(
  contract: ContractV02,
  options: ExportServerOptions
): NormalizedServerModel {
  if (!isPlainObject(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportServerScaffold requires a valid contract object with an invariants array.",
      { fallbackHint: "Load or normalize a ContractV02 object before exporting a server scaffold." }
    );
  }

  let port = DEFAULT_PORT;
  if (options.port !== undefined) {
    if (
      typeof options.port !== "number" ||
      !Number.isInteger(options.port) ||
      options.port < 0 ||
      options.port > 65535
    ) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Invalid server port "${sanitizeSingleLine(String(options.port), 64)}". Port must be an integer between 0 and 65535.`,
        { fallbackHint: "Pass an integer port such as 3000 or 0 for ephemeral binding." }
      );
    }
    port = options.port;
  }

  const strict = options.strict === true;

  const targetNameRaw =
    isPlainObject(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()
      ? contract.target.name.trim()
      : "Contract Target";
  const targetName = sanitizeSingleLine(targetNameRaw, 120) || "Contract Target";

  const titleRaw =
    typeof options.title === "string" && options.title.trim()
      ? options.title.trim()
      : `${targetName} Server`;
  const title = sanitizeSingleLine(titleRaw, 160) || "Contract Server";

  const routes: CompiledServerRoute[] = [];
  const skippedInvariants: Array<{ id: string; reason: string }> = [];
  const warnings: string[] = [];
  let httpCount = 0;
  let webCount = 0;

  for (let i = 0; i < contract.invariants.length; i++) {
    const inv = contract.invariants[i];
    if (!isPlainObject(inv)) continue;

    // 100% Holdout Invisibility: never emit routes, counts, warnings, or skippedInvariants.
    if (inv.holdout === true) {
      continue;
    }

    const invId =
      typeof inv.id === "string" && inv.id.trim()
        ? sanitizeSingleLine(inv.id.trim(), 80)
        : `inv-${i + 1}`;
    const type = typeof inv.type === "string" ? inv.type : "";
    const input = isPlainObject(inv.input) ? inv.input : {};
    const expected = isPlainObject(inv.expected) ? inv.expected : {};
    const description =
      typeof inv.description === "string" && inv.description.trim()
        ? sanitizeSingleLine(inv.description.trim(), 180)
        : invId;

    if (type === "http") {
      const rawMethod = typeof input.method === "string" && input.method.trim()
        ? input.method.trim().toUpperCase()
        : "GET";
      if (!SUPPORTED_HTTP_METHODS.has(rawMethod)) {
        skippedInvariants.push({
          id: invId,
          reason: `Unsupported HTTP method "${sanitizeSingleLine(rawMethod, 32)}"`
        });
        warnings.push(`Skipped HTTP invariant "${invId}" due to unsupported HTTP method.`);
        continue;
      }

      const rawPath =
        (typeof input.path === "string" && input.path.trim() ? input.path : undefined) ??
        (typeof input.urlPath === "string" && input.urlPath.trim() ? input.urlPath : undefined) ??
        "/";
      const { path: cleanPath, query } = parsePathAndQuery(
        rawPath,
        isPlainObject(input.query) ? (input.query as Record<string, string | number | boolean>) : undefined
      );
      const compiledPath = compilePathSegments(cleanPath);
      const status = resolveExpectedStatus(expected.status);
      const headers = sanitizeResponseHeaders(expected.headers);
      const synthesized = synthesizeHttpResponse(inv, status, headers, warnings);
      const requestSchema = strict ? deriveRequestSchema(input, rawMethod, warnings) : undefined;

      routes.push({
        id: invId,
        kind: "http",
        description,
        method: rawMethod,
        path: cleanPath,
        expressPath: compiledPath.expressPath,
        segments: compiledPath.segments,
        staticSegmentCount: compiledPath.staticSegmentCount,
        paramCount: compiledPath.paramCount,
        query,
        status,
        headers,
        contentType: synthesized.contentType,
        bodyKind: synthesized.bodyKind,
        ...(synthesized.bodyKind === "json" ? { jsonBody: synthesized.jsonBody } : {}),
        textBody: synthesized.textBody,
        ...(requestSchema ? { requestSchema } : {})
      });
      httpCount += 1;
    } else if (type === "web_route") {
      const rawPath =
        (typeof input.urlPath === "string" && input.urlPath.trim() ? input.urlPath : undefined) ??
        (typeof input.path === "string" && input.path.trim() ? input.path : undefined) ??
        "/";
      const { path: cleanPath, query } = parsePathAndQuery(
        rawPath,
        isPlainObject(input.query) ? (input.query as Record<string, string | number | boolean>) : undefined
      );
      const compiledPath = compilePathSegments(cleanPath);
      const status = resolveExpectedStatus(expected.status);
      const headers = sanitizeResponseHeaders(expected.headers);
      const htmlBody = synthesizeWebRouteHtml(title, inv);
      const contentType = headers["content-type"] || "text/html; charset=utf-8";

      routes.push({
        id: invId,
        kind: "web_route",
        description,
        method: "GET",
        path: cleanPath,
        expressPath: compiledPath.expressPath,
        segments: compiledPath.segments,
        staticSegmentCount: compiledPath.staticSegmentCount,
        paramCount: compiledPath.paramCount,
        query,
        status,
        headers,
        contentType,
        bodyKind: "html",
        textBody: htmlBody
      });
      webCount += 1;
    } else {
      const safeType = sanitizeSingleLine(type || "unknown", 48) || "unknown";
      skippedInvariants.push({
        id: invId,
        reason: `Unsupported invariant type "${safeType}" for server scaffold`
      });
    }
  }

  if (routes.length === 0) {
    warnings.push("No visible http or web_route invariants were found to scaffold; server responds 404 to all requests.");
  }

  return {
    title,
    targetName,
    port,
    strict,
    routes,
    httpCount,
    webCount,
    skippedInvariants,
    warnings: [...new Set(warnings)]
  };
}

// ============================================================================
// Renderer 1: Zero-Dep Standalone Node.js HTTP ESM Server (server.mjs)
// ============================================================================

function renderNodeHttpScaffold(model: NormalizedServerModel): string {
  const serializedRoutes = model.routes.map((r) => ({
    id: r.id,
    kind: r.kind,
    method: r.method,
    path: r.path,
    segments: r.segments.map((s) => (s.isParam ? { p: true, n: s.paramName ?? "param" } : { p: false, v: s.raw })),
    staticCount: r.staticSegmentCount,
    paramCount: r.paramCount,
    query: r.query,
    status: r.status,
    headers: r.headers,
    contentType: r.contentType,
    bodyKind: r.bodyKind,
    body: r.bodyKind === "json" ? r.jsonBody : r.textBody,
    ...(r.requestSchema ? { requestSchema: r.requestSchema } : {})
  }));

  const lines: string[] = [
    "#!/usr/bin/env node",
    `// ${sanitizeCommentLine(model.title)} — Zero-Dependency Node.js HTTP Server Scaffold`,
    `// Generated by vibecode-anything (${model.routes.length} routes: ${model.httpCount} HTTP, ${model.webCount} Web; strict=${model.strict})`,
    `// Run: PORT=${model.port} node server.mjs`,
    "",
    'import http from "node:http";',
    "",
    'const HOST = "127.0.0.1";',
    `const DEFAULT_PORT = ${model.port};`,
    `const STRICT_MODE = ${model.strict ? "true" : "false"};`,
    "const MAX_BODY_BYTES = 1024 * 1024;",
    `const SERVER_TITLE = ${safeJsJson(model.title)};`,
    "",
    `const ROUTES = ${safeJsJson(serializedRoutes, 2)};`,
    "",
    "function resolvePort() {",
    '  const envVal = process.env.PORT;',
    '  if (envVal === undefined || envVal === "") return DEFAULT_PORT;',
    "  const parsed = Number(envVal);",
    "  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : DEFAULT_PORT;",
    "}",
    "",
    "function splitPathname(pathname) {",
    '  if (!pathname || pathname === "/") return [];',
    '  return pathname.split("/").filter(Boolean);',
    "}",
    "",
    "function matchRoutePath(route, reqSegments) {",
    "  if (route.segments.length !== reqSegments.length) return null;",
    "  const params = Object.create(null);",
    "  for (let i = 0; i < route.segments.length; i++) {",
    "    const seg = route.segments[i];",
    "    const actual = reqSegments[i];",
    "    if (seg.p) {",
    "      if (!actual) return null;",
    "      params[seg.n] = actual;",
    "    } else if (seg.v !== actual) {",
    "      return null;",
    "    }",
    "  }",
    "  return params;",
    "}",
    "",
    "function scoreQueryMatch(routeQuery, searchParams) {",
    "  const entries = Object.entries(routeQuery || {});",
    "  if (entries.length === 0) return 0;",
    "  let matched = 0;",
    "  for (const [key, expectedVal] of entries) {",
    "    if (!searchParams.has(key)) return -1;",
    "    if (!searchParams.getAll(key).includes(expectedVal)) return -1;",
    "    matched += 1;",
    "  }",
    "  return matched;",
    "}",
    "",
    "function selectRoute(method, pathname, searchParams) {",
    "  const reqSegments = splitPathname(pathname);",
    "  let best = null;",
    "  let bestPathRank = -Infinity;",
    "  let bestQueryScore = -Infinity;",
    "  for (const route of ROUTES) {",
    "    if (route.method !== method) continue;",
    "    const params = matchRoutePath(route, reqSegments);",
    "    if (params === null) continue;",
    "    const queryScore = scoreQueryMatch(route.query, searchParams);",
    "    const pathRank = (route.paramCount === 0 ? 100000 : 0) + route.staticCount * 100 - route.paramCount;",
    "    if (pathRank > bestPathRank || (pathRank === bestPathRank && queryScore > bestQueryScore)) {",
    "      bestPathRank = pathRank;",
    "      bestQueryScore = queryScore;",
    "      best = { route, params };",
    "    }",
    "  }",
    "  return best;",
    "}",
    "",
    "function validateValueAgainstSchema(value, schema, path) {",
    "  const errors = [];",
    "  if (!schema || typeof schema !== 'object') return errors;",
    "  const expectedType = schema.type;",
    "  if (expectedType === 'null') {",
    "    if (value !== null) errors.push(`${path}: expected null`);",
    "    return errors;",
    "  }",
    "  if (expectedType === 'boolean') {",
    "    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);",
    "    return errors;",
    "  }",
    "  if (expectedType === 'integer') {",
    "    if (typeof value !== 'number' || !Number.isInteger(value)) errors.push(`${path}: expected integer`);",
    "    return errors;",
    "  }",
    "  if (expectedType === 'number') {",
    "    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected number`);",
    "    return errors;",
    "  }",
    "  if (expectedType === 'string') {",
    "    if (typeof value !== 'string') errors.push(`${path}: expected string`);",
    "    return errors;",
    "  }",
    "  if (expectedType === 'array') {",
    "    if (!Array.isArray(value)) {",
    "      errors.push(`${path}: expected array`);",
    "      return errors;",
    "    }",
    "    if (schema.items) {",
    "      for (let i = 0; i < value.length; i++) {",
    "        errors.push(...validateValueAgainstSchema(value[i], schema.items, `${path}[${i}]`));",
    "      }",
    "    }",
    "    return errors;",
    "  }",
    "  if (expectedType === 'object') {",
    "    if (value === null || typeof value !== 'object' || Array.isArray(value)) {",
    "      errors.push(`${path}: expected object`);",
    "      return errors;",
    "    }",
    "    if (Array.isArray(schema.required)) {",
    "      for (const reqKey of schema.required) {",
    "        if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {",
    "          errors.push(`${path}.${reqKey}: required`);",
    "        }",
    "      }",
    "    }",
    "    if (schema.properties && typeof schema.properties === 'object') {",
    "      for (const [propKey, propSchema] of Object.entries(schema.properties)) {",
    "        if (Object.prototype.hasOwnProperty.call(value, propKey)) {",
    "          errors.push(...validateValueAgainstSchema(value[propKey], propSchema, `${path}.${propKey}`));",
    "        }",
    "      }",
    "    }",
    "    if (schema.additionalProperties === false) {",
    "      const declared = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};",
    "      for (const key of Object.keys(value)) {",
    "        if (!Object.prototype.hasOwnProperty.call(declared, key)) {",
    "          errors.push(`${path}.${key}: unexpected additional property`);",
    "        }",
    "      }",
    "    }",
    "  }",
    "  return errors;",
    "}",
    "",
    "function readRequestBody(req) {",
    "  return new Promise((resolve, reject) => {",
    "    if (req.complete || req.readableEnded) {",
    '      resolve("");',
    "      return;",
    "    }",
    "    const chunks = [];",
    "    let total = 0;",
    "    let aborted = false;",
    "    req.on('data', (chunk) => {",
    "      if (aborted) return;",
    "      total += chunk.length;",
    "      if (total > MAX_BODY_BYTES) {",
    "        aborted = true;",
    "        reject(new Error('Request body too large'));",
    "        return;",
    "      }",
    "      chunks.push(chunk);",
    "    });",
    "    req.once('end', () => {",
    "      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'));",
    "    });",
    "    req.once('error', (err) => {",
    "      if (!aborted) reject(err);",
    "    });",
    "  });",
    "}",
    "",
    "function drainRequestBody(req) {",
    "  return new Promise((resolve) => {",
    "    if (req.complete || req.readableEnded) {",
    "      resolve();",
    "      return;",
    "    }",
    "    req.on('data', () => {});",
    "    req.once('end', () => resolve());",
    "    req.once('error', () => resolve());",
    "  });",
    "}",
    "",
    "function sendJson(res, status, payload, extraHeaders = {}, isHead = false) {",
    "  const text = JSON.stringify(payload);",
    "  const headers = {",
    "    ...extraHeaders,",
    '    "content-type": extraHeaders["content-type"] || "application/json; charset=utf-8",',
    '    "content-length": String(Buffer.byteLength(text, "utf8"))',
    "  };",
    "  res.writeHead(status, headers);",
    "  res.end(isHead ? undefined : text);",
    "}",
    "",
    "export const server = http.createServer(async (req, res) => {",
    '  const method = String(req.method || "GET").trim().toUpperCase() || "GET";',
    '  let pathname = "/";',
    "  let searchParams = new URLSearchParams();",
    "  try {",
    '    const rawUrl = typeof req.url === "string" && req.url.length > 0 ? req.url : "/";',
    '    const safeUrl = rawUrl.startsWith("/") ? rawUrl.replace(/^\\/+/, "/") : `/${rawUrl}`;',
    '    const parsed = new URL(safeUrl, "http://127.0.0.1");',
    '    pathname = parsed.pathname || "/";',
    "    searchParams = parsed.searchParams;",
    "  } catch {",
    '    pathname = "/";',
    "  }",
    "",
    "  const match = selectRoute(method, pathname, searchParams);",
    "  if (!match) {",
    "    await drainRequestBody(req);",
    '    sendJson(res, 404, { error: "not_found", server: SERVER_TITLE, method, path: pathname }, {}, method === "HEAD");',
    "    return;",
    "  }",
    "",
    "  const { route } = match;",
    '  const reqContentType = String(req.headers["content-type"] || "").toLowerCase();',
    '  const isWriteMethod = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";',
    '  if (STRICT_MODE && (route.requestSchema || (isWriteMethod && reqContentType.includes("application/json")))) {',
    "    let rawBody = '';",
    "    try {",
    "      rawBody = await readRequestBody(req);",
    "    } catch (err) {",
    '      sendJson(res, 400, { error: "invalid_request_body", details: [String(err?.message || "Failed to read request body")] });',
    "      return;",
    "    }",
    "    const trimmed = rawBody.trim();",
    "    if (!trimmed) {",
    "      if (route.requestSchema) {",
    '        sendJson(res, 400, { error: "invalid_request_body", details: ["$: request body is required"] });',
    "        return;",
    "      }",
    "    } else {",
    "      let parsedBody;",
    "      try {",
    "        parsedBody = JSON.parse(trimmed);",
    "      } catch {",
    '        sendJson(res, 400, { error: "invalid_request_body", details: ["$: body must be valid JSON"] });',
    "        return;",
    "      }",
    "      if (route.requestSchema) {",
    '        const validationErrors = validateValueAgainstSchema(parsedBody, route.requestSchema, "$");',
    "        if (validationErrors.length > 0) {",
    '          sendJson(res, 400, { error: "invalid_request_body", details: validationErrors });',
    "          return;",
    "        }",
    "      }",
    "    }",
    "  } else {",
    "    await drainRequestBody(req);",
    "  }",
    "",
    "  if (route.status === 204 || route.status === 304) {",
    "    const headers = { ...route.headers };",
    "    res.writeHead(route.status, headers);",
    "    res.end();",
    "    return;",
    "  }",
    "",
    '  const isHead = method === "HEAD";',
    '  if (route.bodyKind === "json") {',
    "    sendJson(",
    "      res,",
    "      route.status,",
    "      route.body,",
    '      { ...route.headers, "content-type": route.contentType },',
    "      isHead",
    "    );",
    "    return;",
    "  }",
    "",
    '  const bodyText = typeof route.body === "string" ? route.body : "";',
    "  const outHeaders = {",
    "    ...route.headers,",
    '    "content-type": route.contentType,',
    '    "content-length": String(Buffer.byteLength(bodyText, "utf8"))',
    "  };",
    "  res.writeHead(route.status, outHeaders);",
    "  res.end(isHead ? undefined : bodyText);",
    "});",
    "",
    "const listenPort = resolvePort();",
    "server.listen(listenPort, HOST, () => {",
    "  const addr = server.address();",
    '  const boundPort = addr && typeof addr === "object" ? addr.port : listenPort;',
    '  process.stdout.write(JSON.stringify({ ok: true, url: `http://${HOST}:${boundPort}` }) + "\\n");',
    "});",
    "",
    "for (const sig of ['SIGINT', 'SIGTERM']) {",
    "  process.on(sig, () => {",
    "    server.close(() => process.exit(0));",
    "    server.closeAllConnections?.();",
    "  });",
    "}",
    ""
  ];

  return lines.join("\n");
}

// ============================================================================
// Renderer 2: Strict TypeScript Express Server Scaffold (server.ts)
// ============================================================================

interface ExpressRouteGroup {
  method: string;
  expressPath: string;
  staticSegmentCount: number;
  paramCount: number;
  variants: CompiledServerRoute[];
}

function groupRoutesForExpress(routes: readonly CompiledServerRoute[]): ExpressRouteGroup[] {
  const map = new Map<string, ExpressRouteGroup>();
  for (const route of routes) {
    const key = `${route.method} ${route.expressPath}`;
    let group = map.get(key);
    if (!group) {
      group = {
        method: route.method,
        expressPath: route.expressPath,
        staticSegmentCount: route.staticSegmentCount,
        paramCount: route.paramCount,
        variants: []
      };
      map.set(key, group);
    }
    group.variants.push(route);
  }
  const groups = [...map.values()];
  // Register static paths before parameterized paths so Express matches specific routes first.
  groups.sort((a, b) => {
    const aStatic = a.paramCount === 0 ? 1 : 0;
    const bStatic = b.paramCount === 0 ? 1 : 0;
    if (aStatic !== bStatic) return bStatic - aStatic;
    if (a.staticSegmentCount !== b.staticSegmentCount) return b.staticSegmentCount - a.staticSegmentCount;
    return a.paramCount - b.paramCount;
  });
  return groups;
}

function expressMethodName(method: string): string {
  switch (method) {
    case "GET":
      return "get";
    case "POST":
      return "post";
    case "PUT":
      return "put";
    case "PATCH":
      return "patch";
    case "DELETE":
      return "delete";
    case "HEAD":
      return "head";
    case "OPTIONS":
      return "options";
    default:
      return "all";
  }
}

function renderExpressTsScaffold(model: NormalizedServerModel): string {
  const groups = groupRoutesForExpress(model.routes);

  const lines: string[] = [
    `// ${sanitizeCommentLine(model.title)} — Strict TypeScript Express Server Scaffold`,
    `// Generated by vibecode-anything (${model.routes.length} routes: ${model.httpCount} HTTP, ${model.webCount} Web; strict=${model.strict})`,
    "// Install dependencies: npm install express && npm install -D @types/express typescript",
    `// Run: PORT=${model.port} npx tsx server.ts`,
    "",
    'import express from "express";',
    'import type { NextFunction, Request, RequestHandler, Response } from "express";',
    "",
    'const HOST = "127.0.0.1";',
    `const DEFAULT_PORT = ${model.port};`,
    `const SERVER_TITLE = ${safeJsJson(model.title)};`,
    "",
    "export interface RequestBodySchema {",
    '  type: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";',
    "  required?: string[];",
    "  properties?: Record<string, RequestBodySchema>;",
    "  items?: RequestBodySchema;",
    "  additionalProperties?: boolean;",
    "}",
    "",
    "export interface RouteVariant {",
    "  id: string;",
    "  query: Record<string, string>;",
    "  status: number;",
    "  headers: Record<string, string>;",
    "  contentType: string;",
    '  bodyKind: "json" | "text" | "html" | "empty";',
    "  body: unknown;",
    "  requestSchema?: RequestBodySchema;",
    "}",
    "",
    "function resolvePort(): number {",
    "  const envVal = process.env.PORT;",
    '  if (envVal === undefined || envVal === "") return DEFAULT_PORT;',
    "  const parsed = Number(envVal);",
    "  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : DEFAULT_PORT;",
    "}",
    "",
    "function queryValuesForKey(queryObj: Request['query'], key: string): string[] {",
    "  const raw = queryObj[key];",
    "  if (typeof raw === 'string') return [raw];",
    "  if (Array.isArray(raw)) {",
    "    return raw.filter((item): item is string => typeof item === 'string');",
    "  }",
    "  return [];",
    "}",
    "",
    "function selectVariant(variants: readonly RouteVariant[], reqQuery: Request['query']): RouteVariant {",
    "  let best = variants[0];",
    "  let bestScore = -Infinity;",
    "  for (const variant of variants) {",
    "    const entries = Object.entries(variant.query);",
    "    let score = 0;",
    "    if (entries.length > 0) {",
    "      for (const [k, expected] of entries) {",
    "        const actual = queryValuesForKey(reqQuery, k);",
    "        if (!actual.includes(expected)) {",
    "          score = -1;",
    "          break;",
    "        }",
    "        score += 1;",
    "      }",
    "    }",
    "    if (score > bestScore) {",
    "      bestScore = score;",
    "      best = variant;",
    "    }",
    "  }",
    "  return best;",
    "}",
    "",
    "function sendVariantResponse(req: Request, res: Response, variant: RouteVariant): void {",
    "  for (const [k, v] of Object.entries(variant.headers)) {",
    "    res.setHeader(k, v);",
    "  }",
    "  if (variant.status === 204 || variant.status === 304) {",
    "    res.status(variant.status).end();",
    "    return;",
    "  }",
    '  res.setHeader("content-type", variant.contentType);',
    '  if (req.method.toUpperCase() === "HEAD") {',
    "    res.status(variant.status).end();",
    "    return;",
    "  }",
    '  if (variant.bodyKind === "json") {',
    "    res.status(variant.status).send(JSON.stringify(variant.body));",
    "    return;",
    "  }",
    '  res.status(variant.status).send(typeof variant.body === "string" ? variant.body : "");',
    "}"
  ];

  if (model.strict) {
    lines.push(
      "",
      "function validateValue(value: unknown, schema: RequestBodySchema, path: string): string[] {",
      "  const errors: string[] = [];",
      '  if (schema.type === "null") {',
      '    if (value !== null) errors.push(`${path}: expected null`);',
      "    return errors;",
      "  }",
      '  if (schema.type === "boolean") {',
      '    if (typeof value !== "boolean") errors.push(`${path}: expected boolean`);',
      "    return errors;",
      "  }",
      '  if (schema.type === "integer") {',
      '    if (typeof value !== "number" || !Number.isInteger(value)) errors.push(`${path}: expected integer`);',
      "    return errors;",
      "  }",
      '  if (schema.type === "number") {',
      '    if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${path}: expected number`);',
      "    return errors;",
      "  }",
      '  if (schema.type === "string") {',
      '    if (typeof value !== "string") errors.push(`${path}: expected string`);',
      "    return errors;",
      "  }",
      '  if (schema.type === "array") {',
      "    if (!Array.isArray(value)) {",
      '      errors.push(`${path}: expected array`);',
      "      return errors;",
      "    }",
      "    if (schema.items) {",
      "      for (let i = 0; i < value.length; i++) {",
      "        errors.push(...validateValue(value[i], schema.items, `${path}[${i}]`));",
      "      }",
      "    }",
      "    return errors;",
      "  }",
      '  if (value === null || typeof value !== "object" || Array.isArray(value)) {',
      '    errors.push(`${path}: expected object`);',
      "    return errors;",
      "  }",
      "  const record = value as Record<string, unknown>;",
      "  if (Array.isArray(schema.required)) {",
      "    for (const reqKey of schema.required) {",
      "      if (!Object.prototype.hasOwnProperty.call(record, reqKey)) {",
      '        errors.push(`${path}.${reqKey}: required`);',
      "      }",
      "    }",
      "  }",
      "  if (schema.properties) {",
      "    for (const [propKey, propSchema] of Object.entries(schema.properties)) {",
      "      if (Object.prototype.hasOwnProperty.call(record, propKey)) {",
      "        errors.push(...validateValue(record[propKey], propSchema, `${path}.${propKey}`));",
      "      }",
      "    }",
      "  }",
      "  if (schema.additionalProperties === false) {",
      "    const declared = schema.properties ?? {};",
      "    for (const key of Object.keys(record)) {",
      "      if (!Object.prototype.hasOwnProperty.call(declared, key)) {",
      '        errors.push(`${path}.${key}: unexpected additional property`);',
      "      }",
      "    }",
      "  }",
      "  return errors;",
      "}",
      "",
      "export function validateRequestBody(schema: RequestBodySchema): RequestHandler {",
      "  return (req: Request, res: Response, next: NextFunction): void => {",
      "    const errors = validateValue(req.body, schema, '$');",
      "    if (errors.length > 0) {",
      '      res.status(400).json({ error: "invalid_request_body", details: errors });',
      "      return;",
      "    }",
      "    next();",
      "  };",
      "}"
    );
  }

  lines.push(
    "",
    "export const app = express();",
    'app.use(express.json({ limit: "1mb" }));'
  );

  if (model.strict) {
    lines.push(
      "app.use((err: unknown, _req: Request, res: Response, next: NextFunction): void => {",
      "  if (err instanceof SyntaxError) {",
      '    res.status(400).json({ error: "invalid_request_body", details: ["$: body must be valid JSON"] });',
      "    return;",
      "  }",
      "  next(err);",
      "});"
    );
  }

  lines.push("");

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const fnMethod = expressMethodName(group.method);
    const variantsPayload = group.variants.map((v) => ({
      id: v.id,
      query: v.query,
      status: v.status,
      headers: v.headers,
      contentType: v.contentType,
      bodyKind: v.bodyKind,
      body: v.bodyKind === "json" ? v.jsonBody : v.textBody,
      ...(v.requestSchema ? { requestSchema: v.requestSchema } : {})
    }));
    const varName = `routeVariants_${i + 1}`;
    const firstDesc = sanitizeCommentLine(group.variants[0]?.description || `${group.method} ${group.expressPath}`);
    lines.push(`// ${group.method} ${sanitizeCommentLine(group.expressPath)} — ${firstDesc}`);
    lines.push(`const ${varName}: readonly RouteVariant[] = ${safeJsJson(variantsPayload, 2)};`);

    const singleStrictSchema =
      model.strict && group.variants.length === 1 && group.variants[0].requestSchema
        ? group.variants[0].requestSchema
        : undefined;

    if (singleStrictSchema) {
      lines.push(
        `app.${fnMethod}(`,
        `  ${safeJsJson(group.expressPath)},`,
        `  validateRequestBody(${safeJsJson(singleStrictSchema)}),`,
        "  (req: Request, res: Response): void => {",
        `    const variant = selectVariant(${varName}, req.query);`,
        "    sendVariantResponse(req, res, variant);",
        "  }",
        ");"
      );
    } else if (model.strict && group.variants.some((v) => v.requestSchema !== undefined)) {
      lines.push(
        `app.${fnMethod}(${safeJsJson(group.expressPath)}, (req: Request, res: Response): void => {`,
        `  const variant = selectVariant(${varName}, req.query);`,
        "  if (variant.requestSchema) {",
        "    const errors = validateValue(req.body, variant.requestSchema, '$');",
        "    if (errors.length > 0) {",
        '      res.status(400).json({ error: "invalid_request_body", details: errors });',
        "      return;",
        "    }",
        "  }",
        "  sendVariantResponse(req, res, variant);",
        "});"
      );
    } else {
      lines.push(
        `app.${fnMethod}(${safeJsJson(group.expressPath)}, (req: Request, res: Response): void => {`,
        `  const variant = selectVariant(${varName}, req.query);`,
        "  sendVariantResponse(req, res, variant);",
        "});"
      );
    }
    lines.push("");
  }

  lines.push(
    "app.use((req: Request, res: Response): void => {",
    "  res.status(404).json({",
    '    error: "not_found",',
    "    server: SERVER_TITLE,",
    "    method: req.method.toUpperCase(),",
    "    path: req.path",
    "  });",
    "});",
    "",
    "const listenPort = resolvePort();",
    "export const server = app.listen(listenPort, HOST, () => {",
    "  const addr = server.address();",
    '  const boundPort = addr && typeof addr === "object" ? addr.port : listenPort;',
    '  process.stdout.write(JSON.stringify({ ok: true, url: `http://${HOST}:${boundPort}` }) + "\\n");',
    "});",
    ""
  );

  return lines.join("\n");
}

// ============================================================================
// Renderer 3: Zero-Dep Python 3 ThreadingHTTPServer Scaffold (server.py)
// ============================================================================

function renderPythonHttpScaffold(model: NormalizedServerModel): string {
  const pyRoutes = model.routes.map((r) => ({
    id: r.id,
    kind: r.kind,
    method: r.method,
    path: r.path,
    segments: r.segments.map((s) =>
      s.isParam ? { is_param: true, name: s.paramName ?? "param" } : { is_param: false, value: s.raw }
    ),
    static_count: r.staticSegmentCount,
    param_count: r.paramCount,
    query: r.query,
    status: r.status,
    headers: r.headers,
    content_type: r.contentType,
    body_kind: r.bodyKind,
    body: r.bodyKind === "json" ? r.jsonBody : r.textBody,
    request_schema: r.requestSchema ?? null
  }));

  const lines: string[] = [
    "#!/usr/bin/env python3",
    `# ${sanitizeSingleLine(model.title, 160)} — Zero-Dependency Python 3 HTTP Server Scaffold`,
    `# Generated by vibecode-anything (${model.routes.length} routes: ${model.httpCount} HTTP, ${model.webCount} Web; strict=${model.strict})`,
    `# Run: PORT=${model.port} python3 server.py`,
    "",
    "import json",
    "import os",
    "import sys",
    "from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer",
    "from urllib.parse import parse_qs, urlsplit",
    "",
    'HOST = "127.0.0.1"',
    `DEFAULT_PORT = ${model.port}`,
    `STRICT_MODE = ${model.strict ? "True" : "False"}`,
    "MAX_BODY_BYTES = 1024 * 1024",
    `SERVER_TITLE = ${safePyString(model.title)}`,
    "",
    `ROUTES = ${toPythonLiteral(pyRoutes, 0)}`,
    "",
    "",
    "def resolve_port() -> int:",
    '    raw = os.environ.get("PORT", "")',
    '    if raw == "":',
    "        return DEFAULT_PORT",
    "    try:",
    "        port = int(raw)",
    "    except ValueError:",
    "        return DEFAULT_PORT",
    "    return port if 0 <= port <= 65535 else DEFAULT_PORT",
    "",
    "",
    "def split_pathname(pathname: str) -> list:",
    '    if not pathname or pathname == "/":',
    "        return []",
    '    return [seg for seg in pathname.split("/") if seg]',
    "",
    "",
    "def match_route_path(route: dict, req_segments: list):",
    '    segments = route["segments"]',
    "    if len(segments) != len(req_segments):",
    "        return None",
    "    params = {}",
    "    for seg, actual in zip(segments, req_segments):",
    '        if seg["is_param"]:',
    "            if not actual:",
    "                return None",
    '            params[seg["name"]] = actual',
    '        elif seg["value"] != actual:',
    "            return None",
    "    return params",
    "",
    "",
    "def score_query_match(route_query: dict, parsed_query: dict) -> int:",
    "    if not route_query:",
    "        return 0",
    "    matched = 0",
    "    for key, expected_val in route_query.items():",
    "        actual_values = parsed_query.get(key)",
    "        if not actual_values or expected_val not in actual_values:",
    "            return -1",
    "        matched += 1",
    "    return matched",
    "",
    "",
    "def select_route(method: str, pathname: str, parsed_query: dict):",
    "    req_segments = split_pathname(pathname)",
    "    best = None",
    "    best_path_rank = -10**9",
    "    best_query_score = -10**9",
    "    for route in ROUTES:",
    '        if route["method"] != method:',
    "            continue",
    "        params = match_route_path(route, req_segments)",
    "        if params is None:",
    "            continue",
    '        query_score = score_query_match(route["query"], parsed_query)',
    '        path_rank = (100000 if route["param_count"] == 0 else 0) + route["static_count"] * 100 - route["param_count"]',
    "        if path_rank > best_path_rank or (path_rank == best_path_rank and query_score > best_query_score):",
    "            best_path_rank = path_rank",
    "            best_query_score = query_score",
    "            best = (route, params)",
    "    return best",
    "",
    "",
    "def validate_value(value, schema: dict, path: str) -> list:",
    "    errors = []",
    "    if not isinstance(schema, dict):",
    "        return errors",
    '    expected_type = schema.get("type")',
    '    if expected_type == "null":',
    "        if value is not None:",
    '            errors.append(f"{path}: expected null")',
    "        return errors",
    '    if expected_type == "boolean":',
    "        if not isinstance(value, bool):",
    '            errors.append(f"{path}: expected boolean")',
    "        return errors",
    '    if expected_type == "integer":',
    "        if isinstance(value, bool) or not isinstance(value, int):",
    '            errors.append(f"{path}: expected integer")',
    "        return errors",
    '    if expected_type == "number":',
    "        if isinstance(value, bool) or not isinstance(value, (int, float)):",
    '            errors.append(f"{path}: expected number")',
    "        return errors",
    '    if expected_type == "string":',
    "        if not isinstance(value, str):",
    '            errors.append(f"{path}: expected string")',
    "        return errors",
    '    if expected_type == "array":',
    "        if not isinstance(value, list):",
    '            errors.append(f"{path}: expected array")',
    "            return errors",
    '        item_schema = schema.get("items")',
    "        if isinstance(item_schema, dict):",
    "            for idx, item in enumerate(value):",
    '                errors.extend(validate_value(item, item_schema, f"{path}[{idx}]"))',
    "        return errors",
    '    if expected_type == "object":',
    "        if not isinstance(value, dict):",
    '            errors.append(f"{path}: expected object")',
    "            return errors",
    '        for req_key in schema.get("required") or []:',
    "            if req_key not in value:",
    '                errors.append(f"{path}.{req_key}: required")',
    '        props = schema.get("properties") or {}',
    "        for prop_key, prop_schema in props.items():",
    "            if prop_key in value:",
    '                errors.extend(validate_value(value[prop_key], prop_schema, f"{path}.{prop_key}"))',
    '        if schema.get("additionalProperties") is False:',
    "            for key in value.keys():",
    "                if key not in props:",
    '                    errors.append(f"{path}.{key}: unexpected additional property")',
    "    return errors",
    "",
    "",
    "class ScaffoldHandler(BaseHTTPRequestHandler):",
    "    def log_message(self, format, *args):",
    "        return",
    "",
    "    def _send_bytes(self, status: int, content_type: str, payload: bytes, extra_headers=None, is_head=False):",
    "        self.send_response(status)",
    "        if extra_headers:",
    "            for k, v in extra_headers.items():",
    '                if k.lower() in ("content-type", "content-length"):',
    "                    continue",
    "                self.send_header(k, str(v))",
    "        if status not in (204, 304):",
    '            self.send_header("Content-Type", content_type)',
    '            self.send_header("Content-Length", str(len(payload)))',
    "        self.end_headers()",
    "        if status not in (204, 304) and not is_head:",
    "            self.wfile.write(payload)",
    "",
    "    def _handle_request(self, method: str):",
    "        parsed = urlsplit(self.path or '/')",
    '        pathname = parsed.path or "/"',
    "        parsed_query = parse_qs(parsed.query, keep_blank_values=True)",
    '        is_head = method == "HEAD"',
    "",
    "        content_length = 0",
    '        raw_len = self.headers.get("Content-Length")',
    "        if raw_len:",
    "            try:",
    "                content_length = max(0, int(raw_len))",
    "            except ValueError:",
    "                content_length = 0",
    "        raw_body = b''",
    "        if content_length > 0:",
    "            if content_length > MAX_BODY_BYTES:",
    '                err_bytes = json.dumps({"error": "invalid_request_body", "details": ["Request body too large"]}).encode("utf-8")',
    '                self._send_bytes(400, "application/json; charset=utf-8", err_bytes, is_head=is_head)',
    "                return",
    "            raw_body = self.rfile.read(content_length)",
    "",
    "        match = select_route(method, pathname, parsed_query)",
    "        if match is None:",
    "            not_found = json.dumps({",
    '                "error": "not_found",',
    '                "server": SERVER_TITLE,',
    '                "method": method,',
    '                "path": pathname,',
    '            }).encode("utf-8")',
    '            self._send_bytes(404, "application/json; charset=utf-8", not_found, is_head=is_head)',
    "            return",
    "",
    "        route, _params = match",
    '        req_schema = route.get("request_schema")',
    "        if STRICT_MODE and req_schema is not None:",
    '            text = raw_body.decode("utf-8", errors="replace").strip()',
    "            if not text:",
    '                err = json.dumps({"error": "invalid_request_body", "details": ["$: request body is required"]}).encode("utf-8")',
    '                self._send_bytes(400, "application/json; charset=utf-8", err, is_head=is_head)',
    "                return",
    "            try:",
    "                parsed_body = json.loads(text)",
    "            except json.JSONDecodeError:",
    '                err = json.dumps({"error": "invalid_request_body", "details": ["$: body must be valid JSON"]}).encode("utf-8")',
    '                self._send_bytes(400, "application/json; charset=utf-8", err, is_head=is_head)',
    "                return",
    '            errors = validate_value(parsed_body, req_schema, "$")',
    "            if errors:",
    '                err = json.dumps({"error": "invalid_request_body", "details": errors}).encode("utf-8")',
    '                self._send_bytes(400, "application/json; charset=utf-8", err, is_head=is_head)',
    "                return",
    "",
    '        status = route["status"]',
    '        if status in (204, 304):',
    '            self._send_bytes(status, route["content_type"], b"", extra_headers=route["headers"], is_head=is_head)',
    "            return",
    "",
    '        if route["body_kind"] == "json":',
    '            payload = json.dumps(route["body"]).encode("utf-8")',
    "        else:",
    '            body_val = route["body"] if isinstance(route["body"], str) else ""',
    '            payload = body_val.encode("utf-8")',
    '        self._send_bytes(status, route["content_type"], payload, extra_headers=route["headers"], is_head=is_head)',
    "",
    '    def do_GET(self): self._handle_request("GET")',
    '    def do_POST(self): self._handle_request("POST")',
    '    def do_PUT(self): self._handle_request("PUT")',
    '    def do_PATCH(self): self._handle_request("PATCH")',
    '    def do_DELETE(self): self._handle_request("DELETE")',
    '    def do_HEAD(self): self._handle_request("HEAD")',
    '    def do_OPTIONS(self): self._handle_request("OPTIONS")',
    "",
    "",
    "def main() -> None:",
    "    port = resolve_port()",
    "    httpd = ThreadingHTTPServer((HOST, port), ScaffoldHandler)",
    "    bound_port = httpd.server_address[1]",
    '    print(json.dumps({"ok": True, "url": f"http://{HOST}:{bound_port}"}), flush=True)',
    "    try:",
    "        httpd.serve_forever()",
    "    except KeyboardInterrupt:",
    "        pass",
    "    finally:",
    "        httpd.server_close()",
    "",
    "",
    'if __name__ == "__main__":',
    "    main()",
    ""
  ];

  return lines.join("\n");
}

// ============================================================================
// Public Export API, Atomic Writer & Pretty Terminal Formatter
// ============================================================================

function formatMeta(format: ServerExportFormat): { fileExtension: string; defaultFileName: string } {
  switch (format) {
    case "node-http":
      return { fileExtension: ".mjs", defaultFileName: "server.mjs" };
    case "express-ts":
      return { fileExtension: ".ts", defaultFileName: "server.ts" };
    case "python-http":
      return { fileExtension: ".py", defaultFileName: "server.py" };
  }
}

/**
 * Export a ContractV02 into a runnable standalone server scaffold
 * (`node-http`, `express-ts`, or `python-http`) with 100% holdout invisibility
 * and Day-1 secret/injection/prototype-pollution hardening.
 */
export function exportServerScaffold(
  contract: ContractV02,
  options: ExportServerOptions = {}
): ExportServerResult {
  const safeOptions: ExportServerOptions = isPlainObject(options) ? options : {};
  const formatRaw = safeOptions.format ?? "node-http";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported server export format "${sanitizeSingleLine(String(formatRaw), 64)}". Supported formats: node-http, express-ts, python-http.`,
      { fallbackHint: 'Pass format: "node-http", "express-ts", or "python-http".' }
    );
  }
  const format = formatRaw as ServerExportFormat;
  const model = normalizeServerModel(contract, safeOptions);
  const { fileExtension, defaultFileName } = formatMeta(format);

  let content: string;
  if (format === "express-ts") {
    content = renderExpressTsScaffold(model);
  } else if (format === "python-http") {
    content = renderPythonHttpScaffold(model);
  } else {
    content = renderNodeHttpScaffold(model);
  }

  return {
    format,
    content,
    fileExtension,
    defaultFileName,
    routeCount: model.routes.length,
    httpCount: model.httpCount,
    webCount: model.webCount,
    skippedInvariants: model.skippedInvariants,
    warnings: model.warnings
  };
}

/**
 * Generate and atomically write a server scaffold to disk via temp file + rename.
 * Validates `outPath` upfront before running compilation or touching the filesystem.
 */
export function writeServerScaffold(
  contract: ContractV02,
  outPath: string,
  options: ExportServerOptions = {}
): ExportServerResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeServerScaffold requires a valid non-empty outPath without NUL bytes.",
      { fallbackHint: "Pass a file path such as ./server.mjs, ./server.ts, or ./server.py." }
    );
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Cannot write server scaffold: "${sanitizeSingleLine(resolvedOut, 240)}" is a directory.`,
      { fallbackHint: "Pass a file path (for example `./server.mjs`), not a directory." }
    );
  }

  const result = exportServerScaffold(contract, options);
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
 * Format a concise, sanitized terminal summary for a server scaffold export result.
 */
export function formatPrettyServerExport(
  result: ExportServerResult,
  outPath?: string,
  color = false
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[SERVER EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const fmtLabel =
    result.format === "express-ts"
      ? "Express TypeScript"
      : result.format === "python-http"
        ? "Python HTTP"
        : "Node.js HTTP";
  const safeExt = sanitizeSingleLine(result.fileExtension || "", 16);
  lines.push(`${banner} ${style(fmtLabel, ANSI.bold, useColor)} (${safeExt})`);

  const effectiveOut =
    (typeof outPath === "string" && outPath.trim()) ||
    (typeof result.outPath === "string" && result.outPath.trim()) ||
    "";
  if (effectiveOut) {
    lines.push(`Output:          ${sanitizeSingleLine(effectiveOut, 240)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const routeCountStr = style(
    `${result.routeCount} ${result.routeCount === 1 ? "route" : "routes"}`,
    result.routeCount > 0 ? ANSI.green : ANSI.yellow,
    useColor
  );
  const summaryParts = [
    routeCountStr,
    `${result.httpCount} HTTP`,
    `${result.webCount} Web`
  ];
  if (Array.isArray(result.skippedInvariants) && result.skippedInvariants.length > 0) {
    summaryParts.push(`${result.skippedInvariants.length} skipped`);
  }
  summaryParts.push(`${totalBytes} bytes`);
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings.slice(0, MAX_PRETTY_WARNINGS)) {
      lines.push(`  - ${style(sanitizeSingleLine(warning, 200), ANSI.yellow, useColor)}`);
    }
    if (result.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${style(`... and ${result.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
