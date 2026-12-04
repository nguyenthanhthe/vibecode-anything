import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { splitCommand } from "./exec.js";
import { isSensitiveHeader, isSensitiveQueryParam } from "../ingestors/trace.js";
import type {
  ContractV02,
  Invariant,
  JsonPathAssertion,
  JsonSchema,
  Viewport,
  WebDomAssertion,
  WebFlowStep,
  WebInteractiveLandmark,
  WebLandmark,
  WebNetworkExpectation
} from "./types.js";

export type DocsExportFormat = "markdown" | "html" | "llms-txt";

export interface ExportDocsOptions {
  format?: DocsExportFormat;
  title?: string;
  baseUrl?: string;
  strict?: boolean;
  includeSkippedComments?: boolean;
}

export interface ExportDocsResult {
  format: DocsExportFormat;
  content: string;
  fileExtension: string;
  documentedCount: number;
  httpCount: number;
  cliCount: number;
  webCount: number;
  skippedInvariants: Array<{ id: string; reason: string }>;
  warnings: string[];
  outPath?: string;
}

const VALID_FORMATS = new Set<string>(["markdown", "html", "llms-txt"]);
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
const WEB_INVARIANT_TYPES = new Set<string>(["web_route", "web_flow", "web_network"]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const MAX_SCHEMA_DEPTH = 12;
const MAX_BODY_DEPTH = 12;
const MAX_SCHEMA_PROPERTIES = 128;
const MAX_SCHEMA_FIELDS_TABLE = 128;
const MAX_ENUM_VALUES = 64;
const MAX_TUPLE_ITEMS = 32;
const MAX_CLI_ARGS = 64;
const MAX_WEB_STEPS = 64;
const MAX_PRETTY_WARNINGS = 10;

const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SAFE_PATH_PARAM_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

const SENSITIVE_HEADER_RE =
  /(?:authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|session[_-]?token|csrf|xsrf|secret|token|passwd|password|passphrase|credential|bearer|hmac|signature|signing[_-]?key|private[_-]?key)/i;

const SENSITIVE_QUERY_RE =
  /(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|passphrase|jwt|session[_-]?id|session|private[_-]?key|authorization|cookie|csrf|xsrf|credential|credentials|bearer|hmac|webhook[-_]?secret|(?:^|[_-])(?:auth|sig|signature)(?:$|[_-]))/i;

// Matches common secret fields and env/config secret keys without false-positiving on words like `author`.
const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|session[_-]?id|jwt|credentials?|bearer|csrf|xsrf|hmac|signature|auth(?:orization|entication|[_-]?(?:token|header|key|secret|code|pass))|(?:^|[_-])auth(?:$|[_-]))/i;

const SENSITIVE_CLI_FLAG_RE =
  /^--?(?:u|U|user|proxy[-_]?user|token|api[_-]?key|apikey|password|passwd|passphrase|secret|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|session[_-]?id|csrf[_-]?token|xsrf[_-]?token|csrf|xsrf|cookie|authorization|bearer|private[_-]?key|access[_-]?key|credential|credentials|hmac|signature)(?:=.*)?$/i;

const AUTH_SCHEME_VALUE_RE = /\b(?:bearer|basic|token|digest|apikey)\s+\S+/i;
const VALID_JSON_SCHEMA_TYPES = new Set<string>([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null"
]);
const INLINE_JSON_SECRET_KV_RE =
  /(["'])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:\s*(?:(")(?:\\.|[^"\\\r\n])*"|(')(?:\\.|[^'\\\r\n])*')/g;
const VAULT_PATH_RE = /(?:~|[A-Za-z]:)?[^\s"'`<>()[\]{}]*\.vibecode-vault[^\s"'`<>()[\]{}]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/g;
// Greedy userinfo capture before the final `@` so multi-`@` passwords are fully stripped.
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'`<>]+)@/g;

// Scheme-before-header inline redaction patterns.
const INLINE_BEARER_TOKEN_RE = /\b(Bearer)\s+[^\s"'`<>]+/gi;
const INLINE_BASIC_TOKEN_RE =
  /\b(Basic)\s+(?![A-Z]?[a-z]+\b)[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SCHEME_TOKEN_RE =
  /\b(Token|ApiKey)\s+(?![A-Z]?[a-z]+\b)[A-Za-z0-9._~+/=:-]{4,}/gi;
// RFC 7616 Digest: match multi-pair `key=value` branch BEFORE single-token fallback.
const INLINE_DIGEST_TOKEN_RE =
  /\b(Digest)\s+(?:[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*")(?:\s*,\s*[A-Za-z0-9_-]+=(?:[^\s,"'`<>]+|"[^"]*"))*|(?!auth\b|mode\b|header\b)[A-Za-z0-9._~+/:-]{6,})/gi;
// Multi-pair Cookie / Set-Cookie and sensitive HTTP headers.
const INLINE_SENSITIVE_HEADER_RE =
  /\b(?:(Cookie|Set-Cookie)\s*[:=]\s*[^\s,\r\n;]+(?:\s*;\s*[A-Za-z0-9_.-]+(?:=[^\s,\r\n;]+)?)*|(Authorization|Proxy-Authorization)\s*[:=]\s*(?:[A-Za-z][A-Za-z0-9_-]*\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+)|(X-API-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Secret|X-CSRF-Token|X-XSRF-Token|CSRF-Token|XSRF-Token|X-Hub-Signature(?:-256)?|X-HMAC(?:-SHA256|-Signature)?|X-Webhook-(?:Signature|Secret))\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest|HMAC)\s+(?:\[REDACTED\]|[^\s,;]+)|\[REDACTED\]|[^\s,;]+))/gi;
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

interface SchemaFieldRow {
  path: string;
  type: string;
  required: boolean;
  constraints: string;
}

interface HttpDocItem {
  id: string;
  severity: string;
  tags: string[];
  description: string;
  method: string;
  pathname: string;
  pathParams: string[];
  queryParams: Array<[string, string]>;
  headers: Array<[string, string]>;
  expectedStatuses: number[];
  responseHeaders: Array<[string, string]>;
  requestSchema?: JsonSchema;
  requestFields: SchemaFieldRow[];
  requestExample?: unknown;
  responseSchema?: JsonSchema;
  responseFields: SchemaFieldRow[];
  responseExample?: unknown;
  bodyContains: string[];
  jsonPaths: Array<{ path: string; matcher: string }>;
  maxLatencyMs?: number;
  curlExample: string;
}

interface CliDocItem {
  id: string;
  severity: string;
  tags: string[];
  description: string;
  executable: string;
  args: string[];
  commandPreview: string;
  safeEnvKeys: string[];
  stdinPreview?: string;
  stdinSchema?: JsonSchema;
  stdinFields: SchemaFieldRow[];
  expectedExitCodes: number[];
  stdoutContains: string[];
  stdoutNotContains: string[];
  stderrContains: string[];
  stdoutSchema?: JsonSchema;
  stdoutFields: SchemaFieldRow[];
  stdoutExample?: unknown;
}

interface WebDocStep {
  action: string;
  target: string;
  detail: string;
}

interface WebDocNetwork {
  method: string;
  path: string;
  status?: number;
  contentType?: string;
  responseFields: SchemaFieldRow[];
}

interface WebDocItem {
  id: string;
  type: "web_route" | "web_flow" | "web_network";
  severity: string;
  tags: string[];
  description: string;
  route: string;
  viewport?: string;
  titleContains?: string;
  finalUrlIncludes?: string;
  landmarks: Array<{ tag: string; required: boolean; textContains?: string }>;
  interactiveLandmarks: Array<{ role: string; tag: string; name?: string }>;
  domAssertions: Array<{ selector: string; constraint: string }>;
  visibleText: string[];
  hiddenText: string[];
  steps: WebDocStep[];
  networkCalls: WebDocNetwork[];
  consoleChecks: string[];
}

interface NormalizedDocsModel {
  title: string;
  targetName: string;
  baseUrl?: string;
  strict: boolean;
  http: HttpDocItem[];
  cli: CliDocItem[];
  web: WebDocItem[];
  skippedInvariants: Array<{ id: string; reason: string }>;
  warnings: string[];
  includeSkippedComments: boolean;
}

// ============================================================================
// Core Guards & Day-1 Hardened Secret / Injection Sanitization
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

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT_PATH]");
}

function stripControlChars(raw: string): string {
  return raw
    .replace(/\0/g, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u2028\u2029\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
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
      .replace(INLINE_SENSITIVE_QUERY_RE, (match, sep: string, key: string) =>
        isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
      );
  }
}

function scrubInlineSecrets(text: string): string {
  // Scheme-before-header redaction ensures Digest/Bearer/Basic/Token/ApiKey payloads are scrubbed first.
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

function sanitizeText(raw: string): string {
  const cleaned = stripControlChars(raw);
  const noVault = redactVaultPaths(cleaned);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlInText(match));
  const noBasicAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noSensQuery = noBasicAuth.replace(
    INLINE_SENSITIVE_QUERY_RE,
    (match, sep: string, key: string) =>
      isSensitiveQueryName(key) ? `${sep}${key}=[REDACTED]` : match
  );
  return scrubInlineSecrets(noSensQuery);
}

function sanitizeSingleLineText(raw: string, maxLen = 240): string {
  const cleaned = sanitizeText(raw)
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

function sanitizeBaseUrl(raw: string): string | undefined {
  const cleaned = stripControlChars(raw).replace(/[\r\n]+/g, "").trim();
  if (!cleaned || /\.vibecode-vault/i.test(cleaned)) return undefined;
  const withoutAuth = redactVaultPaths(cleaned).replace(URL_BASIC_AUTH_RE, "$1");
  try {
    const parsed = new URL(withoutAuth);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return undefined;
  }
}

function resolveBaseUrl(contract: ContractV02, options: ExportDocsOptions): string | undefined {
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

  return undefined;
}

function escapeHtml(raw: string): string {
  return stripControlChars(String(raw))
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function escapeMarkdownCell(raw: string): string {
  return sanitizeSingleLineText(raw, 240)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "\\`")
    .replace(/!/g, "\\!")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function escapeMarkdownInline(raw: string, maxLen = 280): string {
  return sanitizeSingleLineText(raw, maxLen)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/!/g, "\\!")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/^(#{1,6}|>+)(?=\s|$)/, (prefix) => prefix.replace(/./g, (c) => `\\${c}`));
}

function markdownCodeSpan(raw: string): string {
  const text = sanitizeSingleLineText(raw, 240);
  const matches = text.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const delim = "`".repeat(maxRun + 1);
  const needsPad = text.startsWith("`") || text.endsWith("`") || text.startsWith(" ") || text.endsWith(" ");
  return needsPad ? `${delim} ${text} ${delim}` : `${delim}${text}${delim}`;
}

function markdownCodeBlock(content: string, lang: string): string {
  const safeContent = sanitizeText(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const matches = safeContent.match(/`{3,}/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 2;
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  const safeLang = lang.replace(/[^a-z0-9_-]/gi, "");
  return `${fence}${safeLang}\n${safeContent}\n${fence}`;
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
  const cleaned = stripControlChars(rawPath).replace(/[\r\n]+/g, "").trim();
  if (!cleaned) {
    return { pathname: "/", inlineQuery: [] };
  }
  // Reject javascript:/data:/vbscript: schemes in paths.
  if (/^(?:javascript|vbscript|data):/i.test(cleaned)) {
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
  for (const segment of pathname.split("/")) {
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
    const rawCleanKey = stripControlChars(rawKey).replace(/[\r\n]+/g, "").trim();
    if (!rawCleanKey || isForbiddenKey(rawCleanKey)) return;
    if (/\.vibecode-vault/i.test(rawCleanKey) || isAuthSchemeValue(rawCleanKey)) return;
    const cleanKey = sanitizeText(rawCleanKey).replace(/[\r\n]+/g, "").trim();
    if (!cleanKey || isForbiddenKey(cleanKey)) return;
    if (isSensitiveQueryName(cleanKey) || /\.vibecode-vault/i.test(cleanKey) || isAuthSchemeValue(cleanKey)) return;
    if (/\.vibecode-vault/i.test(rawVal) || isAuthSchemeValue(rawVal)) return;
    const cleanVal = sanitizeText(rawVal).replace(/[\r\n]+/g, "").trim();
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
    const cleanKey = stripControlChars(rawKey).replace(/[\r\n]+/g, "").trim();
    if (!cleanKey || !HEADER_NAME_TOKEN_RE.test(cleanKey)) continue;
    if (isSensitiveHeaderName(cleanKey) || /\.vibecode-vault/i.test(cleanKey)) continue;

    const rawVal = rawHeaders[rawKey];
    if (rawVal === undefined || rawVal === null) continue;
    const singleLineVal = stripControlChars(String(rawVal))
      .replace(/[\r\n]+/g, " ")
      .trim();
    if (!singleLineVal || singleLineVal === "[REDACTED]") continue;
    if (isAuthSchemeValue(singleLineVal) || /\.vibecode-vault/i.test(singleLineVal)) continue;

    const cleanVal = sanitizeSingleLineText(singleLineVal, 160);
    if (!cleanVal || cleanVal === "[REDACTED]") continue;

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
  seen = new Set<object>(),
  warnings?: string[]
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
          return JSON.stringify(sanitizeJsonValue(parsed, depth + 1, seen, warnings));
        }
      } catch {
        // Fall through to plain string scrubbing
      }
    }
    return sanitizeText(value);
  }
  if (depth >= MAX_BODY_DEPTH) {
    warnings?.push(`Payload nesting exceeded maximum depth (${MAX_BODY_DEPTH}); deeper nodes were truncated.`);
    return "[truncated]";
  }
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) {
    warnings?.push("Detected circular payload reference; replaced cycle with placeholder.");
    return "[circular]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, MAX_TUPLE_ITEMS).map((item) => sanitizeJsonValue(item, depth + 1, seen, warnings));
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const rawObj = value as Record<string, unknown>;
    let propCount = 0;
    for (const key of Object.keys(rawObj)) {
      if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
      if (propCount >= MAX_SCHEMA_PROPERTIES) break;
      const cleanKey = sanitizeText(key).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
      if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
      const rawVal = rawObj[key];
      if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") {
        continue;
      }
      propCount += 1;
      out[cleanKey] = sanitizeJsonValue(rawVal, depth + 1, seen, warnings);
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
      // Never retain raw examples or defaults in exported docs schemas.
      if (key === "example" || key === "examples" || key === "default") continue;

      const val = schema[key];
      if (val === undefined) continue;

      if (key === "type") {
        if (typeof val === "string") {
          const cleanType = sanitizeSingleLineText(val, 32).toLowerCase();
          if (VALID_JSON_SCHEMA_TYPES.has(cleanType)) out.type = cleanType;
        } else if (Array.isArray(val)) {
          const types = val
            .filter((t): t is string => typeof t === "string")
            .map((t) => sanitizeSingleLineText(t, 32).toLowerCase())
            .filter((t) => VALID_JSON_SCHEMA_TYPES.has(t));
          if (types.length > 0) out.type = types;
        }
      } else if (key === "nullable" && typeof val === "boolean") {
        out.nullable = val;
      } else if (key === "format" && typeof val === "string") {
        const fmt = sanitizeSingleLineText(val, 64);
        if (fmt) out.format = fmt;
      } else if (key === "description" && typeof val === "string") {
        const desc = sanitizeSingleLineText(val, 200);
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
      } else if (key === "pattern" && typeof val === "string" && val.length <= 256 && !val.includes("\0")) {
        const pat = sanitizeSingleLineText(val, 256);
        if (pat && !pat.includes("[REDACTED")) {
          out.pattern = pat;
        }
      } else if (key === "required" && Array.isArray(val)) {
        const reqs = val
          .filter(
            (item): item is string =>
              typeof item === "string" &&
              item.length > 0 &&
              !isForbiddenKey(item) &&
              !isSecretFieldName(item) &&
              !/\.vibecode-vault/i.test(item)
          )
          .map((item) => sanitizeSingleLineText(item, 80))
          .filter((item) => item.length > 0 && !isForbiddenKey(item) && !isSecretFieldName(item));
        if (reqs.length > 0) out.required = [...new Set(reqs)];
      } else if (key === "properties" && isRecord(val)) {
        const props: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const propKey of Object.keys(val)) {
          if (isForbiddenKey(propKey) || isSecretFieldName(propKey)) continue;
          if (propCount >= MAX_SCHEMA_PROPERTIES) break;
          const cleanPropKey = sanitizeText(propKey).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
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
      } else if (key === "allOf" || key === "anyOf" || key === "oneOf") {
        if (Array.isArray(val)) {
          const branches = val
            .map((item) => sanitizeSchemaNode(item, depth + 1, seen, warnings))
            .filter((item): item is JsonSchema => item !== undefined);
          if (branches.length > 0) out[key] = branches;
        }
      } else if (key === "const") {
        out.const = sanitizeJsonValue(val, depth + 1, seen, warnings);
      } else if (key === "enum" && Array.isArray(val)) {
        const cleanedEnum = val
          .slice(0, MAX_ENUM_VALUES)
          .map((item) => sanitizeJsonValue(item, depth + 1, seen, warnings))
          .filter((item) => item !== undefined);
        if (cleanedEnum.length > 0) out.enum = cleanedEnum;
      } else if ((key === "$defs" || key === "definitions") && isRecord(val)) {
        const defs: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
        for (const defKey of Object.keys(val)) {
          if (isForbiddenKey(defKey) || isSecretFieldName(defKey)) continue;
          const cleanDefKey = sanitizeText(defKey).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
          if (!cleanDefKey || isForbiddenKey(cleanDefKey) || isSecretFieldName(cleanDefKey)) {
            continue;
          }
          const defSchema = sanitizeSchemaNode(val[defKey], depth + 1, seen, warnings);
          if (defSchema) defs[cleanDefKey] = defSchema;
        }
        out[key] = defs;
      }
    }

    // Ensure `required` never references a dropped secret or forbidden property.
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
    const properties: Record<string, JsonSchema> = Object.create(null) as Record<string, JsonSchema>;
    const required: string[] = [];
    let count = 0;
    for (const key of Object.keys(obj)) {
      if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
      if (count >= MAX_SCHEMA_PROPERTIES) break;
      const cleanKey = sanitizeText(key).replace(/[\r\n\0\u2028\u2029]+/g, "").trim();
      if (!cleanKey || isForbiddenKey(cleanKey) || isSecretFieldName(cleanKey)) continue;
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

function describeSchemaType(schema: JsonSchema, rootSchema?: JsonSchema, depth = 0): string {
  if (depth >= MAX_SCHEMA_DEPTH) return "any";
  if (typeof schema.$ref === "string") {
    const refName = schema.$ref.split("/").pop() ?? "ref";
    const resolved = resolveLocalRef(rootSchema, schema.$ref);
    if (resolved) {
      const inner = describeSchemaType(resolved, rootSchema, depth + 1);
      return inner && inner !== "any" ? `${refName} (${inner})` : refName;
    }
    return refName;
  }
  if (Array.isArray(schema.type)) {
    return schema.type.join(" | ");
  }
  if (schema.type === "array") {
    if (isRecord(schema.items)) {
      return `${describeSchemaType(schema.items as JsonSchema, rootSchema, depth + 1)}[]`;
    }
    return "array";
  }
  if (typeof schema.type === "string" && schema.type) {
    return schema.nullable ? `${schema.type} | null` : schema.type;
  }
  if (isRecord(schema.properties)) return "object";
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf
      .slice(0, 4)
      .map((s) => describeSchemaType(s, rootSchema, depth + 1))
      .join(" | ");
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf
      .slice(0, 4)
      .map((s) => describeSchemaType(s, rootSchema, depth + 1))
      .join(" | ");
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf
      .slice(0, 4)
      .map((s) => describeSchemaType(s, rootSchema, depth + 1))
      .join(" & ");
  }
  if (schema.const !== undefined) return `const`;
  if (Array.isArray(schema.enum)) return `enum`;
  return "any";
}

function formatSchemaConstraints(schema: JsonSchema, strict: boolean): string {
  const parts: string[] = [];
  if (typeof schema.format === "string" && schema.format) parts.push(`format: ${schema.format}`);
  if (schema.minimum !== undefined) parts.push(`min: ${schema.minimum}`);
  if (schema.maximum !== undefined) parts.push(`max: ${schema.maximum}`);
  if (schema.minLength !== undefined) parts.push(`minLen: ${schema.minLength}`);
  if (schema.maxLength !== undefined) parts.push(`maxLen: ${schema.maxLength}`);
  if (schema.minItems !== undefined) parts.push(`minItems: ${schema.minItems}`);
  if (schema.maxItems !== undefined) parts.push(`maxItems: ${schema.maxItems}`);
  if (schema.uniqueItems === true) parts.push("uniqueItems");
  if (typeof schema.pattern === "string" && schema.pattern) parts.push(`pattern: /${schema.pattern}/`);
  if (schema.const !== undefined) parts.push(`const: ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const shown = schema.enum.slice(0, 6).map((v) => JSON.stringify(v)).join(", ");
    parts.push(`enum: [${shown}${schema.enum.length > 6 ? ", ..." : ""}]`);
  }
  if (schema.additionalProperties === false || (strict && (schema.type === "object" || isRecord(schema.properties)))) {
    parts.push("no extra keys");
  }
  if (typeof schema.description === "string" && schema.description) {
    parts.push(schema.description);
  }
  return parts.join("; ");
}

function flattenSchemaFields(
  schema: JsonSchema | undefined,
  strict: boolean,
  rootSchema?: JsonSchema,
  prefix = "",
  depth = 0,
  visited = new Set<object>(),
  out: SchemaFieldRow[] = []
): SchemaFieldRow[] {
  if (!schema || depth >= MAX_SCHEMA_DEPTH || out.length >= MAX_SCHEMA_FIELDS_TABLE) {
    return out;
  }
  if (visited.has(schema)) return out;
  visited.add(schema);

  const root = rootSchema ?? schema;
  try {
    let target = schema;
    if (typeof schema.$ref === "string") {
      const resolved = resolveLocalRef(root, schema.$ref);
      if (!resolved) {
        if (prefix) {
          out.push({
            path: prefix,
            type: describeSchemaType(schema, root, depth),
            required: false,
            constraints: formatSchemaConstraints(schema, strict)
          });
        }
        return out;
      }
      target = resolved;
    }

    if (isRecord(target.properties)) {
      const reqSet = new Set<string>(Array.isArray(target.required) ? target.required : []);
      for (const propKey of Object.keys(target.properties)) {
        if (out.length >= MAX_SCHEMA_FIELDS_TABLE) break;
        if (isForbiddenKey(propKey) || isSecretFieldName(propKey)) continue;
        const propSchema = target.properties[propKey];
        if (!isRecord(propSchema)) continue;
        const fieldPath = prefix ? `${prefix}.${propKey}` : propKey;
        out.push({
          path: fieldPath,
          type: describeSchemaType(propSchema, root, depth + 1),
          required: reqSet.has(propKey),
          constraints: formatSchemaConstraints(propSchema, strict)
        });

        const resolvedChild =
          typeof propSchema.$ref === "string"
            ? resolveLocalRef(root, propSchema.$ref)
            : propSchema;
        if (resolvedChild && isRecord(resolvedChild.properties)) {
          flattenSchemaFields(resolvedChild, strict, root, fieldPath, depth + 1, visited, out);
        } else if (
          resolvedChild &&
          resolvedChild.type === "array" &&
          isRecord(resolvedChild.items)
        ) {
          flattenSchemaFields(
            resolvedChild.items as JsonSchema,
            strict,
            root,
            `${fieldPath}[]`,
            depth + 1,
            visited,
            out
          );
        }
      }
      return out;
    }

    if (target.type === "array" && isRecord(target.items)) {
      const itemPath = prefix ? `${prefix}[]` : "[]";
      if (!prefix) {
        out.push({
          path: "[]",
          type: describeSchemaType(target.items as JsonSchema, root, depth + 1),
          required: true,
          constraints: formatSchemaConstraints(target, strict)
        });
      }
      flattenSchemaFields(target.items as JsonSchema, strict, root, itemPath, depth + 1, visited, out);
      return out;
    }

    if (Array.isArray(target.allOf)) {
      for (const branch of target.allOf) {
        flattenSchemaFields(branch, strict, root, prefix, depth + 1, visited, out);
      }
      return out;
    }

    if (!prefix && (target.type || target.enum || target.const !== undefined)) {
      out.push({
        path: "(root)",
        type: describeSchemaType(target, root, depth),
        required: true,
        constraints: formatSchemaConstraints(target, strict)
      });
    }

    return out;
  } finally {
    visited.delete(schema);
  }
}

function parseJsonBody(rawBody: unknown): { parsed?: unknown; isJson: boolean } {
  if (rawBody === undefined || rawBody === null) return { isJson: false };
  if (typeof rawBody === "string") {
    const trimmed = rawBody.trim();
    if (!trimmed) return { isJson: false };
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return { parsed: JSON.parse(trimmed), isJson: true };
      } catch {
        return { parsed: rawBody, isJson: false };
      }
    }
    return { parsed: rawBody, isJson: false };
  }
  if (typeof rawBody === "object") {
    return { parsed: rawBody, isJson: true };
  }
  return { parsed: rawBody, isJson: false };
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function buildCurlExample(
  baseUrl: string | undefined,
  method: string,
  pathname: string,
  queryParams: ReadonlyArray<[string, string]>,
  headers: ReadonlyArray<[string, string]>,
  requestExample: unknown
): string {
  const origin = baseUrl ?? "https://api.example.com";
  const qs =
    queryParams.length > 0
      ? `?${new URLSearchParams(queryParams as Array<[string, string]>).toString()}`
      : "";
  const url = `${origin}${pathname}${qs}`;
  const lines: string[] = [`curl -X ${method} ${shellQuote(url)}`];
  for (const [k, v] of headers) {
    lines.push(`  -H ${shellQuote(`${k}: ${v}`)}`);
  }
  if (requestExample !== undefined) {
    const hasContentType = headers.some(([k]) => k.toLowerCase() === "content-type");
    if (!hasContentType && typeof requestExample === "object" && requestExample !== null) {
      lines.push(`  -H 'Content-Type: application/json'`);
    }
    const serialized =
      typeof requestExample === "string"
        ? requestExample
        : JSON.stringify(requestExample);
    if (serialized) {
      lines.push(`  -d ${shellQuote(serialized)}`);
    }
  }
  return lines.join(" \\\n");
}

// ============================================================================
// Invariant Normalizers (HTTP, CLI, Web)
// ============================================================================

function normalizeHttpInvariant(
  inv: Invariant,
  invId: string,
  baseUrl: string | undefined,
  strict: boolean,
  warnings: string[]
): HttpDocItem | null {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};

  const methodRaw =
    typeof input.method === "string" && stripControlChars(input.method).trim()
      ? stripControlChars(input.method).trim().toUpperCase()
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
  const queryParams = sanitizeQueryEntries(inlineQuery, input.query);
  const headers = sanitizeHeaders(input.headers);
  const expectedStatuses = extractExpectedStatuses(expected.status);
  const responseHeaders = sanitizeHeaders(expected.headers);

  let requestSchema: JsonSchema | undefined;
  let requestExample: unknown;
  if (BODY_HTTP_METHODS.has(methodRaw) && input.body !== undefined && input.body !== null) {
    const { parsed, isJson } = parseJsonBody(input.body);
    if (isJson && parsed !== undefined) {
      const sanitizedBody = sanitizeJsonValue(parsed, 0, new Set<object>(), warnings);
      requestExample = sanitizedBody;
      requestSchema = sanitizeSchemaNode(
        inferSchemaFromValue(sanitizedBody),
        0,
        new Set<object>(),
        warnings
      );
    } else if (typeof parsed === "string" && parsed.trim()) {
      const cleanStr = sanitizeText(parsed);
      requestExample = cleanStr;
      requestSchema = { type: "string" };
    }
  }
  if (isRecord(input.jsonSchema)) {
    requestSchema = sanitizeSchemaNode(input.jsonSchema, 0, new Set<object>(), warnings) ?? requestSchema;
  }

  let responseSchema: JsonSchema | undefined;
  let responseExample: unknown;
  if (isRecord(expected.jsonSchema)) {
    responseSchema = sanitizeSchemaNode(expected.jsonSchema, 0, new Set<object>(), warnings);
  }
  if (expected.jsonSubset !== undefined && expected.jsonSubset !== null) {
    const sanitizedSubset = sanitizeJsonValue(expected.jsonSubset, 0, new Set<object>(), warnings);
    responseExample = sanitizedSubset;
    if (!responseSchema) {
      responseSchema = sanitizeSchemaNode(
        inferSchemaFromValue(sanitizedSubset),
        0,
        new Set<object>(),
        warnings
      );
    }
  }

  const bodyContains: string[] = [];
  if (typeof expected.bodyContains === "string" && expected.bodyContains.trim()) {
    bodyContains.push(sanitizeSingleLineText(expected.bodyContains, 160));
  } else if (Array.isArray(expected.bodyContains)) {
    for (const item of expected.bodyContains.slice(0, 12)) {
      if (typeof item === "string" && item.trim()) {
        bodyContains.push(sanitizeSingleLineText(item, 160));
      }
    }
  }

  const jsonPaths: Array<{ path: string; matcher: string }> = [];
  if (Array.isArray(expected.jsonPaths)) {
    for (const jp of expected.jsonPaths.slice(0, 24)) {
      if (!isRecord(jp) || typeof jp.path !== "string") continue;
      const cleanPath = sanitizeSingleLineText(jp.path, 120);
      if (!cleanPath || isSecretFieldName(cleanPath)) continue;
      const typed = jp as unknown as JsonPathAssertion;
      let matcher = "exists";
      if (typed.equals !== undefined) {
        matcher = `equals ${JSON.stringify(sanitizeJsonValue(typed.equals, 0, new Set<object>(), warnings))}`;
      } else if (typeof typed.matches === "string") {
        matcher = `matches /${sanitizeSingleLineText(typed.matches, 80)}/`;
      }
      jsonPaths.push({ path: cleanPath, matcher });
    }
  }

  const maxLatencyMs =
    typeof expected.maxLatencyMs === "number" &&
    Number.isFinite(expected.maxLatencyMs) &&
    expected.maxLatencyMs > 0
      ? expected.maxLatencyMs
      : undefined;

  const description =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description, 200)
      : `${methodRaw} ${pathname}`;

  const tags = Array.isArray(inv.tags)
    ? inv.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => sanitizeSingleLineText(t, 40))
        .filter(Boolean)
    : [];

  const requestFields = flattenSchemaFields(requestSchema, strict);
  const responseFields = flattenSchemaFields(responseSchema, strict);
  const curlExample = buildCurlExample(
    baseUrl,
    methodRaw,
    pathname,
    queryParams,
    headers,
    requestExample
  );

  return {
    id: invId,
    severity: inv.severity === "soft" ? "soft" : "hard",
    tags,
    description,
    method: methodRaw,
    pathname,
    pathParams,
    queryParams,
    headers,
    expectedStatuses,
    responseHeaders,
    ...(requestSchema ? { requestSchema } : {}),
    requestFields,
    ...(requestExample !== undefined ? { requestExample } : {}),
    ...(responseSchema ? { responseSchema } : {}),
    responseFields,
    ...(responseExample !== undefined ? { responseExample } : {}),
    bodyContains,
    jsonPaths,
    ...(maxLatencyMs !== undefined ? { maxLatencyMs } : {}),
    curlExample
  };
}

function isSensitiveCliValue(raw: string): boolean {
  if (/\.vibecode-vault/i.test(raw) || isAuthSchemeValue(raw)) return true;
  const kvMatch = raw.match(/^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*[:=]/);
  if (
    kvMatch &&
    kvMatch[1] &&
    (isSensitiveHeaderName(kvMatch[1]) ||
      isSensitiveQueryName(kvMatch[1]) ||
      isSecretFieldName(kvMatch[1]))
  ) {
    return true;
  }
  return false;
}

function sanitizeCliArgList(rawArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const raw = rawArgs[i];
    if (typeof raw !== "string") continue;
    const noControl = stripControlChars(raw).replace(/[\r\n]+/g, "");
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
    const headerEqMatch = noControl.match(/^(?:--header|-H)=(.+)$/);
    if (headerEqMatch && headerEqMatch[1] !== undefined && isSensitiveCliValue(headerEqMatch[1])) {
      continue;
    }
    if ((noControl === "-H" || noControl === "--header") && i + 1 < rawArgs.length) {
      const nextRaw = stripControlChars(String(rawArgs[i + 1] ?? "")).replace(/[\r\n]+/g, "");
      if (isSensitiveCliValue(nextRaw)) {
        i += 1;
        continue;
      }
    }
    const sanitized = sanitizeText(noControl);
    if (!sanitized || isSensitiveCliValue(sanitized)) continue;
    out.push(sanitized);
    if (out.length >= MAX_CLI_ARGS) break;
  }
  return out;
}

function resolveCliCommandTokens(inv: Invariant, contract: ContractV02): string[] {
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

  const targetName =
    isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()
      ? sanitizeSingleLineText(contract.target.name, 48).toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
      : "cli";
  return [targetName || "cli"];
}

function normalizeCliInvariant(
  inv: Invariant,
  invId: string,
  contract: ContractV02,
  strict: boolean,
  warnings: string[]
): CliDocItem {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};

  const cmdTokens = resolveCliCommandTokens(inv, contract);
  const rawExec = stripControlChars(cmdTokens[0] ?? "cli").replace(/[\r\n]+/g, "").trim();
  const executable =
    !rawExec || /\.vibecode-vault/i.test(rawExec) || isAuthSchemeValue(rawExec)
      ? "cli"
      : sanitizeSingleLineText(rawExec, 80);

  const sourceArgs = sanitizeCliArgList(cmdTokens.slice(1));
  const rawInvArgs = Array.isArray(input.args)
    ? input.args.filter((a): a is string => typeof a === "string")
    : [];
  const args = [...sourceArgs, ...sanitizeCliArgList(rawInvArgs)].slice(0, MAX_CLI_ARGS);
  const commandPreview = [executable, ...args.map(shellQuote)].join(" ");

  const safeEnvKeys: string[] = [];
  if (isRecord(input.env)) {
    for (const key of Object.keys(input.env)) {
      if (isForbiddenKey(key) || isSecretFieldName(key)) continue;
      const cleanKey = sanitizeSingleLineText(key, 64);
      if (cleanKey && !isSecretFieldName(cleanKey)) {
        safeEnvKeys.push(cleanKey);
      }
    }
  }

  let stdinPreview: string | undefined;
  let stdinSchema: JsonSchema | undefined;
  if (typeof input.stdin === "string" && input.stdin.trim()) {
    const { parsed, isJson } = parseJsonBody(input.stdin);
    if (isJson && parsed !== undefined) {
      const cleanJson = sanitizeJsonValue(parsed, 0, new Set<object>(), warnings);
      stdinPreview = JSON.stringify(cleanJson, null, 2);
      stdinSchema = sanitizeSchemaNode(
        inferSchemaFromValue(cleanJson),
        0,
        new Set<object>(),
        warnings
      );
    } else {
      stdinPreview = sanitizeSingleLineText(input.stdin, 200);
    }
  }

  const expectedExitCodes = extractExpectedExitCodes(expected.exitCode);
  const stdoutContains = Array.isArray(expected.stdoutContains)
    ? expected.stdoutContains
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .slice(0, 12)
        .map((s) => sanitizeSingleLineText(s, 160))
    : [];
  const stdoutNotContains = Array.isArray(expected.stdoutNotContains)
    ? expected.stdoutNotContains
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .slice(0, 12)
        .map((s) => sanitizeSingleLineText(s, 160))
    : [];
  const stderrContains = Array.isArray(expected.stderrContains)
    ? expected.stderrContains
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .slice(0, 12)
        .map((s) => sanitizeSingleLineText(s, 160))
    : [];

  let stdoutSchema: JsonSchema | undefined;
  let stdoutExample: unknown;
  if (isRecord(expected.jsonSchema)) {
    stdoutSchema = sanitizeSchemaNode(expected.jsonSchema, 0, new Set<object>(), warnings);
  }
  if (expected.jsonSubset !== undefined && expected.jsonSubset !== null) {
    const cleanSubset = sanitizeJsonValue(expected.jsonSubset, 0, new Set<object>(), warnings);
    stdoutExample = cleanSubset;
    if (!stdoutSchema) {
      stdoutSchema = sanitizeSchemaNode(
        inferSchemaFromValue(cleanSubset),
        0,
        new Set<object>(),
        warnings
      );
    }
  }

  const description =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description, 200)
      : `Run ${executable}`;
  const tags = Array.isArray(inv.tags)
    ? inv.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => sanitizeSingleLineText(t, 40))
        .filter(Boolean)
    : [];

  return {
    id: invId,
    severity: inv.severity === "soft" ? "soft" : "hard",
    tags,
    description,
    executable,
    args,
    commandPreview,
    safeEnvKeys,
    ...(stdinPreview ? { stdinPreview } : {}),
    ...(stdinSchema ? { stdinSchema } : {}),
    stdinFields: flattenSchemaFields(stdinSchema, strict),
    expectedExitCodes,
    stdoutContains,
    stdoutNotContains,
    stderrContains,
    ...(stdoutSchema ? { stdoutSchema } : {}),
    stdoutFields: flattenSchemaFields(stdoutSchema, strict),
    ...(stdoutExample !== undefined ? { stdoutExample } : {})
  };
}

function formatViewport(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const vp = raw as unknown as Viewport;
  if (
    typeof vp.width === "number" &&
    Number.isFinite(vp.width) &&
    vp.width > 0 &&
    typeof vp.height === "number" &&
    Number.isFinite(vp.height) &&
    vp.height > 0
  ) {
    return `${Math.round(vp.width)}x${Math.round(vp.height)}`;
  }
  return undefined;
}

function sanitizeWebStep(step: WebFlowStep): WebDocStep {
  const action =
    typeof step.action === "string" && step.action.trim()
      ? sanitizeSingleLineText(step.action, 48)
      : "step";
  const rawTarget =
    typeof step.selector === "string"
      ? step.selector
      : typeof step.path === "string"
        ? parsePathAndInlineQuery(step.path).pathname
        : typeof step.url === "string"
          ? parsePathAndInlineQuery(step.url).pathname
          : "";
  const target = sanitizeSingleLineText(rawTarget, 120);

  const isSecretTarget = isSecretFieldName(target);
  let detail = "";
  if (typeof step.key === "string" && step.key.trim()) {
    detail = `key: ${sanitizeSingleLineText(step.key, 32)}`;
  } else if (step.value !== undefined && step.value !== null) {
    detail = isSecretTarget
      ? "value: [REDACTED]"
      : `value: ${sanitizeSingleLineText(String(step.value), 120)}`;
  } else if (typeof step.text === "string" && step.text.trim()) {
    detail = isSecretTarget
      ? "text: [REDACTED]"
      : `text: ${sanitizeSingleLineText(step.text, 120)}`;
  } else if (typeof step.waitUntil === "string" && step.waitUntil.trim()) {
    detail = `waitUntil: ${sanitizeSingleLineText(step.waitUntil, 32)}`;
  }

  return { action, target, detail };
}

function normalizeWebInvariant(
  inv: Invariant,
  invId: string,
  strict: boolean,
  warnings: string[]
): WebDocItem {
  const input = isRecord(inv.input) ? inv.input : {};
  const expected = isRecord(inv.expected) ? inv.expected : {};
  const rawRoute =
    typeof input.path === "string"
      ? input.path
      : typeof input.urlPath === "string"
        ? input.urlPath
        : typeof input.startPath === "string"
          ? input.startPath
          : typeof input.triggerPath === "string"
            ? input.triggerPath
            : "/";
  const route = parsePathAndInlineQuery(rawRoute).pathname;
  const viewport = formatViewport(input.viewport);

  const landmarks: WebDocItem["landmarks"] = [];
  if (Array.isArray(expected.landmarks)) {
    for (const item of expected.landmarks.slice(0, 32)) {
      if (!isRecord(item)) continue;
      const lm = item as unknown as WebLandmark;
      if (typeof lm.tag !== "string" || !lm.tag.trim()) continue;
      landmarks.push({
        tag: sanitizeSingleLineText(lm.tag, 40),
        required: lm.required !== false,
        ...(typeof lm.textContains === "string" && lm.textContains.trim()
          ? { textContains: sanitizeSingleLineText(lm.textContains, 120) }
          : {})
      });
    }
  }

  const interactiveLandmarks: WebDocItem["interactiveLandmarks"] = [];
  if (Array.isArray(expected.interactiveLandmarks)) {
    for (const item of expected.interactiveLandmarks.slice(0, 32)) {
      if (!isRecord(item)) continue;
      const lm = item as unknown as WebInteractiveLandmark;
      if (typeof lm.role !== "string" || typeof lm.tag !== "string") continue;
      interactiveLandmarks.push({
        role: sanitizeSingleLineText(lm.role, 40),
        tag: sanitizeSingleLineText(lm.tag, 40),
        ...(typeof lm.name === "string" && lm.name.trim()
          ? { name: sanitizeSingleLineText(lm.name, 100) }
          : {})
      });
    }
  }

  const domAssertions: WebDocItem["domAssertions"] = [];
  if (Array.isArray(expected.domAssertions)) {
    for (const item of expected.domAssertions.slice(0, 32)) {
      if (!isRecord(item)) continue;
      const da = item as unknown as WebDomAssertion;
      if (typeof da.selector !== "string" || !da.selector.trim()) continue;
      const parts: string[] = [];
      if (typeof da.count === "number" && Number.isInteger(da.count)) parts.push(`count = ${da.count}`);
      if (typeof da.minCount === "number" && Number.isInteger(da.minCount)) parts.push(`minCount >= ${da.minCount}`);
      domAssertions.push({
        selector: sanitizeSingleLineText(da.selector, 120),
        constraint: parts.join(", ") || "present"
      });
    }
  }

  const visibleText = Array.isArray(expected.visibleText)
    ? expected.visibleText
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .slice(0, 20)
        .map((s) => sanitizeSingleLineText(s, 140))
    : [];
  const hiddenText = Array.isArray(expected.hiddenText)
    ? expected.hiddenText
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .slice(0, 20)
        .map((s) => sanitizeSingleLineText(s, 140))
    : [];

  const steps: WebDocStep[] = [];
  if (Array.isArray(input.steps)) {
    for (const rawStep of input.steps.slice(0, MAX_WEB_STEPS)) {
      if (!isRecord(rawStep)) continue;
      steps.push(sanitizeWebStep(rawStep as WebFlowStep));
    }
  }

  const networkCalls: WebDocNetwork[] = [];
  if (Array.isArray(expected.networkCalls)) {
    for (const rawNet of expected.networkCalls.slice(0, 32)) {
      if (!isRecord(rawNet)) continue;
      const net = rawNet as WebNetworkExpectation;
      const method =
        typeof net.method === "string" && net.method.trim()
          ? sanitizeSingleLineText(net.method, 16).toUpperCase()
          : "GET";
      const netPath =
        typeof net.path === "string"
          ? parsePathAndInlineQuery(net.path).pathname
          : typeof net.pathPattern === "string"
            ? sanitizeSingleLineText(net.pathPattern, 160)
            : "/";
      const netSchema = isRecord(net.jsonSchema)
        ? sanitizeSchemaNode(net.jsonSchema, 0, new Set<object>(), warnings)
        : undefined;
      networkCalls.push({
        method,
        path: netPath,
        ...(typeof net.status === "number" && Number.isInteger(net.status) ? { status: net.status } : {}),
        ...(typeof net.contentType === "string" && net.contentType.trim()
          ? { contentType: sanitizeSingleLineText(net.contentType, 80) }
          : {}),
        responseFields: flattenSchemaFields(netSchema, strict)
      });
    }
  }

  const consoleChecks: string[] = [];
  if (expected.noConsoleErrors === true) consoleChecks.push("No console errors");
  if (expected.noUncaughtExceptions === true) consoleChecks.push("No uncaught exceptions");
  if (expected.noPageErrors === true) consoleChecks.push("No page errors");
  if (expected.noServerErrors === true) consoleChecks.push("No 5xx server errors");

  const description =
    typeof inv.description === "string" && inv.description.trim()
      ? sanitizeSingleLineText(inv.description, 200)
      : `${inv.type} ${route}`;
  const tags = Array.isArray(inv.tags)
    ? inv.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => sanitizeSingleLineText(t, 40))
        .filter(Boolean)
    : [];

  return {
    id: invId,
    type: inv.type as "web_route" | "web_flow" | "web_network",
    severity: inv.severity === "soft" ? "soft" : "hard",
    tags,
    description,
    route,
    ...(viewport ? { viewport } : {}),
    ...(typeof expected.titleContains === "string" && expected.titleContains.trim()
      ? { titleContains: sanitizeSingleLineText(expected.titleContains, 120) }
      : {}),
    ...(typeof expected.finalUrlIncludes === "string" && expected.finalUrlIncludes.trim()
      ? { finalUrlIncludes: sanitizeSingleLineText(expected.finalUrlIncludes, 120) }
      : {}),
    landmarks,
    interactiveLandmarks,
    domAssertions,
    visibleText,
    hiddenText,
    steps,
    networkCalls,
    consoleChecks
  };
}

// ============================================================================
// Format Renderers: Markdown (GFM), HTML Portal, llms.txt
// ============================================================================

function renderSchemaFieldsMarkdownTable(fields: readonly SchemaFieldRow[]): string[] {
  const lines: string[] = [
    "| Field | Type | Required | Constraints |",
    "| --- | --- | --- | --- |"
  ];
  for (const row of fields) {
    lines.push(
      `| ${markdownCodeSpan(row.path)} | ${markdownCodeSpan(row.type)} | ${row.required ? "Yes" : "No"} | ${row.constraints ? escapeMarkdownCell(row.constraints) : "—"} |`
    );
  }
  return lines;
}

function renderMarkdownDocs(model: NormalizedDocsModel): string {
  const lines: string[] = [];
  const total = model.http.length + model.cli.length + model.web.length;

  lines.push(`# ${escapeMarkdownInline(model.title, 160)}`);
  lines.push("");
  lines.push(
    `> Generated API, CLI, and Web reference documentation for **${escapeMarkdownInline(model.targetName, 120)}**.`
  );
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Documented Invariants | ${total} |`);
  lines.push(`| HTTP Endpoints | ${model.http.length} |`);
  lines.push(`| CLI Commands | ${model.cli.length} |`);
  lines.push(`| Web Routes & Flows | ${model.web.length} |`);
  if (model.baseUrl) {
    lines.push(`| Base URL | ${markdownCodeSpan(model.baseUrl)} |`);
  }
  if (model.strict) {
    lines.push(`| Schema Mode | Strict (additional properties disallowed) |`);
  }
  lines.push("");

  if (total === 0) {
    lines.push("_No visible HTTP, CLI, or Web invariants were found in this contract._");
    lines.push("");
  }

  if (model.http.length > 0) {
    lines.push("## HTTP API Reference");
    lines.push("");
    lines.push("| Method | Path | Expected Status | Severity | Description |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const item of model.http) {
      const statuses = item.expectedStatuses.length > 0 ? item.expectedStatuses.join(", ") : "any";
      lines.push(
        `| ${markdownCodeSpan(item.method)} | ${markdownCodeSpan(item.pathname)} | ${escapeMarkdownCell(statuses)} | ${escapeMarkdownCell(item.severity)} | ${escapeMarkdownCell(item.description)} |`
      );
    }
    lines.push("");

    for (const item of model.http) {
      lines.push(`### ${escapeMarkdownInline(item.method, 16)} ${markdownCodeSpan(item.pathname)}`);
      lines.push("");
      lines.push(escapeMarkdownInline(item.description, 240));
      lines.push("");
      const metaBits: string[] = [
        `ID: ${markdownCodeSpan(item.id)}`,
        `Severity: ${markdownCodeSpan(item.severity)}`
      ];
      if (item.expectedStatuses.length > 0) {
        metaBits.push(`Statuses: ${markdownCodeSpan(item.expectedStatuses.join(", "))}`);
      }
      if (item.maxLatencyMs !== undefined) {
        metaBits.push(`Max Latency: ${markdownCodeSpan(`${item.maxLatencyMs}ms`)}`);
      }
      lines.push(`- ${metaBits.join(" | ")}`);
      lines.push("");

      if (item.pathParams.length > 0) {
        lines.push("#### Path Parameters");
        lines.push("");
        lines.push("| Name | Type | Required |");
        lines.push("| --- | --- | --- |");
        for (const p of item.pathParams) {
          lines.push(`| ${markdownCodeSpan(p)} | \`string\` | Yes |`);
        }
        lines.push("");
      }

      if (item.queryParams.length > 0) {
        lines.push("#### Query Parameters");
        lines.push("");
        lines.push("| Name | Sample Value |");
        lines.push("| --- | --- |");
        for (const [k, v] of item.queryParams) {
          lines.push(`| ${markdownCodeSpan(k)} | ${markdownCodeSpan(v)} |`);
        }
        lines.push("");
      }

      if (item.headers.length > 0) {
        lines.push("#### Request Headers");
        lines.push("");
        lines.push("| Header | Value |");
        lines.push("| --- | --- |");
        for (const [k, v] of item.headers) {
          lines.push(`| ${markdownCodeSpan(k)} | ${markdownCodeSpan(v)} |`);
        }
        lines.push("");
      }

      if (item.requestFields.length > 0) {
        lines.push("#### Request Body Schema");
        lines.push("");
        lines.push(...renderSchemaFieldsMarkdownTable(item.requestFields));
        lines.push("");
      }

      if (item.responseFields.length > 0) {
        lines.push("#### Response Schema");
        lines.push("");
        lines.push(...renderSchemaFieldsMarkdownTable(item.responseFields));
        lines.push("");
      }

      if (item.responseHeaders.length > 0) {
        lines.push("#### Expected Response Headers");
        lines.push("");
        lines.push("| Header | Value |");
        lines.push("| --- | --- |");
        for (const [k, v] of item.responseHeaders) {
          lines.push(`| ${markdownCodeSpan(k)} | ${markdownCodeSpan(v)} |`);
        }
        lines.push("");
      }

      if (item.jsonPaths.length > 0) {
        lines.push("#### JSONPath Assertions");
        lines.push("");
        lines.push("| JSONPath | Expectation |");
        lines.push("| --- | --- |");
        for (const jp of item.jsonPaths) {
          lines.push(`| ${markdownCodeSpan(jp.path)} | ${escapeMarkdownCell(jp.matcher)} |`);
        }
        lines.push("");
      }

      if (item.bodyContains.length > 0) {
        lines.push(`- Response body contains: ${item.bodyContains.map(markdownCodeSpan).join(", ")}`);
        lines.push("");
      }

      lines.push("#### Example Request");
      lines.push("");
      lines.push(markdownCodeBlock(item.curlExample, "bash"));
      lines.push("");

      if (item.responseExample !== undefined) {
        lines.push("#### Example Response");
        lines.push("");
        lines.push(markdownCodeBlock(JSON.stringify(item.responseExample, null, 2), "json"));
        lines.push("");
      }
    }
  }

  if (model.cli.length > 0) {
    lines.push("## CLI Reference");
    lines.push("");
    lines.push("| ID | Command | Expected Exit Codes | Description |");
    lines.push("| --- | --- | --- | --- |");
    for (const item of model.cli) {
      const exits = item.expectedExitCodes.length > 0 ? item.expectedExitCodes.join(", ") : "0";
      lines.push(
        `| ${markdownCodeSpan(item.id)} | ${markdownCodeSpan(item.commandPreview)} | ${escapeMarkdownCell(exits)} | ${escapeMarkdownCell(item.description)} |`
      );
    }
    lines.push("");

    for (const item of model.cli) {
      lines.push(`### ${escapeMarkdownInline(item.id, 80)}`);
      lines.push("");
      lines.push(escapeMarkdownInline(item.description, 240));
      lines.push("");
      lines.push(markdownCodeBlock(item.commandPreview, "bash"));
      lines.push("");

      if (item.expectedExitCodes.length > 0) {
        lines.push(`- Expected Exit Codes: ${markdownCodeSpan(item.expectedExitCodes.join(", "))}`);
      }
      if (item.safeEnvKeys.length > 0) {
        lines.push(`- Safe Environment Variables: ${item.safeEnvKeys.map(markdownCodeSpan).join(", ")}`);
      }
      if (item.stdoutContains.length > 0) {
        lines.push(`- Stdout Contains: ${item.stdoutContains.map(markdownCodeSpan).join(", ")}`);
      }
      if (item.stdoutNotContains.length > 0) {
        lines.push(`- Stdout Must Exclude: ${item.stdoutNotContains.map(markdownCodeSpan).join(", ")}`);
      }
      if (item.stderrContains.length > 0) {
        lines.push(`- Stderr Contains: ${item.stderrContains.map(markdownCodeSpan).join(", ")}`);
      }
      lines.push("");

      if (item.stdinFields.length > 0) {
        lines.push("#### Stdin JSON Schema");
        lines.push("");
        lines.push(...renderSchemaFieldsMarkdownTable(item.stdinFields));
        lines.push("");
      } else if (item.stdinPreview) {
        lines.push("#### Example Stdin");
        lines.push("");
        lines.push(markdownCodeBlock(item.stdinPreview, "text"));
        lines.push("");
      }

      if (item.stdoutFields.length > 0) {
        lines.push("#### Stdout JSON Schema");
        lines.push("");
        lines.push(...renderSchemaFieldsMarkdownTable(item.stdoutFields));
        lines.push("");
      }

      if (item.stdoutExample !== undefined) {
        lines.push("#### Example Stdout");
        lines.push("");
        lines.push(markdownCodeBlock(JSON.stringify(item.stdoutExample, null, 2), "json"));
        lines.push("");
      }
    }
  }

  if (model.web.length > 0) {
    lines.push("## Web Routes & Flows");
    lines.push("");
    lines.push("| ID | Type | Route | Viewport | Description |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const item of model.web) {
      lines.push(
        `| ${markdownCodeSpan(item.id)} | ${markdownCodeSpan(item.type)} | ${markdownCodeSpan(item.route)} | ${escapeMarkdownCell(item.viewport ?? "default")} | ${escapeMarkdownCell(item.description)} |`
      );
    }
    lines.push("");

    for (const item of model.web) {
      lines.push(`### ${markdownCodeSpan(item.route)} (${escapeMarkdownInline(item.id, 80)})`);
      lines.push("");
      lines.push(escapeMarkdownInline(item.description, 240));
      lines.push("");
      if (item.titleContains) {
        lines.push(`- Title Contains: ${markdownCodeSpan(item.titleContains)}`);
      }
      if (item.finalUrlIncludes) {
        lines.push(`- Final URL Includes: ${markdownCodeSpan(item.finalUrlIncludes)}`);
      }
      if (item.consoleChecks.length > 0) {
        lines.push(`- Runtime Checks: ${escapeMarkdownInline(item.consoleChecks.join(", "), 200)}`);
      }
      if (item.visibleText.length > 0) {
        lines.push(`- Visible Text: ${item.visibleText.map(markdownCodeSpan).join(", ")}`);
      }
      if (item.hiddenText.length > 0) {
        lines.push(`- Hidden Text: ${item.hiddenText.map(markdownCodeSpan).join(", ")}`);
      }
      lines.push("");

      if (item.landmarks.length > 0) {
        lines.push("#### Landmarks");
        lines.push("");
        lines.push("| Tag | Required | Text Contains |");
        lines.push("| --- | --- | --- |");
        for (const lm of item.landmarks) {
          lines.push(
            `| ${markdownCodeSpan(lm.tag)} | ${lm.required ? "Yes" : "No"} | ${lm.textContains ? escapeMarkdownCell(lm.textContains) : "—"} |`
          );
        }
        lines.push("");
      }

      if (item.interactiveLandmarks.length > 0) {
        lines.push("#### Interactive Landmarks");
        lines.push("");
        lines.push("| Role | Tag | Accessible Name |");
        lines.push("| --- | --- | --- |");
        for (const lm of item.interactiveLandmarks) {
          lines.push(
            `| ${markdownCodeSpan(lm.role)} | ${markdownCodeSpan(lm.tag)} | ${lm.name ? escapeMarkdownCell(lm.name) : "—"} |`
          );
        }
        lines.push("");
      }

      if (item.domAssertions.length > 0) {
        lines.push("#### DOM Assertions");
        lines.push("");
        lines.push("| Selector | Constraint |");
        lines.push("| --- | --- |");
        for (const da of item.domAssertions) {
          lines.push(`| ${markdownCodeSpan(da.selector)} | ${escapeMarkdownCell(da.constraint)} |`);
        }
        lines.push("");
      }

      if (item.steps.length > 0) {
        lines.push("#### Flow Steps");
        lines.push("");
        lines.push("| # | Action | Target | Detail |");
        lines.push("| --- | --- | --- | --- |");
        item.steps.forEach((step, idx) => {
          lines.push(
            `| ${idx + 1} | ${markdownCodeSpan(step.action)} | ${step.target ? markdownCodeSpan(step.target) : "—"} | ${step.detail ? escapeMarkdownCell(step.detail) : "—"} |`
          );
        });
        lines.push("");
      }

      if (item.networkCalls.length > 0) {
        lines.push("#### Expected Network Calls");
        lines.push("");
        lines.push("| Method | Path | Status | Content-Type |");
        lines.push("| --- | --- | --- | --- |");
        for (const nc of item.networkCalls) {
          lines.push(
            `| ${markdownCodeSpan(nc.method)} | ${markdownCodeSpan(nc.path)} | ${nc.status !== undefined ? String(nc.status) : "any"} | ${nc.contentType ? markdownCodeSpan(nc.contentType) : "—"} |`
          );
        }
        lines.push("");
      }
    }
  }

  if (model.includeSkippedComments && model.skippedInvariants.length > 0) {
    lines.push("## Skipped Invariants");
    lines.push("");
    lines.push("| Invariant ID | Reason |");
    lines.push("| --- | --- |");
    for (const s of model.skippedInvariants) {
      lines.push(`| ${markdownCodeSpan(s.id)} | ${escapeMarkdownCell(s.reason)} |`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function summarizeFieldsInline(fields: readonly SchemaFieldRow[], maxFields = 10): string {
  if (fields.length === 0) return "";
  const parts = fields.slice(0, maxFields).map((f) => `${f.path}:${f.type}${f.required ? "" : "?"}`);
  if (fields.length > maxFields) {
    parts.push(`+${fields.length - maxFields} more`);
  }
  return `{ ${parts.join(", ")} }`;
}

function renderLlmsTxtDocs(model: NormalizedDocsModel): string {
  const lines: string[] = [];
  const total = model.http.length + model.cli.length + model.web.length;

  lines.push(`# ${escapeMarkdownInline(model.title, 160)}`);
  lines.push("");
  const summaryParts = [
    `Contract reference for ${escapeMarkdownInline(model.targetName, 120)}`,
    `${total} documented contracts (${model.http.length} HTTP, ${model.cli.length} CLI, ${model.web.length} Web)`
  ];
  if (model.baseUrl) {
    summaryParts.push(`Base URL: ${escapeMarkdownInline(model.baseUrl, 200)}`);
  }
  if (model.strict) {
    summaryParts.push("Strict schema validation enabled");
  }
  lines.push(`> ${summaryParts.join(". ")}.`);
  lines.push("");

  if (total === 0) {
    lines.push("## Overview");
    lines.push("");
    lines.push("- No visible HTTP, CLI, or Web invariants were found in this contract.");
    lines.push("");
  }

  if (model.http.length > 0) {
    lines.push("## HTTP Endpoints");
    lines.push("");
    for (const item of model.http) {
      const statusText = item.expectedStatuses.length > 0 ? ` [status: ${item.expectedStatuses.join("|")}]` : "";
      lines.push(
        `- ${markdownCodeSpan(`${item.method} ${item.pathname}`)}${statusText}: ${escapeMarkdownInline(item.description, 240)}`
      );
      if (item.pathParams.length > 0) {
        lines.push(`  - Path params: ${item.pathParams.map((p) => escapeMarkdownInline(p, 80)).join(", ")}`);
      }
      if (item.queryParams.length > 0) {
        lines.push(
          `  - Query params: ${item.queryParams
            .map(([k, v]) => `${escapeMarkdownInline(k, 80)}=${escapeMarkdownInline(v, 120)}`)
            .join(", ")}`
        );
      }
      if (item.headers.length > 0) {
        lines.push(
          `  - Headers: ${item.headers
            .map(([k, v]) => `${escapeMarkdownInline(k, 80)}: ${escapeMarkdownInline(v, 120)}`)
            .join("; ")}`
        );
      }
      if (item.requestFields.length > 0) {
        lines.push(`  - Request schema: ${escapeMarkdownInline(summarizeFieldsInline(item.requestFields), 240)}`);
      }
      if (item.responseFields.length > 0) {
        lines.push(`  - Response schema: ${escapeMarkdownInline(summarizeFieldsInline(item.responseFields), 240)}`);
      }
      if (item.jsonPaths.length > 0) {
        lines.push(
          `  - Assertions: ${item.jsonPaths
            .map((j) => `${escapeMarkdownInline(j.path, 120)} ${escapeMarkdownInline(j.matcher, 120)}`)
            .join("; ")}`
        );
      }
      if (item.maxLatencyMs !== undefined) {
        lines.push(`  - Max latency: ${item.maxLatencyMs}ms`);
      }
    }
    lines.push("");
  }

  if (model.cli.length > 0) {
    lines.push("## CLI Commands");
    lines.push("");
    for (const item of model.cli) {
      const exitText = item.expectedExitCodes.length > 0 ? ` [exit: ${item.expectedExitCodes.join("|")}]` : "";
      lines.push(
        `- ${markdownCodeSpan(item.commandPreview)}${exitText}: ${escapeMarkdownInline(item.description, 240)}`
      );
      if (item.stdinFields.length > 0) {
        lines.push(`  - Stdin schema: ${escapeMarkdownInline(summarizeFieldsInline(item.stdinFields), 240)}`);
      }
      if (item.stdoutFields.length > 0) {
        lines.push(`  - Stdout schema: ${escapeMarkdownInline(summarizeFieldsInline(item.stdoutFields), 240)}`);
      }
      if (item.stdoutContains.length > 0) {
        lines.push(`  - Stdout contains: ${item.stdoutContains.map((s) => escapeMarkdownInline(s, 120)).join(", ")}`);
      }
      if (item.stderrContains.length > 0) {
        lines.push(`  - Stderr contains: ${item.stderrContains.map((s) => escapeMarkdownInline(s, 120)).join(", ")}`);
      }
    }
    lines.push("");
  }

  if (model.web.length > 0) {
    lines.push("## Web Routes & Flows");
    lines.push("");
    for (const item of model.web) {
      const vpText = item.viewport ? ` [${item.viewport}]` : "";
      lines.push(
        `- ${markdownCodeSpan(item.route)} (${item.type})${vpText}: ${escapeMarkdownInline(item.description, 240)}`
      );
      if (item.titleContains) {
        lines.push(`  - Title contains: ${escapeMarkdownInline(item.titleContains, 120)}`);
      }
      if (item.landmarks.length > 0) {
        lines.push(
          `  - Landmarks: ${item.landmarks
            .map(
              (lm) =>
                `${lm.tag}${lm.textContains ? `("${escapeMarkdownInline(lm.textContains, 80)}")` : ""}`
            )
            .join(", ")}`
        );
      }
      if (item.steps.length > 0) {
        lines.push(
          `  - Steps: ${item.steps
            .map(
              (s) =>
                `${escapeMarkdownInline(s.action, 40)}${s.target ? ` ${escapeMarkdownInline(s.target, 80)}` : ""}`
            )
            .join(" -> ")}`
        );
      }
      if (item.networkCalls.length > 0) {
        lines.push(
          `  - Network: ${item.networkCalls
            .map(
              (n) =>
                `${n.method} ${escapeMarkdownInline(n.path, 120)}${n.status !== undefined ? ` (${n.status})` : ""}`
            )
            .join(", ")}`
        );
      }
      if (item.consoleChecks.length > 0) {
        lines.push(`  - Constraints: ${escapeMarkdownInline(item.consoleChecks.join(", "), 200)}`);
      }
    }
    lines.push("");
  }

  if (model.includeSkippedComments && model.skippedInvariants.length > 0) {
    lines.push("## Optional");
    lines.push("");
    for (const s of model.skippedInvariants) {
      lines.push(`- Skipped ${markdownCodeSpan(s.id)}: ${escapeMarkdownInline(s.reason, 200)}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function renderHtmlSchemaTable(fields: readonly SchemaFieldRow[]): string {
  const rows = fields
    .map(
      (row) =>
        `<tr><td><code>${escapeHtml(row.path)}</code></td><td><code>${escapeHtml(row.type)}</code></td><td>${row.required ? '<span class="badge req">required</span>' : '<span class="badge opt">optional</span>'}</td><td>${row.constraints ? escapeHtml(row.constraints) : '<span class="muted">—</span>'}</td></tr>`
    )
    .join("");
  return `<div class="table-wrap"><table><thead><tr><th>Field</th><th>Type</th><th>Required</th><th>Constraints</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderHtmlCodeSnippet(label: string, code: string): string {
  return [
    `<div class="code-box">`,
    `<div class="code-head"><span>${escapeHtml(label)}</span><button type="button" class="copy-btn" data-copy-btn>Copy</button></div>`,
    `<pre><code>${escapeHtml(sanitizeText(code))}</code></pre>`,
    `</div>`
  ].join("");
}

function methodBadgeClass(method: string): string {
  switch (method) {
    case "GET":
      return "m-get";
    case "POST":
      return "m-post";
    case "PUT":
    case "PATCH":
      return "m-put";
    case "DELETE":
      return "m-del";
    default:
      return "m-other";
  }
}

function renderHtmlPortalDocs(model: NormalizedDocsModel): string {
  const total = model.http.length + model.cli.length + model.web.length;
  const safeTitle = escapeHtml(model.title);
  const safeTarget = escapeHtml(model.targetName);

  const navItems: string[] = [];
  const cards: string[] = [];

  for (let i = 0; i < model.http.length; i++) {
    const item = model.http[i]!;
    const anchor = `http-${i + 1}`;
    navItems.push(
      `<li><a href="#${anchor}" data-nav-domain="http"><span class="badge ${methodBadgeClass(item.method)}">${escapeHtml(item.method)}</span><span class="nav-path">${escapeHtml(item.pathname)}</span></a></li>`
    );

    const blocks: string[] = [];
    if (item.pathParams.length > 0) {
      const pRows = item.pathParams
        .map((p) => `<tr><td><code>${escapeHtml(p)}</code></td><td><code>string</code></td><td><span class="badge req">required</span></td></tr>`)
        .join("");
      blocks.push(`<h4>Path Parameters</h4><div class="table-wrap"><table><thead><tr><th>Name</th><th>Type</th><th>Required</th></tr></thead><tbody>${pRows}</tbody></table></div>`);
    }
    if (item.queryParams.length > 0) {
      const qRows = item.queryParams
        .map(([k, v]) => `<tr><td><code>${escapeHtml(k)}</code></td><td><code>${escapeHtml(v)}</code></td></tr>`)
        .join("");
      blocks.push(`<h4>Query Parameters</h4><div class="table-wrap"><table><thead><tr><th>Name</th><th>Sample Value</th></tr></thead><tbody>${qRows}</tbody></table></div>`);
    }
    if (item.headers.length > 0) {
      const hRows = item.headers
        .map(([k, v]) => `<tr><td><code>${escapeHtml(k)}</code></td><td><code>${escapeHtml(v)}</code></td></tr>`)
        .join("");
      blocks.push(`<h4>Request Headers</h4><div class="table-wrap"><table><thead><tr><th>Header</th><th>Value</th></tr></thead><tbody>${hRows}</tbody></table></div>`);
    }
    if (item.requestFields.length > 0) {
      blocks.push(`<h4>Request Body Schema</h4>${renderHtmlSchemaTable(item.requestFields)}`);
    }
    if (item.responseFields.length > 0) {
      blocks.push(`<h4>Response Schema</h4>${renderHtmlSchemaTable(item.responseFields)}`);
    }
    if (item.jsonPaths.length > 0) {
      const jRows = item.jsonPaths
        .map((jp) => `<tr><td><code>${escapeHtml(jp.path)}</code></td><td>${escapeHtml(jp.matcher)}</td></tr>`)
        .join("");
      blocks.push(`<h4>JSONPath Assertions</h4><div class="table-wrap"><table><thead><tr><th>Path</th><th>Expectation</th></tr></thead><tbody>${jRows}</tbody></table></div>`);
    }
    blocks.push(renderHtmlCodeSnippet("cURL Request", item.curlExample));
    if (item.responseExample !== undefined) {
      blocks.push(renderHtmlCodeSnippet("Response Example (JSON)", JSON.stringify(item.responseExample, null, 2)));
    }

    const statusBadges =
      item.expectedStatuses.length > 0
        ? item.expectedStatuses
            .map((s) => `<span class="badge status">${escapeHtml(String(s))}</span>`)
            .join("")
        : "";
    const latencyBadge =
      item.maxLatencyMs !== undefined
        ? `<span class="badge opt">&lt;= ${escapeHtml(String(item.maxLatencyMs))}ms</span>`
        : "";

    cards.push(
      `<article class="card" id="${anchor}" data-domain="http">` +
        `<div class="card-head"><div class="card-title"><span class="badge ${methodBadgeClass(item.method)}">${escapeHtml(item.method)}</span><code class="endpoint">${escapeHtml(item.pathname)}</code></div><div class="card-meta">${statusBadges}${latencyBadge}<span class="badge sev">${escapeHtml(item.severity)}</span><code class="inv-id">${escapeHtml(item.id)}</code></div></div>` +
        `<p class="desc">${escapeHtml(item.description)}</p>` +
        blocks.join("") +
        `</article>`
    );
  }

  for (let i = 0; i < model.cli.length; i++) {
    const item = model.cli[i]!;
    const anchor = `cli-${i + 1}`;
    navItems.push(
      `<li><a href="#${anchor}" data-nav-domain="cli"><span class="badge m-cli">CLI</span><span class="nav-path">${escapeHtml(item.id)}</span></a></li>`
    );

    const blocks: string[] = [renderHtmlCodeSnippet("Command", item.commandPreview)];
    if (item.stdinFields.length > 0) {
      blocks.push(`<h4>Stdin JSON Schema</h4>${renderHtmlSchemaTable(item.stdinFields)}`);
    } else if (item.stdinPreview) {
      blocks.push(renderHtmlCodeSnippet("Stdin Example", item.stdinPreview));
    }
    if (item.stdoutFields.length > 0) {
      blocks.push(`<h4>Stdout JSON Schema</h4>${renderHtmlSchemaTable(item.stdoutFields)}`);
    }
    if (item.stdoutExample !== undefined) {
      blocks.push(renderHtmlCodeSnippet("Stdout Example (JSON)", JSON.stringify(item.stdoutExample, null, 2)));
    }
    const notes: string[] = [];
    if (item.safeEnvKeys.length > 0) notes.push(`Env keys: ${item.safeEnvKeys.join(", ")}`);
    if (item.stdoutContains.length > 0) notes.push(`Stdout contains: ${item.stdoutContains.join(" | ")}`);
    if (item.stdoutNotContains.length > 0) notes.push(`Stdout excludes: ${item.stdoutNotContains.join(" | ")}`);
    if (item.stderrContains.length > 0) notes.push(`Stderr contains: ${item.stderrContains.join(" | ")}`);
    if (notes.length > 0) {
      blocks.push(`<ul class="notes">${notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>`);
    }

    const exitBadges =
      item.expectedExitCodes.length > 0
        ? item.expectedExitCodes
            .map((c) => `<span class="badge status">exit ${escapeHtml(String(c))}</span>`)
            .join("")
        : `<span class="badge status">exit 0</span>`;

    cards.push(
      `<article class="card" id="${anchor}" data-domain="cli">` +
        `<div class="card-head"><div class="card-title"><span class="badge m-cli">CLI</span><code class="endpoint">${escapeHtml(item.executable)}</code></div><div class="card-meta">${exitBadges}<span class="badge sev">${escapeHtml(item.severity)}</span><code class="inv-id">${escapeHtml(item.id)}</code></div></div>` +
        `<p class="desc">${escapeHtml(item.description)}</p>` +
        blocks.join("") +
        `</article>`
    );
  }

  for (let i = 0; i < model.web.length; i++) {
    const item = model.web[i]!;
    const anchor = `web-${i + 1}`;
    navItems.push(
      `<li><a href="#${anchor}" data-nav-domain="web"><span class="badge m-web">WEB</span><span class="nav-path">${escapeHtml(item.route)}</span></a></li>`
    );

    const blocks: string[] = [];
    const metaNotes: string[] = [];
    if (item.viewport) metaNotes.push(`Viewport: ${item.viewport}`);
    if (item.titleContains) metaNotes.push(`Title contains: ${item.titleContains}`);
    if (item.finalUrlIncludes) metaNotes.push(`Final URL includes: ${item.finalUrlIncludes}`);
    if (item.consoleChecks.length > 0) metaNotes.push(`Checks: ${item.consoleChecks.join(", ")}`);
    if (item.visibleText.length > 0) metaNotes.push(`Visible text: ${item.visibleText.join(" | ")}`);
    if (item.hiddenText.length > 0) metaNotes.push(`Hidden text: ${item.hiddenText.join(" | ")}`);
    if (metaNotes.length > 0) {
      blocks.push(`<ul class="notes">${metaNotes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>`);
    }

    if (item.landmarks.length > 0) {
      const lRows = item.landmarks
        .map(
          (lm) =>
            `<tr><td><code>${escapeHtml(lm.tag)}</code></td><td>${lm.required ? '<span class="badge req">required</span>' : '<span class="badge opt">optional</span>'}</td><td>${lm.textContains ? escapeHtml(lm.textContains) : '<span class="muted">—</span>'}</td></tr>`
        )
        .join("");
      blocks.push(`<h4>Landmarks</h4><div class="table-wrap"><table><thead><tr><th>Tag</th><th>Required</th><th>Text Contains</th></tr></thead><tbody>${lRows}</tbody></table></div>`);
    }

    if (item.interactiveLandmarks.length > 0) {
      const ilRows = item.interactiveLandmarks
        .map(
          (lm) =>
            `<tr><td><code>${escapeHtml(lm.role)}</code></td><td><code>${escapeHtml(lm.tag)}</code></td><td>${lm.name ? escapeHtml(lm.name) : '<span class="muted">—</span>'}</td></tr>`
        )
        .join("");
      blocks.push(`<h4>Interactive Landmarks</h4><div class="table-wrap"><table><thead><tr><th>Role</th><th>Tag</th><th>Name</th></tr></thead><tbody>${ilRows}</tbody></table></div>`);
    }

    if (item.steps.length > 0) {
      const sRows = item.steps
        .map(
          (s, idx) =>
            `<tr><td>${idx + 1}</td><td><code>${escapeHtml(s.action)}</code></td><td>${s.target ? `<code>${escapeHtml(s.target)}</code>` : '<span class="muted">—</span>'}</td><td>${s.detail ? escapeHtml(s.detail) : '<span class="muted">—</span>'}</td></tr>`
        )
        .join("");
      blocks.push(`<h4>Flow Steps</h4><div class="table-wrap"><table><thead><tr><th>#</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>${sRows}</tbody></table></div>`);
    }

    if (item.networkCalls.length > 0) {
      const nRows = item.networkCalls
        .map(
          (nc) =>
            `<tr><td><code>${escapeHtml(nc.method)}</code></td><td><code>${escapeHtml(nc.path)}</code></td><td>${nc.status !== undefined ? escapeHtml(String(nc.status)) : "any"}</td><td>${nc.contentType ? `<code>${escapeHtml(nc.contentType)}</code>` : '<span class="muted">—</span>'}</td></tr>`
        )
        .join("");
      blocks.push(`<h4>Expected Network Calls</h4><div class="table-wrap"><table><thead><tr><th>Method</th><th>Path</th><th>Status</th><th>Content-Type</th></tr></thead><tbody>${nRows}</tbody></table></div>`);
    }

    cards.push(
      `<article class="card" id="${anchor}" data-domain="web">` +
        `<div class="card-head"><div class="card-title"><span class="badge m-web">${escapeHtml(item.type)}</span><code class="endpoint">${escapeHtml(item.route)}</code></div><div class="card-meta"><span class="badge sev">${escapeHtml(item.severity)}</span><code class="inv-id">${escapeHtml(item.id)}</code></div></div>` +
        `<p class="desc">${escapeHtml(item.description)}</p>` +
        blocks.join("") +
        `</article>`
    );
  }

  const skippedSection =
    model.includeSkippedComments && model.skippedInvariants.length > 0
      ? `<section class="skipped-box"><h3>Skipped Invariants (${model.skippedInvariants.length})</h3><div class="table-wrap"><table><thead><tr><th>ID</th><th>Reason</th></tr></thead><tbody>${model.skippedInvariants
          .map((s) => `<tr><td><code>${escapeHtml(s.id)}</code></td><td>${escapeHtml(s.reason)}</td></tr>`)
          .join("")}</tbody></table></div></section>`
      : "";

  const baseUrlPill = model.baseUrl
    ? `<span class="meta-pill">Base URL: <code>${escapeHtml(model.baseUrl)}</code></span>`
    : "";
  const strictPill = model.strict
    ? `<span class="meta-pill">Strict Schemas</span>`
    : "";

  const emptyState =
    total === 0
      ? `<div class="empty-state">No visible HTTP, CLI, or Web invariants were found in this contract.</div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${safeTitle}</title>
<style>
:root {
  --bg: #0b0f17;
  --surface: #111827;
  --surface-2: #182133;
  --border: #263248;
  --text: #e5ecf6;
  --muted: #93a3bc;
  --accent: #38bdf8;
  --accent-soft: rgba(56, 189, 248, 0.14);
  --get: #22c55e;
  --post: #38bdf8;
  --put: #f59e0b;
  --del: #ef4444;
  --cli: #a78bfa;
  --web: #14b8a6;
  --code-bg: #090d14;
  --radius: 10px;
}
:root[data-theme="light"] {
  --bg: #f6f8fb;
  --surface: #ffffff;
  --surface-2: #f0f4f9;
  --border: #d8e1ec;
  --text: #0f172a;
  --muted: #52627a;
  --accent: #0284c7;
  --accent-soft: rgba(2, 132, 199, 0.1);
  --code-bg: #f1f5f9;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    --bg: #f6f8fb;
    --surface: #ffffff;
    --surface-2: #f0f4f9;
    --border: #d8e1ec;
    --text: #0f172a;
    --muted: #52627a;
    --accent: #0284c7;
    --accent-soft: rgba(2, 132, 199, 0.1);
    --code-bg: #f1f5f9;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.55;
}
code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  padding: 14px 20px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.brand { display: flex; flex-direction: column; gap: 2px; }
.brand h1 { margin: 0; font-size: 1.15rem; letter-spacing: -0.01em; }
.brand .sub { font-size: 0.82rem; color: var(--muted); }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.search-input {
  min-width: 220px;
  padding: 7px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 0.9rem;
}
.search-input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
.filter-btn, .theme-btn, .copy-btn {
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  font-size: 0.82rem;
  cursor: pointer;
}
.filter-btn.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.layout {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  min-height: calc(100vh - 64px);
}
.sidebar {
  border-right: 1px solid var(--border);
  padding: 16px;
  background: var(--surface);
  overflow-y: auto;
  max-height: calc(100vh - 64px);
  position: sticky;
  top: 64px;
}
.sidebar h2 {
  margin: 0 0 10px 0;
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}
.sidebar ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
.sidebar a {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  color: var(--text);
  text-decoration: none;
  font-size: 0.84rem;
}
.sidebar a:hover { background: var(--surface-2); }
.nav-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.main { padding: 22px 26px 48px; max-width: 1020px; width: 100%; }
.summary-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 18px;
}
.meta-pill {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 0.82rem;
  color: var(--muted);
}
.meta-pill strong, .meta-pill code { color: var(--text); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 18px;
  margin-bottom: 16px;
}
.card.hidden { display: none; }
.card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.card-title { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.card-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.endpoint { font-size: 1rem; font-weight: 600; word-break: break-word; }
.inv-id { font-size: 0.78rem; color: var(--muted); }
.desc { margin: 6px 0 14px; color: var(--muted); font-size: 0.94rem; }
.badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 0.74rem;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.m-get { background: rgba(34, 197, 94, 0.16); color: var(--get); }
.m-post { background: rgba(56, 189, 248, 0.16); color: var(--post); }
.m-put { background: rgba(245, 158, 11, 0.16); color: var(--put); }
.m-del { background: rgba(239, 68, 68, 0.16); color: var(--del); }
.m-other { background: var(--surface-2); color: var(--muted); }
.m-cli { background: rgba(167, 139, 250, 0.16); color: var(--cli); }
.m-web { background: rgba(20, 184, 166, 0.16); color: var(--web); }
.status { background: var(--accent-soft); color: var(--accent); }
.sev, .opt { background: var(--surface-2); color: var(--muted); }
.req { background: rgba(245, 158, 11, 0.16); color: var(--put); }
h4 { margin: 14px 0 8px; font-size: 0.85rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.table-wrap { overflow-x: auto; margin-bottom: 10px; }
table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; background: var(--surface-2); }
.code-box {
  margin-top: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--code-bg);
}
.code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 0.78rem;
  color: var(--muted);
}
pre { margin: 0; padding: 12px; overflow-x: auto; font-size: 0.84rem; }
.notes { margin: 8px 0 0; padding-left: 18px; color: var(--muted); font-size: 0.88rem; }
.muted { color: var(--muted); }
.empty-state, .skipped-box {
  padding: 18px;
  border: 1px dashed var(--border);
  border-radius: var(--radius);
  color: var(--muted);
  margin-top: 16px;
}
.skipped-box h3 { margin: 0 0 10px; font-size: 0.92rem; color: var(--text); }
.no-results { display: none; padding: 18px; border: 1px dashed var(--border); border-radius: var(--radius); color: var(--muted); }
@media (max-width: 820px) {
  .layout { grid-template-columns: 1fr; }
  .sidebar { display: none; }
}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <h1>${safeTitle}</h1>
    <div class="sub">Contract Portal &middot; ${safeTarget}</div>
  </div>
  <div class="controls">
    <input id="docs-search" class="search-input" type="search" placeholder="Filter endpoints, commands, routes..." aria-label="Filter documentation">
    <button type="button" class="filter-btn active" data-filter="all">All (${total})</button>
    <button type="button" class="filter-btn" data-filter="http">HTTP (${model.http.length})</button>
    <button type="button" class="filter-btn" data-filter="cli">CLI (${model.cli.length})</button>
    <button type="button" class="filter-btn" data-filter="web">Web (${model.web.length})</button>
    <button type="button" class="theme-btn" id="theme-toggle">Theme</button>
  </div>
</header>
<div class="layout">
  <nav class="sidebar" aria-label="Contract navigation">
    <h2>Navigation</h2>
    <ul>${navItems.join("")}</ul>
  </nav>
  <main class="main">
    <div class="summary-bar">
      <span class="meta-pill">Total: <strong>${total}</strong></span>
      <span class="meta-pill">HTTP: <strong>${model.http.length}</strong></span>
      <span class="meta-pill">CLI: <strong>${model.cli.length}</strong></span>
      <span class="meta-pill">Web: <strong>${model.web.length}</strong></span>
      ${baseUrlPill}${strictPill}
    </div>
    ${emptyState}
    <div id="no-results" class="no-results">No matching contracts found.</div>
    <section id="cards-container">${cards.join("")}</section>
    ${skippedSection}
  </main>
</div>
<script>
(function () {
  var searchEl = document.getElementById("docs-search");
  var filterBtns = document.querySelectorAll("[data-filter]");
  var cards = document.querySelectorAll(".card");
  var noResultsEl = document.getElementById("no-results");
  var themeBtn = document.getElementById("theme-toggle");
  var activeDomain = "all";

  function applyFilters() {
    var q = (searchEl && searchEl.value ? searchEl.value : "").trim().toLowerCase();
    var visible = 0;
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var domain = card.getAttribute("data-domain") || "";
      var haystack = (domain + " " + (card.textContent || "")).toLowerCase();
      var domainOk = activeDomain === "all" || domain === activeDomain;
      var queryOk = !q || haystack.indexOf(q) !== -1;
      if (domainOk && queryOk) {
        card.classList.remove("hidden");
        visible += 1;
      } else {
        card.classList.add("hidden");
      }
    }
    if (noResultsEl) {
      noResultsEl.style.display = cards.length > 0 && visible === 0 ? "block" : "none";
    }
  }

  if (searchEl) {
    searchEl.addEventListener("input", applyFilters);
  }
  for (var b = 0; b < filterBtns.length; b++) {
    filterBtns[b].addEventListener("click", function (ev) {
      var btn = ev.currentTarget;
      activeDomain = btn.getAttribute("data-filter") || "all";
      for (var j = 0; j < filterBtns.length; j++) {
        filterBtns[j].classList.remove("active");
      }
      btn.classList.add("active");
      applyFilters();
    });
  }

  var copyBtns = document.querySelectorAll("[data-copy-btn]");
  for (var c = 0; c < copyBtns.length; c++) {
    copyBtns[c].addEventListener("click", function (ev) {
      var btn = ev.currentTarget;
      var box = btn.closest(".code-box");
      var codeEl = box ? box.querySelector("code") : null;
      var text = codeEl ? codeEl.textContent || "" : "";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = "Copied";
          setTimeout(function () { btn.textContent = "Copy"; }, 1200);
        });
      }
    });
  }

  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var root = document.documentElement;
      var cur = root.getAttribute("data-theme");
      root.setAttribute("data-theme", cur === "light" ? "dark" : "light");
    });
  }
})();
</script>
</body>
</html>
`;
}

// ============================================================================
// Public Export, Atomic File Writer, and Terminal Pretty Formatter
// ============================================================================

function extensionForFormat(format: DocsExportFormat): string {
  switch (format) {
    case "markdown":
      return ".md";
    case "html":
      return ".html";
    case "llms-txt":
      return ".txt";
  }
}

/**
 * Export a ContractV02 into interactive documentation (`markdown`, `html`, or `llms-txt`)
 * with 100% holdout invisibility and secret/XSS sanitization.
 */
export function exportContractDocs(
  contract: ContractV02,
  options: ExportDocsOptions = {}
): ExportDocsResult {
  if (!isRecord(contract) || !Array.isArray(contract.invariants)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "exportContractDocs requires a valid contract object with an invariants array.",
      { fallbackHint: "Load or normalize a ContractV02 object before exporting documentation." }
    );
  }

  const formatRaw = options.format ?? "markdown";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported docs export format "${String(formatRaw)}". Supported formats: markdown, html, llms-txt.`,
      { fallbackHint: 'Pass format: "markdown", "html", or "llms-txt".' }
    );
  }
  const format = formatRaw as DocsExportFormat;
  const strict = options.strict === true;
  const includeSkippedComments = options.includeSkippedComments !== false;

  const targetNameRaw =
    isRecord(contract.target) && typeof contract.target.name === "string" && contract.target.name.trim()
      ? contract.target.name.trim()
      : "Contract Target";
  const targetName = sanitizeSingleLineText(targetNameRaw, 120) || "Contract Target";

  const titleRaw =
    typeof options.title === "string" && options.title.trim()
      ? options.title.trim()
      : `${targetName} Documentation`;
  const title = sanitizeSingleLineText(titleRaw, 160) || "Contract Documentation";

  const baseUrl = resolveBaseUrl(contract, options);

  const http: HttpDocItem[] = [];
  const cli: CliDocItem[] = [];
  const web: WebDocItem[] = [];
  const skippedInvariants: Array<{ id: string; reason: string }> = [];
  const warnings: string[] = [];

  for (const inv of contract.invariants) {
    if (!isRecord(inv)) continue;

    // 100% Holdout Invisibility: never emit holdout IDs, routes, flags, counts, comments, or warnings.
    if (inv.holdout === true) {
      continue;
    }

    const invId =
      typeof inv.id === "string" && inv.id.trim()
        ? sanitizeSingleLineText(inv.id.trim(), 80)
        : "unknown";

    if (inv.type === "http") {
      const normalized = normalizeHttpInvariant(inv, invId, baseUrl, strict, warnings);
      if (!normalized) {
        skippedInvariants.push({
          id: invId,
          reason: "Unsupported HTTP method"
        });
        warnings.push(`Skipped HTTP invariant "${invId}" due to unsupported HTTP method.`);
      } else {
        http.push(normalized);
      }
      continue;
    }

    if (inv.type === "command") {
      cli.push(normalizeCliInvariant(inv, invId, contract, strict, warnings));
      continue;
    }

    if (typeof inv.type === "string" && WEB_INVARIANT_TYPES.has(inv.type)) {
      web.push(normalizeWebInvariant(inv, invId, strict, warnings));
      continue;
    }

    const safeType = sanitizeSingleLineText(String(inv.type ?? "unknown"), 48) || "unknown";
    skippedInvariants.push({
      id: invId,
      reason: `Unsupported invariant type "${safeType}"`
    });
  }

  const documentedCount = http.length + cli.length + web.length;
  if (documentedCount === 0) {
    warnings.push("No visible HTTP, CLI, or Web invariants were found to document.");
  }

  const dedupedWarnings = [...new Set(warnings)];

  const model: NormalizedDocsModel = {
    title,
    targetName,
    ...(baseUrl ? { baseUrl } : {}),
    strict,
    http,
    cli,
    web,
    skippedInvariants,
    warnings: dedupedWarnings,
    includeSkippedComments
  };

  let content: string;
  if (format === "html") {
    content = renderHtmlPortalDocs(model);
  } else if (format === "llms-txt") {
    content = renderLlmsTxtDocs(model);
  } else {
    content = renderMarkdownDocs(model);
  }

  return {
    format,
    content,
    fileExtension: extensionForFormat(format),
    documentedCount,
    httpCount: http.length,
    cliCount: cli.length,
    webCount: web.length,
    skippedInvariants,
    warnings: dedupedWarnings
  };
}

/**
 * Generate and atomically write contract documentation to disk via temp file + rename.
 */
export function writeContractDocs(
  contract: ContractV02,
  outPath: string,
  options: ExportDocsOptions = {}
): ExportDocsResult {
  if (typeof outPath !== "string" || !outPath.trim() || outPath.includes("\0")) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "writeContractDocs requires a valid non-empty outPath without NUL bytes.",
      { fallbackHint: "Pass a file path such as ./docs/api.md or ./docs/portal.html." }
    );
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Cannot write documentation: "${resolvedOut}" is a directory.`,
      { fallbackHint: "Pass a file path (for example `./docs/portal.html`), not a directory." }
    );
  }

  const result = exportContractDocs(contract, options);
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
 * Format a concise, sanitized terminal summary for a documentation export result.
 */
export function formatPrettyDocsExport(
  result: ExportDocsResult,
  outPath?: string,
  color = false
): string {
  const useColor = color === true;
  const lines: string[] = [];

  const banner = style("[DOCS EXPORT]", `${ANSI.bold}${ANSI.cyan}`, useColor);
  const fmtLabel =
    result.format === "html"
      ? "HTML Portal"
      : result.format === "llms-txt"
        ? "llms.txt"
        : "Markdown";
  const safeExt = sanitizeSingleLineText(result.fileExtension || "", 16);
  lines.push(`${banner} ${style(fmtLabel, ANSI.bold, useColor)} (${safeExt})`);

  const effectiveOut =
    (typeof outPath === "string" && outPath.trim()) ||
    (typeof result.outPath === "string" && result.outPath.trim()) ||
    "";
  if (effectiveOut) {
    lines.push(`Output:          ${sanitizeSingleLineText(effectiveOut, 240)}`);
  }

  const totalBytes = Buffer.byteLength(result.content || "", "utf8");
  const docCountStr = style(
    `${result.documentedCount} ${result.documentedCount === 1 ? "contract" : "contracts"}`,
    result.documentedCount > 0 ? ANSI.green : ANSI.yellow,
    useColor
  );
  const summaryParts = [
    docCountStr,
    `${result.httpCount} HTTP`,
    `${result.cliCount} CLI`,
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
      lines.push(`  - ${style(sanitizeSingleLineText(warning, 200), ANSI.yellow, useColor)}`);
    }
    if (result.warnings.length > MAX_PRETTY_WARNINGS) {
      lines.push(
        `  ${style(`... and ${result.warnings.length - MAX_PRETTY_WARNINGS} more`, ANSI.dim, useColor)}`
      );
    }
  }

  return lines.join("\n");
}
