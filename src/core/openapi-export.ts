import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { isSensitiveHeader } from "../ingestors/trace.js";
import type { ContractV02, Invariant, JsonSchema } from "./types.js";

export type OpenApiExportFormat = "yaml" | "json";

export interface ExportOpenApiOptions {
  format?: OpenApiExportFormat;
  title?: string;
  version?: string;
  serverUrl?: string;
  description?: string;
}

export interface ExportOpenApiResult {
  format: OpenApiExportFormat;
  suggestedFilename: string;
  content: string;
  spec: Record<string, unknown>;
  /** Number of distinct HTTP operations emitted across `spec.paths`. */
  endpointCount: number;
  /** Number of distinct path templates emitted in `spec.paths`. */
  pathCount: number;
  skippedCount: number;
  skippedIds: string[];
  excludedHoldoutCount: number;
}

export interface WriteOpenApiOptions extends ExportOpenApiOptions {
  outPath: string;
}

export interface WriteOpenApiResult extends ExportOpenApiResult {
  outPath: string;
}

export interface SerializeYamlOptions {
  indent?: number;
  maxDepth?: number;
}

const DEFAULT_YAML_INDENT = 2;
const DEFAULT_YAML_MAX_DEPTH = 32;
const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_KEYS = 200;

const VALID_FORMATS = new Set<string>(["yaml", "json"]);
const SUPPORTED_HTTP_METHODS = new Set<string>([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options"
]);
const BODY_HTTP_METHODS = new Set<string>(["post", "put", "patch", "delete"]);
const TRANSPORT_NOISE_HEADERS = new Set<string>([
  "content-type",
  "accept",
  "host",
  "user-agent",
  "content-length",
  "connection"
]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const EXTRA_SENSITIVE_HEADER_RE =
  /^(?:api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]access[_-]token|x[_-]session[_-]token|x[_-]secret|x[_-](?:csrf|xsrf)[_-]token|csrf[_-]token|xsrf[_-]token|authorization|proxy[_-]authorization|cookie|set[_-]cookie)$/i;

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)$/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credential|credentials|bearer)$/i;

const VAULT_PATH_RE = /(?:[A-Za-z]:)?[^\s"'`<>]*\.vibecode-vault[^\s"'`<>]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;
const BEARER_OR_BASIC_VALUE_RE = /^\s*(?:bearer|basic)\s+\S+/i;
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+\S+/gi;
const INLINE_BASIC_TOKEN_RE = /\b(Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const YAML_RESERVED_WORD_RE = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i;
const YAML_NUMBER_LIKE_RE =
  /^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|0[xXoObB][0-9a-fA-F_]+|\.(?:inf|nan))$/i;
const YAML_INDICATOR_START_RE = /^[-?:,[\]{}#&*!|>'"%@`~]/;
const YAML_CONTROL_OR_MULTILINE_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;
const YAML_PLAIN_COLON_HAZARD_RE = /:(?:[ \t#]|$)/;
const YAML_DOC_MARKER_RE = /^(?:---|\.\.\.)(?:$|[ \t])/;
const YAML_KEY_UNSAFE_CHAR_RE = /[:#[\],"'\\]/;

const HTTP_STATUS_DESCRIPTIONS: Record<number, string> = {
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

interface OpenApiParameter {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  schema: Record<string, unknown>;
  example?: unknown;
}

interface OpenApiResponse {
  description: string;
  content?: Record<string, Record<string, unknown>>;
}

interface OpenApiOperation {
  operationId: string;
  summary?: string;
  tags?: string[];
  parameters?: OpenApiParameter[];
  requestBody?: {
    required: boolean;
    content: Record<string, Record<string, unknown>>;
  };
  responses: Record<string, OpenApiResponse>;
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
  return SENSITIVE_QUERY_PARAM_RE.test(String(name).trim());
}

function isSecretFieldName(name: string): boolean {
  const trimmed = String(name).trim();
  return (
    SECRET_FIELD_NAME_RE.test(trimmed) ||
    isSensitiveHeaderName(trimmed) ||
    isSensitiveQueryName(trimmed)
  );
}

function isAuthHeaderValue(value: string): boolean {
  return BEARER_OR_BASIC_VALUE_RE.test(value);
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
      if (isSensitiveQueryName(k)) continue;
      safeParams.append(k, redactVaultPaths(v));
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    return parsed.toString();
  } catch {
    return withoutAuth;
  }
}

function sanitizeText(raw: string): string {
  const noVault = redactVaultPaths(raw);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noBearer = noBasicAuth.replace(INLINE_BEARER_TOKEN_RE, "$1 [REDACTED]");
  return noBearer.replace(INLINE_BASIC_TOKEN_RE, "$1 [REDACTED]");
}

function sanitizeSingleLineText(raw: string): string {
  return sanitizeText(raw)
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeServerUrl(raw: string): string | null {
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

function formatDoubleQuotedYaml(str: string): string {
  let out = "\"";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case "\"":
        out += "\\\"";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\0":
        out += "\\0";
        break;
      default:
        if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
        break;
    }
  }
  out += "\"";
  return out;
}

function needsYamlStringQuoting(str: string): boolean {
  if (str.length === 0) return true;
  if (/^\s|\s$/.test(str)) return true;
  if (YAML_CONTROL_OR_MULTILINE_RE.test(str)) return true;
  if (YAML_INDICATOR_START_RE.test(str)) return true;
  if (YAML_DOC_MARKER_RE.test(str)) return true;
  if (YAML_RESERVED_WORD_RE.test(str)) return true;
  if (YAML_NUMBER_LIKE_RE.test(str)) return true;
  if (YAML_PLAIN_COLON_HAZARD_RE.test(str)) return true;
  if (str.includes("#")) return true;
  return false;
}

function needsYamlKeyQuoting(key: string): boolean {
  if (needsYamlStringQuoting(key)) return true;
  if (YAML_KEY_UNSAFE_CHAR_RE.test(key)) return true;
  return false;
}

function formatYamlKey(key: string): string {
  return needsYamlKeyQuoting(key) ? formatDoubleQuotedYaml(key) : key;
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value === "string") {
    return needsYamlStringQuoting(value) ? formatDoubleQuotedYaml(value) : value;
  }
  if (value instanceof Date) {
    return formatDoubleQuotedYaml(value.toISOString());
  }
  return formatDoubleQuotedYaml(String(value));
}

function getSafeObjectEntries(obj: Record<string, unknown>): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(obj)) {
    if (isForbiddenKey(key)) continue;
    const val = obj[key];
    if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;
    entries.push([key, val]);
  }
  return entries;
}

function isYamlPrimitive(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "bigint" ||
    value instanceof Date
  );
}

function serializeYamlNode(
  value: unknown,
  indent: number,
  indentStep: number,
  depth: number,
  maxDepth: number,
  seen: Set<object>,
  lines: string[]
): void {
  if (isYamlPrimitive(value)) {
    lines.push(`${" ".repeat(indent)}${formatYamlScalar(value)}`);
    return;
  }

  if (typeof value !== "object" || value === null) {
    lines.push(`${" ".repeat(indent)}null`);
    return;
  }

  if (depth > maxDepth) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `YAML serialization exceeded maximum nesting depth of ${maxDepth}`
    );
  }
  if (seen.has(value)) {
    throw new VibecodeError("CONTRACT_INVALID", "Cannot serialize circular object reference to YAML");
  }

  seen.add(value);
  try {
    const pad = " ".repeat(indent);

    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}[]`);
        return;
      }
      for (const rawItem of value) {
        const item =
          rawItem === undefined || typeof rawItem === "function" || typeof rawItem === "symbol"
            ? null
            : rawItem;

        if (isYamlPrimitive(item)) {
          lines.push(`${pad}- ${formatYamlScalar(item)}`);
          continue;
        }
        if (Array.isArray(item)) {
          if (item.length === 0) {
            lines.push(`${pad}- []`);
          } else {
            lines.push(`${pad}-`);
            serializeYamlNode(item, indent + indentStep, indentStep, depth + 1, maxDepth, seen, lines);
          }
          continue;
        }
        if (isRecord(item)) {
          const entries = getSafeObjectEntries(item);
          if (entries.length === 0) {
            lines.push(`${pad}- {}`);
            continue;
          }
          if (depth + 1 > maxDepth) {
            throw new VibecodeError(
              "CONTRACT_INVALID",
              `YAML serialization exceeded maximum nesting depth of ${maxDepth}`
            );
          }
          if (seen.has(item)) {
            throw new VibecodeError(
              "CONTRACT_INVALID",
              "Cannot serialize circular object reference to YAML"
            );
          }
          seen.add(item);
          try {
            const contentIndent = indent + 2;
            const contentPad = " ".repeat(contentIndent);
            for (let idx = 0; idx < entries.length; idx++) {
              const [k, v] = entries[idx];
              const prefix = idx === 0 ? `${pad}- ` : contentPad;
              emitYamlMappingEntry(
                k,
                v,
                prefix,
                contentIndent,
                indentStep,
                depth + 1,
                maxDepth,
                seen,
                lines
              );
            }
          } finally {
            seen.delete(item);
          }
          continue;
        }
        lines.push(`${pad}- null`);
      }
      return;
    }

    const entries = getSafeObjectEntries(value as Record<string, unknown>);
    if (entries.length === 0) {
      lines.push(`${pad}{}`);
      return;
    }
    for (const [k, v] of entries) {
      emitYamlMappingEntry(k, v, pad, indent, indentStep, depth, maxDepth, seen, lines);
    }
  } finally {
    seen.delete(value);
  }
}

function emitYamlMappingEntry(
  key: string,
  val: unknown,
  linePrefix: string,
  keyIndent: number,
  indentStep: number,
  depth: number,
  maxDepth: number,
  seen: Set<object>,
  lines: string[]
): void {
  const formattedKey = formatYamlKey(key);

  if (isYamlPrimitive(val)) {
    lines.push(`${linePrefix}${formattedKey}: ${formatYamlScalar(val)}`);
    return;
  }

  if (Array.isArray(val)) {
    if (val.length === 0) {
      lines.push(`${linePrefix}${formattedKey}: []`);
    } else {
      lines.push(`${linePrefix}${formattedKey}:`);
      serializeYamlNode(val, keyIndent + indentStep, indentStep, depth + 1, maxDepth, seen, lines);
    }
    return;
  }

  if (isRecord(val)) {
    const childEntries = getSafeObjectEntries(val);
    if (childEntries.length === 0) {
      lines.push(`${linePrefix}${formattedKey}: {}`);
    } else {
      lines.push(`${linePrefix}${formattedKey}:`);
      serializeYamlNode(val, keyIndent + indentStep, indentStep, depth + 1, maxDepth, seen, lines);
    }
    return;
  }

  lines.push(`${linePrefix}${formattedKey}: null`);
}

/**
 * Deterministic zero-dependency YAML 1.2 serializer compatible with `parseYaml()`.
 */
export function serializeYaml(value: unknown, options: SerializeYamlOptions = {}): string {
  const indentStep = options.indent ?? DEFAULT_YAML_INDENT;
  const maxDepth = options.maxDepth ?? DEFAULT_YAML_MAX_DEPTH;

  if (!Number.isInteger(indentStep) || indentStep < 1 || indentStep > 16) {
    throw new VibecodeError("CONTRACT_INVALID", "serializeYaml indent must be an integer between 1 and 16.");
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 128) {
    throw new VibecodeError("CONTRACT_INVALID", "serializeYaml maxDepth must be an integer between 1 and 128.");
  }

  if (value === undefined) {
    return "null\n";
  }

  const lines: string[] = [];
  serializeYamlNode(value, 0, indentStep, 1, maxDepth, new Set<object>(), lines);
  return `${lines.join("\n")}\n`;
}

function redactExampleValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeText(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (depth >= MAX_SCHEMA_DEPTH) return "[TRUNCATED]";
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return "[CIRCULAR]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactExampleValue(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") continue;
      if (isSecretFieldName(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactExampleValue(rawVal, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function synthesizeSchemaFromValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>()
): Record<string, unknown> {
  if (depth >= MAX_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "string", nullable: true };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { type: "number" };
    return { type: Number.isInteger(value) ? "integer" : "number" };
  }
  if (typeof value === "string") return { type: "string" };
  if (typeof value !== "object") return {};
  if (seen.has(value)) return { type: "object" };

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return {
        type: "array",
        items: value.length > 0 ? synthesizeSchemaFromValue(value[0], depth + 1, seen) : {}
      };
    }

    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    let count = 0;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) continue;
      if (count >= MAX_SCHEMA_KEYS) break;
      const rawVal = (value as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") continue;
      properties[key] = synthesizeSchemaFromValue(rawVal, depth + 1, seen);
      required.push(key);
      count += 1;
    }
    const schema: Record<string, unknown> = { type: "object", properties };
    if (required.length > 0) {
      schema.required = required;
    }
    return schema;
  } finally {
    seen.delete(value);
  }
}

function sanitizeJsonSchema(
  schema: unknown,
  inSecretField = false,
  depth = 0,
  seen = new Set<object>()
): Record<string, unknown> {
  if (!isRecord(schema) || depth >= MAX_SCHEMA_DEPTH) return {};
  if (seen.has(schema)) return {};

  seen.add(schema);
  try {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(schema)) {
      if (isForbiddenKey(key)) continue;
      const val = schema[key];
      if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;

      if (inSecretField && (key === "example" || key === "examples" || key === "default" || key === "const" || key === "enum")) {
        continue;
      }

      if (key === "properties" && isRecord(val)) {
        const props: Record<string, unknown> = {};
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey)) continue;
          props[propKey] = sanitizeJsonSchema(
            val[propKey],
            inSecretField || isSecretFieldName(propKey),
            depth + 1,
            seen
          );
        }
        out.properties = props;
      } else if (key === "required" && Array.isArray(val)) {
        const filtered = val.filter((item): item is string => typeof item === "string" && !isForbiddenKey(item));
        if (filtered.length > 0) out.required = filtered;
      } else if (key === "items") {
        if (Array.isArray(val)) {
          out.items = val.map((item) => sanitizeJsonSchema(item, inSecretField, depth + 1, seen));
        } else if (isRecord(val)) {
          out.items = sanitizeJsonSchema(val, inSecretField, depth + 1, seen);
        }
      } else if ((key === "allOf" || key === "anyOf" || key === "oneOf") && Array.isArray(val)) {
        out[key] = val.map((item) => sanitizeJsonSchema(item, inSecretField, depth + 1, seen));
      } else if ((key === "not" || key === "additionalProperties") && isRecord(val)) {
        out[key] = sanitizeJsonSchema(val, inSecretField, depth + 1, seen);
      } else if (key === "example" || key === "default" || key === "const") {
        out[key] = redactExampleValue(val, depth + 1);
      } else if ((key === "enum" || key === "examples") && Array.isArray(val)) {
        out[key] = val.map((item) => redactExampleValue(item, depth + 1));
      } else if (typeof val === "string") {
        out[key] = sanitizeText(val);
      } else if (typeof val === "boolean" || (typeof val === "number" && Number.isFinite(val))) {
        out[key] = val;
      } else if (Array.isArray(val)) {
        out[key] = val.map((item) => redactExampleValue(item, depth + 1));
      } else if (isRecord(val)) {
        out[key] = sanitizeJsonSchema(val, inSecretField, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(schema);
  }
}

function parseHttpPathAndQuery(rawPath: string | undefined): {
  pathKey: string;
  inlineQuery: Array<[string, string]>;
} {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return { pathKey: "/", inlineQuery: [] };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const withoutAuth = trimmed.replace(URL_BASIC_AUTH_RE, "$1");
    try {
      const parsed = new URL(withoutAuth);
      const pathname = redactVaultPaths(parsed.pathname || "/");
      const pathKey = pathname.startsWith("/") ? pathname : `/${pathname}`;
      const inlineQuery: Array<[string, string]> = [];
      for (const [k, v] of parsed.searchParams.entries()) {
        if (!k || isForbiddenKey(k)) continue;
        inlineQuery.push([k, v]);
      }
      return { pathKey, inlineQuery };
    } catch {
      const stripped = withoutAuth.replace(/^https?:\/\/[^/?#]*/i, "") || "/";
      return splitRelativePathAndQuery(stripped);
    }
  }

  return splitRelativePathAndQuery(trimmed);
}

function splitRelativePathAndQuery(raw: string): {
  pathKey: string;
  inlineQuery: Array<[string, string]>;
} {
  const hashIdx = raw.indexOf("#");
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = withoutHash.indexOf("?");
  const rawPathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const rawQueryPart = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  const cleanPath = redactVaultPaths(rawPathPart.trim());
  const pathKey = !cleanPath ? "/" : cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`;

  const inlineQuery: Array<[string, string]> = [];
  if (rawQueryPart) {
    const params = new URLSearchParams(rawQueryPart);
    for (const [k, v] of params.entries()) {
      if (!k || isForbiddenKey(k)) continue;
      inlineQuery.push([k, v]);
    }
  }
  return { pathKey, inlineQuery };
}

function extractPathParamNames(pathKey: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const re = /\{([^{}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(pathKey)) !== null) {
    const name = match[1].trim();
    if (!name || isForbiddenKey(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function extractMediaType(rawContentType: string | undefined): string | null {
  if (typeof rawContentType !== "string") return null;
  const base = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(base)) {
    return null;
  }
  return base;
}

function findHeaderValue(headers: Record<string, string> | undefined, targetLower: string): string | undefined {
  if (!isRecord(headers)) return undefined;
  for (const key of Object.keys(headers)) {
    if (isForbiddenKey(key)) continue;
    if (key.trim().toLowerCase() === targetLower) {
      const val = headers[key];
      if (val !== undefined && val !== null) return String(val);
    }
  }
  return undefined;
}

function inferQueryParamSchemaAndExample(
  name: string,
  rawValue: string | number | boolean
): { schema: Record<string, unknown>; example?: unknown } {
  if (isSensitiveQueryName(name)) {
    return { schema: { type: "string" } };
  }
  if (typeof rawValue === "boolean") {
    return { schema: { type: "boolean" }, example: rawValue };
  }
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    return {
      schema: { type: Number.isInteger(rawValue) ? "integer" : "number" },
      example: rawValue
    };
  }
  const str = String(rawValue);
  if (isAuthHeaderValue(str)) {
    return { schema: { type: "string" } };
  }
  return {
    schema: { type: "string" },
    example: sanitizeText(str)
  };
}

function sanitizeOperationId(
  rawId: string | undefined,
  method: string,
  pathKey: string,
  usedIds: Set<string>
): string {
  const source = typeof rawId === "string" && rawId.trim()
    ? sanitizeText(rawId.trim())
    : `${method}_${pathKey}`;

  const parts = source
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let base = "";
  if (parts.length > 0) {
    base = parts
      .map((part, idx) => {
        const lower = part.toLowerCase();
        return idx === 0 ? lower : `${lower[0].toUpperCase()}${lower.slice(1)}`;
      })
      .join("");
  }
  if (!base || /^[0-9]/.test(base)) {
    base = `${method}${base ? `${base[0].toUpperCase()}${base.slice(1)}` : "Operation"}`;
  }
  base = base.slice(0, 80);

  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let suffix = 2;
  while (usedIds.has(`${base}_${suffix}`)) {
    suffix += 1;
  }
  const unique = `${base}_${suffix}`;
  usedIds.add(unique);
  return unique;
}

function normalizeStatuses(rawStatus: number | number[] | undefined): number[] {
  const result: number[] = [];
  const pushValid = (code: unknown): void => {
    if (typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599) {
      if (!result.includes(code)) result.push(code);
    }
  };
  if (Array.isArray(rawStatus)) {
    for (const item of rawStatus) pushValid(item);
  } else {
    pushValid(rawStatus);
  }
  return result.length > 0 ? result : [200];
}

function statusDescription(code: number): string {
  return HTTP_STATUS_DESCRIPTIONS[code] ?? `HTTP ${code} response`;
}

function parameterIdentity(param: OpenApiParameter): string {
  const normalizedName = param.in === "header" ? param.name.toLowerCase() : param.name;
  return `${param.in}:${normalizedName}`;
}

function buildOperationFromInvariant(
  inv: Invariant,
  method: string,
  pathKey: string,
  inlineQuery: Array<[string, string]>,
  usedOperationIds: Set<string>
): OpenApiOperation {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};

  const operationId = sanitizeOperationId(inv.id, method, pathKey, usedOperationIds);
  const summary =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description)
      : undefined;

  const tags: string[] = [];
  if (Array.isArray(inv.tags)) {
    for (const rawTag of inv.tags) {
      if (typeof rawTag !== "string") continue;
      const cleanTag = sanitizeSingleLineText(rawTag);
      if (!cleanTag || /holdout/i.test(cleanTag)) continue;
      if (!tags.includes(cleanTag)) tags.push(cleanTag);
    }
  }

  const parameters: OpenApiParameter[] = [];
  const paramKeys = new Set<string>();
  const addParam = (param: OpenApiParameter): void => {
    const id = parameterIdentity(param);
    if (paramKeys.has(id)) return;
    paramKeys.add(id);
    parameters.push(param);
  };

  // Path template parameters
  for (const pathParam of extractPathParamNames(pathKey)) {
    addParam({
      name: pathParam,
      in: "path",
      required: true,
      schema: { type: "string" }
    });
  }

  // Query parameters (inline + structured; structured overrides inline for richer types)
  const queryMap = new Map<string, string | number | boolean>();
  for (const [k, v] of inlineQuery) {
    if (!k || isForbiddenKey(k)) continue;
    queryMap.set(k, v);
  }
  if (isRecord(input.query)) {
    for (const key of Object.keys(input.query)) {
      if (!key || isForbiddenKey(key)) continue;
      const val = input.query[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        queryMap.set(key, val);
      }
    }
  }
  for (const [name, value] of queryMap.entries()) {
    const inferred = inferQueryParamSchemaAndExample(name, value);
    const param: OpenApiParameter = {
      name,
      in: "query",
      required: false,
      schema: inferred.schema
    };
    if (inferred.example !== undefined) {
      param.example = inferred.example;
    }
    addParam(param);
  }

  // Header parameters (strip sensitive headers, Bearer/Basic values, and transport noise)
  const rawInputHeaders = isRecord(input.headers)
    ? (input.headers as Record<string, string>)
    : undefined;
  if (rawInputHeaders) {
    for (const rawName of Object.keys(rawInputHeaders)) {
      if (isForbiddenKey(rawName)) continue;
      const name = rawName.trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (TRANSPORT_NOISE_HEADERS.has(lower)) continue;
      if (isSensitiveHeaderName(name)) continue;
      const rawVal = rawInputHeaders[rawName];
      if (rawVal === undefined || rawVal === null) continue;
      const strVal = String(rawVal);
      if (isAuthHeaderValue(strVal)) continue;

      addParam({
        name,
        in: "header",
        required: false,
        schema: { type: "string" },
        example: sanitizeText(strVal)
      });
    }
  }

  const operation: OpenApiOperation = {
    operationId,
    ...(summary ? { summary } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(parameters.length > 0 ? { parameters } : {}),
    responses: {}
  };

  // Request body for body-bearing HTTP methods
  if (BODY_HTTP_METHODS.has(method) && input.body !== undefined && input.body !== null) {
    const inputContentType =
      extractMediaType(findHeaderValue(rawInputHeaders, "content-type")) ?? "application/json";
    let bodyValue: unknown = input.body;
    if (typeof bodyValue === "string" && inputContentType.includes("json")) {
      const trimmedBody = bodyValue.trim();
      if (trimmedBody.startsWith("{") || trimmedBody.startsWith("[")) {
        try {
          bodyValue = JSON.parse(trimmedBody);
        } catch {
          // Keep original string if not valid JSON
        }
      }
    }
    const bodySchema = synthesizeSchemaFromValue(bodyValue);
    const bodyExample = redactExampleValue(bodyValue);
    const mediaObj: Record<string, unknown> = {
      schema: bodySchema
    };
    if (bodyExample !== undefined) {
      mediaObj.example = bodyExample;
    }
    operation.requestBody = {
      required: true,
      content: {
        [inputContentType]: mediaObj
      }
    };
  }

  // Responses
  const statuses = normalizeStatuses(expected.status as number | number[] | undefined);
  for (const code of statuses) {
    operation.responses[String(code)] = {
      description: statusDescription(code)
    };
  }

  const primaryStatus = statuses[0];
  const primaryKey = String(primaryStatus);

  const hasJsonSchema = isRecord(expected.jsonSchema);
  const hasJsonSubset = expected.jsonSubset !== undefined;
  const hasJsonPaths = Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0;

  const rawExpectedHeaders = isRecord(expected.headers)
    ? (expected.headers as Record<string, string>)
    : undefined;
  const detectedExpectedCt = extractMediaType(findHeaderValue(rawExpectedHeaders, "content-type"));

  if (hasJsonSchema || hasJsonSubset || hasJsonPaths) {
    const contentType =
      detectedExpectedCt && detectedExpectedCt.includes("json")
        ? detectedExpectedCt
        : "application/json";

    let schema: Record<string, unknown>;
    if (hasJsonSchema) {
      schema = sanitizeJsonSchema(expected.jsonSchema as JsonSchema);
    } else if (hasJsonSubset) {
      schema = synthesizeSchemaFromValue(expected.jsonSubset);
    } else {
      schema = { type: "object" };
    }

    operation.responses[primaryKey].content = {
      [contentType]: { schema }
    };
  } else if (
    primaryStatus !== 204 &&
    primaryStatus !== 304 &&
    (detectedExpectedCt !== null ||
      expected.bodyExact !== undefined ||
      expected.bodyContains !== undefined)
  ) {
    const contentType = detectedExpectedCt ?? "text/plain";
    operation.responses[primaryKey].content = {
      [contentType]: {
        schema: contentType.includes("json") ? { type: "object" } : { type: "string" }
      }
    };
  }

  return operation;
}

function mergeOperations(existing: OpenApiOperation, incoming: OpenApiOperation): void {
  if (!existing.summary && incoming.summary) {
    existing.summary = incoming.summary;
  }

  if (incoming.tags && incoming.tags.length > 0) {
    if (!existing.tags) existing.tags = [];
    for (const tag of incoming.tags) {
      if (!existing.tags.includes(tag)) existing.tags.push(tag);
    }
  }

  if (incoming.parameters && incoming.parameters.length > 0) {
    if (!existing.parameters) existing.parameters = [];
    const seen = new Set<string>(existing.parameters.map(parameterIdentity));
    for (const param of incoming.parameters) {
      const id = parameterIdentity(param);
      if (!seen.has(id)) {
        seen.add(id);
        existing.parameters.push(param);
      }
    }
  }

  if (!existing.requestBody && incoming.requestBody) {
    existing.requestBody = incoming.requestBody;
  }

  for (const [statusKey, respObj] of Object.entries(incoming.responses)) {
    if (!Object.prototype.hasOwnProperty.call(existing.responses, statusKey)) {
      existing.responses[statusKey] = respObj;
    }
  }
}

/**
 * Export visible HTTP invariants from a ContractV02 into an OpenAPI 3.0.3 YAML or JSON spec.
 */
export function exportOpenApiSpec(
  contract: ContractV02,
  options: ExportOpenApiOptions = {}
): ExportOpenApiResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportOpenApiSpec requires a valid contract object with an invariants array."
    );
  }

  const formatRaw = options.format ?? "yaml";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported OpenAPI export format "${String(formatRaw)}". Supported formats: yaml, json.`
    );
  }
  const format = formatRaw as OpenApiExportFormat;

  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  const skippedIds: string[] = [];
  const usedOperationIds = new Set<string>();
  let excludedHoldoutCount = 0;

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;

    if (inv.holdout === true) {
      excludedHoldoutCount += 1;
      continue;
    }

    const invId = typeof inv.id === "string" && inv.id.trim() ? inv.id : "unknown";
    if (inv.type !== "http") {
      skippedIds.push(invId);
      continue;
    }

    const input = isRecord(inv.input) ? inv.input : {};
    const methodRaw =
      typeof input.method === "string" && input.method.trim()
        ? input.method.trim().toLowerCase()
        : "get";

    if (!SUPPORTED_HTTP_METHODS.has(methodRaw)) {
      skippedIds.push(invId);
      continue;
    }

    const { pathKey, inlineQuery } = parseHttpPathAndQuery(
      typeof input.path === "string" ? input.path : undefined
    );

    if (isForbiddenKey(pathKey)) {
      skippedIds.push(invId);
      continue;
    }

    const operation = buildOperationFromInvariant(
      inv,
      methodRaw,
      pathKey,
      inlineQuery,
      usedOperationIds
    );

    if (!Object.prototype.hasOwnProperty.call(paths, pathKey)) {
      paths[pathKey] = {};
    }
    const pathItem = paths[pathKey];
    if (Object.prototype.hasOwnProperty.call(pathItem, methodRaw)) {
      mergeOperations(pathItem[methodRaw], operation);
    } else {
      pathItem[methodRaw] = operation;
    }
  }

  const rawTitle =
    (typeof options.title === "string" && options.title.trim()) ||
    (isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()) ||
    "vibecode-api";
  const title = sanitizeSingleLineText(rawTitle) || "vibecode-api";

  const rawVersion =
    (typeof options.version === "string" && options.version.trim()) || "1.0.0";
  const version = sanitizeSingleLineText(rawVersion) || "1.0.0";

  const description =
    typeof options.description === "string" && options.description.trim()
      ? sanitizeText(options.description.trim())
      : undefined;

  let cleanServerUrl: string | null = null;
  if (typeof options.serverUrl === "string" && options.serverUrl.trim()) {
    cleanServerUrl = sanitizeServerUrl(options.serverUrl);
  } else if (
    isRecord(contract.target) &&
    Array.isArray(contract.target.sources) &&
    contract.target.sources.length > 0 &&
    isRecord(contract.target.sources[0]) &&
    typeof contract.target.sources[0].ref === "string" &&
    /^https?:\/\//i.test(contract.target.sources[0].ref.trim())
  ) {
    cleanServerUrl = sanitizeServerUrl(contract.target.sources[0].ref);
  }

  const spec: Record<string, unknown> = {
    openapi: "3.0.3",
    info: {
      title,
      version,
      ...(description ? { description } : {})
    },
    ...(cleanServerUrl ? { servers: [{ url: cleanServerUrl }] } : {}),
    paths
  };

  let endpointCount = 0;
  for (const pathItem of Object.values(paths)) {
    endpointCount += Object.keys(pathItem).length;
  }
  const pathCount = Object.keys(paths).length;

  const content =
    format === "yaml"
      ? serializeYaml(spec)
      : `${JSON.stringify(spec, null, 2)}\n`;

  return {
    format,
    suggestedFilename: format === "yaml" ? "openapi.yaml" : "openapi.json",
    content,
    spec,
    endpointCount,
    pathCount,
    skippedCount: skippedIds.length,
    skippedIds,
    excludedHoldoutCount
  };
}

/**
 * Export and atomically write an OpenAPI 3.0.3 YAML or JSON spec to disk.
 */
export function writeOpenApiSpec(
  contract: ContractV02,
  options: WriteOpenApiOptions
): WriteOpenApiResult {
  if (
    !isRecord(options) ||
    typeof options.outPath !== "string" ||
    !options.outPath.trim() ||
    options.outPath.includes("\0")
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeOpenApiSpec requires a valid non-empty outPath."
    );
  }

  const result = exportOpenApiSpec(contract, options);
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
