import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { diffJsonSubset } from "../core/diff.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateJsonSchema } from "../core/schema.js";
import { redactSensitiveText, sanitizeSingleLine } from "../core/security.js";
import { redactRuntimeVars } from "../core/target-map.js";
import { isSensitiveHeader, isSensitiveQueryParam, mergeHeaders } from "../ingestors/trace.js";
import type {
  Invariant,
  JsonPathAssertion,
  JsonSchema,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_EVENTS = 1000;
const DEFAULT_WS_MAX_BYTES = 2 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 2048;
const MAX_PATH_TOKENS = 64;
const MAX_NDJSON_STORED_ERRORS = 100;
const MAX_WS_FRAGMENTS = 4096;
const MAX_WS_QUEUE_LEN = 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_PATH_RE = /(?:^|[.[\]"'\s])(?:__proto__|constructor|prototype)(?:$|[.[\]"'\s])/;
const COOKIE_ATTR_NAMES: ReadonlySet<string> = new Set(["path", "domain", "expires", "max-age", "samesite", "priority"]);
const SENSITIVE_FIELD_RE =
  /(?:secret|token|password|passwd|authorization|cookie|session|jwt|api[_-]?key|apikey|private[_-]?key|cred(?:ential)?)|(?:^|[_.\-[\]])(?:auth|sid|sig|signature)(?:$|[_.\-[\]])/i;
const WS_OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa } as const;
const VALID_WS_OPCODES: ReadonlySet<number> = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa]);
const RESERVED_WS_HDRS = new Set(["host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version"]);

export interface SseEvent { event: string; data: string; id?: string; retry?: number; json?: unknown; truncated?: boolean; }
export interface NdjsonParseError { line: number; message: string; }
export interface NdjsonParseResult { items: unknown[]; errors: NdjsonParseError[]; }
export interface StreamEventExpectation {
  event?: string; dataExact?: string; dataContains?: string;
  jsonSchema?: JsonSchema; jsonSubset?: unknown; jsonPaths?: JsonPathAssertion[];
}
export interface HttpStreamInput {
  path?: string; method?: string; query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>; body?: unknown; format?: "sse" | "ndjson" | "auto";
  timeoutMs?: number; maxBytes?: number; maxEvents?: number;
}
export interface HttpStreamExpected {
  status?: number | number[]; headers?: Record<string, string>;
  minEvents?: number; maxEvents?: number; maxDurationMs?: number;
  forbidMalformedEvents?: boolean; terminalEvent?: StreamEventExpectation;
  orderedEvents?: StreamEventExpectation[];
}
export interface WsFrame { fin: boolean; opcode: number; masked: boolean; payload: Buffer; }
export interface DecodeWsFramesResult { frames: WsFrame[]; remainder: Buffer; }
export interface WsProtocolStep {
  action: "send" | "expect" | "close"; text?: string; json?: unknown; code?: number; timeoutMs?: number;
  textExact?: string; textContains?: string; jsonSchema?: JsonSchema; jsonSubset?: unknown; jsonPaths?: JsonPathAssertion[];
}
export interface WsProtocolInput {
  path?: string; query?: Record<string, string | number | boolean>; headers?: Record<string, string>;
  timeoutMs?: number; maxMessageBytes?: number; steps?: WsProtocolStep[];
}
export interface WsProtocolExpected { closeCode?: number; maxDurationMs?: number; }

interface StreamItem { event: string; data: string; hasJson: boolean; json: unknown; truncated?: boolean; }
interface WsMsg { opcode: number; text: string; bytes: number; }
interface StreamParser { feed(chunk: string): boolean; finish(): { items: StreamItem[]; errors: NdjsonParseError[]; malformedCount: number; truncatedCount: number }; }
interface WsSession {
  sendText(text: string): void;
  nextMessage(timeoutMs: number): Promise<WsMsg>;
  close(code: number, timeoutMs: number): Promise<number | undefined>;
  getCloseCode(): number | undefined;
  getPongsSent(): number;
  getFatalError(): Error | null;
  destroy(): void;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const posInt = (v: unknown, fb: number): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fb;
const tryJson = (raw: string): { ok: boolean; value: unknown } => {
  if (!raw.trim()) return { ok: false, value: undefined };
  try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false, value: undefined }; }
};
const isSensKey = (k: string): boolean => isSensitiveHeader(k) || SENSITIVE_FIELD_RE.test(k);
const isSensPath = (p: string): boolean => SENSITIVE_FIELD_RE.test(p.replace(/\[[^\]]*\]/g, "").split(".").pop() ?? "") || SENSITIVE_FIELD_RE.test(p);

function addSecret(secrets: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  const record = (candidate: string): void => {
    const c = candidate.trim();
    if (c.length >= 4 && c !== "[REDACTED]" && c !== "[REDACTED_VAULT]") {
      secrets.add(c);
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
    parsed = new URL(/^(?:https?|wss?):\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `http://${rawUrl.trim()}`);
  } catch {
    return;
  }
  if (parsed.password) {
    addSecret(secrets, parsed.password);
    if (parsed.username) addSecret(secrets, `${parsed.username}:${parsed.password}`);
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveQueryParam(k) || SENSITIVE_FIELD_RE.test(k)) addSecret(secrets, v);
  }
}

function addHeaderSecrets(secrets: Set<string>, headers: Record<string, unknown> | undefined): void {
  if (!isObj(headers)) return;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    const s = String(v);
    if (isSensKey(k) || redactSensitiveText(s) !== s) addSecret(secrets, s);
  }
}

function addJsonSecrets(secrets: Set<string>, node: unknown, depth = 0, ancestors = new WeakSet<object>()): void {
  if (depth > 24 || node === null || typeof node !== "object") return;
  if (ancestors.has(node)) return;
  ancestors.add(node);
  try {
    if (Array.isArray(node)) { for (const item of node) addJsonSecrets(secrets, item, depth + 1, ancestors); return; }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (typeof v === "string") {
        if (SENSITIVE_FIELD_RE.test(k) || redactSensitiveText(v) !== v) addSecret(secrets, v);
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

function redactText(text: string, secrets?: ReadonlySet<string>): string {
  let out = redactSensitiveText(redactEscapedVaultPaths(text));
  if (!out || !secrets || secrets.size === 0) return out;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4 && out.includes(secret)) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

const fmtSafe = (v: unknown, sens = false, secrets?: ReadonlySet<string>): string =>
  sens ? '"[REDACTED]"' : redactText(sanitizeSingleLine(JSON.stringify(redactDeep(v, secrets)) ?? "undefined", 180), secrets);

function redactDeep(val: unknown, secrets?: ReadonlySet<string>, depth = 0, ancestors = new WeakSet<object>()): unknown {
  if (depth > 24) return "[TRUNCATED]";
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactText(val, secrets);
  if (typeof val !== "object") return val;
  if (ancestors.has(val)) return "[CIRCULAR]";
  ancestors.add(val);
  try {
    if (Array.isArray(val)) return val.map((x) => redactDeep(x, secrets, depth + 1, ancestors));
    const src = val as Record<string, unknown>;
    const pathSens = typeof src.path === "string" && isSensPath(src.path);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const safeKey = redactText(k, secrets);
      if (FORBIDDEN_KEYS.has(safeKey)) continue;
      Object.defineProperty(out, safeKey, {
        value: SENSITIVE_FIELD_RE.test(k) || (pathSens && (k === "expected" || k === "actual"))
          ? "[REDACTED]"
          : redactDeep(v, secrets, depth + 1, ancestors),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  } finally {
    ancestors.delete(val);
  }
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

function validateHeaderMap(
  raw: Record<string, unknown> | undefined,
  kind: "HTTP" | "WebSocket",
  secrets?: ReadonlySet<string>
): string | null {
  if (!isObj(raw)) return null;
  for (const [rawK, rawV] of Object.entries(raw)) {
    if (rawV === undefined || rawV === null) continue;
    const k = rawK.trim();
    const v = String(rawV);
    if (CONTROL_CHAR_RE.test(rawK) || !k || !HTTP_TOKEN_RE.test(k) || CONTROL_CHAR_RE.test(v)) {
      return `Invalid ${kind} header: ${redactText(rawK, secrets)}`;
    }
  }
  return null;
}

function buildUrl(base: string, reqPath: string, query: Record<string, string | number | boolean> | undefined, ws: boolean): URL {
  if (CONTROL_CHAR_RE.test(base) || CONTROL_CHAR_RE.test(reqPath)) {
    throw new Error("URL contains control characters");
  }
  const b = /^(?:https?|wss?):\/\//i.test(base.trim()) ? base.trim() : `${ws ? "ws://" : "http://"}${base.trim()}`;
  const url = /^(?:https?|wss?):\/\//i.test(reqPath) ? new URL(reqPath) : new URL(reqPath || "/", b);
  if (ws) {
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:" && url.protocol !== "wss:") {
      throw new Error(`Unsupported WebSocket URL protocol "${url.protocol}"`);
    }
    url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  } else if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported HTTP URL protocol "${url.protocol}"`);
  }
  if (isObj(query)) {
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  return url;
}

function checkHeaders(
  expected: Record<string, string> | undefined,
  actual: Record<string, string>,
  failures: string[],
  secrets?: ReadonlySet<string>
): void {
  if (!isObj(expected)) return;
  for (const [k, v] of Object.entries(expected)) {
    const got = actual[k.toLowerCase()];
    const sens = isSensKey(k);
    if (got === undefined) failures.push(redactText(`missing header ${k}`, secrets));
    else if (got.toLowerCase() !== String(v).toLowerCase() && !got.toLowerCase().includes(String(v).toLowerCase())) {
      failures.push(redactText(`header ${k} expected ${fmtSafe(String(v), sens, secrets)}, got ${fmtSafe(got, sens, secrets)}`, secrets));
    }
  }
}

function checkPayload(
  prefix: string,
  text: string,
  hasJson: boolean,
  json: unknown,
  rule: { textExact?: string; textContains?: string; jsonSchema?: JsonSchema; jsonSubset?: unknown; jsonPaths?: JsonPathAssertion[] },
  failures: string[],
  diffs: Record<string, unknown>,
  secrets?: ReadonlySet<string>
): void {
  if (rule.textExact !== undefined && text !== rule.textExact) {
    failures.push(redactText(`${prefix}: exact text mismatch (expected ${fmtSafe(rule.textExact, false, secrets)}, got ${fmtSafe(text, false, secrets)})`, secrets));
    diffs.textExact = redactDeep({ expected: rule.textExact, actual: text }, secrets);
  }
  if (rule.textContains !== undefined && !text.includes(rule.textContains)) {
    failures.push(redactText(`${prefix}: text missing ${fmtSafe(rule.textContains, false, secrets)}`, secrets));
    diffs.textContains = redactDeep({ expected: rule.textContains, actual: sanitizeSingleLine(text, 180) }, secrets);
  }
  if (rule.jsonSchema) {
    if (!hasJson) failures.push(`${prefix}: payload is not valid JSON (required by jsonSchema assertion)`);
    else {
      const errs = validateJsonSchema(json, rule.jsonSchema, "$");
      if (errs.length) {
        for (const e of errs.slice(0, 10)) failures.push(redactText(`${prefix}.jsonSchema ${e.path}: ${e.message}`, secrets));
        diffs.jsonSchema = redactDeep(errs, secrets);
      }
    }
  }
  if (rule.jsonSubset !== undefined) {
    if (!hasJson) failures.push(`${prefix}: payload is not valid JSON (required by jsonSubset assertion)`);
    else {
      const sub = diffJsonSubset(rule.jsonSubset, json, "$");
      if (sub.length) {
        for (const e of sub.slice(0, 10)) {
          const sens = isSensPath(e.path);
          failures.push(redactText(`${prefix}.jsonSubset ${e.path}: expected ${fmtSafe(e.expected, sens, secrets)}, got ${fmtSafe(e.actual, sens, secrets)}`, secrets));
        }
        diffs.jsonSubset = redactDeep(sub, secrets);
      }
    }
  }
  const pathDiffs: Array<Record<string, unknown>> = [];
  for (const a of rule.jsonPaths || []) {
    const sens = isSensPath(a.path);
    if (FORBIDDEN_PATH_RE.test(a.path)) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: blocked prototype key`, secrets));
      pathDiffs.push({ path: a.path, error: "blocked prototype key" });
      continue;
    }
    if (!hasJson) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: payload is not valid JSON`, secrets));
      pathDiffs.push(redactDeep({ path: a.path, expected: sens ? "[REDACTED]" : a.equals, actual: undefined }, secrets) as Record<string, unknown>);
      continue;
    }
    const q = safeQueryJsonPath(json, a.path);
    if (q.blocked) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: blocked prototype key`, secrets));
      pathDiffs.push({ path: a.path, error: "blocked prototype key" });
      continue;
    }
    if (!q.found) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: not found`, secrets));
      pathDiffs.push(redactDeep({ path: a.path, expected: sens ? "[REDACTED]" : a.equals, actual: undefined }, secrets) as Record<string, unknown>);
      continue;
    }
    let ok = true;
    const hasEq = Object.prototype.hasOwnProperty.call(a, "equals");
    if (hasEq) ok = JSON.stringify(q.value) === JSON.stringify(a.equals);
    else if (Object.prototype.hasOwnProperty.call(a, "matches")) {
      if (typeof a.matches !== "string") {
        failures.push(redactText(`${prefix}.jsonPath ${a.path}: invalid regex pattern`, secrets));
        pathDiffs.push(redactDeep({ path: a.path, expected: a.matches, actual: q.value, error: "invalid regex pattern" }, secrets) as Record<string, unknown>);
        continue;
      }
      try { ok = new RegExp(a.matches).test(String(q.value)); } catch (err: unknown) {
        const msg = redactText(errorMessage(err), secrets);
        failures.push(redactText(`${prefix}.jsonPath ${a.path}: invalid regex: ${msg}`, secrets));
        pathDiffs.push(redactDeep({ path: a.path, expected: a.matches, actual: q.value, error: msg }, secrets) as Record<string, unknown>);
        continue;
      }
    }
    if (!ok) {
      const exp = hasEq ? a.equals : a.matches;
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: expected ${fmtSafe(exp, sens, secrets)}, got ${fmtSafe(q.value, sens, secrets)}`, secrets));
      pathDiffs.push(redactDeep({ path: a.path, expected: exp, actual: q.value }, secrets) as Record<string, unknown>);
    }
  }
  if (pathDiffs.length) diffs.jsonPaths = pathDiffs;
}

function createSseRawParser(maxEvents = Number.POSITIVE_INFINITY): { feed(chunk: string): boolean; finish(): SseEvent[] } {
  const events: SseEvent[] = [];
  let bom = false, pendingCr = false, lineBuf = "", hasData = false, hasEvent = false;
  let eventName: string | undefined, eventId: string | undefined, eventRetry: number | undefined;
  let dataLines: string[] = [];

  const flush = (truncated: boolean): void => {
    if (hasData || (truncated && hasEvent)) {
      const data = dataLines.join("\n");
      const parsed = tryJson(data);
      events.push({
        event: eventName || "message",
        data,
        ...(eventId !== undefined ? { id: eventId } : {}),
        ...(eventRetry !== undefined ? { retry: eventRetry } : {}),
        ...(parsed.ok ? { json: parsed.value } : {}),
        ...(truncated ? { truncated: true } : {})
      });
    }
    eventName = eventId = eventRetry = undefined;
    dataLines = [];
    hasData = hasEvent = false;
  };

  const handleLine = (line: string): void => {
    if (line === "") { flush(false); return; }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let val = colon === -1 ? "" : line.slice(colon + 1);
    if (val.startsWith(" ")) val = val.slice(1);
    if (field === "data") { dataLines.push(val); hasData = true; }
    else if (field === "event") { eventName = val; hasEvent = true; }
    else if (field === "id" && !val.includes("\0")) eventId = val;
    else if (field === "retry" && /^\d+$/.test(val)) {
      const n = Number(val);
      if (Number.isSafeInteger(n)) eventRetry = n;
    }
  };

  return {
    feed(rawChunk: string): boolean {
      let chunk = rawChunk;
      if (!bom && chunk.length) { bom = true; if (chunk.startsWith("\uFEFF")) chunk = chunk.slice(1); }
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk.charCodeAt(i);
        if (pendingCr) { pendingCr = false; if (ch === 10) { start = i + 1; continue; } }
        if (ch === 13 || ch === 10) {
          handleLine(lineBuf + chunk.slice(start, i));
          lineBuf = "";
          if (ch === 13) {
            if (i + 1 < chunk.length && chunk.charCodeAt(i + 1) === 10) i++;
            else if (i + 1 === chunk.length) pendingCr = true;
          }
          start = i + 1;
          if (events.length >= maxEvents) return true;
        }
      }
      if (start < chunk.length) lineBuf += chunk.slice(start);
      return events.length >= maxEvents;
    },
    finish(): SseEvent[] {
      if (events.length < maxEvents) {
        if (lineBuf.length) { handleLine(lineBuf); lineBuf = ""; }
        if (hasData || hasEvent) flush(true);
      }
      return events;
    }
  };
}

function createNdjsonRawParser(
  maxEvents = Number.POSITIVE_INFINITY,
  maxErrors = Number.POSITIVE_INFINITY
): { feed(chunk: string): boolean; finish(): NdjsonParseResult & { totalErrors: number } } {
  const items: unknown[] = [];
  const errors: NdjsonParseError[] = [];
  let bom = false, lineBuf = "", lineNo = 0, totalErrors = 0;

  const handleLine = (rawLine: string): void => {
    lineNo++;
    const trimmed = (rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine).trim();
    if (!trimmed) return;
    try { items.push(JSON.parse(trimmed)); } catch (err: unknown) {
      totalErrors++;
      if (errors.length < MAX_NDJSON_STORED_ERRORS) {
        errors.push({ line: lineNo, message: redactSensitiveText(errorMessage(err)) });
      }
    }
  };

  return {
    feed(rawChunk: string): boolean {
      let chunk = rawChunk;
      if (!bom && chunk.length) { bom = true; if (chunk.startsWith("\uFEFF")) chunk = chunk.slice(1); }
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) === 10) {
          handleLine(lineBuf + chunk.slice(start, i));
          lineBuf = "";
          start = i + 1;
          if (items.length >= maxEvents || totalErrors >= maxErrors) return true;
        }
      }
      if (start < chunk.length) lineBuf += chunk.slice(start);
      return items.length >= maxEvents || totalErrors >= maxErrors;
    },
    finish(): NdjsonParseResult & { totalErrors: number } {
      if (items.length < maxEvents && totalErrors < maxErrors && lineBuf.length) { handleLine(lineBuf); lineBuf = ""; }
      return { items, errors, totalErrors };
    }
  };
}

function createUnifiedStreamParser(format: "sse" | "ndjson", cap: number, maxErrors: number): StreamParser {
  if (format === "sse") {
    const sse = createSseRawParser(cap);
    return {
      feed: (c) => sse.feed(c),
      finish: () => {
        const evs = sse.finish();
        const truncatedCount = evs.filter((e) => e.truncated).length;
        return {
          items: evs.map((e) => ({
            event: e.event, data: e.data, hasJson: Object.prototype.hasOwnProperty.call(e, "json"), json: e.json,
            ...(e.truncated ? { truncated: true } : {})
          })),
          errors: [],
          malformedCount: truncatedCount,
          truncatedCount
        };
      }
    };
  }
  const nd = createNdjsonRawParser(cap, maxErrors);
  return {
    feed: (c) => nd.feed(c),
    finish: () => {
      const res = nd.finish();
      return {
        items: res.items.map((x) => ({ event: "message", data: JSON.stringify(x), hasJson: true, json: x })),
        errors: res.errors,
        malformedCount: res.totalErrors,
        truncatedCount: 0
      };
    }
  };
}

/** Spec-accurate Server-Sent Events (SSE) parser with EOF truncation awareness. */
export function parseSseText(raw: string): SseEvent[] {
  const p = createSseRawParser();
  p.feed(raw);
  return p.finish();
}

/** Line-delimited JSON (NDJSON) parser tracking 1-based malformed line numbers. */
export function parseNdjsonText(raw: string): NdjsonParseResult {
  const p = createNdjsonRawParser();
  p.feed(raw);
  const { items, errors } = p.finish();
  return { items, errors };
}

function resolveFormat(req: HttpStreamInput["format"], ct: string, sample: string): "sse" | "ndjson" {
  if (req === "sse" || req === "ndjson") return req;
  if (ct.toLowerCase().includes("text/event-stream")) return "sse";
  if (/ndjson|jsonl|json-seq/i.test(ct)) return "ndjson";
  let i = sample.startsWith("\uFEFF") ? 1 : 0;
  const len = sample.length;
  while (i < len) {
    let lineEnd = i;
    while (lineEnd < len && sample.charCodeAt(lineEnd) !== 10 && sample.charCodeAt(lineEnd) !== 13) lineEnd++;
    let firstNonWs = i;
    while (firstNonWs < lineEnd && (sample.charCodeAt(firstNonWs) === 32 || sample.charCodeAt(firstNonWs) === 9)) firstNonWs++;
    if (firstNonWs < lineEnd) {
      const prefix = sample.slice(i, Math.min(lineEnd, i + 16));
      return /^(?:data|event|id|retry)?:/.test(prefix) ? "sse" : "ndjson";
    }
    i = lineEnd + 1;
  }
  return "ndjson";
}

function matchStreamEvent(
  prefix: string,
  actual: StreamItem,
  rule: StreamEventExpectation,
  failures: string[],
  diffs: Record<string, unknown>,
  secrets: ReadonlySet<string>
): void {
  if (rule.event !== undefined && actual.event !== rule.event) {
    failures.push(redactText(`${prefix}.event: expected ${JSON.stringify(rule.event)}, got ${JSON.stringify(actual.event)}`, secrets));
    diffs.event = redactDeep({ expected: rule.event, actual: actual.event }, secrets);
  }
  checkPayload(prefix, actual.data, actual.hasJson, actual.json, {
    textExact: rule.dataExact, textContains: rule.dataContains,
    jsonSchema: rule.jsonSchema, jsonSubset: rule.jsonSubset, jsonPaths: rule.jsonPaths
  }, failures, diffs, secrets);
}

const RUNTIME_VARS_TEMPLATE_RE = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
const MAX_RUNTIME_DEPTH = 32;

function hasRuntimeVars(ctx: OracleContext): ctx is OracleContext & { vars: Record<string, string> } {
  return Boolean(ctx.vars && typeof ctx.vars === "object" && Object.keys(ctx.vars).length > 0);
}

/** Replace `{{vars.NAME}}` with runtime var values (deep, cycle-safe); unknown names are left untouched. */
function interpolateRuntimeVars(value: unknown, vars: Record<string, string>, encode = false, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return value.replace(RUNTIME_VARS_TEMPLATE_RE, (match, name: string) =>
      Object.prototype.hasOwnProperty.call(vars, name) && !FORBIDDEN_KEYS.has(name) ? (encode ? encodeURIComponent(vars[name]) : vars[name]) : match);
  }
  if (value === null || typeof value !== "object" || depth >= MAX_RUNTIME_DEPTH || seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => interpolateRuntimeVars(v, vars, encode, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = interpolateRuntimeVars(v, vars, encode, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** In-memory copy of a stream/ws invariant with `{{vars.*}}` resolved in path, headers, body and ws send steps. */
function withRuntimeVars(invariant: Invariant, vars: Record<string, string>): Invariant {
  const input = (invariant.input || {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...input };
  if (typeof input.path === "string") next.path = interpolateRuntimeVars(input.path, vars, true);
  if (isObj(input.headers)) next.headers = interpolateRuntimeVars(input.headers, vars);
  if (input.body !== undefined) next.body = interpolateRuntimeVars(input.body, vars);
  if (Array.isArray(input.steps)) {
    next.steps = input.steps.map((step: unknown) => {
      if (!isObj(step) || step.action !== "send") return step;
      return {
        ...step,
        ...(step.text !== undefined ? { text: interpolateRuntimeVars(step.text, vars) } : {}),
        ...(step.json !== undefined ? { json: interpolateRuntimeVars(step.json, vars) } : {})
      };
    });
  }
  return { ...invariant, input: next as Invariant["input"] };
}

function scrubRuntimeDeep(value: unknown, vars: Record<string, string>, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactRuntimeVars(value, vars);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_RUNTIME_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => scrubRuntimeDeep(v, vars, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactRuntimeVars(k, vars);
      if (FORBIDDEN_KEYS.has(safeKey)) continue;
      out[safeKey] = k === "candidateOutputHash" ? v : scrubRuntimeDeep(v, vars, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function scrubRuntimeOutcome(outcome: OracleInvariantOutcome, vars: Record<string, string>): OracleInvariantOutcome {
  const out: Record<string, unknown> = { ...outcome };
  for (const key of ["failures", "reason", "diagnostic", "diff", "metrics"]) {
    if (out[key] !== undefined) out[key] = scrubRuntimeDeep(out[key], vars);
  }
  return out as unknown as OracleInvariantOutcome;
}

/** Verifies SSE or NDJSON HTTP streaming endpoints incrementally with strict bounds. */
export async function verifyHttpStream(
  invariant: Invariant, ctx: OracleContext, deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (!hasRuntimeVars(ctx)) return verifyHttpStreamImpl(invariant, ctx, deps);
  return scrubRuntimeOutcome(await verifyHttpStreamImpl(withRuntimeVars(invariant, ctx.vars), ctx, deps), ctx.vars);
}

async function verifyHttpStreamImpl(
  invariant: Invariant, ctx: OracleContext, _deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <base-url> for HTTP stream verification.");
  const input = (invariant.input || {}) as HttpStreamInput;
  const expected = (invariant.expected || {}) as HttpStreamExpected;
  const secrets = new Set<string>();
  addUrlSecrets(secrets, ctx.target);
  if (typeof input.path === "string") addUrlSecrets(secrets, input.path);
  if (isObj(input.query)) {
    for (const [qk, qv] of Object.entries(input.query)) {
      if (qv !== undefined && qv !== null && (isSensitiveQueryParam(qk) || SENSITIVE_FIELD_RE.test(qk))) addSecret(secrets, String(qv));
    }
  }
  addHeaderSecrets(secrets, isObj(input.headers) ? input.headers : undefined);
  addHeaderSecrets(secrets, ctx.headers);
  addJsonSecrets(secrets, input.body);

  const method = String(input.method || "GET").trim().toUpperCase();
  const started = Date.now();
  let parsedUrl: URL;
  try {
    parsedUrl = buildUrl(ctx.target, input.path || "/", input.query, false);
  } catch (err: unknown) {
    return {
      status: "fail", score: 0,
      failures: [redactText(`invalid stream URL: ${errorMessage(err)}`, secrets)],
      metrics: { url: redactText(String(input.path || ctx.target), secrets), method: redactText(method, secrets), durationMs: Date.now() - started }
    };
  }
  const url = parsedUrl.toString();
  addUrlSecrets(secrets, url);
  const safeUrl = redactText(url, secrets);

  if (!HTTP_METHOD_RE.test(method)) {
    return { status: "fail", score: 0, failures: [redactText(`invalid HTTP method: ${JSON.stringify(method)}`, secrets)], metrics: { url: safeUrl, method: redactText(method, secrets), durationMs: Date.now() - started } };
  }
  const headerErr = validateHeaderMap(isObj(input.headers) ? input.headers : undefined, "HTTP", secrets) ?? validateHeaderMap(ctx.headers, "HTTP", secrets);
  if (headerErr) {
    return { status: "fail", score: 0, failures: [redactText(headerErr, secrets)], metrics: { url: safeUrl, method, durationMs: Date.now() - started } };
  }

  const headers = mergeHeaders(isObj(input.headers) ? input.headers : undefined, ctx.headers);
  const timeoutMs = posInt(input.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxBytes = posInt(input.maxBytes, DEFAULT_MAX_BYTES);
  const hasExplicitInputMaxEvents = input.maxEvents !== undefined;
  const hasExpectedMaxEvents = typeof expected.maxEvents === "number" && Number.isFinite(expected.maxEvents) && expected.maxEvents >= 0;
  const capEvents = hasExplicitInputMaxEvents
    ? posInt(input.maxEvents, DEFAULT_MAX_EVENTS)
    : hasExpectedMaxEvents
      ? Math.max(1, Math.floor(expected.maxEvents!) + 1)
      : DEFAULT_MAX_EVENTS + 1;
  const forbidMalformed = expected.forbidMalformedEvents !== false;
  const maxErrors = forbidMalformed ? Math.min(capEvents, MAX_NDJSON_STORED_ERRORS) : Math.max(capEvents * 10, DEFAULT_MAX_EVENTS);

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  let status = 0, totalBytes = 0, exceededMaxBytes = false, hitEventCap = false;
  const resHeaders: Record<string, string> = {};
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let format: "sse" | "ndjson" | null = null;
  let parser: StreamParser | null = null;
  let sniffBuf = "";
  let sniffHasNonWs = false;

  const abortEarly = async (): Promise<void> => {
    ctrl.abort();
    if (reader) await reader.cancel().catch(() => {});
  };

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: input.body === undefined || input.body === null ? undefined : typeof input.body === "string" ? input.body : JSON.stringify(input.body),
      signal: ctrl.signal
    });
    status = res.status;
    for (const [k, v] of res.headers.entries()) {
      const lk = k.toLowerCase();
      resHeaders[lk] = v;
      if (isSensKey(lk) || redactSensitiveText(v) !== v) addSecret(secrets, v);
    }
    const ct = resHeaders["content-type"] || "";
    if (input.format === "sse" || input.format === "ndjson") format = input.format;
    else if (ct.toLowerCase().includes("text/event-stream")) format = "sse";
    else if (/ndjson|jsonl|json-seq/i.test(ct)) format = "ndjson";
    if (format) parser = createUnifiedStreamParser(format, capEvents, maxErrors);

    if (res.body) {
      reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let stoppedEarly = false;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxBytes) {
          exceededMaxBytes = stoppedEarly = true;
          await abortEarly();
          break;
        }
        const text = decoder.decode(chunk.value, { stream: true });
        if (!parser) {
          if (!sniffHasNonWs && /[^\s\uFEFF]/.test(text)) sniffHasNonWs = true;
          sniffBuf += text;
          if (!sniffHasNonWs) continue;
          if (!/[\r\n]/.test(sniffBuf) && sniffBuf.length < 32) continue;
          format = resolveFormat(input.format, ct, sniffBuf);
          parser = createUnifiedStreamParser(format, capEvents, maxErrors);
          const hit = parser.feed(sniffBuf);
          sniffBuf = "";
          if (hit) { hitEventCap = stoppedEarly = true; await abortEarly(); break; }
        } else if (parser.feed(text)) {
          hitEventCap = stoppedEarly = true;
          await abortEarly();
          break;
        }
      }
      if (!stoppedEarly) {
        const tail = decoder.decode();
        if (!parser) {
          sniffBuf += tail;
          format = resolveFormat(input.format, ct, sniffBuf);
          parser = createUnifiedStreamParser(format, capEvents, maxErrors);
          if (sniffBuf) parser.feed(sniffBuf);
        } else if (tail) {
          parser.feed(tail);
        }
      }
    }
  } catch (err: unknown) {
    const durationMs = Date.now() - started;
    const msg = timedOut ? `stream timed out after ${timeoutMs}ms` : `stream request failed: ${redactText(errorMessage(err), secrets)}`;
    return { status: "fail", score: 0, failures: [redactText(msg, secrets)], metrics: { url: safeUrl, method, durationMs } };
  } finally {
    clearTimeout(timer);
    if (reader) {
      await reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  const durationMs = Date.now() - started;
  const resolvedFmt = format ?? resolveFormat(input.format, resHeaders["content-type"] || "", sniffBuf);
  const parsed = parser ? parser.finish() : { items: [], errors: [], malformedCount: 0, truncatedCount: 0 };
  const items = parsed.items;
  for (const item of items) if (item.hasJson) addJsonSecrets(secrets, item.json);
  const failures: string[] = [];
  const diff: Record<string, unknown> = {};

  if (exceededMaxBytes) failures.push(`stream exceeded maxBytes limit (${maxBytes} bytes)`);
  if (hitEventCap && !hasExplicitInputMaxEvents && !hasExpectedMaxEvents && items.length >= capEvents) {
    failures.push(`stream exceeded maxEvents limit (${DEFAULT_MAX_EVENTS} events)`);
  }
  if (expected.status !== undefined) {
    const acc = Array.isArray(expected.status) ? expected.status : [expected.status];
    if (!acc.includes(status)) failures.push(`status expected ${JSON.stringify(acc)}, got ${status}`);
  }
  checkHeaders(expected.headers, resHeaders, failures, secrets);
  if (typeof expected.maxDurationMs === "number" && durationMs > expected.maxDurationMs) {
    failures.push(`stream duration ${durationMs}ms > maxDurationMs ${expected.maxDurationMs}ms`);
  }

  const malformedCount = resolvedFmt === "sse" ? parsed.truncatedCount : parsed.malformedCount;
  if (forbidMalformed && resolvedFmt === "sse" && parsed.truncatedCount > 0) {
    failures.push("stream truncated: incomplete final SSE event without terminating blank line");
  }
  if (forbidMalformed && resolvedFmt === "ndjson" && parsed.errors.length > 0) {
    for (const e of parsed.errors.slice(0, 10)) failures.push(redactText(`malformed ndjson line ${e.line}: ${e.message}`, secrets));
    diff.malformedEvents = redactDeep(parsed.errors, secrets);
  }
  if (typeof expected.minEvents === "number" && items.length < expected.minEvents) {
    failures.push(`event count ${items.length} < minEvents ${expected.minEvents}`);
  }
  if (typeof expected.maxEvents === "number" && items.length > expected.maxEvents) {
    failures.push(`event count ${items.length} > maxEvents ${expected.maxEvents}`);
  }
  if (Array.isArray(expected.orderedEvents)) {
    const orderedDiffs: Array<Record<string, unknown>> = [];
    for (let i = 0; i < expected.orderedEvents.length; i++) {
      const rule = expected.orderedEvents[i];
      if (i >= items.length) {
        failures.push(`stream truncated: expected event[${i}] (${rule.event ? `event=${JSON.stringify(rule.event)}` : "item"}), got only ${items.length} events`);
        orderedDiffs.push({ index: i, reason: "stream truncated" });
        continue;
      }
      const evDiff: Record<string, unknown> = {};
      matchStreamEvent(`event[${i}]`, items[i], rule, failures, evDiff, secrets);
      if (Object.keys(evDiff).length) orderedDiffs.push({ index: i, ...evDiff });
    }
    if (orderedDiffs.length) diff.orderedEvents = orderedDiffs;
  }
  if (expected.terminalEvent) {
    const last = items[items.length - 1];
    if (!last) {
      failures.push("stream truncated: missing expected terminal event (received 0 events)");
      diff.terminalEvent = { reason: "stream truncated", receivedEvents: 0 };
    } else {
      const tf: string[] = [];
      const td: Record<string, unknown> = {};
      matchStreamEvent("terminalEvent", last, expected.terminalEvent, tf, td, secrets);
      if (tf.length || last.truncated) {
        failures.push(redactText(`stream truncated: missing expected terminal event (${tf.length ? tf.join("; ") : "incomplete trailing frame"})`, secrets));
        diff.terminalEvent = Object.keys(td).length ? td : { reason: "incomplete trailing frame" };
      }
    }
  }

  const seed = items.length ? redactText(items.map((e) => `${e.event}:${e.data}`).join("\n"), secrets) : "";
  const candidateOutputHash = seed ? crypto.createHash("sha256").update(seed, "utf8").digest("hex") : undefined;

  return {
    status: failures.length ? "fail" : "pass",
    score: failures.length ? 0 : 1,
    failures: failures.map((f) => redactText(f, secrets)),
    ...(Object.keys(diff).length ? { diff: redactDeep(diff, secrets) as Record<string, unknown> } : {}),
    metrics: {
      url: redactText(url, secrets), method, format: resolvedFmt, status, bytes: totalBytes,
      eventCount: items.length, malformedCount, durationMs,
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    }
  };
}

/** Encodes a masked RFC 6455 client-to-server WebSocket frame. */
export function encodeWsClientFrame(opcode: number, payload: Buffer | string = Buffer.alloc(0), maskKey?: Buffer): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const mask = maskKey && maskKey.length === 4 ? maskKey : crypto.randomBytes(4);
  const len = data.length;
  const b0 = 0x80 | (opcode & 0x0f);
  const hdr = len < 126
    ? Buffer.from([b0, 0x80 | len])
    : len <= 0xffff
      ? Buffer.from([b0, 0x80 | 126, (len >> 8) & 0xff, len & 0xff])
      : (() => { const b = Buffer.alloc(10); b[0] = b0; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([hdr, mask, masked]);
}

/** Decodes RFC 6455 frames from a TCP byte stream with strict payload bounds. */
export function decodeWsFrames(buffer: Buffer, maxMessageBytes = DEFAULT_WS_MAX_BYTES): DecodeWsFramesResult {
  const limit = Number.isFinite(maxMessageBytes) && maxMessageBytes >= 0 ? Math.floor(maxMessageBytes) : DEFAULT_WS_MAX_BYTES;
  const frames: WsFrame[] = [];
  let off = 0;
  while (off + 2 <= buffer.length) {
    const b0 = buffer[off], b1 = buffer[off + 1];
    if ((b0 & 0x70) !== 0) throw new Error("WebSocket protocol error: non-zero RSV bits");
    const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0, lenByte = b1 & 0x7f;
    if (!VALID_WS_OPCODES.has(opcode)) throw new Error(`WebSocket protocol error: reserved opcode 0x${opcode.toString(16)}`);
    if (opcode >= 0x8 && (!fin || lenByte >= 126)) throw new Error("WebSocket protocol error: invalid control frame");
    let hdrLen = 2, payloadLen = lenByte;
    if (lenByte === 126) {
      if (off + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(off + 2);
      hdrLen = 4;
    } else if (lenByte === 127) {
      if (off + 10 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(off + 2);
      if (bigLen > 0x7fffffffffffffffn || bigLen > BigInt(limit)) {
        throw new Error(`WebSocket frame length (${bigLen.toString()} bytes) exceeds maxMessageBytes (${limit})`);
      }
      payloadLen = Number(bigLen);
      hdrLen = 10;
    }
    if (payloadLen > limit) throw new Error(`WebSocket frame length (${payloadLen} bytes) exceeds maxMessageBytes (${limit})`);
    const maskOff = off + hdrLen, dataOff = maskOff + (masked ? 4 : 0);
    if (dataOff + payloadLen > buffer.length) break;
    const payload = masked ? Buffer.allocUnsafe(payloadLen) : Buffer.from(buffer.subarray(dataOff, dataOff + payloadLen));
    if (masked) for (let i = 0; i < payloadLen; i++) payload[i] = buffer[dataOff + i] ^ buffer[maskOff + (i & 3)];
    frames.push({ fin, opcode, masked, payload });
    off = dataOff + payloadLen;
  }
  return { frames, remainder: off < buffer.length ? Buffer.from(buffer.subarray(off)) : Buffer.alloc(0) };
}

function validateWsHandshake(headerText: string, expectedAccept: string): string | null {
  const lines = headerText.split("\r\n");
  const statusMatch = /^HTTP\/1\.1\s+(\d{3})(?:\s|$)/.exec(lines[0] || "");
  const code = statusMatch ? Number(statusMatch[1]) : 0;
  if (code !== 101) return `WebSocket handshake failed: expected HTTP/1.1 101, got ${code || "invalid response"}`;
  const hdrs = Object.create(null) as Record<string, string>;
  let acceptCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(":");
    if (idx <= 0) continue;
    const name = lines[i].slice(0, idx).trim().toLowerCase();
    const val = lines[i].slice(idx + 1).trim();
    if (!name || FORBIDDEN_KEYS.has(name)) continue;
    if (name === "sec-websocket-accept") acceptCount++;
    hdrs[name] = hdrs[name] ? `${hdrs[name]}, ${val}` : val;
  }
  const hasUpgrade = (hdrs.connection || "").toLowerCase().split(",").some((t) => t.trim() === "upgrade");
  const hasWebSocket = (hdrs.upgrade || "").toLowerCase().split(",").some((t) => t.trim() === "websocket");
  if (!hasWebSocket || !hasUpgrade) return "WebSocket handshake failed: missing Upgrade/Connection headers";
  if (acceptCount !== 1 || hdrs["sec-websocket-accept"] !== expectedAccept) {
    return "WebSocket handshake failed: Sec-WebSocket-Accept mismatch";
  }
  return null;
}

function connectWsClient(
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  maxMsgBytes: number,
  secrets?: ReadonlySet<string>
): Promise<WsSession> {
  return new Promise((resolve, reject) => {
    const isTls = url.protocol === "wss:";
    const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
    const port = url.port ? Number(url.port) : isTls ? 443 : 80;
    const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    const reqTarget = `${url.pathname || "/"}${url.search}`;
    if (CONTROL_CHAR_RE.test(reqTarget) || /\s/.test(reqTarget) || CONTROL_CHAR_RE.test(hostHeader) || /\s/.test(hostHeader)) {
      reject(new Error("Invalid WebSocket request target or host header"));
      return;
    }
    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
    const reqLines = [
      `GET ${reqTarget} HTTP/1.1`, `Host: ${hostHeader}`, "Upgrade: websocket",
      "Connection: Upgrade", `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13"
    ];
    for (const [rawK, rawV] of Object.entries(headers)) {
      const k = rawK.trim(), v = String(rawV);
      if (CONTROL_CHAR_RE.test(rawK) || !k || !HTTP_TOKEN_RE.test(k) || CONTROL_CHAR_RE.test(v)) {
        reject(new Error(`Invalid WebSocket header: ${redactText(rawK, secrets)}`));
        return;
      }
      if (RESERVED_WS_HDRS.has(k.toLowerCase())) continue;
      reqLines.push(`${k}: ${v}`);
    }
    const handshakeReq = `${reqLines.join("\r\n")}\r\n\r\n`;
    const socket: net.Socket = isTls
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host, port });

    let handshakeDone = false, closeSent = false, closed = false, pongsSent = 0, fragBytes = 0, fragCount = 0, queuedBytes = 0;
    const maxQueueBytes = Math.max(maxMsgBytes * 4, 4 * 1024 * 1024);
    let hsBuf: Buffer = Buffer.alloc(0), rawBuf: Buffer = Buffer.alloc(0);
    let fragOp: number | null = null, fragChunks: Buffer[] = [];
    let closeCode: number | undefined, fatalError: Error | null = null;
    const queue: WsMsg[] = [];
    let msgWaiter: { resolve: (m: WsMsg) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
    const closeWaiters: Array<{ resolve: (c: number | undefined) => void; timer: NodeJS.Timeout }> = [];

    const settleWaiters = (err?: Error): void => {
      if (msgWaiter) { const w = msgWaiter; msgWaiter = null; clearTimeout(w.timer); if (err) w.reject(err); }
      while (closeWaiters.length) { const cw = closeWaiters.pop()!; clearTimeout(cw.timer); cw.resolve(closeCode); }
    };
    const fail = (err: Error): void => {
      if (!fatalError) fatalError = err;
      closed = true;
      clearTimeout(hsTimer);
      hsBuf = Buffer.alloc(0);
      rawBuf = Buffer.alloc(0);
      fragChunks = [];
      if (!handshakeDone) { socket.destroy(); reject(err); return; }
      settleWaiters(err);
      socket.destroy();
    };
    const deliver = (msg: WsMsg): void => {
      if (msgWaiter) { const w = msgWaiter; msgWaiter = null; clearTimeout(w.timer); w.resolve(msg); return; }
      queuedBytes += msg.bytes;
      if (queue.length >= MAX_WS_QUEUE_LEN || queuedBytes > maxQueueBytes) {
        fail(new Error(`WebSocket receive queue exceeded bounds (${queue.length} messages, ${queuedBytes} bytes)`));
        return;
      }
      queue.push(msg);
    };
    const consume = (chunk: Buffer): void => {
      if (closed) return;
      rawBuf = rawBuf.length ? Buffer.concat([rawBuf, chunk]) : chunk;
      let dec: DecodeWsFramesResult;
      try { dec = decodeWsFrames(rawBuf, maxMsgBytes); } catch (err: unknown) {
        fail(err instanceof Error ? err : new Error(errorMessage(err)));
        return;
      }
      rawBuf = dec.remainder;
      for (const f of dec.frames) {
        if (f.masked) { fail(new Error("WebSocket protocol error: server sent masked frame")); return; }
        if (f.opcode === WS_OP.PING) {
          if (!closed && socket.writable && !socket.destroyed) { socket.write(encodeWsClientFrame(WS_OP.PONG, f.payload)); pongsSent++; }
        } else if (f.opcode === WS_OP.PONG) {
          continue;
        } else if (f.opcode === WS_OP.CLOSE) {
          if (f.payload.length === 1) { fail(new Error("WebSocket protocol error: invalid 1-byte close frame")); return; }
          if (fragOp !== null) { fail(new Error("WebSocket stream truncated: unclosed fragmented message before close")); return; }
          closeCode = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
          if (!closeSent && socket.writable && !socket.destroyed) {
            closeSent = true;
            socket.write(encodeWsClientFrame(WS_OP.CLOSE, f.payload.length >= 2 ? f.payload.subarray(0, 2) : Buffer.alloc(0)));
          }
          closed = true;
          socket.end();
          settleWaiters(new Error(`WebSocket closed before expected message (code ${closeCode})`));
          return;
        } else if (f.opcode === WS_OP.TEXT || f.opcode === WS_OP.BIN) {
          if (fragOp !== null) { fail(new Error("WebSocket protocol error: overlapping fragmented message")); return; }
          if (f.fin) deliver({ opcode: f.opcode, text: f.payload.toString("utf8"), bytes: f.payload.length });
          else { fragOp = f.opcode; fragChunks = f.payload.length ? [f.payload] : []; fragBytes = f.payload.length; fragCount = 1; }
        } else if (f.opcode === WS_OP.CONT) {
          if (fragOp === null) { fail(new Error("WebSocket protocol error: unexpected continuation frame")); return; }
          fragCount++;
          if (fragCount > MAX_WS_FRAGMENTS) { fail(new Error(`WebSocket fragmented message exceeds max fragment count (${MAX_WS_FRAGMENTS})`)); return; }
          fragBytes += f.payload.length;
          if (fragBytes > maxMsgBytes) { fail(new Error(`WebSocket fragmented message exceeds maxMessageBytes (${maxMsgBytes})`)); return; }
          if (f.payload.length) fragChunks.push(f.payload);
          if (f.fin) {
            const full = Buffer.concat(fragChunks), op = fragOp;
            fragOp = null; fragChunks = []; fragBytes = 0; fragCount = 0;
            deliver({ opcode: op, text: full.toString("utf8"), bytes: full.length });
          }
        } else {
          fail(new Error(`WebSocket protocol error: reserved opcode 0x${f.opcode.toString(16)}`));
          return;
        }
      }
    };

    const session: WsSession = {
      sendText(text: string): void {
        if (fatalError) throw fatalError;
        if (closed || !socket.writable || socket.destroyed) throw new Error("Cannot send on closed WebSocket");
        socket.write(encodeWsClientFrame(WS_OP.TEXT, text));
      },
      nextMessage(stepTimeoutMs: number): Promise<WsMsg> {
        if (queue.length) {
          const next = queue.shift()!;
          queuedBytes = Math.max(0, queuedBytes - next.bytes);
          return Promise.resolve(next);
        }
        if (fatalError) return Promise.reject(fatalError);
        if (closed) return Promise.reject(new Error(`WebSocket stream truncated: closed before expected message (code ${closeCode ?? "none"})`));
        return new Promise((resM, rejM) => {
          const t = setTimeout(() => { if (msgWaiter?.timer === t) msgWaiter = null; rejM(new Error(`WebSocket expect timed out after ${stepTimeoutMs}ms`)); }, stepTimeoutMs);
          msgWaiter = { resolve: resM, reject: rejM, timer: t };
        });
      },
      close(code: number, waitMs: number): Promise<number | undefined> {
        if (closed) return Promise.resolve(closeCode);
        if (!closeSent && socket.writable && !socket.destroyed) {
          closeSent = true;
          const p = Buffer.alloc(2);
          p.writeUInt16BE(code & 0xffff, 0);
          socket.write(encodeWsClientFrame(WS_OP.CLOSE, p));
        }
        return new Promise((resC) => {
          const t = setTimeout(() => {
            const idx = closeWaiters.findIndex((w) => w.timer === t);
            if (idx >= 0) closeWaiters.splice(idx, 1);
            resC(closeCode);
          }, waitMs);
          closeWaiters.push({ resolve: resC, timer: t });
        });
      },
      getCloseCode: () => closeCode,
      getPongsSent: () => pongsSent,
      getFatalError: () => fatalError,
      destroy(): void {
        closed = true;
        clearTimeout(hsTimer);
        hsBuf = Buffer.alloc(0);
        rawBuf = Buffer.alloc(0);
        fragChunks = [];
        settleWaiters(new Error("WebSocket connection destroyed"));
        socket.removeAllListeners();
        socket.on("error", () => {});
        socket.destroy();
      }
    };

    const hsTimer = setTimeout(() => fail(new Error(`WebSocket handshake timed out after ${timeoutMs}ms`)), timeoutMs);
    socket.once(isTls ? "secureConnect" : "connect", () => {
      if (!closed && socket.writable && !socket.destroyed) socket.write(handshakeReq);
    });
    socket.on("data", (chunk: Buffer) => {
      if (handshakeDone) { consume(chunk); return; }
      hsBuf = Buffer.concat([hsBuf, chunk]);
      const end = hsBuf.indexOf("\r\n\r\n");
      if (end === -1) {
        if (hsBuf.length > MAX_HANDSHAKE_BYTES) fail(new Error("WebSocket handshake headers exceed 64 KiB"));
        return;
      }
      clearTimeout(hsTimer);
      if (end > MAX_HANDSHAKE_BYTES) { fail(new Error("WebSocket handshake headers exceed 64 KiB")); return; }
      const errMsg = validateWsHandshake(hsBuf.subarray(0, end).toString("latin1"), expectedAccept);
      const trailing = Buffer.from(hsBuf.subarray(end + 4));
      hsBuf = Buffer.alloc(0);
      if (errMsg) { fail(new Error(errMsg)); return; }
      handshakeDone = true;
      resolve(session);
      if (trailing.length) consume(trailing);
    });
    socket.on("error", (err: Error) => fail(err));
    socket.on("close", () => {
      closed = true;
      clearTimeout(hsTimer);
      if (!handshakeDone) { fail(new Error("WebSocket stream truncated: socket closed before handshake completed")); return; }
      if (!fatalError) {
        if (rawBuf.length > 0) {
          fatalError = new Error(`WebSocket stream truncated: connection closed mid-frame (${rawBuf.length} trailing bytes)`);
        } else if (fragOp !== null) {
          fatalError = new Error("WebSocket stream truncated: unclosed fragmented message before disconnect");
        }
      }
      rawBuf = Buffer.alloc(0);
      fragChunks = [];
      settleWaiters(fatalError ?? new Error(`WebSocket stream truncated: closed before expected message (code ${closeCode ?? "none"})`));
    });
  });
}

/** Verifies RFC 6455 WebSocket exchanges, auto-pong, and close codes. */
export async function verifyWsProtocol(
  invariant: Invariant, ctx: OracleContext, deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (!hasRuntimeVars(ctx)) return verifyWsProtocolImpl(invariant, ctx, deps);
  return scrubRuntimeOutcome(await verifyWsProtocolImpl(withRuntimeVars(invariant, ctx.vars), ctx, deps), ctx.vars);
}

async function verifyWsProtocolImpl(
  invariant: Invariant, ctx: OracleContext, _deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <ws-url> for WebSocket verification.");
  const input = (invariant.input || {}) as WsProtocolInput;
  const expected = (invariant.expected || {}) as WsProtocolExpected;
  const secrets = new Set<string>();
  addUrlSecrets(secrets, ctx.target);
  if (typeof input.path === "string") addUrlSecrets(secrets, input.path);
  if (isObj(input.query)) {
    for (const [qk, qv] of Object.entries(input.query)) {
      if (qv !== undefined && qv !== null && (isSensitiveQueryParam(qk) || SENSITIVE_FIELD_RE.test(qk))) addSecret(secrets, String(qv));
    }
  }
  addHeaderSecrets(secrets, isObj(input.headers) ? input.headers : undefined);
  addHeaderSecrets(secrets, ctx.headers);

  const started = Date.now();
  let url: URL;
  try {
    url = buildUrl(ctx.target, input.path || "/", input.query, true);
  } catch (err: unknown) {
    return {
      status: "fail", score: 0,
      failures: [redactText(`invalid WebSocket URL: ${errorMessage(err)}`, secrets)],
      metrics: { url: redactText(String(input.path || ctx.target), secrets), durationMs: Date.now() - started, messagesSent: 0, messagesReceived: 0, pongsSent: 0 }
    };
  }
  addUrlSecrets(secrets, url.toString());
  const safeUrl = redactText(url.toString(), secrets);

  const headerErr = validateHeaderMap(isObj(input.headers) ? input.headers : undefined, "WebSocket", secrets) ?? validateHeaderMap(ctx.headers, "WebSocket", secrets);
  if (headerErr) {
    return {
      status: "fail", score: 0,
      failures: [redactText(`ws_protocol error: ${headerErr}`, secrets)],
      metrics: { url: safeUrl, durationMs: Date.now() - started, messagesSent: 0, messagesReceived: 0, pongsSent: 0 }
    };
  }

  const headers = mergeHeaders(isObj(input.headers) ? input.headers : undefined, ctx.headers);
  const timeoutMs = posInt(input.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxMsgBytes = posInt(input.maxMessageBytes, DEFAULT_WS_MAX_BYTES);
  const steps = Array.isArray(input.steps) ? input.steps : [];

  const failures: string[] = [];
  const diff: Record<string, unknown> = {};
  const stepDiffs: Array<Record<string, unknown>> = [];
  const receivedTexts: string[] = [];
  let messagesSent = 0, messagesReceived = 0;
  let reportedFatal = false;
  let session: WsSession | null = null;

  try {
    session = await connectWsClient(url, headers, timeoutMs, maxMsgBytes, secrets);
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!isObj(step)) { failures.push(`step[${i}]: invalid step object`); break; }
      if (step.action === "send") {
        if (step.json !== undefined) addJsonSecrets(secrets, step.json);
        session.sendText(step.text !== undefined ? String(step.text) : step.json !== undefined ? JSON.stringify(step.json) : "");
        messagesSent++;
      } else if (step.action === "expect") {
        let msg: WsMsg;
        try { msg = await session.nextMessage(posInt(step.timeoutMs, timeoutMs)); } catch (err: unknown) {
          if (session.getFatalError()) reportedFatal = true;
          failures.push(redactText(`step[${i}] expect failed: ${errorMessage(err)}`, secrets));
          break;
        }
        messagesReceived++;
        receivedTexts.push(msg.text);
        const parsed = tryJson(msg.text);
        if (parsed.ok) addJsonSecrets(secrets, parsed.value);
        const sDiff: Record<string, unknown> = {};
        checkPayload(`step[${i}]`, msg.text, parsed.ok, parsed.value, {
          textExact: step.textExact, textContains: step.textContains,
          jsonSchema: step.jsonSchema, jsonSubset: step.jsonSubset, jsonPaths: step.jsonPaths
        }, failures, sDiff, secrets);
        if (Object.keys(sDiff).length) stepDiffs.push({ step: i, ...sDiff });
      } else if (step.action === "close") {
        await session.close(typeof step.code === "number" ? step.code : 1000, posInt(step.timeoutMs, Math.min(timeoutMs, 2000)));
      } else {
        failures.push(redactText(`step[${i}]: unsupported ws_protocol action ${JSON.stringify(step.action)}`, secrets));
        break;
      }
    }
    if (expected.closeCode !== undefined && session.getCloseCode() === undefined && !session.getFatalError()) {
      await session.close(1000, Math.min(timeoutMs, 1500));
    }
    const fatal = session.getFatalError();
    if (fatal && !reportedFatal) {
      failures.push(redactText(`ws_protocol error: ${errorMessage(fatal)}`, secrets));
    }
    const observedCode = session.getCloseCode();
    if (expected.closeCode !== undefined && observedCode !== expected.closeCode) {
      failures.push(`closeCode expected ${expected.closeCode}, got ${observedCode ?? "none"}`);
      diff.closeCode = { expected: expected.closeCode, actual: observedCode };
    }
  } catch (err: unknown) {
    failures.push(redactText(`ws_protocol error: ${errorMessage(err)}`, secrets));
  } finally {
    session?.destroy();
  }

  const durationMs = Date.now() - started;
  if (typeof expected.maxDurationMs === "number" && durationMs > expected.maxDurationMs) {
    failures.push(`ws duration ${durationMs}ms > maxDurationMs ${expected.maxDurationMs}ms`);
  }
  if (stepDiffs.length) diff.steps = stepDiffs;
  const seed = receivedTexts.length ? redactText(receivedTexts.join("\n"), secrets) : "";
  const candidateOutputHash = seed ? crypto.createHash("sha256").update(seed, "utf8").digest("hex") : undefined;
  const finalCloseCode = session?.getCloseCode();

  return {
    status: failures.length ? "fail" : "pass",
    score: failures.length ? 0 : 1,
    failures: failures.map((f) => redactText(f, secrets)),
    ...(Object.keys(diff).length ? { diff: redactDeep(diff, secrets) as Record<string, unknown> } : {}),
    metrics: {
      url: redactText(url.toString(), secrets), durationMs, messagesSent, messagesReceived,
      pongsSent: session?.getPongsSent() ?? 0,
      ...(finalCloseCode !== undefined ? { closeCode: finalCloseCode } : {}),
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    }
  };
}

/** Unified oracle dispatcher for http_stream and ws_protocol invariants. */
export async function verifyInvariant(
  invariant: Invariant, ctx: OracleContext, deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  const kind = invariant.type as string;
  if (kind === "http_stream") return verifyHttpStream(invariant, ctx, deps);
  if (kind === "ws_protocol") return verifyWsProtocol(invariant, ctx, deps);
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported stream invariant type: ${kind}`);
}
