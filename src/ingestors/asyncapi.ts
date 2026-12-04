import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract } from "../core/schema.js";
import { parseYaml } from "../core/yaml.js";
import { isSensitiveHeader, isSensitiveQueryParam, mergeHeaders, redactHeaders } from "./trace.js";
import type {
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonSchema
} from "../core/types.js";

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_REF_DEPTH = 12;
const MAX_SCHEMA_DEPTH = 16;
const MAX_CHANNELS = 50;
const MAX_SAMPLE_DEPTH = 10;
const MAX_SANITIZE_DEPTH = 32;
const MAX_SCHEMA_KEYS = 200;
const MAX_NODE_BUDGET = 2500;

const VALID_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);

const ASYNCAPI_VERSION_RE = /^([23])\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/;
const ASYNCAPI_YAML_HEADER_RE = /^\s*['"]?asyncapi['"]?\s*:\s*['"]?[23]\.\d+/m;
const OPENAPI_YAML_HEADER_RE = /^\s*['"]?(?:openapi|swagger)['"]?\s*:/m;
const INSOMNIA_YAML_HEADER_RE = /^\s*_type\s*:\s*['"]?export['"]?\s*$/m;
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;

const SENSITIVE_HEADER_RE =
  /(?:^x-hub-signature(?:-256)?$|^x-signature(?:-256|-sha256|-hmac)?$|^x-webhook-signature$|^x-webhook-secret$|^x-hmac(?:-signature|-sha256)?$|signature|hmac|secret|token|password|passwd|api[-_]?key|apikey|auth|jwt|cookie|csrf|xsrf|private[-_]?key|signing[-_]?key|credential)/i;

const SENSITIVE_FIELD_RE =
  /(?:secret|hmac|signature|signing[-_]?key|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|password|passwd|passphrase|private[-_]?key|client[-_]?secret|webhook[-_]?secret|vault[-_]?path|bearer|jwt|credential|cookie|set[-_]?cookie|session[-_]?id|authorization|proxy[-_]?authorization|csrf|xsrf)/i;

const SENSITIVE_QUERY_RE =
  /(?:hmac|webhook[-_]?secret|signing[-_]?key|secret|token|signature|sig|api[-_]?key|apikey|password|passwd|auth|jwt|credential)/i;

const SENSITIVE_HEADER_VALUE_RE =
  /^\s*(?:Bearer|Basic|Token|Digest|ApiKey|HMAC)\s+\S+|^(?:hmac-)?(?:sha512|sha256|sha1)=[0-9a-fA-F]{8,}|^t=\d+,v\d+=[0-9a-fA-F]{8,}|\b(?:whsec|sk_live|sk_test|gh[pousr])_[A-Za-z0-9_=-]{4,}/i;

const INLINE_AUTH_VALUE_RE = /\b(Bearer|Basic|Token|Digest|ApiKey|HMAC)\s+([^\s"'`<>]+)/gi;
const INLINE_TOKEN_RE = /\b(?:whsec|sk_live|sk_test|gh[pousr])_[A-Za-z0-9_=-]{4,}/g;
const INLINE_HMAC_SIG_RE = /\b(?:hmac-)?(?:sha512|sha256|sha1)=[0-9a-fA-F]{8,}|\bt=\d+,v\d+=[0-9a-fA-F]{8,}/gi;
const VAULT_PATH_RE =
  /(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\\/][^\\/\s"'`<>|]*)*[\\/]?\.vibecode-vault(?:[\\/][^\\/\s"'`<>|]*)*/gi;
// Greedy userinfo capture before the authority delimiter so multi-@ and non-HTTP URL credentials are stripped.
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'`(\[{=])\/\/)([^/\s"'`<>]+)@/gi;
const INLINE_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]}]+/gi;
const INLINE_SENSITIVE_QUERY_RE = /([?&])([^=&\s#"'`<>]+)=([^&\s#"'`<>]+)/g;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(?:(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;]+(?:\s*;\s*[A-Za-z0-9_.-]+(?:=[^\s,\r\n;]+)?)*|(Authorization|Proxy-Authorization)\s*[:=]\s*(?:[A-Za-z][A-Za-z0-9_-]*\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+)|(X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token|X-Hub-Signature(?:-256)?|X-HMAC(?:-SHA256|-Signature)?|X-Webhook-(?:Signature|Secret))\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest|HMAC)\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+))/gi;
const INLINE_JSON_SECRET_KV_RE =
  /(["'])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:\s*(?:(")((?:\\.|[^"\\\r\n])*)"|(')((?:\\.|[^'\\\r\n])*)')/g;
const ENV_SECRET_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:SECRET|HMAC|TOKEN|API_KEY|APIKEY|PASSWORD|PASSWD|PRIVATE_KEY|SIGNING_KEY|WEBHOOK_KEY|CREDENTIAL)[A-Z0-9_]*)\s*=\s*([^\s"'`,;]+)/gi;

export interface ParsedAsyncApiChannel {
  id: string;
  channel: string;
  operationId?: string;
  direction: "publish" | "subscribe" | "send" | "receive";
  method: string;
  path: string;
  summary?: string;
  headers: Record<string, string>;
  payloadSchema?: JsonSchema;
  samplePayload?: unknown;
  expectedStatus: number;
  responseSchema?: JsonSchema;
}

export interface ParsedAsyncApiSpec {
  version: string;
  title: string;
  baseUrl?: string;
  channels: ParsedAsyncApiChannel[];
  warnings: string[];
}

interface InternalChannelRecord {
  parsed: ParsedAsyncApiChannel;
  explicitStatus?: number;
}

interface InternalParseResult {
  spec: ParsedAsyncApiSpec;
  records: InternalChannelRecord[];
  secretValues: Set<string>;
  redactedSecrets: boolean;
}

interface ParseContext {
  doc: Record<string, unknown>;
  warnings: string[];
  warningSet: Set<string>;
  secretValues: Set<string>;
  redactedSecrets: boolean;
  nodeBudget: { remaining: number };
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function safeGet(obj: Record<string, unknown>, key: string): unknown {
  if (!key || isUnsafeKey(key) || !hasOwn(obj, key)) return undefined;
  return obj[key];
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function pushWarning(ctx: ParseContext, message: string): void {
  const clean = message.trim();
  if (!clean || ctx.warningSet.has(clean)) return;
  ctx.warningSet.add(clean);
  ctx.warnings.push(clean);
}

function isAsyncApiSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return isSensitiveHeader(lower) || SENSITIVE_HEADER_RE.test(lower);
}

function isSensitiveFieldName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SENSITIVE_FIELD_RE.test(trimmed);
}

function isAsyncApiSensitiveQueryParam(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return isSensitiveQueryParam(trimmed) || SENSITIVE_QUERY_RE.test(trimmed);
}

function recordSecretValue(secretValues: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[REDACTED]") return;
  if (trimmed.length >= 3) {
    secretValues.add(trimmed);
  }
  const schemeMatch = /^(?:Bearer|Basic|Token|Digest|ApiKey|HMAC)\s+(.+)$/i.exec(trimmed);
  if (schemeMatch && schemeMatch[1].trim().length >= 3) {
    secretValues.add(schemeMatch[1].trim());
  }
  const sigMatch = /^(?:sha256|sha1)=([0-9a-fA-F]{6,})$/i.exec(trimmed);
  if (sigMatch && sigMatch[1]) {
    secretValues.add(sigMatch[1]);
  }
  if (trimmed.includes("=")) {
    for (const part of trimmed.split(/[;,]/)) {
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        const val = part.slice(eqIdx + 1).trim();
        if (val.length >= 3 && val !== "[REDACTED]") {
          secretValues.add(val);
        }
      }
    }
  }
}

function sanitizeParsedValue(value: unknown, depth = 0): unknown {
  if (depth >= MAX_SANITIZE_DEPTH) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParsedValue(item, depth + 1));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (isUnsafeKey(key)) continue;
    out[key] = sanitizeParsedValue(src[key], depth + 1);
  }
  return out;
}

function sanitizeUrlString(
  rawUrl: string,
  secretValues: Set<string>,
  options: { requireHttp?: boolean } = {}
): {
  safeUrl: string;
  origin: string;
  pathname: string;
  redacted: boolean;
  valid: boolean;
} {
  let redacted = false;
  let cleaned = rawUrl.trim().replace(CONTROL_CHAR_GLOBAL_RE, "");
  if (!cleaned) {
    return { safeUrl: "", origin: "", pathname: "", redacted: false, valid: false };
  }

  // Strip raw userinfo before URL parsing in case the URL contains templates
  cleaned = cleaned.replace(URL_USERINFO_RE, (_m, scheme: string, userinfo: string) => {
    redacted = true;
    const colonIdx = userinfo.indexOf(":");
    const rawUser = colonIdx >= 0 ? userinfo.slice(0, colonIdx) : userinfo;
    const rawPass = colonIdx >= 0 ? userinfo.slice(colonIdx + 1) : "";
    try {
      recordSecretValue(secretValues, decodeURIComponent(userinfo));
      recordSecretValue(secretValues, decodeURIComponent(rawUser));
      if (rawPass) recordSecretValue(secretValues, decodeURIComponent(rawPass));
    } catch {
      recordSecretValue(secretValues, userinfo);
      recordSecretValue(secretValues, rawUser);
      if (rawPass) recordSecretValue(secretValues, rawPass);
    }
    recordSecretValue(secretValues, rawUser);
    if (rawPass) {
      recordSecretValue(secretValues, rawPass);
      const lastColon = rawPass.lastIndexOf(":");
      if (lastColon >= 0) recordSecretValue(secretValues, rawPass.slice(lastColon + 1));
    }
    return scheme;
  });

  if (cleaned.includes("#")) {
    const hashIdx = cleaned.indexOf("#");
    const fragment = cleaned.slice(hashIdx + 1);
    if (fragment.length > 0) {
      redacted = true;
      recordSecretValue(secretValues, fragment);
    }
    cleaned = cleaned.slice(0, hashIdx);
  }

  try {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    const parsed = new URL(normalized);
    if (options.requireHttp !== false && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { safeUrl: "", origin: "", pathname: "", redacted, valid: false };
    }
    if (parsed.username || parsed.password) {
      redacted = true;
      recordSecretValue(secretValues, parsed.username);
      recordSecretValue(secretValues, parsed.password);
      parsed.username = "";
      parsed.password = "";
    }
    if (parsed.hash) {
      redacted = true;
      recordSecretValue(secretValues, parsed.hash.slice(1));
      parsed.hash = "";
    }
    const safeParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (isUnsafeKey(k)) continue;
      if (isAsyncApiSensitiveQueryParam(k) || SENSITIVE_HEADER_VALUE_RE.test(v)) {
        redacted = true;
        recordSecretValue(secretValues, v);
        continue;
      }
      safeParams.append(k, v);
    }
    const queryStr = safeParams.toString();
    const basePath = parsed.pathname.replace(/\/+$/, "");
    const safeUrl = `${parsed.origin}${basePath}${queryStr ? `?${queryStr}` : ""}`;
    return {
      safeUrl,
      origin: parsed.origin,
      pathname: parsed.pathname || "/",
      redacted,
      valid: true
    };
  } catch {
    return { safeUrl: "", origin: "", pathname: "", redacted, valid: false };
  }
}

function scrubText(text: string, secretValues: Set<string>): { value: string; redacted: boolean } {
  let redacted = false;
  let out = text.replace(VAULT_PATH_RE, () => {
    redacted = true;
    return "[REDACTED]";
  });

  out = out.replace(INLINE_URL_RE, (rawMatch) => {
    const res = sanitizeUrlString(rawMatch, secretValues, { requireHttp: false });
    if (res.redacted) redacted = true;
    if (res.valid && res.redacted) return res.safeUrl;
    const hashIdx = rawMatch.indexOf("#");
    let fallback = hashIdx >= 0 ? (recordSecretValue(secretValues, rawMatch.slice(hashIdx + 1)), rawMatch.slice(0, hashIdx)) : rawMatch;
    if (hashIdx >= 0 && rawMatch.length > hashIdx + 1) redacted = true;
    fallback = fallback.replace(URL_USERINFO_RE, (_m, scheme: string, userinfo: string) => {
      redacted = true;
      recordSecretValue(secretValues, userinfo);
      const colonIdx = userinfo.indexOf(":");
      if (colonIdx >= 0) {
        const rawPass = userinfo.slice(colonIdx + 1);
        recordSecretValue(secretValues, rawPass);
        const lastColon = rawPass.lastIndexOf(":");
        if (lastColon >= 0) recordSecretValue(secretValues, rawPass.slice(lastColon + 1));
      }
      return `${scheme}[REDACTED]@`;
    });
    fallback = fallback.replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, qKey: string, qVal: string) => {
      if (!isAsyncApiSensitiveQueryParam(qKey) && !SENSITIVE_HEADER_VALUE_RE.test(qVal)) return match;
      redacted = true;
      recordSecretValue(secretValues, qVal);
      return `${sep}${qKey}=[REDACTED]`;
    });
    return fallback;
  });

  out = out.replace(URL_USERINFO_RE, (_m, scheme: string, userinfo: string) => {
    redacted = true;
    recordSecretValue(secretValues, userinfo);
    const colonIdx = userinfo.indexOf(":");
    if (colonIdx >= 0) {
      recordSecretValue(secretValues, userinfo.slice(0, colonIdx));
      const rawPass = userinfo.slice(colonIdx + 1);
      recordSecretValue(secretValues, rawPass);
      const lastColon = rawPass.lastIndexOf(":");
      if (lastColon >= 0) recordSecretValue(secretValues, rawPass.slice(lastColon + 1));
    }
    return `${scheme}[REDACTED]@`;
  });

  out = out.replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, qKey: string, qVal: string) => {
    if (!isAsyncApiSensitiveQueryParam(qKey) && !SENSITIVE_HEADER_VALUE_RE.test(qVal)) return match;
    redacted = true;
    recordSecretValue(secretValues, qVal);
    return `${sep}${qKey}=[REDACTED]`;
  });

  out = out.replace(INLINE_AUTH_VALUE_RE, (match, scheme: string, val: string) => {
    if (val === "[REDACTED]") return match;
    redacted = true;
    recordSecretValue(secretValues, val);
    return `${scheme} [REDACTED]`;
  });

  out = out.replace(
    INLINE_SENSITIVE_HEADER_RE,
    (
      match,
      cookieHdr: string | undefined,
      authHdr: string | undefined,
      otherHdr: string | undefined
    ) => {
      redacted = true;
      const hdrName = cookieHdr || authHdr || otherHdr || "Authorization";
      const sepIdx = match.search(/[:=]/);
      if (sepIdx >= 0) {
        recordSecretValue(secretValues, match.slice(sepIdx + 1));
      }
      return `${hdrName}: [REDACTED]`;
    }
  );

  out = out.replace(INLINE_TOKEN_RE, (match) => {
    redacted = true;
    recordSecretValue(secretValues, match);
    return "[REDACTED]";
  });

  out = out.replace(INLINE_HMAC_SIG_RE, (match) => {
    redacted = true;
    recordSecretValue(secretValues, match);
    return "[REDACTED]";
  });

  out = out.replace(
    INLINE_JSON_SECRET_KV_RE,
    (
      match,
      q1: string,
      key: string,
      dq: string | undefined,
      dv: string | undefined,
      sq: string | undefined,
      sv: string | undefined
    ) => {
      if (!isSensitiveFieldName(key)) return match;
      redacted = true;
      const q2 = dq ?? sq ?? '"';
      const innerVal = dv ?? sv ?? "";
      if (innerVal && innerVal !== "[REDACTED]") {
        recordSecretValue(secretValues, innerVal);
      }
      return `${q1}${key}${q1}: ${q2}[REDACTED]${q2}`;
    }
  );

  out = out.replace(ENV_SECRET_ASSIGN_RE, (match, envName: string, envVal: string) => {
    if (envVal === "[REDACTED]") return match;
    redacted = true;
    recordSecretValue(secretValues, envVal);
    return `${envName}=[REDACTED]`;
  });

  const sorted = [...secretValues]
    .filter((s) => s.length >= 3 && s !== "[REDACTED]")
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
      redacted = true;
    }
  }

  return { value: out, redacted };
}

function scrubValueDeep(
  value: unknown,
  secretValues: Set<string>,
  depth = 0,
  isSensitiveParent = false
): { value: unknown; redacted: boolean } {
  if (depth >= MAX_SANITIZE_DEPTH) return { value: null, redacted: false };
  if (typeof value === "string") {
    if (isSensitiveParent) {
      if (value && value !== "[REDACTED]") {
        recordSecretValue(secretValues, value);
        return { value: "[REDACTED]", redacted: true };
      }
      return { value: "[REDACTED]", redacted: false };
    }
    const trimmedJson = value.trim();
    if (
      depth + 1 < MAX_SANITIZE_DEPTH &&
      trimmedJson.length <= 65536 &&
      ((trimmedJson.startsWith("{") && trimmedJson.endsWith("}")) ||
        (trimmedJson.startsWith("[") && trimmedJson.endsWith("]")))
    ) {
      try {
        const parsedJson: unknown = JSON.parse(trimmedJson);
        if (parsedJson !== null && typeof parsedJson === "object") {
          const nested = scrubValueDeep(parsedJson, secretValues, depth + 1, false);
          if (nested.redacted) {
            return { value: JSON.stringify(nested.value), redacted: true };
          }
        }
      } catch {
        // Fall through to text scrubbing
      }
    }
    return scrubText(value, secretValues);
  }
  if (value === null || typeof value !== "object") {
    return { value, redacted: false };
  }
  if (Array.isArray(value)) {
    let redacted = false;
    const arr = value.map((item) => {
      const res = scrubValueDeep(item, secretValues, depth + 1, isSensitiveParent);
      if (res.redacted) redacted = true;
      return res.value;
    });
    return { value: arr, redacted };
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let redacted = false;
  for (const key of Object.keys(src)) {
    if (isUnsafeKey(key)) continue;
    const childSensitive = isSensitiveParent || isSensitiveFieldName(key);
    const res = scrubValueDeep(src[key], secretValues, depth + 1, childSensitive);
    if (res.redacted) redacted = true;
    out[key] = res.value;
  }
  return { value: out, redacted };
}

function scrubSchemaDeep(
  schema: unknown,
  secretValues: Set<string>,
  depth = 0,
  inSensitiveProp = false
): unknown {
  if (depth >= MAX_SANITIZE_DEPTH) return undefined;
  if (Array.isArray(schema)) {
    return schema.map((item) => scrubSchemaDeep(item, secretValues, depth + 1, inSensitiveProp));
  }
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(schema)) {
    if (isUnsafeKey(key)) continue;
    const val = schema[key];
    if ((key === "properties" || key === "$defs" || key === "definitions") && isObject(val)) {
      const cleanedMap: Record<string, unknown> = {};
      for (const propKey of Object.keys(val)) {
        if (isUnsafeKey(propKey)) continue;
        cleanedMap[propKey] = scrubSchemaDeep(
          val[propKey],
          secretValues,
          depth + 1,
          isSensitiveFieldName(propKey)
        );
      }
      out[key] = cleanedMap;
    } else if (key === "items" || key === "not" || key === "allOf" || key === "anyOf" || key === "oneOf") {
      out[key] = scrubSchemaDeep(val, secretValues, depth + 1, inSensitiveProp);
    } else if (key === "additionalProperties") {
      out[key] = typeof val === "boolean" ? val : scrubSchemaDeep(val, secretValues, depth + 1, false);
    } else if (key === "const" || key === "default" || key === "example" || key === "examples" || key === "enum") {
      if (inSensitiveProp) {
        scrubValueDeep(val, secretValues, 0, true);
      } else {
        out[key] = scrubValueDeep(val, secretValues).value;
      }
    } else if (key === "description" || key === "title" || key === "$comment" || key === "$ref") {
      out[key] = typeof val === "string" ? scrubText(val, secretValues).value : val;
    } else if (typeof val === "string" || typeof val === "number" || typeof val === "boolean" || val === null) {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) =>
        typeof item === "string" ? scrubText(item, secretValues).value : item
      );
    } else if (isObject(val)) {
      out[key] = scrubSchemaDeep(val, secretValues, depth + 1, false);
    }
  }
  return out;
}

function sanitizeHeaderEntry(
  rawName: string,
  rawValue: string,
  ctx: ParseContext
): { name: string; value: string } | null {
  let hadControl = false;
  if (CONTROL_CHAR_RE.test(rawName) || CONTROL_CHAR_RE.test(rawValue)) {
    hadControl = true;
  }

  // Prevent CRLF header smuggling by truncating header name at CR/LF first
  const nameLine = rawName.split(/[\r\n]/)[0] ?? "";
  const cleanName = nameLine.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (!cleanName || isUnsafeKey(cleanName) || !HEADER_TOKEN_RE.test(cleanName)) {
    if (hadControl) {
      pushWarning(ctx, "Dropped header with invalid or control characters to prevent header injection.");
    }
    return null;
  }

  const rawValueNoCtrl = rawValue.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (hadControl) {
    pushWarning(ctx, `Stripped control/CRLF characters from header "${cleanName}".`);
  }

  if (isAsyncApiSensitiveHeader(cleanName) || SENSITIVE_HEADER_VALUE_RE.test(rawValueNoCtrl)) {
    ctx.redactedSecrets = true;
    recordSecretValue(ctx.secretValues, rawValueNoCtrl);
    return null;
  }

  // Also check if rawValue had smuggled lines containing sensitive tokens
  if (rawValue.includes("\r") || rawValue.includes("\n")) {
    const lines = rawValue.split(/[\r\n]+/);
    for (let i = 1; i < lines.length; i += 1) {
      const smuggledLine = lines[i]?.trim();
      if (!smuggledLine) continue;
      const colonIdx = smuggledLine.indexOf(":");
      if (colonIdx > 0) {
        const smuggledName = smuggledLine.slice(0, colonIdx).trim();
        const smuggledVal = smuggledLine.slice(colonIdx + 1).trim();
        if (isAsyncApiSensitiveHeader(smuggledName) || SENSITIVE_HEADER_VALUE_RE.test(smuggledVal)) {
          ctx.redactedSecrets = true;
          recordSecretValue(ctx.secretValues, smuggledVal);
        }
      }
    }
    // Keep only the first line so smuggled headers cannot leak into value
    const firstLine = (lines[0] ?? "").replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
    const scrubbed = scrubText(firstLine, ctx.secretValues);
    if (scrubbed.redacted) ctx.redactedSecrets = true;
    return { name: cleanName, value: scrubbed.value };
  }

  const scrubbed = scrubText(rawValueNoCtrl, ctx.secretValues);
  if (scrubbed.redacted) ctx.redactedSecrets = true;
  return { name: cleanName, value: scrubbed.value };
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower && k !== name) {
      delete headers[k];
    }
  }
  headers[name] = value;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      delete headers[k];
    }
  }
}

function decodeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveJsonPointer(doc: Record<string, unknown>, ref: string): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  const rawParts = ref.slice(2).split("/");
  let cur: unknown = doc;
  for (const rawPart of rawParts) {
    if (cur === null || cur === undefined) return undefined;
    const decoded = decodeJsonPointerSegment(rawPart);
    if (isUnsafeKey(decoded)) return undefined;

    if (Array.isArray(cur)) {
      const idx = Number(decoded);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (isObject(cur)) {
      if (hasOwn(cur, decoded)) {
        cur = cur[decoded];
      } else {
        let uriDecoded = decoded;
        try {
          uriDecoded = decodeJsonPointerSegment(decodeURIComponent(rawPart));
        } catch {
          return undefined;
        }
        if (isUnsafeKey(uriDecoded) || !hasOwn(cur, uriDecoded)) return undefined;
        cur = cur[uriDecoded];
      }
    } else {
      return undefined;
    }
  }
  return cur;
}

function resolveObjectRef(
  value: unknown,
  ctx: ParseContext,
  visitedRefs: ReadonlySet<string> = new Set(),
  depth = 0
): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  const ref = safeGet(value, "$ref");
  if (typeof ref !== "string") return value;

  if (depth >= MAX_REF_DEPTH) {
    pushWarning(ctx, `Max $ref resolution depth (${MAX_REF_DEPTH}) exceeded at "${ref}".`);
    return undefined;
  }
  if (!ref.startsWith("#/")) {
    pushWarning(ctx, `Skipped external $ref "${scrubText(ref, ctx.secretValues).value}" (only local #/ refs are resolved).`);
    return undefined;
  }
  if (visitedRefs.has(ref)) {
    pushWarning(ctx, `Circular $ref detected at "${ref}".`);
    return undefined;
  }

  const target = resolveJsonPointer(ctx.doc, ref);
  if (!isObject(target)) {
    pushWarning(ctx, `Unresolved local $ref "${ref}".`);
    return undefined;
  }

  const nextVisited = new Set(visitedRefs);
  nextVisited.add(ref);
  const resolvedTarget = resolveObjectRef(target, ctx, nextVisited, depth + 1);
  if (!resolvedTarget) return undefined;

  const merged: Record<string, unknown> = { ...resolvedTarget };
  for (const key of Object.keys(value)) {
    if (key === "$ref" || isUnsafeKey(key)) continue;
    merged[key] = value[key];
  }
  return merged;
}

function mergeJsonSchemas(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(base)) {
    if (!isUnsafeKey(key)) out[key] = base[key];
  }
  for (const key of Object.keys(extra)) {
    if (!isUnsafeKey(key)) out[key] = extra[key];
  }

  const baseReq = Array.isArray(base.required) ? base.required.map(String).filter((k) => !isUnsafeKey(k)) : [];
  const extraReq = Array.isArray(extra.required) ? extra.required.map(String).filter((k) => !isUnsafeKey(k)) : [];
  const req = [...new Set([...baseReq, ...extraReq])];
  if (req.length > 0) out.required = req;

  if (isObject(base.properties) || isObject(extra.properties)) {
    const props: Record<string, unknown> = {};
    if (isObject(base.properties)) {
      for (const k of Object.keys(base.properties)) {
        if (!isUnsafeKey(k)) props[k] = base.properties[k];
      }
    }
    if (isObject(extra.properties)) {
      for (const k of Object.keys(extra.properties)) {
        if (!isUnsafeKey(k)) props[k] = extra.properties[k];
      }
    }
    out.properties = props;
  }

  if (isObject(base.items) && isObject(extra.items)) {
    out.items = mergeJsonSchemas(base.items, extra.items);
  }
  return out;
}

function unwrapMultiFormatSchema(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  if (hasOwn(raw, "schemaFormat") && isObject(raw.schema)) {
    return raw.schema;
  }
  return raw;
}

function resolveSchemaInternal(
  rawSchema: unknown,
  ctx: ParseContext,
  visitedRefs: ReadonlySet<string>,
  refDepth: number,
  schemaDepth: number,
  fieldName = ""
): Record<string, unknown> {
  if (ctx.nodeBudget.remaining <= 0) {
    pushWarning(ctx, "Schema node expansion budget reached; truncated remaining nested schema.");
    return {};
  }
  ctx.nodeBudget.remaining -= 1;

  const unwrapped = unwrapMultiFormatSchema(rawSchema);
  if (!isObject(unwrapped)) return {};

  if (schemaDepth > MAX_SCHEMA_DEPTH) {
    pushWarning(ctx, `Max schema nesting depth (${MAX_SCHEMA_DEPTH}) exceeded; truncated nested schema.`);
    return {};
  }

  const ref = safeGet(unwrapped, "$ref");
  if (typeof ref === "string") {
    if (refDepth >= MAX_REF_DEPTH) {
      pushWarning(ctx, `Max $ref resolution depth (${MAX_REF_DEPTH}) exceeded at "${ref}".`);
      return {};
    }
    if (!ref.startsWith("#/")) {
      pushWarning(ctx, `Skipped external schema $ref "${scrubText(ref, ctx.secretValues).value}".`);
      return {};
    }
    if (visitedRefs.has(ref)) {
      pushWarning(ctx, `Circular schema $ref detected at "${ref}".`);
      return {};
    }
    const target = resolveJsonPointer(ctx.doc, ref);
    if (!isObject(target)) {
      pushWarning(ctx, `Unresolved schema $ref "${ref}".`);
      return {};
    }

    const nextVisited = new Set(visitedRefs);
    nextVisited.add(ref);
    const resolvedTarget = resolveSchemaInternal(target, ctx, nextVisited, refDepth + 1, schemaDepth, fieldName);

    const siblingKeys = Object.keys(unwrapped).filter((k) => k !== "$ref" && !isUnsafeKey(k));
    if (siblingKeys.length === 0) {
      return resolvedTarget;
    }
    const siblingObj: Record<string, unknown> = {};
    for (const k of siblingKeys) {
      siblingObj[k] = unwrapped[k];
    }
    const resolvedSibling = resolveSchemaInternal(siblingObj, ctx, nextVisited, refDepth + 1, schemaDepth, fieldName);
    return mergeJsonSchemas(resolvedTarget, resolvedSibling);
  }

  if (Array.isArray(unwrapped.allOf)) {
    let merged: Record<string, unknown> = {};
    for (const part of unwrapped.allOf) {
      const resolvedPart = resolveSchemaInternal(part, ctx, visitedRefs, refDepth, schemaDepth + 1, fieldName);
      merged = mergeJsonSchemas(merged, resolvedPart);
    }
    const restKeys = Object.keys(unwrapped).filter((k) => k !== "allOf" && !isUnsafeKey(k));
    if (restKeys.length === 0) return merged;
    const restObj: Record<string, unknown> = {};
    for (const k of restKeys) restObj[k] = unwrapped[k];
    const resolvedRest = resolveSchemaInternal(restObj, ctx, visitedRefs, refDepth, schemaDepth + 1, fieldName);
    return mergeJsonSchemas(merged, resolvedRest);
  }

  const sensitiveField = isSensitiveFieldName(fieldName);
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(unwrapped)) {
    if (isUnsafeKey(key)) continue;
    const val = unwrapped[key];

    if (key === "properties" && isObject(val)) {
      const props: Record<string, unknown> = {};
      let count = 0;
      for (const propKey of Object.keys(val)) {
        if (isUnsafeKey(propKey)) continue;
        if (count >= MAX_SCHEMA_KEYS) {
          pushWarning(ctx, `Schema properties truncated at ${MAX_SCHEMA_KEYS} keys.`);
          break;
        }
        props[propKey] = resolveSchemaInternal(val[propKey], ctx, visitedRefs, refDepth, schemaDepth + 1, propKey);
        count += 1;
      }
      out.properties = props;
    } else if (key === "items") {
      if (Array.isArray(val)) {
        out.items = val.map((item) => resolveSchemaInternal(item, ctx, visitedRefs, refDepth, schemaDepth + 1));
      } else if (isObject(val)) {
        out.items = resolveSchemaInternal(val, ctx, visitedRefs, refDepth, schemaDepth + 1);
      }
    } else if (key === "additionalProperties") {
      if (typeof val === "boolean") {
        out.additionalProperties = val;
      } else if (isObject(val)) {
        out.additionalProperties = resolveSchemaInternal(val, ctx, visitedRefs, refDepth, schemaDepth + 1);
      }
    } else if (key === "not" && isObject(val)) {
      out.not = resolveSchemaInternal(val, ctx, visitedRefs, refDepth, schemaDepth + 1);
    } else if ((key === "anyOf" || key === "oneOf") && Array.isArray(val)) {
      out[key] = val.map((branch) => resolveSchemaInternal(branch, ctx, visitedRefs, refDepth, schemaDepth + 1, fieldName));
    } else if (key === "required" && Array.isArray(val)) {
      out.required = val.map(String).filter((r) => !isUnsafeKey(r));
    } else if (key === "example" || key === "default" || key === "const") {
      if (sensitiveField) {
        ctx.redactedSecrets = true;
        if (typeof val === "string") recordSecretValue(ctx.secretValues, val);
        else if (isObject(val) || Array.isArray(val)) {
          scrubValueDeep(val, ctx.secretValues, 0, true);
        }
        // Omit concrete secret values from emitted schema
      } else {
        const scrubbed = scrubValueDeep(val, ctx.secretValues);
        if (scrubbed.redacted) ctx.redactedSecrets = true;
        out[key] = scrubbed.value;
      }
    } else if (key === "examples" && Array.isArray(val)) {
      if (sensitiveField) {
        ctx.redactedSecrets = true;
        scrubValueDeep(val, ctx.secretValues, 0, true);
      } else {
        const scrubbed = scrubValueDeep(val, ctx.secretValues);
        if (scrubbed.redacted) ctx.redactedSecrets = true;
        out.examples = scrubbed.value;
      }
    } else if (key === "enum" && Array.isArray(val)) {
      if (sensitiveField) {
        ctx.redactedSecrets = true;
        scrubValueDeep(val, ctx.secretValues, 0, true);
      } else {
        const scrubbed = scrubValueDeep(val, ctx.secretValues);
        if (scrubbed.redacted) ctx.redactedSecrets = true;
        out.enum = scrubbed.value;
      }
    } else if (typeof val === "string") {
      const scrubbed = scrubText(val, ctx.secretValues);
      if (scrubbed.redacted) ctx.redactedSecrets = true;
      out[key] = scrubbed.value;
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[key] = val;
    } else if (Array.isArray(val)) {
      const scrubbed = scrubValueDeep(val, ctx.secretValues);
      if (scrubbed.redacted) ctx.redactedSecrets = true;
      out[key] = scrubbed.value;
    }
  }

  return out;
}

function resolveSchema(rawSchema: unknown, ctx: ParseContext): JsonSchema | undefined {
  if (!isObject(rawSchema)) return undefined;
  const resolved = resolveSchemaInternal(rawSchema, ctx, new Set(), 0, 0, "");
  return Object.keys(resolved).length > 0 ? (resolved as JsonSchema) : undefined;
}

function sampleStringForFormat(format: string | undefined, minLength?: number): string {
  switch (format) {
    case "uuid":
      return "00000000-0000-4000-8000-000000000000";
    case "date-time":
      return "2026-01-01T00:00:00Z";
    case "date":
      return "2026-01-01";
    case "time":
      return "00:00:00Z";
    case "email":
      return "webhook@example.com";
    case "uri":
    case "url":
      return "https://example.com/resource";
    case "hostname":
      return "webhooks.example.com";
    case "ipv4":
      return "127.0.0.1";
    default: {
      const base = "sample";
      if (typeof minLength === "number" && Number.isFinite(minLength) && minLength > base.length) {
        return base.padEnd(Math.min(Math.floor(minLength), 64), "x");
      }
      return base;
    }
  }
}

function synthesizeSampleFromSchema(
  schema: unknown,
  ctx: ParseContext,
  depth = 0,
  fieldName = ""
): unknown {
  if (!isObject(schema) || depth > MAX_SAMPLE_DEPTH) return undefined;
  const sensitive = isSensitiveFieldName(fieldName);

  if (!sensitive) {
    if (hasOwn(schema, "const") && schema.const !== undefined) {
      const s = scrubValueDeep(schema.const, ctx.secretValues);
      if (s.redacted) ctx.redactedSecrets = true;
      return s.value;
    }
    if (hasOwn(schema, "example") && schema.example !== undefined) {
      const s = scrubValueDeep(schema.example, ctx.secretValues);
      if (s.redacted) ctx.redactedSecrets = true;
      return s.value;
    }
    if (Array.isArray(schema.examples) && schema.examples.length > 0) {
      const s = scrubValueDeep(schema.examples[0], ctx.secretValues);
      if (s.redacted) ctx.redactedSecrets = true;
      return s.value;
    }
    if (hasOwn(schema, "default") && schema.default !== undefined) {
      const s = scrubValueDeep(schema.default, ctx.secretValues);
      if (s.redacted) ctx.redactedSecrets = true;
      return s.value;
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const s = scrubValueDeep(schema.enum[0], ctx.secretValues);
      if (s.redacted) ctx.redactedSecrets = true;
      return s.value;
    }
  } else {
    ctx.redactedSecrets = true;
    const rawSensType = schema.type;
    const sensType = Array.isArray(rawSensType)
      ? (rawSensType.find((t) => t !== "null") ?? rawSensType[0])
      : rawSensType;
    if (sensType === "integer" || sensType === "number") return 0;
    if (sensType === "boolean") return false;
    return "[REDACTED]";
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const candidate = schema.oneOf.find((b) => isObject(b) && b.type !== "null") ?? schema.oneOf[0];
    return synthesizeSampleFromSchema(candidate, ctx, depth + 1, fieldName);
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const candidate = schema.anyOf.find((b) => isObject(b) && b.type !== "null") ?? schema.anyOf[0];
    return synthesizeSampleFromSchema(candidate, ctx, depth + 1, fieldName);
  }

  const rawType = schema.type;
  const primaryType = Array.isArray(rawType)
    ? (rawType.find((t) => t !== "null") ?? rawType[0])
    : rawType;

  if (primaryType === "object" || isObject(schema.properties)) {
    const out: Record<string, unknown> = {};
    if (isObject(schema.properties)) {
      let count = 0;
      for (const propKey of Object.keys(schema.properties)) {
        if (isUnsafeKey(propKey)) continue;
        if (count >= MAX_SCHEMA_KEYS) break;
        const propVal = synthesizeSampleFromSchema(schema.properties[propKey], ctx, depth + 1, propKey);
        if (propVal !== undefined) {
          out[propKey] = propVal;
        } else if (Array.isArray(schema.required) && schema.required.includes(propKey)) {
          out[propKey] = isSensitiveFieldName(propKey) ? "[REDACTED]" : "sample";
        }
        count += 1;
      }
    }
    return out;
  }

  if (primaryType === "array") {
    if (Array.isArray(schema.items)) {
      return schema.items
        .map((item) => synthesizeSampleFromSchema(item, ctx, depth + 1))
        .filter((v) => v !== undefined);
    }
    if (isObject(schema.items) && Object.keys(schema.items).length > 0) {
      const itemVal = synthesizeSampleFromSchema(schema.items, ctx, depth + 1);
      return itemVal === undefined ? [] : [itemVal];
    }
    return [];
  }

  if (primaryType === "integer") {
    const min = typeof schema.minimum === "number" && Number.isFinite(schema.minimum) ? Math.ceil(schema.minimum) : 1;
    return min;
  }
  if (primaryType === "number") {
    const min = typeof schema.minimum === "number" && Number.isFinite(schema.minimum) ? schema.minimum : 1;
    return min;
  }
  if (primaryType === "boolean") return true;
  if (primaryType === "null") return null;
  if (primaryType === "string") {
    const fmt = typeof schema.format === "string" ? schema.format : undefined;
    const minLen = typeof schema.minLength === "number" ? schema.minLength : undefined;
    return sampleStringForFormat(fmt, minLen);
  }

  return {};
}

function substituteTemplateVariables(
  template: string,
  variables: Record<string, unknown> | undefined,
  ctx: ParseContext,
  encodeValue: boolean
): string {
  return template.replace(/\{([^{}]+)\}/g, (_full, rawName: string) => {
    const name = rawName.trim();
    if (!name || isUnsafeKey(name)) return "sample";
    const rawVar = variables ? safeGet(variables, name) : undefined;
    const resolvedVar = resolveObjectRef(rawVar, ctx) ?? (isObject(rawVar) ? rawVar : undefined);
    if (isSensitiveFieldName(name)) {
      ctx.redactedSecrets = true;
      if (resolvedVar) {
        for (const k of ["default", "example"]) {
          const sv = safeGet(resolvedVar, k);
          if (typeof sv === "string") recordSecretValue(ctx.secretValues, sv);
        }
      }
      return "redacted";
    }
    let chosen: unknown = undefined;
    if (resolvedVar) {
      if (hasOwn(resolvedVar, "default") && resolvedVar.default !== undefined) {
        chosen = resolvedVar.default;
      } else if (Array.isArray(resolvedVar.enum) && resolvedVar.enum.length > 0) {
        chosen = resolvedVar.enum[0];
      } else if (hasOwn(resolvedVar, "example") && resolvedVar.example !== undefined) {
        chosen = resolvedVar.example;
      } else if (Array.isArray(resolvedVar.examples) && resolvedVar.examples.length > 0) {
        chosen = resolvedVar.examples[0];
      } else if (isObject(resolvedVar.schema)) {
        const schema = resolveSchema(resolvedVar.schema, ctx);
        chosen = synthesizeSampleFromSchema(schema, ctx, 0, name);
      }
    }
    const strVal = chosen !== undefined && chosen !== null && typeof chosen !== "object" ? String(chosen) : "sample";
    const cleanVal = strVal.replace(CONTROL_CHAR_GLOBAL_RE, "");
    const scrubbed = scrubText(cleanVal, ctx.secretValues);
    if (scrubbed.redacted) ctx.redactedSecrets = true;
    const finalVal = scrubbed.value || "sample";
    return encodeValue ? encodeURIComponent(finalVal) : finalVal;
  });
}

function extractBaseUrlFromServers(doc: Record<string, unknown>, ctx: ParseContext): string | undefined {
  const servers = safeGet(doc, "servers");
  if (!isObject(servers)) return undefined;

  const candidates: Array<{ score: number; rawUrl: string }> = [];

  for (const serverKey of Object.keys(servers)) {
    if (isUnsafeKey(serverKey)) continue;
    const rawServer = safeGet(servers, serverKey);
    const server = resolveObjectRef(rawServer, ctx);
    if (!server) continue;

    const protocol = typeof server.protocol === "string" ? server.protocol.trim().toLowerCase() : "";
    const vars = isObject(server.variables) ? server.variables : undefined;
    const rawUrlField = typeof server.url === "string" ? server.url.trim() : "";
    const rawHostField = typeof server.host === "string" ? server.host.trim() : "";
    const rawPathname = typeof server.pathname === "string" ? server.pathname.trim() : "";

    let assembled = "";
    if (rawUrlField) {
      const substituted = substituteTemplateVariables(rawUrlField, vars, ctx, false);
      if (/^https?:\/\//i.test(substituted)) {
        assembled = substituted;
      } else if (protocol === "http" || protocol === "https") {
        assembled = `${protocol}://${substituted.replace(/^\/+/, "")}`;
      }
    } else if (rawHostField) {
      const hostSub = substituteTemplateVariables(rawHostField, vars, ctx, false);
      const pathSub = rawPathname ? substituteTemplateVariables(rawPathname, vars, ctx, false) : "";
      const normPath = pathSub ? (pathSub.startsWith("/") ? pathSub : `/${pathSub}`) : "";
      if (/^https?:\/\//i.test(hostSub)) {
        assembled = `${hostSub.replace(/\/+$/, "")}${normPath}`;
      } else if (protocol === "http" || protocol === "https") {
        assembled = `${protocol}://${hostSub.replace(/\/+$/, "")}${normPath}`;
      }
    }

    if (!assembled) continue;
    const score = protocol === "https" || protocol === "http" ? 2 : 1;
    candidates.push({ score, rawUrl: assembled });
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    const sanitized = sanitizeUrlString(cand.rawUrl, ctx.secretValues, { requireHttp: true });
    if (sanitized.redacted) ctx.redactedSecrets = true;
    if (sanitized.valid && sanitized.safeUrl) {
      return sanitized.safeUrl;
    }
  }

  return undefined;
}

function normalizeChannelPath(
  rawChannel: string,
  parameters: Record<string, unknown> | undefined,
  ctx: ParseContext
): string {
  const noCtrl = rawChannel.trim().replace(CONTROL_CHAR_GLOBAL_RE, "");
  if (!noCtrl) return "/";

  let working = noCtrl;
  if (/^https?:\/\//i.test(working)) {
    const sanitized = sanitizeUrlString(working, ctx.secretValues, { requireHttp: true });
    if (sanitized.redacted) ctx.redactedSecrets = true;
    working = sanitized.valid ? sanitized.pathname : "/";
  } else {
    // Strip fragment and any embedded query string from channel path
    const hashIdx = working.indexOf("#");
    if (hashIdx >= 0) {
      const frag = working.slice(hashIdx + 1);
      if (frag) {
        ctx.redactedSecrets = true;
        recordSecretValue(ctx.secretValues, frag);
      }
      working = working.slice(0, hashIdx);
    }
    const queryIdx = working.indexOf("?");
    if (queryIdx >= 0) {
      const rawQuery = working.slice(queryIdx + 1);
      const params = new URLSearchParams(rawQuery);
      for (const [k, v] of params.entries()) {
        if (isAsyncApiSensitiveQueryParam(k) || SENSITIVE_HEADER_VALUE_RE.test(v)) {
          ctx.redactedSecrets = true;
          recordSecretValue(ctx.secretValues, v);
        }
      }
      working = working.slice(0, queryIdx);
    }
  }

  working = substituteTemplateVariables(working, parameters, ctx, true);
  const scrubbed = scrubText(working, ctx.secretValues);
  if (scrubbed.redacted) ctx.redactedSecrets = true;
  working = scrubbed.value;

  // Normalize slashes and strip path traversal segments
  const rawSegments = working.split("/").filter((s) => s.length > 0 && s !== "." && s !== "..");
  if (rawSegments.length === 0) return "/";
  return `/${rawSegments.join("/")}`;
}

function extractHttpBinding(obj: Record<string, unknown> | undefined, ctx: ParseContext): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  const bindings = safeGet(obj, "bindings");
  const resolvedBindings = resolveObjectRef(bindings, ctx);
  if (!resolvedBindings) return undefined;
  const httpBinding = safeGet(resolvedBindings, "http");
  return resolveObjectRef(httpBinding, ctx);
}

function extractMethodFromBindings(
  bindingsList: Array<Record<string, unknown> | undefined>
): string {
  for (const b of bindingsList) {
    if (!b) continue;
    const rawMethod = safeGet(b, "method");
    if (typeof rawMethod === "string") {
      const upper = rawMethod.trim().toUpperCase();
      if (VALID_HTTP_METHODS.has(upper)) {
        return upper;
      }
    }
  }
  return "POST";
}

function extractStatusCodeFromObject(obj: Record<string, unknown> | undefined): number | undefined {
  if (!obj) return undefined;
  for (const key of ["statusCode", "status", "x-expected-status", "expectedStatus"]) {
    const val = safeGet(obj, key);
    const num = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
    if (Number.isInteger(num) && num >= 100 && num <= 599) {
      return num;
    }
  }
  return undefined;
}

function extractResponseMeta(
  sources: Array<Record<string, unknown> | undefined>,
  bindingsList: Array<Record<string, unknown> | undefined>,
  replyObj: Record<string, unknown> | undefined,
  ctx: ParseContext
): { explicitStatus?: number; responseSchema?: JsonSchema } {
  let explicitStatus: number | undefined;
  let responseSchema: JsonSchema | undefined;

  for (const b of bindingsList) {
    if (!b) continue;
    if (explicitStatus === undefined) {
      explicitStatus = extractStatusCodeFromObject(b);
    }
    const rawResp = safeGet(b, "response");
    const respObj = resolveObjectRef(rawResp, ctx);
    if (respObj) {
      if (explicitStatus === undefined) {
        explicitStatus = extractStatusCodeFromObject(respObj);
      }
      if (!responseSchema) {
        const schemaCandidate = safeGet(respObj, "schema") ?? safeGet(respObj, "payload") ?? respObj;
        if (isObject(schemaCandidate) && hasSchemaKeywords(schemaCandidate)) {
          responseSchema = resolveSchema(schemaCandidate, ctx);
        }
      }
    }
  }

  for (const src of sources) {
    if (!src) continue;
    if (explicitStatus === undefined) {
      explicitStatus = extractStatusCodeFromObject(src);
    }
    for (const extKey of ["x-response", "x-ack"]) {
      const rawExt = safeGet(src, extKey);
      const extObj = resolveObjectRef(rawExt, ctx);
      if (!extObj) continue;
      if (explicitStatus === undefined) {
        explicitStatus = extractStatusCodeFromObject(extObj);
      }
      if (!responseSchema) {
        const schemaCandidate = safeGet(extObj, "schema") ?? safeGet(extObj, "payload") ?? extObj;
        if (isObject(schemaCandidate) && hasSchemaKeywords(schemaCandidate)) {
          responseSchema = resolveSchema(schemaCandidate, ctx);
        }
      }
    }
  }

  if (replyObj) {
    const replyBinding = extractHttpBinding(replyObj, ctx);
    if (explicitStatus === undefined) {
      explicitStatus = extractStatusCodeFromObject(replyBinding) ?? extractStatusCodeFromObject(replyObj);
    }
    if (!responseSchema) {
      responseSchema = extractSchemaFromReply(replyObj, ctx);
    }
  }

  return { explicitStatus, responseSchema };
}

function hasSchemaKeywords(obj: Record<string, unknown>): boolean {
  return (
    hasOwn(obj, "$ref") ||
    hasOwn(obj, "type") ||
    hasOwn(obj, "properties") ||
    hasOwn(obj, "items") ||
    hasOwn(obj, "required") ||
    hasOwn(obj, "allOf") ||
    hasOwn(obj, "anyOf") ||
    hasOwn(obj, "oneOf") ||
    hasOwn(obj, "enum") ||
    hasOwn(obj, "const") ||
    hasOwn(obj, "schemaFormat")
  );
}

function extractSchemaFromReply(replyObj: Record<string, unknown>, ctx: ParseContext): JsonSchema | undefined {
  const rawMessages = safeGet(replyObj, "messages");
  if (Array.isArray(rawMessages)) {
    for (const rawMsg of rawMessages) {
      const msg = resolveMessageObject(rawMsg, ctx);
      if (msg && isObject(msg.payload)) {
        const schema = resolveSchema(msg.payload, ctx);
        if (schema) return schema;
      }
    }
  }
  const rawChannel = safeGet(replyObj, "channel");
  const replyChannel = resolveObjectRef(rawChannel, ctx);
  if (replyChannel) {
    const channelMsgs = safeGet(replyChannel, "messages");
    if (isObject(channelMsgs)) {
      for (const msgKey of Object.keys(channelMsgs)) {
        if (isUnsafeKey(msgKey)) continue;
        const msg = resolveMessageObject(channelMsgs[msgKey], ctx);
        if (msg && isObject(msg.payload)) {
          const schema = resolveSchema(msg.payload, ctx);
          if (schema) return schema;
        }
      }
    }
  }
  return undefined;
}

function mergeTraits(
  target: Record<string, unknown>,
  ctx: ParseContext
): Record<string, unknown> {
  const rawTraits = safeGet(target, "traits");
  if (!Array.isArray(rawTraits) || rawTraits.length === 0) return target;
  let merged: Record<string, unknown> = {};
  for (const rawTrait of rawTraits) {
    const trait = resolveObjectRef(rawTrait, ctx);
    if (!trait) continue;
    for (const k of Object.keys(trait)) {
      if (isUnsafeKey(k) || k === "traits") continue;
      merged[k] = trait[k];
    }
  }
  for (const k of Object.keys(target)) {
    if (isUnsafeKey(k) || k === "traits") continue;
    merged[k] = target[k];
  }
  return merged;
}

function resolveMessageObject(rawMsg: unknown, ctx: ParseContext): Record<string, unknown> | undefined {
  const resolved = resolveObjectRef(rawMsg, ctx);
  if (!resolved) return undefined;
  return mergeTraits(resolved, ctx);
}

function extractHeadersFromContainer(
  rawHeaders: unknown,
  ctx: ParseContext,
  target: Record<string, string>
): void {
  const resolved = resolveObjectRef(rawHeaders, ctx);
  if (!resolved) return;

  const isSchemaObj =
    resolved.type === "object" ||
    isObject(resolved.properties) ||
    hasOwn(resolved, "allOf") ||
    hasOwn(resolved, "$ref");

  if (isSchemaObj) {
    const schema = resolveSchema(resolved, ctx);
    if (!schema || !isObject(schema.properties)) return;
    for (const propKey of Object.keys(schema.properties)) {
      if (isUnsafeKey(propKey)) continue;
      const propSchema = schema.properties[propKey];
      const rawVal = synthesizeSampleFromSchema(propSchema, ctx, 0, propKey);
      const valStr = rawVal !== undefined && rawVal !== null && typeof rawVal !== "object" ? String(rawVal) : "sample";
      const sanitized = sanitizeHeaderEntry(propKey, valStr, ctx);
      if (sanitized) {
        setHeaderCaseInsensitive(target, sanitized.name, sanitized.value);
      }
    }
    return;
  }

  for (const key of Object.keys(resolved)) {
    if (isUnsafeKey(key)) continue;
    const val = resolved[key];
    if (val === undefined || val === null || typeof val === "object") continue;
    const sanitized = sanitizeHeaderEntry(key, String(val), ctx);
    if (sanitized) {
      setHeaderCaseInsensitive(target, sanitized.name, sanitized.value);
    }
  }
}

function extractSamplePayloadAndHeadersFromMessage(
  msg: Record<string, unknown> | undefined,
  payloadSchema: JsonSchema | undefined,
  ctx: ParseContext,
  headersOut: Record<string, string>
): unknown {
  if (msg) {
    extractHeadersFromContainer(safeGet(msg, "headers"), ctx, headersOut);

    const examples = safeGet(msg, "examples");
    if (Array.isArray(examples) && examples.length > 0) {
      for (const ex of examples) {
        if (!isObject(ex)) continue;
        if (isObject(ex.headers)) {
          extractHeadersFromContainer(ex.headers, ctx, headersOut);
        }
        if (hasOwn(ex, "payload") && ex.payload !== undefined) {
          const scrubbed = scrubValueDeep(ex.payload, ctx.secretValues);
          if (scrubbed.redacted) ctx.redactedSecrets = true;
          return scrubbed.value;
        }
      }
    }
  }

  if (payloadSchema) {
    return synthesizeSampleFromSchema(payloadSchema, ctx, 0, "");
  }

  return undefined;
}

function slugify(text: string, fallback = "channel"): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueChannelId(seed: string, used: Set<string>): string {
  const base = slugify(seed, "channel");
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}-${n}`)) n += 1;
  const out = `${base}-${n}`;
  used.add(out);
  return out;
}

function buildChannelRecord(params: {
  channelKey: string;
  address: string;
  channelObj: Record<string, unknown>;
  operationObj?: Record<string, unknown>;
  operationId?: string;
  direction: "publish" | "subscribe" | "send" | "receive";
  messageObj?: Record<string, unknown>;
  messageLabel?: string;
  defaultContentType: string;
  usedIds: Set<string>;
  ctx: ParseContext;
}): InternalChannelRecord {
  const {
    channelKey,
    address,
    channelObj,
    operationObj,
    operationId,
    direction,
    messageObj,
    messageLabel,
    defaultContentType,
    usedIds,
    ctx
  } = params;

  const channelBinding = extractHttpBinding(channelObj, ctx);
  const opBinding = extractHttpBinding(operationObj, ctx);
  const msgBinding = extractHttpBinding(messageObj, ctx);
  const bindingsList = [opBinding, msgBinding, channelBinding];

  const method = extractMethodFromBindings(bindingsList);
  const channelParams = isObject(channelObj.parameters) ? channelObj.parameters : undefined;
  const normalizedPath = normalizeChannelPath(address, channelParams, ctx);

  const rawPayload = messageObj ? safeGet(messageObj, "payload") : undefined;
  const payloadSchema = rawPayload !== undefined ? resolveSchema(rawPayload, ctx) : undefined;

  const headers: Record<string, string> = {};
  if (channelBinding) extractHeadersFromContainer(safeGet(channelBinding, "headers"), ctx, headers);
  if (opBinding) extractHeadersFromContainer(safeGet(opBinding, "headers"), ctx, headers);
  if (msgBinding) extractHeadersFromContainer(safeGet(msgBinding, "headers"), ctx, headers);

  const samplePayload = extractSamplePayloadAndHeadersFromMessage(messageObj, payloadSchema, ctx, headers);

  const rawContentType =
    (messageObj && typeof messageObj.contentType === "string" ? messageObj.contentType : undefined) ??
    defaultContentType;
  if (rawContentType && !hasHeaderCaseInsensitive(headers, "content-type")) {
    const ct = sanitizeHeaderEntry("content-type", rawContentType, ctx);
    if (ct) setHeaderCaseInsensitive(headers, ct.name, ct.value);
  }
  deleteHeaderCaseInsensitive(headers, "host");

  const replyObj = operationObj ? resolveObjectRef(safeGet(operationObj, "reply"), ctx) : undefined;
  const { explicitStatus, responseSchema } = extractResponseMeta(
    [operationObj, messageObj, channelObj],
    bindingsList,
    replyObj,
    ctx
  );

  const expectedStatus = explicitStatus ?? (responseSchema ? 200 : 202);

  const rawSummary =
    (operationObj && typeof operationObj.summary === "string" ? operationObj.summary : undefined) ??
    (messageObj && typeof messageObj.summary === "string" ? messageObj.summary : undefined) ??
    (messageObj && typeof messageObj.title === "string" ? messageObj.title : undefined) ??
    (typeof channelObj.summary === "string" ? channelObj.summary : undefined) ??
    (operationObj && typeof operationObj.description === "string" ? operationObj.description : undefined) ??
    (typeof channelObj.description === "string" ? channelObj.description : undefined);

  let summary: string | undefined;
  if (rawSummary && rawSummary.trim()) {
    const cleanSummary = scrubText(rawSummary.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim(), ctx.secretValues);
    if (cleanSummary.redacted) ctx.redactedSecrets = true;
    summary = cleanSummary.value;
  }

  const scrubbedChannel = scrubText(channelKey.replace(CONTROL_CHAR_GLOBAL_RE, ""), ctx.secretValues);
  if (scrubbedChannel.redacted) ctx.redactedSecrets = true;

  const cleanOpId = operationId
    ? scrubText(operationId.replace(CONTROL_CHAR_GLOBAL_RE, "").trim(), ctx.secretValues).value
    : undefined;

  const idSeed = [cleanOpId || scrubbedChannel.value, direction, messageLabel].filter(Boolean).join("-");
  const id = uniqueChannelId(idSeed, usedIds);

  const parsed: ParsedAsyncApiChannel = {
    id,
    channel: scrubbedChannel.value || normalizedPath,
    ...(cleanOpId ? { operationId: cleanOpId } : {}),
    direction,
    method,
    path: normalizedPath,
    ...(summary ? { summary } : {}),
    headers,
    ...(payloadSchema ? { payloadSchema } : {}),
    ...(samplePayload !== undefined ? { samplePayload } : {}),
    expectedStatus,
    ...(responseSchema ? { responseSchema } : {})
  };

  return { parsed, explicitStatus };
}

function extractV2Messages(rawMessage: unknown, ctx: ParseContext): Array<{ label?: string; msg: Record<string, unknown> }> {
  if (!isObject(rawMessage)) return [];
  const oneOf = safeGet(rawMessage, "oneOf");
  if (Array.isArray(oneOf)) {
    const results: Array<{ label?: string; msg: Record<string, unknown> }> = [];
    for (let i = 0; i < oneOf.length; i += 1) {
      const resolved = resolveMessageObject(oneOf[i], ctx);
      if (!resolved) continue;
      const label =
        (typeof resolved.name === "string" && resolved.name.trim()) ||
        (typeof resolved.messageId === "string" && resolved.messageId.trim()) ||
        `msg-${i + 1}`;
      results.push({ label, msg: resolved });
    }
    return results;
  }
  const single = resolveMessageObject(rawMessage, ctx);
  if (!single) return [];
  return [{ msg: single }];
}

function parseAsyncApiV2Channels(
  doc: Record<string, unknown>,
  defaultContentType: string,
  ctx: ParseContext
): InternalChannelRecord[] {
  const rawChannels = safeGet(doc, "channels");
  if (!isObject(rawChannels)) return [];

  const records: InternalChannelRecord[] = [];
  const usedIds = new Set<string>();

  for (const channelKey of Object.keys(rawChannels)) {
    if (isUnsafeKey(channelKey)) continue;
    if (records.length >= MAX_CHANNELS) {
      pushWarning(ctx, `AsyncAPI specification exceeded maximum of ${MAX_CHANNELS} channels; remaining channels were skipped.`);
      break;
    }

    const channelObj = resolveObjectRef(safeGet(rawChannels, channelKey), ctx);
    if (!channelObj) continue;

    for (const dir of ["publish", "subscribe"] as const) {
      const rawOp = safeGet(channelObj, dir);
      const opObjRaw = resolveObjectRef(rawOp, ctx);
      if (!opObjRaw) continue;
      if (records.length >= MAX_CHANNELS) {
        pushWarning(ctx, `AsyncAPI specification exceeded maximum of ${MAX_CHANNELS} channels; remaining operations were skipped.`);
        break;
      }

      const opObj = mergeTraits(opObjRaw, ctx);
      const operationId = typeof opObj.operationId === "string" && opObj.operationId.trim() ? opObj.operationId.trim() : undefined;
      const messages = extractV2Messages(safeGet(opObj, "message"), ctx);

      if (messages.length === 0) {
        records.push(
          buildChannelRecord({
            channelKey,
            address: channelKey,
            channelObj,
            operationObj: opObj,
            operationId,
            direction: dir,
            defaultContentType,
            usedIds,
            ctx
          })
        );
      } else {
        for (const entry of messages) {
          if (records.length >= MAX_CHANNELS) break;
          records.push(
            buildChannelRecord({
              channelKey,
              address: channelKey,
              channelObj,
              operationObj: opObj,
              operationId,
              direction: dir,
              messageObj: entry.msg,
              messageLabel: messages.length > 1 ? entry.label : undefined,
              defaultContentType,
              usedIds,
              ctx
            })
          );
        }
      }
    }
  }

  return records;
}

function resolveV3ChannelKeyFromRef(rawChannel: unknown): string | undefined {
  if (!isObject(rawChannel)) return undefined;
  const ref = safeGet(rawChannel, "$ref");
  if (typeof ref === "string" && ref.startsWith("#/channels/")) {
    const seg = ref.slice("#/channels/".length).split("/")[0];
    if (seg) {
      const decoded = decodeJsonPointerSegment(seg);
      if (!isUnsafeKey(decoded)) return decoded;
    }
  }
  return undefined;
}

function extractV3ChannelMessages(
  channelObj: Record<string, unknown>,
  ctx: ParseContext
): Array<{ label?: string; msg: Record<string, unknown> }> {
  const rawMsgs = safeGet(channelObj, "messages");
  if (!isObject(rawMsgs)) return [];
  const out: Array<{ label?: string; msg: Record<string, unknown> }> = [];
  for (const key of Object.keys(rawMsgs)) {
    if (isUnsafeKey(key)) continue;
    const msg = resolveMessageObject(rawMsgs[key], ctx);
    if (msg) out.push({ label: key, msg });
  }
  return out;
}

function parseAsyncApiV3Channels(
  doc: Record<string, unknown>,
  defaultContentType: string,
  ctx: ParseContext
): InternalChannelRecord[] {
  const records: InternalChannelRecord[] = [];
  const usedIds = new Set<string>();
  const rawOperations = safeGet(doc, "operations");

  if (isObject(rawOperations) && Object.keys(rawOperations).some((k) => !isUnsafeKey(k))) {
    for (const opKey of Object.keys(rawOperations)) {
      if (isUnsafeKey(opKey)) continue;
      if (records.length >= MAX_CHANNELS) {
        pushWarning(ctx, `AsyncAPI specification exceeded maximum of ${MAX_CHANNELS} operations; remaining operations were skipped.`);
        break;
      }

      const opRaw = resolveObjectRef(safeGet(rawOperations, opKey), ctx);
      if (!opRaw) continue;
      const opObj = mergeTraits(opRaw, ctx);

      const rawAction = typeof opObj.action === "string" ? opObj.action.trim().toLowerCase() : "";
      const direction: "send" | "receive" = rawAction === "receive" ? "receive" : "send";

      const rawChannelRef = safeGet(opObj, "channel");
      const channelObj = resolveObjectRef(rawChannelRef, ctx);
      if (!channelObj) {
        pushWarning(ctx, `AsyncAPI 3.0 operation "${opKey}" references missing channel.`);
        continue;
      }

      const channelKey = resolveV3ChannelKeyFromRef(rawChannelRef) ?? opKey;
      const address =
        (typeof channelObj.address === "string" && channelObj.address.trim()) ||
        channelKey;

      const messages: Array<{ label?: string; msg: Record<string, unknown> }> = [];
      const rawOpMessages = safeGet(opObj, "messages");
      if (Array.isArray(rawOpMessages) && rawOpMessages.length > 0) {
        for (let i = 0; i < rawOpMessages.length; i += 1) {
          const msg = resolveMessageObject(rawOpMessages[i], ctx);
          if (!msg) continue;
          const label =
            (typeof msg.name === "string" && msg.name.trim()) ||
            (typeof msg.title === "string" && msg.title.trim()) ||
            `msg-${i + 1}`;
          messages.push({ label, msg });
        }
      } else {
        messages.push(...extractV3ChannelMessages(channelObj, ctx));
      }

      if (messages.length === 0) {
        records.push(
          buildChannelRecord({
            channelKey,
            address,
            channelObj,
            operationObj: opObj,
            operationId: opKey,
            direction,
            defaultContentType,
            usedIds,
            ctx
          })
        );
      } else {
        for (const entry of messages) {
          if (records.length >= MAX_CHANNELS) break;
          records.push(
            buildChannelRecord({
              channelKey,
              address,
              channelObj,
              operationObj: opObj,
              operationId: opKey,
              direction,
              messageObj: entry.msg,
              messageLabel: messages.length > 1 ? entry.label : undefined,
              defaultContentType,
              usedIds,
              ctx
            })
          );
        }
      }
    }
  }

  // Fallback: if no operations yielded channels, inspect channels directly
  if (records.length === 0) {
    const rawChannels = safeGet(doc, "channels");
    if (isObject(rawChannels)) {
      for (const channelKey of Object.keys(rawChannels)) {
        if (isUnsafeKey(channelKey)) continue;
        if (records.length >= MAX_CHANNELS) {
          pushWarning(ctx, `AsyncAPI specification exceeded maximum of ${MAX_CHANNELS} channels; remaining channels were skipped.`);
          break;
        }
        const channelObj = resolveObjectRef(safeGet(rawChannels, channelKey), ctx);
        if (!channelObj) continue;
        const address =
          (typeof channelObj.address === "string" && channelObj.address.trim()) ||
          channelKey;
        const messages = extractV3ChannelMessages(channelObj, ctx);
        if (messages.length === 0) {
          records.push(
            buildChannelRecord({
              channelKey,
              address,
              channelObj,
              direction: "send",
              defaultContentType,
              usedIds,
              ctx
            })
          );
        } else {
          for (const entry of messages) {
            if (records.length >= MAX_CHANNELS) break;
            records.push(
              buildChannelRecord({
                channelKey,
                address,
                channelObj,
                direction: "send",
                messageObj: entry.msg,
                messageLabel: messages.length > 1 ? entry.label : undefined,
                defaultContentType,
                usedIds,
                ctx
              })
            );
          }
        }
      }
    }
  }

  return records;
}

function finalScrubChannel(ch: ParsedAsyncApiChannel, secretValues: Set<string>): ParsedAsyncApiChannel {
  const scrubbedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(ch.headers)) {
    if (isUnsafeKey(k) || isAsyncApiSensitiveHeader(k) || SENSITIVE_HEADER_VALUE_RE.test(v)) {
      recordSecretValue(secretValues, v);
      continue;
    }
    scrubbedHeaders[k] = scrubText(v, secretValues).value;
  }

  return {
    id: ch.id,
    channel: scrubText(ch.channel, secretValues).value,
    ...(ch.operationId ? { operationId: scrubText(ch.operationId, secretValues).value } : {}),
    direction: ch.direction,
    method: ch.method,
    path: scrubText(ch.path, secretValues).value,
    ...(ch.summary ? { summary: scrubText(ch.summary, secretValues).value } : {}),
    headers: scrubbedHeaders,
    ...(ch.payloadSchema ? { payloadSchema: scrubSchemaDeep(ch.payloadSchema, secretValues) as JsonSchema } : {}),
    ...(ch.samplePayload !== undefined ? { samplePayload: scrubValueDeep(ch.samplePayload, secretValues).value } : {}),
    expectedStatus: ch.expectedStatus,
    ...(ch.responseSchema ? { responseSchema: scrubSchemaDeep(ch.responseSchema, secretValues) as JsonSchema } : {})
  };
}

function parseRawDocument(rawText: string): Record<string, unknown> {
  if (typeof rawText !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "AsyncAPI input must be a string.", {
      fallbackHint: "Pass a YAML or JSON AsyncAPI 2.x or 3.0 document."
    });
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_SOURCE_BYTES) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `AsyncAPI payload exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
      { fallbackHint: "Reduce the AsyncAPI document below 2 MiB or split into smaller specs." }
    );
  }
  if (rawText.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", "AsyncAPI input contains NUL bytes.", {
      fallbackHint: "Provide a valid UTF-8 YAML or JSON AsyncAPI document without binary data."
    });
  }

  const cleaned = stripBom(rawText).trim();
  if (!cleaned) {
    throw new VibecodeError("CONTRACT_INVALID", "AsyncAPI input is empty.", {
      fallbackHint: "Provide a non-empty AsyncAPI 2.x or 3.0 YAML/JSON specification."
    });
  }

  let parsed: unknown;
  try {
    if (cleaned.startsWith("{")) {
      parsed = JSON.parse(cleaned);
    } else {
      parsed = parseYaml(cleaned);
    }
  } catch (err: unknown) {
    const scrubbedErr = scrubText(errorMessage(err), new Set()).value
      .replace(CONTROL_CHAR_GLOBAL_RE, " ")
      .replace(/"[^"\r\n]{1,200}"\s+is not valid JSON/gi, '"[REDACTED_INPUT]" is not valid JSON')
      .slice(0, 160);
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse AsyncAPI document: ${scrubbedErr}`, {
      fallbackHint: "Ensure the input is valid JSON or YAML conforming to AsyncAPI 2.x or 3.0."
    });
  }

  const sanitized = sanitizeParsedValue(parsed);
  if (!isObject(sanitized)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "AsyncAPI document must be a JSON/YAML object.", {
      fallbackHint: "Provide a root object containing 'asyncapi' and 'channels'."
    });
  }
  return sanitized;
}

export function isAsyncApiDoc(value: unknown): boolean {
  if (!isObject(value)) return false;

  // Explicitly exclude OpenAPI, Swagger, Insomnia, Postman, and HAR documents
  if (hasOwn(value, "openapi") || hasOwn(value, "swagger")) return false;
  if (safeGet(value, "_type") === "export") return false;
  const info = safeGet(value, "info");
  if (isObject(info) && Array.isArray(safeGet(value, "item"))) return false;
  const log = safeGet(value, "log");
  if (isObject(log) && Array.isArray(safeGet(log, "entries"))) return false;

  const rawVersion = safeGet(value, "asyncapi");
  if (typeof rawVersion !== "string") return false;
  const match = ASYNCAPI_VERSION_RE.exec(rawVersion.trim());
  if (!match) return false;

  const major = Number(match[1]);
  const hasChannels = isObject(safeGet(value, "channels"));
  const hasOperations = isObject(safeGet(value, "operations"));

  if (major === 2) return hasChannels;
  if (major === 3) return hasChannels || hasOperations;
  return false;
}

export function isAsyncApiText(rawText: string): boolean {
  if (typeof rawText !== "string") return false;
  if (rawText.includes("\0")) return false;
  if (Buffer.byteLength(rawText, "utf8") > MAX_SOURCE_BYTES) return false;

  const cleaned = stripBom(rawText).trim();
  if (!cleaned) return false;

  if (cleaned.startsWith("{")) {
    if (!cleaned.includes("\"asyncapi\"")) return false;
    try {
      const parsed: unknown = JSON.parse(cleaned);
      return isAsyncApiDoc(parsed);
    } catch {
      return false;
    }
  }

  if (!ASYNCAPI_YAML_HEADER_RE.test(cleaned)) return false;
  if (OPENAPI_YAML_HEADER_RE.test(cleaned) || INSOMNIA_YAML_HEADER_RE.test(cleaned)) return false;

  try {
    const parsed = parseYaml(cleaned);
    return isAsyncApiDoc(parsed);
  } catch {
    return false;
  }
}

function parseAsyncApiInternal(rawText: string): InternalParseResult {
  const doc = parseRawDocument(rawText);

  if (!isAsyncApiDoc(doc)) {
    const rawVersion = safeGet(doc, "asyncapi");
    if (typeof rawVersion === "string" && rawVersion.trim()) {
      const safeVer = scrubText(rawVersion.trim(), new Set()).value
        .replace(CONTROL_CHAR_GLOBAL_RE, " ")
        .slice(0, 64);
      throw new VibecodeError(
        "UNSUPPORTED_FORMAT",
        `Unsupported AsyncAPI version "${safeVer}"; supported versions are AsyncAPI 2.x and 3.0.`,
        { fallbackHint: "Use an AsyncAPI 2.x (e.g. 2.6.0) or 3.0.0 specification." }
      );
    }
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      "Document is not a valid AsyncAPI 2.x or 3.0 specification.",
      { fallbackHint: "Include an 'asyncapi' version field (2.x or 3.0) and a 'channels' or 'operations' map." }
    );
  }

  const version = String(safeGet(doc, "asyncapi")).trim();
  const major = Number(ASYNCAPI_VERSION_RE.exec(version)?.[1] ?? "2");

  const ctx: ParseContext = {
    doc,
    warnings: [],
    warningSet: new Set(),
    secretValues: new Set(),
    redactedSecrets: false,
    nodeBudget: { remaining: MAX_NODE_BUDGET }
  };

  const infoObj = resolveObjectRef(safeGet(doc, "info"), ctx);
  const rawTitle = infoObj && typeof infoObj.title === "string" && infoObj.title.trim() ? infoObj.title.trim() : "AsyncAPI Webhooks";
  const scrubbedTitle = scrubText(rawTitle.replace(CONTROL_CHAR_GLOBAL_RE, " "), ctx.secretValues);
  if (scrubbedTitle.redacted) ctx.redactedSecrets = true;

  const rawDefaultCt = safeGet(doc, "defaultContentType");
  const defaultContentType =
    typeof rawDefaultCt === "string" && rawDefaultCt.trim() ? rawDefaultCt.trim() : "application/json";

  const baseUrl = extractBaseUrlFromServers(doc, ctx);

  const records =
    major === 3
      ? parseAsyncApiV3Channels(doc, defaultContentType, ctx)
      : parseAsyncApiV2Channels(doc, defaultContentType, ctx);

  if (records.length === 0) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "AsyncAPI specification contains no usable channels or operations.",
      { fallbackHint: "Define at least one channel with a publish/subscribe operation (2.x) or operations/channels entry (3.0)." }
    );
  }

  // Final pass to guarantee any secret discovered later in the document is scrubbed everywhere
  const scrubbedTitleFinal = scrubText(scrubbedTitle.value, ctx.secretValues).value;
  const finalRecords: InternalChannelRecord[] = records.map((rec) => ({
    parsed: finalScrubChannel(rec.parsed, ctx.secretValues),
    explicitStatus: rec.explicitStatus
  }));
  const finalWarnings = ctx.warnings.map((w) => scrubText(w, ctx.secretValues).value);

  const spec: ParsedAsyncApiSpec = {
    version,
    title: scrubbedTitleFinal,
    ...(baseUrl ? { baseUrl: scrubText(baseUrl, ctx.secretValues).value } : {}),
    channels: finalRecords.map((r) => r.parsed),
    warnings: finalWarnings
  };

  return {
    spec,
    records: finalRecords,
    secretValues: ctx.secretValues,
    redactedSecrets: ctx.redactedSecrets
  };
}

export function parseAsyncApiSpec(rawText: string): ParsedAsyncApiSpec {
  return parseAsyncApiInternal(rawText).spec;
}

function looksLikeFilePath(trimmed: string): boolean {
  if (/[\r\n{}]/.test(trimmed)) return false;
  const ext = path.extname(trimmed).toLowerCase();
  if (ext === ".yaml" || ext === ".yml" || ext === ".json" || ext === ".asyncapi") return true;
  if (!trimmed.includes(":") && !trimmed.includes("\n")) return true;
  // Windows drive path like C:\foo\bar.yaml
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  return false;
}

function uniqueInvariantId(seed: string, used: Set<string>): string {
  let id = slugify(seed, "asyncapi");
  if (!id.startsWith("inv-")) id = `inv-${id}`;
  if (!used.has(id)) {
    used.add(id);
    return id;
  }
  let n = 2;
  while (used.has(`${id}-${n}`)) n += 1;
  const out = `${id}-${n}`;
  used.add(out);
  return out;
}

function validateInvariantsOrThrow(invariants: Invariant[]): void {
  const contract = {
    schemaVersion: "0.2.0",
    target: {
      name: "asyncapi",
      domains: ["api"],
      sources: [{ id: "src-1", kind: "asyncapi", ref: "inline", meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {}
    },
    invariants
  };
  const res = validateContract(contract);
  if (!res.ok) {
    const err = res.errors[0];
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `AsyncAPI ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

export async function ingestAsyncApi(options: IngestOptions = {}, _deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.source !== "string" || !options.source.trim()) {
    throw new VibecodeError(
      "TARGET_MISSING",
      "AsyncAPI ingestor requires --source <asyncapi.yaml|asyncapi.json|inline>.",
      { fallbackHint: "Pass a path to an AsyncAPI 2.x/3.0 YAML or JSON file, or inline spec text." }
    );
  }

  const cwd = options.cwd || process.cwd();
  const rawSource = options.source;
  const trimmedSource = rawSource.trim();
  let rawText = "";
  let isFileSource = false;

  if (!/[\r\n]/.test(trimmedSource) && !trimmedSource.includes("\0")) {
    const candidatePath = path.resolve(cwd, trimmedSource);
    let exists = false;
    try {
      exists = fs.existsSync(candidatePath);
    } catch {
      exists = false;
    }

    if (exists) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(candidatePath);
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `Failed to inspect AsyncAPI source: ${errorMessage(err)}`, {
          fallbackHint: "Verify file permissions and path."
        });
      }
      if (!stat.isFile()) {
        const safePath = scrubText(trimmedSource, new Set()).value;
        throw new VibecodeError("CONTRACT_INVALID", `AsyncAPI source path is a directory or non-file: ${safePath}`, {
          fallbackHint: "Point --source to an AsyncAPI YAML or JSON file, not a directory."
        });
      }
      if (stat.size === 0) {
        const safePath = scrubText(trimmedSource, new Set()).value;
        throw new VibecodeError("CONTRACT_INVALID", `AsyncAPI source file is empty: ${safePath}`, {
          fallbackHint: "Provide a non-empty AsyncAPI 2.x or 3.0 specification file."
        });
      }
      if (stat.size > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `AsyncAPI source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
          { fallbackHint: "Reduce the AsyncAPI file size below 2 MiB." }
        );
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(candidatePath);
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `Failed to read AsyncAPI source file: ${errorMessage(err)}`, {
          fallbackHint: "Ensure the AsyncAPI file is readable."
        });
      }
      if (buf.length > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `AsyncAPI source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`
        );
      }
      if (buf.includes(0)) {
        throw new VibecodeError("CONTRACT_INVALID", "AsyncAPI source file contains NUL bytes.", {
          fallbackHint: "Provide a UTF-8 text YAML or JSON AsyncAPI file."
        });
      }
      rawText = buf.toString("utf8");
      isFileSource = true;
    } else if (looksLikeFilePath(trimmedSource)) {
      const safePath = scrubText(trimmedSource, new Set()).value;
      throw new VibecodeError("TARGET_MISSING", `AsyncAPI source file not found: ${safePath}`, {
        fallbackHint: "Verify the file path exists or pass inline AsyncAPI YAML/JSON."
      });
    }
  }

  if (!isFileSource) {
    if (Buffer.byteLength(rawSource, "utf8") > MAX_SOURCE_BYTES) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Inline AsyncAPI payload exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
        { fallbackHint: "Reduce the AsyncAPI document size below 2 MiB." }
      );
    }
    rawText = rawSource;
  }

  const parsedResult = parseAsyncApiInternal(rawText);
  const { spec, records, secretValues } = parsedResult;
  let redactedSecrets = parsedResult.redactedSecrets;

  const warnings: Diagnostic[] = spec.warnings.map((message) => ({
    code: "BRIDGE_FORMAT_WARNING",
    message
  }));

  // Resolve and sanitize baseUrl (options.baseUrl overrides spec.baseUrl)
  let safeBaseUrl = spec.baseUrl || "";
  if (typeof options.baseUrl === "string" && options.baseUrl.trim()) {
    const sanitizedBase = sanitizeUrlString(options.baseUrl, secretValues, { requireHttp: true });
    if (sanitizedBase.redacted) redactedSecrets = true;
    if (sanitizedBase.valid && sanitizedBase.safeUrl) {
      safeBaseUrl = sanitizedBase.safeUrl;
    } else {
      warnings.push({
        code: "ADAPTER_DEGRADED",
        message: "Invalid AsyncAPI baseUrl provided; falling back to spec server URL or path-only invariants."
      });
    }
  }

  // Sanitize global option headers
  const globalSafeHeaders: Record<string, string> = {};
  if (isObject(options.headers)) {
    const headerCtx: ParseContext = {
      doc: {},
      warnings: [],
      warningSet: new Set(),
      secretValues,
      redactedSecrets: false,
      nodeBudget: { remaining: 0 }
    };
    for (const [rawKey, rawVal] of Object.entries(options.headers)) {
      if (rawVal === undefined || rawVal === null) continue;
      const clean = sanitizeHeaderEntry(rawKey, String(rawVal), headerCtx);
      if (clean) {
        setHeaderCaseInsensitive(globalSafeHeaders, clean.name, clean.value);
      }
    }
    if (headerCtx.redactedSecrets) redactedSecrets = true;
    for (const msg of headerCtx.warnings) {
      warnings.push({ code: "BRIDGE_FORMAT_WARNING", message: scrubText(msg, secretValues).value });
    }
  }

  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];

  for (const record of records) {
    const ch = record.parsed;
    const mergedHeaders = redactHeaders(mergeHeaders(ch.headers, globalSafeHeaders), "strip");
    deleteHeaderCaseInsensitive(mergedHeaders, "host");

    const finalHeaders: Record<string, string> = {};
    for (const [hk, hv] of Object.entries(mergedHeaders)) {
      if (isUnsafeKey(hk) || isAsyncApiSensitiveHeader(hk) || SENSITIVE_HEADER_VALUE_RE.test(hv)) {
        redactedSecrets = true;
        recordSecretValue(secretValues, hv);
        continue;
      }
      const scrubbedVal = scrubText(hv.replace(CONTROL_CHAR_GLOBAL_RE, "").trim(), secretValues);
      if (scrubbedVal.redacted) redactedSecrets = true;
      finalHeaders[hk] = scrubbedVal.value;
    }

    if (ch.samplePayload !== undefined && !hasHeaderCaseInsensitive(finalHeaders, "content-type")) {
      finalHeaders["content-type"] = "application/json";
    }

    const bodyValue =
      ch.samplePayload !== undefined ? scrubValueDeep(ch.samplePayload, secretValues).value : undefined;
    const responseSchemaValue = ch.responseSchema
      ? (scrubSchemaDeep(ch.responseSchema, secretValues) as JsonSchema)
      : undefined;

    const input: InvariantInput = {
      method: ch.method,
      path: scrubText(ch.path, secretValues).value,
      ...(Object.keys(finalHeaders).length > 0 ? { headers: finalHeaders } : {}),
      ...(bodyValue !== undefined ? { body: bodyValue } : {})
    };

    const expected: InvariantExpected = {
      status: record.explicitStatus !== undefined ? record.explicitStatus : [200, 202],
      ...(responseSchemaValue ? { jsonSchema: responseSchemaValue } : {})
    };

    const label = ch.operationId || ch.channel;
    const summarySuffix = ch.summary ? ` — ${ch.summary}` : "";
    const description = scrubText(
      `AsyncAPI ${ch.direction} ${label} (${ch.method} ${ch.path})${summarySuffix}`,
      secretValues
    ).value;

    const tags = [
      "api",
      "asyncapi",
      "webhook",
      ch.direction,
      ch.method.toLowerCase()
    ];

    invariants.push({
      id: uniqueInvariantId(`inv-asyncapi-${ch.id}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description,
      tags,
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  }

  validateInvariantsOrThrow(invariants);

  const safeRef = isFileSource
    ? scrubText(trimmedSource, secretValues).value
    : safeBaseUrl || "inline";

  const finalWarnings: Diagnostic[] = warnings.map((w) => ({
    ...w,
    message: scrubText(w.message, secretValues).value
  }));

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "asyncapi",
        ref: safeRef,
        meta: {
          asyncapiVersion: spec.version,
          title: scrubText(spec.title, secretValues).value,
          ...(safeBaseUrl ? { baseUrl: scrubText(safeBaseUrl, secretValues).value } : {}),
          channelCount: spec.channels.length,
          ...(redactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings: finalWarnings
  };
}
