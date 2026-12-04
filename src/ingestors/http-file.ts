import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateContract } from "../core/schema.js";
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
  JsonSchema
} from "../core/types.js";

const HTTP_FILE_MAX_BYTES = 5 * 1024 * 1024;
const HTTP_FILE_MAX_INVARIANTS = 50;
const MAX_JSON_SCHEMA_DEPTH = 16;
const MAX_JSON_SCHEMA_KEYS = 200;
const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const MAX_BODY_CONTAINS_SNIPPET = 120;

const DETERMINISTIC_GUID = "00000000-0000-4000-8000-000000000000";
const DETERMINISTIC_TIMESTAMP = "1700000000";
const DETERMINISTIC_ISO_TIMESTAMP = "2023-11-14T22:13:20.000Z";
const SECRET_SENTINEL = "__VIBECODE_SECRET_SENTINEL__";

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const EXTRA_SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  "x-csrf-token",
  "x-xsrf-token",
  "csrf-token"
]);

const SECRET_VAR_NAME_RE = /secret|token|password|passwd|api[-_]?key|auth|jwt|cookie/i;
const SEPARATOR_RE = /^#{3,}(?:\s*(.*))?$/;
const NAME_DIRECTIVE_RE = /^(?:#|\/\/)\s*@name\s+(.+?)\s*$/i;
const VAR_DEF_RE = /^@([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/;
const RAW_REQUEST_LINE_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)(?:\s+HTTP\/[\d.]+)?\s*$/;
const RESOLVED_REQUEST_LINE_RE =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/\S+|\/\S*)(?:\s+HTTP\/[\d.]+)?\s*$/;
const TEMPLATE_REQUEST_LINE_RE =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}\/\S*(?:\s+HTTP\/[\d.]+)?\s*$/;
const HEADER_LINE_RE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*:\s*(.*)$/;
const TEMPLATE_EXPR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const RANDOM_INT_RE = /^\$randomInt(?:\s+(-?\d+)\s+(-?\d+))?$/;

export interface ParsedHttpFileRequest {
  name?: string;
  method: string;
  url: string;
  origin: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: unknown;
  redactedSecrets: boolean;
}

interface InternalParsedHttpRequest {
  request: ParsedHttpFileRequest;
  probeUrl: string;
  probePath: string;
  probeQuery: Array<[string, string]>;
  probeHeaders: Record<string, string>;
  probeBody: unknown;
  resolvedFromBaseUrl: boolean;
}

interface InternalParseResult {
  entries: InternalParsedHttpRequest[];
  redactedSecrets: boolean;
  secretValues: Set<string>;
}

interface RawBlock {
  name?: string;
  method: string;
  target: string;
  headers: Array<{ name: string; value: string }>;
  bodyLines: string[];
  rawVarsSnapshot: Map<string, string>;
  secretVarsSnapshot: Set<string>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isHttpSensitiveHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return isSensitiveHeader(lower) || EXTRA_SENSITIVE_HEADERS.has(lower);
}

function stripSensitiveHeaders(headers: Record<string, string> | undefined): {
  safe: Record<string, string>;
  redacted: boolean;
} {
  if (!isObject(headers)) return { safe: {}, redacted: false };
  const candidate: Record<string, string> = {};
  let redacted = false;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    if (isHttpSensitiveHeader(key)) {
      redacted = true;
      continue;
    }
    candidate[key] = String(rawVal);
  }
  const safe = redactHeaders(candidate, "strip");
  if (Object.keys(safe).length < Object.keys(candidate).length) {
    redacted = true;
  }
  return { safe, redacted };
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  return getHeaderCaseInsensitive(headers, name) !== undefined;
}

function stripBom(rawText: string): string {
  return rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
}

function resolveBuiltinVariable(expr: string): string | undefined {
  if (expr === "$guid" || expr === "$uuid") return DETERMINISTIC_GUID;
  if (expr === "$timestamp") return DETERMINISTIC_TIMESTAMP;
  if (expr === "$isoTimestamp") return DETERMINISTIC_ISO_TIMESTAMP;
  const randMatch = RANDOM_INT_RE.exec(expr);
  if (randMatch) {
    return randMatch[1] ?? "1";
  }
  return undefined;
}

function interpolateTemplate(
  template: string,
  rawVars: ReadonlyMap<string, string>,
  secretVars: ReadonlySet<string>,
  mode: "raw" | "safe",
  secretPlaceholder: string
): { value: string; usedSecret: boolean } {
  let usedSecret = false;
  const value = template.replace(TEMPLATE_EXPR_RE, (full, rawExpr: string) => {
    const expr = rawExpr.trim();
    const builtin = resolveBuiltinVariable(expr);
    if (builtin !== undefined) return builtin;
    if (rawVars.has(expr)) {
      if (secretVars.has(expr)) {
        usedSecret = true;
        return mode === "raw" ? (rawVars.get(expr) ?? "") : secretPlaceholder;
      }
      return rawVars.get(expr) ?? "";
    }
    return full;
  });
  return { value, usedSecret };
}

function resolveOriginFromHost(rawHost: string): string {
  const host = rawHost.trim().replace(/\/+$/, "");
  if (!host) return "";
  if (/^https?:\/\//i.test(host)) return host;
  const hostWithoutPort = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1).toLowerCase()
    : host.split(":")[0].toLowerCase();
  const isLocal =
    hostWithoutPort === "localhost" ||
    hostWithoutPort === "127.0.0.1" ||
    hostWithoutPort === "[::1]" ||
    hostWithoutPort === "::1";
  const formattedHost = hostWithoutPort === "::1" && !host.startsWith("[") ? `[${host}]` : host;
  return `${isLocal ? "http" : "https"}://${formattedHost}`;
}

function resolveRelativeWithBase(baseStr: string, relTarget: string): URL | null {
  try {
    const normalizedBase = /^https?:\/\//i.test(baseStr.trim()) ? baseStr.trim() : `http://${baseStr.trim()}`;
    const baseObj = new URL(normalizedBase);
    if (baseObj.protocol !== "http:" && baseObj.protocol !== "https:") return null;
    const relObj = new URL(relTarget, "http://placeholder.invalid");
    const basePath = baseObj.pathname.replace(/\/+$/, "");
    const relPath = relObj.pathname.startsWith("/") ? relObj.pathname : `/${relObj.pathname}`;
    const out = new URL(baseObj.origin);
    out.username = baseObj.username;
    out.password = baseObj.password;
    out.pathname = `${basePath}${relPath}` || "/";
    out.search = relObj.search;
    return out;
  } catch {
    return null;
  }
}

function parseTargetUrl(
  target: string,
  hostHeader: string | undefined,
  baseUrlOption: string | undefined
): { url: URL; resolvedFromBaseUrl: boolean } | null {
  const trimmed = target.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return { url: parsed, resolvedFromBaseUrl: false };
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("/")) {
    if (hostHeader && hostHeader.trim()) {
      const origin = resolveOriginFromHost(hostHeader);
      const parsed = origin ? resolveRelativeWithBase(origin, trimmed) : null;
      if (parsed) return { url: parsed, resolvedFromBaseUrl: false };
    }
    if (baseUrlOption && baseUrlOption.trim()) {
      const parsed = resolveRelativeWithBase(baseUrlOption, trimmed);
      if (parsed) return { url: parsed, resolvedFromBaseUrl: true };
    }
    const parsed = resolveRelativeWithBase("http://localhost", trimmed);
    if (parsed) return { url: parsed, resolvedFromBaseUrl: false };
  }
  return null;
}

function isCommentLine(trimmed: string): boolean {
  return trimmed.startsWith("#") || trimmed.startsWith("//");
}

function parseBodyValue(bodyText: string, contentType: string | undefined): unknown {
  const trimmed = bodyText.trim();
  if (!trimmed) return undefined;
  const looksJson =
    (typeof contentType === "string" && contentType.toLowerCase().includes("json")) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");
  if (looksJson) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return bodyText;
    }
  }
  return bodyText;
}

function extractBlocks(rawText: string): {
  blocks: RawBlock[];
  fileHasSecretVars: boolean;
  secretValues: Set<string>;
} {
  const text = stripBom(rawText);
  const lines = text.split(/\r?\n/);

  const rawVars = new Map<string, string>();
  const secretVars = new Set<string>();
  const secretValues = new Set<string>();
  let fileHasSecretVars = false;

  const blocks: RawBlock[] = [];
  let state: "preamble" | "headers" | "body" = "preamble";
  let pendingName: string | undefined;
  let current: RawBlock | null = null;

  const flushCurrent = (): void => {
    if (current) {
      blocks.push(current);
      current = null;
    }
    state = "preamble";
    pendingName = undefined;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    // `### [optional name]` always delimits request blocks
    const sepMatch = SEPARATOR_RE.exec(trimmed);
    if (sepMatch) {
      flushCurrent();
      const title = (sepMatch[1] || "").trim();
      pendingName = title || undefined;
      continue;
    }

    if (state === "preamble") {
      if (!trimmed) continue;

      const nameMatch = NAME_DIRECTIVE_RE.exec(trimmed);
      if (nameMatch) {
        const candidateName = nameMatch[1].trim();
        if (candidateName) pendingName = candidateName;
        continue;
      }

      if (isCommentLine(trimmed)) continue;

      const varMatch = VAR_DEF_RE.exec(trimmed);
      if (varMatch) {
        const varName = varMatch[1];
        const rawRhs = varMatch[2].trim();
        const expanded = interpolateTemplate(rawRhs, rawVars, secretVars, "raw", "");
        const isSecret = SECRET_VAR_NAME_RE.test(varName) || expanded.usedSecret;
        rawVars.set(varName, expanded.value);
        if (isSecret) {
          secretVars.add(varName);
          fileHasSecretVars = true;
          recordSecretValue(secretValues, expanded.value);
        }
        continue;
      }

      const reqMatch = RAW_REQUEST_LINE_RE.exec(trimmed);
      if (reqMatch) {
        current = {
          ...(pendingName ? { name: pendingName } : {}),
          method: reqMatch[1].toUpperCase(),
          target: reqMatch[2],
          headers: [],
          bodyLines: [],
          rawVarsSnapshot: new Map(rawVars),
          secretVarsSnapshot: new Set(secretVars)
        };
        pendingName = undefined;
        state = "headers";
      }
      continue;
    }

    if (state === "headers" && current) {
      if (!trimmed) {
        state = "body";
        continue;
      }
      if (isCommentLine(trimmed)) continue;

      // Multi-line query continuations (`?k=v` or `&k=v`) before any headers
      if (current.headers.length === 0 && (trimmed.startsWith("?") || trimmed.startsWith("&"))) {
        current.target += trimmed;
        continue;
      }

      const headerMatch = HEADER_LINE_RE.exec(line);
      if (headerMatch) {
        current.headers.push({
          name: headerMatch[1].trim(),
          value: headerMatch[2].trim()
        });
      }
      continue;
    }

    if (state === "body" && current) {
      // Allow consecutive simple requests separated by blank lines without `###`
      if (current.bodyLines.every((l) => !l.trim())) {
        const nextReqMatch = RAW_REQUEST_LINE_RE.exec(trimmed);
        if (nextReqMatch) {
          const expandedNext = interpolateTemplate(trimmed, rawVars, secretVars, "raw", "").value;
          if (RESOLVED_REQUEST_LINE_RE.test(expandedNext) || TEMPLATE_REQUEST_LINE_RE.test(trimmed)) {
            flushCurrent();
            current = {
              method: nextReqMatch[1].toUpperCase(),
              target: nextReqMatch[2],
              headers: [],
              bodyLines: [],
              rawVarsSnapshot: new Map(rawVars),
              secretVarsSnapshot: new Set(secretVars)
            };
            state = "headers";
            continue;
          }
        }
      }
      current.bodyLines.push(line);
    }
  }

  flushCurrent();
  return { blocks, fileHasSecretVars, secretValues };
}

function buildParsedRequest(
  block: RawBlock,
  baseUrlOption: string | undefined,
  secretValues: Set<string>
): InternalParsedHttpRequest | null {
  let redactedSecrets = false;

  const rawHeaders: Record<string, string> = {};
  const safeHeaders: Record<string, string> = {};
  let rawHostHeader: string | undefined;
  let safeHostHeader: string | undefined;

  for (const h of block.headers) {
    const rawInterp = interpolateTemplate(h.value, block.rawVarsSnapshot, block.secretVarsSnapshot, "raw", "");
    const safeInterp = interpolateTemplate(
      h.value,
      block.rawVarsSnapshot,
      block.secretVarsSnapshot,
      "safe",
      SECRET_SENTINEL
    );

    if (rawInterp.usedSecret || safeInterp.usedSecret) {
      redactedSecrets = true;
    }

    if (rawInterp.value !== "") {
      setHeaderCaseInsensitive(rawHeaders, h.name, rawInterp.value);
    }

    const isSensitive = isHttpSensitiveHeader(h.name);
    if (isSensitive) {
      redactedSecrets = true;
      recordSecretValue(secretValues, rawInterp.value);
      continue;
    }

    if (h.name.toLowerCase() === "host") {
      rawHostHeader = rawInterp.value;
      safeHostHeader = safeInterp.usedSecret ? "redacted.invalid" : safeInterp.value;
    }

    if (safeInterp.usedSecret || safeInterp.value.includes(SECRET_SENTINEL)) {
      redactedSecrets = true;
      continue;
    }

    if (safeInterp.value !== "") {
      setHeaderCaseInsensitive(safeHeaders, h.name, safeInterp.value);
    }
  }

  const rawTargetInterp = interpolateTemplate(block.target, block.rawVarsSnapshot, block.secretVarsSnapshot, "raw", "");
  const safeTargetInterp = interpolateTemplate(
    block.target,
    block.rawVarsSnapshot,
    block.secretVarsSnapshot,
    "safe",
    SECRET_SENTINEL
  );

  if (rawTargetInterp.usedSecret || safeTargetInterp.usedSecret) {
    redactedSecrets = true;
  }

  const rawParsed = parseTargetUrl(rawTargetInterp.value, rawHostHeader, baseUrlOption);
  if (!rawParsed) return null;

  const rawUrlObj = rawParsed.url;
  let safeParsed = parseTargetUrl(safeTargetInterp.value, safeHostHeader, baseUrlOption);
  if (!safeParsed) {
    // Fallback if a secret variable was placed in the host/scheme portion
    const sanitizedFallbackTarget = safeTargetInterp.value.replaceAll(SECRET_SENTINEL, "redacted.invalid");
    safeParsed =
      parseTargetUrl(sanitizedFallbackTarget, safeHostHeader, baseUrlOption) ??
      parseTargetUrl(rawUrlObj.pathname + rawUrlObj.search, "redacted.invalid", undefined);
    redactedSecrets = true;
  }
  if (!safeParsed) return null;

  const safeUrlObj = safeParsed.url;

  // Strip URL userinfo (`https://user:pass@host`) and convert to ephemeral Basic auth for live probing ONLY
  let urlUserinfoAuth: string | null = null;
  if (rawUrlObj.username || rawUrlObj.password) {
    redactedSecrets = true;
    try {
      const decUser = decodeURIComponent(rawUrlObj.username);
      const decPass = decodeURIComponent(rawUrlObj.password);
      urlUserinfoAuth = `${decUser}:${decPass}`;
      if (decUser) secretValues.add(decUser);
      if (decPass) secretValues.add(decPass);
    } catch {
      urlUserinfoAuth = `${rawUrlObj.username}:${rawUrlObj.password}`;
    }
    rawUrlObj.username = "";
    rawUrlObj.password = "";
  }
  if (safeUrlObj.username || safeUrlObj.password) {
    redactedSecrets = true;
    safeUrlObj.username = "";
    safeUrlObj.password = "";
  }

  // Build ephemeral probe headers
  const probeHeaders: Record<string, string> = { ...rawHeaders };
  if (urlUserinfoAuth !== null && !hasHeaderCaseInsensitive(probeHeaders, "authorization")) {
    const encoded = Buffer.from(urlUserinfoAuth, "utf8").toString("base64");
    setHeaderCaseInsensitive(probeHeaders, "Authorization", `Basic ${encoded}`);
  }

  // Final pass through stripSensitiveHeaders for persisted headers
  const { safe: finalSafeHeaders, redacted: extraRedacted } = stripSensitiveHeaders(safeHeaders);
  if (extraRedacted) redactedSecrets = true;

  // Sanitize path (replace any secret sentinel with REDACTED)
  const rawPathname = rawUrlObj.pathname || "/";
  let safePathname = safeUrlObj.pathname || "/";
  if (safePathname.includes(SECRET_SENTINEL)) {
    safePathname = safePathname.replaceAll(SECRET_SENTINEL, "REDACTED");
    redactedSecrets = true;
  }

  // Collect raw query params (ephemeral probe) and sanitized query params (persisted)
  const probeQuery: Array<[string, string]> = [];
  for (const [k, v] of rawUrlObj.searchParams.entries()) {
    probeQuery.push([k, v]);
    if (isSensitiveQueryParam(k) && v.length > 0) {
      secretValues.add(v);
    }
  }

  const safeSearchParams = new URLSearchParams();
  const safeQuery: Record<string, string> = {};
  for (const [k, v] of safeUrlObj.searchParams.entries()) {
    const trimmedKey = k.trim();
    if (!trimmedKey) continue;
    if (isSensitiveQueryParam(trimmedKey) || k.includes(SECRET_SENTINEL) || v.includes(SECRET_SENTINEL)) {
      redactedSecrets = true;
      continue;
    }
    safeSearchParams.append(k, v);
    safeQuery[k] = v;
  }

  // Trim trailing blank lines from body; ignore bodies containing only comments/whitespace
  const trimmedBodyLines = block.bodyLines.slice();
  while (trimmedBodyLines.length > 0 && trimmedBodyLines[0].trim() === "") {
    trimmedBodyLines.shift();
  }
  while (trimmedBodyLines.length > 0 && trimmedBodyLines[trimmedBodyLines.length - 1].trim() === "") {
    trimmedBodyLines.pop();
  }
  const hasRealBodyContent = trimmedBodyLines.some((l) => {
    const t = l.trim();
    return t.length > 0 && !isCommentLine(t);
  });

  let safeBody: unknown = undefined;
  let probeBody: unknown = undefined;
  if (hasRealBodyContent) {
    const joinedBody = trimmedBodyLines.join("\n");
    const contentType = getHeaderCaseInsensitive(rawHeaders, "content-type");
    const rawBodyInterp = interpolateTemplate(joinedBody, block.rawVarsSnapshot, block.secretVarsSnapshot, "raw", "");
    const safeBodyInterp = interpolateTemplate(
      joinedBody,
      block.rawVarsSnapshot,
      block.secretVarsSnapshot,
      "safe",
      "[REDACTED]"
    );
    if (rawBodyInterp.usedSecret || safeBodyInterp.usedSecret) {
      redactedSecrets = true;
    }
    probeBody = parseBodyValue(rawBodyInterp.value, contentType);
    safeBody = parseBodyValue(safeBodyInterp.value, contentType);
  }

  const safeOrigin = safeUrlObj.origin;
  const safeSearchStr = safeSearchParams.toString();
  const sanitizedUrl = `${safeOrigin}${safePathname}${safeSearchStr ? `?${safeSearchStr}` : ""}`;

  const rawSearchStr = rawUrlObj.searchParams.toString();
  const probeUrl = `${rawUrlObj.origin}${rawPathname}${rawSearchStr ? `?${rawSearchStr}` : ""}`;

  const request: ParsedHttpFileRequest = {
    ...(block.name ? { name: block.name } : {}),
    method: block.method,
    url: sanitizedUrl,
    origin: safeOrigin,
    path: safePathname,
    query: safeQuery,
    headers: finalSafeHeaders,
    ...(safeBody !== undefined ? { body: safeBody } : {}),
    redactedSecrets
  };

  return {
    request,
    probeUrl,
    probePath: rawPathname,
    probeQuery,
    probeHeaders,
    probeBody,
    resolvedFromBaseUrl: rawParsed.resolvedFromBaseUrl
  };
}

function parseHttpFileInternal(text: string, options?: { baseUrl?: string }): InternalParseResult {
  if (typeof text !== "string" || !text.trim()) {
    return { entries: [], redactedSecrets: false, secretValues: new Set<string>() };
  }
  const baseUrlOption = typeof options?.baseUrl === "string" && options.baseUrl.trim() ? options.baseUrl.trim() : undefined;
  const { blocks, fileHasSecretVars, secretValues } = extractBlocks(text);

  const entries: InternalParsedHttpRequest[] = [];
  let redactedSecrets = fileHasSecretVars;
  for (const block of blocks) {
    const parsed = buildParsedRequest(block, baseUrlOption, secretValues);
    if (!parsed) continue;
    if (parsed.request.redactedSecrets) redactedSecrets = true;
    entries.push(parsed);
  }
  return { entries, redactedSecrets, secretValues };
}

export function isHttpFileText(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const normalized = stripBom(text);
  const lines = normalized.split(/\r?\n/);

  // Reject shell scripts with shebang
  if (lines[0]?.trimStart().startsWith("#!")) return false;

  const vars = new Map<string, string>();
  const emptySecrets = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (SEPARATOR_RE.test(trimmed)) continue;
    if (isCommentLine(trimmed)) continue;

    const varMatch = VAR_DEF_RE.exec(trimmed);
    if (varMatch) {
      const expanded = interpolateTemplate(varMatch[2].trim(), vars, emptySecrets, "raw", "").value;
      vars.set(varMatch[1], expanded);
      continue;
    }

    // First non-preamble line must be an HTTP request line
    const expanded = interpolateTemplate(trimmed, vars, emptySecrets, "raw", "").value;
    if (RESOLVED_REQUEST_LINE_RE.test(expanded)) return true;
    if (TEMPLATE_REQUEST_LINE_RE.test(trimmed)) return true;
    return false;
  }

  return false;
}

export function parseHttpFile(
  text: string,
  options?: { baseUrl?: string }
): { requests: ParsedHttpFileRequest[]; redactedSecrets: boolean } {
  const internal = parseHttpFileInternal(text, options);
  return {
    requests: internal.entries.map((e) => e.request),
    redactedSecrets: internal.redactedSecrets
  };
}

function synthesizeSchema(value: unknown, depth = 0): JsonSchema {
  if (depth >= MAX_JSON_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return { type: "array", items: value.length ? synthesizeSchema(value[0], depth + 1) : {} };
  }
  if (isObject(value)) {
    const entries = Object.entries(value).slice(0, MAX_JSON_SCHEMA_KEYS);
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

async function fetchJson(
  url: string,
  { method = "GET", headers = {}, body, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponseObservation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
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
      json = text ? JSON.parse(text) : null;
    } catch {
      // ignore non-JSON body
    }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) headersObj[k.toLowerCase()] = v;
    return { status: res.status, headers: headersObj, text, json };
  } finally {
    clearTimeout(t);
  }
}

function buildProbeUrl(baseUrl: string, pathname: string, queryEntries: ReadonlyArray<[string, string]>): string {
  const normalizedBase = /^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
  const baseObj = new URL(normalizedBase);
  baseObj.username = "";
  baseObj.password = "";
  const basePath = baseObj.pathname.replace(/\/+$/, "");
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const url = new URL(baseObj.origin);
  url.pathname = `${basePath}${cleanPath}` || "/";
  for (const [k, v] of queryEntries) {
    url.searchParams.append(k, v);
  }
  return url.toString();
}

function sanitizeBaseUrl(rawBase: string): string {
  try {
    const normalized = /^https?:\/\//i.test(rawBase) ? rawBase : `http://${rawBase}`;
    const u = new URL(normalized);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const basePath = u.pathname.replace(/\/+$/, "");
    return `${u.origin}${basePath}`;
  } catch {
    return "";
  }
}

function slugify(text: string, fallback = "root"): string {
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

function recordSecretValue(secretValues: Set<string>, raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  secretValues.add(trimmed);
  const schemeMatch = /^(?:Bearer|Basic|Token|Digest)\s+(.+)$/i.exec(trimmed);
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
  let out = text;
  const sorted = [...secretValues].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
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

function validateInvariantsOrThrow(invariants: Invariant[]): void {
  const contract = {
    schemaVersion: "0.2.0",
    target: {
      name: "http-file",
      domains: ["api"],
      sources: [{ id: "src-1", kind: "http-file", ref: "inline", meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants
  };
  const res = validateContract(contract);
  if (!res.ok) {
    const err = res.errors[0];
    throw new VibecodeError(
      "BRIDGE_FORMAT_ERROR",
      `http-file ingestor produced invalid invariant: ${err.path} ${err.message}`,
      { details: res.errors }
    );
  }
}

export async function ingestHttpFile(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  if (typeof options.source !== "string" || !options.source.trim()) {
    throw new VibecodeError("TARGET_MISSING", "HTTP file ingestor requires --source <file.http|.rest-or-http-text>");
  }

  const cwd = options.cwd || process.cwd();
  const rawSource = options.source;
  const trimmedSource = rawSource.trim();
  let rawText = "";
  let isFileSource = false;

  if (!/[\r\n]/.test(trimmedSource)) {
    const candidatePath = path.resolve(cwd, trimmedSource);
    const ext = path.extname(candidatePath).toLowerCase();
    const looksLikeHttpFilePath = ext === ".http" || ext === ".rest";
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
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `HTTP file source is not a regular file: ${trimmedSource}`);
      }
      if (stat.size > HTTP_FILE_MAX_BYTES) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `HTTP file exceeds maximum size of ${HTTP_FILE_MAX_BYTES} bytes: ${trimmedSource}`
        );
      }
      isFileSource = true;
      try {
        rawText = fs.readFileSync(candidatePath, "utf8");
      } catch (err: unknown) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", `Failed to read HTTP file ${trimmedSource}: ${errorMessage(err)}`);
      }
    } else if (looksLikeHttpFilePath && !isHttpFileText(rawSource)) {
      throw new VibecodeError("TARGET_MISSING", `HTTP file not found: ${trimmedSource}`);
    }
  }

  if (!isFileSource) {
    if (Buffer.byteLength(rawSource, "utf8") > HTTP_FILE_MAX_BYTES) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        `Inline HTTP source exceeds maximum size of ${HTTP_FILE_MAX_BYTES} bytes`
      );
    }
    if (!isHttpFileText(rawSource)) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        "Source is neither an existing .http/.rest file nor valid HTTP request text"
      );
    }
    rawText = rawSource;
  }

  const baseUrlOverride =
    typeof options.baseUrl === "string" && options.baseUrl.trim() ? options.baseUrl.trim() : "";

  const parsed = parseHttpFileInternal(rawText, { baseUrl: baseUrlOverride || undefined });
  if (parsed.entries.length === 0) {
    throw new VibecodeError("BRIDGE_FORMAT_ERROR", "No valid HTTP requests found in .http/.rest input");
  }

  const includeMutating = options.includeMutating === true;
  const offline = options.offline === true;
  const globalHeaders = isObject(options.headers) ? options.headers : undefined;
  const timeoutMs = typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const doFetch = deps.fetchJson || fetchJson;

  // Record sensitive runtime option header values so they can never leak in diagnostics or snippets
  if (globalHeaders) {
    for (const [k, v] of Object.entries(globalHeaders)) {
      if (isHttpSensitiveHeader(k) && typeof v === "string") {
        recordSecretValue(parsed.secretValues, v);
      }
    }
  }

  const warnings: Diagnostic[] = [];
  const filtered: InternalParsedHttpRequest[] = [];
  let skippedMutatingCount = 0;

  for (const entry of parsed.entries) {
    if (!SAFE_METHODS.has(entry.request.method) && !includeMutating) {
      skippedMutatingCount += 1;
      continue;
    }
    filtered.push(entry);
  }

  if (skippedMutatingCount > 0) {
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `Skipped ${skippedMutatingCount} mutating HTTP file request(s) (POST/PUT/PATCH/DELETE); pass includeMutating: true to include them.`,
      details: { skippedMutatingCount }
    });
  }

  let selected = filtered;
  if (filtered.length > HTTP_FILE_MAX_INVARIANTS) {
    selected = filtered.slice(0, HTTP_FILE_MAX_INVARIANTS);
    warnings.push({
      code: "BRIDGE_FORMAT_WARNING",
      message: `HTTP file exceeded maximum of ${HTTP_FILE_MAX_INVARIANTS} emitted invariants; remaining requests were skipped.`
    });
  }

  const usedIds = new Set<string>();
  const invariants: Invariant[] = [];
  const firstOrigin = parsed.entries[0]?.request.origin || "";
  let anyRedactedSecrets = parsed.redactedSecrets;

  for (const entry of selected) {
    const req = entry.request;
    const probeHeaders = mergeHeaders(entry.probeHeaders, globalHeaders);
    if (baseUrlOverride) {
      deleteHeaderCaseInsensitive(probeHeaders, "host");
    }

    const { safe: persistedHeaders, redacted: mergedHeadersRedacted } = stripSensitiveHeaders(
      mergeHeaders(req.headers, globalHeaders)
    );
    deleteHeaderCaseInsensitive(persistedHeaders, "host");
    if (mergedHeadersRedacted) anyRedactedSecrets = true;

    const probeUrl =
      baseUrlOverride && !entry.resolvedFromBaseUrl
        ? buildProbeUrl(baseUrlOverride, entry.probePath, entry.probeQuery)
        : entry.probeUrl;

    let observed: HttpResponseObservation | null = null;
    let probeFailed: unknown = null;

    if (!offline) {
      try {
        observed = await doFetch(probeUrl, {
          method: req.method,
          headers: probeHeaders,
          body: entry.probeBody,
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
        const snippet = extractSafeBodySnippet(observed.text, parsed.secretValues);
        if (snippet) {
          expected.bodyContains = [snippet];
        }
      }
    } else {
      expected.status = 200;
      if (offline) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Offline spec-only mode: emitted ${req.method} ${req.path} without live HTTP probe.`
        });
      } else {
        const safeErr = redactKnownSecrets(probeFailed ? errorMessage(probeFailed) : "unknown error", parsed.secretValues);
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Live probe failed for ${req.method} ${req.path}; fell back to spec-only status 200: ${safeErr}`
        });
      }
    }

    const input: InvariantInput = {
      method: req.method,
      path: req.path,
      ...(Object.keys(req.query).length > 0 ? { query: { ...req.query } } : {}),
      ...(Object.keys(persistedHeaders).length > 0 ? { headers: persistedHeaders } : {}),
      ...(req.body !== undefined ? { body: req.body } : {})
    };

    const methodLower = req.method.toLowerCase();
    const idSeed = req.name ? `${methodLower}-${slugify(req.name)}` : `${methodLower}-${slugify(req.path)}`;
    const label = req.name ? `${req.name} (${req.method} ${req.path})` : `${req.method} ${req.path}`;

    invariants.push({
      id: uniqueId(`inv-http-${idSeed}`, usedIds),
      domain: "api",
      type: "http",
      severity: "hard",
      description: `HTTP ${label} matches ${observed ? "observed" : "spec-only"} HTTP contract`,
      tags: ["api", "http-file", methodLower],
      sourceId: "src-1",
      input,
      expected,
      tolerance: {}
    });
  }

  validateInvariantsOrThrow(invariants);

  const safeBaseUrl = (baseUrlOverride ? sanitizeBaseUrl(baseUrlOverride) : "") || firstOrigin || undefined;

  return {
    domain: "api",
    sources: [
      {
        id: "src-1",
        kind: "http-file",
        ref: isFileSource ? trimmedSource : (safeBaseUrl || "inline"),
        meta: {
          ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
          requestCount: parsed.entries.length,
          ...(anyRedactedSecrets ? { redactedSecrets: true } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings
  };
}
