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
const MAX_METHODS = 100;
const MAX_SAMPLE_DEPTH = 10;
const MAX_SANITIZE_DEPTH = 32;
const MAX_SCHEMA_KEYS = 200;
const MAX_NODE_BUDGET = 4000;

const OPENRPC_VERSION_RE = /^1\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/;
const OPENRPC_YAML_HEADER_RE = /^\s*['"]?openrpc['"]?\s*:\s*['"]?1\.\d+/m;
const SIBLING_YAML_HEADER_RE = /^\s*['"]?(?:openapi|swagger|asyncapi|_type)['"]?\s*:/m;
const GRAPHQL_SDL_RE =
  /^\s*(?:type\s+(?:Query|Mutation|Subscription)\b|schema\s*\{|input\s+[A-Za-z_]\w*\s*\{|interface\s+[A-Za-z_]\w*\s*\{|scalar\s+[A-Za-z_]\w*|directive\s+@)/m;
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;

const SENSITIVE_HEADER_RE =
  /(?:^x-hub-signature(?:-256)?$|^x-signature(?:-256|-sha256|-hmac)?$|^x-webhook-signature$|^x-webhook-secret$|^x-hmac(?:-signature|-sha256)?$|signature|hmac|secret|token|password|passwd|passphrase|api[-_]?key|apikey|auth|jwt|cookie|csrf|xsrf|private[-_]?key|signing[-_]?key|credential)/i;

const SENSITIVE_FIELD_RE =
  /(?:secret|hmac|signature|signing[-_]?key|api[-_]?key|apikey|api[-_]?token|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|bearer[-_]?token|password|passwd|passphrase|private[-_]?key|client[-_]?secret|webhook[-_]?secret|vault[-_]?path|bearer|jwt|credential|cookie|set[-_]?cookie|session[-_]?id|authorization|proxy[-_]?authorization|csrf|xsrf)/i;

const SENSITIVE_QUERY_RE =
  /(?:hmac|webhook[-_]?secret|signing[-_]?key|secret|token|signature|sig|api[-_]?key|apikey|password|passwd|passphrase|auth|jwt|cookie|session[-_]?id|csrf|xsrf|credential)/i;

const SENSITIVE_HEADER_VALUE_RE =
  /^\s*(?:Bearer|Basic|Token|Digest|ApiKey|HMAC)\s+\S+|^(?:hmac-)?(?:sha512|sha256|sha1)=[0-9a-fA-F]{8,}|^t=\d+,v\d+=[0-9a-fA-F]{8,}|\b(?:whsec|sk_live|sk_test|pk_live|gh[pousr])_[A-Za-z0-9_=-]{4,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/i;

const INLINE_AUTH_VALUE_RE = /\b(Bearer|Basic|Token|Digest|ApiKey|HMAC)\s+([^\s"'`<>,;]+)/gi;
const INLINE_TOKEN_RE =
  /\b(?:whsec|sk_live|sk_test|pk_live|gh[pousr])_[A-Za-z0-9_=-]{4,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const INLINE_HMAC_SIG_RE = /\b(?:hmac-)?(?:sha512|sha256|sha1)=[0-9a-fA-F]{8,}|\bt=\d+,v\d+=[0-9a-fA-F]{8,}/gi;
const VAULT_PATH_RE =
  /(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\\/][^\\/\s"'`<>|]*)*[\\/]?\.vibecode-vault(?:[\\/][^\\/\s"'`<>|]*)*/gi;
// Greedy userinfo capture before authority delimiter so multi-@, non-HTTP RFC 3986, and protocol-relative // credentials are stripped.
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'`(\[{=])\/\/)([^/\s"'`<>]+)@/gi;
const INLINE_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]}]+/gi;
const INLINE_SENSITIVE_QUERY_RE = /([?&])([^=&\s#"'`<>]+)=([^&\s#"'`<>]+)/g;
const INLINE_SENSITIVE_HEADER_RE =
  /\b(?:(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;]+(?:\s*;\s*[A-Za-z0-9_.-]+(?:=[^\s,\r\n;]+)?)*|(Authorization|Proxy-Authorization)\s*[:=]\s*(?:[A-Za-z][A-Za-z0-9_-]*\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+)|(X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token|X-Hub-Signature(?:-256)?|X-Signature(?:-256|-SHA256|-HMAC)?|X-HMAC(?:-SHA256|-Signature)?|X-Webhook-(?:Signature|Secret))\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest|HMAC)\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+))/gi;
const INLINE_JSON_SECRET_KV_RE =
  /(["'])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:\s*(?:(")((?:\\.|[^"\\\r\n])*)"|(')((?:\\.|[^'\\\r\n])*)')/g;
const ENV_SECRET_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:SECRET|HMAC|SIGNATURE|TOKEN|API_KEY|APIKEY|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|SIGNING_KEY|WEBHOOK_KEY|COOKIE|SESSION_ID|CSRF|XSRF|CREDENTIAL)[A-Z0-9_]*)\s*=\s*([^\s"'`,;]+)/gi;

const STRUCTURAL_SCHEMA_STRING_KEYS: ReadonlySet<string> = new Set(["type", "format", "pattern"]);

export interface ParsedOpenRpcParam {
  name: string;
  required: boolean;
  schema?: JsonSchema;
  description?: string;
}

export interface ParsedOpenRpcMethod {
  id: string;
  name: string;
  summary?: string;
  paramStructure: "either" | "by-name" | "by-position";
  params: ParsedOpenRpcParam[];
  sampleParams: unknown;
  resultSchema?: JsonSchema;
  errorCodes: number[];
}

export interface ParsedOpenRpcSpec {
  openrpc: string;
  title: string;
  baseUrl?: string;
  endpointPath: string;
  methods: ParsedOpenRpcMethod[];
  warnings: string[];
}

interface ParseContext {
  doc: Record<string, unknown>;
  warnings: string[];
  warningSet: Set<string>;
  secretValues: Set<string>;
  redactedSecrets: boolean;
  nodeBudget: { remaining: number };
}

interface InternalParseResult {
  spec: ParsedOpenRpcSpec;
  secretValues: Set<string>;
  redactedSecrets: boolean;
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

function isOpenRpcSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return isSensitiveHeader(lower) || SENSITIVE_HEADER_RE.test(lower);
}

function isSensitiveFieldName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SENSITIVE_FIELD_RE.test(trimmed);
}

function isOpenRpcSensitiveQueryParam(name: string): boolean {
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
  const sigMatch = /^(?:hmac-)?(?:sha512|sha256|sha1)=([0-9a-fA-F]{6,})$/i.exec(trimmed);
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

function recordUserinfoSecrets(secretValues: Set<string>, userinfo: string): void {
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
  recordSecretValue(secretValues, userinfo);
  recordSecretValue(secretValues, rawUser);
  if (rawPass) {
    recordSecretValue(secretValues, rawPass);
    const lastColon = rawPass.lastIndexOf(":");
    if (lastColon >= 0) recordSecretValue(secretValues, rawPass.slice(lastColon + 1));
    for (const seg of rawPass.split("@")) {
      if (seg.length >= 3) recordSecretValue(secretValues, seg);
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

function normalizeEndpointPath(rawPath: string): string {
  const noCtrl = rawPath.trim().replace(CONTROL_CHAR_GLOBAL_RE, "");
  if (!noCtrl) return "/";
  const segments = noCtrl.split("/").filter((s) => s.length > 0 && s !== "." && s !== "..");
  if (segments.length === 0) return "/";
  return `/${segments.join("/")}`;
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
    return { safeUrl: "", origin: "", pathname: "/", redacted: false, valid: false };
  }

  // Strip raw userinfo before URL parsing (handles multi-@, RFC 3986 schemes, protocol-relative //, and templated URLs)
  cleaned = cleaned.replace(URL_USERINFO_RE, (_m, scheme: string, userinfo: string) => {
    redacted = true;
    recordUserinfoSecrets(secretValues, userinfo);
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
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)
      ? cleaned
      : cleaned.startsWith("//")
        ? `https:${cleaned}`
        : `https://${cleaned}`;
    const parsed = new URL(normalized);
    if (options.requireHttp !== false && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { safeUrl: "", origin: "", pathname: "/", redacted, valid: false };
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
      if (isOpenRpcSensitiveQueryParam(k) || SENSITIVE_HEADER_VALUE_RE.test(v)) {
        redacted = true;
        recordSecretValue(secretValues, v);
        continue;
      }
      safeParams.append(k, v);
    }
    const queryStr = safeParams.toString();
    const normPath = normalizeEndpointPath(parsed.pathname || "/");
    const basePath = normPath === "/" ? "" : normPath;
    const safeUrl = `${parsed.origin}${basePath}${queryStr ? `?${queryStr}` : ""}`;
    return {
      safeUrl,
      origin: parsed.origin,
      pathname: normPath,
      redacted,
      valid: true
    };
  } catch {
    // Also scrub sensitive query params from malformed/templated URLs so secrets are recorded
    const qIdx = cleaned.indexOf("?");
    if (qIdx >= 0) {
      cleaned.slice(qIdx).replace(INLINE_SENSITIVE_QUERY_RE, (match, _sep: string, qKey: string, qVal: string) => {
        if (isOpenRpcSensitiveQueryParam(qKey) || SENSITIVE_HEADER_VALUE_RE.test(qVal)) {
          redacted = true;
          recordSecretValue(secretValues, qVal);
        }
        return match;
      });
    }
    return { safeUrl: "", origin: "", pathname: "/", redacted, valid: false };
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
    let fallback =
      hashIdx >= 0
        ? (recordSecretValue(secretValues, rawMatch.slice(hashIdx + 1)), rawMatch.slice(0, hashIdx))
        : rawMatch;
    if (hashIdx >= 0 && rawMatch.length > hashIdx + 1) redacted = true;
    fallback = fallback.replace(URL_USERINFO_RE, (_m, scheme: string, userinfo: string) => {
      redacted = true;
      recordUserinfoSecrets(secretValues, userinfo);
      return `${scheme}[REDACTED]@`;
    });
    fallback = fallback.replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, qKey: string, qVal: string) => {
      if (!isOpenRpcSensitiveQueryParam(qKey) && !SENSITIVE_HEADER_VALUE_RE.test(qVal)) return match;
      redacted = true;
      recordSecretValue(secretValues, qVal);
      return `${sep}${qKey}=[REDACTED]`;
    });
    return fallback;
  });

  out = out.replace(URL_USERINFO_RE, (_m, scheme: string, userinfo: string) => {
    redacted = true;
    recordUserinfoSecrets(secretValues, userinfo);
    return `${scheme}[REDACTED]@`;
  });

  out = out.replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, qKey: string, qVal: string) => {
    if (!isOpenRpcSensitiveQueryParam(qKey) && !SENSITIVE_HEADER_VALUE_RE.test(qVal)) return match;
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
      const hdrName = cookieHdr || authHdr || otherHdr || "Authorization";
      const sepIdx = match.search(/[:=]/);
      const valPart = sepIdx >= 0 ? match.slice(sepIdx + 1).trim() : "";
      if (valPart === "[REDACTED]") return match;
      redacted = true;
      if (valPart) {
        recordSecretValue(secretValues, valPart);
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
      const q2 = dq ?? sq ?? '"';
      const innerVal = dv ?? sv ?? "";
      if (innerVal === "[REDACTED]") return match;
      redacted = true;
      if (innerVal) {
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
    } else if (
      key === "items" ||
      key === "prefixItems" ||
      key === "not" ||
      key === "allOf" ||
      key === "anyOf" ||
      key === "oneOf"
    ) {
      out[key] = scrubSchemaDeep(val, secretValues, depth + 1, inSensitiveProp);
    } else if (key === "additionalProperties") {
      out[key] = typeof val === "boolean" ? val : scrubSchemaDeep(val, secretValues, depth + 1, false);
    } else if (key === "const" || key === "default" || key === "example" || key === "examples" || key === "enum") {
      if (inSensitiveProp) {
        scrubValueDeep(val, secretValues, 0, true);
      } else {
        out[key] = scrubValueDeep(val, secretValues).value;
      }
    } else if (key === "type") {
      if (typeof val === "string") {
        out.type = val;
      } else if (Array.isArray(val)) {
        out.type = val.filter((item): item is string => typeof item === "string");
      }
    } else if (key === "required" && Array.isArray(val)) {
      out.required = val.map(String).filter((r) => !isUnsafeKey(r));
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
  if (CONTROL_CHAR_RE.test(rawName)) {
    // Reject any header whose name contains control/CRLF characters outright; still record any secrets
    if (isOpenRpcSensitiveHeader(rawName) || SENSITIVE_HEADER_VALUE_RE.test(rawValue)) {
      ctx.redactedSecrets = true;
      recordSecretValue(ctx.secretValues, rawValue);
    }
    pushWarning(ctx, "Dropped header with invalid or control characters to prevent header injection.");
    return null;
  }

  let hadControl = false;
  if (CONTROL_CHAR_RE.test(rawValue)) {
    hadControl = true;
  }

  const cleanName = rawName.trim();
  if (!cleanName || isUnsafeKey(cleanName) || !HEADER_TOKEN_RE.test(cleanName)) {
    pushWarning(ctx, "Dropped header with invalid name to prevent header injection.");
    return null;
  }

  const rawValueNoCtrl = rawValue.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (hadControl) {
    pushWarning(ctx, `Stripped control/CRLF characters from header "${cleanName}".`);
  }

  if (isOpenRpcSensitiveHeader(cleanName) || SENSITIVE_HEADER_VALUE_RE.test(rawValueNoCtrl)) {
    ctx.redactedSecrets = true;
    recordSecretValue(ctx.secretValues, rawValueNoCtrl);
    return null;
  }

  if (rawValue.includes("\r") || rawValue.includes("\n")) {
    const lines = rawValue.split(/[\r\n]+/);
    for (let i = 1; i < lines.length; i += 1) {
      const smuggledLine = lines[i]?.trim();
      if (!smuggledLine) continue;
      const colonIdx = smuggledLine.indexOf(":");
      if (colonIdx > 0) {
        const smuggledName = smuggledLine.slice(0, colonIdx).trim();
        const smuggledVal = smuggledLine.slice(colonIdx + 1).trim();
        if (isOpenRpcSensitiveHeader(smuggledName) || SENSITIVE_HEADER_VALUE_RE.test(smuggledVal)) {
          ctx.redactedSecrets = true;
          recordSecretValue(ctx.secretValues, smuggledVal);
        }
      }
    }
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
    pushWarning(ctx, `Max $ref resolution depth (${MAX_REF_DEPTH}) exceeded at "${scrubText(ref, ctx.secretValues).value}".`);
    return undefined;
  }
  if (!ref.startsWith("#/")) {
    pushWarning(ctx, `Skipped external $ref "${scrubText(ref, ctx.secretValues).value}" (only local #/ refs are resolved).`);
    return undefined;
  }
  if (visitedRefs.has(ref)) {
    pushWarning(ctx, `Circular $ref detected at "${scrubText(ref, ctx.secretValues).value}".`);
    return undefined;
  }

  const target = resolveJsonPointer(ctx.doc, ref);
  if (!isObject(target)) {
    pushWarning(ctx, `Unresolved local $ref "${scrubText(ref, ctx.secretValues).value}".`);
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

  if (rawSchema === true) return {};
  if (rawSchema === false) return { not: {} };
  if (!isObject(rawSchema)) return {};

  if (schemaDepth > MAX_SCHEMA_DEPTH) {
    pushWarning(ctx, `Max schema nesting depth (${MAX_SCHEMA_DEPTH}) exceeded; truncated nested schema.`);
    return {};
  }

  const ref = safeGet(rawSchema, "$ref");
  if (typeof ref === "string") {
    if (refDepth >= MAX_REF_DEPTH) {
      pushWarning(ctx, `Max $ref resolution depth (${MAX_REF_DEPTH}) exceeded at "${scrubText(ref, ctx.secretValues).value}".`);
      return {};
    }
    if (!ref.startsWith("#/")) {
      pushWarning(ctx, `Skipped external schema $ref "${scrubText(ref, ctx.secretValues).value}".`);
      return {};
    }
    if (visitedRefs.has(ref)) {
      pushWarning(ctx, `Circular schema $ref detected at "${scrubText(ref, ctx.secretValues).value}".`);
      return {};
    }
    const target = resolveJsonPointer(ctx.doc, ref);
    if (!isObject(target) && typeof target !== "boolean") {
      pushWarning(ctx, `Unresolved schema $ref "${scrubText(ref, ctx.secretValues).value}".`);
      return {};
    }

    const nextVisited = new Set(visitedRefs);
    nextVisited.add(ref);
    const resolvedTarget = resolveSchemaInternal(target, ctx, nextVisited, refDepth + 1, schemaDepth, fieldName);

    const siblingKeys = Object.keys(rawSchema).filter((k) => k !== "$ref" && !isUnsafeKey(k));
    if (siblingKeys.length === 0) {
      return resolvedTarget;
    }
    const siblingObj: Record<string, unknown> = {};
    for (const k of siblingKeys) {
      siblingObj[k] = rawSchema[k];
    }
    const resolvedSibling = resolveSchemaInternal(siblingObj, ctx, nextVisited, refDepth + 1, schemaDepth, fieldName);
    return mergeJsonSchemas(resolvedTarget, resolvedSibling);
  }

  if (Array.isArray(rawSchema.allOf)) {
    let merged: Record<string, unknown> = {};
    for (const part of rawSchema.allOf) {
      const resolvedPart = resolveSchemaInternal(part, ctx, visitedRefs, refDepth, schemaDepth + 1, fieldName);
      merged = mergeJsonSchemas(merged, resolvedPart);
    }
    const restKeys = Object.keys(rawSchema).filter((k) => k !== "allOf" && !isUnsafeKey(k));
    if (restKeys.length === 0) return merged;
    const restObj: Record<string, unknown> = {};
    for (const k of restKeys) restObj[k] = rawSchema[k];
    const resolvedRest = resolveSchemaInternal(restObj, ctx, visitedRefs, refDepth, schemaDepth + 1, fieldName);
    return mergeJsonSchemas(merged, resolvedRest);
  }

  const sensitiveField = isSensitiveFieldName(fieldName);
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(rawSchema)) {
    if (isUnsafeKey(key)) continue;
    const val = rawSchema[key];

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
      } else if (isObject(val) || typeof val === "boolean") {
        out.items = resolveSchemaInternal(val, ctx, visitedRefs, refDepth, schemaDepth + 1);
      }
    } else if (key === "additionalProperties") {
      if (typeof val === "boolean") {
        out.additionalProperties = val;
      } else if (isObject(val)) {
        out.additionalProperties = resolveSchemaInternal(val, ctx, visitedRefs, refDepth, schemaDepth + 1);
      }
    } else if (key === "not" && (isObject(val) || typeof val === "boolean")) {
      out.not = resolveSchemaInternal(val, ctx, visitedRefs, refDepth, schemaDepth + 1);
    } else if ((key === "anyOf" || key === "oneOf") && Array.isArray(val)) {
      out[key] = val.map((branch) =>
        resolveSchemaInternal(branch, ctx, visitedRefs, refDepth, schemaDepth + 1, fieldName)
      );
    } else if (key === "required" && Array.isArray(val)) {
      out.required = val.map(String).filter((r) => !isUnsafeKey(r));
    } else if (key === "type") {
      if (typeof val === "string") {
        out.type = val;
      } else if (Array.isArray(val)) {
        out.type = val.filter((item): item is string => typeof item === "string");
      }
    } else if (STRUCTURAL_SCHEMA_STRING_KEYS.has(key) && typeof val === "string") {
      out[key] = val;
    } else if (key === "example" || key === "default" || key === "const") {
      if (sensitiveField) {
        ctx.redactedSecrets = true;
        if (typeof val === "string") recordSecretValue(ctx.secretValues, val);
        else if (isObject(val) || Array.isArray(val)) {
          scrubValueDeep(val, ctx.secretValues, 0, true);
        }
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

function resolveSchema(rawSchema: unknown, ctx: ParseContext, fieldName = ""): JsonSchema | undefined {
  if (rawSchema === true) return {};
  if (rawSchema === false) return { not: {} };
  if (!isObject(rawSchema)) return undefined;
  const resolved = resolveSchemaInternal(rawSchema, ctx, new Set(), 0, 0, fieldName);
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
      return "rpc@example.com";
    case "uri":
    case "url":
      return "https://example.com/resource";
    case "hostname":
      return "rpc.example.com";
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

function sensitivePlaceholderForSchema(schema: unknown): unknown {
  if (isObject(schema)) {
    const rawType = schema.type;
    const primaryType = Array.isArray(rawType)
      ? (rawType.find((t) => t !== "null") ?? rawType[0])
      : rawType;
    if (primaryType === "integer" || primaryType === "number") return 0;
    if (primaryType === "boolean") return false;
  }
  return "[REDACTED]";
}

function synthesizeSampleFromSchema(
  schema: unknown,
  ctx: ParseContext,
  depth = 0,
  fieldName = ""
): unknown {
  if (!isObject(schema) || depth > MAX_SAMPLE_DEPTH) return undefined;
  const sensitive = isSensitiveFieldName(fieldName);

  if (sensitive) {
    ctx.redactedSecrets = true;
    return sensitivePlaceholderForSchema(schema);
  }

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

  return "sample";
}

function substituteTemplateVariables(
  template: string,
  variables: Record<string, unknown> | undefined,
  ctx: ParseContext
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
      }
    }
    const strVal = chosen !== undefined && chosen !== null && typeof chosen !== "object" ? String(chosen) : "sample";
    const cleanVal = strVal.replace(CONTROL_CHAR_GLOBAL_RE, "");
    const scrubbed = scrubText(cleanVal, ctx.secretValues);
    if (scrubbed.redacted) ctx.redactedSecrets = true;
    return scrubbed.value || "sample";
  });
}

function extractServerInfo(
  doc: Record<string, unknown>,
  ctx: ParseContext
): { baseUrl?: string; endpointPath: string } {
  const rawServers = safeGet(doc, "servers");
  if (!Array.isArray(rawServers) || rawServers.length === 0) {
    return { endpointPath: "/" };
  }

  for (const entry of rawServers) {
    const server = resolveObjectRef(entry, ctx);
    if (!server) continue;
    const rawUrl = safeGet(server, "url");
    if (typeof rawUrl !== "string" || !rawUrl.trim()) continue;

    const vars = isObject(server.variables) ? server.variables : undefined;
    const substituted = substituteTemplateVariables(rawUrl.trim(), vars, ctx);

    // Relative path server URL (e.g. "/rpc" or "/v1/jsonrpc")
    if (substituted.startsWith("/") && !substituted.startsWith("//")) {
      let pathOnly = substituted.replace(CONTROL_CHAR_GLOBAL_RE, "");
      const hashIdx = pathOnly.indexOf("#");
      if (hashIdx >= 0) {
        const frag = pathOnly.slice(hashIdx + 1);
        if (frag) {
          ctx.redactedSecrets = true;
          recordSecretValue(ctx.secretValues, frag);
        }
        pathOnly = pathOnly.slice(0, hashIdx);
      }
      const qIdx = pathOnly.indexOf("?");
      if (qIdx >= 0) {
        const params = new URLSearchParams(pathOnly.slice(qIdx + 1));
        for (const [k, v] of params.entries()) {
          if (isOpenRpcSensitiveQueryParam(k) || SENSITIVE_HEADER_VALUE_RE.test(v)) {
            ctx.redactedSecrets = true;
            recordSecretValue(ctx.secretValues, v);
          }
        }
        pathOnly = pathOnly.slice(0, qIdx);
      }
      const scrubbedPath = scrubText(pathOnly, ctx.secretValues);
      if (scrubbedPath.redacted) ctx.redactedSecrets = true;
      return { endpointPath: normalizeEndpointPath(scrubbedPath.value) };
    }

    const sanitized = sanitizeUrlString(substituted, ctx.secretValues, { requireHttp: true });
    if (sanitized.redacted) ctx.redactedSecrets = true;
    if (sanitized.valid && sanitized.safeUrl) {
      return {
        baseUrl: sanitized.safeUrl,
        endpointPath: sanitized.pathname || "/"
      };
    }
  }

  return { endpointPath: "/" };
}

function slugify(text: string, fallback = "method"): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueMethodId(seed: string, used: Set<string>): string {
  const base = slugify(seed, "method");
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

function extractExampleParamValues(
  methodObj: Record<string, unknown>,
  ctx: ParseContext
): { byName: Map<string, unknown>; byIndex: unknown[] } {
  const byName = new Map<string, unknown>();
  const byIndex: unknown[] = [];

  const rawExamples = safeGet(methodObj, "examples");
  if (!Array.isArray(rawExamples) || rawExamples.length === 0) {
    return { byName, byIndex };
  }

  for (const rawPairing of rawExamples) {
    const pairing = resolveObjectRef(rawPairing, ctx);
    if (!pairing) continue;
    const rawParams = safeGet(pairing, "params");
    if (!Array.isArray(rawParams)) continue;

    for (let i = 0; i < rawParams.length; i += 1) {
      const exObj = resolveObjectRef(rawParams[i], ctx);
      if (!exObj || !hasOwn(exObj, "value")) continue;
      const exName = typeof exObj.name === "string" ? exObj.name.trim() : "";
      const rawVal = exObj.value;
      const isSens = exName ? isSensitiveFieldName(exName) : false;
      if (isSens) {
        ctx.redactedSecrets = true;
        if (typeof rawVal === "string") recordSecretValue(ctx.secretValues, rawVal);
        else scrubValueDeep(rawVal, ctx.secretValues, 0, true);
        byName.set(exName, "[REDACTED]");
        byIndex[i] = "[REDACTED]";
      } else {
        const scrubbed = scrubValueDeep(rawVal, ctx.secretValues);
        if (scrubbed.redacted) ctx.redactedSecrets = true;
        if (exName && !isUnsafeKey(exName)) {
          byName.set(exName, scrubbed.value);
        }
        byIndex[i] = scrubbed.value;
      }
    }
    break;
  }

  return { byName, byIndex };
}

function buildSampleParams(
  params: ParsedOpenRpcParam[],
  paramStructure: "either" | "by-name" | "by-position",
  exampleValues: { byName: Map<string, unknown>; byIndex: unknown[] },
  ctx: ParseContext
): unknown {
  if (paramStructure === "by-position") {
    return params.map((param, idx) => {
      const sensitive = isSensitiveFieldName(param.name);
      if (sensitive) {
        ctx.redactedSecrets = true;
        if (exampleValues.byName.has(param.name)) {
          scrubValueDeep(exampleValues.byName.get(param.name), ctx.secretValues, 0, true);
        }
        if (idx < exampleValues.byIndex.length && exampleValues.byIndex[idx] !== undefined) {
          scrubValueDeep(exampleValues.byIndex[idx], ctx.secretValues, 0, true);
        }
        return sensitivePlaceholderForSchema(param.schema);
      }
      if (exampleValues.byName.has(param.name)) {
        return exampleValues.byName.get(param.name);
      }
      if (idx < exampleValues.byIndex.length && exampleValues.byIndex[idx] !== undefined) {
        return exampleValues.byIndex[idx];
      }
      if (param.schema) {
        const synth = synthesizeSampleFromSchema(param.schema, ctx, 0, param.name);
        if (synth !== undefined) return synth;
      }
      return "sample";
    });
  }

  const out: Record<string, unknown> = {};
  for (let idx = 0; idx < params.length; idx += 1) {
    const param = params[idx];
    if (isUnsafeKey(param.name)) continue;
    const sensitive = isSensitiveFieldName(param.name);
    if (sensitive) {
      ctx.redactedSecrets = true;
      if (exampleValues.byName.has(param.name)) {
        scrubValueDeep(exampleValues.byName.get(param.name), ctx.secretValues, 0, true);
      }
      if (idx < exampleValues.byIndex.length && exampleValues.byIndex[idx] !== undefined) {
        scrubValueDeep(exampleValues.byIndex[idx], ctx.secretValues, 0, true);
      }
      out[param.name] = sensitivePlaceholderForSchema(param.schema);
      continue;
    }
    if (exampleValues.byName.has(param.name)) {
      out[param.name] = exampleValues.byName.get(param.name);
      continue;
    }
    if (idx < exampleValues.byIndex.length && exampleValues.byIndex[idx] !== undefined) {
      out[param.name] = exampleValues.byIndex[idx];
      continue;
    }
    if (param.schema) {
      const synth = synthesizeSampleFromSchema(param.schema, ctx, 0, param.name);
      out[param.name] = synth !== undefined ? synth : "sample";
    } else {
      out[param.name] = "sample";
    }
  }
  return out;
}

function parseMethods(doc: Record<string, unknown>, ctx: ParseContext): ParsedOpenRpcMethod[] {
  const rawMethods = safeGet(doc, "methods");
  if (!Array.isArray(rawMethods)) return [];

  const methods: ParsedOpenRpcMethod[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < rawMethods.length; i += 1) {
    if (methods.length >= MAX_METHODS) {
      pushWarning(ctx, `OpenRPC specification exceeded maximum of ${MAX_METHODS} methods; remaining methods were skipped.`);
      break;
    }

    const methodObj = resolveObjectRef(rawMethods[i], ctx);
    if (!methodObj) continue;

    const rawName = safeGet(methodObj, "name");
    if (typeof rawName !== "string" || !rawName.trim()) {
      pushWarning(ctx, `Skipped OpenRPC method at index ${i} with missing or empty name.`);
      continue;
    }

    const scrubbedName = scrubText(rawName.replace(CONTROL_CHAR_GLOBAL_RE, "").trim(), ctx.secretValues);
    if (scrubbedName.redacted) ctx.redactedSecrets = true;
    const methodName = scrubbedName.value;
    if (!methodName) continue;

    const rawParamStructure = safeGet(methodObj, "paramStructure");
    let paramStructure: "either" | "by-name" | "by-position" = "either";
    if (typeof rawParamStructure === "string" && rawParamStructure.trim()) {
      const trimmedStruct = rawParamStructure.trim();
      if (trimmedStruct === "either" || trimmedStruct === "by-name" || trimmedStruct === "by-position") {
        paramStructure = trimmedStruct;
      } else {
        pushWarning(ctx, `Method "${methodName}" has unknown paramStructure "${scrubText(trimmedStruct, ctx.secretValues).value}"; defaulting to "either".`);
      }
    }

    const rawSummary =
      (typeof methodObj.summary === "string" && methodObj.summary.trim() ? methodObj.summary : undefined) ??
      (typeof methodObj.description === "string" && methodObj.description.trim() ? methodObj.description : undefined);
    let summary: string | undefined;
    if (rawSummary) {
      const cleanSummary = scrubText(rawSummary.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim(), ctx.secretValues);
      if (cleanSummary.redacted) ctx.redactedSecrets = true;
      summary = cleanSummary.value;
    }

    const parsedParams: ParsedOpenRpcParam[] = [];
    const rawParams = safeGet(methodObj, "params");
    if (Array.isArray(rawParams)) {
      for (let pIdx = 0; pIdx < rawParams.length; pIdx += 1) {
        const paramObj = resolveObjectRef(rawParams[pIdx], ctx);
        if (!paramObj) continue;
        const rawParamName = safeGet(paramObj, "name");
        const cleanParamName =
          typeof rawParamName === "string" ? rawParamName.replace(CONTROL_CHAR_GLOBAL_RE, "").trim() : "";
        if (!cleanParamName || isUnsafeKey(cleanParamName)) {
          continue;
        }
        const required = safeGet(paramObj, "required") === true;
        const rawParamSchema = safeGet(paramObj, "schema");
        const paramSchema =
          rawParamSchema !== undefined ? resolveSchema(rawParamSchema, ctx, cleanParamName) : undefined;
        const rawParamDesc =
          (typeof paramObj.description === "string" && paramObj.description.trim() ? paramObj.description : undefined) ??
          (typeof paramObj.summary === "string" && paramObj.summary.trim() ? paramObj.summary : undefined);
        let paramDesc: string | undefined;
        if (rawParamDesc) {
          const scrubbedDesc = scrubText(rawParamDesc.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim(), ctx.secretValues);
          if (scrubbedDesc.redacted) ctx.redactedSecrets = true;
          paramDesc = scrubbedDesc.value;
        }
        parsedParams.push({
          name: cleanParamName,
          required,
          ...(paramSchema ? { schema: paramSchema } : {}),
          ...(paramDesc ? { description: paramDesc } : {})
        });
      }
    }

    const exampleValues = extractExampleParamValues(methodObj, ctx);
    const sampleParams = buildSampleParams(parsedParams, paramStructure, exampleValues, ctx);

    let resultSchema: JsonSchema | undefined;
    const rawResult = safeGet(methodObj, "result");
    if (rawResult !== undefined) {
      const resultObj = resolveObjectRef(rawResult, ctx);
      if (resultObj) {
        const rawResSchema = safeGet(resultObj, "schema");
        const resultName = typeof resultObj.name === "string" ? resultObj.name : "";
        if (rawResSchema !== undefined) {
          resultSchema = resolveSchema(rawResSchema, ctx, resultName);
        }
      }
    }

    const errorCodeSet = new Set<number>();
    const rawErrors = safeGet(methodObj, "errors");
    if (Array.isArray(rawErrors)) {
      for (const rawErr of rawErrors) {
        const errObj = resolveObjectRef(rawErr, ctx);
        if (!errObj) continue;
        const code = safeGet(errObj, "code");
        if (typeof code === "number" && Number.isInteger(code)) {
          errorCodeSet.add(code);
        }
        // Record any secret that might appear inside error definitions so it never leaks elsewhere
        const errMsg = safeGet(errObj, "message");
        if (typeof errMsg === "string") {
          const s = scrubText(errMsg, ctx.secretValues);
          if (s.redacted) ctx.redactedSecrets = true;
        }
        if (hasOwn(errObj, "data")) {
          const s = scrubValueDeep(errObj.data, ctx.secretValues);
          if (s.redacted) ctx.redactedSecrets = true;
        }
      }
    }

    methods.push({
      id: uniqueMethodId(methodName, usedIds),
      name: methodName,
      ...(summary ? { summary } : {}),
      paramStructure,
      params: parsedParams,
      sampleParams,
      ...(resultSchema ? { resultSchema } : {}),
      errorCodes: [...errorCodeSet]
    });
  }

  return methods;
}

function finalScrubMethod(m: ParsedOpenRpcMethod, secretValues: Set<string>): ParsedOpenRpcMethod {
  const scrubbedParams: ParsedOpenRpcParam[] = m.params.map((p) => ({
    name: p.name,
    required: p.required,
    ...(p.schema ? { schema: scrubSchemaDeep(p.schema, secretValues, 0, isSensitiveFieldName(p.name)) as JsonSchema } : {}),
    ...(p.description ? { description: scrubText(p.description, secretValues).value } : {})
  }));

  return {
    id: m.id,
    name: scrubText(m.name, secretValues).value,
    ...(m.summary ? { summary: scrubText(m.summary, secretValues).value } : {}),
    paramStructure: m.paramStructure,
    params: scrubbedParams,
    sampleParams: scrubValueDeep(m.sampleParams, secretValues).value,
    ...(m.resultSchema ? { resultSchema: scrubSchemaDeep(m.resultSchema, secretValues) as JsonSchema } : {}),
    errorCodes: [...m.errorCodes]
  };
}

function buildJsonRpcEnvelopeSchema(resultSchema?: JsonSchema): JsonSchema {
  return {
    type: "object",
    required: ["jsonrpc", "id", "result"],
    properties: {
      jsonrpc: { const: "2.0" },
      id: { type: ["integer", "string"] },
      result: resultSchema ?? {},
      error: { not: {} }
    }
  };
}

function parseRawDocument(rawText: string): Record<string, unknown> {
  if (typeof rawText !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "OpenRPC input must be a string.", {
      fallbackHint: "Pass a JSON or YAML OpenRPC 1.x document."
    });
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_SOURCE_BYTES) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `OpenRPC payload exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
      { fallbackHint: "Reduce the OpenRPC document below 2 MiB or split into smaller specs." }
    );
  }
  if (rawText.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", "OpenRPC input contains NUL bytes.", {
      fallbackHint: "Provide a valid UTF-8 JSON or YAML OpenRPC document without binary data."
    });
  }

  const cleaned = stripBom(rawText).trim();
  if (!cleaned) {
    throw new VibecodeError("CONTRACT_INVALID", "OpenRPC input is empty.", {
      fallbackHint: "Provide a non-empty OpenRPC 1.x JSON or YAML specification."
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
      .replace(/,\s*[^\r\n]{1,240}\s+is not valid JSON/gi, ", [REDACTED_INPUT] is not valid JSON")
      .slice(0, 160);
    throw new VibecodeError("CONTRACT_INVALID", `Failed to parse OpenRPC document: ${scrubbedErr}`, {
      fallbackHint: "Ensure the input is valid JSON or YAML conforming to OpenRPC 1.x."
    });
  }

  const sanitized = sanitizeParsedValue(parsed);
  if (!isObject(sanitized)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "OpenRPC document must be a JSON/YAML object.", {
      fallbackHint: "Provide a root object containing 'openrpc' (1.x) and 'methods'."
    });
  }
  return sanitized;
}

export function isOpenRpcDoc(value: unknown): boolean {
  if (!isObject(value)) return false;

  // Exclude OpenAPI, Swagger, AsyncAPI, Insomnia, Postman, HAR, and GraphQL introspection JSON
  if (hasOwn(value, "openapi") || hasOwn(value, "swagger") || hasOwn(value, "asyncapi")) return false;
  if (safeGet(value, "_type") === "export") return false;
  const info = safeGet(value, "info");
  if (isObject(info) && Array.isArray(safeGet(value, "item"))) return false;
  const log = safeGet(value, "log");
  if (isObject(log) && Array.isArray(safeGet(log, "entries"))) return false;
  if (hasOwn(value, "__schema")) return false;
  const data = safeGet(value, "data");
  if (isObject(data) && hasOwn(data, "__schema")) return false;

  const rawVersion = safeGet(value, "openrpc");
  if (typeof rawVersion !== "string") return false;
  if (!OPENRPC_VERSION_RE.test(rawVersion.trim())) return false;

  return Array.isArray(safeGet(value, "methods"));
}

export function isOpenRpcText(rawText: string): boolean {
  if (typeof rawText !== "string") return false;
  if (rawText.includes("\0")) return false;
  if (Buffer.byteLength(rawText, "utf8") > MAX_SOURCE_BYTES) return false;

  const cleaned = stripBom(rawText).trim();
  if (!cleaned) return false;

  if (cleaned.startsWith("{")) {
    if (!cleaned.includes("\"openrpc\"")) return false;
    try {
      const parsed: unknown = JSON.parse(cleaned);
      return isOpenRpcDoc(parsed);
    } catch {
      return false;
    }
  }

  if (GRAPHQL_SDL_RE.test(cleaned)) return false;
  if (!OPENRPC_YAML_HEADER_RE.test(cleaned)) return false;
  if (SIBLING_YAML_HEADER_RE.test(cleaned)) return false;

  try {
    const parsed = parseYaml(cleaned);
    return isOpenRpcDoc(parsed);
  } catch {
    return false;
  }
}

function parseOpenRpcInternal(rawText: string): InternalParseResult {
  const doc = parseRawDocument(rawText);

  if (!isOpenRpcDoc(doc)) {
    const rawVersion = safeGet(doc, "openrpc");
    if (typeof rawVersion === "string" && rawVersion.trim()) {
      const safeVer = scrubText(rawVersion.trim(), new Set()).value
        .replace(CONTROL_CHAR_GLOBAL_RE, " ")
        .slice(0, 64);
      throw new VibecodeError(
        "UNSUPPORTED_FORMAT",
        `Unsupported OpenRPC version "${safeVer}"; supported versions are OpenRPC 1.x.`,
        { fallbackHint: "Use an OpenRPC 1.x (e.g. 1.2.6 or 1.3.2) specification with a 'methods' array." }
      );
    }
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      "Document is not a valid OpenRPC 1.x specification.",
      { fallbackHint: "Include an 'openrpc' version field (1.x) and a 'methods' array." }
    );
  }

  const openrpc = String(safeGet(doc, "openrpc")).trim();

  const ctx: ParseContext = {
    doc,
    warnings: [],
    warningSet: new Set(),
    secretValues: new Set(),
    redactedSecrets: false,
    nodeBudget: { remaining: MAX_NODE_BUDGET }
  };

  const infoObj = resolveObjectRef(safeGet(doc, "info"), ctx);
  const rawTitle =
    infoObj && typeof infoObj.title === "string" && infoObj.title.trim() ? infoObj.title.trim() : "OpenRPC Service";
  const scrubbedTitle = scrubText(rawTitle.replace(CONTROL_CHAR_GLOBAL_RE, " "), ctx.secretValues);
  if (scrubbedTitle.redacted) ctx.redactedSecrets = true;

  const { baseUrl, endpointPath } = extractServerInfo(doc, ctx);
  const methods = parseMethods(doc, ctx);

  if (methods.length === 0) {
    throw new VibecodeError("CONTRACT_INVALID", "OpenRPC specification contains no usable methods.", {
      fallbackHint: "Define at least one JSON-RPC method entry inside the 'methods' array."
    });
  }

  // Final pass so secrets discovered later in the spec are scrubbed everywhere
  const scrubbedTitleFinal = scrubText(scrubbedTitle.value, ctx.secretValues).value;
  const finalMethods = methods.map((m) => finalScrubMethod(m, ctx.secretValues));
  const finalWarnings = ctx.warnings.map((w) => scrubText(w, ctx.secretValues).value);
  const finalBaseUrl = baseUrl ? scrubText(baseUrl, ctx.secretValues).value : undefined;
  const finalEndpointPath = normalizeEndpointPath(scrubText(endpointPath, ctx.secretValues).value);

  const spec: ParsedOpenRpcSpec = {
    openrpc,
    title: scrubbedTitleFinal,
    ...(finalBaseUrl ? { baseUrl: finalBaseUrl } : {}),
    endpointPath: finalEndpointPath,
    methods: finalMethods,
    warnings: finalWarnings
  };

  return {
    spec,
    secretValues: ctx.secretValues,
    redactedSecrets: ctx.redactedSecrets
  };
}

export function parseOpenRpcSpec(rawText: string): ParsedOpenRpcSpec {
  return parseOpenRpcInternal(rawText).spec;
}

function looksLikeFilePath(trimmed: string): boolean {
  if (/[\r\n{}]/.test(trimmed)) return false;
  const ext = path.extname(trimmed).toLowerCase();
  if (ext === ".json" || ext === ".yaml" || ext === ".yml" || ext === ".openrpc" || ext === ".rpc") return true;
  if (!trimmed.includes(":") && !trimmed.includes("\n")) return true;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  return false;
}

function uniqueInvariantId(seed: string, used: Set<string>): string {
  let id = slugify(seed, "openrpc");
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
      name: "openrpc",
      domains: ["api"],
      sources: [{ id: "src-1", kind: "openrpc", ref: "inline", meta: {} }]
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
      `OpenRPC ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

export async function ingestOpenRpc(options: IngestOptions = {}, _deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.source !== "string" || !options.source.trim()) {
    throw new VibecodeError(
      "TARGET_MISSING",
      "OpenRPC ingestor requires --source <openrpc.json|openrpc.yaml|inline>.",
      { fallbackHint: "Pass a path to an OpenRPC 1.x JSON or YAML file, or inline spec text." }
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
        const safeErr = scrubText(errorMessage(err), new Set()).value.slice(0, 160);
        throw new VibecodeError("CONTRACT_INVALID", `Failed to inspect OpenRPC source: ${safeErr}`, {
          fallbackHint: "Verify file permissions and path."
        });
      }
      if (!stat.isFile()) {
        const safePath = scrubText(trimmedSource, new Set()).value;
        throw new VibecodeError("CONTRACT_INVALID", `OpenRPC source path is a directory or non-file: ${safePath}`, {
          fallbackHint: "Point --source to an OpenRPC JSON or YAML file, not a directory."
        });
      }
      if (stat.size === 0) {
        const safePath = scrubText(trimmedSource, new Set()).value;
        throw new VibecodeError("CONTRACT_INVALID", `OpenRPC source file is empty: ${safePath}`, {
          fallbackHint: "Provide a non-empty OpenRPC 1.x specification file."
        });
      }
      if (stat.size > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `OpenRPC source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
          { fallbackHint: "Reduce the OpenRPC file size below 2 MiB." }
        );
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(candidatePath);
      } catch (err: unknown) {
        const safeErr = scrubText(errorMessage(err), new Set()).value.slice(0, 160);
        throw new VibecodeError("CONTRACT_INVALID", `Failed to read OpenRPC source file: ${safeErr}`, {
          fallbackHint: "Ensure the OpenRPC file is readable."
        });
      }
      if (buf.length > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `OpenRPC source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`
        );
      }
      if (buf.includes(0)) {
        throw new VibecodeError("CONTRACT_INVALID", "OpenRPC source file contains NUL bytes.", {
          fallbackHint: "Provide a UTF-8 text JSON or YAML OpenRPC file."
        });
      }
      rawText = buf.toString("utf8");
      isFileSource = true;
    } else if (looksLikeFilePath(trimmedSource)) {
      const safePath = scrubText(trimmedSource, new Set()).value;
      throw new VibecodeError("TARGET_MISSING", `OpenRPC source file not found: ${safePath}`, {
        fallbackHint: "Verify the file path exists or pass inline OpenRPC JSON/YAML."
      });
    }
  }

  if (!isFileSource) {
    if (Buffer.byteLength(rawSource, "utf8") > MAX_SOURCE_BYTES) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Inline OpenRPC payload exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
        { fallbackHint: "Reduce the OpenRPC document size below 2 MiB." }
      );
    }
    rawText = rawSource;
  }

  const parsedResult = parseOpenRpcInternal(rawText);
  const { spec, secretValues } = parsedResult;
  let redactedSecrets = parsedResult.redactedSecrets;

  const warnings: Diagnostic[] = spec.warnings.map((message) => ({
    code: "BRIDGE_FORMAT_WARNING",
    message
  }));

  // Resolve and sanitize baseUrl & endpointPath (options.baseUrl overrides spec.baseUrl)
  let safeBaseUrl = spec.baseUrl || "";
  let endpointPath = spec.endpointPath || "/";
  if (typeof options.baseUrl === "string" && options.baseUrl.trim()) {
    const sanitizedBase = sanitizeUrlString(options.baseUrl, secretValues, { requireHttp: true });
    if (sanitizedBase.redacted) redactedSecrets = true;
    if (sanitizedBase.valid && sanitizedBase.safeUrl) {
      safeBaseUrl = sanitizedBase.safeUrl;
      if (sanitizedBase.pathname && sanitizedBase.pathname !== "/") {
        endpointPath = sanitizedBase.pathname;
      }
    } else {
      warnings.push({
        code: "ADAPTER_DEGRADED",
        message: "Invalid OpenRPC baseUrl provided; falling back to spec server URL or path-only invariants."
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

  const baseHeaders = redactHeaders(mergeHeaders({ "content-type": "application/json" }, globalSafeHeaders), "strip");
  deleteHeaderCaseInsensitive(baseHeaders, "host");

  const finalHeaders: Record<string, string> = {};
  for (const [hk, hv] of Object.entries(baseHeaders)) {
    if (isUnsafeKey(hk) || isOpenRpcSensitiveHeader(hk) || SENSITIVE_HEADER_VALUE_RE.test(hv)) {
      redactedSecrets = true;
      recordSecretValue(secretValues, hv);
      continue;
    }
    const scrubbedVal = scrubText(hv.replace(CONTROL_CHAR_GLOBAL_RE, "").trim(), secretValues);
    if (scrubbedVal.redacted) redactedSecrets = true;
    finalHeaders[hk] = scrubbedVal.value;
  }
  if (!hasHeaderCaseInsensitive(finalHeaders, "content-type")) {
    finalHeaders["content-type"] = "application/json";
  }

  const finalEndpointPath = normalizeEndpointPath(scrubText(endpointPath, secretValues).value);
  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];

  for (let i = 0; i < spec.methods.length; i += 1) {
    const method = spec.methods[i];
    const scrubbedParams = scrubValueDeep(method.sampleParams, secretValues).value;
    const scrubbedResultSchema = method.resultSchema
      ? (scrubSchemaDeep(method.resultSchema, secretValues) as JsonSchema)
      : undefined;

    const envelopeSchema = buildJsonRpcEnvelopeSchema(scrubbedResultSchema);

    const input: InvariantInput = {
      method: "POST",
      path: finalEndpointPath,
      headers: { ...finalHeaders },
      body: {
        jsonrpc: "2.0",
        id: i + 1,
        method: scrubText(method.name, secretValues).value,
        params: scrubbedParams
      }
    };

    const expected: InvariantExpected = {
      status: 200,
      jsonSchema: envelopeSchema
    };

    const summarySuffix = method.summary ? ` — ${method.summary}` : "";
    const description = scrubText(
      `OpenRPC ${method.name} (POST ${finalEndpointPath})${summarySuffix}`,
      secretValues
    ).value;

    const tags = ["api", "openrpc", "jsonrpc", method.paramStructure];

    invariants.push({
      id: uniqueInvariantId(`inv-openrpc-${method.id}`, usedIds),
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
        kind: "openrpc",
        ref: safeRef,
        meta: {
          openrpcVersion: spec.openrpc,
          title: scrubText(spec.title, secretValues).value,
          endpointPath: finalEndpointPath,
          ...(safeBaseUrl ? { baseUrl: scrubText(safeBaseUrl, secretValues).value } : {}),
          methodCount: spec.methods.length,
          ...(redactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings: finalWarnings
  };
}
