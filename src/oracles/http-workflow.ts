import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateJsonSchema } from "../core/schema.js";
import { diffJsonSubset } from "../core/diff.js";
import { redactSensitiveText, stripTerminalEscapes } from "../core/security.js";
import { collectRuntimeSecretValues, mergeRuntimeVars } from "../core/target-map.js";
import { isSensitiveHeader, isSensitiveQueryParam, mergeHeaders } from "../ingestors/trace.js";
import type {
  HttpResponseObservation,
  Invariant,
  JsonPathAssertion,
  JsonSchema,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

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
  path: string;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  extract?: Record<string, string>;
  expected?: HttpWorkflowStepExpected;
}

export interface HttpWorkflowInput {
  steps: HttpWorkflowStep[];
  finallySteps?: HttpWorkflowStep[];
  vars?: Record<string, string>;
  cookieJar?: boolean;
  timeoutMs?: number;
}

export interface WorkflowStepSummary {
  id: string;
  method: string;
  url: string;
  status?: number;
  durationMs: number;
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

export interface WorkflowScope {
  steps?: Map<string, WorkflowStepRecord> | Record<string, WorkflowStepRecord>;
  vars?: Map<string, unknown> | Record<string, unknown>;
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
const COOKIE_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
const COOKIE_DOMAIN_RE = /^[a-z0-9.-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TEMPLATE_SINGLE_RE = /^\{\{([^{}]+)\}\}$/;
const TEMPLATE_GLOBAL_RE = /\{\{([^{}]+)\}\}/g;
const FORBIDDEN_PATH_RE = /(?:^|[.[\]"'\s])(?:__proto__|constructor|prototype)(?:$|[.[\]"'\s])/;
const SENSITIVE_NAME_RE =
  /(?:secret|token|password|passwd|authorization|cookie|session|jwt|api[_-]?key|private[_-]?key|cred(?:ential)?)|(?:^|[_.\-[\]])(?:auth|sid|sig|signature)(?:$|[_.\-[\]])/i;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const posInt = (v: unknown, fb: number): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fb;
const isIp = (host: string): boolean => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
const domainMatches = (host: string, dom: string): boolean => host === dom || (!isIp(host) && !isIp(dom) && host.endsWith(`.${dom}`));
const pathMatches = (p: string, cp: string): boolean => p === cp || (p.startsWith(cp) && (cp.endsWith("/") || p[cp.length] === "/"));
const defaultCookiePath = (p: string): string => (!p || !p.startsWith("/") ? "/" : p.lastIndexOf("/") <= 0 ? "/" : p.slice(0, p.lastIndexOf("/")));
const isSensitiveKey = (name: string): boolean => isSensitiveHeader(name) || SENSITIVE_NAME_RE.test(name);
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
        if (!COOKIE_TOKEN_RE.test(name) || CONTROL_CHAR_RE.test(value) || value.includes(";")) continue;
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
  if (!src || !key || FORBIDDEN_KEYS.has(key)) return { found: false, value: undefined };
  if (src instanceof Map) return src.has(key) ? { found: true, value: src.get(key) } : { found: false, value: undefined };
  return hasOwn(src, key) ? { found: true, value: src[key] } : { found: false, value: undefined };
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
  if (typeof expr !== "string" || !expr.startsWith("$") || expr.length > MAX_PATH_LENGTH) {
    return { found: false, value: undefined };
  }
  const tokens: Array<string | number> = [];
  const re = /\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(\d+)\]|\[(?:"([^"]*)"|'([^']*)')\]/g;
  let i = 1;
  while (i < expr.length) {
    if (tokens.length >= MAX_PATH_TOKENS) return { found: false, value: undefined };
    re.lastIndex = i;
    const m = re.exec(expr);
    if (!m || m.index !== i) return { found: false, value: undefined };
    if (m[1] !== undefined) tokens.push(m[1]);
    else if (m[2] !== undefined) tokens.push(Number(m[2]));
    else if (m[3] !== undefined) tokens.push(m[3]);
    else if (m[4] !== undefined) tokens.push(m[4]);
    i = re.lastIndex;
  }
  for (const tok of tokens) {
    if (typeof tok === "string" && FORBIDDEN_KEYS.has(tok)) return { found: false, value: undefined, blocked: true };
  }
  let cur: unknown = obj;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (typeof tok === "number") {
      if (!Array.isArray(cur) || tok < 0 || tok >= cur.length) return { found: false, value: undefined };
      cur = cur[tok];
    } else {
      if (typeof cur !== "object" || !hasOwn(cur, tok)) return { found: false, value: undefined };
      cur = (cur as Record<string, unknown>)[tok];
    }
  }
  return { found: true, value: cur };
}

function walkPath(root: unknown, tokens: readonly (string | number)[]): { found: boolean; value: unknown } {
  let cur: unknown = root;
  for (const tok of tokens) {
    if ((typeof tok === "string" && FORBIDDEN_KEYS.has(tok)) || cur === null || cur === undefined) return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      const idx = typeof tok === "number" ? tok : /^\d+$/.test(tok) ? Number(tok) : -1;
      if (idx < 0 || idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else if (typeof cur === "object" && typeof tok === "string" && hasOwn(cur, tok)) {
      cur = (cur as Record<string, unknown>)[tok];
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
      if (!target || FORBIDDEN_KEYS.has(target)) return { found: false, value: undefined };
      for (const [k, v] of Object.entries(rec.headers || {})) if (k.toLowerCase() === target) return { found: true, value: v };
      return { found: false, value: undefined };
    }
    if (rest.startsWith("extracted.")) {
      const ep = rest.slice(10);
      if (!FORBIDDEN_KEYS.has(ep) && hasOwn(rec.extracted, ep)) return { found: true, value: rec.extracted[ep] };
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
            if (FORBIDDEN_KEYS.has(k)) continue;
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

const COOKIE_ATTR_NAMES: ReadonlySet<string> = new Set(["path", "domain", "expires", "max-age", "samesite", "priority"]);

function addSecret(secrets: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  const record = (candidate: string): void => {
    const c = candidate.trim();
    if (c.length >= 4 && c !== "[REDACTED]" && c !== "[REDACTED_VAULT]") {
      secrets.add(c);
      try {
        const enc = encodeURIComponent(c);
        if (enc.length >= 4 && enc !== c) {
          secrets.add(enc);
          const lowerEnc = enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
          if (lowerEnc !== enc) secrets.add(lowerEnc);
        }
      } catch { /* ignore lone surrogates */ }
      if (c.includes("%")) {
        try {
          const dec = decodeURIComponent(c).trim();
          if (dec.length >= 4 && dec !== c && dec !== "[REDACTED]") secrets.add(dec);
        } catch { /* ignore malformed percent-encoding */ }
      }
    }
  };
  record(trimmed);
  const m = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i.exec(trimmed);
  if (m) record(m[1]);
  if (trimmed.includes("=")) {
    for (const part of trimmed.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const k = part.slice(0, eq).trim().toLowerCase();
        const v = part.slice(eq + 1).trim();
        if (!COOKIE_ATTR_NAMES.has(k)) record(v);
      }
    }
  }
}

function addUrlSecrets(secrets: Set<string>, rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`);
  } catch {
    return;
  }
  if (parsed.password) {
    addSecret(secrets, parsed.password);
    if (parsed.username) addSecret(secrets, `${parsed.username}:${parsed.password}`);
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveQueryParam(k) || SENSITIVE_NAME_RE.test(k)) addSecret(secrets, v);
  }
}

function addJsonSecrets(secrets: Set<string>, node: unknown, depth = 0, ancestors = new WeakSet<object>()): void {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return;
  if (ancestors.has(node)) return;
  ancestors.add(node);
  try {
    if (Array.isArray(node)) { for (const item of node) addJsonSecrets(secrets, item, depth + 1, ancestors); return; }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (typeof v === "string") {
        if (SENSITIVE_NAME_RE.test(k) || redactSensitiveText(v) !== v) addSecret(secrets, v);
      } else if (v !== null && typeof v === "object") {
        addJsonSecrets(secrets, v, depth + 1, ancestors);
      }
    }
  } finally {
    ancestors.delete(node);
  }
}

function redactEscapedVaultPaths(text: string): string {
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (!envVault || envVault.length < 3 || !text) return text;
  const rawVariants = new Set<string>();
  const addVariant = (candidate: string): void => {
    const trimmed = candidate.trim().replace(/[\\/]+$/, "");
    if (trimmed.length < 3 || /^[\\/]+$/.test(trimmed) || /^[A-Za-z]:[\\/]*$/.test(trimmed)) return;
    if (path.parse(trimmed).root === trimmed) return;
    rawVariants.add(trimmed);
  };
  addVariant(envVault);
  const absVault = path.resolve(envVault);
  addVariant(absVault);
  try {
    if (fs.existsSync(absVault)) addVariant(fs.realpathSync(absVault));
  } catch { /* ignore */ }
  if (rawVariants.size === 0) return text;

  const needles = new Set<string>();
  for (const v of rawVariants) {
    const posix = v.replace(/\\/g, "/");
    needles.add(posix);
    needles.add(posix.replace(/\//g, "\\"));
    needles.add(posix.replace(/\//g, "\\\\"));
    needles.add(posix.replace(/\//g, "\\\\\\\\"));
  }

  let out = text;
  const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  for (const needle of [...needles].sort((a, b) => b.length - a.length)) {
    const lowerNeedle = asciiLower(needle);
    const lowerOut = asciiLower(out);
    let idx = lowerOut.indexOf(lowerNeedle);
    if (idx === -1) continue;
    let rebuilt = "";
    let cursor = 0;
    while (idx !== -1) {
      rebuilt += out.slice(cursor, idx) + "[REDACTED_VAULT]";
      let end = idx + needle.length;
      while (end < out.length && !/[\s"'`<>()[\]{}=,]/.test(out[end])) end++;
      cursor = end;
      idx = lowerOut.indexOf(lowerNeedle, cursor);
    }
    rebuilt += out.slice(cursor);
    out = rebuilt;
  }
  return out;
}

function redactText(text: string, secrets: ReadonlySet<string>): string {
  const stripped = stripTerminalEscapes(String(text ?? ""));
  let out = redactSensitiveText(redactEscapedVaultPaths(stripped));
  if (!out || secrets.size === 0) return out;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4 && out.includes(secret)) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function redactData(value: unknown, secrets: ReadonlySet<string>, depth = 0, ancestors = new WeakSet<object>()): unknown {
  if (depth > MAX_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value, secrets);
  if (value !== null && typeof value === "object") {
    if (ancestors.has(value)) return "[CIRCULAR]";
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => redactData(item, secrets, depth + 1, ancestors));
      if (isObject(value)) {
        const out: Record<string, unknown> = {};
        const sensitivePath = typeof value.path === "string" && SENSITIVE_NAME_RE.test(value.path);
        for (const [k, v] of Object.entries(value)) {
          if (FORBIDDEN_KEYS.has(k)) continue;
          const safeKey = redactText(k, secrets);
          if (FORBIDDEN_KEYS.has(safeKey)) continue;
          Object.defineProperty(out, safeKey, {
            value: SENSITIVE_NAME_RE.test(k) || (sensitivePath && (k === "expected" || k === "actual"))
              ? "[REDACTED]"
              : redactData(v, secrets, depth + 1, ancestors),
            enumerable: true,
            writable: true,
            configurable: true
          });
        }
        return out;
      }
    } finally {
      ancestors.delete(value);
    }
  }
  return value;
}

function buildUrl(base: string, p: string, query?: Record<string, string | number | boolean>): string {
  if (CONTROL_CHAR_RE.test(base) || CONTROL_CHAR_RE.test(p)) {
    throw new Error("URL contains control characters");
  }
  const url = /^https?:\/\//i.test(p) ? new URL(p) : new URL(p, /^https?:\/\//i.test(base) ? base : `http://${base}`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${url.protocol}"`);
  }
  if (isObject(query)) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  return url.toString();
}

function validateHeaders(raw: Record<string, unknown> | undefined, secrets: ReadonlySet<string>): string | null {
  if (!isObject(raw)) return null;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (rawVal === undefined || rawVal === null) continue;
    const trimmed = rawKey.trim();
    if (CONTROL_CHAR_RE.test(rawKey) || !trimmed || !COOKIE_TOKEN_RE.test(trimmed)) {
      return `invalid HTTP header name ${JSON.stringify(redactText(rawKey, secrets))}`;
    }
    const strVal = String(rawVal);
    if (CONTROL_CHAR_RE.test(strVal)) {
      return `invalid HTTP header value for ${JSON.stringify(redactText(trimmed, secrets))}: contains control characters`;
    }
  }
  return null;
}

async function nativeFetchWithCookies(
  url: string,
  { method = "GET", headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS }: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {}
): Promise<HttpWorkflowObservation> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const payload = body === undefined || body === null ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const res = await fetch(url, { method, headers, body: payload, signal: ctrl.signal });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) headersObj[k.toLowerCase()] = v;
    const getSetCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    const rawSetCookies = typeof getSetCookie === "function"
      ? getSetCookie.call(res.headers)
      : headersObj["set-cookie"] ? [headersObj["set-cookie"]] : [];
    const setCookies = rawSetCookies.flatMap((h) => splitSetCookieHeader(h));
    return { status: res.status, headers: headersObj, text, json, setCookies };
  } finally {
    clearTimeout(timer);
  }
}

function parseSteps(raw: unknown): HttpWorkflowStep[] | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id.trim() || FORBIDDEN_KEYS.has(item.id.trim()) || typeof item.path !== "string") {
      return null;
    }
  }
  return raw as HttpWorkflowStep[];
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
    if (!varName || FORBIDDEN_KEYS.has(varName) || FORBIDDEN_PATH_RE.test(rawVarName)) {
      failures.push(`extract "${rawVarName}": forbidden variable name`);
      continue;
    }
    if (typeof rawExpr !== "string" || !rawExpr.trim()) { failures.push(`extract "${varName}": invalid expression`); continue; }
    const expr = rawExpr.trim();
    let found = false, val: unknown;
    if (expr.toLowerCase() === "status") { found = true; val = obs.status; }
    else if (/^header:/i.test(expr)) {
      const hKey = expr.slice(7).trim().toLowerCase();
      if (hKey && !FORBIDDEN_KEYS.has(hKey) && hasOwn(obs.headers, hKey)) { found = true; val = obs.headers[hKey]; }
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
    if (SENSITIVE_NAME_RE.test(varName) || SENSITIVE_NAME_RE.test(expr) || redactSensitiveText(valStr) !== valStr) {
      addSecret(secrets, valStr);
    }
    if (val !== null && typeof val === "object") addJsonSecrets(secrets, val);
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
        const mask = SENSITIVE_NAME_RE.test(e.path);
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
      const mask = SENSITIVE_NAME_RE.test(a.path);
      failures.push(`jsonPath ${a.path}: expected ${mask ? '"[REDACTED]"' : safeJson(expVal)}, got ${mask ? '"[REDACTED]"' : safeJson(q.value)}`);
      jpDiffs.push({ path: a.path, expected: expVal, actual: q.value });
    }
  }
  if (jpDiffs.length > 0) diff.jsonPaths = jpDiffs;
  return diff;
}

/** Verifies a stateful multi-step HTTP workflow with RFC 6265 cookies, extraction, and guaranteed finally cleanup. */
export async function verifyHttpWorkflow(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps = {}): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <base-url> for HTTP workflow verification.");
  const rawInput = (invariant.input || {}) as Record<string, unknown>;
  const steps = parseSteps(rawInput.steps);
  if (!steps || steps.length === 0) {
    return { status: "fail", score: 0, failures: ["http_workflow requires a non-empty input.steps array of { id, path } steps"], metrics: { totalSteps: 0, passedMainSteps: 0, finallyStepsExecuted: 0, stepSummaries: [] } };
  }
  const finallySteps = rawInput.finallySteps !== undefined ? parseSteps(rawInput.finallySteps) : [];
  if (finallySteps === null) {
    return { status: "fail", score: 0, failures: ["http_workflow input.finallySteps must be an array of { id, path } steps"], metrics: { totalSteps: steps.length, passedMainSteps: 0, finallyStepsExecuted: 0, stepSummaries: [] } };
  }

  const workflowTimeoutMs = posInt(rawInput.timeoutMs, DEFAULT_TIMEOUT_MS);
  const useJar = rawInput.cookieJar !== false;
  const cookieJar = new CookieJar();
  const secrets = new Set<string>();
  const scope = { steps: new Map<string, WorkflowStepRecord>(), vars: new Map<string, unknown>() };
  addUrlSecrets(secrets, ctx.target);
  // Runtime vars (--var / VIBECODE_VAR_* / SDK ctx.vars) override contract input.vars in-memory only.
  const contractVars: Record<string, unknown> = isObject(rawInput.vars) ? rawInput.vars : {};
  const contractStringVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(contractVars)) if (typeof v === "string" && !FORBIDDEN_KEYS.has(k)) contractStringVars[k] = v;
  const effectiveVars: Record<string, unknown> = { ...contractVars, ...mergeRuntimeVars(contractStringVars, ctx.vars) };
  for (const [k, v] of Object.entries(effectiveVars)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    scope.vars.set(k, v);
    if (typeof v === "string" && (SENSITIVE_NAME_RE.test(k) || redactSensitiveText(v) !== v)) addSecret(secrets, v);
    else if (v !== null && typeof v === "object") addJsonSecrets(secrets, v);
  }
  for (const runtimeSecret of collectRuntimeSecretValues(ctx.vars)) addSecret(secrets, runtimeSecret);
  if (isObject(ctx.headers)) for (const [k, v] of Object.entries(ctx.headers)) if (isSensitiveKey(k)) addSecret(secrets, v);

  const startedAt = Date.now();
  const stepSummaries: WorkflowStepSummary[] = [];
  const topFailures: string[] = [];
  const stepDiffs: Record<string, unknown> = {};
  const digestEntries: string[] = [];
  let failedStepId: string | undefined;

  async function runStep(step: HttpWorkflowStep, phase: "main" | "finally"): Promise<WorkflowStepSummary> {
    const t0 = Date.now(), method = String(step.method || "GET").trim().toUpperCase();
    const unresolved: string[] = [];
    const interp = <T>(val: T): T => { const r = interpolateWorkflowValue(val, scope); for (const u of r.unresolved) if (!unresolved.includes(u)) unresolved.push(u); return r.value as T; };

    const resolvedPath = toStr(interp(step.path));
    const rawQuery = isObject(step.query) ? interp(step.query) : undefined;
    const resolvedQuery = rawQuery ? Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => {
      const c = typeof v === "number" || typeof v === "boolean" ? v : String(v);
      if (isSensitiveQueryParam(k) || SENSITIVE_NAME_RE.test(k)) addSecret(secrets, String(c));
      return [k, c];
    })) : undefined;
    const rawHeaders = isObject(step.headers) ? interp(step.headers) : undefined;
    if (isObject(rawHeaders)) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined && v !== null && isSensitiveKey(k)) addSecret(secrets, String(v));
      }
    }
    const resolvedBody = step.body !== undefined ? interp(step.body) : undefined;
    addJsonSecrets(secrets, resolvedBody);
    const resolvedExpected = step.expected ? interp(step.expected) : undefined;

    let url: string;
    try { url = buildUrl(ctx.target, resolvedPath, resolvedQuery); } catch (err: unknown) {
      return { id: redactText(step.id, secrets), method, url: redactText(String(step.path), secrets), durationMs: Date.now() - t0, passed: false, phase, failures: [redactText(`invalid URL: ${errorMessage(err)}`, secrets)] };
    }
    addUrlSecrets(secrets, url);
    const safeUrl = redactText(url, secrets);
    if (!HTTP_METHOD_RE.test(method)) {
      return { id: redactText(step.id, secrets), method: redactText(method, secrets), url: safeUrl, durationMs: Date.now() - t0, passed: false, phase, failures: [redactText(`invalid HTTP method: ${JSON.stringify(method)}`, secrets)] };
    }
    if (unresolved.length > 0) {
      const msgs = unresolved.map((u) => redactText(FORBIDDEN_PATH_RE.test(u) ? `blocked prototype key in template expression "${u}"` : `unresolved template expression "${u}"`, secrets));
      return { id: redactText(step.id, secrets), method, url: safeUrl, durationMs: Date.now() - t0, passed: false, phase, failures: msgs };
    }

    const headerErr = validateHeaders(ctx.headers, secrets) ?? validateHeaders(rawHeaders, secrets);
    if (headerErr) {
      return { id: redactText(step.id, secrets), method, url: safeUrl, durationMs: Date.now() - t0, passed: false, phase, failures: [redactText(headerErr, secrets)] };
    }

    const resolvedHeaders = rawHeaders ? Object.fromEntries(Object.entries(rawHeaders).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])) : undefined;
    const headers = mergeHeaders(ctx.headers, resolvedHeaders);
    if (useJar) {
      const jarCookie = cookieJar.getCookieHeader(url);
      if (jarCookie) { const key = Object.keys(headers).find((k) => k.toLowerCase() === "cookie"); headers[key || "Cookie"] = key ? `${headers[key]}; ${jarCookie}` : jarCookie; }
    }
    if (resolvedBody !== undefined && resolvedBody !== null && typeof resolvedBody !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
    const mergedHeaderErr = validateHeaders(headers, secrets);
    if (mergedHeaderErr) {
      return { id: redactText(step.id, secrets), method, url: safeUrl, durationMs: Date.now() - t0, passed: false, phase, failures: [redactText(mergedHeaderErr, secrets)] };
    }

    const stepTimeoutMs = posInt(step.timeoutMs, workflowTimeoutMs);
    let obs: HttpWorkflowObservation;
    try {
      if (deps.fetchWithTimeout) {
        const raw = await deps.fetchWithTimeout(url, { method, headers, body: resolvedBody, timeoutMs: stepTimeoutMs });
        const normHeaders: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(raw.headers || {})) normHeaders[hk.toLowerCase()] = hv;
        obs = { ...raw, headers: normHeaders, setCookies: normHeaders["set-cookie"] ? splitSetCookieHeader(normHeaders["set-cookie"]) : [] };
      } else {
        obs = await nativeFetchWithCookies(url, { method, headers, body: resolvedBody, timeoutMs: stepTimeoutMs });
      }
    } catch (err: unknown) {
      return { id: redactText(step.id, secrets), method, url: safeUrl, durationMs: Date.now() - t0, passed: false, phase, failures: [redactText(`request failed: ${errorMessage(err)}`, secrets)] };
    }
    const durationMs = Date.now() - t0;

    for (const sc of obs.setCookies) { const first = sc.split(";")[0] ?? ""; const eq = first.indexOf("="); if (eq > 0) addSecret(secrets, first.slice(eq + 1)); }
    addJsonSecrets(secrets, obs.json);
    for (const [hk, hv] of Object.entries(obs.headers)) if (isSensitiveKey(hk)) addSecret(secrets, hv);
    if (useJar && obs.setCookies.length > 0) cookieJar.storeFromHeaders(url, obs.setCookies);

    const stepFailures: string[] = [];
    const extracted = applyExtractions(step, obs, scope, secrets, stepFailures);
    scope.steps.set(step.id, { status: obs.status, headers: obs.headers, body: obs.json, text: obs.text, extracted });
    const rawDiff = evaluateExpectations(resolvedExpected, obs, durationMs, stepFailures, secrets);
    if (Object.keys(rawDiff).length > 0) {
      const diffKey = redactText(phase === "finally" ? `finally:${step.id}` : step.id, secrets);
      if (!FORBIDDEN_KEYS.has(diffKey)) {
        Object.defineProperty(stepDiffs, diffKey, { value: redactData(rawDiff, secrets), enumerable: true, writable: true, configurable: true });
      }
    }

    const redactedFailures = stepFailures.map((f) => redactText(f, secrets));
    digestEntries.push(`${phase}:${step.id}:${obs.status}:${redactText(obs.text.trim(), secrets)}`);
    return { id: redactText(step.id, secrets), method, url: redactText(url, secrets), status: obs.status, durationMs, passed: redactedFailures.length === 0, phase, failures: redactedFailures };
  }

  try {
    for (const step of steps) {
      const summary = await runStep(step, "main");
      stepSummaries.push(summary);
      if (!summary.passed) {
        failedStepId = step.id;
        for (const f of summary.failures) topFailures.push(redactText(`step ${step.id} failed: ${f}`, secrets));
        break;
      }
    }
  } finally {
    for (const step of finallySteps) {
      const summary = await runStep(step, "finally");
      stepSummaries.push(summary);
      if (!summary.passed) for (const f of summary.failures) topFailures.push(redactText(`finally step ${step.id} failed: ${f}`, secrets));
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
  if (failedStepId) { diff.code = "STATE_ORDER_BROKEN"; diff.failedStepId = redactText(failedStepId, secrets); }
  if (Object.keys(stepDiffs).length > 0) diff.steps = redactData(stepDiffs, secrets);

  return {
    status: finalFailures.length === 0 ? "pass" : "fail",
    score: finalFailures.length === 0 ? 1 : 0,
    failures: finalFailures,
    ...(Object.keys(diff).length > 0 ? { diff } : {}),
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
