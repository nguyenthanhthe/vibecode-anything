import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract } from "../core/schema.js";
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
const MAX_CYCLIC_DEPTH = 12;
const MAX_SAMPLE_DEPTH = 10;
const MAX_PARSER_NESTING = 16;
const MAX_MESSAGES = 200;
const MAX_FIELDS_PER_MESSAGE = 200;
const MAX_ENUM_VALUES = 200;
const MAX_RPCS = 100;
const MAX_NODE_BUDGET = 4000;
const MAX_SANITIZE_DEPTH = 32;
const DRAFT_2020_12_SCHEMA = "https://json-schema.org/draft/2020-12/schema";

const VALID_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);

const INT32_TYPES: ReadonlySet<string> = new Set(["int32", "sint32", "sfixed32"]);
const UINT32_TYPES: ReadonlySet<string> = new Set(["uint32", "fixed32"]);
const INT64_TYPES: ReadonlySet<string> = new Set(["int64", "sint64", "sfixed64", "uint64", "fixed64"]);
const FLOAT_TYPES: ReadonlySet<string> = new Set(["float", "double"]);
const SCALAR_TYPES: ReadonlySet<string> = new Set([
  "string",
  "bytes",
  "bool",
  ...INT32_TYPES,
  ...UINT32_TYPES,
  ...INT64_TYPES,
  ...FLOAT_TYPES
]);

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const BIDI_AND_BOM_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]+/g;

const SENSITIVE_HEADER_RE =
  /(?:^x-hub-signature(?:-256)?$|^x-signature(?:-256|-sha256|-hmac)?$|^x-webhook-signature$|^x-webhook-secret$|^x-hmac(?:-signature|-sha256)?$|signature|hmac|secret|token|password|passwd|passphrase|api[-_]?key|apikey|auth|jwt|cookie|csrf|xsrf|private[-_]?key|signing[-_]?key|credential)/i;

const SENSITIVE_FIELD_RE =
  /(?:secret|hmac|signature|signing[-_]?key|api[-_]?key|apikey|token|password|passwd|passphrase|private[-_]?key|client[-_]?secret|webhook[-_]?secret|vault[-_]?path|bearer|jwt|cookie|csrf|xsrf|session[-_]?id|authorization|proxy[-_]?authorization|credential)/i;

const SENSITIVE_QUERY_RE =
  /(?:hmac|webhook[-_]?secret|signing[-_]?key|secret|token|signature|sig|api[-_]?key|apikey|password|passwd|passphrase|auth|jwt|cookie|credential)/i;

const SENSITIVE_HEADER_VALUE_RE =
  /^\s*(?:Bearer|Basic|Token|Digest|ApiKey|HMAC|OAuth)\s+\S+|^(?:hmac-)?(?:sha512|sha256|sha1)=[0-9a-fA-F]{8,}|^t=\d+,v\d+=[0-9a-fA-F]{8,}|\b(?:whsec|sk_live|sk_test|pk_live|gh[pousr])_[A-Za-z0-9_=-]{4,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAIza[0-9A-Za-z_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/i;

const INLINE_DIGEST_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"(?:\\.|[^"\\\r\n])*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"(?:\\.|[^"\\\r\n])*"))*|[A-Za-z0-9._~+/:-]{6,}={0,2})/gi;
const INLINE_AUTH_VALUE_RE = /\b(Bearer|Basic|Token|Digest|ApiKey|HMAC|OAuth)\s+([^\s"'`<>,;]+)/gi;
const INLINE_COOKIE_HEADER_RE = /\b(Cookie|Set-Cookie)\s*:\s*([^\r\n"'`]+)/gi;
const INLINE_HEADER_SECRET_RE =
  /\b(Authorization|Proxy-Authorization|X-Api-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Webhook-Secret|X-Hub-Signature(?:-256)?|X-Signature(?:-256|-sha256|-hmac)?|X-Webhook-Signature|X-Hmac(?:-Signature|-Sha256)?)\s*:\s*(?:(?:[A-Za-z][A-Za-z0-9._-]{1,31})\s+(?:\[REDACTED\]|[^\s,;|"'`]+)|[^\r\n"'`]+)/gi;
const INLINE_KV_SECRET_RE =
  /\b([A-Za-z0-9_.-]*(?:aws[_-]?secret[_-]?access[_-]?key|aws[_-]?access[_-]?key[_-]?id|aws[_-]?session[_-]?token|stripe[_-]?secret[_-]?key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|access[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|session[_-]?id|session[_-]?secret|jwt[_-]?secret|webhook[_-]?secret|password|passwd|passphrase|secret|token|jwt|hmac|signature|credentials?|authorization|cookie|csrf[_-]?token|xsrf[_-]?token)[A-Za-z0-9_.-]*)(["']?)\s*([:=])\s*(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|([^\s,;&"'`<>]+))/gi;
const INLINE_TOKEN_RE =
  /\b(?:whsec|sk_live|sk_test|pk_live|gh[pousr])_[A-Za-z0-9_=-]{4,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAIza[0-9A-Za-z_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const INLINE_HMAC_SIG_RE = /\b(?:hmac-)?(?:sha512|sha256|sha1)=[0-9a-fA-F]{8,}|\bt=\d+,v\d+=[0-9a-fA-F]{8,}/gi;
const VAULT_PATH_RE =
  /(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\\/][^\\/\s"'`<>|]*)*[\\/]?\.vibecode-vault(?:[\\/][^\\/\s"'`<>|]*)*/gi;
const URL_AUTH_RE =
  /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?<=^|[\s"'`(\[{=,;|])\/\/)([^/?#\s"'`<>]+)@/g;
const INLINE_URL_RE =
  /(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?<=^|[\s"'`(\[{=,;|])\/\/)(?:[^\s"'`<>)\]{}]+|\{[^{}\s"'`<>]*\}|\[[0-9a-fA-F:.]+\])+/g;
const ENV_SECRET_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:SECRET|HMAC|TOKEN|API_KEY|APIKEY|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|SIGNING_KEY|WEBHOOK_KEY|COOKIE|CREDENTIAL)[A-Z0-9_]*)\s*=\s*([^\s"'`,;]+)/gi;

// Detection patterns for rejecting sibling formats cleanly
const YAML_HEADER_RE = /^\s*['"]?(?:openapi|swagger|asyncapi|_type)['"]?\s*:/m;
const CURL_START_RE = /^(?:\s*#[^\n]*\n)*\s*(?:\$\s*)?curl(?:\s+|$)/i;
const HTTP_FILE_START_RE =
  /^(?:\s*(?:#|\/\/)[^\n]*\n)*\s*(?:###|@[A-Za-z_][A-Za-z0-9_-]*\s*=|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/|\{\{)\S+)/i;
const BRUNO_BLOCK_RE = /^\s*meta\s*\{[\s\S]*?\}\s*(?:get|post|put|patch|delete|head|options|http)\s*\{/i;
const GRAPHQL_HEADER_RE =
  /^\s*(?:type\s+(?:Query|Mutation|Subscription)\b|schema\s*\{|input\s+[A-Za-z_]\w*\s*\{|interface\s+[A-Za-z_]\w*\s*\{|scalar\s+[A-Za-z_]\w*|directive\s+@)/m;
const PROTO_SYNTAX_RE = /(?:^|[;\n])\s*syntax\s*=\s*["']proto[23]["']\s*;/;
const PROTO_SERVICE_RE = /\bservice\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/;
const PROTO_RPC_RE =
  /\brpc\s+[A-Za-z_][A-Za-z0-9_]*\s*\(\s*(?:stream\s+)?\.?[A-Za-z_][A-Za-z0-9_.]*\s*\)\s*returns\s*\(\s*(?:stream\s+)?\.?[A-Za-z_][A-Za-z0-9_.]*\s*\)/;

export interface ParsedProtoField {
  name: string;
  jsonName: string;
  number: number;
  type: string;
  repeated: boolean;
  optional: boolean;
  mapKeyType?: string;
  mapValueType?: string;
  oneofGroup?: string;
}

export interface ParsedProtoMessage {
  name: string;
  fullName: string;
  fields: ParsedProtoField[];
  nestedMessages: Record<string, ParsedProtoMessage>;
  nestedEnums: Record<string, string[]>;
}

export interface ParsedProtoRpc {
  id: string;
  service: string;
  fullService: string;
  name: string;
  requestType: string;
  responseType: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
  method: string;
  path: string;
  bodyField?: string;
  requestSchema?: JsonSchema;
  samplePayload?: unknown;
  responseSchema?: JsonSchema;
}

export interface ParsedProtoSpec {
  syntax: "proto2" | "proto3";
  packageName?: string;
  baseUrl?: string;
  messages: Record<string, ParsedProtoMessage>;
  enums: Record<string, string[]>;
  rpcs: ParsedProtoRpc[];
  warnings: string[];
}

type TokenKind = "IDENT" | "INT" | "FLOAT" | "STRING" | "PUNCT" | "EOF";

interface ProtoToken {
  kind: TokenKind;
  value: string;
  line: number;
  col: number;
}

type ProtoOptionValue =
  | string
  | number
  | boolean
  | ProtoOptionObject
  | ProtoOptionValue[];

interface ProtoOptionObject {
  [key: string]: ProtoOptionValue;
}

interface HttpRuleSpec {
  method: string;
  pathTemplate: string;
  bodyField?: string;
}

interface RawFieldMeta {
  defaultValue?: string;
}

interface RawRpcDecl {
  service: string;
  fullService: string;
  name: string;
  requestType: string;
  responseType: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
  httpRules: HttpRuleSpec[];
}

interface ParseContext {
  syntax: "proto2" | "proto3";
  packageName?: string;
  baseUrl?: string;
  messagesByFullName: Map<string, ParsedProtoMessage>;
  enumsByFullName: Map<string, string[]>;
  fieldDefaults: Map<string, RawFieldMeta>;
  messageCount: number;
  warnings: string[];
  warningSet: Set<string>;
  secretValues: Set<string>;
  redactedSecrets: boolean;
  nodeBudget: { remaining: number };
}

interface InternalParseResult {
  spec: ParsedProtoSpec;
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

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function slugify(value: string, fallback = "rpc"): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function snakeToLowerCamel(name: string): string {
  let out = "";
  let capNext = false;
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i];
    if (ch === "_") {
      capNext = true;
      continue;
    }
    if (capNext && ch >= "a" && ch <= "z") {
      out += ch.toUpperCase();
    } else {
      out += ch;
    }
    capNext = false;
  }
  return out || name;
}

function pushWarning(ctx: ParseContext, message: string): void {
  const clean = message.replace(CONTROL_CHAR_GLOBAL_RE, " ").trim();
  if (!clean || ctx.warningSet.has(clean)) return;
  ctx.warningSet.add(clean);
  ctx.warnings.push(clean);
}

function isProtoSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return isSensitiveHeader(lower) || SENSITIVE_HEADER_RE.test(lower);
}

function isSensitiveFieldName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SENSITIVE_FIELD_RE.test(trimmed);
}

function isProtoSensitiveQueryParam(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return isSensitiveQueryParam(trimmed) || SENSITIVE_QUERY_RE.test(trimmed);
}

function sanitizeDecodedControlText(raw: string): string {
  return String(raw)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(BIDI_AND_BOM_RE, "")
    .replace(CONTROL_CHAR_GLOBAL_RE, "");
}

function recordSecretValue(secretValues: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[REDACTED]" || trimmed === "[REDACTED_VAULT]" || trimmed === "[REDACTED_URL]") {
    return;
  }
  if (trimmed.length >= 3) {
    secretValues.add(trimmed);
  }
  const schemeMatch = /^(?:Bearer|Basic|Token|Digest|ApiKey|HMAC|OAuth|[A-Za-z][A-Za-z0-9._-]{1,31})\s+(.+)$/i.exec(
    trimmed
  );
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

function recordUserInfoSecrets(secretValues: Set<string>, rawUserinfo: string): void {
  let decoded = rawUserinfo;
  try {
    decoded = decodeURIComponent(rawUserinfo);
  } catch {
    decoded = rawUserinfo;
  }
  for (const candidate of new Set([rawUserinfo, decoded])) {
    const colonIdx = candidate.indexOf(":");
    if (colonIdx >= 0) {
      const pass = candidate.slice(colonIdx + 1);
      recordSecretValue(secretValues, pass);
      const lastColon = candidate.lastIndexOf(":");
      if (lastColon > colonIdx) {
        recordSecretValue(secretValues, candidate.slice(lastColon + 1));
      }
    } else if (candidate.length >= 5) {
      recordSecretValue(secretValues, candidate);
    }
  }
}

function sanitizeUrlString(
  rawUrl: string,
  secretValues: Set<string>,
  options: { requireHttp?: boolean; allowMalformed?: boolean } = {}
): {
  safeUrl: string;
  origin: string;
  pathname: string;
  redacted: boolean;
  valid: boolean;
} {
  let redacted = false;
  let cleaned = sanitizeDecodedControlText(rawUrl).trim();
  if (!cleaned) {
    return { safeUrl: "", origin: "", pathname: "", redacted: false, valid: false };
  }

  cleaned = cleaned.replace(URL_AUTH_RE, (_m, prefix: string, userinfo: string) => {
    redacted = true;
    recordUserInfoSecrets(secretValues, userinfo);
    return prefix;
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

  const hasVaultPath = /\.vibecode-vault/i.test(cleaned);
  if (hasVaultPath) {
    redacted = true;
    cleaned = cleaned.replace(VAULT_PATH_RE, (vaultHit) => {
      const afterVault = vaultHit.split(/\.vibecode-vault[\\/]?/i)[1] ?? "";
      for (const seg of afterVault.split(/[\\/]+/)) {
        if (seg.length >= 3) recordSecretValue(secretValues, seg);
      }
      return "[REDACTED]";
    });
  }

  const filterRawQueryString = (rawQuery: string): string => {
    const keptParts: string[] = [];
    for (const part of rawQuery.split("&")) {
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      const rawK = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
      const rawV = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
      let k = rawK;
      let v = rawV;
      try {
        k = decodeURIComponent(rawK.replace(/\+/g, " "));
      } catch {
        k = rawK;
      }
      try {
        v = decodeURIComponent(rawV.replace(/\+/g, " "));
      } catch {
        v = rawV;
      }
      if (isUnsafeKey(k)) continue;
      const cleanK = k.trim();
      const scrubbedK = scrubText(cleanK, secretValues);
      const scrubbedV = scrubText(v, secretValues);
      if (
        isProtoSensitiveQueryParam(cleanK) ||
        SENSITIVE_HEADER_VALUE_RE.test(v) ||
        scrubbedK.redacted ||
        scrubbedV.redacted ||
        scrubbedK.value !== cleanK ||
        scrubbedV.value !== v
      ) {
        redacted = true;
        recordSecretValue(secretValues, v);
        continue;
      }
      keptParts.push(part);
    }
    return keptParts.join("&");
  };

  const isProtoRelative = cleaned.startsWith("//");

  try {
    const normalized = isProtoRelative
      ? `https:${cleaned}`
      : /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)
        ? cleaned
        : `https://${cleaned}`;
    const parsed = new URL(normalized);
    if (options.requireHttp !== false && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { safeUrl: "", origin: "", pathname: "", redacted, valid: false };
    }
    if (parsed.username || parsed.password) {
      redacted = true;
      if (parsed.password) {
        recordSecretValue(secretValues, parsed.password);
      } else if (parsed.username) {
        recordSecretValue(secretValues, parsed.username);
      }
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
      const scrubbedK = scrubText(k, secretValues);
      const scrubbedV = scrubText(v, secretValues);
      if (
        isProtoSensitiveQueryParam(k) ||
        SENSITIVE_HEADER_VALUE_RE.test(v) ||
        scrubbedK.redacted ||
        scrubbedV.redacted ||
        scrubbedK.value !== k ||
        scrubbedV.value !== v
      ) {
        redacted = true;
        recordSecretValue(secretValues, v);
        continue;
      }
      safeParams.append(k, v);
    }
    if (hasVaultPath && options.requireHttp !== false) {
      return { safeUrl: "", origin: "", pathname: "", redacted: true, valid: false };
    }
    const queryStr = safeParams.toString();
    const basePath = parsed.pathname.replace(/\/+$/, "");
    const protoOrigin = isProtoRelative
      ? `//${parsed.host}`
      : parsed.host
        ? `${parsed.protocol}//${parsed.host}`
        : parsed.origin !== "null"
          ? parsed.origin
          : "";
    const safeUrl = `${protoOrigin}${basePath}${queryStr ? `?${queryStr}` : ""}`;
    return {
      safeUrl,
      origin: protoOrigin,
      pathname: parsed.pathname || "/",
      redacted,
      valid: true
    };
  } catch {
    const qIdx = cleaned.indexOf("?");
    const basePart = qIdx >= 0 ? cleaned.slice(0, qIdx) : cleaned;
    const rawQuery = qIdx >= 0 ? cleaned.slice(qIdx + 1) : "";
    const filteredQuery = rawQuery ? filterRawQueryString(rawQuery) : "";
    if (!options.allowMalformed) {
      return { safeUrl: "", origin: "", pathname: "", redacted, valid: false };
    }
    const fallbackUrl = filteredQuery ? `${basePart}?${filteredQuery}` : basePart;
    const strippedAuthority = basePart.replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/]*/i, "");
    const fallbackPathname = strippedAuthority || "/";
    return {
      safeUrl: fallbackUrl,
      origin: "",
      pathname: fallbackPathname,
      redacted,
      valid: true
    };
  }
}

function scrubText(text: string, secretValues: Set<string>): { value: string; redacted: boolean } {
  let redacted = false;
  let out = text.replace(VAULT_PATH_RE, (match) => {
    redacted = true;
    const afterVault = match.split(/\.vibecode-vault[\\/]?/i)[1] ?? "";
    for (const seg of afterVault.split(/[\\/]+/)) {
      if (seg.length >= 3) recordSecretValue(secretValues, seg);
    }
    return "[REDACTED]";
  });

  out = out.replace(INLINE_URL_RE, (rawMatch) => {
    const res = sanitizeUrlString(rawMatch, secretValues, { requireHttp: false, allowMalformed: true });
    if (res.redacted) redacted = true;
    return res.valid && res.redacted ? res.safeUrl : rawMatch;
  });

  out = out.replace(URL_AUTH_RE, (_m, prefix: string, userinfo: string) => {
    redacted = true;
    recordUserInfoSecrets(secretValues, userinfo);
    return `${prefix}[REDACTED]@`;
  });

  out = out.replace(INLINE_DIGEST_RE, (match) => {
    redacted = true;
    const rest = match.replace(/^Digest\s+/i, "");
    recordSecretValue(secretValues, rest);
    for (const kvMatch of rest.matchAll(/([A-Za-z0-9_-]+)=("([^"]*)"|'([^']*)'|([^\s,]+))/g)) {
      const kvVal = kvMatch[3] ?? kvMatch[4] ?? kvMatch[5] ?? "";
      if (kvVal.length >= 4) recordSecretValue(secretValues, kvVal);
    }
    return "Digest [REDACTED]";
  });

  out = out.replace(INLINE_COOKIE_HEADER_RE, (match, hdrName: string, val: string) => {
    const trimmed = val.trim();
    if (!trimmed || trimmed === "[REDACTED]") return match;
    redacted = true;
    recordSecretValue(secretValues, trimmed);
    return `${hdrName}: [REDACTED]`;
  });

  out = out.replace(INLINE_HEADER_SECRET_RE, (match, hdrName: string, val?: string) => {
    const rawRest = match.slice(match.indexOf(":") + 1).trim();
    if (!rawRest || rawRest === "[REDACTED]") return match;
    redacted = true;
    recordSecretValue(secretValues, val ?? rawRest);
    recordSecretValue(secretValues, rawRest);
    return `${hdrName}: [REDACTED]`;
  });

  out = out.replace(INLINE_AUTH_VALUE_RE, (match, scheme: string, val: string) => {
    if (val === "[REDACTED]") return match;
    redacted = true;
    recordSecretValue(secretValues, val);
    return `${scheme} [REDACTED]`;
  });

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
    INLINE_KV_SECRET_RE,
    (full: string, key: string, q: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? "";
      if (!val || val === "[REDACTED]" || val === "[REDACTED_VAULT]") return full;
      redacted = true;
      recordSecretValue(secretValues, val);
      const unescapedVal = val.replace(/\\"/g, '"').replace(/\\'/g, "'");
      if (unescapedVal !== val) recordSecretValue(secretValues, unescapedVal);
      if (dq !== undefined) return `${key}${q}${sep}"[REDACTED]"`;
      if (sq !== undefined) return `${key}${q}${sep}'[REDACTED]'`;
      return `${key}${q}${sep}[REDACTED]`;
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

function scrubSchemaDeep(
  value: unknown,
  secretValues: Set<string>,
  depth = 0
): { value: unknown; redacted: boolean } {
  if (depth >= MAX_SANITIZE_DEPTH) return { value: null, redacted: false };
  if (typeof value === "string") {
    return scrubText(value, secretValues);
  }
  if (value === null || typeof value !== "object") {
    return { value, redacted: false };
  }
  if (Array.isArray(value)) {
    let redacted = false;
    const arr = value.map((item) => {
      const res = scrubSchemaDeep(item, secretValues, depth + 1);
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
    const child = src[key];
    // Preserve JSON Schema structural keywords without recording or redacting type/format strings.
    if (
      key === "type" ||
      key === "format" ||
      key === "$schema" ||
      key === "required" ||
      (key === "additionalProperties" && typeof child === "boolean")
    ) {
      out[key] = child;
      continue;
    }
    const res = scrubSchemaDeep(child, secretValues, depth + 1);
    if (res.redacted) redacted = true;
    out[key] = res.value;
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

function sanitizeHeaderEntry(
  rawName: string,
  rawValue: string,
  secretValues: Set<string>,
  warnings: string[]
): { name: string; value: string; redacted: boolean } | null {
  let redacted = false;
  const nameHasControl = CONTROL_CHAR_RE.test(rawName);
  const valHasControl = CONTROL_CHAR_RE.test(rawValue);

  const scanSmuggledLines = (text: string): void => {
    const lines = text.split(/[\r\n]+/);
    for (let i = 1; i < lines.length; i += 1) {
      const smuggledLine = lines[i]?.trim();
      if (!smuggledLine) continue;
      const colonIdx = smuggledLine.indexOf(":");
      if (colonIdx > 0) {
        const smuggledName = smuggledLine.slice(0, colonIdx).trim();
        const smuggledVal = smuggledLine.slice(colonIdx + 1).trim();
        if (isProtoSensitiveHeader(smuggledName) || SENSITIVE_HEADER_VALUE_RE.test(smuggledVal)) {
          redacted = true;
          recordSecretValue(secretValues, smuggledVal);
        }
      }
      const scrubbedLine = scrubText(smuggledLine, secretValues);
      if (scrubbedLine.redacted) redacted = true;
    }
  };

  if (nameHasControl) {
    scanSmuggledLines(rawName);
    const scrubbedName = scrubText(rawName, secretValues);
    if (scrubbedName.redacted) redacted = true;
    if (rawValue) {
      const scrubbedVal = scrubText(rawValue, secretValues);
      if (scrubbedVal.redacted) redacted = true;
    }
    warnings.push("Dropped header with invalid or control characters to prevent header injection.");
    return null;
  }

  const cleanName = rawName.trim();
  if (!cleanName || isUnsafeKey(cleanName) || !HEADER_TOKEN_RE.test(cleanName)) {
    if (rawValue) {
      const checkVal = scrubText(rawValue, secretValues);
      if (checkVal.redacted) redacted = true;
    }
    return null;
  }

  const rawValueNoCtrl = rawValue.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (valHasControl) {
    warnings.push(`Stripped control/CRLF characters from header "${cleanName}".`);
  }

  if (isProtoSensitiveHeader(cleanName) || SENSITIVE_HEADER_VALUE_RE.test(rawValueNoCtrl)) {
    recordSecretValue(secretValues, rawValueNoCtrl);
    if (valHasControl) scanSmuggledLines(rawValue);
    return null;
  }

  if (rawValue.includes("\r") || rawValue.includes("\n")) {
    scanSmuggledLines(rawValue);
    const firstLine = (rawValue.split(/[\r\n]+/)[0] ?? "").replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
    const scrubbed = scrubText(firstLine, secretValues);
    if (scrubbed.redacted) redacted = true;
    return { name: cleanName, value: scrubbed.value, redacted };
  }

  const scrubbed = scrubText(rawValueNoCtrl, secretValues);
  if (scrubbed.redacted) redacted = true;
  return { name: cleanName, value: scrubbed.value, redacted };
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

function stripProtoCommentsForDetection(text: string): string {
  const len = text.length;
  let out = "";
  let i = 0;
  while (i < len) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = text[i];
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += text[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      if (i < len) i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function isProtoSchemaText(rawText: string): boolean {
  if (typeof rawText !== "string") return false;
  if (rawText.includes("\0")) return false;
  if (Buffer.byteLength(rawText, "utf8") > MAX_SOURCE_BYTES) return false;

  const cleaned = stripBom(rawText).trim();
  if (!cleaned) return false;

  // Immediately reject JSON, HTML/XML, cURL, .http, Bruno, OpenAPI/AsyncAPI/Insomnia YAML, GraphQL
  const firstChar = cleaned[0];
  if (firstChar === "{" || firstChar === "[" || firstChar === "<") return false;
  if (CURL_START_RE.test(cleaned)) return false;
  if (HTTP_FILE_START_RE.test(cleaned)) return false;
  if (YAML_HEADER_RE.test(cleaned)) return false;
  if (BRUNO_BLOCK_RE.test(cleaned)) return false;

  const stripped = stripProtoCommentsForDetection(cleaned).trim();
  if (!stripped) return false;
  if (GRAPHQL_HEADER_RE.test(stripped)) return false;

  if (PROTO_SYNTAX_RE.test(stripped)) {
    return true;
  }

  if (PROTO_SERVICE_RE.test(stripped) && PROTO_RPC_RE.test(stripped)) {
    return true;
  }

  return false;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function tokenizeProto(rawText: string, ctx: ParseContext): ProtoToken[] {
  const text = stripBom(rawText);
  const tokens: ProtoToken[] = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const advanceLine = (): void => {
    line += 1;
    col = 1;
  };

  while (i < len) {
    const ch = text[i];
    const code = text.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      i += 1;
      col += 1;
      continue;
    }

    if (ch === "\n") {
      i += 1;
      advanceLine();
      continue;
    }
    if (ch === "\r") {
      i += text[i + 1] === "\n" ? 2 : 1;
      advanceLine();
      continue;
    }

    // Line comment `// ...`
    if (ch === "/" && text[i + 1] === "/") {
      const commentStart = i + 2;
      i += 2;
      col += 2;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") {
        i += 1;
        col += 1;
      }
      const commentText = text.slice(commentStart, i);
      const scanned = scrubText(commentText, ctx.secretValues);
      if (scanned.redacted) ctx.redactedSecrets = true;
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && text[i + 1] === "*") {
      const startLine = line;
      const startCol = col;
      const commentStart = i + 2;
      i += 2;
      col += 2;
      let closed = false;
      while (i < len) {
        if (text[i] === "*" && text[i + 1] === "/") {
          const commentText = text.slice(commentStart, i);
          const scanned = scrubText(commentText, ctx.secretValues);
          if (scanned.redacted) ctx.redactedSecrets = true;
          i += 2;
          col += 2;
          closed = true;
          break;
        }
        if (text[i] === "\n") {
          i += 1;
          advanceLine();
          continue;
        }
        if (text[i] === "\r") {
          i += text[i + 1] === "\n" ? 2 : 1;
          advanceLine();
          continue;
        }
        i += 1;
        col += 1;
      }
      if (!closed) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Unterminated protobuf block comment at line ${startLine}, column ${startCol}.`,
          { fallbackHint: "Close every /* block comment with */." }
        );
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Punctuation
    if (
      ch === "{" ||
      ch === "}" ||
      ch === "(" ||
      ch === ")" ||
      ch === "[" ||
      ch === "]" ||
      ch === "<" ||
      ch === ">" ||
      ch === ";" ||
      ch === "," ||
      ch === "=" ||
      ch === ":" ||
      ch === "." ||
      ch === "+"
    ) {
      tokens.push({ kind: "PUNCT", value: ch, line: startLine, col: startCol });
      i += 1;
      col += 1;
      continue;
    }

    // String literal (`"..."` or `'...'`)
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      col += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        const c = text[i];
        if (c === "\n" || c === "\r") {
          throw new VibecodeError(
            "CONTRACT_INVALID",
            `Unterminated protobuf string literal at line ${startLine}, column ${startCol}.`,
            { fallbackHint: "Close string literals on the same line." }
          );
        }
        if (c === quote) {
          i += 1;
          col += 1;
          closed = true;
          break;
        }
        if (c === "\\") {
          i += 1;
          col += 1;
          if (i >= len) {
            throw new VibecodeError(
              "CONTRACT_INVALID",
              `Unterminated escape in protobuf string at line ${startLine}, column ${startCol}.`,
              { fallbackHint: "Complete the escape sequence before the end of input." }
            );
          }
          const esc = text[i];
          if (esc === "n") { val += "\n"; i += 1; col += 1; }
          else if (esc === "r") { val += "\r"; i += 1; col += 1; }
          else if (esc === "t") { val += "\t"; i += 1; col += 1; }
          else if (esc === "\\") { val += "\\"; i += 1; col += 1; }
          else if (esc === '"') { val += '"'; i += 1; col += 1; }
          else if (esc === "'") { val += "'"; i += 1; col += 1; }
          else if (esc === "b") { val += "\b"; i += 1; col += 1; }
          else if (esc === "f") { val += "\f"; i += 1; col += 1; }
          else if (esc === "x" || esc === "X") {
            const hex = text.slice(i + 1, i + 3);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
              val += String.fromCharCode(parseInt(hex, 16));
              i += 3;
              col += 3;
            } else {
              val += esc;
              i += 1;
              col += 1;
            }
          } else if (esc === "u") {
            const hex = text.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              val += String.fromCharCode(parseInt(hex, 16));
              i += 5;
              col += 5;
            } else {
              val += esc;
              i += 1;
              col += 1;
            }
          } else {
            val += esc;
            i += 1;
            col += 1;
          }
          continue;
        }
        val += c;
        i += 1;
        col += 1;
      }
      if (!closed) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Unterminated protobuf string literal at line ${startLine}, column ${startCol}.`,
          { fallbackHint: "Ensure all string literals are closed." }
        );
      }
      tokens.push({ kind: "STRING", value: val, line: startLine, col: startCol });
      continue;
    }

    // Identifier
    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      col += 1;
      while (i < len && isIdentContinue(text.charCodeAt(i))) {
        i += 1;
        col += 1;
      }
      tokens.push({ kind: "IDENT", value: text.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    // Numeric literal (int, hex, float, negative)
    if (ch === "-" || isDigit(code)) {
      const start = i;
      let isFloat = false;
      if (ch === "-") {
        i += 1;
        col += 1;
        if (i >= len || !isDigit(text.charCodeAt(i))) {
          throw new VibecodeError(
            "CONTRACT_INVALID",
            `Unexpected '-' at line ${startLine}, column ${startCol}.`,
            { fallbackHint: "Ensure numeric literals are well-formed." }
          );
        }
      }
      if (text[i] === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
        i += 2;
        col += 2;
        const hexStart = i;
        while (i < len && isHexDigit(text.charCodeAt(i))) {
          i += 1;
          col += 1;
        }
        if (i === hexStart) {
          throw new VibecodeError(
            "CONTRACT_INVALID",
            `Malformed hexadecimal literal at line ${startLine}, column ${startCol}.`,
            { fallbackHint: "Hexadecimal literals must include at least one hex digit after 0x." }
          );
        }
      } else {
        while (i < len && isDigit(text.charCodeAt(i))) {
          i += 1;
          col += 1;
        }
        if (i < len && text[i] === "." && i + 1 < len && isDigit(text.charCodeAt(i + 1))) {
          isFloat = true;
          i += 1;
          col += 1;
          while (i < len && isDigit(text.charCodeAt(i))) {
            i += 1;
            col += 1;
          }
        }
        if (i < len && (text[i] === "e" || text[i] === "E")) {
          isFloat = true;
          i += 1;
          col += 1;
          if (i < len && (text[i] === "+" || text[i] === "-")) {
            i += 1;
            col += 1;
          }
          while (i < len && isDigit(text.charCodeAt(i))) {
            i += 1;
            col += 1;
          }
        }
      }
      tokens.push({
        kind: isFloat ? "FLOAT" : "INT",
        value: text.slice(start, i),
        line: startLine,
        col: startCol
      });
      continue;
    }

    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Unexpected character ${JSON.stringify(ch)} in protobuf schema at line ${startLine}, column ${startCol}.`,
      { fallbackHint: "Provide a valid proto2 or proto3 .proto schema file." }
    );
  }

  tokens.push({ kind: "EOF", value: "", line, col });
  return tokens;
}

function normalizeHttpPathTemplate(
  rawTemplate: string,
  requestMsg: ParsedProtoMessage | undefined,
  ctx: ParseContext
): { path: string; boundFields: Set<string> } {
  const boundFields = new Set<string>();
  let working = sanitizeDecodedControlText(rawTemplate).trim();
  if (!working) return { path: "/", boundFields };

  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(working)) {
    const sanitized = sanitizeUrlString(working, ctx.secretValues, { requireHttp: false, allowMalformed: true });
    if (sanitized.redacted) ctx.redactedSecrets = true;
    working = sanitized.valid ? sanitized.pathname : "/";
  } else {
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
        const sk = scrubText(k, ctx.secretValues);
        const sv = scrubText(v, ctx.secretValues);
        if (isProtoSensitiveQueryParam(k) || SENSITIVE_HEADER_VALUE_RE.test(v) || sk.redacted || sv.redacted) {
          ctx.redactedSecrets = true;
          recordSecretValue(ctx.secretValues, v);
        }
      }
      working = working.slice(0, queryIdx);
    }
  }

  const resolveFieldSampleSegment = (fieldPath: string): string => {
    if (!requestMsg) return "sample";
    const segments = fieldPath.split(".").filter(Boolean);
    let currentMsg: ParsedProtoMessage | undefined = requestMsg;
    let foundField: ParsedProtoField | undefined;
    for (let idx = 0; idx < segments.length; idx += 1) {
      if (!currentMsg) {
        foundField = undefined;
        break;
      }
      const seg = segments[idx];
      const match = currentMsg.fields.find((f) => f.name === seg || f.jsonName === seg);
      if (!match) {
        foundField = undefined;
        break;
      }
      foundField = match;
      if (idx < segments.length - 1) {
        currentMsg = resolveMessageType(match.type, currentMsg.fullName, ctx);
      }
    }
    if (!foundField) return "sample";
    if (isSensitiveFieldName(foundField.name) || isSensitiveFieldName(foundField.jsonName)) {
      return "sample";
    }
    if (INT32_TYPES.has(foundField.type) || UINT32_TYPES.has(foundField.type) || INT64_TYPES.has(foundField.type)) {
      return "1";
    }
    if (FLOAT_TYPES.has(foundField.type)) return "1.5";
    if (foundField.type === "bool") return "true";
    const enumVals = resolveEnumType(foundField.type, requestMsg.fullName, ctx);
    if (enumVals && enumVals.length > 0) {
      const preferred = enumVals.find((v) => !v.endsWith("_UNSPECIFIED")) ?? enumVals[0];
      return encodeURIComponent(preferred);
    }
    return "sample";
  };

  working = working.replace(/\{([^{}]+)\}/g, (_m, inner: string) => {
    const trimmedInner = inner.trim();
    const eqIdx = trimmedInner.indexOf("=");
    if (eqIdx >= 0) {
      const fieldPath = trimmedInner.slice(0, eqIdx).trim();
      const pattern = trimmedInner.slice(eqIdx + 1).trim();
      if (fieldPath) {
        const topField = fieldPath.split(".")[0];
        if (topField) {
          boundFields.add(topField);
          boundFields.add(snakeToLowerCamel(topField));
        }
      }
      const replaced = pattern.replace(/\*\*|\*/g, "sample");
      return replaced || "sample";
    }
    if (trimmedInner) {
      const topField = trimmedInner.split(".")[0];
      if (topField) {
        boundFields.add(topField);
        boundFields.add(snakeToLowerCamel(topField));
      }
    }
    return resolveFieldSampleSegment(trimmedInner);
  });

  const scrubbed = scrubText(working, ctx.secretValues);
  if (scrubbed.redacted) ctx.redactedSecrets = true;
  working = scrubbed.value;

  const rawSegments = working
    .split("/")
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .map((s) => s.replace(/\s+/g, "%20"));
  if (rawSegments.length === 0) return { path: "/", boundFields };
  return { path: `/${rawSegments.join("/")}`, boundFields };
}

function scopeCandidates(typeName: string, currentScope: string, packageName: string | undefined): string[] {
  const trimmed = typeName.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith(".")) {
    return [trimmed.slice(1)];
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (cand: string): void => {
    if (cand && !seen.has(cand)) {
      seen.add(cand);
      candidates.push(cand);
    }
  };

  if (currentScope) {
    const parts = currentScope.split(".").filter(Boolean);
    for (let i = parts.length; i >= 1; i -= 1) {
      add(`${parts.slice(0, i).join(".")}.${trimmed}`);
    }
  }
  if (packageName) {
    const pkgParts = packageName.split(".").filter(Boolean);
    for (let i = pkgParts.length; i >= 1; i -= 1) {
      add(`${pkgParts.slice(0, i).join(".")}.${trimmed}`);
    }
  }
  add(trimmed);
  return candidates;
}

function resolveMessageType(
  typeName: string,
  currentScope: string,
  ctx: ParseContext
): ParsedProtoMessage | undefined {
  for (const cand of scopeCandidates(typeName, currentScope, ctx.packageName)) {
    const found = ctx.messagesByFullName.get(cand);
    if (found) return found;
  }
  return undefined;
}

function resolveEnumType(
  typeName: string,
  currentScope: string,
  ctx: ParseContext
): string[] | undefined {
  for (const cand of scopeCandidates(typeName, currentScope, ctx.packageName)) {
    const found = ctx.enumsByFullName.get(cand);
    if (found) return found;
  }
  return undefined;
}

function wellKnownTypeSchema(typeName: string): JsonSchema | undefined {
  const clean = typeName.startsWith(".") ? typeName.slice(1) : typeName;
  switch (clean) {
    case "google.protobuf.Empty":
    case "google.protobuf.Struct":
    case "google.protobuf.Any":
      return { type: "object" };
    case "google.protobuf.Timestamp":
      return { type: "string", format: "date-time" };
    case "google.protobuf.Duration":
    case "google.protobuf.FieldMask":
    case "google.protobuf.StringValue":
    case "google.protobuf.BytesValue":
      return { type: "string" };
    case "google.protobuf.BoolValue":
      return { type: "boolean" };
    case "google.protobuf.Int32Value":
      return { type: "integer" };
    case "google.protobuf.UInt32Value":
      return { type: "integer", minimum: 0 };
    case "google.protobuf.Int64Value":
    case "google.protobuf.UInt64Value":
      return { type: ["string", "integer"] };
    case "google.protobuf.FloatValue":
    case "google.protobuf.DoubleValue":
      return { type: "number" };
    case "google.protobuf.ListValue":
      return { type: "array" };
    case "google.protobuf.Value":
      return {};
    default:
      return undefined;
  }
}

function wellKnownTypeSample(typeName: string): unknown {
  const clean = typeName.startsWith(".") ? typeName.slice(1) : typeName;
  switch (clean) {
    case "google.protobuf.Empty":
    case "google.protobuf.Struct":
    case "google.protobuf.Any":
      return {};
    case "google.protobuf.Timestamp":
      return "2026-01-01T00:00:00Z";
    case "google.protobuf.Duration":
      return "1s";
    case "google.protobuf.FieldMask":
      return "id";
    case "google.protobuf.StringValue":
      return "sample";
    case "google.protobuf.BytesValue":
      return "c2FtcGxl";
    case "google.protobuf.BoolValue":
      return true;
    case "google.protobuf.Int32Value":
    case "google.protobuf.UInt32Value":
      return 1;
    case "google.protobuf.Int64Value":
    case "google.protobuf.UInt64Value":
      return "1";
    case "google.protobuf.FloatValue":
    case "google.protobuf.DoubleValue":
      return 1.5;
    case "google.protobuf.ListValue":
      return [];
    case "google.protobuf.Value":
      return "sample";
    default:
      return undefined;
  }
}

function scalarTypeSchema(typeName: string): JsonSchema | undefined {
  if (typeName === "string" || typeName === "bytes") return { type: "string" };
  if (typeName === "bool") return { type: "boolean" };
  if (INT32_TYPES.has(typeName)) return { type: "integer" };
  if (UINT32_TYPES.has(typeName)) return { type: "integer", minimum: 0 };
  if (INT64_TYPES.has(typeName)) return { type: ["string", "integer"] };
  if (FLOAT_TYPES.has(typeName)) return { type: "number" };
  return undefined;
}

function scalarTypeSample(typeName: string, defaultVal: string | undefined, sensitive: boolean): unknown {
  if (typeName === "string") {
    if (sensitive) return "[REDACTED]";
    return defaultVal !== undefined ? defaultVal : "sample";
  }
  if (typeName === "bytes") {
    return sensitive ? "[REDACTED]" : "c2FtcGxl";
  }
  if (typeName === "bool") {
    if (defaultVal === "false") return false;
    return true;
  }
  if (INT32_TYPES.has(typeName) || UINT32_TYPES.has(typeName)) {
    if (defaultVal !== undefined) {
      const parsed = Number(defaultVal);
      if (Number.isInteger(parsed)) return parsed;
    }
    return 1;
  }
  if (INT64_TYPES.has(typeName)) {
    if (defaultVal !== undefined && /^-?\d+$/.test(defaultVal)) {
      return defaultVal;
    }
    return "1";
  }
  if (FLOAT_TYPES.has(typeName)) {
    if (defaultVal !== undefined) {
      const parsed = Number(defaultVal);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 1.5;
  }
  return "sample";
}

function compileTypeSchemaInternal(
  typeName: string,
  currentScope: string,
  ctx: ParseContext,
  ancestors: ReadonlySet<string>,
  depth: number
): JsonSchema {
  if (ctx.nodeBudget.remaining <= 0) {
    pushWarning(ctx, "Schema node expansion budget reached; truncated remaining nested schema.");
    return {};
  }
  ctx.nodeBudget.remaining -= 1;

  const scalar = scalarTypeSchema(typeName);
  if (scalar) return scalar;

  const enumValues = resolveEnumType(typeName, currentScope, ctx);
  if (enumValues) {
    return enumValues.length > 0 ? { type: "string", enum: enumValues.slice() } : { type: "string" };
  }

  const wkt = wellKnownTypeSchema(typeName);
  if (wkt) return { ...wkt };

  const msg = resolveMessageType(typeName, currentScope, ctx);
  if (!msg) {
    pushWarning(ctx, `Unresolved protobuf type "${scrubText(typeName, ctx.secretValues).value}"; falling back to generic object schema.`);
    return { type: "object" };
  }

  if (depth >= MAX_CYCLIC_DEPTH) {
    pushWarning(ctx, `Max message nesting depth (${MAX_CYCLIC_DEPTH}) reached at "${msg.fullName}"; bounded schema expansion.`);
    return { type: "object" };
  }

  if (ancestors.has(msg.fullName)) {
    pushWarning(ctx, `Cyclic message reference detected at "${msg.fullName}"; bounded schema expansion.`);
    return { type: "object" };
  }

  return compileMessageSchemaInternal(msg, ctx, ancestors, depth, false);
}

function compileMessageSchemaInternal(
  msg: ParsedProtoMessage,
  ctx: ParseContext,
  ancestors: ReadonlySet<string>,
  depth: number,
  isRoot: boolean,
  excludedFields?: ReadonlySet<string>
): JsonSchema {
  if (depth >= MAX_CYCLIC_DEPTH) {
    pushWarning(ctx, `Max message nesting depth (${MAX_CYCLIC_DEPTH}) reached at "${msg.fullName}"; bounded schema expansion.`);
    return { type: "object" };
  }

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(msg.fullName);

  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];

  for (const field of msg.fields) {
    if (isUnsafeKey(field.jsonName) || isUnsafeKey(field.name)) continue;
    if (excludedFields && (excludedFields.has(field.name) || excludedFields.has(field.jsonName))) {
      continue;
    }

    let fieldSchema: JsonSchema;
    let isCyclicField = false;

    if (field.mapKeyType && field.mapValueType) {
      const valTarget = resolveMessageType(field.mapValueType, msg.fullName, ctx);
      if (valTarget && nextAncestors.has(valTarget.fullName)) {
        isCyclicField = true;
      }
      const valSchema = compileTypeSchemaInternal(
        field.mapValueType,
        msg.fullName,
        ctx,
        nextAncestors,
        depth + 1
      );
      fieldSchema = {
        type: "object",
        additionalProperties: valSchema
      };
    } else {
      const targetMsg = resolveMessageType(field.type, msg.fullName, ctx);
      if (targetMsg && nextAncestors.has(targetMsg.fullName)) {
        isCyclicField = true;
      }
      const baseSchema = compileTypeSchemaInternal(
        field.type,
        msg.fullName,
        ctx,
        nextAncestors,
        depth + 1
      );
      fieldSchema = field.repeated ? { type: "array", items: baseSchema } : baseSchema;
    }

    properties[field.jsonName] = fieldSchema;

    const shouldRequire =
      !isCyclicField &&
      !field.optional &&
      !field.oneofGroup &&
      (ctx.syntax === "proto3" ? true : !field.repeated && !field.mapKeyType);

    if (shouldRequire) {
      required.push(field.jsonName);
    }
  }

  const schema: JsonSchema = {
    ...(isRoot ? { $schema: DRAFT_2020_12_SCHEMA } : {}),
    type: "object",
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
    ...(required.length > 0 ? { required } : {})
  };
  return schema;
}

function compileRootTypeSchema(
  typeName: string,
  currentScope: string,
  ctx: ParseContext,
  excludedFields?: ReadonlySet<string>
): JsonSchema {
  const wkt = wellKnownTypeSchema(typeName);
  if (wkt) {
    return { $schema: DRAFT_2020_12_SCHEMA, ...wkt };
  }
  const msg = resolveMessageType(typeName, currentScope, ctx);
  if (msg) {
    return compileMessageSchemaInternal(msg, ctx, new Set(), 0, true, excludedFields);
  }
  const inner = compileTypeSchemaInternal(typeName, currentScope, ctx, new Set(), 0);
  return { $schema: DRAFT_2020_12_SCHEMA, ...inner };
}

function synthesizeTypeSampleInternal(
  typeName: string,
  currentScope: string,
  ctx: ParseContext,
  ancestors: ReadonlySet<string>,
  depth: number,
  defaultVal: string | undefined,
  sensitive: boolean
): unknown {
  if (ctx.nodeBudget.remaining <= 0 || depth >= MAX_SAMPLE_DEPTH) {
    return undefined;
  }
  ctx.nodeBudget.remaining -= 1;

  if (SCALAR_TYPES.has(typeName)) {
    return scalarTypeSample(typeName, defaultVal, sensitive);
  }

  const enumValues = resolveEnumType(typeName, currentScope, ctx);
  if (enumValues) {
    if (enumValues.length === 0) return "UNSPECIFIED";
    if (defaultVal && enumValues.includes(defaultVal)) return defaultVal;
    return enumValues.find((v) => !v.endsWith("_UNSPECIFIED")) ?? enumValues[0];
  }

  const wktSample = wellKnownTypeSample(typeName);
  if (wktSample !== undefined) return wktSample;

  const msg = resolveMessageType(typeName, currentScope, ctx);
  if (!msg) return {};

  if (ancestors.has(msg.fullName)) {
    return undefined;
  }

  return synthesizeMessageSampleInternal(msg, ctx, ancestors, depth);
}

function synthesizeMessageSampleInternal(
  msg: ParsedProtoMessage,
  ctx: ParseContext,
  ancestors: ReadonlySet<string>,
  depth: number,
  excludedFields?: ReadonlySet<string>
): Record<string, unknown> {
  if (depth >= MAX_SAMPLE_DEPTH) return {};

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(msg.fullName);

  const out: Record<string, unknown> = {};
  const emittedOneofs = new Set<string>();

  for (const field of msg.fields) {
    if (isUnsafeKey(field.jsonName) || isUnsafeKey(field.name)) continue;
    if (excludedFields && (excludedFields.has(field.name) || excludedFields.has(field.jsonName))) {
      continue;
    }

    if (field.oneofGroup) {
      if (emittedOneofs.has(field.oneofGroup)) continue;
      emittedOneofs.add(field.oneofGroup);
    }

    const fieldMetaKey = `${msg.fullName}.${field.name}`;
    const rawDefault = ctx.fieldDefaults.get(fieldMetaKey)?.defaultValue;
    const sensitive = isSensitiveFieldName(field.name) || isSensitiveFieldName(field.jsonName);

    if (field.mapKeyType && field.mapValueType) {
      const valTarget = resolveMessageType(field.mapValueType, msg.fullName, ctx);
      if (valTarget && nextAncestors.has(valTarget.fullName)) {
        out[field.jsonName] = {};
      } else {
        const keySample =
          field.mapKeyType === "bool"
            ? "true"
            : INT32_TYPES.has(field.mapKeyType) || UINT32_TYPES.has(field.mapKeyType) || INT64_TYPES.has(field.mapKeyType)
              ? "1"
              : "sampleKey";
        const valSample = synthesizeTypeSampleInternal(
          field.mapValueType,
          msg.fullName,
          ctx,
          nextAncestors,
          depth + 1,
          undefined,
          sensitive
        );
        out[field.jsonName] = valSample !== undefined ? { [keySample]: valSample } : {};
      }
      continue;
    }

    const targetMsg = resolveMessageType(field.type, msg.fullName, ctx);
    if (targetMsg && nextAncestors.has(targetMsg.fullName)) {
      if (field.repeated) {
        out[field.jsonName] = [];
      }
      continue;
    }

    const sampleVal = synthesizeTypeSampleInternal(
      field.type,
      msg.fullName,
      ctx,
      nextAncestors,
      depth + 1,
      rawDefault,
      sensitive
    );

    if (field.repeated) {
      out[field.jsonName] = sampleVal !== undefined ? [sampleVal] : [];
    } else if (sampleVal !== undefined) {
      out[field.jsonName] = sampleVal;
    }
  }

  return out;
}

function extractHttpRulesFromOption(
  optValue: ProtoOptionValue,
  ctx: ParseContext,
  allowAdditional = true
): HttpRuleSpec[] {
  if (!isObject(optValue)) return [];
  const obj = optValue as ProtoOptionObject;
  const rules: HttpRuleSpec[] = [];

  const bodyRaw =
    hasOwn(obj, "body") && typeof obj.body === "string"
      ? sanitizeDecodedControlText(obj.body).trim()
      : undefined;
  const methodKeys: ReadonlyArray<readonly [string, string]> = [
    ["get", "GET"],
    ["post", "POST"],
    ["put", "PUT"],
    ["patch", "PATCH"],
    ["delete", "DELETE"]
  ];

  let primary: HttpRuleSpec | undefined;
  for (const [k, httpMethod] of methodKeys) {
    if (hasOwn(obj, k) && typeof obj[k] === "string") {
      primary = {
        method: httpMethod,
        pathTemplate: obj[k] as string,
        ...(bodyRaw ? { bodyField: bodyRaw } : {})
      };
      break;
    }
  }

  if (!primary && hasOwn(obj, "custom") && isObject(obj.custom)) {
    const customObj = obj.custom as ProtoOptionObject;
    const rawKind = hasOwn(customObj, "kind") && typeof customObj.kind === "string" ? customObj.kind.trim().toUpperCase() : "";
    const rawPath = hasOwn(customObj, "path") && typeof customObj.path === "string" ? customObj.path : "";
    if (rawKind && VALID_HTTP_METHODS.has(rawKind) && rawPath) {
      primary = {
        method: rawKind,
        pathTemplate: rawPath,
        ...(bodyRaw ? { bodyField: bodyRaw } : {})
      };
    } else if (rawKind || rawPath) {
      pushWarning(ctx, `Ignored invalid google.api.http custom binding (kind="${rawKind || "?"}").`);
    }
  }

  if (primary) {
    rules.push(primary);
  }

  if (hasOwn(obj, "additional_bindings")) {
    if (!allowAdditional) {
      pushWarning(ctx, "Ignored nested google.api.http additional_bindings (forbidden by protobuf HTTP transcoding spec).");
    } else {
      const rawBindings = obj.additional_bindings;
      const list = Array.isArray(rawBindings) ? rawBindings : [rawBindings];
      for (const item of list) {
        rules.push(...extractHttpRulesFromOption(item, ctx, false));
      }
    }
  }

  return rules;
}

function parseProtoInternal(rawText: string): InternalParseResult {
  if (typeof rawText !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "Protobuf input must be a string.", {
      fallbackHint: "Provide a valid proto2 or proto3 .proto schema."
    });
  }
  if (rawText.includes("\0")) {
    throw new VibecodeError("CONTRACT_INVALID", "Protobuf specification contains NUL bytes.", {
      fallbackHint: "Provide a valid UTF-8 text .proto file."
    });
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_SOURCE_BYTES) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Protobuf specification exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
      { fallbackHint: "Reduce the .proto file size below 2 MiB." }
    );
  }

  const strippedRaw = stripBom(rawText).trim();
  if (!strippedRaw) {
    throw new VibecodeError("CONTRACT_INVALID", "Protobuf specification is empty.", {
      fallbackHint: "Provide a non-empty proto2 or proto3 schema with at least one service RPC."
    });
  }

  const ctx: ParseContext = {
    syntax: "proto2",
    messagesByFullName: new Map(),
    enumsByFullName: new Map(),
    fieldDefaults: new Map(),
    messageCount: 0,
    warnings: [],
    warningSet: new Set(),
    secretValues: new Set(),
    redactedSecrets: false,
    nodeBudget: { remaining: MAX_NODE_BUDGET }
  };

  const tokens = tokenizeProto(rawText, ctx);
  let pos = 0;

  const peek = (offset = 0): ProtoToken => tokens[Math.min(pos + offset, tokens.length - 1)];
  const next = (): ProtoToken => {
    const tok = peek();
    if (pos < tokens.length - 1) pos += 1;
    return tok;
  };

  const fail = (message: string, tok: ProtoToken = peek()): never => {
    const safeMsgRaw = scrubText(
      sanitizeDecodedControlText(message).replace(/\s+/g, " ").trim(),
      ctx.secretValues
    ).value;
    const safeMsg = safeMsgRaw.length > 220 ? `${safeMsgRaw.slice(0, 217)}...` : safeMsgRaw;
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Protobuf syntax error at line ${tok.line}, column ${tok.col}: ${safeMsg}`,
      { fallbackHint: "Verify the input is a valid proto2 or proto3 .proto schema." }
    );
  };

  const parseProtoFieldNumber = (numTok: ProtoToken, fieldLabel: string): number => {
    if (numTok.kind !== "INT") {
      fail(`expected field number for '${fieldLabel}'`, numTok);
    }
    const parsedNum = Number(numTok.value);
    if (
      !Number.isSafeInteger(parsedNum) ||
      parsedNum < 1 ||
      parsedNum > 536870911 ||
      (parsedNum >= 19000 && parsedNum <= 19999)
    ) {
      fail(`invalid protobuf field number '${numTok.value}' for '${fieldLabel}'`, numTok);
    }
    return parsedNum;
  };

  const matchPunct = (val: string): boolean => {
    const tok = peek();
    if (tok.kind === "PUNCT" && tok.value === val) {
      next();
      return true;
    }
    return false;
  };

  const expectPunct = (val: string): void => {
    if (!matchPunct(val)) {
      const tok = peek();
      fail(`expected '${val}', got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
    }
  };

  const expectIdent = (context = "identifier"): string => {
    const tok = peek();
    if (tok.kind !== "IDENT") {
      fail(`expected ${context}, got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
    }
    next();
    return tok.value;
  };

  const parseConcatString = (): string => {
    const first = peek();
    if (first.kind !== "STRING") {
      fail(`expected string literal, got ${first.kind === "EOF" ? "EOF" : `'${first.value}'`}`, first);
    }
    let combined = next().value;
    while (peek().kind === "STRING") {
      combined += next().value;
    }
    return combined;
  };

  const parseQualifiedName = (): string => {
    let leadingDot = "";
    if (matchPunct(".")) leadingDot = ".";
    let name = expectIdent("qualified name");
    while (matchPunct(".")) {
      name += `.${expectIdent("identifier after '.'")}`;
    }
    return `${leadingDot}${name}`;
  };

  const parseOptionName = (): string => {
    const parts: string[] = [];
    const readPart = (): string => {
      if (matchPunct("(")) {
        const inner = parseQualifiedName();
        expectPunct(")");
        return `(${inner})`;
      }
      return expectIdent("option name");
    };
    parts.push(readPart());
    while (matchPunct(".")) {
      parts.push(readPart());
    }
    return parts.join(".");
  };

  const parseOptionMessageLiteral = (depth: number): ProtoOptionObject => {
    if (depth > MAX_PARSER_NESTING) {
      fail("option nesting depth exceeded");
    }
    expectPunct("{");
    const obj: ProtoOptionObject = {};
    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail("unterminated option message literal");
      if (matchPunct(",") || matchPunct(";")) continue;

      let key: string;
      if (matchPunct("[")) {
        key = parseQualifiedName();
        expectPunct("]");
      } else {
        key = expectIdent("option field name");
      }

      let val: ProtoOptionValue;
      if (matchPunct(":")) {
        val = parseOptionValue(depth + 1);
      } else if (peek().kind === "PUNCT" && peek().value === "{") {
        val = parseOptionMessageLiteral(depth + 1);
      } else {
        fail(`expected ':' or '{' after option field '${key}'`);
        val = "";
      }

      matchPunct(",");
      matchPunct(";");

      if (isUnsafeKey(key)) {
        pushWarning(ctx, `Filtered unsafe option key "${key}".`);
        continue;
      }

      if (hasOwn(obj, key)) {
        const existing = obj[key];
        if (Array.isArray(existing)) {
          existing.push(val);
        } else {
          obj[key] = [existing, val];
        }
      } else {
        obj[key] = val;
      }
    }
    expectPunct("}");
    return obj;
  };

  const parseOptionValue = (depth = 0): ProtoOptionValue => {
    if (depth > MAX_PARSER_NESTING) {
      fail("option value nesting depth exceeded");
    }
    const tok = peek();
    if (tok.kind === "STRING") {
      return parseConcatString();
    }
    if (tok.kind === "INT" || tok.kind === "FLOAT") {
      next();
      const num = Number(tok.value);
      return Number.isFinite(num) ? num : tok.value;
    }
    if (tok.kind === "PUNCT" && tok.value === "+") {
      next();
      const numTok = peek();
      if (numTok.kind === "INT" || numTok.kind === "FLOAT") {
        next();
        const num = Number(numTok.value);
        return Number.isFinite(num) ? num : numTok.value;
      }
      fail("expected number after '+'");
    }
    if (tok.kind === "PUNCT" && tok.value === "{") {
      return parseOptionMessageLiteral(depth + 1);
    }
    if (tok.kind === "PUNCT" && tok.value === "[") {
      next();
      const arr: ProtoOptionValue[] = [];
      while (!(peek().kind === "PUNCT" && peek().value === "]")) {
        if (peek().kind === "EOF") fail("unterminated option list");
        arr.push(parseOptionValue(depth + 1));
        matchPunct(",");
      }
      expectPunct("]");
      return arr;
    }
    if (tok.kind === "IDENT") {
      next();
      if (tok.value === "true") return true;
      if (tok.value === "false") return false;
      return tok.value;
    }
    return fail(`expected option value, got ${tok.kind === "EOF" ? "EOF" : `'${tok.value}'`}`, tok);
  };

  const handlePossibleBaseUrlOption = (optName: string, optVal: ProtoOptionValue): void => {
    const cleanName = optName.replace(/[()]/g, "").toLowerCase();
    if (
      typeof optVal === "string" &&
      (cleanName === "google.api.default_host" ||
        cleanName.endsWith(".default_host") ||
        cleanName === "default_host" ||
        cleanName === "base_url" ||
        cleanName.endsWith(".base_url"))
    ) {
      const sanitized = sanitizeUrlString(optVal, ctx.secretValues, { requireHttp: true });
      if (sanitized.redacted) ctx.redactedSecrets = true;
      if (sanitized.valid && sanitized.safeUrl && !ctx.baseUrl) {
        ctx.baseUrl = sanitized.safeUrl;
      }
    }
  };

  const parseOptionStatement = (): { name: string; value: ProtoOptionValue } => {
    expectIdent("option");
    const name = parseOptionName();
    expectPunct("=");
    const value = parseOptionValue(0);
    expectPunct(";");
    return { name, value };
  };

  const skipReservedOrExtensions = (): void => {
    next(); // 'reserved' or 'extensions'
    while (peek().kind !== "EOF") {
      if (matchPunct(";")) return;
      next();
    }
    fail("unterminated reserved/extensions statement");
  };

  const parseFieldOptions = (): Record<string, ProtoOptionValue> => {
    const opts: Record<string, ProtoOptionValue> = {};
    if (!matchPunct("[")) return opts;
    while (!(peek().kind === "PUNCT" && peek().value === "]")) {
      if (peek().kind === "EOF") fail("unterminated field options");
      const name = parseOptionName();
      expectPunct("=");
      const value = parseOptionValue(0);
      if (!isUnsafeKey(name)) {
        opts[name] = value;
      }
      if (!matchPunct(",")) break;
    }
    expectPunct("]");
    return opts;
  };

  const parseEnumBody = (enumName: string, fullName: string): string[] => {
    expectPunct("{");
    const values: string[] = [];
    const seen = new Set<string>();
    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail(`unterminated enum '${enumName}'`);
      if (matchPunct(";")) continue;

      if (peek().kind === "IDENT" && peek().value === "option" && (peek(1).value === "(" || peek(2).value === "=" || peek(2).value === ".")) {
        parseOptionStatement();
        continue;
      }
      if (peek().kind === "IDENT" && peek().value === "reserved" && (peek(1).kind === "INT" || peek(1).kind === "STRING")) {
        skipReservedOrExtensions();
        continue;
      }

      const valName = expectIdent("enum value name");
      expectPunct("=");
      const numTok = peek();
      if (numTok.kind !== "INT") {
        fail(`expected enum integer value for '${valName}'`, numTok);
      }
      next();
      parseFieldOptions();
      expectPunct(";");

      if (isUnsafeKey(valName)) {
        pushWarning(ctx, `Filtered unsafe enum value "${valName}" in "${fullName}".`);
        continue;
      }
      if (!seen.has(valName)) {
        if (values.length >= MAX_ENUM_VALUES) {
          pushWarning(ctx, `Enum "${fullName}" truncated at ${MAX_ENUM_VALUES} values.`);
        } else {
          seen.add(valName);
          values.push(valName);
        }
      }
    }
    expectPunct("}");
    return values;
  };

  const skipBalancedBlock = (openChar: string, closeChar: string): void => {
    expectPunct(openChar);
    let depth = 1;
    while (depth > 0) {
      const tok = peek();
      if (tok.kind === "EOF") fail(`unterminated '${openChar}...${closeChar}' block`);
      next();
      if (tok.kind === "PUNCT" && tok.value === openChar) depth += 1;
      else if (tok.kind === "PUNCT" && tok.value === closeChar) depth -= 1;
    }
  };

  const parseMessageBody = (
    msgName: string,
    fullName: string,
    depth: number
  ): ParsedProtoMessage => {
    if (depth > MAX_PARSER_NESTING) {
      fail(`message nesting depth (${MAX_PARSER_NESTING}) exceeded at '${fullName}'`);
    }
    expectPunct("{");

    const fields: ParsedProtoField[] = [];
    const nestedMessages: Record<string, ParsedProtoMessage> = {};
    const nestedEnums: Record<string, string[]> = {};

    const recordField = (field: ParsedProtoField, opts: Record<string, ProtoOptionValue>): void => {
      if (isUnsafeKey(field.name) || isUnsafeKey(field.jsonName)) {
        pushWarning(ctx, `Filtered unsafe field name "${field.name}" in message "${fullName}".`);
        return;
      }
      if (fields.length >= MAX_FIELDS_PER_MESSAGE) {
        pushWarning(ctx, `Message "${fullName}" truncated at ${MAX_FIELDS_PER_MESSAGE} fields.`);
        return;
      }
      if (hasOwn(opts, "json_name") && typeof opts.json_name === "string") {
        const customJson = opts.json_name.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
        if (customJson && !isUnsafeKey(customJson)) {
          field.jsonName = customJson;
        }
      }
      if (hasOwn(opts, "default")) {
        const rawDef = opts.default;
        const defStr = typeof rawDef === "string" ? sanitizeDecodedControlText(rawDef) : String(rawDef);
        const sensitiveField = isSensitiveFieldName(field.name) || isSensitiveFieldName(field.jsonName);
        if (sensitiveField || SENSITIVE_HEADER_VALUE_RE.test(defStr)) {
          ctx.redactedSecrets = true;
          recordSecretValue(ctx.secretValues, defStr);
        } else {
          const scrubbed = scrubText(defStr, ctx.secretValues);
          if (scrubbed.redacted) ctx.redactedSecrets = true;
          ctx.fieldDefaults.set(`${fullName}.${field.name}`, { defaultValue: scrubbed.value });
        }
      }
      fields.push(field);
    };

    const parseSingleField = (
      repeated: boolean,
      optional: boolean,
      oneofGroup: string | undefined
    ): void => {
      // Handle proto2 `group` field if present
      if (
        peek().kind === "IDENT" &&
        peek().value === "group" &&
        peek(1).kind === "IDENT" &&
        peek(2).value === "="
      ) {
        next();
        expectIdent("group name");
        expectPunct("=");
        parseProtoFieldNumber(next(), "group");
        parseFieldOptions();
        skipBalancedBlock("{", "}");
        return;
      }

      const rawType = parseQualifiedName();
      const fieldName = expectIdent("field name");
      expectPunct("=");
      const numTok = peek();
      const fieldNumber = parseProtoFieldNumber(numTok, fieldName);
      next();
      const opts = parseFieldOptions();
      expectPunct(";");

      const normalizedType = rawType.startsWith(".") ? rawType.slice(1) : rawType;
      const field: ParsedProtoField = {
        name: fieldName,
        jsonName: snakeToLowerCamel(fieldName),
        number: fieldNumber,
        type: normalizedType,
        repeated,
        optional,
        ...(oneofGroup ? { oneofGroup } : {})
      };
      recordField(field, opts);
    };

    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail(`unterminated message '${msgName}'`);
      if (matchPunct(";")) continue;

      const t0 = peek(0);
      const t1 = peek(1);
      const t2 = peek(2);

      // Nested message
      if (t0.kind === "IDENT" && t0.value === "message" && t1.kind === "IDENT" && t2.value === "{") {
        next();
        const nestedName = expectIdent("nested message name");
        const nestedFull = `${fullName}.${nestedName}`;
        if (ctx.messageCount >= MAX_MESSAGES) {
          pushWarning(ctx, `Message limit (${MAX_MESSAGES}) reached; skipped "${nestedFull}".`);
          skipBalancedBlock("{", "}");
          continue;
        }
        ctx.messageCount += 1;
        const nestedMsg = parseMessageBody(nestedName, nestedFull, depth + 1);
        if (isUnsafeKey(nestedName)) {
          pushWarning(ctx, `Filtered unsafe nested message "${nestedName}".`);
        } else {
          nestedMessages[nestedName] = nestedMsg;
          ctx.messagesByFullName.set(nestedFull, nestedMsg);
        }
        continue;
      }

      // Nested enum
      if (t0.kind === "IDENT" && t0.value === "enum" && t1.kind === "IDENT" && t2.value === "{") {
        next();
        const nestedEnumName = expectIdent("nested enum name");
        const nestedEnumFull = `${fullName}.${nestedEnumName}`;
        const vals = parseEnumBody(nestedEnumName, nestedEnumFull);
        if (isUnsafeKey(nestedEnumName)) {
          pushWarning(ctx, `Filtered unsafe nested enum "${nestedEnumName}".`);
        } else {
          nestedEnums[nestedEnumName] = vals;
          ctx.enumsByFullName.set(nestedEnumFull, vals);
        }
        continue;
      }

      // oneof block
      if (t0.kind === "IDENT" && t0.value === "oneof" && t1.kind === "IDENT" && t2.value === "{") {
        next();
        const groupName = expectIdent("oneof name");
        const safeGroup = isUnsafeKey(groupName) ? undefined : groupName;
        if (!safeGroup) {
          pushWarning(ctx, `Filtered unsafe oneof group "${groupName}" in "${fullName}".`);
        }
        expectPunct("{");
        while (!(peek().kind === "PUNCT" && peek().value === "}")) {
          if (peek().kind === "EOF") fail(`unterminated oneof '${groupName}'`);
          if (matchPunct(";")) continue;
          if (
            peek().kind === "IDENT" &&
            peek().value === "option" &&
            (peek(1).value === "(" || peek(2).value === "=" || peek(2).value === ".")
          ) {
            parseOptionStatement();
            continue;
          }
          if (safeGroup) {
            parseSingleField(false, true, safeGroup);
          } else {
            // Skip fields inside unsafe oneof group
            parseQualifiedName();
            expectIdent("field name");
            expectPunct("=");
            next();
            parseFieldOptions();
            expectPunct(";");
          }
        }
        expectPunct("}");
        continue;
      }

      // map<K, V> field
      if (t0.kind === "IDENT" && t0.value === "map" && t1.kind === "PUNCT" && t1.value === "<") {
        next();
        expectPunct("<");
        const keyType = expectIdent("map key type");
        expectPunct(",");
        const rawValType = parseQualifiedName();
        expectPunct(">");
        const valType = rawValType.startsWith(".") ? rawValType.slice(1) : rawValType;
        const fieldName = expectIdent("map field name");
        expectPunct("=");
        const numTok = peek();
        const fieldNumber = parseProtoFieldNumber(numTok, `map ${fieldName}`);
        next();
        const opts = parseFieldOptions();
        expectPunct(";");

        const field: ParsedProtoField = {
          name: fieldName,
          jsonName: snakeToLowerCamel(fieldName),
          number: fieldNumber,
          type: `map<${keyType}, ${valType}>`,
          repeated: false,
          optional: false,
          mapKeyType: keyType,
          mapValueType: valType
        };
        recordField(field, opts);
        continue;
      }

      // option statement inside message
      if (
        t0.kind === "IDENT" &&
        t0.value === "option" &&
        (t1.value === "(" || t2.value === "=" || t2.value === ".")
      ) {
        parseOptionStatement();
        continue;
      }

      // reserved / extensions
      if (t0.kind === "IDENT" && t0.value === "reserved" && (t1.kind === "INT" || t1.kind === "STRING")) {
        skipReservedOrExtensions();
        continue;
      }
      if (t0.kind === "IDENT" && t0.value === "extensions" && t1.kind === "INT") {
        skipReservedOrExtensions();
        continue;
      }

      // extend block inside message
      if (t0.kind === "IDENT" && t0.value === "extend" && (t1.kind === "IDENT" || t1.value === ".")) {
        next();
        parseQualifiedName();
        skipBalancedBlock("{", "}");
        continue;
      }

      // Field with label (repeated | optional | required)
      if (
        t0.kind === "IDENT" &&
        (t0.value === "repeated" || t0.value === "optional" || t0.value === "required") &&
        t1.value !== "="
      ) {
        const label = next().value;
        parseSingleField(label === "repeated", label === "optional", undefined);
        continue;
      }

      // Unlabeled field
      parseSingleField(false, false, undefined);
    }

    expectPunct("}");

    return {
      name: msgName,
      fullName,
      fields,
      nestedMessages,
      nestedEnums
    };
  };

  const topMessages: Record<string, ParsedProtoMessage> = {};
  const topEnums: Record<string, string[]> = {};
  const rawRpcs: RawRpcDecl[] = [];

  const parseServiceBody = (serviceName: string): void => {
    expectPunct("{");
    const fullService = ctx.packageName ? `${ctx.packageName}.${serviceName}` : serviceName;

    while (!(peek().kind === "PUNCT" && peek().value === "}")) {
      if (peek().kind === "EOF") fail(`unterminated service '${serviceName}'`);
      if (matchPunct(";")) continue;

      if (peek().kind === "IDENT" && peek().value === "option") {
        const opt = parseOptionStatement();
        handlePossibleBaseUrlOption(opt.name, opt.value);
        continue;
      }

      if (peek().kind === "IDENT" && peek().value === "rpc") {
        next();
        const rpcName = expectIdent("rpc method name");
        expectPunct("(");
        let clientStreaming = false;
        if (peek().kind === "IDENT" && peek().value === "stream" && peek(1).value !== ")") {
          next();
          clientStreaming = true;
        }
        const rawReqType = parseQualifiedName();
        expectPunct(")");

        const returnsKw = expectIdent("'returns'");
        if (returnsKw !== "returns") {
          fail(`expected 'returns' in rpc '${rpcName}', got '${returnsKw}'`);
        }

        expectPunct("(");
        let serverStreaming = false;
        if (peek().kind === "IDENT" && peek().value === "stream" && peek(1).value !== ")") {
          next();
          serverStreaming = true;
        }
        const rawResType = parseQualifiedName();
        expectPunct(")");

        const httpRules: HttpRuleSpec[] = [];
        if (matchPunct("{")) {
          while (!(peek().kind === "PUNCT" && peek().value === "}")) {
            if (peek().kind === "EOF") fail(`unterminated rpc options block for '${rpcName}'`);
            if (matchPunct(";")) continue;
            if (peek().kind === "IDENT" && peek().value === "option") {
              const opt = parseOptionStatement();
              const cleanOptName = opt.name.replace(/[()]/g, "");
              if (cleanOptName === "google.api.http" || cleanOptName.endsWith(".google.api.http")) {
                httpRules.push(...extractHttpRulesFromOption(opt.value, ctx, true));
              } else {
                handlePossibleBaseUrlOption(opt.name, opt.value);
              }
              continue;
            }
            fail(`unexpected token '${peek().value}' inside rpc '${rpcName}' block`);
          }
          expectPunct("}");
          matchPunct(";");
        } else {
          expectPunct(";");
        }

        if (isUnsafeKey(serviceName) || isUnsafeKey(rpcName)) {
          pushWarning(ctx, `Filtered unsafe RPC declaration "${serviceName}.${rpcName}".`);
          continue;
        }

        if (rawRpcs.length >= MAX_RPCS) {
          pushWarning(ctx, `RPC limit (${MAX_RPCS}) reached; skipped remaining RPC declarations.`);
          continue;
        }

        rawRpcs.push({
          service: serviceName,
          fullService,
          name: rpcName,
          requestType: rawReqType.startsWith(".") ? rawReqType.slice(1) : rawReqType,
          responseType: rawResType.startsWith(".") ? rawResType.slice(1) : rawResType,
          clientStreaming,
          serverStreaming,
          httpRules
        });
        continue;
      }

      fail(`unexpected token '${peek().value}' in service '${serviceName}'`);
    }

    expectPunct("}");
  };

  // Top-level parse loop
  while (peek().kind !== "EOF") {
    if (matchPunct(";")) continue;

    const tok = peek();
    if (tok.kind !== "IDENT") {
      fail(`unexpected top-level token '${tok.value}'`, tok);
    }

    if (tok.value === "syntax") {
      next();
      expectPunct("=");
      const syntaxVal = parseConcatString().trim();
      expectPunct(";");
      if (syntaxVal !== "proto2" && syntaxVal !== "proto3") {
        throw new VibecodeError(
          "UNSUPPORTED_FORMAT",
          `Unsupported protobuf syntax "${scrubText(syntaxVal, ctx.secretValues).value}"; expected "proto2" or "proto3".`,
          { fallbackHint: 'Use syntax = "proto2"; or syntax = "proto3";.' }
        );
      }
      ctx.syntax = syntaxVal;
      continue;
    }

    if (tok.value === "package") {
      next();
      const rawPkg = parseQualifiedName();
      expectPunct(";");
      const segments = rawPkg.split(".").filter((seg) => seg && !isUnsafeKey(seg));
      if (segments.length !== rawPkg.split(".").filter(Boolean).length) {
        pushWarning(ctx, "Filtered unsafe segment from protobuf package declaration.");
      }
      if (segments.length > 0) {
        ctx.packageName = segments.join(".");
      }
      continue;
    }

    if (tok.value === "import") {
      next();
      if (peek().kind === "IDENT" && (peek().value === "weak" || peek().value === "public")) {
        next();
      }
      const importPath = parseConcatString();
      expectPunct(";");
      const scrubbedImport = scrubText(importPath.replace(CONTROL_CHAR_GLOBAL_RE, ""), ctx.secretValues);
      if (scrubbedImport.redacted) ctx.redactedSecrets = true;
      pushWarning(
        ctx,
        `Ignored external proto import "${scrubbedImport.value}" (external filesystem imports are never read).`
      );
      continue;
    }

    if (tok.value === "option") {
      const opt = parseOptionStatement();
      handlePossibleBaseUrlOption(opt.name, opt.value);
      continue;
    }

    if (tok.value === "message") {
      next();
      const msgName = expectIdent("message name");
      const fullName = ctx.packageName ? `${ctx.packageName}.${msgName}` : msgName;
      if (ctx.messageCount >= MAX_MESSAGES) {
        pushWarning(ctx, `Message limit (${MAX_MESSAGES}) reached; skipped "${fullName}".`);
        skipBalancedBlock("{", "}");
        continue;
      }
      ctx.messageCount += 1;
      const msg = parseMessageBody(msgName, fullName, 0);
      if (isUnsafeKey(msgName)) {
        pushWarning(ctx, `Filtered unsafe message "${msgName}".`);
      } else {
        topMessages[msgName] = msg;
        ctx.messagesByFullName.set(fullName, msg);
        if (ctx.packageName) {
          // Also index by simple name if not already taken
          if (!ctx.messagesByFullName.has(msgName)) {
            ctx.messagesByFullName.set(msgName, msg);
          }
        }
      }
      continue;
    }

    if (tok.value === "enum") {
      next();
      const enumName = expectIdent("enum name");
      const fullName = ctx.packageName ? `${ctx.packageName}.${enumName}` : enumName;
      const values = parseEnumBody(enumName, fullName);
      if (isUnsafeKey(enumName)) {
        pushWarning(ctx, `Filtered unsafe enum "${enumName}".`);
      } else {
        topEnums[enumName] = values;
        ctx.enumsByFullName.set(fullName, values);
        if (ctx.packageName && !ctx.enumsByFullName.has(enumName)) {
          ctx.enumsByFullName.set(enumName, values);
        }
      }
      continue;
    }

    if (tok.value === "service") {
      next();
      const serviceName = expectIdent("service name");
      parseServiceBody(serviceName);
      continue;
    }

    if (tok.value === "extend") {
      next();
      parseQualifiedName();
      skipBalancedBlock("{", "}");
      continue;
    }

    fail(`unexpected top-level declaration '${tok.value}'`, tok);
  }

  if (rawRpcs.length === 0) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Protobuf specification contains no service RPC definitions.",
      { fallbackHint: "Define at least one 'service { rpc Method(Req) returns (Res); }' block." }
    );
  }

  // Compile parsed RPCs into HTTP/ConnectRPC metadata, schemas, and samples
  const usedRpcIds = new Set<string>();
  const nextRpcId = (seed: string): string => {
    const base = slugify(seed, "rpc");
    if (!usedRpcIds.has(base)) {
      usedRpcIds.add(base);
      return base;
    }
    let idx = 2;
    while (usedRpcIds.has(`${base}-${idx}`)) idx += 1;
    const candidate = `${base}-${idx}`;
    usedRpcIds.add(candidate);
    return candidate;
  };

  const rpcs: ParsedProtoRpc[] = [];
  const defaultScope = ctx.packageName || "";

  for (const decl of rawRpcs) {
    if (decl.clientStreaming || decl.serverStreaming) {
      const streamKind =
        decl.clientStreaming && decl.serverStreaming
          ? "bidirectional"
          : decl.clientStreaming
            ? "client"
            : "server";
      pushWarning(
        ctx,
        `RPC "${decl.fullService}/${decl.name}" uses ${streamKind} streaming and is skipped during HTTP invariant compilation.`
      );
    }

    const reqMsg = resolveMessageType(decl.requestType, defaultScope, ctx);
    const responseSchema = compileRootTypeSchema(decl.responseType, defaultScope, ctx);

    const bindings: Array<{ rule?: HttpRuleSpec }> =
      decl.httpRules.length > 0 ? decl.httpRules.map((rule) => ({ rule })) : [{}];

    for (let bIdx = 0; bIdx < bindings.length; bIdx += 1) {
      if (rpcs.length >= MAX_RPCS) {
        pushWarning(ctx, `RPC limit (${MAX_RPCS}) reached; truncated additional HTTP bindings.`);
        break;
      }

      const binding = bindings[bIdx];
      let method = "POST";
      let httpPath = `/${decl.fullService}/${decl.name}`;
      let bodyField: string | undefined;
      let requestSchema: JsonSchema | undefined;
      let samplePayload: unknown;

      if (binding.rule) {
        method = binding.rule.method;
        const normalized = normalizeHttpPathTemplate(binding.rule.pathTemplate, reqMsg, ctx);
        httpPath = normalized.path;
        bodyField = binding.rule.bodyField;

        if (bodyField) {
          if (method === "GET" || method === "HEAD") {
            pushWarning(
              ctx,
              `RPC "${decl.fullService}/${decl.name}" specifies google.api.http body on ${method}; ignoring request body for HTTP compatibility.`
            );
            requestSchema = compileRootTypeSchema(decl.requestType, defaultScope, ctx);
            samplePayload = undefined;
          } else if (bodyField === "*") {
            requestSchema = compileRootTypeSchema(decl.requestType, defaultScope, ctx, normalized.boundFields);
            samplePayload = reqMsg
              ? synthesizeMessageSampleInternal(reqMsg, ctx, new Set(), 0, normalized.boundFields)
              : wellKnownTypeSample(decl.requestType) ?? {};
          } else {
            const matchedField = reqMsg?.fields.find(
              (f) => f.name === bodyField || f.jsonName === bodyField
            );
            if (matchedField) {
              requestSchema = compileRootTypeSchema(matchedField.type, reqMsg?.fullName || defaultScope, ctx);
              const sensitive =
                isSensitiveFieldName(matchedField.name) || isSensitiveFieldName(matchedField.jsonName);
              samplePayload = synthesizeTypeSampleInternal(
                matchedField.type,
                reqMsg?.fullName || defaultScope,
                ctx,
                new Set(),
                0,
                ctx.fieldDefaults.get(`${reqMsg?.fullName}.${matchedField.name}`)?.defaultValue,
                sensitive
              );
              if (samplePayload === undefined) samplePayload = {};
            } else {
              pushWarning(
                ctx,
                `RPC "${decl.fullService}/${decl.name}" google.api.http body field "${scrubText(bodyField, ctx.secretValues).value}" not found on "${decl.requestType}".`
              );
              requestSchema = compileRootTypeSchema(decl.requestType, defaultScope, ctx);
              samplePayload = {};
            }
          }
        } else {
          // No `body` specified on google.api.http: no JSON request body
          requestSchema = compileRootTypeSchema(decl.requestType, defaultScope, ctx);
          samplePayload = undefined;
        }
      } else {
        // Default ConnectRPC / gRPC-JSON POST /<pkg>.<Service>/<Method>
        requestSchema = compileRootTypeSchema(decl.requestType, defaultScope, ctx);
        samplePayload = reqMsg
          ? synthesizeMessageSampleInternal(reqMsg, ctx, new Set(), 0)
          : wellKnownTypeSample(decl.requestType) ?? {};
      }

      const scrubbedSample =
        samplePayload !== undefined ? scrubValueDeep(samplePayload, ctx.secretValues) : undefined;
      if (scrubbedSample?.redacted) ctx.redactedSecrets = true;

      const reqSchemaRes = requestSchema ? scrubSchemaDeep(requestSchema, ctx.secretValues) : undefined;
      if (reqSchemaRes?.redacted) ctx.redactedSecrets = true;
      const scrubbedReqSchema = reqSchemaRes ? (reqSchemaRes.value as JsonSchema) : undefined;
      const resSchemaRes = scrubSchemaDeep(responseSchema, ctx.secretValues);
      if (resSchemaRes.redacted) ctx.redactedSecrets = true;
      const scrubbedResSchema = resSchemaRes.value as JsonSchema;

      const idSeed =
        bIdx === 0 ? `${decl.service}-${decl.name}` : `${decl.service}-${decl.name}-binding-${bIdx + 1}`;

      rpcs.push({
        id: nextRpcId(idSeed),
        service: decl.service,
        fullService: decl.fullService,
        name: decl.name,
        requestType: decl.requestType,
        responseType: decl.responseType,
        clientStreaming: decl.clientStreaming,
        serverStreaming: decl.serverStreaming,
        method,
        path: scrubText(httpPath, ctx.secretValues).value,
        ...(bodyField ? { bodyField: scrubText(sanitizeDecodedControlText(bodyField), ctx.secretValues).value } : {}),
        ...(scrubbedReqSchema ? { requestSchema: scrubbedReqSchema } : {}),
        ...(scrubbedSample !== undefined ? { samplePayload: scrubbedSample.value } : {}),
        responseSchema: scrubbedResSchema
      });
    }
  }

  // Final pass to guarantee any secret discovered anywhere is scrubbed across warnings, baseUrl, and RPCs
  const finalWarnings = ctx.warnings.map((w) => scrubText(w, ctx.secretValues).value);
  const finalBaseUrl = ctx.baseUrl ? scrubText(ctx.baseUrl, ctx.secretValues).value : undefined;
  const finalRpcs = rpcs.map((rpc) => ({
    ...rpc,
    path: scrubText(rpc.path, ctx.secretValues).value,
    ...(rpc.bodyField
      ? { bodyField: scrubText(sanitizeDecodedControlText(rpc.bodyField), ctx.secretValues).value }
      : {}),
    ...(rpc.samplePayload !== undefined
      ? { samplePayload: scrubValueDeep(rpc.samplePayload, ctx.secretValues).value }
      : {}),
    ...(rpc.requestSchema
      ? { requestSchema: scrubSchemaDeep(rpc.requestSchema, ctx.secretValues).value as JsonSchema }
      : {}),
    ...(rpc.responseSchema
      ? { responseSchema: scrubSchemaDeep(rpc.responseSchema, ctx.secretValues).value as JsonSchema }
      : {})
  }));

  const spec: ParsedProtoSpec = {
    syntax: ctx.syntax,
    ...(ctx.packageName ? { packageName: ctx.packageName } : {}),
    ...(finalBaseUrl ? { baseUrl: finalBaseUrl } : {}),
    messages: topMessages,
    enums: topEnums,
    rpcs: finalRpcs,
    warnings: finalWarnings
  };

  return {
    spec,
    secretValues: ctx.secretValues,
    redactedSecrets: ctx.redactedSecrets
  };
}

export function parseProtoSpec(rawText: string): ParsedProtoSpec {
  return parseProtoInternal(rawText).spec;
}

function looksLikeFilePath(trimmed: string): boolean {
  if (/[\r\n{};]/.test(trimmed)) return false;
  const ext = path.extname(trimmed).toLowerCase();
  if (ext === ".proto") return true;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (!trimmed.includes(" ") && (trimmed.includes("/") || trimmed.includes("\\"))) return true;
  if (!trimmed.includes(" ") && !trimmed.includes("=")) return true;
  return false;
}

function uniqueInvariantId(seed: string, used: Set<string>): string {
  let id = slugify(seed, "proto");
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
      name: "proto",
      domains: ["api"],
      sources: [{ id: "src-1", kind: "proto", ref: "inline", meta: {} }]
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
      `Proto ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

export async function ingestProto(options: IngestOptions = {}, _deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.source !== "string" || !options.source.trim()) {
    throw new VibecodeError(
      "TARGET_MISSING",
      "Protobuf ingestor requires --source <schema.proto|inline>.",
      { fallbackHint: "Pass a path to a .proto file or inline proto2/proto3 schema text." }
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
        throw new VibecodeError("CONTRACT_INVALID", `Failed to inspect protobuf source: ${errorMessage(err)}`, {
          fallbackHint: "Verify file permissions and path."
        });
      }
      if (!stat.isFile()) {
        const safePath = scrubText(trimmedSource, new Set()).value;
        throw new VibecodeError("CONTRACT_INVALID", `Protobuf source path is a directory or non-file: ${safePath}`, {
          fallbackHint: "Point --source to a .proto file, not a directory."
        });
      }
      if (stat.size === 0) {
        const safePath = scrubText(trimmedSource, new Set()).value;
        throw new VibecodeError("CONTRACT_INVALID", `Protobuf source file is empty: ${safePath}`, {
          fallbackHint: "Provide a non-empty proto2 or proto3 schema file."
        });
      }
      if (stat.size > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Protobuf source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
          { fallbackHint: "Reduce the .proto file size below 2 MiB." }
        );
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(candidatePath);
      } catch (err: unknown) {
        throw new VibecodeError("CONTRACT_INVALID", `Failed to read protobuf source file: ${errorMessage(err)}`, {
          fallbackHint: "Ensure the .proto file is readable."
        });
      }
      if (buf.length > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Protobuf source file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
          { fallbackHint: "Reduce the .proto file size below 2 MiB." }
        );
      }
      if (buf.includes(0)) {
        throw new VibecodeError("CONTRACT_INVALID", "Protobuf source file contains NUL bytes.", {
          fallbackHint: "Provide a UTF-8 text .proto file."
        });
      }
      rawText = buf.toString("utf8");
      isFileSource = true;
    } else if (looksLikeFilePath(trimmedSource)) {
      const safePath = scrubText(trimmedSource, new Set()).value;
      throw new VibecodeError("TARGET_MISSING", `Protobuf source file not found: ${safePath}`, {
        fallbackHint: "Verify the .proto file path exists or pass inline protobuf schema text."
      });
    }
  }

  if (!isFileSource) {
    if (Buffer.byteLength(rawSource, "utf8") > MAX_SOURCE_BYTES) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Inline protobuf payload exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
        { fallbackHint: "Reduce the protobuf schema size below 2 MiB." }
      );
    }
    rawText = rawSource;
  }

  const parsedResult = parseProtoInternal(rawText);
  const { spec, secretValues } = parsedResult;
  let redactedSecrets = parsedResult.redactedSecrets;

  const warnings: Diagnostic[] = spec.warnings.map((message) => ({
    code: "BRIDGE_FORMAT_WARNING",
    message
  }));

  const unaryRpcs = spec.rpcs.filter((rpc) => !rpc.clientStreaming && !rpc.serverStreaming);
  const skippedStreamingCount = spec.rpcs.length - unaryRpcs.length;

  if (unaryRpcs.length === 0) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Protobuf specification contains only streaming RPCs; no unary HTTP invariants can be compiled.",
      {
        fallbackHint:
          "Define at least one unary RPC (without 'stream' on request or response) for HTTP/gRPC-JSON verification."
      }
    );
  }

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
        message: "Invalid protobuf baseUrl provided; falling back to spec default_host or path-only invariants."
      });
    }
  }

  // Sanitize global option headers
  const globalSafeHeaders: Record<string, string> = {};
  if (isObject(options.headers)) {
    const headerWarnings: string[] = [];
    for (const [rawKey, rawVal] of Object.entries(options.headers)) {
      if (rawVal === undefined || rawVal === null) continue;
      const beforeSecrets = secretValues.size;
      const clean = sanitizeHeaderEntry(rawKey, String(rawVal), secretValues, headerWarnings);
      if (secretValues.size > beforeSecrets) redactedSecrets = true;
      if (clean) {
        if (clean.redacted) redactedSecrets = true;
        setHeaderCaseInsensitive(globalSafeHeaders, clean.name, clean.value);
      } else {
        const cleanName = rawKey.split(/[\r\n]/)[0]?.replace(CONTROL_CHAR_GLOBAL_RE, "").trim() ?? "";
        if (isProtoSensitiveHeader(cleanName) || SENSITIVE_HEADER_VALUE_RE.test(String(rawVal))) {
          redactedSecrets = true;
        }
      }
    }
    for (const msg of headerWarnings) {
      warnings.push({ code: "BRIDGE_FORMAT_WARNING", message: scrubText(msg, secretValues).value });
    }
  }

  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];

  for (const rpc of unaryRpcs) {
    const mergedHeaders = redactHeaders(mergeHeaders({}, globalSafeHeaders), "strip");
    deleteHeaderCaseInsensitive(mergedHeaders, "host");

    const finalHeaders: Record<string, string> = {};
    for (const [hk, hv] of Object.entries(mergedHeaders)) {
      if (isUnsafeKey(hk) || isProtoSensitiveHeader(hk) || SENSITIVE_HEADER_VALUE_RE.test(hv)) {
        redactedSecrets = true;
        recordSecretValue(secretValues, hv);
        continue;
      }
      const scrubbedVal = scrubText(hv.replace(CONTROL_CHAR_GLOBAL_RE, "").trim(), secretValues);
      if (scrubbedVal.redacted) redactedSecrets = true;
      finalHeaders[hk] = scrubbedVal.value;
    }

    const bodyValue =
      rpc.samplePayload !== undefined ? scrubValueDeep(rpc.samplePayload, secretValues).value : undefined;

    if (bodyValue !== undefined && !hasHeaderCaseInsensitive(finalHeaders, "content-type")) {
      finalHeaders["content-type"] = "application/json";
    }

    const resSchemaRes = rpc.responseSchema
      ? scrubSchemaDeep(rpc.responseSchema, secretValues)
      : undefined;
    if (resSchemaRes?.redacted) redactedSecrets = true;
    const responseSchemaValue = resSchemaRes ? (resSchemaRes.value as JsonSchema) : undefined;

    const safePath = scrubText(rpc.path, secretValues).value;
    const input: InvariantInput = {
      method: rpc.method,
      path: safePath,
      ...(Object.keys(finalHeaders).length > 0 ? { headers: finalHeaders } : {}),
      ...(bodyValue !== undefined ? { body: bodyValue } : {})
    };

    const expected: InvariantExpected = {
      status: 200,
      ...(responseSchemaValue ? { jsonSchema: responseSchemaValue } : {})
    };

    const description = scrubText(
      `Proto RPC ${rpc.fullService}/${rpc.name} (${rpc.method} ${safePath})`,
      secretValues
    ).value;

    const tags = ["api", "proto", "grpc", rpc.method.toLowerCase()];

    invariants.push({
      id: uniqueInvariantId(`inv-proto-${rpc.id}`, usedIds),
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

  const safeRef = scrubText(
    isFileSource ? trimmedSource : safeBaseUrl || "inline",
    secretValues
  ).value;

  const finalWarnings: Diagnostic[] = warnings.map((w) => ({
    ...w,
    message: scrubText(w.message, secretValues).value
  }));

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "proto",
        ref: safeRef,
        meta: {
          syntax: spec.syntax,
          ...(spec.packageName ? { packageName: spec.packageName } : {}),
          ...(safeBaseUrl ? { baseUrl: scrubText(safeBaseUrl, secretValues).value } : {}),
          rpcCount: unaryRpcs.length,
          ...(skippedStreamingCount > 0 ? { skippedStreamingCount } : {}),
          ...(redactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings: finalWarnings
  };
}
