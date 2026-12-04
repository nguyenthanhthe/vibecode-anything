import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract } from "../core/schema.js";
import { parseYaml } from "../core/yaml.js";
import { isSensitiveHeader, isSensitiveQueryParam, mergeHeaders, redactHeaders } from "./trace.js";
import type {
  Diagnostic,
  HttpResponseObservation,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonPathAssertion,
  JsonSchema
} from "../core/types.js";

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS = 50;
const MAX_WALK_FILES = 500;
const MAX_DIR_DEPTH = 5;
const MAX_FOLDER_DEPTH = 16;
const MAX_JSON_SCHEMA_DEPTH = 16;
const MAX_JSON_SCHEMA_KEYS = 200;
const MAX_SANITIZE_DEPTH = 32;
const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const MAX_BODY_CONTAINS_SNIPPET = 120;

const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALL_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS"
]);
const IGNORED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "environments"]);
const BRUNO_AUTH_BLOCKS: ReadonlySet<string> = new Set([
  "auth:bearer",
  "auth:basic",
  "auth:apikey",
  "auth:oauth2",
  "auth:digest",
  "auth:awsv4",
  "auth:ntlm",
  "auth:wsse"
]);

const SECRET_VAR_NAME_RE =
  /token|secret|password|passwd|api[_-]?key|apikey|auth|jwt|private[_-]?key|cookie/i;
const SENSITIVE_HEADER_RE =
  /(?:^x-secret|secret|token|password|passwd|api[-_]?key|apikey|auth|jwt|cookie|csrf|xsrf|private[-_]?key)/i;
const TEMPLATE_VAR_RE = /\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g;
const TEMPLATE_VAR_TEST_RE = /\{\{\s*([^{}\s][^{}]*?)\s*\}\}/;
const BRUNO_BLOCK_HEADER_RE = /^([A-Za-z][A-Za-z0-9_:-]*)\s*(\{|\[)\s*(?:\/\/.*)?$/;
const BRUNO_ASSERT_OP_RE =
  /^(eq|neq|gt|gte|lt|lte|in|notIn|contains|notContains|length|matches|notMatches|startsWith|endsWith|between|isEmpty|isNull|isUndefined|isDefined|isTruthy|isFalsy|isJson|isNumber|isString|isBoolean|isArray)(?:\s+(.*))?$/;
const URL_USERINFO_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]*)@/gi;
const URL_USERONLY_RE = /(https?:\/\/)([^:@/\s]+)@/gi;
const SENSITIVE_HEADER_VALUE_RE = /^\s*(?:Bearer|Basic|Token|Digest|ApiKey)\s+\S+/i;
const INLINE_AUTH_VALUE_RE = /\b(Bearer|Basic|Token|Digest|ApiKey)\s+([^\s"'`<>]+)/gi;
const SECRET_SENTINEL = "__VIBECODE_SECRET_SENTINEL__";

export interface ParsedBrunoRequest {
  meta: { name?: string; type?: string; seq?: number };
  method: string;
  url: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  bodyType?: "json" | "text" | "graphql" | "none";
  body?: unknown;
  graphqlVariables?: Record<string, unknown>;
  assertions: Array<{ expr: string; op?: string; value?: unknown }>;
  vars: Record<string, string>;
  hasAuth?: boolean;
}

interface InternalBrunoParseResult {
  request: ParsedBrunoRequest;
  secretValues: Set<string>;
  secretVarNames: Set<string>;
  redactedSecrets: boolean;
}

interface RawBrunoBlock {
  name: string;
  kind: "brace" | "bracket";
  content: string;
}

interface VarContext {
  safeVars: Record<string, string>;
  secretVarNames: Set<string>;
  secretValues: Set<string>;
}

interface SanitizedUrlResult {
  origin: string;
  pathname: string;
  query: Record<string, string>;
  sanitizedUrl: string;
  hasExplicitOrigin: boolean;
  redactedSecrets: boolean;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function createNullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function setSafeProp<T>(target: Record<string, T>, key: string, value: T): void {
  if (!key || isUnsafeKey(key)) return;
  target[key] = value;
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function normalizeNewlines(raw: string): string {
  return stripBom(raw).replace(/\0/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function isCollectionSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return isSensitiveHeader(lower) || SENSITIVE_HEADER_RE.test(lower);
}

function isCollectionSensitiveQueryParam(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return isSensitiveQueryParam(trimmed) || SECRET_VAR_NAME_RE.test(trimmed);
}

function isSecretVarName(name: string, secretVarNames?: ReadonlySet<string>): boolean {
  const cleaned = normalizeVarName(name);
  if (!cleaned) return false;
  if (SECRET_VAR_NAME_RE.test(cleaned)) return true;
  if (secretVarNames && secretVarNames.has(cleaned.toLowerCase())) return true;
  const parts = cleaned.split(".");
  for (const part of parts) {
    if (SECRET_VAR_NAME_RE.test(part)) return true;
    if (secretVarNames && secretVarNames.has(part.toLowerCase())) return true;
  }
  return false;
}

function normalizeVarName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("_.")) return trimmed.slice(2).trim();
  return trimmed;
}

function isUnsafeVarPath(name: string): boolean {
  const cleaned = normalizeVarName(name);
  if (!cleaned) return true;
  for (const seg of cleaned.split(".")) {
    if (isUnsafeKey(seg.trim())) return true;
  }
  return false;
}

function recordSecretValue(secretValues: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  secretValues.add(trimmed);
  const schemeMatch = /^(?:Bearer|Basic|Token|Digest|ApiKey)\s+(.+)$/i.exec(trimmed);
  if (schemeMatch && schemeMatch[1].trim().length > 0) {
    secretValues.add(schemeMatch[1].trim());
  }
  if (trimmed.includes("=")) {
    for (const part of trimmed.split(";")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        const val = part.slice(eqIdx + 1).trim();
        if (val.length > 0) secretValues.add(val);
      }
    }
  }
}

function redactKnownSecrets(text: string, secretValues: ReadonlySet<string>): string {
  let out = text
    .replace(URL_USERINFO_RE, "$1[REDACTED]@")
    .replace(URL_USERONLY_RE, "$1[REDACTED]@")
    .replace(INLINE_AUTH_VALUE_RE, (match, scheme: string, val: string) =>
      val === "[REDACTED]" || /^\{\{[^{}]+\}\}$/.test(val) ? match : `${scheme} [REDACTED]`
    );
  const sorted = [...secretValues].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth >= MAX_SANITIZE_DEPTH) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (isUnsafeKey(key)) continue;
    out[key] = sanitizeJsonValue(src[key], depth + 1);
  }
  return out;
}

function synthesizeSchema(value: unknown, depth = 0): JsonSchema {
  if (depth >= MAX_JSON_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return { type: "array", items: value.length ? synthesizeSchema(value[0], depth + 1) : {} };
  }
  if (isObject(value)) {
    const entries = Object.entries(value)
      .filter(([k]) => !isUnsafeKey(k))
      .slice(0, MAX_JSON_SCHEMA_KEYS);
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of entries) {
      properties[k] = synthesizeSchema(v, depth + 1);
      required.push(k);
    }
    return { type: "object", required, properties };
  }
  if (Number.isInteger(value)) return { type: "integer" };
  return { type: typeof value };
}

function extractSafeBodySnippet(text: string, secretValues: ReadonlySet<string>): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const snippet = trimmed.slice(0, MAX_BODY_CONTAINS_SNIPPET);
    for (const secret of secretValues) {
      if (secret.length > 0 && snippet.includes(secret)) {
        return null;
      }
    }
    return snippet;
  }
  return null;
}

function slugify(text: unknown, fallback = "root"): string {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || fallback;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = slugify(base, "inv");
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

function normalizeTags(extra: string[], base: string[]): string[] {
  const out: string[] = [];
  for (const t of [...base, ...extra]) {
    const trimmed = t.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function stripSensitiveHeaders(
  headers: Record<string, string> | undefined,
  secretValues: Set<string>
): { safe: Record<string, string>; redacted: boolean } {
  if (!isObject(headers)) return { safe: {}, redacted: false };
  const candidate: Record<string, string> = {};
  let redacted = false;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || isUnsafeKey(key) || rawVal === undefined || rawVal === null) continue;
    const valStr = String(rawVal);
    if (isCollectionSensitiveHeader(key) || SENSITIVE_HEADER_VALUE_RE.test(valStr)) {
      redacted = true;
      recordSecretValue(secretValues, valStr);
      continue;
    }
    candidate[key] = valStr;
  }
  const safe = redactHeaders(candidate, "strip");
  if (Object.keys(safe).length < Object.keys(candidate).length) {
    redacted = true;
  }
  return { safe, redacted };
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) delete headers[k];
  }
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function sanitizeBaseUrl(rawBase: string | undefined): string {
  if (!rawBase || !rawBase.trim()) return "";
  try {
    const trimmed = rawBase.trim();
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const u = new URL(normalized);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.username = "";
    u.password = "";
    const basePath = u.pathname.replace(/\/+$/, "");
    return `${u.origin}${basePath}`;
  } catch {
    return "";
  }
}

function buildProbeUrl(baseUrl: string, pathname: string, query: Record<string, string>): string {
  const normalizedBase = /^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
  const baseObj = new URL(normalizedBase);
  baseObj.username = "";
  baseObj.password = "";
  const basePath = baseObj.pathname.replace(/\/+$/, "");
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const url = new URL(baseObj.origin);
  url.pathname = `${basePath}${cleanPath}` || "/";
  for (const [k, v] of Object.entries(query)) {
    if (!isUnsafeKey(k)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

async function defaultFetchJson(
  url: string,
  {
    method = "GET",
    headers = {},
    body,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
  }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponseObservation> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const upperMethod = method.toUpperCase();
  const canHaveBody = upperMethod !== "GET" && upperMethod !== "HEAD";
  const serializedBody =
    !canHaveBody || body === undefined || body === null
      ? undefined
      : typeof body === "string"
        ? body
        : JSON.stringify(body);
  try {
    const res = await fetch(url, {
      method: upperMethod,
      headers,
      body: serializedBody,
      signal: ctrl.signal
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? sanitizeJsonValue(JSON.parse(text)) : null;
    } catch {
      // non-JSON response body
    }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) {
      headersObj[k.toLowerCase()] = v;
    }
    return { status: res.status, headers: headersObj, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function validateInvariantsOrThrow(invariants: Invariant[], kind: string): void {
  const contract = {
    schemaVersion: "0.2.0",
    target: {
      name: kind,
      domains: ["api"],
      sources: [{ id: "src-1", kind, ref: "inline", meta: {} }]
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
      `${kind} ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

function interpolateSafeVars(
  template: string,
  ctx: VarContext,
  secretReplacement: string
): { value: string; hitSecret: boolean } {
  let out = template;
  let hitSecret = false;
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    out = out.replace(TEMPLATE_VAR_RE, (full, rawExpr: string) => {
      if (isUnsafeVarPath(rawExpr)) {
        return full;
      }
      const key = normalizeVarName(rawExpr);
      if (isSecretVarName(key, ctx.secretVarNames)) {
        hitSecret = true;
        return secretReplacement;
      }
      if (hasOwn(ctx.safeVars, key)) {
        changed = true;
        return ctx.safeVars[key];
      }
      return full;
    });
    if (!changed) break;
  }
  return { value: out, hitSecret };
}

function interpolateJsonValue(
  value: unknown,
  ctx: VarContext,
  depth = 0
): { value: unknown; hitSecret: boolean } {
  if (depth >= MAX_SANITIZE_DEPTH) return { value: null, hitSecret: false };
  if (typeof value === "string") {
    return interpolateSafeVars(value, ctx, "[REDACTED]");
  }
  if (Array.isArray(value)) {
    let hitSecret = false;
    const out = value.map((item) => {
      const r = interpolateJsonValue(item, ctx, depth + 1);
      if (r.hitSecret) hitSecret = true;
      return r.value;
    });
    return { value: out, hitSecret };
  }
  if (isObject(value)) {
    let hitSecret = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (isUnsafeKey(key)) continue;
      const r = interpolateJsonValue(value[key], ctx, depth + 1);
      if (r.hitSecret) hitSecret = true;
      out[key] = r.value;
    }
    return { value: out, hitSecret };
  }
  return { value, hitSecret: false };
}

function stripRawTemplateUrlSecrets(
  rawUrl: string,
  secretValues: Set<string>,
  secretVarNames: ReadonlySet<string>
): { sanitizedUrl: string; query: Record<string, string>; redactedSecrets: boolean } {
  let redactedSecrets = false;
  let cleaned = rawUrl.trim();

  // Strip basic-auth userinfo even if host contains templates
  cleaned = cleaned.replace(URL_USERINFO_RE, (_m, scheme: string, user: string, pass: string) => {
    redactedSecrets = true;
    try {
      recordSecretValue(secretValues, decodeURIComponent(user));
      recordSecretValue(secretValues, decodeURIComponent(pass));
    } catch {
      recordSecretValue(secretValues, user);
      recordSecretValue(secretValues, pass);
    }
    return scheme;
  });
  cleaned = cleaned.replace(URL_USERONLY_RE, (_m, scheme: string, user: string) => {
    redactedSecrets = true;
    try {
      recordSecretValue(secretValues, decodeURIComponent(user));
    } catch {
      recordSecretValue(secretValues, user);
    }
    return scheme;
  });

  // Separate hash and query
  const hashIdx = cleaned.indexOf("#");
  if (hashIdx >= 0) {
    cleaned = cleaned.slice(0, hashIdx);
  }
  const qIdx = cleaned.indexOf("?");
  const query: Record<string, string> = {};
  if (qIdx < 0) {
    return { sanitizedUrl: cleaned, query, redactedSecrets };
  }

  const basePart = cleaned.slice(0, qIdx);
  const rawQuery = cleaned.slice(qIdx + 1);
  const safeParams = new URLSearchParams();
  const parsedParams = new URLSearchParams(rawQuery);
  for (const [k, v] of parsedParams.entries()) {
    const trimmedKey = k.trim();
    if (!trimmedKey || isUnsafeKey(trimmedKey)) continue;
    if (
      isCollectionSensitiveQueryParam(trimmedKey) ||
      k.includes(SECRET_SENTINEL) ||
      v.includes(SECRET_SENTINEL) ||
      containsSecretPlaceholder(k, secretVarNames) ||
      containsSecretPlaceholder(v, secretVarNames)
    ) {
      redactedSecrets = true;
      recordSecretValue(secretValues, v);
      continue;
    }
    safeParams.append(k, v);
    query[k] = v;
  }
  const serialized = safeParams.toString();
  return {
    sanitizedUrl: serialized ? `${basePart}?${serialized}` : basePart,
    query,
    redactedSecrets
  };
}

function parseAndSanitizeUrl(
  rawUrl: string,
  ctx: VarContext,
  baseUrlOverride: string | undefined
): SanitizedUrlResult | null {
  const interp = interpolateSafeVars(rawUrl.trim(), ctx, SECRET_SENTINEL);
  let redactedSecrets = interp.hitSecret;
  let candidate = interp.value.trim();
  if (!candidate) return null;

  // Strip leading unresolved variable placeholder (e.g. {{ _.baseUrl }}/v1/users)
  const leadingVar = /^\{\{\s*([^{}\s][^{}]*?)\s*\}\}/.exec(candidate);
  if (leadingVar) {
    if (isSecretVarName(leadingVar[1], ctx.secretVarNames)) {
      redactedSecrets = true;
    }
    candidate = candidate.slice(leadingVar[0].length) || "/";
  } else if (candidate.startsWith(SECRET_SENTINEL)) {
    redactedSecrets = true;
    candidate = candidate.slice(SECRET_SENTINEL.length) || "/";
  }

  // Strip userinfo before URL parsing in case templates remain in host
  candidate = candidate.replace(URL_USERINFO_RE, (_m, scheme: string, user: string, pass: string) => {
    redactedSecrets = true;
    try {
      recordSecretValue(ctx.secretValues, decodeURIComponent(user));
      recordSecretValue(ctx.secretValues, decodeURIComponent(pass));
    } catch {
      recordSecretValue(ctx.secretValues, user);
      recordSecretValue(ctx.secretValues, pass);
    }
    return scheme;
  });
  candidate = candidate.replace(URL_USERONLY_RE, (_m, scheme: string, user: string) => {
    redactedSecrets = true;
    try {
      recordSecretValue(ctx.secretValues, decodeURIComponent(user));
    } catch {
      recordSecretValue(ctx.secretValues, user);
    }
    return scheme;
  });

  const safeBase = sanitizeBaseUrl(baseUrlOverride);
  let parsed: URL | null = null;
  let hasExplicitOrigin = false;

  const tryParse = (input: string): URL | null => {
    try {
      const u = new URL(input);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u;
    } catch {
      return null;
    }
  };

  if (/^https?:\/\//i.test(candidate)) {
    parsed = tryParse(candidate);
    if (parsed) {
      hasExplicitOrigin = true;
    } else {
      // Salvage path + query when authority contains unresolved template
      const authMatch = /^https?:\/\/[^/?#]*(.*)$/i.exec(candidate);
      const rest = authMatch?.[1] || "/";
      const fallbackOrigin = safeBase || "http://localhost";
      parsed = tryParse(`${fallbackOrigin}${rest.startsWith("/") || rest.startsWith("?") ? rest : `/${rest}`}`);
      hasExplicitOrigin = Boolean(safeBase);
    }
  } else if (candidate.startsWith("/") || candidate.startsWith("?")) {
    const base = safeBase || "http://localhost";
    const joined = candidate.startsWith("?") ? `${base}/${candidate}` : `${base}${candidate}`;
    parsed = tryParse(joined);
    hasExplicitOrigin = Boolean(safeBase);
  } else {
    // Schemeless host/path like "api.example.com/v1/items" or "localhost:3000/health"
    const hostPart = candidate.split(/[/?#]/)[0] || "";
    const isLocalHost =
      /^localhost(?::\d+)?$/i.test(hostPart) ||
      /^127\.0\.0\.1(?::\d+)?$/.test(hostPart) ||
      /^\[::1\](?::\d+)?$/.test(hostPart);
    const scheme = isLocalHost ? "http" : "https";
    parsed = tryParse(`${scheme}://${candidate}`);
    if (parsed && !TEMPLATE_VAR_TEST_RE.test(hostPart) && !hostPart.includes(SECRET_SENTINEL)) {
      hasExplicitOrigin = true;
    } else {
      const restMatch = /^[^/?#]*(.*)$/.exec(candidate);
      const rest = restMatch?.[1] || "/";
      const fallbackOrigin = safeBase || "http://localhost";
      parsed = tryParse(`${fallbackOrigin}${rest.startsWith("/") || rest.startsWith("?") ? rest : `/${rest}`}`);
      hasExplicitOrigin = Boolean(safeBase);
    }
  }

  if (!parsed) return null;

  if (parsed.username || parsed.password) {
    redactedSecrets = true;
    try {
      if (parsed.username) recordSecretValue(ctx.secretValues, decodeURIComponent(parsed.username));
      if (parsed.password) recordSecretValue(ctx.secretValues, decodeURIComponent(parsed.password));
    } catch {
      if (parsed.username) recordSecretValue(ctx.secretValues, parsed.username);
      if (parsed.password) recordSecretValue(ctx.secretValues, parsed.password);
    }
    parsed.username = "";
    parsed.password = "";
  }

  // Sanitize path segments
  let rawPathname = parsed.pathname || "/";
  try {
    rawPathname = decodeURIComponent(rawPathname);
  } catch {
    // keep original pathname
  }
  const pathSegments: string[] = [];
  for (const part of rawPathname.split("/").filter((s) => s.length > 0)) {
    if (part.includes(SECRET_SENTINEL)) {
      redactedSecrets = true;
      pathSegments.push("REDACTED");
      continue;
    }
    const cleanPart = part.replace(TEMPLATE_VAR_RE, (full, expr: string) => {
      if (isSecretVarName(expr, ctx.secretVarNames)) {
        redactedSecrets = true;
        return "REDACTED";
      }
      return "sample";
    });
    pathSegments.push(encodeURIComponent(cleanPart));
  }
  const pathname = pathSegments.length > 0 ? `/${pathSegments.join("/")}` : "/";

  // Sanitize query params
  const safeSearchParams = new URLSearchParams();
  const query: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    const trimmedKey = k.trim();
    if (!trimmedKey || isUnsafeKey(trimmedKey)) continue;
    if (
      isCollectionSensitiveQueryParam(trimmedKey) ||
      k.includes(SECRET_SENTINEL) ||
      v.includes(SECRET_SENTINEL) ||
      TEMPLATE_VAR_TEST_RE.test(k) ||
      (TEMPLATE_VAR_TEST_RE.test(v) && containsSecretPlaceholder(v, ctx.secretVarNames))
    ) {
      redactedSecrets = true;
      recordSecretValue(ctx.secretValues, v);
      continue;
    }
    safeSearchParams.append(k, v);
    query[k] = v;
  }

  const origin = hasExplicitOrigin ? parsed.origin : "";
  const searchStr = safeSearchParams.toString();
  const sanitizedUrl = origin
    ? `${origin}${pathname}${searchStr ? `?${searchStr}` : ""}`
    : `${pathname}${searchStr ? `?${searchStr}` : ""}`;

  return {
    origin,
    pathname,
    query,
    sanitizedUrl,
    hasExplicitOrigin,
    redactedSecrets
  };
}

function containsSecretPlaceholder(text: string, secretVarNames: ReadonlySet<string>): boolean {
  TEMPLATE_VAR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_VAR_RE.exec(text)) !== null) {
    if (isSecretVarName(match[1], secretVarNames)) return true;
  }
  return false;
}

function collectSecretsFromAuthObject(auth: unknown, secretValues: Set<string>): boolean {
  if (!isObject(auth)) return false;
  let found = false;
  const authType = typeof auth.type === "string" ? auth.type.trim().toLowerCase() : "";
  if (authType && authType !== "none") {
    found = true;
  }
  const secretFields = [
    "token",
    "password",
    "value",
    "key",
    "apiKey",
    "secret",
    "clientSecret",
    "accessToken",
    "refreshToken",
    "privateKey",
    "username"
  ];
  for (const field of secretFields) {
    if (hasOwn(auth, field) && typeof auth[field] === "string" && auth[field].trim().length > 0) {
      found = true;
      recordSecretValue(secretValues, auth[field]);
    }
  }
  return found;
}

// ============================================================================
// 1. Insomnia v4 Export Detection & Ingestor
// ============================================================================

export function isInsomniaExportDoc(doc: unknown): boolean {
  if (!isObject(doc)) return false;

  // Reject OpenAPI, Swagger, HAR, Postman, and vibecode contracts via own properties
  if (hasOwn(doc, "openapi") || hasOwn(doc, "swagger")) return false;
  if (hasOwn(doc, "paths") && isObject(doc.paths)) return false;
  if (hasOwn(doc, "log") && isObject(doc.log) && hasOwn(doc.log, "entries") && Array.isArray(doc.log.entries)) {
    return false;
  }
  if (hasOwn(doc, "invariants") || (hasOwn(doc, "contract") && isObject(doc.contract))) return false;
  if (hasOwn(doc, "info") && isObject(doc.info) && hasOwn(doc, "item") && Array.isArray(doc.item)) return false;

  if (!hasOwn(doc, "_type") || doc._type !== "export") return false;
  if (!hasOwn(doc, "__export_format")) return false;
  const fmt = doc.__export_format;
  if (typeof fmt !== "number" || !Number.isFinite(fmt) || fmt < 4) return false;

  if (!hasOwn(doc, "resources") || !Array.isArray(doc.resources)) return false;

  return doc.resources.some(
    (entry) =>
      isObject(entry) &&
      hasOwn(entry, "_type") &&
      (entry._type === "request" || entry._type === "environment" || entry._type === "base_environment")
  );
}

function flattenEnvData(
  obj: Record<string, unknown>,
  prefix: string,
  ctx: VarContext,
  depth = 0
): boolean {
  if (depth >= 8) return false;
  let redacted = false;
  for (const key of Object.keys(obj)) {
    if (isUnsafeKey(key)) continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const val = obj[key];
    if (isSecretVarName(fullKey, ctx.secretVarNames) || isSecretVarName(key, ctx.secretVarNames)) {
      ctx.secretVarNames.add(fullKey.toLowerCase());
      ctx.secretVarNames.add(key.toLowerCase());
      redacted = true;
      if (typeof val === "string") {
        recordSecretValue(ctx.secretValues, val);
      } else if (isObject(val)) {
        // Record nested secret values without storing them
        for (const v of Object.values(val)) {
          if (typeof v === "string") recordSecretValue(ctx.secretValues, v);
        }
      }
      continue;
    }
    if (isObject(val)) {
      if (flattenEnvData(val, fullKey, ctx, depth + 1)) redacted = true;
    } else if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      setSafeProp(ctx.safeVars, fullKey, String(val));
    }
  }
  return redacted;
}

function sortKeyNum(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) ? val : Number.POSITIVE_INFINITY;
}

function buildInsomniaEnvContext(resources: unknown[]): { ctx: VarContext; redactedSecrets: boolean } {
  const ctx: VarContext = {
    safeVars: createNullRecord<string>(),
    secretVarNames: new Set<string>(),
    secretValues: new Set<string>()
  };
  const envs: Array<{ res: Record<string, unknown>; index: number }> = [];
  const envIds = new Set<string>();

  resources.forEach((entry, index) => {
    if (!isObject(entry) || !hasOwn(entry, "_type")) return;
    if (entry._type === "environment" || entry._type === "base_environment") {
      envs.push({ res: entry, index });
      if (hasOwn(entry, "_id") && typeof entry._id === "string" && entry._id) {
        envIds.add(entry._id);
      }
    }
  });

  // Apply base environments first, then sub-environments deterministically
  envs.sort((a, b) => {
    const aIsBase =
      a.res._type === "base_environment" ||
      !hasOwn(a.res, "parentId") ||
      typeof a.res.parentId !== "string" ||
      !envIds.has(a.res.parentId);
    const bIsBase =
      b.res._type === "base_environment" ||
      !hasOwn(b.res, "parentId") ||
      typeof b.res.parentId !== "string" ||
      !envIds.has(b.res.parentId);
    if (aIsBase !== bIsBase) return aIsBase ? -1 : 1;
    const sa = sortKeyNum(hasOwn(a.res, "metaSortKey") ? a.res.metaSortKey : undefined);
    const sb = sortKeyNum(hasOwn(b.res, "metaSortKey") ? b.res.metaSortKey : undefined);
    if (sa !== sb) return sa - sb;
    const na = hasOwn(a.res, "name") && typeof a.res.name === "string" ? a.res.name : "";
    const nb = hasOwn(b.res, "name") && typeof b.res.name === "string" ? b.res.name : "";
    if (na !== nb) return na.localeCompare(nb);
    return a.index - b.index;
  });

  let redactedSecrets = false;
  for (const { res } of envs) {
    if (hasOwn(res, "data") && isObject(res.data)) {
      if (flattenEnvData(res.data, "", ctx, 0)) redactedSecrets = true;
    }
  }

  return { ctx, redactedSecrets };
}

function resolveInsomniaFolderTrail(
  parentId: unknown,
  groupMap: Record<string, { name: string; parentId: string | null }>
): string[] {
  const trail: string[] = [];
  const visited = new Set<string>();
  let curr = typeof parentId === "string" ? parentId : null;
  let depth = 0;

  while (curr && depth < MAX_FOLDER_DEPTH) {
    if (visited.has(curr) || !hasOwn(groupMap, curr)) break;
    visited.add(curr);
    const group = groupMap[curr];
    if (group.name) trail.unshift(group.name);
    curr = group.parentId;
    depth += 1;
  }

  return trail;
}

function parseInsomniaRequestBody(
  rawBody: unknown,
  ctx: VarContext
): { body: unknown; isJson: boolean; redacted: boolean } {
  if (!isObject(rawBody)) return { body: undefined, isJson: false, redacted: false };
  const mimeType =
    hasOwn(rawBody, "mimeType") && typeof rawBody.mimeType === "string"
      ? rawBody.mimeType.trim().toLowerCase()
      : "";

  if (mimeType.includes("application/x-www-form-urlencoded") && hasOwn(rawBody, "params") && Array.isArray(rawBody.params)) {
    const params = new URLSearchParams();
    let redacted = false;
    for (const entry of rawBody.params) {
      if (!isObject(entry) || (hasOwn(entry, "disabled") && entry.disabled === true)) continue;
      const rawName = hasOwn(entry, "name") && typeof entry.name === "string" ? entry.name.trim() : "";
      const rawVal =
        hasOwn(entry, "value") && entry.value !== undefined && entry.value !== null ? String(entry.value) : "";
      if (!rawName || isUnsafeKey(rawName)) continue;
      if (
        isCollectionSensitiveQueryParam(rawName) ||
        containsSecretPlaceholder(rawName, ctx.secretVarNames) ||
        containsSecretPlaceholder(rawVal, ctx.secretVarNames)
      ) {
        redacted = true;
        recordSecretValue(ctx.secretValues, rawVal);
        continue;
      }
      const interpName = interpolateSafeVars(rawName, ctx, SECRET_SENTINEL);
      const interpVal = interpolateSafeVars(rawVal, ctx, SECRET_SENTINEL);
      if (interpName.hitSecret || interpVal.hitSecret) {
        redacted = true;
        continue;
      }
      params.append(interpName.value, interpVal.value);
    }
    const serialized = params.toString();
    return { body: serialized || undefined, isJson: false, redacted };
  }

  const rawText = hasOwn(rawBody, "text") && typeof rawBody.text === "string" ? rawBody.text : "";
  if (!rawText.trim()) return { body: undefined, isJson: false, redacted: false };

  const interp = interpolateSafeVars(rawText, ctx, "[REDACTED]");
  const trimmed = interp.value.trim();
  const isGraphqlMime = mimeType.includes("graphql");
  const looksJson =
    isGraphqlMime ||
    mimeType.includes("json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");

  if (looksJson) {
    try {
      const parsed = sanitizeJsonValue(JSON.parse(trimmed));
      return { body: parsed, isJson: true, redacted: interp.hitSecret };
    } catch {
      return { body: interp.value, isJson: false, redacted: interp.hitSecret };
    }
  }

  return { body: interp.value, isJson: false, redacted: interp.hitSecret };
}

function parseJsonOrYamlDoc(rawText: string, fileExt: string): unknown {
  const text = stripBom(rawText);
  const trimmed = text.trim();
  if (!trimmed) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "Insomnia export input is empty");
  }
  const preferJson = fileExt === ".json" || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (preferJson) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch (jsonErr: unknown) {
      if (fileExt === ".json") {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `Invalid JSON in Insomnia export: ${errorMessage(jsonErr)}`
        );
      }
      try {
        return parseYaml(text);
      } catch (yamlErr: unknown) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `Invalid JSON/YAML in Insomnia export: ${errorMessage(yamlErr)}`
        );
      }
    }
  }

  try {
    return parseYaml(text);
  } catch (yamlErr: unknown) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        `Invalid YAML in Insomnia export: ${errorMessage(yamlErr)}`
      );
    }
  }
}

export async function importInsomniaExport(
  source: string,
  options: IngestOptions = {},
  deps: IngestDeps = {}
): Promise<IngestResult> {
  if (typeof source !== "string" || !source.trim()) {
    throw new VibecodeError("TARGET_MISSING", "Insomnia ingestor requires a file path or inline JSON/YAML export");
  }

  const cwd = options.cwd || process.cwd();
  const trimmedSource = source.trim();
  let rawText = "";
  let isFileSource = false;
  let fileExt = "";

  if (!/[\r\n]/.test(trimmedSource)) {
    const candidatePath = path.resolve(cwd, trimmedSource);
    const ext = path.extname(candidatePath).toLowerCase();
    let stat: fs.Stats | null = null;
    try {
      if (fs.existsSync(candidatePath)) {
        stat = fs.statSync(candidatePath);
      }
    } catch {
      stat = null;
    }

    if (stat) {
      if (!stat.isFile()) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Insomnia source is not a regular file: ${trimmedSource}`);
      }
      if (stat.size > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Insomnia export exceeds maximum size of ${MAX_SOURCE_BYTES} bytes`
        );
      }
      isFileSource = true;
      fileExt = ext;
      try {
        rawText = fs.readFileSync(candidatePath, "utf8");
      } catch (err: unknown) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Failed to read Insomnia export: ${errorMessage(err)}`);
      }
    } else if (
      (ext === ".json" || ext === ".yaml" || ext === ".yml") &&
      !trimmedSource.startsWith("{") &&
      !trimmedSource.includes("_type:")
    ) {
      throw new VibecodeError("TARGET_MISSING", `Insomnia export file not found: ${trimmedSource}`);
    }
  }

  if (!isFileSource) {
    if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Inline Insomnia export exceeds maximum size of ${MAX_SOURCE_BYTES} bytes`
      );
    }
    rawText = source;
  }

  const doc = parseJsonOrYamlDoc(rawText, fileExt);
  if (!isInsomniaExportDoc(doc)) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "Input is not a valid Insomnia v4 export document");
  }

  const resources = (doc as Record<string, unknown>).resources as unknown[];
  const { ctx, redactedSecrets: envRedacted } = buildInsomniaEnvContext(resources);
  let anyRedactedSecrets = envRedacted;

  let workspaceName = "";
  const groupMap = createNullRecord<{ name: string; parentId: string | null }>();
  const rawRequests: Array<{ res: Record<string, unknown>; index: number }> = [];

  resources.forEach((entry, index) => {
    if (!isObject(entry) || !hasOwn(entry, "_type")) return;
    if (entry._type === "workspace" && !workspaceName && hasOwn(entry, "name") && typeof entry.name === "string") {
      workspaceName = entry.name.trim();
    } else if (entry._type === "request_group" && hasOwn(entry, "_id") && typeof entry._id === "string") {
      const name = hasOwn(entry, "name") && typeof entry.name === "string" ? entry.name.trim() : "";
      const parentId =
        hasOwn(entry, "parentId") && typeof entry.parentId === "string" && entry.parentId.trim()
          ? entry.parentId.trim()
          : null;
      setSafeProp(groupMap, entry._id, { name, parentId });
    } else if (entry._type === "request") {
      rawRequests.push({ res: entry, index });
    }
  });

  // Deterministic ordering by metaSortKey, then name, then _id, then index
  rawRequests.sort((a, b) => {
    const sa = sortKeyNum(hasOwn(a.res, "metaSortKey") ? a.res.metaSortKey : undefined);
    const sb = sortKeyNum(hasOwn(b.res, "metaSortKey") ? b.res.metaSortKey : undefined);
    if (sa !== sb) return sa - sb;
    const na = hasOwn(a.res, "name") && typeof a.res.name === "string" ? a.res.name : "";
    const nb = hasOwn(b.res, "name") && typeof b.res.name === "string" ? b.res.name : "";
    if (na !== nb) return na.localeCompare(nb);
    const ia = hasOwn(a.res, "_id") && typeof a.res._id === "string" ? a.res._id : "";
    const ib = hasOwn(b.res, "_id") && typeof b.res._id === "string" ? b.res._id : "";
    if (ia !== ib) return ia.localeCompare(ib);
    return a.index - b.index;
  });

  const includeMutating = options.includeMutating === true;
  const offline = options.offline === true;
  const baseUrlOverride =
    typeof options.baseUrl === "string" && options.baseUrl.trim() ? options.baseUrl.trim() : "";
  const globalHeaders = isObject(options.headers) ? options.headers : undefined;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const doFetch = deps.fetchJson || defaultFetchJson;

  if (globalHeaders) {
    for (const [k, v] of Object.entries(globalHeaders)) {
      if (isCollectionSensitiveHeader(k) && typeof v === "string") {
        recordSecretValue(ctx.secretValues, v);
      }
    }
  }

  const warnings: Diagnostic[] = [];
  const invariants: Invariant[] = [];
  const usedIds = new Set<string>();
  let skippedMutatingCount = 0;
  let truncatedByCap = false;
  let firstOrigin = "";

  for (const { res } of rawRequests) {
    // Always scrub authentication secrets even for skipped requests
    if (hasOwn(res, "authentication") && collectSecretsFromAuthObject(res.authentication, ctx.secretValues)) {
      anyRedactedSecrets = true;
    }

    const rawMethod =
      hasOwn(res, "method") && typeof res.method === "string" && res.method.trim()
        ? res.method.trim().toUpperCase()
        : "GET";
    if (!ALL_HTTP_METHODS.has(rawMethod)) continue;

    if (MUTATING_METHODS.has(rawMethod) && !includeMutating) {
      skippedMutatingCount += 1;
      continue;
    }

    if (invariants.length >= MAX_REQUESTS) {
      truncatedByCap = true;
      break;
    }

    const reqName = hasOwn(res, "name") && typeof res.name === "string" ? res.name.trim() : "";
    const folderTrail = resolveInsomniaFolderTrail(
      hasOwn(res, "parentId") ? res.parentId : null,
      groupMap
    );

    const rawUrl = hasOwn(res, "url") && typeof res.url === "string" ? res.url : "";
    const parsedUrl = parseAndSanitizeUrl(rawUrl, ctx, baseUrlOverride || undefined);
    if (!parsedUrl) {
      warnings.push({
        code: "BRIDGE_FORMAT_WARNING",
        message: `Skipped Insomnia request "${[...folderTrail, reqName || rawMethod].join(" / ")}" with missing or invalid URL.`
      });
      continue;
    }
    if (parsedUrl.redactedSecrets) anyRedactedSecrets = true;
    if (!firstOrigin && parsedUrl.origin) firstOrigin = parsedUrl.origin;

    // Merge Insomnia parameters (query params)
    const query: Record<string, string> = { ...parsedUrl.query };
    if (hasOwn(res, "parameters") && Array.isArray(res.parameters)) {
      for (const param of res.parameters) {
        if (!isObject(param) || (hasOwn(param, "disabled") && param.disabled === true)) continue;
        const rawKey = hasOwn(param, "name") && typeof param.name === "string" ? param.name.trim() : "";
        const rawVal =
          hasOwn(param, "value") && param.value !== undefined && param.value !== null ? String(param.value) : "";
        if (!rawKey || isUnsafeKey(rawKey)) continue;
        if (
          isCollectionSensitiveQueryParam(rawKey) ||
          containsSecretPlaceholder(rawKey, ctx.secretVarNames) ||
          containsSecretPlaceholder(rawVal, ctx.secretVarNames)
        ) {
          anyRedactedSecrets = true;
          recordSecretValue(ctx.secretValues, rawVal);
          continue;
        }
        const kInterp = interpolateSafeVars(rawKey, ctx, SECRET_SENTINEL);
        const vInterp = interpolateSafeVars(rawVal, ctx, SECRET_SENTINEL);
        const resolvedKey = kInterp.value.trim();
        if (resolvedKey && isUnsafeKey(resolvedKey)) continue;
        if (kInterp.hitSecret || vInterp.hitSecret || isCollectionSensitiveQueryParam(resolvedKey)) {
          anyRedactedSecrets = true;
          recordSecretValue(ctx.secretValues, rawVal);
          continue;
        }
        if (resolvedKey) {
          query[resolvedKey] = vInterp.value;
        }
      }
    }

    // Collect & sanitize request headers
    const rawSafeHeaders: Record<string, string> = {};
    if (hasOwn(res, "headers") && Array.isArray(res.headers)) {
      for (const hdr of res.headers) {
        if (!isObject(hdr) || (hasOwn(hdr, "disabled") && hdr.disabled === true)) continue;
        const rawKey = hasOwn(hdr, "name") && typeof hdr.name === "string" ? hdr.name.trim() : "";
        const rawVal =
          hasOwn(hdr, "value") && hdr.value !== undefined && hdr.value !== null ? String(hdr.value) : "";
        if (!rawKey || isUnsafeKey(rawKey)) continue;
        if (
          isCollectionSensitiveHeader(rawKey) ||
          SENSITIVE_HEADER_VALUE_RE.test(rawVal) ||
          containsSecretPlaceholder(rawKey, ctx.secretVarNames) ||
          containsSecretPlaceholder(rawVal, ctx.secretVarNames)
        ) {
          anyRedactedSecrets = true;
          recordSecretValue(ctx.secretValues, rawVal);
          continue;
        }
        const vInterp = interpolateSafeVars(rawVal, ctx, SECRET_SENTINEL);
        if (vInterp.hitSecret || vInterp.value.includes(SECRET_SENTINEL) || SENSITIVE_HEADER_VALUE_RE.test(vInterp.value)) {
          anyRedactedSecrets = true;
          recordSecretValue(ctx.secretValues, vInterp.value);
          continue;
        }
        rawSafeHeaders[rawKey] = vInterp.value;
      }
    }

    const { body, isJson, redacted: bodyRedacted } = parseInsomniaRequestBody(
      hasOwn(res, "body") ? res.body : undefined,
      ctx
    );
    if (bodyRedacted) anyRedactedSecrets = true;
    if (isJson && body !== undefined && !hasHeaderCaseInsensitive(rawSafeHeaders, "content-type")) {
      rawSafeHeaders["content-type"] = "application/json";
    }

    const probeHeaders = mergeHeaders(rawSafeHeaders, globalHeaders);
    deleteHeaderCaseInsensitive(probeHeaders, "host");

    const { safe: persistedHeaders, redacted: mergedRedacted } = stripSensitiveHeaders(
      mergeHeaders(rawSafeHeaders, globalHeaders),
      ctx.secretValues
    );
    deleteHeaderCaseInsensitive(persistedHeaders, "host");
    if (mergedRedacted) anyRedactedSecrets = true;

    const effectiveProbeBase = sanitizeBaseUrl(baseUrlOverride) || parsedUrl.origin;
    let observed: HttpResponseObservation | null = null;
    let probeFailed: unknown = null;

    if (!offline && effectiveProbeBase) {
      const probeUrl = buildProbeUrl(effectiveProbeBase, parsedUrl.pathname, query);
      try {
        observed = await doFetch(probeUrl, {
          method: rawMethod,
          headers: probeHeaders,
          body,
          timeoutMs
        });
      } catch (err: unknown) {
        probeFailed = err;
      }
    }

    const expected: InvariantExpected = {};
    if (observed) {
      expected.status = observed.status;
      if (observed.json !== null && (isObject(observed.json) || Array.isArray(observed.json))) {
        expected.jsonSchema = synthesizeSchema(observed.json);
        if (isObject(observed.json)) {
          expected.jsonSubset = observed.json;
        }
      } else if (observed.text.trim().length > 0) {
        const snippet = extractSafeBodySnippet(observed.text, ctx.secretValues);
        if (snippet) expected.bodyContains = [snippet];
      }
    } else {
      expected.status = 200;
      if (offline) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Offline spec-only mode: emitted ${rawMethod} ${parsedUrl.pathname} without live HTTP probe.`
        });
      } else if (!effectiveProbeBase) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `No reachable baseUrl for ${rawMethod} ${parsedUrl.pathname}; emitted spec-only status 200.`
        });
      } else {
        const safeErr = redactKnownSecrets(
          probeFailed ? errorMessage(probeFailed) : "unknown error",
          ctx.secretValues
        );
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live probe failed for ${rawMethod} ${parsedUrl.pathname}; fell back to spec-only status 200: ${safeErr}`
        });
      }
    }

    const input: InvariantInput = {
      method: rawMethod,
      path: parsedUrl.pathname,
      ...(Object.keys(query).length > 0 ? { query } : {}),
      ...(Object.keys(persistedHeaders).length > 0 ? { headers: persistedHeaders } : {}),
      ...(body !== undefined ? { body } : {})
    };

    const breadcrumbParts = [...folderTrail, ...(reqName ? [reqName] : [])];
    const breadcrumb = breadcrumbParts.join(" / ");
    const description = breadcrumb
      ? `Insomnia ${breadcrumb} (${rawMethod} ${parsedUrl.pathname}) matches ${observed ? "observed" : "spec-only"} HTTP contract`
      : `Insomnia ${rawMethod} ${parsedUrl.pathname} matches ${observed ? "observed" : "spec-only"} HTTP contract`;
    const folderTags = folderTrail.map((f) => slugify(f)).filter(Boolean);
    const idSeed =
      breadcrumbParts.length > 0
        ? `${rawMethod.toLowerCase()}-${breadcrumbParts.join("-")}`
        : `${rawMethod.toLowerCase()}-${parsedUrl.pathname}`;

    invariants.push({
      id: uniqueId(`inv-insomnia-${slugify(idSeed)}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description,
      tags: normalizeTags(folderTags, ["api", "insomnia", rawMethod.toLowerCase()]),
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  }

  if (skippedMutatingCount > 0) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Skipped ${skippedMutatingCount} mutating Insomnia request(s) (POST/PUT/PATCH/DELETE); pass includeMutating: true to include them.`,
      details: { skippedMutatingCount }
    });
  }
  if (truncatedByCap) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Insomnia export exceeded maximum of ${MAX_REQUESTS} emitted invariants; remaining requests were skipped.`
    });
  }

  validateInvariantsOrThrow(invariants, "insomnia");

  const safeBaseUrl = sanitizeBaseUrl(baseUrlOverride) || firstOrigin || undefined;

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "insomnia",
        ref: isFileSource ? trimmedSource : safeBaseUrl || "inline",
        meta: {
          ...(workspaceName ? { collectionName: workspaceName } : {}),
          ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
          requestCount: rawRequests.length,
          ...(anyRedactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}

// ============================================================================
// 2. Bruno (.bru & Collection Directory) Detection, Parser & Ingestor
// ============================================================================

function stripInlineLineComment(value: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (inSingle) {
      if (ch === "\\" && i + 1 < value.length) {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < value.length) {
        i += 1;
      } else if (ch === "\"") {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === "\"") {
      inDouble = true;
    } else if (
      ch === "/" &&
      value[i + 1] === "/" &&
      (i === 0 || value[i - 1] === " " || value[i - 1] === "\t")
    ) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function scanBrunoBlocks(normalizedText: string): RawBrunoBlock[] {
  const lines = normalizedText.split("\n");
  const blocks: RawBrunoBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//")) {
      i += 1;
      continue;
    }

    const headerMatch = BRUNO_BLOCK_HEADER_RE.exec(trimmed);
    if (!headerMatch) {
      i += 1;
      continue;
    }

    const blockName = headerMatch[1].toLowerCase();
    const openChar = headerMatch[2];
    const headerIndent = line.length - line.trimStart().length;
    const kind: "brace" | "bracket" = openChar === "{" ? "brace" : "bracket";
    const closeChar = kind === "brace" ? "}" : "]";
    const isRawTextBlock =
      blockName === "body:text" ||
      blockName === "body:xml" ||
      blockName === "body:sparql" ||
      blockName === "docs";
    const isStructuredCodeBlock =
      blockName === "body:json" ||
      blockName === "body:graphql" ||
      blockName === "body:graphql:vars";

    i += 1;
    const bodyLines: string[] = [];
    let depth = 1;
    let inDouble = false;
    let inTripleDouble = false;

    while (i < lines.length && depth > 0) {
      const curLine = lines[i];
      const curIndent = curLine.length - curLine.trimStart().length;
      const curTrimmed = curLine.trim();

      if (isRawTextBlock || (kind === "brace" && !isStructuredCodeBlock)) {
        // Key-value and raw text blocks close on a closing '}' at or outside the block header's indent
        if (curIndent <= headerIndent && curTrimmed === "}") {
          depth = 0;
          i += 1;
          break;
        }
        bodyLines.push(curLine);
        i += 1;
        continue;
      }

      if (kind === "bracket") {
        let closedOnLine = false;
        for (let c = 0; c < curLine.length; c += 1) {
          const ch = curLine[c];
          if (ch === "/" && curLine[c + 1] === "/") break;
          if (ch === "[") depth += 1;
          else if (ch === "]") {
            depth -= 1;
            if (depth === 0) {
              const beforeClose = curLine.slice(0, c);
              if (beforeClose.trim().length > 0) bodyLines.push(beforeClose);
              closedOnLine = true;
              break;
            }
          }
        }
        if (!closedOnLine) bodyLines.push(curLine);
        i += 1;
        continue;
      }

      // Structured JSON/GraphQL brace block with string-aware nested brace tracking
      let closedAt = -1;
      for (let c = 0; c < curLine.length; c += 1) {
        const ch = curLine[c];
        if (inTripleDouble) {
          if (ch === "\"" && curLine[c + 1] === "\"" && curLine[c + 2] === "\"") {
            inTripleDouble = false;
            c += 2;
          }
          continue;
        }
        if (inDouble) {
          if (ch === "\\" && c + 1 < curLine.length) {
            c += 1;
          } else if (ch === "\"") {
            inDouble = false;
          }
          continue;
        }
        if (blockName === "body:graphql" && ch === "#") {
          break;
        }
        if (blockName === "body:graphql" && ch === "\"" && curLine[c + 1] === "\"" && curLine[c + 2] === "\"") {
          inTripleDouble = true;
          c += 2;
          continue;
        }
        if (ch === "\"") {
          inDouble = true;
          continue;
        }

        if (ch === "{") {
          depth += 1;
        } else if (ch === closeChar) {
          depth -= 1;
          if (depth === 0) {
            closedAt = c;
            break;
          }
        }
      }

      if (closedAt >= 0) {
        const before = curLine.slice(0, closedAt);
        if (before.trim().length > 0) bodyLines.push(before);
        i += 1;
        break;
      }

      bodyLines.push(curLine);
      i += 1;
    }

    blocks.push({
      name: blockName,
      kind,
      content: bodyLines.join("\n")
    });
  }

  return blocks;
}

function parseBrunoKeyValueBlock(content: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("~")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    if (!key || key.startsWith("~") || isUnsafeKey(key)) continue;
    const value = stripInlineLineComment(trimmed.slice(colonIdx + 1)).trim();
    entries.push({ key, value });
  }
  return entries;
}

function parseBrunoSecretList(content: string): string[] {
  const names: string[] = [];
  for (const rawLine of content.split("\n")) {
    const clean = stripInlineLineComment(rawLine).trim();
    if (!clean) continue;
    for (const part of clean.split(",")) {
      const name = part.trim().replace(/^["']|["']$/g, "");
      if (name && !name.startsWith("~") && !isUnsafeKey(name)) {
        names.push(name);
      }
    }
  }
  return names;
}

function dedentBlockText(content: string): string {
  const lines = content.split("\n");
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) return "";
  let minIndent = Number.POSITIVE_INFINITY;
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = /^(\s*)/.exec(l);
    const indent = m ? m[1].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) {
    return lines.join("\n");
  }
  return lines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l.trimStart())).join("\n");
}

function parseBrunoScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return sanitizeJsonValue(JSON.parse(trimmed));
    } catch {
      // fall through
    }
  }
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseBrunoAssertions(content: string): Array<{ expr: string; op?: string; value?: unknown }> {
  const assertions: Array<{ expr: string; op?: string; value?: unknown }> = [];
  for (const { key: expr, value: rhs } of parseBrunoKeyValueBlock(content)) {
    if (!rhs) {
      assertions.push({ expr });
      continue;
    }
    const opMatch = BRUNO_ASSERT_OP_RE.exec(rhs);
    if (opMatch) {
      const op = opMatch[1];
      const valStr = (opMatch[2] || "").trim();
      const parsedVal = valStr ? parseBrunoScalar(valStr) : undefined;
      assertions.push({
        expr,
        op,
        ...(parsedVal !== undefined ? { value: parsedVal } : {})
      });
    } else {
      assertions.push({
        expr,
        value: parseBrunoScalar(rhs)
      });
    }
  }
  return assertions;
}

export function isBrunoFileText(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const normalized = normalizeNewlines(text);
  const trimmed = normalized.trimStart();

  // Reject JSON, HTML, cURL, shell scripts, OpenAPI/Swagger, GraphQL SDL
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("<") ||
    trimmed.startsWith("#!") ||
    /^curl\s/i.test(trimmed) ||
    /^(?:openapi|swagger)\s*:/im.test(trimmed) ||
    /^\s*(?:type\s+Query|schema)\s*\{/m.test(trimmed)
  ) {
    return false;
  }

  const head = normalized.length > MAX_SOURCE_BYTES ? normalized.slice(0, 65_536) : normalized;
  const blocks = scanBrunoBlocks(head);
  let hasMeta = false;
  let hasMethodWithUrl = false;

  for (const block of blocks) {
    if (block.kind !== "brace") continue;
    if (block.name === "meta") {
      hasMeta = true;
    } else if (ALL_HTTP_METHODS.has(block.name.toUpperCase())) {
      const kvs = parseBrunoKeyValueBlock(block.content);
      if (kvs.some((kv) => kv.key.toLowerCase() === "url" && kv.value.length > 0)) {
        hasMethodWithUrl = true;
      }
    }
  }

  return hasMeta && hasMethodWithUrl;
}

export function isBrunoCollectionDir(dirPath: string): boolean {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;

    // Check bruno.json first
    const brunoJsonPath = path.join(dirPath, "bruno.json");
    if (fs.existsSync(brunoJsonPath)) {
      const bStat = fs.statSync(brunoJsonPath);
      if (bStat.isFile() && bStat.size <= MAX_SOURCE_BYTES) {
        try {
          const parsed: unknown = JSON.parse(stripBom(fs.readFileSync(brunoJsonPath, "utf8")));
          if (
            isObject(parsed) &&
            ((hasOwn(parsed, "type") && parsed.type === "collection") ||
              (hasOwn(parsed, "name") && typeof parsed.name === "string" && parsed.name.trim().length > 0) ||
              (hasOwn(parsed, "version") && typeof parsed.version === "string"))
          ) {
            return true;
          }
        } catch {
          // ignore invalid bruno.json and check .bru files below
        }
      }
    }

    // Shallow check for .bru files without scanning node_modules/.git
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".bru")) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function parseBrunoFileInternal(text: string): InternalBrunoParseResult {
  if (typeof text !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", "Bruno .bru input must be a string");
  }
  const normalized = normalizeNewlines(text);
  if (Buffer.byteLength(normalized, "utf8") > MAX_SOURCE_BYTES) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Bruno .bru input exceeds maximum size of ${MAX_SOURCE_BYTES} bytes`
    );
  }

  const blocks = scanBrunoBlocks(normalized);
  const meta: { name?: string; type?: string; seq?: number } = {};
  let method = "";
  let rawUrl = "";
  let methodBodyHint = "";
  let hasAuth = false;
  let redactedSecrets = false;

  const secretValues = new Set<string>();
  const secretVarNames = new Set<string>();
  const rawHeaders: Record<string, string> = {};
  const rawQuery: Record<string, string> = {};
  const rawVars: Record<string, string> = {};
  const assertions: Array<{ expr: string; op?: string; value?: unknown }> = [];

  let bodyType: "json" | "text" | "graphql" | "none" = "none";
  let body: unknown = undefined;
  let graphqlVariables: Record<string, unknown> | undefined = undefined;

  // First pass: collect vars:secret so they are excluded from vars
  for (const block of blocks) {
    if (block.name === "vars:secret") {
      for (const secretName of parseBrunoSecretList(block.content)) {
        secretVarNames.add(secretName.toLowerCase());
      }
      redactedSecrets = true;
    }
  }

  for (const block of blocks) {
    if (block.kind === "bracket") continue;

    if (block.name === "meta") {
      for (const { key, value } of parseBrunoKeyValueBlock(block.content)) {
        const lower = key.toLowerCase();
        if (lower === "name" && value) meta.name = value;
        else if (lower === "type" && value) meta.type = value;
        else if (lower === "seq" && value) {
          const n = Number(value);
          if (Number.isFinite(n)) meta.seq = n;
        }
      }
      continue;
    }

    if (ALL_HTTP_METHODS.has(block.name.toUpperCase()) && !method) {
      method = block.name.toUpperCase();
      for (const { key, value } of parseBrunoKeyValueBlock(block.content)) {
        const lower = key.toLowerCase();
        if (lower === "url") rawUrl = value;
        else if (lower === "body") methodBodyHint = value.toLowerCase();
        else if (lower === "auth") {
          const authMode = value.toLowerCase();
          if (authMode && authMode !== "none" && authMode !== "inherit") {
            hasAuth = true;
          }
        }
      }
      continue;
    }

    if (BRUNO_AUTH_BLOCKS.has(block.name)) {
      hasAuth = true;
      redactedSecrets = true;
      for (const { value } of parseBrunoKeyValueBlock(block.content)) {
        recordSecretValue(secretValues, value);
      }
      continue;
    }

    if (block.name === "headers") {
      for (const { key, value } of parseBrunoKeyValueBlock(block.content)) {
        if (isCollectionSensitiveHeader(key) || SENSITIVE_HEADER_VALUE_RE.test(value)) {
          hasAuth = true;
          redactedSecrets = true;
          recordSecretValue(secretValues, value);
          continue;
        }
        if (containsSecretPlaceholder(value, secretVarNames)) {
          redactedSecrets = true;
          continue;
        }
        rawHeaders[key] = value;
      }
      continue;
    }

    if (block.name === "params:query" || block.name === "query") {
      for (const { key, value } of parseBrunoKeyValueBlock(block.content)) {
        if (isCollectionSensitiveQueryParam(key) || containsSecretPlaceholder(value, secretVarNames)) {
          redactedSecrets = true;
          recordSecretValue(secretValues, value);
          continue;
        }
        rawQuery[key] = value;
      }
      continue;
    }

    if (block.name === "vars:pre-request" || block.name === "vars") {
      for (const { key, value } of parseBrunoKeyValueBlock(block.content)) {
        if (isSecretVarName(key, secretVarNames)) {
          secretVarNames.add(key.toLowerCase());
          redactedSecrets = true;
          recordSecretValue(secretValues, value);
          continue;
        }
        rawVars[key] = value;
      }
      continue;
    }

    if (block.name === "assert") {
      assertions.push(...parseBrunoAssertions(block.content));
      continue;
    }

    if (block.name === "body:graphql") {
      const gqlText = dedentBlockText(block.content);
      bodyType = "graphql";
      body = gqlText;
      continue;
    }

    if (block.name === "body:graphql:vars") {
      const rawVarsText = dedentBlockText(block.content);
      if (rawVarsText) {
        try {
          const parsed = sanitizeJsonValue(JSON.parse(rawVarsText));
          if (isObject(parsed)) {
            graphqlVariables = parsed;
          }
        } catch {
          // ignore malformed GraphQL vars JSON
        }
      }
      continue;
    }

    if (block.name === "body:json") {
      const rawJsonText = dedentBlockText(block.content);
      bodyType = "json";
      if (rawJsonText) {
        try {
          body = sanitizeJsonValue(JSON.parse(rawJsonText));
        } catch {
          body = rawJsonText;
        }
      }
      continue;
    }

    if (block.name === "body:text") {
      bodyType = "text";
      body = dedentBlockText(block.content);
      continue;
    }
  }

  if (!method || !rawUrl) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "Bruno .bru file must contain an HTTP method block (get/post/put/patch/delete/head/options) with a url"
    );
  }

  if (bodyType === "none" && (methodBodyHint === "json" || methodBodyHint === "text" || methodBodyHint === "graphql")) {
    bodyType = methodBodyHint;
  }

  // Strip secrets from URL and merge non-sensitive query params
  const urlSanitized = stripRawTemplateUrlSecrets(rawUrl, secretValues, secretVarNames);
  if (urlSanitized.redactedSecrets) redactedSecrets = true;
  const mergedQuery: Record<string, string> = { ...urlSanitized.query, ...rawQuery };

  const { safe: safeHeaders, redacted: headersRedacted } = stripSensitiveHeaders(rawHeaders, secretValues);
  if (headersRedacted) redactedSecrets = true;

  const request: ParsedBrunoRequest = {
    meta,
    method,
    url: urlSanitized.sanitizedUrl,
    headers: safeHeaders,
    query: mergedQuery,
    bodyType,
    ...(body !== undefined ? { body } : {}),
    ...(graphqlVariables !== undefined ? { graphqlVariables } : {}),
    assertions,
    vars: rawVars,
    hasAuth
  };

  return { request, secretValues, secretVarNames, redactedSecrets };
}

export function parseBrunoFile(text: string): ParsedBrunoRequest {
  return parseBrunoFileInternal(text).request;
}

function loadBrunoEnvironmentVars(dirPath: string, ctx: VarContext): boolean {
  const envDir = path.join(dirPath, "environments");
  let redacted = false;
  try {
    if (!fs.existsSync(envDir) || !fs.statSync(envDir).isDirectory()) return false;
    const files = fs
      .readdirSync(envDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".bru"))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of files) {
      const fullPath = path.join(envDir, fileName);
      const st = fs.statSync(fullPath);
      if (st.size > MAX_SOURCE_BYTES) continue;
      const content = normalizeNewlines(fs.readFileSync(fullPath, "utf8"));
      const blocks = scanBrunoBlocks(content);
      // Collect vars:secret first
      for (const block of blocks) {
        if (block.name === "vars:secret") {
          for (const secretName of parseBrunoSecretList(block.content)) {
            ctx.secretVarNames.add(secretName.toLowerCase());
            // Remove any previously loaded value if marked secret
            for (const existingKey of Object.keys(ctx.safeVars)) {
              if (existingKey.toLowerCase() === secretName.toLowerCase()) {
                recordSecretValue(ctx.secretValues, ctx.safeVars[existingKey]);
                delete ctx.safeVars[existingKey];
              }
            }
          }
          redacted = true;
        }
      }
      // Collect non-secret vars
      for (const block of blocks) {
        if (block.kind === "brace" && block.name === "vars") {
          for (const { key, value } of parseBrunoKeyValueBlock(block.content)) {
            if (isSecretVarName(key, ctx.secretVarNames)) {
              ctx.secretVarNames.add(key.toLowerCase());
              recordSecretValue(ctx.secretValues, value);
              redacted = true;
              continue;
            }
            setSafeProp(ctx.safeVars, key, value);
          }
        }
      }
    }
  } catch {
    // ignore unreadable environments directory
  }
  return redacted;
}

function walkBrunoFiles(
  rootDir: string,
  currentDir: string,
  folderTrail: string[],
  depth: number,
  collected: Array<{ filePath: string; relPath: string; folderTrail: string[] }>,
  state: { truncatedByCap: boolean; truncatedByDepth: boolean }
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (depth >= MAX_DIR_DEPTH) {
        state.truncatedByDepth = true;
        continue;
      }
      walkBrunoFiles(rootDir, fullPath, [...folderTrail, entry.name], depth + 1, collected, state);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".bru")) {
      const lowerName = entry.name.toLowerCase();
      if (lowerName === "collection.bru" || lowerName === "folder.bru") continue;
      if (collected.length >= MAX_WALK_FILES) {
        state.truncatedByCap = true;
        return;
      }
      collected.push({
        filePath: fullPath,
        relPath: path.relative(rootDir, fullPath).replace(/\\/g, "/"),
        folderTrail
      });
    }
  }
}

function isGraphqlMutationQuery(queryText: string): boolean {
  const withoutComments = queryText
    .split("\n")
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n")
    .trim();
  return /^mutation\b/i.test(withoutComments);
}

function extractBrunoAssertionsExpected(
  assertions: ParsedBrunoRequest["assertions"],
  secretValues: ReadonlySet<string>
): { status?: number | number[]; jsonPaths: JsonPathAssertion[] } {
  let status: number | number[] | undefined = undefined;
  const jsonPaths: JsonPathAssertion[] = [];

  for (const assertion of assertions) {
    const expr = assertion.expr.trim();
    if (expr === "res.status") {
      if (
        (assertion.op === "eq" || assertion.op === undefined) &&
        typeof assertion.value === "number" &&
        Number.isInteger(assertion.value) &&
        assertion.value >= 100 &&
        assertion.value <= 599
      ) {
        status = assertion.value;
      } else if (assertion.op === "in" && Array.isArray(assertion.value)) {
        const codes = assertion.value.filter(
          (v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599
        );
        if (codes.length === 1) status = codes[0];
        else if (codes.length > 1) status = codes;
      }
      continue;
    }

    if (expr.startsWith("res.body.") && assertion.op === "eq" && assertion.value !== undefined) {
      const fieldPath = expr.slice("res.body.".length).trim();
      if (fieldPath && !fieldPath.split(".").some((seg) => isUnsafeKey(seg) || SECRET_VAR_NAME_RE.test(seg))) {
        const valStr = typeof assertion.value === "string" ? assertion.value : JSON.stringify(assertion.value);
        let leaks = false;
        for (const s of secretValues) {
          if (s.length > 0 && valStr.includes(s)) {
            leaks = true;
            break;
          }
        }
        if (!leaks) {
          jsonPaths.push({ path: `$.${fieldPath}`, equals: assertion.value });
        }
      }
    }
  }

  return { status, jsonPaths };
}

export async function ingestBrunoCollection(
  source: string,
  options: IngestOptions = {},
  deps: IngestDeps = {}
): Promise<IngestResult> {
  if (typeof source !== "string" || !source.trim()) {
    throw new VibecodeError("TARGET_MISSING", "Bruno ingestor requires a .bru file, collection directory, or inline .bru text");
  }

  const cwd = options.cwd || process.cwd();
  const trimmedSource = source.trim();
  const envCtx: VarContext = {
    safeVars: createNullRecord<string>(),
    secretVarNames: new Set<string>(),
    secretValues: new Set<string>()
  };

  interface BrunoSourceEntry {
    parsed: InternalBrunoParseResult;
    folderTrail: string[];
    relPath: string;
  }

  const entries: BrunoSourceEntry[] = [];
  let isPathSource = false;
  let collectionName = "";
  let anyRedactedSecrets = false;
  const walkState = { truncatedByCap: false, truncatedByDepth: false };

  let stat: fs.Stats | null = null;
  if (!/[\r\n]/.test(trimmedSource)) {
    const candidatePath = path.resolve(cwd, trimmedSource);
    try {
      if (fs.existsSync(candidatePath)) {
        stat = fs.statSync(candidatePath);
      }
    } catch {
      stat = null;
    }

    if (stat?.isDirectory()) {
      isPathSource = true;
      // Read optional bruno.json
      const brunoJsonPath = path.join(candidatePath, "bruno.json");
      try {
        if (fs.existsSync(brunoJsonPath) && fs.statSync(brunoJsonPath).isFile()) {
          const bStat = fs.statSync(brunoJsonPath);
          if (bStat.size <= MAX_SOURCE_BYTES) {
            const bDoc: unknown = JSON.parse(stripBom(fs.readFileSync(brunoJsonPath, "utf8")));
            if (isObject(bDoc) && hasOwn(bDoc, "name") && typeof bDoc.name === "string") {
              collectionName = bDoc.name.trim();
            }
          }
        }
      } catch {
        // ignore invalid bruno.json
      }

      if (loadBrunoEnvironmentVars(candidatePath, envCtx)) {
        anyRedactedSecrets = true;
      }

      const foundFiles: Array<{ filePath: string; relPath: string; folderTrail: string[] }> = [];
      walkBrunoFiles(candidatePath, candidatePath, [], 0, foundFiles, walkState);

      for (const fileInfo of foundFiles) {
        try {
          const fStat = fs.statSync(fileInfo.filePath);
          if (fStat.size > MAX_SOURCE_BYTES) {
            throw new VibecodeError(
              "CONTRACT_INVALID",
              `Bruno file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes: ${fileInfo.relPath}`
            );
          }
          const content = fs.readFileSync(fileInfo.filePath, "utf8");
          if (!isBrunoFileText(content)) continue;
          const parsed = parseBrunoFileInternal(content);
          entries.push({ parsed, folderTrail: fileInfo.folderTrail, relPath: fileInfo.relPath });
        } catch (err: unknown) {
          if (err instanceof VibecodeError && err.code === "CONTRACT_INVALID") throw err;
          // skip non-request .bru files
        }
      }

      if (entries.length === 0) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `No valid Bruno .bru request files found in directory: ${trimmedSource}`);
      }
    } else if (stat?.isFile()) {
      isPathSource = true;
      if (stat.size > MAX_SOURCE_BYTES) {
        throw new VibecodeError(
          "CONTRACT_INVALID",
          `Bruno file exceeds maximum size of ${MAX_SOURCE_BYTES} bytes: ${trimmedSource}`
        );
      }
      const content = fs.readFileSync(candidatePath, "utf8");
      const parsed = parseBrunoFileInternal(content);
      entries.push({ parsed, folderTrail: [], relPath: path.basename(candidatePath) });
    } else if (path.extname(candidatePath).toLowerCase() === ".bru" && !isBrunoFileText(source)) {
      throw new VibecodeError("TARGET_MISSING", `Bruno file not found: ${trimmedSource}`);
    }
  }

  if (!isPathSource) {
    if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Inline Bruno source exceeds maximum size of ${MAX_SOURCE_BYTES} bytes`
      );
    }
    if (!isBrunoFileText(source)) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        "Source is neither an existing Bruno collection/.bru file nor valid Bruno .bru text"
      );
    }
    const parsed = parseBrunoFileInternal(source);
    entries.push({ parsed, folderTrail: [], relPath: "inline.bru" });
  }

  // Deterministic ordering across collection files
  entries.sort((a, b) => {
    const fa = a.folderTrail.join("/");
    const fb = b.folderTrail.join("/");
    if (fa !== fb) return fa.localeCompare(fb);
    const sa = typeof a.parsed.request.meta.seq === "number" ? a.parsed.request.meta.seq : Number.POSITIVE_INFINITY;
    const sb = typeof b.parsed.request.meta.seq === "number" ? b.parsed.request.meta.seq : Number.POSITIVE_INFINITY;
    if (sa !== sb) return sa - sb;
    const na = a.parsed.request.meta.name || "";
    const nb = b.parsed.request.meta.name || "";
    if (na !== nb) return na.localeCompare(nb);
    return a.relPath.localeCompare(b.relPath);
  });

  const includeMutating = options.includeMutating === true;
  const offline = options.offline === true;
  const baseUrlOverride =
    typeof options.baseUrl === "string" && options.baseUrl.trim() ? options.baseUrl.trim() : "";
  const globalHeaders = isObject(options.headers) ? options.headers : undefined;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const doFetch = deps.fetchJson || defaultFetchJson;

  if (globalHeaders) {
    for (const [k, v] of Object.entries(globalHeaders)) {
      if (isCollectionSensitiveHeader(k) && typeof v === "string") {
        recordSecretValue(envCtx.secretValues, v);
      }
    }
  }

  const warnings: Diagnostic[] = [];
  const invariants: Invariant[] = [];
  const usedIds = new Set<string>();
  let skippedMutatingCount = 0;
  let firstOrigin = "";

  for (const entry of entries) {
    const req = entry.parsed.request;
    if (entry.parsed.redactedSecrets) anyRedactedSecrets = true;

    // Build per-request merged var context (env vars + request vars:pre-request)
    const reqCtx: VarContext = {
      safeVars: createNullRecord<string>(),
      secretVarNames: new Set<string>([...envCtx.secretVarNames, ...entry.parsed.secretVarNames]),
      secretValues: new Set<string>([...envCtx.secretValues, ...entry.parsed.secretValues])
    };
    for (const [k, v] of Object.entries(envCtx.safeVars)) {
      if (!isSecretVarName(k, reqCtx.secretVarNames)) {
        setSafeProp(reqCtx.safeVars, k, v);
      }
    }
    for (const [k, v] of Object.entries(req.vars)) {
      if (!isSecretVarName(k, reqCtx.secretVarNames)) {
        setSafeProp(reqCtx.safeVars, k, v);
      }
    }

    const isGraphql = req.bodyType === "graphql";
    const isGraphqlReadOnly =
      isGraphql && typeof req.body === "string" && !isGraphqlMutationQuery(req.body);
    const effectiveMethod = isGraphql ? "POST" : req.method;

    if (MUTATING_METHODS.has(effectiveMethod) && !isGraphqlReadOnly && !includeMutating) {
      skippedMutatingCount += 1;
      continue;
    }

    if (invariants.length >= MAX_REQUESTS) {
      walkState.truncatedByCap = true;
      break;
    }

    const parsedUrl = parseAndSanitizeUrl(req.url, reqCtx, baseUrlOverride || undefined);
    if (!parsedUrl) {
      warnings.push({
        code: "BRIDGE_FORMAT_WARNING",
        message: `Skipped Bruno request "${req.meta.name || entry.relPath}" with missing or invalid URL.`
      });
      continue;
    }
    if (parsedUrl.redactedSecrets) anyRedactedSecrets = true;
    if (!firstOrigin && parsedUrl.origin) firstOrigin = parsedUrl.origin;

    // Interpolate and sanitize query params
    const query: Record<string, string> = { ...parsedUrl.query };
    for (const [rawKey, rawVal] of Object.entries(req.query)) {
      if (isUnsafeKey(rawKey) || isCollectionSensitiveQueryParam(rawKey)) {
        anyRedactedSecrets = true;
        recordSecretValue(reqCtx.secretValues, rawVal);
        continue;
      }
      const kInterp = interpolateSafeVars(rawKey, reqCtx, SECRET_SENTINEL);
      const vInterp = interpolateSafeVars(rawVal, reqCtx, SECRET_SENTINEL);
      const resolvedKey = kInterp.value.trim();
      if (resolvedKey && isUnsafeKey(resolvedKey)) continue;
      if (kInterp.hitSecret || vInterp.hitSecret || isCollectionSensitiveQueryParam(resolvedKey)) {
        anyRedactedSecrets = true;
        continue;
      }
      if (resolvedKey) {
        query[resolvedKey] = vInterp.value;
      }
    }

    // Interpolate and sanitize headers
    const rawSafeHeaders: Record<string, string> = {};
    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      if (isUnsafeKey(rawKey) || isCollectionSensitiveHeader(rawKey) || SENSITIVE_HEADER_VALUE_RE.test(rawVal)) {
        anyRedactedSecrets = true;
        recordSecretValue(reqCtx.secretValues, rawVal);
        continue;
      }
      const vInterp = interpolateSafeVars(rawVal, reqCtx, SECRET_SENTINEL);
      if (vInterp.hitSecret || vInterp.value.includes(SECRET_SENTINEL) || SENSITIVE_HEADER_VALUE_RE.test(vInterp.value)) {
        anyRedactedSecrets = true;
        recordSecretValue(reqCtx.secretValues, vInterp.value);
        continue;
      }
      rawSafeHeaders[rawKey] = vInterp.value;
    }

    // Build payload
    let body: unknown = undefined;
    if (isGraphql) {
      const qInterp = interpolateSafeVars(typeof req.body === "string" ? req.body : "", reqCtx, "[REDACTED]");
      if (qInterp.hitSecret) anyRedactedSecrets = true;
      let variables: Record<string, unknown> | undefined = undefined;
      if (req.graphqlVariables) {
        const vInterp = interpolateJsonValue(req.graphqlVariables, reqCtx);
        if (vInterp.hitSecret) anyRedactedSecrets = true;
        if (isObject(vInterp.value)) variables = vInterp.value;
      }
      body = {
        query: qInterp.value,
        ...(variables ? { variables } : {})
      };
      if (!hasHeaderCaseInsensitive(rawSafeHeaders, "content-type")) {
        rawSafeHeaders["content-type"] = "application/json";
      }
    } else if (req.bodyType === "json" && req.body !== undefined) {
      const bInterp = interpolateJsonValue(req.body, reqCtx);
      if (bInterp.hitSecret) anyRedactedSecrets = true;
      body = bInterp.value;
      if (!hasHeaderCaseInsensitive(rawSafeHeaders, "content-type")) {
        rawSafeHeaders["content-type"] = "application/json";
      }
    } else if (req.bodyType === "text" && typeof req.body === "string") {
      const bInterp = interpolateSafeVars(req.body, reqCtx, "[REDACTED]");
      if (bInterp.hitSecret) anyRedactedSecrets = true;
      body = bInterp.value;
    }

    const probeHeaders = mergeHeaders(rawSafeHeaders, globalHeaders);
    deleteHeaderCaseInsensitive(probeHeaders, "host");

    const { safe: persistedHeaders, redacted: mergedRedacted } = stripSensitiveHeaders(
      mergeHeaders(rawSafeHeaders, globalHeaders),
      reqCtx.secretValues
    );
    deleteHeaderCaseInsensitive(persistedHeaders, "host");
    if (mergedRedacted) anyRedactedSecrets = true;

    const assertExpected = extractBrunoAssertionsExpected(req.assertions, reqCtx.secretValues);
    const effectiveProbeBase = sanitizeBaseUrl(baseUrlOverride) || parsedUrl.origin;

    let observed: HttpResponseObservation | null = null;
    let probeFailed: unknown = null;

    if (!offline && effectiveProbeBase) {
      const probeUrl = buildProbeUrl(effectiveProbeBase, parsedUrl.pathname, query);
      try {
        observed = await doFetch(probeUrl, {
          method: effectiveMethod,
          headers: probeHeaders,
          body,
          timeoutMs
        });
      } catch (err: unknown) {
        probeFailed = err;
      }
    }

    const expected: InvariantExpected = {};
    if (observed) {
      if (assertExpected.status !== undefined) {
        const matchesObserved = Array.isArray(assertExpected.status)
          ? assertExpected.status.includes(observed.status)
          : assertExpected.status === observed.status;
        expected.status = matchesObserved ? assertExpected.status : observed.status;
      } else {
        expected.status = observed.status;
      }

      if (observed.json !== null && (isObject(observed.json) || Array.isArray(observed.json))) {
        expected.jsonSchema = synthesizeSchema(observed.json);
        if (isObject(observed.json)) {
          expected.jsonSubset = observed.json;
        }
      } else if (observed.text.trim().length > 0) {
        const snippet = extractSafeBodySnippet(observed.text, reqCtx.secretValues);
        if (snippet) expected.bodyContains = [snippet];
      }
    } else {
      expected.status = assertExpected.status ?? 200;
      if (assertExpected.jsonPaths.length > 0) {
        expected.jsonPaths = assertExpected.jsonPaths;
      }
      if (offline) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Offline spec-only mode: emitted ${effectiveMethod} ${parsedUrl.pathname} without live HTTP probe.`
        });
      } else if (!effectiveProbeBase) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `No reachable baseUrl for ${effectiveMethod} ${parsedUrl.pathname}; emitted spec-only status ${JSON.stringify(expected.status)}.`
        });
      } else {
        const safeErr = redactKnownSecrets(
          probeFailed ? errorMessage(probeFailed) : "unknown error",
          reqCtx.secretValues
        );
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live probe failed for ${effectiveMethod} ${parsedUrl.pathname}; fell back to spec-only status ${JSON.stringify(expected.status)}: ${safeErr}`
        });
      }
    }

    const input: InvariantInput = {
      method: effectiveMethod,
      path: parsedUrl.pathname,
      ...(Object.keys(query).length > 0 ? { query } : {}),
      ...(Object.keys(persistedHeaders).length > 0 ? { headers: persistedHeaders } : {}),
      ...(body !== undefined ? { body } : {})
    };

    const reqLabel = req.meta.name || path.basename(entry.relPath, ".bru");
    const breadcrumbParts = [...entry.folderTrail, ...(reqLabel ? [reqLabel] : [])];
    const breadcrumb = breadcrumbParts.join(" / ");
    const description = breadcrumb
      ? `Bruno ${breadcrumb} (${effectiveMethod} ${parsedUrl.pathname}) matches ${observed ? "observed" : "spec-only"} HTTP contract`
      : `Bruno ${effectiveMethod} ${parsedUrl.pathname} matches ${observed ? "observed" : "spec-only"} HTTP contract`;
    const folderTags = entry.folderTrail.map((f) => slugify(f)).filter(Boolean);
    const extraTags = [...folderTags, ...(isGraphql ? ["graphql"] : [])];
    const idSeed =
      breadcrumbParts.length > 0
        ? `${effectiveMethod.toLowerCase()}-${breadcrumbParts.join("-")}`
        : `${effectiveMethod.toLowerCase()}-${parsedUrl.pathname}`;

    invariants.push({
      id: uniqueId(`inv-bruno-${slugify(idSeed)}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description,
      tags: normalizeTags(extraTags, ["api", "bruno", effectiveMethod.toLowerCase()]),
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  }

  if (skippedMutatingCount > 0) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Skipped ${skippedMutatingCount} mutating Bruno request(s) (POST/PUT/PATCH/DELETE); pass includeMutating: true to include them.`,
      details: { skippedMutatingCount }
    });
  }
  if (walkState.truncatedByCap) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Bruno collection exceeded maximum of ${MAX_REQUESTS} emitted invariants; remaining requests were skipped.`
    });
  }
  if (walkState.truncatedByDepth) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Bruno collection folder nesting exceeded maximum depth of ${MAX_DIR_DEPTH}; deeper directories were skipped.`
    });
  }

  validateInvariantsOrThrow(invariants, "bruno");

  const safeBaseUrl = sanitizeBaseUrl(baseUrlOverride) || firstOrigin || undefined;

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "bruno",
        ref: isPathSource ? trimmedSource : safeBaseUrl || "inline",
        meta: {
          ...(collectionName ? { collectionName } : {}),
          ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
          requestCount: entries.length,
          ...(anyRedactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}
