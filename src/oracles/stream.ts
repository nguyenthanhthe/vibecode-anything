import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { diffJsonSubset, normalizeText } from "../core/diff.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { safeFetchResponse, type SafeFetchResponseResult } from "../core/http-client.js";
import { createPinnedDnsLookup, validateHttpUrlNoSsrf } from "../core/net-security.js";
import { queryJsonPath, validateJsonSchema } from "../core/schema.js";
import {
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  collectHeaderSecrets,
  collectJsonSecrets,
  collectSecretValue,
  collectUrlSecrets,
  defineOwnProp,
  interpolateRuntimeVars,
  isForbiddenObjectKey,
  isPlainObjectSafe,
  isRecordSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  resolveSafeTargetUrl,
  safeCompileRegex,
  sanitizeSingleLine
} from "../core/security.js";
import { redactRuntimeVars } from "../core/target-map.js";
import { mergeHeaders } from "../ingestors/trace.js";
import type {
  Invariant,
  JsonPathAssertion,
  JsonSchema,
  NormalizeMode,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_EVENTS = 1000;
const DEFAULT_WS_MAX_BYTES = 2 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES = 64 * 1024;
const MAX_NDJSON_STORED_ERRORS = 100;
export const MAX_WS_FRAGMENTS = 4096;
const MAX_WS_QUEUE_LEN = 1024;
export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
export const WS_OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa } as const;
export const VALID_WS_OPCODES: ReadonlySet<number> = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa]);
const WIRE_FORBIDDEN_WS_CLOSE_CODES: ReadonlySet<number> = new Set([1004, 1005, 1006, 1015]);
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const RESERVED_WS_HDRS = new Set(["host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version"]);
const STREAM_SECRET_OPTS = {} as const;
const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);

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
  forbidMalformedEvents?: boolean; ignoreEmptyKeepalives?: boolean; terminalEvent?: StreamEventExpectation;
  orderedEvents?: StreamEventExpectation[];
  normalize?: NormalizeMode[];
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
export interface WsProtocolExpected { closeCode?: number; maxDurationMs?: number; normalize?: NormalizeMode[]; }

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

const isObj = isRecordSafe;
const posInt = (v: unknown, fb: number): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fb;
const tryJson = (raw: string): { ok: boolean; value: unknown } => {
  if (!raw.trim()) return { ok: false, value: undefined };
  try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false, value: undefined }; }
};
const isSensKey = (k: string): boolean => isSensitiveHeaderName(k) || isSensitiveKeyName(k);
const isSensPath = (p: string): boolean => {
  const leaf = p.replace(/\[[^\]]*\]/g, "").split(".").pop() ?? "";
  return isSensitiveKeyName(leaf) || isSensitiveKeyName(p);
};

function redactText(text: string, secrets?: ReadonlySet<string>): string {
  const raw = String(text ?? "");
  if (!raw) return "";
  return redactSensitiveText(secrets && secrets.size > 0 ? redactSecretSpans(raw, secrets) : raw);
}

const fmtSafe = (v: unknown, sens = false, secrets?: ReadonlySet<string>): string =>
  sens ? '"[REDACTED]"' : redactText(sanitizeSingleLine(JSON.stringify(redactDeep(v, secrets)) ?? "undefined", 180), secrets);

function redactDeep(val: unknown, secrets?: ReadonlySet<string>): unknown {
  return redactDeepValue(val, {
    maxDepth: 24,
    redactText: (s) => redactText(s, secrets),
    sensitiveKeyMode: "value",
    sensitivePathAware: true
  });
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
    if (STRICT_CONTROL_CHARS_RE.test(rawK) || !k || !HTTP_HEADER_NAME_RE.test(k) || STRICT_CONTROL_CHARS_RE.test(v)) {
      return `Invalid ${kind} header: ${redactText(rawK, secrets)}`;
    }
  }
  return null;
}

function buildUrl(base: string, reqPath: string, query: Record<string, string | number | boolean> | undefined, ws: boolean): URL {
  if (!ws) {
    return resolveSafeTargetUrl(reqPath || "/", base, { query });
  }
  const normBase = base.trim().replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  return resolveSafeTargetUrl(reqPath || "/", normBase, {
    allowWs: true,
    defaultProtocol: "ws",
    normalizeWsProtocol: true,
    query
  });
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

function normalizeJsonLeaves(
  value: unknown,
  modes: readonly NormalizeMode[],
  depth = 0,
  seen = new WeakSet<object>()
): unknown {
  if (modes.length === 0) return value;
  if (typeof value === "string") {
    return normalizeText(value, modes);
  }
  if (value === null || typeof value !== "object" || depth >= MAX_RUNTIME_DEPTH || seen.has(value)) {
    return value;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeJsonLeaves(item, modes, depth + 1, seen));
    }
    if (!isPlainObjectSafe(value)) return value;
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      defineOwnProp(out, key, normalizeJsonLeaves(desc.value, modes, depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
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
  secrets?: ReadonlySet<string>,
  normModes: readonly NormalizeMode[] = []
): void {
  const normText = normModes.length > 0 ? normalizeText(text, normModes) : text;
  if (rule.textExact !== undefined) {
    const normExpectedExact = normModes.length > 0 ? normalizeText(rule.textExact, normModes) : rule.textExact;
    if (normText !== normExpectedExact) {
      failures.push(redactText(`${prefix}: exact text mismatch (expected ${fmtSafe(normExpectedExact, false, secrets)}, got ${fmtSafe(normText, false, secrets)})`, secrets));
      diffs.textExact = redactDeep({ expected: normExpectedExact, actual: normText }, secrets);
    }
  }
  if (rule.textContains !== undefined) {
    const normExpectedContains = normModes.length > 0 ? normalizeText(rule.textContains, normModes) : rule.textContains;
    if (!normText.includes(normExpectedContains)) {
      failures.push(redactText(`${prefix}: text missing ${fmtSafe(normExpectedContains, false, secrets)}`, secrets));
      diffs.textContains = redactDeep({ expected: normExpectedContains, actual: sanitizeSingleLine(normText, 180) }, secrets);
    }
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
      const normExpectedSubset = normModes.length > 0 ? normalizeJsonLeaves(rule.jsonSubset, normModes) : rule.jsonSubset;
      const normActualJson = normModes.length > 0 ? normalizeJsonLeaves(json, normModes) : json;
      const sub = diffJsonSubset(normExpectedSubset, normActualJson, "$");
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
    const q = queryJsonPath(hasJson ? json : null, a.path);
    if (q.blocked) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: blocked prototype key`, secrets));
      pathDiffs.push({ path: a.path, error: "blocked prototype key" });
      continue;
    }
    if (!hasJson) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: payload is not valid JSON`, secrets));
      pathDiffs.push(redactDeep({ path: a.path, expected: sens ? "[REDACTED]" : a.equals, actual: undefined }, secrets) as Record<string, unknown>);
      continue;
    }
    if (!q.found) {
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: not found`, secrets));
      pathDiffs.push(redactDeep({ path: a.path, expected: sens ? "[REDACTED]" : a.equals, actual: undefined }, secrets) as Record<string, unknown>);
      continue;
    }
    let ok = true;
    const hasEq = Object.prototype.hasOwnProperty.call(a, "equals");
    if (hasEq) {
      const normActualVal = normModes.length > 0 ? normalizeJsonLeaves(q.value, normModes) : q.value;
      const normExpectedVal = normModes.length > 0 ? normalizeJsonLeaves(a.equals, normModes) : a.equals;
      ok = JSON.stringify(normActualVal) === JSON.stringify(normExpectedVal);
    } else if (Object.prototype.hasOwnProperty.call(a, "matches")) {
      if (typeof a.matches !== "string") {
        failures.push(redactText(`${prefix}.jsonPath ${a.path}: invalid regex pattern`, secrets));
        pathDiffs.push(redactDeep({ path: a.path, expected: a.matches, actual: q.value, error: "invalid regex pattern" }, secrets) as Record<string, unknown>);
        continue;
      }
      const actualStr = normModes.length > 0 && typeof q.value === "string" ? normalizeText(q.value, normModes) : String(q.value);
      const re = safeCompileRegex(a.matches, 512);
      if (!re) {
        const msg = "invalid or unsafe regex";
        failures.push(redactText(`${prefix}.jsonPath ${a.path}: invalid regex: ${msg}`, secrets));
        pathDiffs.push(redactDeep({ path: a.path, expected: a.matches, actual: q.value, error: msg }, secrets) as Record<string, unknown>);
        continue;
      }
      ok = re.test(actualStr);
    }
    if (!ok) {
      const exp = hasEq ? a.equals : a.matches;
      failures.push(redactText(`${prefix}.jsonPath ${a.path}: expected ${fmtSafe(exp, sens, secrets)}, got ${fmtSafe(q.value, sens, secrets)}`, secrets));
      pathDiffs.push(redactDeep({ path: a.path, expected: exp, actual: q.value }, secrets) as Record<string, unknown>);
    }
  }
  if (pathDiffs.length) diffs.jsonPaths = pathDiffs;
}

function createSseRawParser(
  maxEvents = Number.POSITIVE_INFINITY,
  options: { ignoreEmptyKeepalives?: boolean } = {}
): { feed(chunk: string): boolean; finish(): SseEvent[] } {
  const ignoreEmptyKeepalives = options.ignoreEmptyKeepalives === true;
  const events: SseEvent[] = [];
  let bom = false, pendingCr = false, lineBuf = "", hasData = false, hasEvent = false;
  let eventName: string | undefined, eventId: string | undefined, eventRetry: number | undefined;
  let dataLines: string[] = [];

  const flush = (truncated: boolean): void => {
    if (hasData || (truncated && hasEvent)) {
      const data = dataLines.join("\n");
      if (!(ignoreEmptyKeepalives && !truncated && !hasEvent && data === "")) {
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

function createUnifiedStreamParser(
  format: "sse" | "ndjson",
  cap: number,
  maxErrors: number,
  ignoreEmptyKeepalives = false
): StreamParser {
  if (format === "sse") {
    const sse = createSseRawParser(cap, { ignoreEmptyKeepalives });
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
      const prefix = sample.slice(firstNonWs, Math.min(lineEnd, firstNonWs + 16));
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
  secrets: ReadonlySet<string>,
  normModes: readonly NormalizeMode[] = []
): void {
  if (rule.event !== undefined && actual.event !== rule.event) {
    failures.push(redactText(`${prefix}.event: expected ${JSON.stringify(rule.event)}, got ${JSON.stringify(actual.event)}`, secrets));
    diffs.event = redactDeep({ expected: rule.event, actual: actual.event }, secrets);
  }
  checkPayload(prefix, actual.data, actual.hasJson, actual.json, {
    textExact: rule.dataExact, textContains: rule.dataContains,
    jsonSchema: rule.jsonSchema, jsonSubset: rule.jsonSubset, jsonPaths: rule.jsonPaths
  }, failures, diffs, secrets, normModes);
}

const MAX_RUNTIME_DEPTH = 32;

function hasRuntimeVars(ctx: OracleContext): ctx is OracleContext & { vars: Record<string, string> } {
  return Boolean(ctx.vars && typeof ctx.vars === "object" && Object.keys(ctx.vars).length > 0);
}

/** In-memory copy of a stream/ws invariant with `{{vars.*}}` resolved in path, query, headers, body and ws send steps. */
function withRuntimeVars(invariant: Invariant, vars: Record<string, string>): Invariant {
  const input = (invariant.input || {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...input };
  if (typeof input.path === "string") next.path = interpolateRuntimeVars(input.path, vars, { encode: true });
  if (isObj(input.query)) next.query = interpolateRuntimeVars(input.query, vars);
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

function scrubRuntimeDeep(value: unknown, vars: Record<string, string>): unknown {
  return redactDeepValue(value, {
    maxDepth: MAX_RUNTIME_DEPTH,
    redactText: (s) => redactRuntimeVars(s, vars),
    preserveKeys: PRESERVE_HASH_KEYS
  });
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
  collectUrlSecrets(secrets, ctx.target, STREAM_SECRET_OPTS);
  if (typeof input.path === "string") collectUrlSecrets(secrets, input.path, STREAM_SECRET_OPTS);
  if (isObj(input.query)) {
    for (const [qk, qv] of Object.entries(input.query)) {
      if (qv !== undefined && qv !== null && (isSensitiveQueryParamName(qk) || isSensitiveKeyName(qk))) collectSecretValue(secrets, String(qv), STREAM_SECRET_OPTS);
    }
  }
  collectHeaderSecrets(secrets, isObj(input.headers) ? input.headers : undefined, STREAM_SECRET_OPTS);
  collectHeaderSecrets(secrets, ctx.headers, STREAM_SECRET_OPTS);
  collectJsonSecrets(secrets, input.body, { maxDepth: 24, ...STREAM_SECRET_OPTS });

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
  collectUrlSecrets(secrets, url, STREAM_SECRET_OPTS);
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
  let fetchResult: SafeFetchResponseResult | null = null;
  let format: "sse" | "ndjson" | null = null;
  let parser: StreamParser | null = null;
  let sniffBuf = "";
  let sniffHasNonWs = false;

  const abortEarly = async (): Promise<void> => {
    ctrl.abort();
    if (reader) await reader.cancel().catch(() => {});
  };

  try {
    fetchResult = await safeFetchResponse(url, {
      method,
      headers,
      body: input.body,
      timeoutMs: timeoutMs + 50,
      redirectPolicy: "same-origin",
      signal: ctrl.signal
    });
    const res = fetchResult.response;
    status = res.status;
    for (const [k, v] of Object.entries(fetchResult.headers)) {
      const lk = k.toLowerCase();
      resHeaders[lk] = v;
      if (isSensKey(lk) || redactSensitiveText(v) !== v) collectSecretValue(secrets, v, STREAM_SECRET_OPTS);
    }
    const ignoreKeepalives = expected.ignoreEmptyKeepalives === true;
    const ct = resHeaders["content-type"] || "";
    if (input.format === "sse" || input.format === "ndjson") format = input.format;
    else if (ct.toLowerCase().includes("text/event-stream")) format = "sse";
    else if (/ndjson|jsonl|json-seq/i.test(ct)) format = "ndjson";
    if (format) parser = createUnifiedStreamParser(format, capEvents, maxErrors, ignoreKeepalives);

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
          if (!sniffHasNonWs) {
            const firstChar = /[^\s\uFEFF]/.exec(text);
            if (!firstChar) continue;
            sniffHasNonWs = true;
            sniffBuf = text.slice(firstChar.index);
          } else {
            sniffBuf += text;
          }
          if (!/[\r\n]/.test(sniffBuf) && sniffBuf.length < 32) continue;
          format = resolveFormat(input.format, ct, sniffBuf);
          parser = createUnifiedStreamParser(format, capEvents, maxErrors, ignoreKeepalives);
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
          parser = createUnifiedStreamParser(format, capEvents, maxErrors, ignoreKeepalives);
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
    fetchResult?.cleanup();
  }

  const durationMs = Date.now() - started;
  const resolvedFmt = format ?? resolveFormat(input.format, resHeaders["content-type"] || "", sniffBuf);
  const parsed = parser ? parser.finish() : { items: [], errors: [], malformedCount: 0, truncatedCount: 0 };
  const items = parsed.items;
  for (const item of items) if (item.hasJson) collectJsonSecrets(secrets, item.json, { maxDepth: 24, ...STREAM_SECRET_OPTS });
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
  const normModes = Array.isArray(expected.normalize) ? expected.normalize : [];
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
      matchStreamEvent(`event[${i}]`, items[i], rule, failures, evDiff, secrets, normModes);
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
      matchStreamEvent("terminalEvent", last, expected.terminalEvent, tf, td, secrets, normModes);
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

/** Normalizes a WebSocket close code to a wire-valid RFC 6455 §7.4.1 status code. */
export function normalizeWireCloseCode(code: unknown): number {
  if (
    typeof code !== "number" ||
    !Number.isInteger(code) ||
    code < 1000 ||
    code > 4999 ||
    WIRE_FORBIDDEN_WS_CLOSE_CODES.has(code) ||
    (code >= 1016 && code <= 2999)
  ) {
    return 1000;
  }
  return code;
}

/** Decodes a UTF-8 WebSocket TEXT payload strictly per RFC 6455 §5.6/§8.1. */
export function decodeWsTextUtf8(payload: Buffer): string {
  return UTF8_FATAL_DECODER.decode(payload);
}

/** Encodes an RFC 6455 WebSocket frame (masked when a 4-byte `maskKey` is supplied). */
export function encodeWsFrame(
  fin: boolean,
  opcode: number,
  payload: Buffer | string = Buffer.alloc(0),
  maskKey?: Buffer
): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const len = data.length;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = maskKey ? 0x80 : 0x00;
  let hdr: Buffer;
  if (len < 126) {
    hdr = Buffer.from([b0, maskBit | len]);
  } else if (len <= 0xffff) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = maskBit | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = maskBit | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!maskKey) return Buffer.concat([hdr, data]);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ maskKey[i & 3];
  return Buffer.concat([hdr, maskKey, masked]);
}

/** Encodes a masked RFC 6455 client-to-server WebSocket frame. */
export function encodeWsClientFrame(opcode: number, payload: Buffer | string = Buffer.alloc(0), maskKey?: Buffer): Buffer {
  const mask = maskKey && maskKey.length === 4 ? maskKey : crypto.randomBytes(4);
  return encodeWsFrame(true, opcode, payload, mask);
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
    if (!name || isForbiddenObjectKey(name)) continue;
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
    const port = url.port ? Number(url.port) : isTls ? 443 : 80;
    const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    const reqTarget = `${url.pathname || "/"}${url.search}`;
    if (STRICT_CONTROL_CHARS_RE.test(reqTarget) || /\s/.test(reqTarget) || STRICT_CONTROL_CHARS_RE.test(hostHeader) || /\s/.test(hostHeader)) {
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
      if (STRICT_CONTROL_CHARS_RE.test(rawK) || !k || !HTTP_HEADER_NAME_RE.test(k) || STRICT_CONTROL_CHARS_RE.test(v)) {
        reject(new Error(`Invalid WebSocket header: ${redactText(rawK, secrets)}`));
        return;
      }
      if (RESERVED_WS_HDRS.has(k.toLowerCase())) continue;
      reqLines.push(`${k}: ${v}`);
    }
    const handshakeReq = `${reqLines.join("\r\n")}\r\n\r\n`;
    let validatedUrl: URL;
    try {
      validatedUrl = validateHttpUrlNoSsrf(url.toString(), { allowWs: true, label: "WebSocket URL" });
    } catch (err: unknown) {
      reject(err instanceof Error ? err : new Error(errorMessage(err)));
      return;
    }
    const pinnedLookup = createPinnedDnsLookup({ mode: "block-metadata" });
    const connectHost = validatedUrl.hostname.startsWith("[") && validatedUrl.hostname.endsWith("]")
      ? validatedUrl.hostname.slice(1, -1)
      : validatedUrl.hostname;
    const socket: net.Socket = isTls
      ? tls.connect({ host: connectHost, port, lookup: pinnedLookup, servername: net.isIP(connectHost) ? undefined : connectHost })
      : net.connect({ host: connectHost, port, lookup: pinnedLookup });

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
          if (f.fin) {
            let text: string;
            if (f.opcode === WS_OP.TEXT) {
              try { text = decodeWsTextUtf8(f.payload); } catch { fail(new Error("WebSocket protocol error: invalid UTF-8 in TEXT frame")); return; }
            } else {
              text = f.payload.toString("utf8");
            }
            deliver({ opcode: f.opcode, text, bytes: f.payload.length });
          } else { fragOp = f.opcode; fragChunks = f.payload.length ? [f.payload] : []; fragBytes = f.payload.length; fragCount = 1; }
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
            let text: string;
            if (op === WS_OP.TEXT) {
              try { text = decodeWsTextUtf8(full); } catch { fail(new Error("WebSocket protocol error: invalid UTF-8 in TEXT frame")); return; }
            } else {
              text = full.toString("utf8");
            }
            deliver({ opcode: op, text, bytes: full.length });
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
          p.writeUInt16BE(normalizeWireCloseCode(code), 0);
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
  collectUrlSecrets(secrets, ctx.target, STREAM_SECRET_OPTS);
  if (typeof input.path === "string") collectUrlSecrets(secrets, input.path, STREAM_SECRET_OPTS);
  if (isObj(input.query)) {
    for (const [qk, qv] of Object.entries(input.query)) {
      if (qv !== undefined && qv !== null && (isSensitiveQueryParamName(qk) || isSensitiveKeyName(qk))) collectSecretValue(secrets, String(qv), STREAM_SECRET_OPTS);
    }
  }
  collectHeaderSecrets(secrets, isObj(input.headers) ? input.headers : undefined, STREAM_SECRET_OPTS);
  collectHeaderSecrets(secrets, ctx.headers, STREAM_SECRET_OPTS);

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
  collectUrlSecrets(secrets, url.toString(), STREAM_SECRET_OPTS);
  try {
    url = validateHttpUrlNoSsrf(url.toString(), { allowWs: true, label: "WebSocket URL" });
  } catch (err: unknown) {
    return {
      status: "fail", score: 0,
      failures: [redactText(`invalid WebSocket URL: ${errorMessage(err)}`, secrets)],
      metrics: { url: redactText(url.toString(), secrets), durationMs: Date.now() - started, messagesSent: 0, messagesReceived: 0, pongsSent: 0 }
    };
  }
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

  const normModes = Array.isArray(expected.normalize) ? expected.normalize : [];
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
        if (step.json !== undefined) collectJsonSecrets(secrets, step.json, { maxDepth: 24, ...STREAM_SECRET_OPTS });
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
        if (parsed.ok) collectJsonSecrets(secrets, parsed.value, { maxDepth: 24, ...STREAM_SECRET_OPTS });
        const sDiff: Record<string, unknown> = {};
        checkPayload(`step[${i}]`, msg.text, parsed.ok, parsed.value, {
          textExact: step.textExact, textContains: step.textContains,
          jsonSchema: step.jsonSchema, jsonSubset: step.jsonSubset, jsonPaths: step.jsonPaths
        }, failures, sDiff, secrets, normModes);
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
