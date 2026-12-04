import http from "node:http";
import net from "node:net";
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

export interface MockServerOptions {
  host?: string;
  port?: number;
  strictQuery?: boolean;
}

export interface MockRouteSpec {
  invariantId: string;
  method: string;
  path: string;
  query: Record<string, string>;
  status: number;
  headers: Record<string, string>;
  body: string;
  contentType: string;
}

export interface MockServerHandle {
  server: http.Server;
  url: string;
  host: string;
  port: number;
  routes: MockRouteSpec[];
  skippedIds: string[];
  excludedHoldoutCount: number;
  close(): Promise<void>;
}

export interface FormatPrettyMockServerOptions {
  color?: boolean;
}

export interface CompiledMockRoutes {
  routes: MockRouteSpec[];
  skippedIds: string[];
  excludedHoldoutCount: number;
}

export interface CreatedMockServer extends CompiledMockRoutes {
  server: http.Server;
}

const MAX_SYNTH_DEPTH = 16;
const MAX_SYNTH_NODES = 1024;
const MAX_ARRAY_ITEMS = 32;
const MAX_OBJECT_EXTRA_KEYS = 32;
const MAX_JSON_PATH_INDEX = 64;
const MAX_PRETTY_ROUTES = 20;
const MAX_PRETTY_SKIPPED = 12;

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const EXTRA_SENSITIVE_HEADER_RE =
  /^(?:api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]access[_-]token|x[_-]session[_-]token|x[_-]secret|x[_-](?:csrf|xsrf)[_-]token|csrf[_-]token|xsrf[_-]token|authorization|proxy[_-]authorization|cookie|set[_-]cookie)$/i;

const EXTRA_SENSITIVE_QUERY_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]access[_-]token|x[_-]session[_-]token|x[_-]secret|x[_-](?:csrf|xsrf)[_-]token|csrf[_-]token|xsrf[_-]token|secret|client[_-]?secret|password|passwd|passphrase|auth|jwt|session[_-]?id|sig|signature|private[_-]?key|authorization|cookie|credential|credentials)$/i;

const SENSITIVE_OBJECT_KEY_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer)/i;

const HEADER_AUTH_VALUE_RE = /\b(?:bearer|basic|token|digest|apikey)\s+\S+/i;
const SAFE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const TRANSPORT_SKIP_HEADERS = new Set<string>(["content-length", "transfer-encoding", "connection"]);

const VAULT_PATH_RE = /(?:[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;
const INLINE_BEARER_RE = /\b(Bearer)\s+\S+/gi;
const INLINE_BASIC_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE = /\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{6,}/gi;
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9._~+/=:-]{6,}|[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*)/gi;

const SAFE_HTML_TAG_RE = /^[a-z][a-z0-9-]*$/;
const DISALLOWED_LANDMARK_TAGS = new Set<string>(["html", "head", "body", "title", "script", "style", "iframe", "object", "embed"]);
const LANDMARK_EXTRACTOR_TAGS = new Set<string>(["header", "nav", "main", "footer", "h1", "h2", "form", "table", "ul"]);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m"
} as const;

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

function sanitizeUrlInText(rawUrl: string): string {
  const withoutVault = rawUrl.replace(VAULT_PATH_RE, "[REDACTED_VAULT]");
  const withoutAuth = withoutVault.replace(URL_CREDENTIALS_RE, "$1[REDACTED]@");
  try {
    const parsed = new URL(withoutAuth);
    parsed.username = "";
    parsed.password = "";
    const safeParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      const trimmedKey = k.trim();
      if (!trimmedKey || isForbiddenKey(trimmedKey) || isSensitiveQueryName(trimmedKey)) continue;
      if (HEADER_AUTH_VALUE_RE.test(v)) continue;
      safeParams.append(k, v.replace(VAULT_PATH_RE, "[REDACTED_VAULT]"));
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
  return raw
    .replace(/\0/g, "")
    .replace(VAULT_PATH_RE, "[REDACTED_VAULT]")
    .replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match))
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]@")
    .replace(INLINE_BEARER_RE, "$1 [REDACTED]")
    .replace(INLINE_BASIC_RE, "$1 [REDACTED]")
    .replace(INLINE_SCHEME_TOKEN_RE, "$1 [REDACTED]")
    .replace(INLINE_DIGEST_TOKEN_RE, "$1 [REDACTED]");
}

function sanitizeSingleLine(raw: string): string {
  return sanitizeText(raw)
    .replace(/[\r\n\0\u2028\u2029]+/g, " ")
    .trim();
}

function sanitizeHeaderValue(raw: string): string {
  return sanitizeSingleLine(raw)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[^\x09\x20-\x7e\xa0-\xff]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeJsonValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > MAX_SYNTH_DEPTH) return null;
  if (typeof value === "string") return sanitizeText(value);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value !== "object") return null;

  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeJsonValue(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenKey(k) || v === undefined) continue;
      if (SENSITIVE_OBJECT_KEY_RE.test(k) && typeof v === "string") {
        out[k] = "[REDACTED]";
        continue;
      }
      out[k] = sanitizeJsonValue(v, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(raw: string): string {
  return escapeHtmlText(raw)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parsePathAndQuery(
  rawPath: string | undefined,
  extraQuery?: Record<string, string | number | boolean>
): { path: string; query: Record<string, string> } {
  let pathname = "/";
  const query: Record<string, string> = {};
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";

  if (trimmed) {
    try {
      let parsed: URL;
      if (/^https?:\/\//i.test(trimmed)) {
        parsed = new URL(trimmed);
      } else {
        const cleanStart = trimmed.startsWith("/") ? trimmed.replace(/^\/+/, "/") : `/${trimmed}`;
        parsed = new URL(cleanStart, "http://mock.local");
      }
      pathname = sanitizeText(parsed.pathname || "/");
      for (const [k, v] of parsed.searchParams.entries()) {
        if (!k || isForbiddenKey(k) || isSensitiveQueryName(k)) continue;
        query[k] = sanitizeText(v);
      }
    } catch {
      const sanitizedRaw = sanitizeText(
        trimmed
          .replace(URL_CREDENTIALS_RE, "$1")
          .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/i, "")
      );
      const noHash = sanitizedRaw.split("#")[0] || "/";
      const qIdx = noHash.indexOf("?");
      const pathPart = (qIdx >= 0 ? noHash.slice(0, qIdx) : noHash).replace(/[\r\n\0\x00-\x1f\x7f]+/g, "");
      pathname = sanitizeText(pathPart.startsWith("/") ? pathPart.replace(/^\/+/, "/") : `/${pathPart || ""}`);
      if (qIdx >= 0) {
        const params = new URLSearchParams(noHash.slice(qIdx + 1));
        for (const [k, v] of params.entries()) {
          if (!k || isForbiddenKey(k) || isSensitiveQueryName(k)) continue;
          query[k] = sanitizeText(v);
        }
      }
    }
  }

  if (isPlainObject(extraQuery)) {
    for (const [k, v] of Object.entries(extraQuery)) {
      if (!k || isForbiddenKey(k) || isSensitiveQueryName(k) || v === undefined || v === null) continue;
      query[k] = sanitizeText(String(v));
    }
  }

  return { path: pathname || "/", query };
}

function resolveExpectedStatus(expectedStatus: number | number[] | undefined): number {
  if (typeof expectedStatus === "number" && Number.isInteger(expectedStatus) && expectedStatus >= 100 && expectedStatus <= 599) {
    return expectedStatus;
  }
  if (Array.isArray(expectedStatus)) {
    for (const candidate of expectedStatus) {
      if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
        return candidate;
      }
    }
  }
  return 200;
}

function sanitizeResponseHeaders(rawHeaders: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(rawHeaders)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
    if (isForbiddenKey(rawKey) || rawVal === undefined || rawVal === null) continue;
    const key = rawKey.trim().toLowerCase();
    if (!key || isForbiddenKey(key) || !SAFE_HEADER_NAME_RE.test(key)) continue;
    if (TRANSPORT_SKIP_HEADERS.has(key)) continue;
    if (isSensitiveHeaderName(key)) continue;
    const valStr = String(rawVal);
    if (HEADER_AUTH_VALUE_RE.test(valStr)) continue;
    const cleaned = sanitizeHeaderValue(valStr);
    if (!cleaned) continue;
    out[key] = cleaned;
  }
  return out;
}

function canonicalJson(v: unknown, seen = new WeakSet<object>()): string {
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
      if (obj[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k], seen)}`);
    }
    seen.delete(v);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(v));
}

function mergeTwoSchemas(a: JsonSchema, b: JsonSchema, depth = 0): JsonSchema {
  if (depth > MAX_SYNTH_DEPTH) return { ...a };
  const merged: JsonSchema = {};

  // Merge types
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
  if (a.uniqueItems === true || b.uniqueItems === true) {
    merged.uniqueItems = true;
  }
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
    const props: Record<string, JsonSchema> = {};
    if (isPlainObject(a.properties)) {
      for (const [k, sub] of Object.entries(a.properties)) {
        if (isForbiddenKey(k)) continue;
        props[k] = sub as JsonSchema;
      }
    }
    if (isPlainObject(b.properties)) {
      for (const [k, sub] of Object.entries(b.properties)) {
        if (isForbiddenKey(k)) continue;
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

  return merged;
}

function flattenAllOf(schema: JsonSchema, depth = 0): JsonSchema {
  if (depth > MAX_SYNTH_DEPTH || !Array.isArray(schema.allOf) || schema.allOf.length === 0) {
    return schema;
  }
  const rest: JsonSchema = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "allOf" || isForbiddenKey(k)) continue;
    rest[k] = v;
  }
  let acc: JsonSchema = rest;
  for (const sub of schema.allOf) {
    if (!isPlainObject(sub)) continue;
    const flatSub = flattenAllOf(sub as JsonSchema, depth + 1);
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

  // Lightweight deterministic sample generator for simple anchored regex patterns
  let src = pattern.trim();
  if (src.startsWith("^")) src = src.slice(1);
  if (src.endsWith("$")) src = src.slice(0, -1);

  // Pick first top-level alternation branch if simple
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

    // Read optional quantifier
    let repeat = 1;
    if (i < src.length) {
      const q = src[i];
      if (q === "+") {
        repeat = 1;
        i += 1;
      } else if (q === "*" || q === "?") {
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
      if (i < src.length && src[i] === "?") i += 1; // non-greedy modifier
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
    if (matched !== null) {
      return matched;
    }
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
      if (suffix.length >= maxLen) {
        value = suffix.slice(-maxLen);
      } else {
        value = value.slice(0, maxLen - suffix.length) + suffix;
      }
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
      k = Math.min(kLo + variantIndex, kHi);
      if (k < kLo) k = kLo;
    } else if (Number.isFinite(lo)) {
      k = kLo + variantIndex;
    } else if (Number.isFinite(hi)) {
      k = kHi - variantIndex;
    } else {
      k = variantIndex === 0 ? 1 : variantIndex + 1;
    }
    const candidate = isInt ? Math.round(k * unitStep) : Number((k * unitStep).toPrecision(12));
    if (isValid(candidate)) return candidate;
  }

  let candidate: number;
  if (Number.isFinite(lo) && Number.isFinite(hi)) {
    if (isInt) {
      const intLo = Math.ceil(lo);
      const intHi = Math.floor(hi);
      candidate = Math.min(intLo + variantIndex, intHi);
    } else {
      const span = hi - lo;
      if (hasExMin || hasExMax) {
        const frac = (variantIndex + 1) / (variantIndex + 2);
        candidate = lo + span * frac;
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
    candidate = isInt ? variantIndex + 1 : variantIndex + 1;
  }

  if (isInt) candidate = Math.round(candidate);
  return candidate;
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

interface SynthState {
  seen: WeakSet<object>;
  nodes: number;
}

function cycleFallbackForSchema(rawSchema: unknown, isRoot: boolean): unknown {
  const primaryType = isPlainObject(rawSchema) ? inferSchemaType(rawSchema as JsonSchema, isRoot) : isRoot ? "object" : "string";
  if (primaryType === "object") return {};
  if (primaryType === "array") return [];
  if (primaryType === "integer" || primaryType === "number") return 0;
  if (primaryType === "boolean") return false;
  if (primaryType === "null") return null;
  return "sample";
}

function synthesizeFromJsonSchema(
  rawSchema: JsonSchema,
  depth = 0,
  variantIndex = 0,
  isRoot = true,
  state: SynthState = { seen: new WeakSet<object>(), nodes: 0 }
): unknown {
  if (
    depth > MAX_SYNTH_DEPTH ||
    !isPlainObject(rawSchema) ||
    state.nodes >= MAX_SYNTH_NODES ||
    state.seen.has(rawSchema)
  ) {
    return cycleFallbackForSchema(rawSchema, isRoot);
  }

  state.nodes += 1;
  state.seen.add(rawSchema);
  try {
    const schema = flattenAllOf(rawSchema, depth);

    if (schema.const !== undefined) {
      return sanitizeJsonValue(schema.const);
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const start = variantIndex % schema.enum.length;
      for (let offset = 0; offset < schema.enum.length; offset++) {
        const candidate = sanitizeJsonValue(schema.enum[(start + offset) % schema.enum.length]);
        if (validateJsonSchema(candidate, schema).length === 0) {
          return candidate;
        }
      }
      return sanitizeJsonValue(schema.enum[start]);
    }

    if (variantIndex === 0 && schema.example !== undefined) {
      const candidate = sanitizeJsonValue(schema.example);
      if (validateJsonSchema(candidate, schema).length === 0) {
        return candidate;
      }
    }

    if (variantIndex === 0 && schema.default !== undefined) {
      const candidate = sanitizeJsonValue(schema.default);
      if (validateJsonSchema(candidate, schema).length === 0) {
        return candidate;
      }
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const baseWithoutOneOf: JsonSchema = {};
      for (const [k, v] of Object.entries(schema)) {
        if (k === "oneOf" || isForbiddenKey(k)) continue;
        baseWithoutOneOf[k] = v;
      }
      for (const sub of schema.oneOf) {
        if (!isPlainObject(sub) || state.seen.has(sub)) continue;
        const combined = mergeTwoSchemas(baseWithoutOneOf, sub as JsonSchema, depth + 1);
        const candidate = synthesizeFromJsonSchema(combined, depth + 1, variantIndex, isRoot, state);
        if (validateJsonSchema(candidate, schema).length === 0) {
          return candidate;
        }
      }
      const firstSub = schema.oneOf.find((s) => isPlainObject(s) && !state.seen.has(s));
      if (firstSub) {
        return synthesizeFromJsonSchema(mergeTwoSchemas(baseWithoutOneOf, firstSub, depth + 1), depth + 1, variantIndex, isRoot, state);
      }
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const baseWithoutAnyOf: JsonSchema = {};
      for (const [k, v] of Object.entries(schema)) {
        if (k === "anyOf" || isForbiddenKey(k)) continue;
        baseWithoutAnyOf[k] = v;
      }
      for (const sub of schema.anyOf) {
        if (!isPlainObject(sub) || state.seen.has(sub)) continue;
        const combined = mergeTwoSchemas(baseWithoutAnyOf, sub as JsonSchema, depth + 1);
        const candidate = synthesizeFromJsonSchema(combined, depth + 1, variantIndex, isRoot, state);
        if (validateJsonSchema(candidate, schema).length === 0) {
          return candidate;
        }
      }
      const firstSub = schema.anyOf.find((s) => isPlainObject(s) && !state.seen.has(s));
      if (firstSub) {
        return synthesizeFromJsonSchema(mergeTwoSchemas(baseWithoutAnyOf, firstSub, depth + 1), depth + 1, variantIndex, isRoot, state);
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
          if (count === 0 && maxItems > 0 && schema.items !== undefined) {
            count = 1;
          }
          count = Math.min(count, maxItems, MAX_ARRAY_ITEMS);

          const result: unknown[] = [];
          const seenCanon = new Set<string>();
          for (let i = 0; i < count; i++) {
            const itemSchema: JsonSchema = Array.isArray(schema.items)
              ? (isPlainObject(schema.items[i]) ? (schema.items[i] as JsonSchema) : {})
              : isPlainObject(schema.items)
                ? (schema.items as JsonSchema)
                : { type: "string" };
            let attemptVariant = vIdx * MAX_ARRAY_ITEMS + i;
            let item = synthesizeFromJsonSchema(itemSchema, depth + 1, attemptVariant, false, state);
            if (schema.uniqueItems === true) {
              let tries = 0;
              while (seenCanon.has(canonicalJson(item)) && tries < 16) {
                tries += 1;
                attemptVariant += 1;
                item = synthesizeFromJsonSchema(itemSchema, depth + 1, attemptVariant, false, state);
              }
              seenCanon.add(canonicalJson(item));
            }
            result.push(item);
          }
          return result;
        }
        case "object":
        default: {
          const out: Record<string, unknown> = {};
          const declaredProps = isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : {};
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
            out[key] = synthesizeFromJsonSchema(propSchema, depth + 1, vIdx, false, state);
          }

          for (const [key, propSchema] of Object.entries(declaredProps)) {
            if (Object.keys(out).length >= maxProps) break;
            if (isForbiddenKey(key) || hasOwn(out, key)) continue;
            out[key] = synthesizeFromJsonSchema(propSchema, depth + 1, vIdx, false, state);
          }

          if (schema.additionalProperties !== false && Object.keys(out).length < minProps) {
            const extraSchema: JsonSchema = isPlainObject(schema.additionalProperties)
              ? (schema.additionalProperties as JsonSchema)
              : { type: "string" };
            let idx = 1;
            while (Object.keys(out).length < minProps && Object.keys(out).length < maxProps && idx <= MAX_OBJECT_EXTRA_KEYS) {
              const key = `field_${idx}`;
              idx += 1;
              if (!hasOwn(out, key)) {
                out[key] = synthesizeFromJsonSchema(extraSchema, depth + 1, vIdx + idx, false, state);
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
    state.seen.delete(rawSchema);
  }
}

function deepMergeJson(base: unknown, overlay: unknown, depth = 0): unknown {
  if (depth > MAX_SYNTH_DEPTH) return sanitizeJsonValue(overlay);
  const cleanOverlay = sanitizeJsonValue(overlay);

  if (Array.isArray(cleanOverlay)) {
    if (!Array.isArray(base)) return cleanOverlay;
    const merged = base.slice();
    for (let i = 0; i < cleanOverlay.length; i++) {
      merged[i] = i < merged.length ? deepMergeJson(merged[i], cleanOverlay[i], depth + 1) : cleanOverlay[i];
    }
    return merged;
  }

  if (isPlainObject(cleanOverlay)) {
    const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(cleanOverlay)) {
      if (isForbiddenKey(k) || v === undefined) continue;
      out[k] = hasOwn(out, k) ? deepMergeJson(out[k], v, depth + 1) : v;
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
  let container: Record<string, unknown> | unknown[];
  if (typeof first === "number") {
    container = Array.isArray(root) ? root : [];
  } else {
    container = isPlainObject(root) ? root : {};
  }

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
        arr[tok] = {};
      }
      cur = arr[tok] as Record<string, unknown> | unknown[];
    } else {
      const obj = cur as Record<string, unknown>;
      const existing = obj[tok];
      if (typeof nextTok === "number") {
        if (!Array.isArray(existing)) obj[tok] = [];
      } else if (!isPlainObject(existing)) {
        obj[tok] = {};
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

function applyJsonPathAssertions(root: unknown, assertions: readonly JsonPathAssertion[]): unknown {
  let current = root;
  for (const assertion of assertions) {
    if (!isPlainObject(assertion) || typeof assertion.path !== "string") continue;
    const tokens = tokenizeJsonPath(assertion.path);
    if (!tokens) continue;

    if (hasOwn(assertion as unknown as Record<string, unknown>, "equals")) {
      const lastTok = tokens[tokens.length - 1];
      const rawVal = assertion.equals;
      const sanitizedVal =
        typeof lastTok === "string" && SENSITIVE_OBJECT_KEY_RE.test(lastTok) && typeof rawVal === "string"
          ? "[REDACTED]"
          : sanitizeJsonValue(rawVal);
      current = setJsonPathValue(current, tokens, sanitizedVal);
    } else if (hasOwn(assertion as unknown as Record<string, unknown>, "matches") && typeof assertion.matches === "string") {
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
  headers: Record<string, string>
): { body: string; contentType: string } {
  const expected = invariant.expected || {};
  const headerContentType = headers["content-type"];

  if (typeof expected.bodyExact === "string") {
    const rawTrimmed = expected.bodyExact.trim();
    if (rawTrimmed.startsWith("{") || rawTrimmed.startsWith("[")) {
      try {
        const parsedExact = JSON.parse(rawTrimmed);
        const body = JSON.stringify(sanitizeJsonValue(parsedExact));
        return { body, contentType: headerContentType || "application/json; charset=utf-8" };
      } catch {
        // Not valid JSON; fall through to text sanitization
      }
    }
    const body = sanitizeText(expected.bodyExact);
    return { body, contentType: inferContentTypeForExactBody(body, headerContentType) };
  }

  const hasJsonSchema = isPlainObject(expected.jsonSchema);
  const hasJsonSubset = expected.jsonSubset !== undefined;
  const hasJsonPaths = Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0;

  if (hasJsonSchema || hasJsonSubset || hasJsonPaths) {
    let payload: unknown;
    if (hasJsonSchema) {
      payload = synthesizeFromJsonSchema(expected.jsonSchema!, 0, 0, true);
    } else if (hasJsonSubset) {
      payload = sanitizeJsonValue(expected.jsonSubset);
    } else {
      const firstPath = expected.jsonPaths![0]?.path;
      payload = typeof firstPath === "string" && firstPath.startsWith("$[") ? [] : {};
    }

    if (hasJsonSchema && hasJsonSubset) {
      payload = deepMergeJson(payload, expected.jsonSubset);
    }

    if (hasJsonPaths) {
      payload = applyJsonPathAssertions(payload, expected.jsonPaths!);
    }

    payload = sanitizeJsonValue(payload);

    return {
      body: JSON.stringify(payload),
      contentType: headerContentType || "application/json; charset=utf-8"
    };
  }

  const containsList =
    typeof expected.bodyContains === "string"
      ? (expected.bodyContains.length > 0 ? [expected.bodyContains] : [])
      : Array.isArray(expected.bodyContains)
        ? expected.bodyContains.filter((s): s is string => typeof s === "string" && s.length > 0)
        : [];
  if (containsList.length > 0) {
    return {
      body: containsList.map((snippet) => sanitizeText(snippet)).join("\n"),
      contentType: headerContentType || "text/plain; charset=utf-8"
    };
  }

  if (status === 204 || status === 304) {
    return {
      body: "",
      contentType: headerContentType || "text/plain; charset=utf-8"
    };
  }

  return {
    body: "{}",
    contentType: headerContentType || "application/json; charset=utf-8"
  };
}

function renderLandmarkHtml(landmark: WebLandmark, extraInnerHtml = ""): string {
  const rawTag = String(landmark.tag || "").trim().toLowerCase();
  if (!rawTag || !SAFE_HTML_TAG_RE.test(rawTag) || DISALLOWED_LANDMARK_TAGS.has(rawTag)) {
    return "";
  }
  const text = typeof landmark.textContains === "string" && landmark.textContains.length > 0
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
  const name = typeof item.name === "string" && item.name.trim().length > 0 ? sanitizeText(item.name.trim()) : "";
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

function synthesizeWebRouteHtml(contract: ContractV02, invariant: Invariant): string {
  const expected = invariant.expected || {};
  const rawTitle =
    (typeof expected.titleContains === "string" && expected.titleContains.length > 0
      ? expected.titleContains
      : undefined) ||
    (typeof contract.target?.name === "string" && contract.target.name.length > 0
      ? contract.target.name
      : undefined) ||
    "vibecode mock";
  const title = sanitizeText(rawTitle);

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
        // Preserve <p>-only landmark extraction while still exposing interactive controls
        bodyLines.push(`  <div data-mock-controls="true">\n${interactiveHtml}\n  </div>`);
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

export function compileMockRoutes(contract: ContractV02): CompiledMockRoutes {
  if (!isPlainObject(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError("CONTRACT_INVALID", "Contract must be a plain object with an invariants array");
  }

  const routes: MockRouteSpec[] = [];
  const skippedIds: string[] = [];
  let excludedHoldoutCount = 0;

  for (let i = 0; i < contract.invariants.length; i++) {
    const inv = contract.invariants[i];
    if (!isPlainObject(inv)) continue;

    // Holdout zero-leakage: never compile, serve, or list in skippedIds
    if (inv.holdout === true) {
      excludedHoldoutCount += 1;
      continue;
    }

    const id = typeof inv.id === "string" && inv.id.length > 0 ? inv.id : `inv-${i + 1}`;
    const type = typeof inv.type === "string" ? inv.type : "";
    const input = isPlainObject(inv.input) ? inv.input : {};
    const expected = isPlainObject(inv.expected) ? inv.expected : {};

    if (type === "http") {
      const rawMethod = typeof input.method === "string" ? input.method.trim().toUpperCase() : "GET";
      const method = /^[A-Z]{2,16}$/.test(rawMethod) ? rawMethod : "GET";
      const rawPath =
        (typeof input.path === "string" && input.path.trim() ? input.path : undefined) ??
        (typeof input.urlPath === "string" && input.urlPath.trim() ? input.urlPath : undefined) ??
        "/";
      const { path: cleanPath, query } = parsePathAndQuery(
        rawPath,
        isPlainObject(input.query) ? (input.query as Record<string, string | number | boolean>) : undefined
      );
      const status = resolveExpectedStatus(expected.status);
      const headers = sanitizeResponseHeaders(
        isPlainObject(expected.headers) ? (expected.headers as Record<string, string>) : undefined
      );
      const { body, contentType } = synthesizeHttpResponse(inv, status, headers);
      routes.push({
        invariantId: id,
        method,
        path: cleanPath,
        query,
        status,
        headers,
        body,
        contentType
      });
    } else if (type === "web_route") {
      const rawPath =
        (typeof input.urlPath === "string" && input.urlPath.trim() ? input.urlPath : undefined) ??
        (typeof input.path === "string" && input.path.trim() ? input.path : undefined) ??
        "/";
      const { path: cleanPath, query } = parsePathAndQuery(
        rawPath,
        isPlainObject(input.query) ? (input.query as Record<string, string | number | boolean>) : undefined
      );
      const status = resolveExpectedStatus(expected.status);
      const headers = sanitizeResponseHeaders(
        isPlainObject(expected.headers) ? (expected.headers as Record<string, string>) : undefined
      );
      const body = synthesizeWebRouteHtml(contract, inv);
      const contentType = headers["content-type"] || "text/html; charset=utf-8";
      routes.push({
        invariantId: id,
        method: "GET",
        path: cleanPath,
        query,
        status,
        headers,
        body,
        contentType
      });
    } else {
      skippedIds.push(id);
    }
  }

  return { routes, skippedIds, excludedHoldoutCount };
}

function scoreRouteQueryMatch(route: MockRouteSpec, searchParams: URLSearchParams): number {
  const entries = Object.entries(route.query);
  if (entries.length === 0) return 0;

  let matched = 0;
  for (const [key, expectedVal] of entries) {
    if (!searchParams.has(key)) {
      return -1;
    }
    const actualValues = searchParams.getAll(key);
    if (!actualValues.includes(expectedVal)) {
      return -1;
    }
    matched += 1;
  }
  return matched;
}

function selectRoute(
  routes: readonly MockRouteSpec[],
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  strictQuery: boolean
): MockRouteSpec | null {
  const candidates = routes.filter((r) => r.method === method && r.path === pathname);
  if (candidates.length === 0) return null;

  let best: MockRouteSpec | null = null;
  let bestScore = -Infinity;

  for (const candidate of candidates) {
    const score = scoreRouteQueryMatch(candidate, searchParams);
    if (strictQuery && score < 0) continue;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
}

export function createContractMockServer(
  contract: ContractV02,
  options: MockServerOptions = {}
): CreatedMockServer {
  const compiled = compileMockRoutes(contract);
  const strictQuery = options.strictQuery === true;

  const server = http.createServer((req, res) => {
    const reqMethod = String(req.method || "GET").trim().toUpperCase() || "GET";
    let reqPathname = "/";
    let reqSearchParams = new URLSearchParams();

    try {
      const rawUrl = typeof req.url === "string" && req.url.length > 0 ? req.url : "/";
      const safeRaw = rawUrl.startsWith("/") ? rawUrl.replace(/^\/+/, "/") : `/${rawUrl}`;
      const parsed = new URL(safeRaw, "http://mock.local");
      reqPathname = parsed.pathname || "/";
      reqSearchParams = parsed.searchParams;
    } catch {
      reqPathname = "/";
    }

    let responded = false;
    const respond = (): void => {
      if (responded || res.writableEnded) return;
      responded = true;

      const matched = selectRoute(compiled.routes, reqMethod, reqPathname, reqSearchParams, strictQuery);
      if (!matched) {
        const notFoundBody = JSON.stringify({
          error: "not_found",
          method: reqMethod,
          path: sanitizeText(reqPathname)
        });
        res.writeHead(404, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(Buffer.byteLength(notFoundBody, "utf8"))
        });
        res.end(notFoundBody);
        return;
      }

      const safeContentType = sanitizeHeaderValue(matched.contentType) || "text/plain; charset=utf-8";
      const outHeaders: Record<string, string> = {
        ...matched.headers,
        "content-type": safeContentType
      };
      try {
        if (matched.status === 204 || matched.status === 304) {
          res.writeHead(matched.status, outHeaders);
          res.end();
          return;
        }
        outHeaders["content-length"] = String(Buffer.byteLength(matched.body, "utf8"));
        res.writeHead(matched.status, outHeaders);
        res.end(matched.body);
      } catch {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        }
        if (!res.writableEnded) {
          res.end("Mock response error");
        }
      }
    };

    req.once("error", () => {
      if (!res.writableEnded) {
        try { res.end(); } catch { /* ignore */ }
      }
    });

    if (req.complete || req.readableEnded) {
      respond();
    } else {
      req.on("data", () => {
        // Drain request body cleanly without buffering
      });
      req.once("end", respond);
    }
  });

  return {
    server,
    routes: compiled.routes,
    skippedIds: compiled.skippedIds,
    excludedHoldoutCount: compiled.excludedHoldoutCount
  };
}

export async function startContractMockServer(
  contract: ContractV02,
  options: MockServerOptions = {}
): Promise<MockServerHandle> {
  const host = options.host === undefined ? "127.0.0.1" : options.host;
  if (typeof host !== "string" || host.trim().length === 0 || /[\s\r\n\0]/.test(host)) {
    throw new VibecodeError("CONTRACT_INVALID", "Mock server host must be a non-empty hostname or IP address");
  }

  const port = options.port === undefined ? 0 : options.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new VibecodeError("CONTRACT_INVALID", "Mock server port must be an integer between 0 and 65535");
  }

  const created = createContractMockServer(contract, options);
  const { server } = created;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    server.closeAllConnections?.();
    throw new VibecodeError("INTERNAL_ERROR", "Failed to resolve bound mock server address");
  }

  const boundPort = addr.port;
  const boundHost = addr.address && addr.address !== "0.0.0.0" && addr.address !== "::" ? addr.address : host;
  const urlHost = net.isIPv6(boundHost) ? `[${boundHost}]` : boundHost;
  const url = `http://${urlHost}:${boundPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      try {
        server.closeIdleConnections?.();
      } catch {
        // ignore on older Node runtimes
      }
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore on older Node runtimes
      }
    });
    return closePromise;
  };

  return {
    server,
    url,
    host: boundHost,
    port: boundPort,
    routes: created.routes,
    skippedIds: created.skippedIds,
    excludedHoldoutCount: created.excludedHoldoutCount,
    close
  };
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

function formatQuerySuffix(query: Record<string, string>): string {
  const entries = Object.entries(query);
  if (entries.length === 0) return "";
  const params = new URLSearchParams();
  for (const [k, v] of entries) {
    params.append(k, isSensitiveQueryName(k) ? "[REDACTED]" : sanitizeSingleLine(v));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

export function formatPrettyMockServer(
  handle: {
    url: string;
    routes: MockRouteSpec[];
    skippedIds: string[];
    excludedHoldoutCount: number;
  },
  options: FormatPrettyMockServerOptions = {}
): string {
  const useColor = options.color === true;
  const lines: string[] = [];

  const banner = style("[MOCK SERVER]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const urlText = style(sanitizeSingleLine(handle.url), ANSI.bold, useColor);
  lines.push(`${banner} ${urlText}`);

  const routeCount = handle.routes.length;
  const summaryParts: string[] = [`${routeCount} ${routeCount === 1 ? "route" : "routes"}`];
  if (handle.skippedIds.length > 0) {
    summaryParts.push(`${handle.skippedIds.length} skipped`);
  }
  if (handle.excludedHoldoutCount > 0) {
    summaryParts.push(`${handle.excludedHoldoutCount} ${handle.excludedHoldoutCount === 1 ? "holdout" : "holdouts"} excluded`);
  }
  lines.push(`Summary:         ${summaryParts.join(", ")}`);

  if (handle.routes.length > 0) {
    lines.push("Routes:");
    const shown = handle.routes.slice(0, MAX_PRETTY_ROUTES);
    for (const route of shown) {
      const safeMethod = sanitizeSingleLine(route.method).replace(/[^A-Z0-9-]/gi, "") || "GET";
      const m = style(safeMethod.padEnd(6), `${ANSI.bold}${methodColor(safeMethod)}`, useColor);
      const fullPath = sanitizeSingleLine(`${route.path}${formatQuerySuffix(route.query)}`);
      const st = style(String(route.status), statusColor(route.status), useColor);
      const ct = style(sanitizeSingleLine(route.contentType), ANSI.dim, useColor);
      const id = style(`[${sanitizeSingleLine(route.invariantId)}]`, ANSI.dim, useColor);
      lines.push(`  - ${m} ${fullPath} -> ${st} (${ct}) ${id}`);
    }
    if (handle.routes.length > MAX_PRETTY_ROUTES) {
      lines.push(`  ${style(`... and ${handle.routes.length - MAX_PRETTY_ROUTES} more`, ANSI.dim, useColor)}`);
    }
  } else {
    lines.push(`Routes:          ${style("none", ANSI.dim, useColor)}`);
  }

  if (handle.skippedIds.length > 0) {
    const shownSkipped = handle.skippedIds.slice(0, MAX_PRETTY_SKIPPED).map(sanitizeSingleLine);
    const suffix = handle.skippedIds.length > MAX_PRETTY_SKIPPED
      ? `, ... (+${handle.skippedIds.length - MAX_PRETTY_SKIPPED} more)`
      : "";
    lines.push(`Skipped:         ${shownSkipped.join(", ")}${suffix}`);
  }

  if (handle.excludedHoldoutCount > 0) {
    lines.push(
      `Holdouts:        ${handle.excludedHoldoutCount} excluded (never served)`
    );
  }

  return lines.join("\n");
}
