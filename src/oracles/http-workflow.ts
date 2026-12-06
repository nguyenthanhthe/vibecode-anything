import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { safeFetchBounded } from "../core/http-client.js";
import { queryJsonPath, validateJsonSchema } from "../core/schema.js";
import { diffJsonSubset } from "../core/diff.js";
import {
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  collectJsonSecrets,
  collectSecretValue,
  collectUrlSecrets,
  isForbiddenObjectKey,
  isRecordSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  resolveSafeTargetUrl,
  safeOwnProp,
  stripTerminalEscapes
} from "../core/security.js";
import { collectRuntimeSecretValues, mergeRuntimeVars } from "../core/target-map.js";
import { mergeHeaders } from "../ingestors/trace.js";
import type {
  HttpResponseObservation,
  HttpWorkflowCallbackSpec,
  HttpWorkflowHmacSpec,
  HttpWorkflowPollSpec,
  Invariant,
  JsonPathAssertion,
  JsonSchema,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

export type {
  HttpWorkflowCallbackSpec,
  HttpWorkflowHmacSpec,
  HttpWorkflowPollSpec
};

export interface HttpWorkflowStepExpected {
  status?: number | number[];
  headers?: Record<string, string>;
  bodyExact?: string;
  bodyContains?: string | string[];
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths?: JsonPathAssertion[];
  maxLatencyMs?: number;
}

export interface HttpWorkflowStep {
  id: string;
  method?: string;
  path?: string;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  extract?: Record<string, string>;
  expected?: HttpWorkflowStepExpected;
  poll?: HttpWorkflowPollSpec;
  callback?: HttpWorkflowCallbackSpec;
  hmacSign?: HttpWorkflowHmacSpec;
}

export interface HttpWorkflowInput {
  steps: HttpWorkflowStep[];
  finallySteps?: HttpWorkflowStep[];
  vars?: Record<string, string>;
  cookieJar?: boolean;
  timeoutMs?: number;
  callbackServer?: boolean;
}

export interface WorkflowStepSummary {
  id: string;
  method: string;
  url: string;
  status?: number;
  durationMs: number;
  attempts?: number;
  elapsedMs?: number;
  passed: boolean;
  phase: "main" | "finally";
  failures: string[];
}

export interface WorkflowStepRecord {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  text: string;
  extracted: Record<string, unknown>;
}

export interface WorkflowCallbackScope {
  baseUrl?: string;
  url?: string;
  byStepId?: Map<string, string> | Record<string, string>;
}

export interface WorkflowScope {
  steps?: Map<string, WorkflowStepRecord> | Record<string, WorkflowStepRecord>;
  vars?: Map<string, unknown> | Record<string, unknown>;
  callback?: WorkflowCallbackScope | Record<string, unknown>;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expiresAt: number | null;
  createdAt: number;
}

interface HttpWorkflowObservation extends HttpResponseObservation {
  setCookies: string[];
}

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_DEPTH = 32;
const MAX_PATH_LENGTH = 2048;
const MAX_PATH_TOKENS = 64;
const MAX_COOKIE_BYTES = 4096;
const MAX_COOKIE_NAME_BYTES = 256;
const MAX_COOKIE_PATH_BYTES = 1024;
const MAX_COOKIE_DOMAIN_BYTES = 255;
const MAX_SET_COOKIE_HEADER_BYTES = 64 * 1024;
const MAX_SINGLE_COOKIE_RAW_BYTES = 8192;
const MAX_CALLBACK_QUEUE = 64;
const MAX_CALLBACK_BODY_BYTES = 1024 * 1024;
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
const COOKIE_DOMAIN_RE = /^[a-z0-9.-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TEMPLATE_SINGLE_RE = /^\{\{([^{}]+)\}\}$/;
const TEMPLATE_GLOBAL_RE = /\{\{([^{}]+)\}\}/g;
const FORBIDDEN_PATH_RE = /(?:^|[.[\]"'\s])(?:__proto__|constructor|prototype)(?:$|[.[\]"'\s])/;
const WORKFLOW_SECRET_OPTS = {} as const;
const VALID_HMAC_ALGORITHMS = new Set(["sha256", "sha1", "sha512"]);
const VALID_HMAC_ENCODINGS = new Set(["hex", "base64"]);
const VALID_HMAC_FORMATS = new Set(["raw", "github", "stripe"]);

const isObject = isRecordSafe;
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const posInt = (v: unknown, fb: number): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fb;
const clampInt = (v: unknown, fb: number, min: number, max: number): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) return fb;
  return Math.min(max, Math.max(min, Math.floor(v)));
};
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const isIp = (host: string): boolean => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
const domainMatches = (host: string, dom: string): boolean => host === dom || (!isIp(host) && !isIp(dom) && host.endsWith(`.${dom}`));
const pathMatches = (p: string, cp: string): boolean => p === cp || (p.startsWith(cp) && (cp.endsWith("/") || p[cp.length] === "/"));
const defaultCookiePath = (p: string): string => (!p || !p.startsWith("/") ? "/" : p.lastIndexOf("/") <= 0 ? "/" : p.slice(0, p.lastIndexOf("/")));
const isSensitiveKey = (name: string): boolean => isSensitiveHeaderName(name) || isSensitiveKeyName(name);
const toStr = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v); } catch { return "[UNSERIALIZABLE]"; }
};

function isCookieTokenChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 33 || code === 35 || code === 36 || code === 37 || code === 38 ||
    code === 39 || code === 42 || code === 43 || code === 45 || code === 46 ||
    code === 94 || code === 95 || code === 96 || code === 124 || code === 126
  );
}

/** Strictly O(N) RFC 6265 Set-Cookie splitter that preserves commas inside Expires dates. */
function splitSetCookieHeader(combined: string): string[] {
  const out: string[] = [];
  const len = combined.length;
  let start = 0;
  for (let i = 0; i < len; i++) {
    if (combined.charCodeAt(i) !== 44) continue; // ','
    let j = i + 1;
    while (j < len && (combined.charCodeAt(j) === 32 || combined.charCodeAt(j) === 9)) j++;
    let k = j;
    while (k < len && isCookieTokenChar(combined.charCodeAt(k))) k++;
    if (k > j && k < len && combined.charCodeAt(k) === 61) { // '='
      const part = combined.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = combined.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** Zero-dependency RFC 6265 cookie jar. */
export class CookieJar {
  private readonly cookies: Map<string, StoredCookie>;
  private readonly maxCookies: number;
  private seq: number;

  constructor(maxCookies = 128) {
    this.cookies = new Map<string, StoredCookie>();
    this.maxCookies = Math.max(1, Math.floor(maxCookies));
    this.seq = 0;
  }

  storeFromHeaders(url: string, setCookieHeaders: readonly string[], nowMs = Date.now()): void {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return; }
    const reqHost = parsed.hostname.toLowerCase();
    const defPath = defaultCookiePath(parsed.pathname);

    for (const rawHeader of setCookieHeaders) {
      if (typeof rawHeader !== "string" || !rawHeader.trim()) continue;
      if (CONTROL_CHAR_RE.test(rawHeader) || Buffer.byteLength(rawHeader, "utf8") > MAX_SET_COOKIE_HEADER_BYTES) continue;
      for (const raw of splitSetCookieHeader(rawHeader)) {
        if (!raw || CONTROL_CHAR_RE.test(raw) || Buffer.byteLength(raw, "utf8") > MAX_SINGLE_COOKIE_RAW_BYTES) continue;
        const parts = raw.split(";");
        const first = parts[0] ?? "";
        const eq = first.indexOf("=");
        if (eq <= 0) continue;
        const name = first.slice(0, eq).trim();
        const value = first.slice(eq + 1).trim();
        if (!HTTP_HEADER_NAME_RE.test(name) || CONTROL_CHAR_RE.test(value) || value.includes(";")) continue;
        const nameBytes = Buffer.byteLength(name, "utf8");
        const valBytes = Buffer.byteLength(value, "utf8");
        if (nameBytes > MAX_COOKIE_NAME_BYTES || valBytes > MAX_COOKIE_BYTES) continue;

        let domain = reqHost, hostOnly = true, cookiePath = defPath, secure = false, httpOnly = false, hasMaxAge = false, rejected = false;
        let expiresAt: number | null = null;
        for (let i = 1; i < parts.length; i++) {
          const attr = parts[i].trim();
          if (!attr) continue;
          const aEq = attr.indexOf("=");
          const aName = (aEq === -1 ? attr : attr.slice(0, aEq)).trim().toLowerCase();
          const aVal = aEq === -1 ? "" : attr.slice(aEq + 1).trim();
          if (aName === "domain") {
            const stripped = aVal.startsWith(".") ? aVal.slice(1) : aVal;
            const norm = stripped.toLowerCase();
            if (
              !norm ||
              norm.length > MAX_COOKIE_DOMAIN_BYTES ||
              norm.startsWith(".") ||
              norm.endsWith(".") ||
              norm.includes("..") ||
              !COOKIE_DOMAIN_RE.test(norm) ||
              (norm !== reqHost && !norm.includes(".")) ||
              !domainMatches(reqHost, norm)
            ) {
              rejected = true;
              break;
            }
            domain = norm;
            hostOnly = isIp(reqHost);
          } else if (aName === "path" && aVal.startsWith("/")) {
            if (Buffer.byteLength(aVal, "utf8") > MAX_COOKIE_PATH_BYTES) { rejected = true; break; }
            cookiePath = aVal;
          } else if (aName === "max-age" && /^-?\d+$/.test(aVal)) {
            hasMaxAge = true;
            const secs = Number(aVal);
            expiresAt = secs <= 0 ? 0 : Number.isFinite(secs) ? nowMs + secs * 1000 : Number.MAX_SAFE_INTEGER;
          } else if (aName === "expires" && !hasMaxAge) {
            const ts = Date.parse(aVal);
            if (Number.isFinite(ts)) expiresAt = ts;
          } else if (aName === "secure") secure = true;
          else if (aName === "httponly") httpOnly = true;
        }

        if (rejected) continue;
        const key = `${domain}\0${cookiePath}\0${name}`;
        if (expiresAt !== null && expiresAt <= nowMs) { this.cookies.delete(key); continue; }
        if (!this.cookies.has(key) && this.cookies.size >= this.maxCookies) {
          for (const [k, c] of this.cookies.entries()) if (c.expiresAt !== null && c.expiresAt <= nowMs) this.cookies.delete(k);
          if (this.cookies.size >= this.maxCookies) { const oldest = this.cookies.keys().next().value; if (oldest !== undefined) this.cookies.delete(oldest); }
        }
        this.cookies.delete(key);
        this.cookies.set(key, { name, value, domain, hostOnly, path: cookiePath, secure, httpOnly, expiresAt, createdAt: ++this.seq });
      }
    }
  }

  getCookieHeader(url: string, nowMs = Date.now()): string | undefined {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return undefined; }
    const reqHost = parsed.hostname.toLowerCase();
    const reqPath = parsed.pathname || "/";
    const isHttps = parsed.protocol === "https:";
    const matched: StoredCookie[] = [];

    for (const [key, c] of this.cookies.entries()) {
      if (c.expiresAt !== null && c.expiresAt <= nowMs) { this.cookies.delete(key); continue; }
      if (c.secure && !isHttps) continue;
      if ((c.hostOnly ? reqHost === c.domain : domainMatches(reqHost, c.domain)) && pathMatches(reqPath, c.path)) matched.push(c);
    }
    if (matched.length === 0) return undefined;
    matched.sort((a, b) => b.path.length - a.path.length || a.createdAt - b.createdAt);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  clear(): void { this.cookies.clear(); }
}

function readScope<T>(src: Map<string, T> | Record<string, T> | undefined, key: string): { found: boolean; value: T | undefined } {
  if (!src || !key || isForbiddenObjectKey(key)) return { found: false, value: undefined };
  if (src instanceof Map) return src.has(key) ? { found: true, value: src.get(key) } : { found: false, value: undefined };
  return hasOwn(src, key) ? { found: true, value: safeOwnProp(src, key) as T | undefined } : { found: false, value: undefined };
}

function parseTokens(expr: string): Array<string | number> | null {
  if (!expr || expr.length > MAX_PATH_LENGTH) return null;
  const src = expr.startsWith("[") || expr.startsWith(".") ? expr : `.${expr}`;
  const tokens: Array<string | number> = [];
  const re = /\.([^.[\]]+)|\.?\[(\d+)\]|\.?\[(?:"([^"]*)"|'([^']*)')\]/g;
  for (let i = 0; i < src.length; ) {
    if (tokens.length >= MAX_PATH_TOKENS) return null;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m || m.index !== i) return null;
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? Number(m[2]) : (m[3] ?? m[4] ?? ""));
    i = re.lastIndex;
  }
  return tokens;
}

function safeQueryJsonPath(obj: unknown, expr: string): { found: boolean; value: unknown; blocked?: boolean } {
  if (FORBIDDEN_PATH_RE.test(expr)) return { found: false, value: undefined, blocked: true };
  return queryJsonPath(obj, expr);
}

function walkPath(root: unknown, tokens: readonly (string | number)[]): { found: boolean; value: unknown } {
  let cur: unknown = root;
  for (const tok of tokens) {
    if ((typeof tok === "string" && isForbiddenObjectKey(tok)) || cur === null || cur === undefined) return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      const idx = typeof tok === "number" ? tok : /^\d+$/.test(tok) ? Number(tok) : -1;
      if (idx < 0 || idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else if (typeof cur === "object" && typeof tok === "string" && hasOwn(cur, tok)) {
      cur = safeOwnProp(cur, tok);
    } else return { found: false, value: undefined };
  }
  return { found: true, value: cur };
}

function resolveExpression(rawExpr: string, scope: WorkflowScope): { found: boolean; value: unknown } {
  const expr = rawExpr.trim();
  if (!expr || FORBIDDEN_PATH_RE.test(expr)) return { found: false, value: undefined };

  if (expr.startsWith("vars.")) {
    const vp = expr.slice(5);
    const direct = readScope(scope.vars, vp);
    if (direct.found) return direct;
    const tokens = parseTokens(vp);
    if (!tokens || tokens.length < 2 || typeof tokens[0] !== "string") return { found: false, value: undefined };
    const base = readScope(scope.vars, tokens[0]);
    return base.found ? walkPath(base.value, tokens.slice(1)) : { found: false, value: undefined };
  }

  if (expr.startsWith("callback.")) {
    const cb = scope.callback;
    if (!cb || !isObject(cb)) return { found: false, value: undefined };
    const after = expr.slice(9);
    if (after === "baseUrl") {
      const val = safeOwnProp(cb, "baseUrl");
      return typeof val === "string" && val.length > 0 ? { found: true, value: val } : { found: false, value: undefined };
    }
    if (after === "url") {
      const val = safeOwnProp(cb, "url");
      return typeof val === "string" && val.length > 0 ? { found: true, value: val } : { found: false, value: undefined };
    }
    if (after.endsWith(".url")) {
      const stepId = after.slice(0, -4);
      if (!stepId || isForbiddenObjectKey(stepId)) return { found: false, value: undefined };
      const byStepId = safeOwnProp(cb, "byStepId") as Map<string, string> | Record<string, string> | undefined;
      const mapped = readScope(byStepId, stepId);
      if (mapped.found && typeof mapped.value === "string") return { found: true, value: mapped.value };
      const directStep = readScope(cb as Record<string, unknown>, stepId);
      if (directStep.found && isObject(directStep.value)) {
        const u = safeOwnProp(directStep.value, "url");
        if (typeof u === "string" && u.length > 0) return { found: true, value: u };
      }
      return { found: false, value: undefined };
    }
  }

  if (expr.startsWith("steps.")) {
    const after = expr.slice(6);
    const dot = after.indexOf(".");
    if (dot <= 0) return { found: false, value: undefined };
    const entry = readScope(scope.steps, after.slice(0, dot));
    if (!entry.found || !entry.value) return { found: false, value: undefined };
    const rec = entry.value;
    const rest = after.slice(dot + 1);
    if (rest === "status") return { found: true, value: rec.status };
    if (rest === "body") return { found: true, value: rec.body };
    if (rest.startsWith("headers.")) {
      const target = rest.slice(8).trim().toLowerCase();
      if (!target || isForbiddenObjectKey(target)) return { found: false, value: undefined };
      for (const [k, v] of Object.entries(rec.headers || {})) if (k.toLowerCase() === target) return { found: true, value: v };
      return { found: false, value: undefined };
    }
    if (rest.startsWith("extracted.")) {
      const ep = rest.slice(10);
      if (!isForbiddenObjectKey(ep) && hasOwn(rec.extracted, ep)) return { found: true, value: rec.extracted[ep] };
      const tokens = parseTokens(ep);
      return tokens ? walkPath(rec.extracted, tokens) : { found: false, value: undefined };
    }
    if (rest.startsWith("body.") || rest.startsWith("body[")) {
      const tokens = parseTokens(rest.startsWith("body.") ? rest.slice(5) : rest.slice(4));
      return tokens && tokens.length > 0 ? walkPath(rec.body, tokens) : { found: false, value: undefined };
    }
  }
  return { found: false, value: undefined };
}

/** Recursively interpolates `{{...}}` templates safely with prototype-pollution, cycle, and depth guards. */
export function interpolateWorkflowValue(value: unknown, scope: WorkflowScope): { value: unknown; unresolved: string[] } {
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const ancestors = new WeakSet<object>();
  const mark = (k: string): void => { if (!seen.has(k)) { seen.add(k); unresolved.push(k); } };

  const visit = (node: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) { mark("<max-depth-exceeded>"); return "[TRUNCATED]"; }
    if (typeof node === "string") {
      if (!node.includes("{{")) return node;
      const single = TEMPLATE_SINGLE_RE.exec(node);
      if (single) {
        const expr = single[1].trim();
        const res = resolveExpression(expr, scope);
        if (!res.found) { mark(expr); return node; }
        return res.value;
      }
      return node.replace(TEMPLATE_GLOBAL_RE, (full, rawExpr: string) => {
        const expr = rawExpr.trim();
        const res = resolveExpression(expr, scope);
        if (!res.found) { mark(expr); return full; }
        return toStr(res.value);
      });
    }
    if (node !== null && typeof node === "object") {
      if (ancestors.has(node)) { mark("<circular-reference>"); return "[CIRCULAR]"; }
      ancestors.add(node);
      try {
        if (Array.isArray(node)) return node.map((item) => visit(item, depth + 1));
        if (isObject(node)) {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(node)) {
            if (isForbiddenObjectKey(k)) continue;
            Object.defineProperty(out, k, { value: visit(v, depth + 1), enumerable: true, writable: true, configurable: true });
          }
          return out;
        }
      } finally {
        ancestors.delete(node);
      }
    }
    return node;
  };
  return { value: visit(value, 0), unresolved };
}

function redactText(text: string, secrets: ReadonlySet<string>): string {
  const raw = String(text ?? "");
  if (!raw) return "";
  const preScrub = redactSecretSpans(raw, secrets);
  const stripped = stripTerminalEscapes(preScrub);
  return redactSensitiveText(redactSecretSpans(stripped, secrets));
}

function redactData(value: unknown, secrets: ReadonlySet<string>): unknown {
  return redactDeepValue(value, {
    maxDepth: MAX_DEPTH,
    redactText: (s) => redactText(s, secrets),
    sensitiveKeyMode: "value",
    sensitivePathAware: true
  });
}

function validateHeaders(raw: Record<string, unknown> | undefined, secrets: ReadonlySet<string>): string | null {
  if (!isObject(raw)) return null;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (rawVal === undefined || rawVal === null) continue;
    const trimmed = rawKey.trim();
    if (STRICT_CONTROL_CHARS_RE.test(rawKey) || !trimmed || !HTTP_HEADER_NAME_RE.test(trimmed)) {
      return `invalid HTTP header name ${JSON.stringify(redactText(rawKey, secrets))}`;
    }
    const strVal = String(rawVal);
    if (STRICT_CONTROL_CHARS_RE.test(strVal)) {
      return `invalid HTTP header value for ${JSON.stringify(redactText(trimmed, secrets))}: contains control characters`;
    }
  }
  return null;
}

async function nativeFetchWithCookies(
  url: string,
  { method = "GET", headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS }: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {}
): Promise<HttpWorkflowObservation> {
  const res = await safeFetchBounded(url, {
    method,
    headers,
    body,
    timeoutMs,
    redirectPolicy: "same-origin"
  });
  const setCookies = res.setCookies.flatMap((h) => splitSetCookieHeader(h));
  return { status: res.status, headers: res.headers, text: res.text, json: res.json, setCookies };
}

function hasForbiddenOwnKeysDeep(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasForbiddenOwnKeysDeep(value[i], depth + 1)) return true;
    }
    return false;
  }
  const keys = Object.getOwnPropertyNames(value);
  for (const key of keys) {
    if (isForbiddenObjectKey(key)) return true;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && "value" in desc && hasForbiddenOwnKeysDeep(desc.value, depth + 1)) return true;
  }
  return false;
}

function parseSteps(raw: unknown): HttpWorkflowStep[] | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id.trim() || isForbiddenObjectKey(item.id.trim())) {
      return null;
    }
    const hasCallback = item.callback !== undefined;
    if (hasCallback) {
      if (!isObject(item.callback)) return null;
      if (item.path !== undefined && typeof item.path !== "string") return null;
    } else if (typeof item.path !== "string") {
      return null;
    }
    if (item.poll !== undefined && (!isObject(item.poll) || hasForbiddenOwnKeysDeep(item.poll))) return null;
    if (item.callback !== undefined && hasForbiddenOwnKeysDeep(item.callback)) return null;
    if (item.hmacSign !== undefined && (!isObject(item.hmacSign) || hasForbiddenOwnKeysDeep(item.hmacSign))) return null;
  }
  return raw as HttpWorkflowStep[];
}

interface CapturedCallbackDelivery {
  rawBody: Buffer;
  text: string;
  json: unknown;
  headers: Record<string, string>;
  method: string;
  url: string;
}

interface RegisteredCallbackRoute {
  step: HttpWorkflowStep;
  stepId: string;
  expectedMethod: string;
  routePath: string;
  fullPath: string;
  url: string;
  configError?: string;
  queue: CapturedCallbackDelivery[];
  waiters: Array<(delivery: CapturedCallbackDelivery) => void>;
}

interface CallbackServerState {
  server: http.Server;
  baseUrl: string;
  routes: RegisteredCallbackRoute[];
  routeByStep: Map<HttpWorkflowStep, RegisteredCallbackRoute>;
  pendingCancelWaiters: Set<() => void>;
  cursorIndex: number;
}

function normalizeCallbackRoutePath(rawRoute: string): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof rawRoute !== "string") {
    return { ok: false, error: "callback.path must be a string" };
  }
  if (STRICT_CONTROL_CHARS_RE.test(rawRoute)) {
    return { ok: false, error: "callback.path must not contain control characters" };
  }
  if (rawRoute.includes("\\")) {
    return { ok: false, error: "callback.path must not contain backslashes" };
  }
  const withoutQueryOrHash = (rawRoute.split(/[?#]/, 1)[0] ?? "/").trim() || "/";
  const withSlash = withoutQueryOrHash.startsWith("/") ? withoutQueryOrHash : `/${withoutQueryOrHash}`;
  const segments = withSlash.split("/");
  if (segments.some((seg) => seg === "..")) {
    return { ok: false, error: "callback.path must not contain '..' path traversal" };
  }
  const cleaned = withSlash.replace(/\/{2,}/g, "/");
  return { ok: true, path: cleaned || "/" };
}

async function startCallbackServer(
  allSteps: readonly HttpWorkflowStep[],
  secrets: Set<string>
): Promise<CallbackServerState> {
  const nonce = crypto.randomBytes(12).toString("hex");
  const pendingCancelWaiters = new Set<() => void>();
  const routes: RegisteredCallbackRoute[] = [];
  const routeByStep = new Map<HttpWorkflowStep, RegisteredCallbackRoute>();

  const server = http.createServer((req, res) => {
    req.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(400, { "Content-Type": "application/json" });
      }
      res.end();
    });

    let pathname = "/";
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      pathname = parsed.pathname;
    } catch {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end('{"error":"not_found"}');
      return;
    }

    const reqMethod = String(req.method || "GET").trim().toUpperCase();
    const matchedRoute = routes.find((r) => !r.configError && r.fullPath === pathname && r.expectedMethod === reqMethod);
    if (!matchedRoute) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end('{"error":"not_found"}');
      return;
    }

    const rawCl = req.headers["content-length"];
    const clStr = Array.isArray(rawCl) ? rawCl[0] : rawCl;
    if (clStr !== undefined) {
      const clNum = Number(clStr);
      if (Number.isFinite(clNum) && clNum > MAX_CALLBACK_BODY_BYTES) {
        res.writeHead(413, { "Content-Type": "application/json", "Connection": "close" });
        res.end('{"error":"payload_too_large"}');
        req.resume();
        const graceTimer = setTimeout(() => {
          if (!req.destroyed) req.destroy();
        }, 2000);
        graceTimer.unref?.();
        req.once("end", () => clearTimeout(graceTimer));
        req.once("close", () => clearTimeout(graceTimer));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;
    let aborted = false;

    req.on("aborted", () => {
      aborted = true;
    });

    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge || aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_CALLBACK_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (!res.headersSent) {
          res.writeHead(413, { "Content-Type": "application/json", "Connection": "close" });
          res.end('{"error":"payload_too_large"}');
        }
        const graceTimer = setTimeout(() => {
          if (!req.destroyed) req.destroy();
        }, 2000);
        graceTimer.unref?.();
        req.once("end", () => clearTimeout(graceTimer));
        req.once("close", () => clearTimeout(graceTimer));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (tooLarge || aborted) return;
      if (matchedRoute.waiters.length === 0 && matchedRoute.queue.length >= MAX_CALLBACK_QUEUE) {
        if (!res.headersSent) {
          res.writeHead(429, { "Content-Type": "application/json", "Connection": "close" });
          res.end('{"error":"too_many_requests"}');
        }
        return;
      }

      const rawBody = Buffer.concat(chunks);
      const text = rawBody.toString("utf8");
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          // non-JSON callback payload
        }
      }

      const normHeaders: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(req.headers)) {
        const lk = hk.toLowerCase();
        if (!lk || isForbiddenObjectKey(lk) || hv === undefined) continue;
        normHeaders[lk] = Array.isArray(hv) ? hv.join(", ") : String(hv);
      }

      const delivery: CapturedCallbackDelivery = {
        rawBody,
        text,
        json,
        headers: normHeaders,
        method: reqMethod,
        url: req.url || matchedRoute.fullPath
      };

      const waiter = matchedRoute.waiters.shift();
      if (waiter) {
        waiter(delivery);
      } else {
        matchedRoute.queue.push(delivery);
      }

      if (!res.headersSent) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.on("error", () => {
    // Prevent unhandled server socket errors from crashing process.
  });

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
    server.listen(0, "127.0.0.1");
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") {
    await closeCallbackServer(server);
    throw new VibecodeError("INTERNAL_ERROR", "Failed to bind ephemeral loopback callback server.");
  }

  const baseUrl = `http://127.0.0.1:${addr.port}/_cb/${nonce}`;
  let cbIdx = 0;
  for (const step of allSteps) {
    if (step.callback === undefined) continue;
    const rawMethod = typeof step.callback.method === "string" ? step.callback.method.trim().toUpperCase() : "POST";
    const rawRouteInput = step.callback.path ?? step.path ?? "/";
    if (typeof rawRouteInput === "string") {
      collectUrlSecrets(secrets, rawRouteInput, WORKFLOW_SECRET_OPTS);
    }
    let configError: string | undefined;
    if (!rawMethod || STRICT_CONTROL_CHARS_RE.test(rawMethod) || !HTTP_METHOD_RE.test(rawMethod)) {
      configError = `CONFIG_INVALID: invalid callback HTTP method ${JSON.stringify(rawMethod)}`;
    }
    const norm = normalizeCallbackRoutePath(typeof rawRouteInput === "string" ? rawRouteInput : "/");
    if (!norm.ok && !configError) {
      configError = `CONFIG_INVALID: ${norm.error}`;
    }
    const routePath = norm.ok ? norm.path : "/";
    const safeStepSlug = step.id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "step";
    const routeSuffix = routePath === "/" ? "" : routePath;
    const fullPath = `/_cb/${nonce}/${cbIdx}-${safeStepSlug}${routeSuffix}`;
    const url = `http://127.0.0.1:${addr.port}${fullPath}`;
    const registered: RegisteredCallbackRoute = {
      step,
      stepId: step.id,
      expectedMethod: rawMethod || "POST",
      routePath,
      fullPath,
      url,
      ...(configError ? { configError } : {}),
      queue: [],
      waiters: []
    };
    routes.push(registered);
    routeByStep.set(step, registered);
    cbIdx += 1;
  }

  return {
    server,
    baseUrl,
    routes,
    routeByStep,
    pendingCancelWaiters,
    cursorIndex: 0
  };
}

async function closeCallbackServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      resolve();
    };
    const fallback = setTimeout(finish, 1000);
    fallback.unref?.();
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
    if (!server.listening) {
      finish();
      return;
    }
    try {
      server.close(() => finish());
    } catch {
      finish();
    }
  });
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, targetName: string): void {
  const lower = targetName.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
}

function computeHmacDigest(
  algorithm: "sha256" | "sha1" | "sha512",
  encoding: "hex" | "base64",
  secret: string,
  payloadBuf: Buffer
): string {
  return crypto.createHmac(algorithm, secret).update(payloadBuf).digest(encoding);
}

interface ResolvedHmacConfig {
  header: string;
  secret: string;
  algorithm: "sha256" | "sha1" | "sha512";
  prefix?: string;
  encoding: "hex" | "base64";
  format: "raw" | "github" | "stripe";
  timestampHeader?: string;
  timestampSec?: number;
  toleranceSec?: number;
}

function resolveHmacConfig(
  spec: unknown,
  scope: WorkflowScope,
  secrets: Set<string>,
  mode: "sign" | "verify"
): { ok: true; config: ResolvedHmacConfig } | { ok: false; code: "CONFIG_INVALID" | "HMAC_VERIFICATION_FAILED"; message: string } {
  const errCode = mode === "verify" ? "HMAC_VERIFICATION_FAILED" : "CONFIG_INVALID";
  if (!isObject(spec)) {
    return { ok: false, code: errCode, message: `${errCode}: hmac specification must be a plain object` };
  }
  const rawHeader = safeOwnProp(spec, "header");
  if (typeof rawHeader !== "string" || !rawHeader.trim() || STRICT_CONTROL_CHARS_RE.test(rawHeader)) {
    return { ok: false, code: errCode, message: `${errCode}: hmac.header must be a valid HTTP header name` };
  }
  const header = rawHeader.trim();
  if (isForbiddenObjectKey(header) || !HTTP_HEADER_NAME_RE.test(header)) {
    return { ok: false, code: errCode, message: `${errCode}: hmac.header contains invalid characters or forbidden key` };
  }

  const rawTsHeader = safeOwnProp(spec, "timestampHeader");
  let timestampHeader: string | undefined;
  if (rawTsHeader !== undefined) {
    if (typeof rawTsHeader !== "string" || !rawTsHeader.trim() || STRICT_CONTROL_CHARS_RE.test(rawTsHeader)) {
      return { ok: false, code: errCode, message: `${errCode}: hmac.timestampHeader must be a valid HTTP header name` };
    }
    const tsHdr = rawTsHeader.trim();
    if (isForbiddenObjectKey(tsHdr) || !HTTP_HEADER_NAME_RE.test(tsHdr)) {
      return { ok: false, code: errCode, message: `${errCode}: hmac.timestampHeader contains invalid characters or forbidden key` };
    }
    timestampHeader = tsHdr;
  }

  const rawAlg = safeOwnProp(spec, "algorithm");
  const algorithmStr = rawAlg === undefined ? "sha256" : String(rawAlg);
  if (!VALID_HMAC_ALGORITHMS.has(algorithmStr)) {
    return { ok: false, code: errCode, message: `${errCode}: unsupported hmac algorithm ${JSON.stringify(algorithmStr)}` };
  }
  const algorithm = algorithmStr as "sha256" | "sha1" | "sha512";

  const rawEnc = safeOwnProp(spec, "encoding");
  const encodingStr = rawEnc === undefined ? "hex" : String(rawEnc);
  if (!VALID_HMAC_ENCODINGS.has(encodingStr)) {
    return { ok: false, code: errCode, message: `${errCode}: unsupported hmac encoding ${JSON.stringify(encodingStr)}` };
  }
  const encoding = encodingStr as "hex" | "base64";

  const rawFmt = safeOwnProp(spec, "format");
  const formatStr = rawFmt === undefined ? "raw" : String(rawFmt);
  if (!VALID_HMAC_FORMATS.has(formatStr)) {
    return { ok: false, code: errCode, message: `${errCode}: unsupported hmac format ${JSON.stringify(formatStr)}` };
  }
  const format = formatStr as "raw" | "github" | "stripe";

  const rawPrefix = safeOwnProp(spec, "prefix");
  let prefix: string | undefined;
  if (rawPrefix !== undefined) {
    if (typeof rawPrefix !== "string" || STRICT_CONTROL_CHARS_RE.test(rawPrefix)) {
      return { ok: false, code: errCode, message: `${errCode}: hmac.prefix must be a string without control characters` };
    }
    prefix = rawPrefix;
  }

  const rawTsSec = safeOwnProp(spec, "timestampSec");
  let timestampSec: number | undefined;
  if (rawTsSec !== undefined) {
    if (typeof rawTsSec !== "number" || !Number.isFinite(rawTsSec) || rawTsSec < 0) {
      return { ok: false, code: errCode, message: `${errCode}: hmac.timestampSec must be a finite number >= 0` };
    }
    timestampSec = Math.floor(rawTsSec);
  }

  const rawTolSec = safeOwnProp(spec, "toleranceSec");
  let toleranceSec: number | undefined;
  if (rawTolSec !== undefined) {
    if (typeof rawTolSec !== "number" || !Number.isFinite(rawTolSec) || rawTolSec < 0) {
      return { ok: false, code: errCode, message: `${errCode}: hmac.toleranceSec must be a finite number >= 0` };
    }
    toleranceSec = Math.floor(rawTolSec);
  }

  const rawSecretVar = safeOwnProp(spec, "secretVar");
  const rawSecret = safeOwnProp(spec, "secret");
  let resolvedSecret = "";

  if (rawSecretVar !== undefined) {
    if (typeof rawSecretVar !== "string" || !rawSecretVar.trim() || isForbiddenObjectKey(rawSecretVar.trim())) {
      return { ok: false, code: errCode, message: `${errCode}: invalid hmac.secretVar` };
    }
    const varLookup = readScope(scope.vars, rawSecretVar.trim());
    if (!varLookup.found || typeof varLookup.value !== "string" || varLookup.value.length === 0) {
      return { ok: false, code: errCode, message: `${errCode}: missing non-empty HMAC secret variable "${rawSecretVar.trim()}"` };
    }
    resolvedSecret = varLookup.value;
  } else if (rawSecret !== undefined) {
    if (typeof rawSecret !== "string") {
      return { ok: false, code: errCode, message: `${errCode}: hmac.secret must be a string` };
    }
    const interpRes = interpolateWorkflowValue(rawSecret, scope);
    if (interpRes.unresolved.length > 0 || typeof interpRes.value !== "string" || interpRes.value.length === 0) {
      return { ok: false, code: errCode, message: `${errCode}: unresolved or empty HMAC secret` };
    }
    resolvedSecret = interpRes.value;
  } else {
    return { ok: false, code: errCode, message: `${errCode}: missing hmac.secretVar or hmac.secret` };
  }

  collectSecretValue(secrets, resolvedSecret, WORKFLOW_SECRET_OPTS);
  return {
    ok: true,
    config: {
      header,
      secret: resolvedSecret,
      algorithm,
      ...(prefix !== undefined ? { prefix } : {}),
      encoding,
      format,
      ...(timestampHeader !== undefined ? { timestampHeader } : {}),
      ...(timestampSec !== undefined ? { timestampSec } : {}),
      ...(toleranceSec !== undefined ? { toleranceSec } : {})
    }
  };
}

function applyHmacSignatureToHeaders(
  cfg: ResolvedHmacConfig,
  headers: Record<string, string>,
  bodyText: string
): void {
  const bodyBuf = Buffer.from(bodyText, "utf8");
  deleteHeaderCaseInsensitive(headers, cfg.header);
  if (cfg.timestampHeader !== undefined) {
    deleteHeaderCaseInsensitive(headers, cfg.timestampHeader);
  }

  if (cfg.format === "stripe") {
    const ts = cfg.timestampSec !== undefined ? cfg.timestampSec : Math.floor(Date.now() / 1000);
    const signedPayload = Buffer.concat([Buffer.from(`${ts}.`, "utf8"), bodyBuf]);
    const sig = computeHmacDigest(cfg.algorithm, cfg.encoding, cfg.secret, signedPayload);
    headers[cfg.header] = `t=${ts},v1=${sig}`;
    if (cfg.timestampHeader !== undefined) {
      headers[cfg.timestampHeader] = String(ts);
    }
    return;
  }

  const prefix = cfg.format === "github" ? (cfg.prefix !== undefined ? cfg.prefix : `${cfg.algorithm}=`) : (cfg.prefix ?? "");
  const digest = computeHmacDigest(cfg.algorithm, cfg.encoding, cfg.secret, bodyBuf);
  headers[cfg.header] = `${prefix}${digest}`;
  if (cfg.timestampHeader !== undefined) {
    const ts = cfg.timestampSec !== undefined ? cfg.timestampSec : Math.floor(Date.now() / 1000);
    headers[cfg.timestampHeader] = String(ts);
  }
}

function verifyCallbackHmac(
  cfg: ResolvedHmacConfig,
  delivery: CapturedCallbackDelivery
): { ok: true } | { ok: false; message: string } {
  const actualRaw = safeOwnProp(delivery.headers, cfg.header.toLowerCase());
  if (typeof actualRaw !== "string" || actualRaw.length === 0) {
    return { ok: false, message: `HMAC_VERIFICATION_FAILED: missing signature header ${cfg.header}` };
  }

  if (cfg.format === "stripe") {
    let parsedTs: number | null = null;
    const v1Tokens: string[] = [];
    for (const part of actualRaw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k === "t") {
        if (/^-?\d+$/.test(v)) {
          const n = Number(v);
          if (Number.isSafeInteger(n)) parsedTs = n;
        }
      } else if (k === "v1" && v) {
        v1Tokens.push(v);
      }
    }
    if (parsedTs === null || v1Tokens.length === 0) {
      return { ok: false, message: "HMAC_VERIFICATION_FAILED: malformed stripe signature header" };
    }
    const tol = cfg.toleranceSec !== undefined ? cfg.toleranceSec : 300;
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - parsedTs) > tol) {
      return { ok: false, message: "HMAC_VERIFICATION_FAILED: stripe timestamp outside tolerance" };
    }
    const signedPayload = Buffer.concat([Buffer.from(`${parsedTs}.`, "utf8"), delivery.rawBody]);
    const expectedSig = computeHmacDigest(cfg.algorithm, cfg.encoding, cfg.secret, signedPayload);
    const expectedCmp = cfg.encoding === "hex" ? expectedSig.toLowerCase() : expectedSig;
    let anyMatch = false;
    for (const candidate of v1Tokens) {
      const candidateCmp = cfg.encoding === "hex" ? candidate.toLowerCase() : candidate;
      if (timingSafeEqualStrings(candidateCmp, expectedCmp)) {
        anyMatch = true;
      }
    }
    if (!anyMatch) {
      return { ok: false, message: "HMAC_VERIFICATION_FAILED: stripe signature mismatch" };
    }
    return { ok: true };
  }

  if (cfg.format === "github") {
    const prefix = cfg.prefix !== undefined ? cfg.prefix : `${cfg.algorithm}=`;
    const expected = `${prefix}${computeHmacDigest(cfg.algorithm, cfg.encoding, cfg.secret, delivery.rawBody)}`;
    const matched = cfg.encoding === "hex"
      ? timingSafeEqualStrings(actualRaw.toLowerCase(), expected.toLowerCase())
      : timingSafeEqualStrings(actualRaw, expected);
    if (!matched) {
      return { ok: false, message: "HMAC_VERIFICATION_FAILED: github signature mismatch" };
    }
    return { ok: true };
  }

  // raw
  const prefix = cfg.prefix ?? "";
  const digest = computeHmacDigest(cfg.algorithm, cfg.encoding, cfg.secret, delivery.rawBody);
  let matched: boolean;
  if (cfg.encoding === "hex") {
    if (prefix) {
      matched =
        actualRaw.startsWith(prefix) &&
        timingSafeEqualStrings(actualRaw.slice(prefix.length).toLowerCase(), digest.toLowerCase());
    } else {
      matched = timingSafeEqualStrings(actualRaw.toLowerCase(), digest.toLowerCase());
    }
  } else {
    matched = timingSafeEqualStrings(actualRaw, `${prefix}${digest}`);
  }
  if (!matched) {
    return { ok: false, message: "HMAC_VERIFICATION_FAILED: signature mismatch" };
  }
  return { ok: true };
}

function prevalidatePollSpec(poll: HttpWorkflowPollSpec): {
  ok: true;
  compiledRegexes: Map<number, RegExp>;
} | { ok: false; message: string } {
  const compiledRegexes = new Map<number, RegExp>();
  const untilJsonPath = Array.isArray(poll.untilJsonPath) ? poll.untilJsonPath : [];
  for (let i = 0; i < untilJsonPath.length; i++) {
    const a = untilJsonPath[i];
    if (!isObject(a) || typeof a.path !== "string" || !a.path.trim()) {
      return { ok: false, message: `CONFIG_INVALID: poll.untilJsonPath[${i}].path must be a non-empty string` };
    }
    if (FORBIDDEN_PATH_RE.test(a.path)) {
      return { ok: false, message: `CONFIG_INVALID: poll.untilJsonPath[${i}] blocked prototype key in ${a.path}` };
    }
    if (hasOwn(a, "matches")) {
      if (typeof a.matches !== "string") {
        return { ok: false, message: `CONFIG_INVALID: poll.untilJsonPath[${i}].matches must be a string regex` };
      }
      try {
        compiledRegexes.set(i, new RegExp(a.matches));
      } catch (err: unknown) {
        return { ok: false, message: `CONFIG_INVALID: poll.untilJsonPath[${i}] invalid regex ${a.matches}: ${errorMessage(err)}` };
      }
    }
  }
  return { ok: true, compiledRegexes };
}

function matchesPollCondition(
  poll: HttpWorkflowPollSpec,
  expected: HttpWorkflowStepExpected | undefined,
  obs: HttpWorkflowObservation,
  compiledRegexes: ReadonlyMap<number, RegExp>,
  secrets: ReadonlySet<string>
): { matched: true } | { matched: false; reason: string } {
  const hasUntilStatus = poll.untilStatus !== undefined;
  const hasUntilJsonPath = Array.isArray(poll.untilJsonPath) && poll.untilJsonPath.length > 0;
  const hasUntilBodyContains = poll.untilBodyContains !== undefined;

  if (!hasUntilStatus && !hasUntilJsonPath && !hasUntilBodyContains) {
    if (expected?.status !== undefined) {
      const accepted = Array.isArray(expected.status) ? expected.status : [expected.status];
      return accepted.includes(obs.status)
        ? { matched: true }
        : { matched: false, reason: `status expected ${JSON.stringify(accepted)}, got ${obs.status}` };
    }
    return obs.status >= 200 && obs.status < 300
      ? { matched: true }
      : { matched: false, reason: `status ${obs.status} not 2xx` };
  }

  if (hasUntilStatus) {
    const accepted = Array.isArray(poll.untilStatus) ? poll.untilStatus : [poll.untilStatus];
    if (!accepted.includes(obs.status)) {
      return { matched: false, reason: `untilStatus expected ${JSON.stringify(accepted)}, got ${obs.status}` };
    }
  }

  if (hasUntilBodyContains) {
    const needles = Array.isArray(poll.untilBodyContains) ? poll.untilBodyContains : [poll.untilBodyContains];
    for (const needle of needles) {
      const s = String(needle);
      if (!obs.text.includes(s)) {
        return { matched: false, reason: redactText(`body missing ${JSON.stringify(s)}`, secrets) };
      }
    }
  }

  if (hasUntilJsonPath) {
    const assertions = poll.untilJsonPath!;
    for (let i = 0; i < assertions.length; i++) {
      const a = assertions[i];
      if (obs.json === null) {
        return { matched: false, reason: `untilJsonPath ${a.path}: response is not valid JSON` };
      }
      const q = safeQueryJsonPath(obs.json, a.path);
      if (q.blocked) {
        return { matched: false, reason: `untilJsonPath ${a.path}: blocked prototype key` };
      }
      if (!q.found) {
        return { matched: false, reason: `untilJsonPath ${a.path}: not found` };
      }
      if (hasOwn(a, "equals")) {
        if (JSON.stringify(q.value) !== JSON.stringify(a.equals)) {
          const mask = isSensitiveKeyName(a.path);
          return {
            matched: false,
            reason: redactText(
              `untilJsonPath ${a.path}: expected ${mask ? '"[REDACTED]"' : JSON.stringify(redactData(a.equals, secrets))}, got ${mask ? '"[REDACTED]"' : JSON.stringify(redactData(q.value, secrets))}`,
              secrets
            )
          };
        }
      } else if (hasOwn(a, "matches")) {
        const re = compiledRegexes.get(i);
        if (!re || !re.test(String(q.value))) {
          const mask = isSensitiveKeyName(a.path);
          return {
            matched: false,
            reason: redactText(
              `untilJsonPath ${a.path}: expected match ${mask ? '"[REDACTED]"' : JSON.stringify(a.matches)}, got ${mask ? '"[REDACTED]"' : JSON.stringify(redactData(q.value, secrets))}`,
              secrets
            )
          };
        }
      }
    }
  }

  return { matched: true };
}

function applyExtractions(
  step: HttpWorkflowStep,
  obs: HttpWorkflowObservation,
  scope: { steps: Map<string, WorkflowStepRecord>; vars: Map<string, unknown> },
  secrets: Set<string>,
  failures: string[]
): Record<string, unknown> {
  const extracted = Object.create(null) as Record<string, unknown>;
  if (!isObject(step.extract)) return extracted;
  for (const [rawVarName, rawExpr] of Object.entries(step.extract)) {
    const varName = rawVarName.trim();
    if (!varName || isForbiddenObjectKey(varName) || FORBIDDEN_PATH_RE.test(rawVarName)) {
      failures.push(`extract "${rawVarName}": forbidden variable name`);
      continue;
    }
    if (typeof rawExpr !== "string" || !rawExpr.trim()) { failures.push(`extract "${varName}": invalid expression`); continue; }
    const expr = rawExpr.trim();
    let found = false, val: unknown;
    if (expr.toLowerCase() === "status") { found = true; val = obs.status; }
    else if (/^header:/i.test(expr)) {
      const hKey = expr.slice(7).trim().toLowerCase();
      if (hKey && !isForbiddenObjectKey(hKey) && hasOwn(obs.headers, hKey)) { found = true; val = obs.headers[hKey]; }
    } else if (expr.startsWith("$")) {
      if (FORBIDDEN_PATH_RE.test(expr)) { failures.push(`extract "${varName}": blocked prototype key in "${expr}"`); continue; }
      if (obs.json !== null && obs.json !== undefined) {
        const q = safeQueryJsonPath(obs.json, expr);
        if (q.blocked) { failures.push(`extract "${varName}": blocked prototype key in "${expr}"`); continue; }
        found = q.found;
        val = q.value;
      }
    } else { failures.push(`extract "${varName}": unsupported extractor "${expr}"`); continue; }
    if (!found) { failures.push(`extract "${varName}" (${expr}): not found`); continue; }
    extracted[varName] = val;
    scope.vars.set(varName, val);
    const valStr = toStr(val);
    if (isSensitiveKeyName(varName) || isSensitiveKeyName(expr) || redactSensitiveText(valStr) !== valStr) {
      collectSecretValue(secrets, valStr, WORKFLOW_SECRET_OPTS);
    }
    if (val !== null && typeof val === "object") collectJsonSecrets(secrets, val, { maxDepth: MAX_DEPTH, ...WORKFLOW_SECRET_OPTS });
  }
  return extracted;
}

function evaluateExpectations(
  expected: HttpWorkflowStepExpected | undefined,
  obs: HttpWorkflowObservation,
  durationMs: number,
  failures: string[],
  secrets: ReadonlySet<string>
): Record<string, unknown> {
  const diff: Record<string, unknown> = {};
  if (!expected) return diff;
  const safeJson = (val: unknown): string => JSON.stringify(redactData(val, secrets));
  if (expected.status !== undefined) {
    const accepted = Array.isArray(expected.status) ? expected.status : [expected.status];
    if (!accepted.includes(obs.status)) failures.push(`status expected ${JSON.stringify(accepted)}, got ${obs.status}`);
  }
  if (typeof expected.maxLatencyMs === "number" && durationMs > expected.maxLatencyMs) failures.push(`latency ${durationMs}ms > maxLatencyMs ${expected.maxLatencyMs}ms`);
  if (expected.bodyExact !== undefined && obs.text !== String(expected.bodyExact)) failures.push("bodyExact mismatch");
  if (expected.bodyContains !== undefined) {
    for (const n of Array.isArray(expected.bodyContains) ? expected.bodyContains : [expected.bodyContains]) {
      if (!obs.text.includes(String(n))) failures.push(`body missing ${safeJson(String(n))}`);
    }
  }
  if (isObject(expected.headers)) {
    for (const [k, v] of Object.entries(expected.headers)) {
      const actual = obs.headers[k.toLowerCase()], expStr = String(v);
      if (actual === undefined) failures.push(`missing header ${k}`);
      else if (actual.toLowerCase() !== expStr.toLowerCase() && !actual.toLowerCase().includes(expStr.toLowerCase())) {
        const mask = isSensitiveKey(k);
        failures.push(`header ${k} expected ${mask ? "[REDACTED]" : safeJson(expStr)}, got ${mask ? "[REDACTED]" : safeJson(actual)}`);
      }
    }
  }
  if (expected.jsonSchema) {
    if (obs.json === null) failures.push("response is not valid JSON (required by jsonSchema assertion)");
    else {
      const errs = validateJsonSchema(obs.json, expected.jsonSchema, "$");
      if (errs.length > 0) { for (const e of errs.slice(0, 10)) failures.push(`jsonSchema ${e.path}: ${e.message}`); diff.jsonSchema = errs; }
    }
  }
  if (expected.jsonSubset !== undefined) {
    const sub = diffJsonSubset(expected.jsonSubset, obs.json, "$");
    if (sub.length > 0) {
      for (const e of sub.slice(0, 10)) {
        const mask = isSensitiveKeyName(e.path);
        failures.push(`jsonSubset ${e.path}: expected ${mask ? '"[REDACTED]"' : safeJson(e.expected)}, got ${mask ? '"[REDACTED]"' : safeJson(e.actual)}`);
      }
      diff.jsonSubset = sub;
    }
  }
  const jpDiffs: Array<Record<string, unknown>> = [];
  for (const a of expected.jsonPaths || []) {
    if (FORBIDDEN_PATH_RE.test(a.path)) { failures.push(`jsonPath ${a.path}: blocked prototype key`); jpDiffs.push({ path: a.path, error: "blocked prototype key" }); continue; }
    if (obs.json === null) { failures.push(`jsonPath ${a.path}: response is not valid JSON`); jpDiffs.push({ path: a.path, expected: a.equals, actual: undefined }); continue; }
    const q = safeQueryJsonPath(obs.json, a.path);
    if (q.blocked) { failures.push(`jsonPath ${a.path}: blocked prototype key`); jpDiffs.push({ path: a.path, error: "blocked prototype key" }); continue; }
    if (!q.found) { failures.push(`jsonPath ${a.path}: not found`); jpDiffs.push({ path: a.path, expected: a.equals, actual: undefined }); continue; }
    let ok = true;
    if (hasOwn(a, "equals")) ok = JSON.stringify(q.value) === JSON.stringify(a.equals);
    else if (hasOwn(a, "matches")) {
      if (typeof a.matches !== "string") {
        failures.push(`jsonPath ${a.path}: invalid regex pattern`);
        jpDiffs.push({ path: a.path, expected: a.matches, actual: q.value, error: "invalid regex pattern" });
        continue;
      }
      try { ok = new RegExp(a.matches).test(String(q.value)); } catch (err: unknown) {
        const msg = errorMessage(err);
        failures.push(`jsonPath ${a.path}: invalid regex ${a.matches}: ${msg}`);
        jpDiffs.push({ path: a.path, expected: a.matches, actual: q.value, error: msg });
        continue;
      }
    }
    if (!ok) {
      const expVal = hasOwn(a, "equals") ? a.equals : a.matches;
      const mask = isSensitiveKeyName(a.path);
      failures.push(`jsonPath ${a.path}: expected ${mask ? '"[REDACTED]"' : safeJson(expVal)}, got ${mask ? '"[REDACTED]"' : safeJson(q.value)}`);
      jpDiffs.push({ path: a.path, expected: expVal, actual: q.value });
    }
  }
  if (jpDiffs.length > 0) diff.jsonPaths = jpDiffs;
  return diff;
}

/** Verifies a stateful multi-step HTTP workflow with RFC 6265 cookies, extraction, polling, callbacks, HMAC, and guaranteed finally cleanup. */
export async function verifyHttpWorkflow(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps = {}): Promise<OracleInvariantOutcome> {
  const rawInput = (invariant.input || {}) as Record<string, unknown>;
  const steps = parseSteps(rawInput.steps);
  if (!steps || steps.length === 0) {
    const msg = "http_workflow requires a non-empty input.steps array of { id, path } or callback steps";
    return {
      status: "fail",
      score: 0,
      failures: [msg],
      diff: { code: "CONFIG_INVALID" },
      diagnostic: { code: "CONFIG_INVALID", message: msg },
      metrics: { totalSteps: 0, passedMainSteps: 0, finallyStepsExecuted: 0, stepSummaries: [] }
    };
  }
  const finallySteps = rawInput.finallySteps !== undefined ? parseSteps(rawInput.finallySteps) : [];
  if (finallySteps === null) {
    const msg = "http_workflow input.finallySteps must be an array of { id, path } or callback steps";
    return {
      status: "fail",
      score: 0,
      failures: [msg],
      diff: { code: "CONFIG_INVALID" },
      diagnostic: { code: "CONFIG_INVALID", message: msg },
      metrics: { totalSteps: steps.length, passedMainSteps: 0, finallyStepsExecuted: 0, stepSummaries: [] }
    };
  }

  const allSteps = [...steps, ...finallySteps];
  const hasOutboundHttpStep = allSteps.some((s) => s.callback === undefined);
  if (hasOutboundHttpStep && !ctx.target) {
    throw new VibecodeError("TARGET_MISSING", "Missing --target <base-url> for HTTP workflow verification.");
  }

  const workflowTimeoutMs = posInt(rawInput.timeoutMs, DEFAULT_TIMEOUT_MS);
  const useJar = rawInput.cookieJar !== false;
  const cookieJar = new CookieJar();
  const secrets = new Set<string>();
  const callbackScope: WorkflowCallbackScope = {};
  const scope: { steps: Map<string, WorkflowStepRecord>; vars: Map<string, unknown>; callback: WorkflowCallbackScope } = {
    steps: new Map<string, WorkflowStepRecord>(),
    vars: new Map<string, unknown>(),
    callback: callbackScope
  };
  if (ctx.target) {
    collectUrlSecrets(secrets, ctx.target, WORKFLOW_SECRET_OPTS);
  }
  // Runtime vars (--var / VIBECODE_VAR_* / SDK ctx.vars) override contract input.vars in-memory only.
  const contractVars: Record<string, unknown> = isObject(rawInput.vars) ? rawInput.vars : {};
  const contractStringVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(contractVars)) if (typeof v === "string" && !isForbiddenObjectKey(k)) contractStringVars[k] = v;
  const effectiveVars: Record<string, unknown> = { ...contractVars, ...mergeRuntimeVars(contractStringVars, ctx.vars) };
  for (const [k, v] of Object.entries(effectiveVars)) {
    if (isForbiddenObjectKey(k)) continue;
    scope.vars.set(k, v);
    if (typeof v === "string" && (isSensitiveKeyName(k) || redactSensitiveText(v) !== v)) collectSecretValue(secrets, v, WORKFLOW_SECRET_OPTS);
    else if (v !== null && typeof v === "object") collectJsonSecrets(secrets, v, { maxDepth: MAX_DEPTH, ...WORKFLOW_SECRET_OPTS });
  }
  for (const runtimeSecret of collectRuntimeSecretValues(ctx.vars)) collectSecretValue(secrets, runtimeSecret, WORKFLOW_SECRET_OPTS);
  if (isObject(ctx.headers)) for (const [k, v] of Object.entries(ctx.headers)) if (isSensitiveKey(k)) collectSecretValue(secrets, v, WORKFLOW_SECRET_OPTS);

  const hasCallbackSteps = allSteps.some((s) => s.callback !== undefined);
  const shouldStartCallbackServer = hasCallbackSteps || rawInput.callbackServer === true;
  let callbackState: CallbackServerState | null = null;
  if (shouldStartCallbackServer) {
    callbackState = await startCallbackServer(allSteps, secrets);
    const byStepId = new Map<string, string>();
    for (const r of callbackState.routes) {
      if (!isForbiddenObjectKey(r.stepId) && !byStepId.has(r.stepId)) {
        byStepId.set(r.stepId, r.url);
      }
    }
    callbackScope.baseUrl = callbackState.baseUrl;
    callbackScope.byStepId = byStepId;
    callbackScope.url = callbackState.routes[0]?.url ?? callbackState.baseUrl;
  }

  const startedAt = Date.now();
  const stepSummaries: WorkflowStepSummary[] = [];
  const topFailures: string[] = [];
  const stepDiffs: Record<string, unknown> = {};
  const digestEntries: string[] = [];
  let failedStepId: string | undefined;
  let failedStepCode: string | undefined;

  function advanceCallbackCursor(): void {
    if (!callbackState) return;
    callbackState.cursorIndex += 1;
    const nextRoute = callbackState.routes[callbackState.cursorIndex];
    const lastRoute = callbackState.routes[callbackState.routes.length - 1];
    callbackScope.url = nextRoute?.url ?? lastRoute?.url ?? callbackState.baseUrl;
  }

  interface StepRunOutcome {
    summary: WorkflowStepSummary;
    code?: string;
  }

  async function runStep(step: HttpWorkflowStep, phase: "main" | "finally"): Promise<StepRunOutcome> {
    const t0 = Date.now();
    const safeId = redactText(step.id, secrets);
    const unresolved: string[] = [];
    const interp = <T>(val: T): T => {
      const r = interpolateWorkflowValue(val, scope);
      for (const u of r.unresolved) if (!unresolved.includes(u)) unresolved.push(u);
      return r.value as T;
    };

    if (step.poll !== undefined && step.callback !== undefined) {
      const msg = "CONFIG_INVALID: http_workflow step cannot specify both poll and callback";
      return {
        code: "CONFIG_INVALID",
        summary: {
          id: safeId,
          method: String(step.callback.method || step.method || "POST").trim().toUpperCase(),
          url: redactText(String(step.callback.path ?? step.path ?? "/hook"), secrets),
          durationMs: Date.now() - t0,
          passed: false,
          phase,
          failures: [redactText(msg, secrets)]
        }
      };
    }

    if (step.callback !== undefined) {
      const cbSpec = step.callback;
      const registered = callbackState?.routeByStep.get(step);
      const cbMethod = registered?.expectedMethod || String(cbSpec.method || "POST").trim().toUpperCase();
      const cbDisplayUrl = redactText(registered?.url ?? String(cbSpec.path ?? step.path ?? "/hook"), secrets);
      const cbTimeoutMs = clampInt(cbSpec.timeoutMs ?? step.timeoutMs ?? workflowTimeoutMs, 5000, 50, 60000);

      try {
        if (!registered || registered.configError) {
          const msg = registered?.configError ?? "CONFIG_INVALID: callback route is not registered";
          return {
            code: "CONFIG_INVALID",
            summary: { id: safeId, method: cbMethod, url: cbDisplayUrl, durationMs: Date.now() - t0, elapsedMs: Date.now() - t0, passed: false, phase, failures: [redactText(msg, secrets)] }
          };
        }
        if (!HTTP_METHOD_RE.test(cbMethod)) {
          return {
            code: "CONFIG_INVALID",
            summary: { id: safeId, method: redactText(cbMethod, secrets), url: cbDisplayUrl, durationMs: Date.now() - t0, elapsedMs: Date.now() - t0, passed: false, phase, failures: [redactText(`CONFIG_INVALID: invalid HTTP method ${JSON.stringify(cbMethod)}`, secrets)] }
          };
        }

        const resolvedExpected = step.expected ? interp(step.expected) : undefined;
        let resolvedHmac: ResolvedHmacConfig | undefined;
        if (cbSpec.hmac !== undefined) {
          const hmacRes = resolveHmacConfig(cbSpec.hmac, scope, secrets, "verify");
          if (!hmacRes.ok) {
            return {
              code: hmacRes.code,
              summary: { id: safeId, method: cbMethod, url: cbDisplayUrl, durationMs: Date.now() - t0, elapsedMs: Date.now() - t0, passed: false, phase, failures: [redactText(hmacRes.message, secrets)] }
            };
          }
          resolvedHmac = hmacRes.config;
        }
        if (unresolved.length > 0) {
          const msgs = unresolved.map((u) => redactText(FORBIDDEN_PATH_RE.test(u) ? `blocked prototype key in template expression "${u}"` : `unresolved template expression "${u}"`, secrets));
          return {
            summary: { id: safeId, method: cbMethod, url: cbDisplayUrl, durationMs: Date.now() - t0, elapsedMs: Date.now() - t0, passed: false, phase, failures: msgs }
          };
        }

        let delivery: CapturedCallbackDelivery | null = registered.queue.shift() ?? null;
        if (!delivery) {
          delivery = await new Promise<CapturedCallbackDelivery | null>((resolve) => {
            let settled = false;
            let onWaiter: ((d: CapturedCallbackDelivery) => void) | null = null;
            const cancel = (): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (onWaiter) {
                const idx = registered.waiters.indexOf(onWaiter);
                if (idx >= 0) registered.waiters.splice(idx, 1);
              }
              callbackState?.pendingCancelWaiters.delete(cancel);
              resolve(null);
            };
            onWaiter = (d: CapturedCallbackDelivery): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              callbackState?.pendingCancelWaiters.delete(cancel);
              resolve(d);
            };
            const timer = setTimeout(cancel, cbTimeoutMs);
            timer.unref?.();
            callbackState?.pendingCancelWaiters.add(cancel);
            registered.waiters.push(onWaiter);
          });
        }

        const elapsedMs = Date.now() - t0;
        if (!delivery) {
          const msg = `CALLBACK_TIMEOUT: callback step "${step.id}" timed out after ${cbTimeoutMs}ms waiting for ${cbMethod} ${registered.routePath}`;
          return {
            code: "CALLBACK_TIMEOUT",
            summary: { id: safeId, method: cbMethod, url: cbDisplayUrl, durationMs: elapsedMs, elapsedMs, passed: false, phase, failures: [redactText(msg, secrets)] }
          };
        }

        for (const [hk, hv] of Object.entries(delivery.headers)) {
          if (isSensitiveKey(hk)) collectSecretValue(secrets, hv, WORKFLOW_SECRET_OPTS);
        }
        collectUrlSecrets(secrets, `http://127.0.0.1${delivery.url}`, WORKFLOW_SECRET_OPTS);
        collectJsonSecrets(secrets, delivery.json, { maxDepth: MAX_DEPTH, ...WORKFLOW_SECRET_OPTS });

        if (resolvedHmac) {
          const verifyRes = verifyCallbackHmac(resolvedHmac, delivery);
          if (!verifyRes.ok) {
            return {
              code: "HMAC_VERIFICATION_FAILED",
              summary: { id: safeId, method: cbMethod, url: cbDisplayUrl, status: 200, durationMs: elapsedMs, elapsedMs, passed: false, phase, failures: [redactText(verifyRes.message, secrets)] }
            };
          }
        }

        const obs: HttpWorkflowObservation = {
          status: 200,
          headers: delivery.headers,
          text: delivery.text,
          json: delivery.json,
          setCookies: []
        };
        const stepFailures: string[] = [];
        const extracted = applyExtractions(step, obs, scope, secrets, stepFailures);
        scope.steps.set(step.id, { status: obs.status, headers: obs.headers, body: obs.json, text: obs.text, extracted });
        const rawDiff = evaluateExpectations(resolvedExpected, obs, elapsedMs, stepFailures, secrets);
        if (Object.keys(rawDiff).length > 0) {
          const diffKey = redactText(phase === "finally" ? `finally:${step.id}` : step.id, secrets);
          if (!isForbiddenObjectKey(diffKey)) {
            Object.defineProperty(stepDiffs, diffKey, { value: redactData(rawDiff, secrets), enumerable: true, writable: true, configurable: true });
          }
        }

        const redactedFailures = stepFailures.map((f) => redactText(f, secrets));
        digestEntries.push(`${phase}:${step.id}:${obs.status}:${redactText(obs.text.trim(), secrets)}`);
        return {
          summary: {
            id: safeId,
            method: cbMethod,
            url: cbDisplayUrl,
            status: 200,
            durationMs: elapsedMs,
            elapsedMs,
            passed: redactedFailures.length === 0,
            phase,
            failures: redactedFailures
          }
        };
      } finally {
        advanceCallbackCursor();
      }
    }

    const method = String(step.method || "GET").trim().toUpperCase();
    if (!HTTP_METHOD_RE.test(method)) {
      return {
        code: "CONFIG_INVALID",
        summary: {
          id: safeId,
          method: redactText(method, secrets),
          url: redactText(String(step.path ?? "/"), secrets),
          durationMs: Date.now() - t0,
          passed: false,
          phase,
          failures: [redactText(`invalid HTTP method: ${JSON.stringify(method)}`, secrets)]
        }
      };
    }

    let compiledPollRegexes: Map<number, RegExp> | null = null;
    if (step.poll !== undefined) {
      const pollValidation = prevalidatePollSpec(step.poll);
      if (!pollValidation.ok) {
        return {
          code: "CONFIG_INVALID",
          summary: {
            id: safeId,
            method,
            url: redactText(String(step.path ?? "/"), secrets),
            durationMs: Date.now() - t0,
            attempts: 1,
            elapsedMs: Date.now() - t0,
            passed: false,
            phase,
            failures: [redactText(pollValidation.message, secrets)]
          }
        };
      }
      compiledPollRegexes = pollValidation.compiledRegexes;
    }

    const executePreparedAttempt = async (): Promise<
      | { ok: true; url: string; safeUrl: string; obs: HttpWorkflowObservation; resolvedExpected: HttpWorkflowStepExpected | undefined; attemptDurationMs: number }
      | { ok: false; deterministic: true; safeUrl: string; code?: string; failures: string[] }
      | { ok: false; deterministic: false; safeUrl: string; errorMessage: string; attemptDurationMs: number }
    > => {
      unresolved.length = 0;
      const resolvedPath = toStr(interp(step.path ?? "/"));
      collectUrlSecrets(secrets, resolvedPath, WORKFLOW_SECRET_OPTS);
      const rawQuery = isObject(step.query) ? interp(step.query) : undefined;
      const resolvedQuery = rawQuery ? Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => {
        const c = typeof v === "number" || typeof v === "boolean" ? v : String(v);
        if (isSensitiveQueryParamName(k) || isSensitiveKeyName(k)) collectSecretValue(secrets, String(c), WORKFLOW_SECRET_OPTS);
        return [k, c];
      })) : undefined;
      const rawHeaders = isObject(step.headers) ? interp(step.headers) : undefined;
      if (isObject(rawHeaders)) {
        for (const [k, v] of Object.entries(rawHeaders)) {
          if (v !== undefined && v !== null && isSensitiveKey(k)) collectSecretValue(secrets, String(v), WORKFLOW_SECRET_OPTS);
        }
      }
      const resolvedBody = step.body !== undefined ? interp(step.body) : undefined;
      collectJsonSecrets(secrets, resolvedBody, { maxDepth: MAX_DEPTH, ...WORKFLOW_SECRET_OPTS });
      const resolvedExpected = step.expected ? interp(step.expected) : undefined;

      let url: string;
      try {
        url = resolveSafeTargetUrl(resolvedPath, ctx.target!, { query: resolvedQuery }).toString();
      } catch (err: unknown) {
        return { ok: false, deterministic: true, safeUrl: redactText(String(step.path ?? "/"), secrets), failures: [redactText(`invalid URL: ${errorMessage(err)}`, secrets)] };
      }
      collectUrlSecrets(secrets, url, WORKFLOW_SECRET_OPTS);
      const safeUrl = redactText(url, secrets);
      if (unresolved.length > 0) {
        const msgs = unresolved.map((u) => redactText(FORBIDDEN_PATH_RE.test(u) ? `blocked prototype key in template expression "${u}"` : `unresolved template expression "${u}"`, secrets));
        return { ok: false, deterministic: true, safeUrl, failures: msgs };
      }

      const headerErr = validateHeaders(ctx.headers, secrets) ?? validateHeaders(rawHeaders, secrets);
      if (headerErr) {
        return { ok: false, deterministic: true, safeUrl, code: "CONFIG_INVALID", failures: [redactText(headerErr, secrets)] };
      }

      const resolvedHeaders = rawHeaders ? Object.fromEntries(Object.entries(rawHeaders).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])) : undefined;
      const headers = mergeHeaders(ctx.headers, resolvedHeaders);
      if (useJar) {
        const jarCookie = cookieJar.getCookieHeader(url);
        if (jarCookie) {
          const key = Object.keys(headers).find((k) => k.toLowerCase() === "cookie");
          headers[key || "Cookie"] = key ? `${headers[key]}; ${jarCookie}` : jarCookie;
        }
      }
      if (resolvedBody !== undefined && resolvedBody !== null && typeof resolvedBody !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }

      let outgoingBody: unknown = resolvedBody;
      if (step.hmacSign !== undefined) {
        const hmacRes = resolveHmacConfig(step.hmacSign, scope, secrets, "sign");
        if (!hmacRes.ok) {
          return { ok: false, deterministic: true, safeUrl, code: hmacRes.code, failures: [redactText(hmacRes.message, secrets)] };
        }
        const canHaveBody = method !== "GET" && method !== "HEAD";
        const bodyText = !canHaveBody || resolvedBody === undefined || resolvedBody === null
          ? ""
          : typeof resolvedBody === "string"
            ? resolvedBody
            : JSON.stringify(resolvedBody);
        applyHmacSignatureToHeaders(hmacRes.config, headers, bodyText);
        if (canHaveBody && resolvedBody !== undefined && resolvedBody !== null) {
          outgoingBody = bodyText;
        }
      }

      const mergedHeaderErr = validateHeaders(headers, secrets);
      if (mergedHeaderErr) {
        return { ok: false, deterministic: true, safeUrl, code: "CONFIG_INVALID", failures: [redactText(mergedHeaderErr, secrets)] };
      }

      const stepTimeoutMs = posInt(step.timeoutMs, workflowTimeoutMs);
      const attemptT0 = Date.now();
      let obs: HttpWorkflowObservation;
      try {
        if (deps.fetchWithTimeout) {
          const raw = await deps.fetchWithTimeout(url, { method, headers, body: outgoingBody, timeoutMs: stepTimeoutMs });
          const normHeaders: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(raw.headers || {})) normHeaders[hk.toLowerCase()] = hv;
          obs = { ...raw, headers: normHeaders, setCookies: normHeaders["set-cookie"] ? splitSetCookieHeader(normHeaders["set-cookie"]) : [] };
        } else {
          obs = await nativeFetchWithCookies(url, { method, headers, body: outgoingBody, timeoutMs: stepTimeoutMs });
        }
      } catch (err: unknown) {
        return { ok: false, deterministic: false, safeUrl, errorMessage: redactText(`request failed: ${errorMessage(err)}`, secrets), attemptDurationMs: Date.now() - attemptT0 };
      }
      const attemptDurationMs = Date.now() - attemptT0;

      for (const sc of obs.setCookies) { const first = sc.split(";")[0] ?? ""; const eq = first.indexOf("="); if (eq > 0) collectSecretValue(secrets, first.slice(eq + 1), WORKFLOW_SECRET_OPTS); }
      collectJsonSecrets(secrets, obs.json, { maxDepth: MAX_DEPTH, ...WORKFLOW_SECRET_OPTS });
      for (const [hk, hv] of Object.entries(obs.headers)) if (isSensitiveKey(hk)) collectSecretValue(secrets, hv, WORKFLOW_SECRET_OPTS);
      if (useJar && obs.setCookies.length > 0) cookieJar.storeFromHeaders(url, obs.setCookies);

      return { ok: true, url, safeUrl, obs, resolvedExpected, attemptDurationMs };
    };

    if (step.poll !== undefined) {
      const pollSpec = step.poll;
      const intervalMs = clampInt(pollSpec.intervalMs, 100, 10, 5000);
      const maxAttempts = clampInt(pollSpec.maxAttempts, 10, 1, 100);
      const maxDurationMs = clampInt(pollSpec.maxDurationMs, 5000, 50, 60000);
      const pollStartedAt = Date.now();
      let attempts = 0;
      let lastMismatch = "poll condition not met";
      let lastSafeUrl = redactText(String(step.path ?? "/"), secrets);

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt;
        const res = await executePreparedAttempt();
        lastSafeUrl = res.safeUrl;
        if (!res.ok) {
          if (res.deterministic) {
            const elapsedMs = Date.now() - pollStartedAt;
            return {
              ...(res.code ? { code: res.code } : {}),
              summary: { id: safeId, method, url: res.safeUrl, durationMs: Date.now() - t0, attempts, elapsedMs, passed: false, phase, failures: res.failures }
            };
          }
          lastMismatch = res.errorMessage;
        } else {
          const cond = matchesPollCondition(pollSpec, res.resolvedExpected, res.obs, compiledPollRegexes!, secrets);
          if (cond.matched) {
            const elapsedMs = Date.now() - pollStartedAt;
            const stepFailures: string[] = [];
            const extracted = applyExtractions(step, res.obs, scope, secrets, stepFailures);
            scope.steps.set(step.id, { status: res.obs.status, headers: res.obs.headers, body: res.obs.json, text: res.obs.text, extracted });
            const rawDiff = evaluateExpectations(res.resolvedExpected, res.obs, res.attemptDurationMs, stepFailures, secrets);
            if (Object.keys(rawDiff).length > 0) {
              const diffKey = redactText(phase === "finally" ? `finally:${step.id}` : step.id, secrets);
              if (!isForbiddenObjectKey(diffKey)) {
                Object.defineProperty(stepDiffs, diffKey, { value: redactData(rawDiff, secrets), enumerable: true, writable: true, configurable: true });
              }
            }
            const redactedFailures = stepFailures.map((f) => redactText(f, secrets));
            digestEntries.push(`${phase}:${step.id}:${res.obs.status}:${redactText(res.obs.text.trim(), secrets)}`);
            return {
              summary: {
                id: safeId,
                method,
                url: redactText(res.url, secrets),
                status: res.obs.status,
                durationMs: Date.now() - t0,
                attempts,
                elapsedMs,
                passed: redactedFailures.length === 0,
                phase,
                failures: redactedFailures
              }
            };
          }
          lastMismatch = cond.reason;
        }

        const elapsedSoFar = Date.now() - pollStartedAt;
        const remainingMs = maxDurationMs - elapsedSoFar;
        if (attempt >= maxAttempts || remainingMs <= 0) {
          break;
        }
        await sleepMs(Math.min(intervalMs, remainingMs));
      }

      const elapsedMs = Date.now() - pollStartedAt;
      const timeoutMsg = redactText(`POLL_TIMEOUT: poll exhausted after ${attempts} attempt(s) (${elapsedMs}ms): ${lastMismatch}`, secrets);
      return {
        code: "POLL_TIMEOUT",
        summary: {
          id: safeId,
          method,
          url: lastSafeUrl,
          durationMs: Date.now() - t0,
          attempts,
          elapsedMs,
          passed: false,
          phase,
          failures: [timeoutMsg]
        }
      };
    }

    const res = await executePreparedAttempt();
    if (!res.ok) {
      return {
        ...(res.deterministic && res.code ? { code: res.code } : {}),
        summary: {
          id: safeId,
          method,
          url: res.safeUrl,
          durationMs: Date.now() - t0,
          passed: false,
          phase,
          failures: res.deterministic ? res.failures : [res.errorMessage]
        }
      };
    }

    const durationMs = Date.now() - t0;
    const stepFailures: string[] = [];
    const extracted = applyExtractions(step, res.obs, scope, secrets, stepFailures);
    scope.steps.set(step.id, { status: res.obs.status, headers: res.obs.headers, body: res.obs.json, text: res.obs.text, extracted });
    const rawDiff = evaluateExpectations(res.resolvedExpected, res.obs, durationMs, stepFailures, secrets);
    if (Object.keys(rawDiff).length > 0) {
      const diffKey = redactText(phase === "finally" ? `finally:${step.id}` : step.id, secrets);
      if (!isForbiddenObjectKey(diffKey)) {
        Object.defineProperty(stepDiffs, diffKey, { value: redactData(rawDiff, secrets), enumerable: true, writable: true, configurable: true });
      }
    }

    const redactedFailures = stepFailures.map((f) => redactText(f, secrets));
    digestEntries.push(`${phase}:${step.id}:${res.obs.status}:${redactText(res.obs.text.trim(), secrets)}`);
    return {
      summary: {
        id: safeId,
        method,
        url: redactText(res.url, secrets),
        status: res.obs.status,
        durationMs,
        passed: redactedFailures.length === 0,
        phase,
        failures: redactedFailures
      }
    };
  }

  try {
    try {
      for (const step of steps) {
        const outcome = await runStep(step, "main");
        stepSummaries.push(outcome.summary);
        if (!outcome.summary.passed) {
          failedStepId = step.id;
          if (outcome.code && !failedStepCode) failedStepCode = outcome.code;
          for (const f of outcome.summary.failures) topFailures.push(redactText(`step ${step.id} failed: ${f}`, secrets));
          break;
        }
      }
    } finally {
      for (const step of finallySteps) {
        const outcome = await runStep(step, "finally");
        stepSummaries.push(outcome.summary);
        if (!outcome.summary.passed) {
          if (outcome.code && !failedStepCode) failedStepCode = outcome.code;
          for (const f of outcome.summary.failures) topFailures.push(redactText(`finally step ${step.id} failed: ${f}`, secrets));
        }
      }
    }
  } finally {
    if (callbackState) {
      for (const cancel of callbackState.pendingCancelWaiters) {
        cancel();
      }
      callbackState.pendingCancelWaiters.clear();
      await closeCallbackServer(callbackState.server);
    }
  }

  const finalFailures = topFailures.map((f) => redactText(f, secrets));
  const finalSummaries: WorkflowStepSummary[] = stepSummaries.map((s) => ({
    ...s,
    id: redactText(s.id, secrets),
    url: redactText(s.url, secrets),
    failures: s.failures.map((f) => redactText(f, secrets))
  }));
  const candidateOutputHash = digestEntries.length > 0 ? crypto.createHash("sha256").update(digestEntries.map((d) => redactText(d, secrets)).join("\n"), "utf8").digest("hex") : undefined;
  const diff: Record<string, unknown> = {};
  if (failedStepId) {
    diff.code = failedStepCode ?? "STATE_ORDER_BROKEN";
    diff.failedStepId = redactText(failedStepId, secrets);
  } else if (failedStepCode) {
    diff.code = failedStepCode;
  }
  if (Object.keys(stepDiffs).length > 0) diff.steps = redactData(stepDiffs, secrets);

  return {
    status: finalFailures.length === 0 ? "pass" : "fail",
    score: finalFailures.length === 0 ? 1 : 0,
    failures: finalFailures,
    ...(Object.keys(diff).length > 0 ? { diff } : {}),
    ...(failedStepCode ? { diagnostic: { code: failedStepCode, message: finalFailures[0] ?? failedStepCode } } : {}),
    metrics: {
      totalSteps: steps.length,
      executedMainSteps: finalSummaries.filter((s) => s.phase === "main").length,
      passedMainSteps: finalSummaries.filter((s) => s.phase === "main" && s.passed).length,
      finallyStepsExecuted: finalSummaries.filter((s) => s.phase === "finally").length,
      finallyStepsPassed: finalSummaries.filter((s) => s.phase === "finally" && s.passed).length,
      durationMs: Date.now() - startedAt,
      stepSummaries: finalSummaries,
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    }
  };
}

export const verifyInvariant = verifyHttpWorkflow;
