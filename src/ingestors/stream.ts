/**
 * Zero-dependency Live Streaming (SSE / NDJSON) & WebSocket (RFC 6455) ingestor.
 *
 * Probes live `http://`, `https://`, `ws://`, and `wss://` reference endpoints using
 * Node.js built-ins only (`node:http`/`fetch`, `node:net`, `node:tls`, `node:crypto`),
 * enforces strict SSRF, prototype-pollution, bounded-stream, and secret/vault redaction
 * invariants, and synthesizes live-verified holdouts.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { allocateUniqueId, safeFetchResponse, slugifyId, type SafeFetchResponseResult } from "../core/http-client.js";
import {
  createPinnedDnsLookup,
  isNonCanonicalNumericIpv4Host,
  validateHttpUrlNoSsrf
} from "../core/net-security.js";
import {
  HEADER_VALUE_UNSAFE_RE,
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  collectHeaderSecrets,
  collectJsonSecrets,
  collectSecretValue,
  collectUrlSecrets,
  defineOwnProp,
  interpolateRuntimeVars,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  resolveSafeTargetUrl
} from "../core/security.js";
import { redactRuntimeVars, validateRuntimeVarsObject } from "../core/target-map.js";
import type {
  ApiEndpointOption,
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  JsonSchema,
  WebFlowOption
} from "../core/types.js";
import {
  MAX_WS_FRAGMENTS,
  WS_GUID,
  WS_OP,
  decodeWsFrames,
  decodeWsTextUtf8,
  encodeWsClientFrame,
  normalizeWireCloseCode,
  verifyHttpStream,
  verifyWsProtocol,
  type DecodeWsFramesResult,
  type StreamEventExpectation,
  type WsProtocolStep
} from "../oracles/stream.js";
import { mergeHeaders, redactHeaders } from "./trace.js";

export const DEFAULT_STREAM_TIMEOUT_MS = 4000;
export const DEFAULT_STREAM_MAX_EVENTS = 20;
export const DEFAULT_STREAM_MAX_BYTES = 1024 * 1024;
export const DEFAULT_WS_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

const MAX_HANDSHAKE_BYTES = 64 * 1024;
const MAX_WS_QUEUE_LEN = 1024;
const MAX_PROBE_DEPTH = 24;
const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_KEYS = 200;
const MAX_PROBES = 25;
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;
const VALID_STREAM_FORMATS: ReadonlySet<string> = new Set(["sse", "ndjson", "auto"]);
const VALID_WS_STEP_ACTIONS: ReadonlySet<string> = new Set(["send", "expect", "close"]);
const STREAM_SECRET_OPTS = {} as const;
const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);

export interface ParsedStreamProbeSpec {
  kind: "http_stream" | "ws_protocol";
  id?: string;
  method?: string;
  path?: string;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: unknown;
  format?: "sse" | "ndjson" | "auto";
  steps?: WsProtocolStep[];
  maxEvents?: number;
  maxBytes?: number;
  timeoutMs?: number;
  expected?: InvariantExpected;
  slug: string;
}

interface StreamCollectedEvent {
  event: string;
  data: string;
  hasJson: boolean;
  json: unknown;
}

interface HttpStreamProbeObservation {
  status: number;
  headers: Record<string, string>;
  format: "sse" | "ndjson";
  events: StreamCollectedEvent[];
  malformedCount: number;
  hitMaxBytes: boolean;
  hitMaxEvents: boolean;
  timedOut: boolean;
  sawTrailingIncomplete: boolean;
  bytes: number;
}

interface WsProbeMessage {
  opcode: number;
  text: string;
  bytes: number;
}

interface WsProbeSession {
  sendText(text: string): void;
  nextMessage(timeoutMs: number): Promise<WsProbeMessage>;
  close(code: number, timeoutMs: number): Promise<number | undefined>;
  getCloseCode(): number | undefined;
  getFatalError(): Error | null;
  destroy(): void;
}

function isWebFlowOption(v: unknown): v is WebFlowOption {
  return isPlainObjectSafe(v);
}

function slugify(parts: readonly string[]): string {
  const joined = parts
    .filter((p) => typeof p === "string" && p.length > 0)
    .map((p) => slugifyId(p))
    .filter((p) => p.length > 0)
    .join("-")
    .slice(0, 72);
  return joined || "stream";
}

function scrubText(text: string, vars: Record<string, string>, secrets: ReadonlySet<string>): string {
  const raw = String(text ?? "");
  if (!raw) return "";
  const withVars = Object.keys(vars).length > 0 ? redactRuntimeVars(raw, vars) : raw;
  const withSpans = secrets.size > 0 ? redactSecretSpans(withVars, secrets) : withVars;
  return redactSensitiveText(withSpans);
}

function scrubDeep<T>(value: T, vars: Record<string, string>, secrets: ReadonlySet<string>): T {
  return redactDeepValue(value, {
    maxDepth: 24,
    redactText: (s) => scrubText(s, vars, secrets),
    sensitiveKeyMode: "value",
    sensitivePathAware: true,
    preserveKeys: PRESERVE_HASH_KEYS
  }) as T;
}

function assertSafeProbeValue(value: unknown, fieldPath: string, depth = 0, seen = new WeakSet<object>()): void {
  if (depth > MAX_PROBE_DEPTH) {
    throw new VibecodeError("CONFIG_INVALID", `${fieldPath} exceeds maximum nesting depth (${MAX_PROBE_DEPTH}).`);
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", `${fieldPath} must not contain NUL bytes.`);
    }
    return;
  }
  if (seen.has(value)) {
    throw new VibecodeError("CONFIG_INVALID", `${fieldPath} must not contain circular references.`);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new VibecodeError("CONFIG_INVALID", `${fieldPath}[${i}] must not be sparse.`);
        }
        assertSafeProbeValue(value[i], `${fieldPath}[${i}]`, depth + 1, seen);
      }
      return;
    }
    if (!isPlainObjectSafe(value)) {
      throw new VibecodeError("CONFIG_INVALID", `${fieldPath} must be a plain JSON object.`);
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(key)) {
        throw new VibecodeError("CONFIG_INVALID", `${fieldPath} contains forbidden key "${key}".`);
      }
      if (STRICT_CONTROL_CHARS_RE.test(key)) {
        throw new VibecodeError("CONFIG_INVALID", `${fieldPath} key must not contain control characters.`);
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc)) {
        throw new VibecodeError("CONFIG_INVALID", `${fieldPath}.${key} must be a plain data property.`);
      }
      assertSafeProbeValue(desc.value, `${fieldPath}.${key}`, depth + 1, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function assertSafeEnvObject(env: unknown): void {
  if (env === undefined) return;
  if (!isPlainObjectSafe(env)) {
    throw new VibecodeError("CONFIG_INVALID", "Stream options.env must be a plain object.");
  }
  for (const key of Object.getOwnPropertyNames(env)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Stream options.env contains forbidden key "${key}".`);
    }
    if (key.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", "Stream options.env keys must not contain NUL bytes.");
    }
    const desc = Object.getOwnPropertyDescriptor(env, key);
    if (!desc || !("value" in desc)) {
      throw new VibecodeError("CONFIG_INVALID", `Stream options.env.${key} must be a plain data property.`);
    }
    if (desc.value !== undefined && (typeof desc.value !== "string" || desc.value.includes("\0"))) {
      throw new VibecodeError("CONFIG_INVALID", `Stream options.env.${key} must be a string without NUL bytes.`);
    }
  }
}

function validateHeadersObject(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObjectSafe(raw)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} must be a plain object.`);
  }
  const out: Record<string, string> = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `${label} contains forbidden header key "${key}".`);
    }
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !("value" in desc)) {
      throw new VibecodeError("CONFIG_INVALID", `${label}.${key} must be a plain data property.`);
    }
    if (desc.value === undefined || desc.value === null) continue;
    const trimmedKey = key.trim();
    const valStr = String(desc.value);
    if (!trimmedKey || !HTTP_HEADER_NAME_RE.test(trimmedKey) || STRICT_CONTROL_CHARS_RE.test(key) || HEADER_VALUE_UNSAFE_RE.test(valStr)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid HTTP/WebSocket header in ${label}: ${redactSensitiveText(key)}`);
    }
    defineOwnProp(out, trimmedKey, valStr);
  }
  return out;
}

function validateQueryObject(raw: unknown, label: string): Record<string, string | number | boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObjectSafe(raw)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} must be a plain object.`);
  }
  const out: Record<string, string | number | boolean> = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `${label} contains forbidden query key "${key}".`);
    }
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !("value" in desc)) {
      throw new VibecodeError("CONFIG_INVALID", `${label}.${key} must be a plain data property.`);
    }
    const v = desc.value;
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
      throw new VibecodeError("CONFIG_INVALID", `${label}.${key} must be a string, number, or boolean.`);
    }
    if (typeof v === "number" && !Number.isFinite(v)) {
      throw new VibecodeError("CONFIG_INVALID", `${label}.${key} must be a finite number.`);
    }
    if (STRICT_CONTROL_CHARS_RE.test(key) || (typeof v === "string" && STRICT_CONTROL_CHARS_RE.test(v))) {
      throw new VibecodeError("CONFIG_INVALID", `${label} must not contain control characters.`);
    }
    defineOwnProp(out, key, v);
  }
  return out;
}

function extractRawAuthorityHost(trimmedUrl: string): string | null {
  const schemeIdx = trimmedUrl.indexOf("://");
  if (schemeIdx < 0) return null;
  const afterScheme = trimmedUrl.slice(schemeIdx + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  if (!hostPort || hostPort.startsWith("[")) return null;
  const colonIdx = hostPort.indexOf(":");
  return colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
}

function validateStreamUrl(
  rawUrl: string,
  label: string,
  errorCode: "CONTRACT_INVALID" | "CONFIG_INVALID" = "CONTRACT_INVALID"
): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new VibecodeError(errorCode, `${label} must be a non-empty URL.`);
  }
  if (STRICT_CONTROL_CHARS_RE.test(rawUrl)) {
    throw new VibecodeError(errorCode, `${label} must not contain control characters.`);
  }
  const trimmed = rawUrl.trim();
  const rawHost = extractRawAuthorityHost(trimmed);
  if (rawHost !== null && isNonCanonicalNumericIpv4Host(rawHost)) {
    throw new VibecodeError(errorCode, `${label} must not use a non-canonical numeric IPv4 host.`);
  }
  return validateHttpUrlNoSsrf(trimmed, {
    allowWs: true,
    errorCode,
    label
  });
}

function parseJsonObjectSafe(jsonText: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err: unknown) {
    throw new VibecodeError("CONFIG_INVALID", `Invalid JSON in ${label}: ${errorMessage(err)}`);
  }
  if (!isPlainObjectSafe(parsed)) {
    throw new VibecodeError("CONFIG_INVALID", `${label} must be a JSON object.`);
  }
  assertSafeProbeValue(parsed, label);
  return parsed;
}

function parseWsSteps(rawSteps: unknown, label: string): WsProtocolStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new VibecodeError("CONFIG_INVALID", `${label} steps must be a non-empty array.`);
  }
  const steps: WsProtocolStep[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i];
    if (!isPlainObjectSafe(raw)) {
      throw new VibecodeError("CONFIG_INVALID", `${label}.steps[${i}] must be a plain object.`);
    }
    const action = raw.action;
    if (typeof action !== "string" || !VALID_WS_STEP_ACTIONS.has(action)) {
      throw new VibecodeError("CONFIG_INVALID", `${label}.steps[${i}].action must be 'send', 'expect', or 'close'.`);
    }
    const step: WsProtocolStep = { action: action as WsProtocolStep["action"] };
    if (raw.text !== undefined) {
      if (typeof raw.text !== "string") {
        throw new VibecodeError("CONFIG_INVALID", `${label}.steps[${i}].text must be a string.`);
      }
      step.text = raw.text;
    }
    if (raw.json !== undefined) step.json = raw.json;
    if (raw.code !== undefined) {
      if (typeof raw.code !== "number" || !Number.isInteger(raw.code) || raw.code < 1000 || raw.code > 4999) {
        throw new VibecodeError("CONFIG_INVALID", `${label}.steps[${i}].code must be an integer in 1000..4999.`);
      }
      step.code = raw.code;
    }
    if (raw.timeoutMs !== undefined) {
      if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
        throw new VibecodeError("CONFIG_INVALID", `${label}.steps[${i}].timeoutMs must be a positive finite number.`);
      }
      step.timeoutMs = Math.floor(raw.timeoutMs);
    }
    if (typeof raw.textExact === "string") step.textExact = raw.textExact;
    if (typeof raw.textContains === "string") step.textContains = raw.textContains;
    if (isPlainObjectSafe(raw.jsonSchema)) step.jsonSchema = raw.jsonSchema as JsonSchema;
    if (raw.jsonSubset !== undefined) step.jsonSubset = raw.jsonSubset;
    if (Array.isArray(raw.jsonPaths)) step.jsonPaths = raw.jsonPaths as WsProtocolStep["jsonPaths"];
    steps.push(step);
  }
  return steps;
}

function parseProbeObject(raw: Record<string, unknown>): ParsedStreamProbeSpec {
  assertSafeProbeValue(raw, "Stream probe");

  let id: string | undefined;
  if (raw.id !== undefined || raw.name !== undefined) {
    const rawId = raw.id !== undefined ? raw.id : raw.name;
    if (typeof rawId !== "string" || !rawId.trim() || STRICT_CONTROL_CHARS_RE.test(rawId)) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe id must be a non-empty string without control characters.");
    }
    id = rawId.trim();
  }

  let kind: "http_stream" | "ws_protocol";
  if (raw.kind === "ws_protocol" || raw.op === "ws" || raw.op === "ws_protocol") {
    kind = "ws_protocol";
  } else if (raw.kind === "http_stream" || raw.op === "http_stream") {
    kind = "http_stream";
  } else if (raw.kind !== undefined) {
    throw new VibecodeError("CONFIG_INVALID", `Unsupported stream probe kind: ${String(raw.kind)}`);
  } else if (Array.isArray(raw.steps)) {
    kind = "ws_protocol";
  } else {
    kind = "http_stream";
  }

  let method: string | undefined;
  if (raw.method !== undefined) {
    if (typeof raw.method !== "string" || !raw.method.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe method must be a non-empty string.");
    }
    const upper = raw.method.trim().toUpperCase();
    if (!HTTP_METHOD_RE.test(upper)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid HTTP method in stream probe: ${upper}`);
    }
    method = upper;
  }

  let probePath: string | undefined;
  if (raw.path !== undefined || raw.url !== undefined) {
    const rawP = raw.path !== undefined ? raw.path : raw.url;
    if (typeof rawP !== "string" || !rawP.trim() || STRICT_CONTROL_CHARS_RE.test(rawP)) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe path must be a non-empty string without control characters.");
    }
    probePath = rawP.trim();
  }

  const query = validateQueryObject(raw.query, "Stream probe query");
  const headers = validateHeadersObject(raw.headers, "Stream probe headers");

  let format: "sse" | "ndjson" | "auto" | undefined;
  if (raw.format !== undefined) {
    if (typeof raw.format !== "string" || !VALID_STREAM_FORMATS.has(raw.format)) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe format must be 'sse', 'ndjson', or 'auto'.");
    }
    format = raw.format as "sse" | "ndjson" | "auto";
  }

  let maxEvents: number | undefined;
  if (raw.maxEvents !== undefined) {
    if (typeof raw.maxEvents !== "number" || !Number.isFinite(raw.maxEvents) || raw.maxEvents <= 0) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe maxEvents must be a positive finite number.");
    }
    maxEvents = Math.floor(raw.maxEvents);
  }

  let maxBytes: number | undefined;
  if (raw.maxBytes !== undefined) {
    if (typeof raw.maxBytes !== "number" || !Number.isFinite(raw.maxBytes) || raw.maxBytes <= 0) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe maxBytes must be a positive finite number.");
    }
    maxBytes = Math.floor(raw.maxBytes);
  }

  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe timeoutMs must be a positive finite number.");
    }
    timeoutMs = Math.floor(raw.timeoutMs);
  }

  let steps: WsProtocolStep[] | undefined;
  if (raw.steps !== undefined) {
    steps = parseWsSteps(raw.steps, "Stream probe");
  }

  let expected: InvariantExpected | undefined;
  if (raw.expected !== undefined) {
    if (!isPlainObjectSafe(raw.expected)) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe expected must be a plain object.");
    }
    expected = raw.expected as InvariantExpected;
  }

  const slug = slugify([id || "", kind === "ws_protocol" ? "ws" : (method || "get"), probePath || "root"]);

  return {
    kind,
    ...(id ? { id } : {}),
    ...(method ? { method } : {}),
    ...(probePath ? { path: probePath } : {}),
    ...(query ? { query } : {}),
    ...(headers ? { headers } : {}),
    ...(raw.body !== undefined ? { body: raw.body } : {}),
    ...(format ? { format } : {}),
    ...(steps ? { steps } : {}),
    ...(maxEvents !== undefined ? { maxEvents } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(expected ? { expected } : {}),
    slug
  };
}

/** Parse a stream/WebSocket `--probe` entry (JSON object, object spec, `send:`, `ws:`, HTTP path, or WS text). */
export function parseStreamProbeSpec(raw: unknown): ParsedStreamProbeSpec {
  if (typeof raw === "string") {
    if (!raw.trim() || STRICT_CONTROL_CHARS_RE.test(raw)) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe string must be non-empty without control characters.");
    }
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      return parseProbeObject(parseJsonObjectSafe(trimmed, "Stream probe"));
    }
    if (/^(?:file|javascript|data|vbscript|blob|about):/i.test(trimmed)) {
      throw new VibecodeError("CONFIG_INVALID", "Stream probe must not use a disallowed URI scheme.");
    }
    if (/^ws:/i.test(trimmed)) {
      const targetPath = trimmed.slice(3).trim() || "/";
      if (/^(?:file|javascript|data):/i.test(targetPath)) {
        throw new VibecodeError("CONFIG_INVALID", "Invalid WebSocket probe path.");
      }
      return {
        kind: "ws_protocol",
        path: targetPath.startsWith("/") ? targetPath : `/${targetPath}`,
        slug: slugify(["ws", targetPath])
      };
    }
    if (/^send:/i.test(trimmed)) {
      const payload = trimmed.slice(5);
      return {
        kind: "ws_protocol",
        steps: [{ action: "send", text: payload }, { action: "expect" }],
        slug: slugify(["ws-send", payload.slice(0, 32) || "empty"])
      };
    }
    const httpMatch = /^([A-Za-z]+)\s+(\/.*)$/.exec(trimmed);
    if (httpMatch) {
      const method = httpMatch[1].toUpperCase();
      if (!HTTP_METHOD_RE.test(method)) {
        throw new VibecodeError("CONFIG_INVALID", `Invalid HTTP method in probe: ${method}`);
      }
      const reqPath = httpMatch[2].trim();
      return {
        kind: "http_stream",
        method,
        path: reqPath,
        slug: slugify([method, reqPath])
      };
    }
    if (trimmed.startsWith("/")) {
      return {
        kind: "http_stream",
        method: "GET",
        path: trimmed,
        slug: slugify(["get", trimmed])
      };
    }
    if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
      const parsed = validateStreamUrl(trimmed, "Stream probe URL", "CONFIG_INVALID");
      const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
      return {
        kind: isWs ? "ws_protocol" : "http_stream",
        ...(!isWs ? { method: "GET" } : {}),
        path: trimmed,
        slug: slugify([isWs ? "ws" : "get", parsed.pathname || "root"])
      };
    }
    // Plain text message shorthand (sent over WebSocket and reply recorded)
    return {
      kind: "ws_protocol",
      steps: [{ action: "send", text: trimmed }, { action: "expect" }],
      slug: slugify(["ws-msg", trimmed.slice(0, 32)])
    };
  }
  if (isPlainObjectSafe(raw)) {
    return parseProbeObject(raw);
  }
  throw new VibecodeError("CONFIG_INVALID", "Stream probe must be a string or plain JSON object.");
}

function normalizeEndpointToProbe(ep: string | ApiEndpointOption): ParsedStreamProbeSpec | null {
  if (typeof ep === "string") {
    return parseStreamProbeSpec(ep);
  }
  if (!isPlainObjectSafe(ep)) return null;
  assertSafeProbeValue(ep, "Stream endpoint");
  const opt = ep as unknown as ApiEndpointOption;
  const rawObj: Record<string, unknown> = {
    kind: "http_stream",
    ...(opt.id !== undefined ? { id: opt.id } : {}),
    ...(opt.method !== undefined ? { method: opt.method } : { method: "GET" }),
    ...(opt.path !== undefined ? { path: opt.path } : opt.url !== undefined ? { path: opt.url } : {}),
    ...(opt.headers !== undefined ? { headers: opt.headers } : {}),
    ...(opt.query !== undefined ? { query: opt.query } : {}),
    ...(opt.body !== undefined ? { body: opt.body } : {}),
    ...(opt.format !== undefined ? { format: opt.format } : {}),
    ...(opt.maxEvents !== undefined ? { maxEvents: opt.maxEvents } : {}),
    ...(opt.timeoutMs !== undefined ? { timeoutMs: opt.timeoutMs } : {})
  };
  const expected: InvariantExpected = {};
  if (opt.expectedStatus !== undefined) expected.status = opt.expectedStatus;
  if (opt.jsonSchema !== undefined) expected.jsonSchema = opt.jsonSchema;
  if (opt.jsonPaths !== undefined) expected.jsonPaths = opt.jsonPaths;
  if (Object.keys(expected).length > 0) rawObj.expected = expected;
  return parseProbeObject(rawObj);
}

const VAR_TEMPLATE_RE = /\{\{\s*vars\.[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\}/g;

function extractRawPathAndSearch(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx < 0) return trimmed || "/";
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart === -1) return "/";
  const tail = afterScheme.slice(pathStart);
  const hashIdx = tail.indexOf("#");
  const withoutHash = hashIdx >= 0 ? tail.slice(0, hashIdx) : tail;
  if (!withoutHash) return "/";
  return withoutHash.startsWith("?") ? `/${withoutHash}` : withoutHash;
}

function createVarTokenProtector(): {
  protect(text: string): string;
  restore(text: string): string;
  hasToken(text: string): boolean;
} {
  const tokenToRaw = new Map<string, string>();
  const nonce = crypto.randomBytes(4).toString("hex");
  let seq = 0;
  return {
    protect(text: string): string {
      return text.replace(VAR_TEMPLATE_RE, (match) => {
        const tok = `__VCVAR_${nonce}_${seq++}__`;
        tokenToRaw.set(tok, match);
        return tok;
      });
    },
    restore(text: string): string {
      let out = text;
      for (const [tok, raw] of tokenToRaw) {
        if (out.includes(tok)) out = out.split(tok).join(raw);
      }
      return out;
    },
    hasToken(text: string): boolean {
      for (const tok of tokenToRaw.keys()) {
        if (text.includes(tok)) return true;
      }
      return false;
    }
  };
}

function sanitizePathAndQuery(
  rawPathOrUrl: string,
  extraQuery: Record<string, string | number | boolean> | undefined,
  baseUrl: URL,
  isWs: boolean,
  vars: Record<string, string>,
  secrets: Set<string>
): {
  liveUrl: URL;
  safePath: string;
  safeQuery?: Record<string, string | number | boolean>;
  safeRefPath: string;
} {
  // Build live URL with runtime vars interpolated in-memory
  const liveRawPath = Object.keys(vars).length > 0
    ? String(interpolateRuntimeVars(rawPathOrUrl, vars))
    : rawPathOrUrl;
  const liveExtraQuery = extraQuery && Object.keys(vars).length > 0
    ? (interpolateRuntimeVars(extraQuery, vars) as Record<string, string | number | boolean>)
    : extraQuery;

  const normBase = isWs
    ? baseUrl.toString().replace(/^http:/i, "ws:").replace(/^https:/i, "wss:")
    : baseUrl.toString().replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");

  let liveUrl: URL;
  try {
    liveUrl = resolveSafeTargetUrl(liveRawPath || "/", normBase, {
      allowWs: isWs,
      defaultProtocol: isWs ? "ws" : "http",
      normalizeWsProtocol: isWs,
      query: liveExtraQuery
    });
    liveUrl = validateStreamUrl(liveUrl.toString(), isWs ? "WebSocket probe URL" : "Stream probe URL", "CONFIG_INVALID");
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONFIG_INVALID", `Invalid stream probe path: ${redactSensitiveText(errorMessage(err))}`);
  }
  collectUrlSecrets(secrets, liveUrl.toString(), STREAM_SECRET_OPTS);
  // Collect static URL secrets from uninterpolated path without treating raw {{vars.*}} templates as secrets
  collectUrlSecrets(secrets, rawPathOrUrl.replace(VAR_TEMPLATE_RE, "v"), STREAM_SECRET_OPTS);

  // Protect {{vars.*}} placeholders across new URL(...) & scrubText so they survive intact in persisted contract
  const protector = createVarTokenProtector();
  const protectedRawPath = protector.protect(rawPathOrUrl || "/");
  let protectedExtraQuery: Record<string, string | number | boolean> | undefined;
  if (extraQuery) {
    protectedExtraQuery = {};
    for (const [qk, qv] of Object.entries(extraQuery)) {
      defineOwnProp(protectedExtraQuery, qk, typeof qv === "string" ? protector.protect(qv) : qv);
    }
  }

  // Build persisted safePath + safeQuery with sensitive query params and secrets scrubbed
  const safeUrl = resolveSafeTargetUrl(protectedRawPath, baseUrl.toString(), {
    allowWs: true,
    allowCrossOrigin: true,
    query: protectedExtraQuery
  });

  const safeQuery: Record<string, string | number | boolean> = {};
  const safeQueryPairs: Array<[string, string]> = [];
  for (const [rawKey, rawVal] of safeUrl.searchParams.entries()) {
    const key = rawKey.trim();
    if (!key || isForbiddenObjectKey(key)) continue;
    if (isSensitiveQueryParamName(key) || isSensitiveKeyName(key)) {
      if (!protector.hasToken(rawVal)) {
        collectSecretValue(secrets, rawVal, STREAM_SECRET_OPTS);
      }
      continue;
    }
    const cleanVal = protector.restore(scrubText(rawVal, vars, secrets));
    safeQueryPairs.push([rawKey, cleanVal]);
    if (protectedExtraQuery && Object.prototype.hasOwnProperty.call(protectedExtraQuery, rawKey)) {
      const orig = protectedExtraQuery[rawKey];
      defineOwnProp(
        safeQuery,
        rawKey,
        typeof orig === "string" ? protector.restore(scrubText(orig, vars, secrets)) : orig
      );
    } else {
      defineOwnProp(safeQuery, rawKey, cleanVal);
    }
  }

  const safePath = protector.restore(scrubText(safeUrl.pathname || "/", vars, secrets));
  const qs = safeQueryPairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${protector.restore(encodeURIComponent(protector.protect(v)))}`)
    .join("&");
  const safeRefPath = qs ? `${safePath}?${qs}` : safePath;
  return {
    liveUrl,
    safePath,
    ...(Object.keys(safeQuery).length > 0 ? { safeQuery } : {}),
    safeRefPath
  };
}

function synthesizeCleanSchema(value: unknown, depth = 0): JsonSchema | undefined {
  if (depth >= MAX_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    const firstItem = value.length ? synthesizeCleanSchema(value[0], depth + 1) : {};
    return { type: "array", items: firstItem ?? {} };
  }
  if (isPlainObjectSafe(value)) {
    const entries = Object.entries(value).slice(0, MAX_SCHEMA_KEYS);
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of entries) {
      if (isForbiddenObjectKey(k) || isSensitiveKeyName(k) || isSensitiveHeaderName(k)) continue;
      const child = synthesizeCleanSchema(v, depth + 1);
      if (child) {
        defineOwnProp(properties, k, child);
        required.push(k);
      }
    }
    return required.length > 0
      ? { type: "object", required, properties }
      : { type: "object" };
  }
  if (typeof value === "number") return Number.isInteger(value) ? { type: "integer" } : { type: "number" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "string") return { type: "string" };
  return {};
}

function sanitizeJsonForExpectation(
  value: unknown,
  vars: Record<string, string>,
  secrets: ReadonlySet<string>,
  depth = 0
): unknown {
  if (depth >= MAX_SCHEMA_DEPTH) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return scrubText(value, vars, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonForExpectation(item, vars, secrets, depth + 1));
  }
  if (isPlainObjectSafe(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isForbiddenObjectKey(k) || isSensitiveKeyName(k) || isSensitiveHeaderName(k)) continue;
      const cleaned = sanitizeJsonForExpectation(v, vars, secrets, depth + 1);
      if (cleaned !== undefined) defineOwnProp(out, k, cleaned);
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

function buildStreamEventExpectation(
  ev: StreamCollectedEvent,
  format: "sse" | "ndjson",
  vars: Record<string, string>,
  secrets: ReadonlySet<string>
): StreamEventExpectation {
  const rule: StreamEventExpectation = {};
  if (format === "sse" && ev.event) {
    rule.event = scrubText(ev.event, vars, secrets);
  }
  if (ev.hasJson && (isPlainObjectSafe(ev.json) || Array.isArray(ev.json))) {
    const schema = synthesizeCleanSchema(ev.json);
    if (schema) rule.jsonSchema = schema;
    if (isPlainObjectSafe(ev.json)) {
      const subset = sanitizeJsonForExpectation(ev.json, vars, secrets);
      if (isPlainObjectSafe(subset) && Object.keys(subset).length > 0) {
        rule.jsonSubset = subset;
      }
    }
  } else {
    rule.dataExact = scrubText(ev.data, vars, secrets);
  }
  return rule;
}

function isTerminalStreamEvent(ev: StreamCollectedEvent): boolean {
  if (ev.data.trim() === "[DONE]") return true;
  const evName = ev.event.trim().toLowerCase();
  if (evName === "done" || evName === "end" || evName === "complete") return true;
  if (isPlainObjectSafe(ev.json)) {
    if (ev.json.done === true || ev.json.finished === true) return true;
    if (ev.json.type === "done" || ev.json.status === "done") return true;
  }
  return false;
}

function resolveStreamFormat(requested: ParsedStreamProbeSpec["format"], contentType: string, sample: string): "sse" | "ndjson" {
  if (requested === "sse" || requested === "ndjson") return requested;
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("text/event-stream")) return "sse";
  if (/ndjson|jsonl|json-seq/i.test(lowerCt)) return "ndjson";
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

function createIncrementalSseCollector(maxEvents: number): {
  feed(chunk: string): boolean;
  finish(abortedEarly: boolean): { events: StreamCollectedEvent[]; malformedCount: number; sawTrailingIncomplete: boolean };
} {
  const events: StreamCollectedEvent[] = [];
  let bom = false;
  let pendingCr = false;
  let lineBuf = "";
  let hasData = false;
  let hasEvent = false;
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flush = (truncated: boolean): void => {
    if (!truncated && hasData) {
      const data = dataLines.join("\n");
      // Skip bare SSE keepalive frames (`data: \n\n` with no explicit `event:` header).
      if (!hasEvent && data === "") {
        eventName = undefined;
        dataLines = [];
        hasData = false;
        hasEvent = false;
        return;
      }
      let hasJson = false;
      let json: unknown = undefined;
      if (data.trim()) {
        try {
          json = JSON.parse(data);
          hasJson = true;
        } catch {
          // non-JSON SSE data is valid
        }
      }
      events.push({
        event: eventName || "message",
        data,
        hasJson,
        json
      });
    }
    eventName = undefined;
    dataLines = [];
    hasData = false;
    hasEvent = false;
  };

  const handleLine = (line: string): void => {
    if (line === "") {
      flush(false);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let val = colon === -1 ? "" : line.slice(colon + 1);
    if (val.startsWith(" ")) val = val.slice(1);
    if (field === "data") {
      dataLines.push(val);
      hasData = true;
    } else if (field === "event") {
      eventName = val;
      hasEvent = true;
    }
  };

  return {
    feed(rawChunk: string): boolean {
      let chunk = rawChunk;
      if (!bom && chunk.length > 0) {
        bom = true;
        if (chunk.startsWith("\uFEFF")) chunk = chunk.slice(1);
      }
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk.charCodeAt(i);
        if (pendingCr) {
          pendingCr = false;
          if (ch === 10) {
            start = i + 1;
            continue;
          }
        }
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
    finish(abortedEarly: boolean): { events: StreamCollectedEvent[]; malformedCount: number; sawTrailingIncomplete: boolean } {
      let sawTrailingIncomplete = false;
      if (!abortedEarly && events.length < maxEvents) {
        if (lineBuf.length > 0) {
          handleLine(lineBuf);
          lineBuf = "";
        }
        if (hasData || hasEvent) {
          sawTrailingIncomplete = true;
          flush(true);
        }
      } else if (lineBuf.length > 0 || hasData || hasEvent) {
        sawTrailingIncomplete = true;
      }
      return {
        events,
        malformedCount: sawTrailingIncomplete ? 1 : 0,
        sawTrailingIncomplete
      };
    }
  };
}

function createIncrementalNdjsonCollector(maxEvents: number): {
  feed(chunk: string): boolean;
  finish(abortedEarly: boolean): { events: StreamCollectedEvent[]; malformedCount: number; sawTrailingIncomplete: boolean };
} {
  const events: StreamCollectedEvent[] = [];
  let bom = false;
  let lineBuf = "";
  let malformedCount = 0;

  const handleLine = (rawLine: string): void => {
    const trimmed = (rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine).trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      events.push({
        event: "message",
        data: JSON.stringify(parsed),
        hasJson: true,
        json: parsed
      });
    } catch {
      malformedCount++;
    }
  };

  return {
    feed(rawChunk: string): boolean {
      let chunk = rawChunk;
      if (!bom && chunk.length > 0) {
        bom = true;
        if (chunk.startsWith("\uFEFF")) chunk = chunk.slice(1);
      }
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) === 10) {
          handleLine(lineBuf + chunk.slice(start, i));
          lineBuf = "";
          start = i + 1;
          if (events.length >= maxEvents) return true;
        }
      }
      if (start < chunk.length) lineBuf += chunk.slice(start);
      return events.length >= maxEvents;
    },
    finish(abortedEarly: boolean): { events: StreamCollectedEvent[]; malformedCount: number; sawTrailingIncomplete: boolean } {
      let sawTrailingIncomplete = false;
      if (!abortedEarly && events.length < maxEvents && lineBuf.trim().length > 0) {
        const before = events.length;
        const beforeMalformed = malformedCount;
        handleLine(lineBuf);
        if (malformedCount > beforeMalformed && events.length === before) {
          sawTrailingIncomplete = true;
        }
        lineBuf = "";
      } else if (abortedEarly && lineBuf.trim().length > 0) {
        sawTrailingIncomplete = true;
      }
      return { events, malformedCount, sawTrailingIncomplete };
    }
  };
}

export async function probeHttpStreamLive(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: unknown,
  requestedFormat: ParsedStreamProbeSpec["format"],
  timeoutMs: number,
  maxBytes: number,
  maxEvents: number,
  secrets: Set<string>,
  vars: Record<string, string>
): Promise<HttpStreamProbeObservation> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  let status = 0;
  let totalBytes = 0;
  let hitMaxBytes = false;
  let hitMaxEvents = false;
  const resHeaders: Record<string, string> = {};
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let fetchResult: SafeFetchResponseResult | null = null;
  let format: "sse" | "ndjson" | null = null;
  let collector: ReturnType<typeof createIncrementalSseCollector> | null = null;
  let sniffBuf = "";
  let sniffHasNonWs = false;

  const abortEarly = async (): Promise<void> => {
    ctrl.abort();
    if (reader) await reader.cancel().catch(() => {});
  };

  try {
    fetchResult = await safeFetchResponse(url.toString(), {
      method,
      headers,
      body,
      timeoutMs: timeoutMs + 50,
      redirectPolicy: "same-origin",
      signal: ctrl.signal
    });
    const res = fetchResult.response;
    status = res.status;
    for (const [k, v] of Object.entries(fetchResult.headers)) {
      const lk = k.toLowerCase();
      resHeaders[lk] = v;
      if (isSensitiveHeaderName(lk) || isSensitiveKeyName(lk) || redactSensitiveText(v) !== v) {
        collectSecretValue(secrets, v, STREAM_SECRET_OPTS);
      }
    }
    const ct = resHeaders["content-type"] || "";
    if (requestedFormat === "sse" || requestedFormat === "ndjson") format = requestedFormat;
    else if (ct.toLowerCase().includes("text/event-stream")) format = "sse";
    else if (/ndjson|jsonl|json-seq/i.test(ct)) format = "ndjson";

    if (format) {
      collector = format === "sse"
        ? createIncrementalSseCollector(maxEvents)
        : createIncrementalNdjsonCollector(maxEvents);
    }

    if (res.body) {
      reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxBytes) {
          hitMaxBytes = true;
          await abortEarly();
          break;
        }
        const text = decoder.decode(chunk.value, { stream: true });
        if (!collector) {
          if (!sniffHasNonWs && /[^\s\uFEFF]/.test(text)) sniffHasNonWs = true;
          sniffBuf += text;
          if (!sniffHasNonWs) continue;
          if (!/[\r\n]/.test(sniffBuf) && sniffBuf.length < 32) continue;
          format = resolveStreamFormat(requestedFormat, ct, sniffBuf);
          collector = format === "sse"
            ? createIncrementalSseCollector(maxEvents)
            : createIncrementalNdjsonCollector(maxEvents);
          const hit = collector.feed(sniffBuf);
          sniffBuf = "";
          if (hit) {
            hitMaxEvents = true;
            await abortEarly();
            break;
          }
        } else if (collector.feed(text)) {
          hitMaxEvents = true;
          await abortEarly();
          break;
        }
      }
      if (!hitMaxBytes && !hitMaxEvents && !timedOut) {
        const tail = decoder.decode();
        if (!collector) {
          sniffBuf += tail;
          format = resolveStreamFormat(requestedFormat, ct, sniffBuf);
          collector = format === "sse"
            ? createIncrementalSseCollector(maxEvents)
            : createIncrementalNdjsonCollector(maxEvents);
          if (sniffBuf) {
            if (collector.feed(sniffBuf)) hitMaxEvents = true;
          }
        } else if (tail) {
          if (collector.feed(tail)) hitMaxEvents = true;
        }
      }
    }
  } catch (err: unknown) {
    if (!hitMaxBytes && !hitMaxEvents && !timedOut) {
      throw new VibecodeError(
        "EXEC_ERROR",
        `Failed to probe stream ${method} ${scrubText(url.pathname, vars, secrets)}: ${scrubText(errorMessage(err), vars, secrets)}`
      );
    }
  } finally {
    clearTimeout(timer);
    if (reader) {
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    fetchResult?.cleanup();
  }

  const resolvedFmt = format ?? resolveStreamFormat(requestedFormat, resHeaders["content-type"] || "", sniffBuf);
  if (timedOut && (!collector || collector.finish(true).events.length === 0)) {
    throw new VibecodeError(
      "EXEC_TIMEOUT",
      `Stream probe timed out after ${timeoutMs}ms for ${method} ${scrubText(url.pathname, vars, secrets)}`
    );
  }
  const finished = collector
    ? collector.finish(hitMaxBytes || hitMaxEvents || timedOut)
    : { events: [], malformedCount: 0, sawTrailingIncomplete: false };

  for (const ev of finished.events) {
    if (ev.hasJson) collectJsonSecrets(secrets, ev.json, { maxDepth: 24, ...STREAM_SECRET_OPTS });
  }

  return {
    status,
    headers: resHeaders,
    format: resolvedFmt,
    events: finished.events,
    malformedCount: finished.malformedCount,
    hitMaxBytes,
    hitMaxEvents,
    timedOut,
    sawTrailingIncomplete: finished.sawTrailingIncomplete,
    bytes: totalBytes
  };
}

function validateWsHandshakeResponse(headerText: string, expectedAccept: string): string | null {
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

const RESERVED_WS_HEADERS = new Set(["host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version"]);

function connectWsProbeClient(
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  maxMsgBytes: number,
  vars: Record<string, string>,
  secrets: ReadonlySet<string>
): Promise<WsProbeSession> {
  return new Promise((resolve, reject) => {
    const validatedUrl = validateStreamUrl(url.toString(), "WebSocket stream URL", "CONTRACT_INVALID");
    const isTls = validatedUrl.protocol === "wss:";
    const port = validatedUrl.port ? Number(validatedUrl.port) : isTls ? 443 : 80;
    const hostHeader = validatedUrl.port ? `${validatedUrl.hostname}:${validatedUrl.port}` : validatedUrl.hostname;
    const reqTarget = `${validatedUrl.pathname || "/"}${validatedUrl.search}`;
    if (
      STRICT_CONTROL_CHARS_RE.test(reqTarget) ||
      /\s/.test(reqTarget) ||
      STRICT_CONTROL_CHARS_RE.test(hostHeader) ||
      /\s/.test(hostHeader)
    ) {
      reject(new VibecodeError("CONTRACT_INVALID", "Invalid WebSocket request target or host header."));
      return;
    }

    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
    const reqLines = [
      `GET ${reqTarget} HTTP/1.1`,
      `Host: ${hostHeader}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13"
    ];
    for (const [rawK, rawV] of Object.entries(headers)) {
      const k = rawK.trim();
      const v = String(rawV);
      if (STRICT_CONTROL_CHARS_RE.test(rawK) || !k || !HTTP_HEADER_NAME_RE.test(k) || HEADER_VALUE_UNSAFE_RE.test(v)) {
        reject(new VibecodeError("CONFIG_INVALID", `Invalid WebSocket header: ${scrubText(rawK, vars, secrets)}`));
        return;
      }
      if (RESERVED_WS_HEADERS.has(k.toLowerCase())) continue;
      reqLines.push(`${k}: ${v}`);
    }
    const handshakeReq = `${reqLines.join("\r\n")}\r\n\r\n`;

    const pinnedLookup = createPinnedDnsLookup({ mode: "block-metadata" });
    const connectHost =
      validatedUrl.hostname.startsWith("[") && validatedUrl.hostname.endsWith("]")
        ? validatedUrl.hostname.slice(1, -1)
        : validatedUrl.hostname;
    const socket: net.Socket = isTls
      ? tls.connect({
          host: connectHost,
          port,
          lookup: pinnedLookup,
          servername: net.isIP(connectHost) ? undefined : connectHost
        })
      : net.connect({ host: connectHost, port, lookup: pinnedLookup });

    let handshakeDone = false;
    let closeSent = false;
    let closed = false;
    let fragBytes = 0;
    let fragCount = 0;
    let queuedBytes = 0;
    const maxQueueBytes = Math.max(maxMsgBytes * 4, 4 * 1024 * 1024);
    let hsBuf: Buffer = Buffer.alloc(0);
    let rawBuf: Buffer = Buffer.alloc(0);
    let fragOp: number | null = null;
    let fragChunks: Buffer[] = [];
    let closeCode: number | undefined;
    let fatalError: Error | null = null;
    const queue: WsProbeMessage[] = [];
    let msgWaiter: { resolve: (m: WsProbeMessage) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
    const closeWaiters: Array<{ resolve: (c: number | undefined) => void; timer: NodeJS.Timeout }> = [];

    const settleWaiters = (err?: Error): void => {
      if (msgWaiter) {
        const w = msgWaiter;
        msgWaiter = null;
        clearTimeout(w.timer);
        if (err) w.reject(err);
      }
      while (closeWaiters.length > 0) {
        const cw = closeWaiters.pop()!;
        clearTimeout(cw.timer);
        cw.resolve(closeCode);
      }
    };

    const fail = (err: Error): void => {
      if (!fatalError) fatalError = err;
      closed = true;
      clearTimeout(hsTimer);
      hsBuf = Buffer.alloc(0);
      rawBuf = Buffer.alloc(0);
      fragChunks = [];
      if (!handshakeDone) {
        socket.destroy();
        reject(err);
        return;
      }
      settleWaiters(err);
      socket.destroy();
    };

    const deliver = (msg: WsProbeMessage): void => {
      if (msgWaiter) {
        const w = msgWaiter;
        msgWaiter = null;
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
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
      try {
        dec = decodeWsFrames(rawBuf, maxMsgBytes);
      } catch (err: unknown) {
        fail(err instanceof Error ? err : new Error(errorMessage(err)));
        return;
      }
      rawBuf = dec.remainder;
      for (const f of dec.frames) {
        if (f.masked) {
          fail(new Error("WebSocket protocol error: server sent masked frame"));
          return;
        }
        if (f.opcode === WS_OP.PING) {
          if (!closed && socket.writable && !socket.destroyed) {
            socket.write(encodeWsClientFrame(WS_OP.PONG, f.payload));
          }
        } else if (f.opcode === WS_OP.PONG) {
          continue;
        } else if (f.opcode === WS_OP.CLOSE) {
          if (f.payload.length === 1) {
            fail(new Error("WebSocket protocol error: invalid 1-byte close frame"));
            return;
          }
          if (fragOp !== null) {
            fail(new Error("WebSocket stream truncated: unclosed fragmented message before close"));
            return;
          }
          closeCode = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
          if (!closeSent && socket.writable && !socket.destroyed) {
            closeSent = true;
            socket.write(encodeWsClientFrame(WS_OP.CLOSE, f.payload.length >= 2 ? f.payload.subarray(0, 2) : Buffer.alloc(0)));
          }
          closed = true;
          socket.end();
          settleWaiters(new Error(`WebSocket closed (code ${closeCode})`));
          return;
        } else if (f.opcode === WS_OP.TEXT || f.opcode === WS_OP.BIN) {
          if (fragOp !== null) {
            fail(new Error("WebSocket protocol error: overlapping fragmented message"));
            return;
          }
          if (f.fin) {
            let text: string;
            if (f.opcode === WS_OP.TEXT) {
              try {
                text = decodeWsTextUtf8(f.payload);
              } catch {
                fail(new Error("WebSocket protocol error: invalid UTF-8 in TEXT frame"));
                return;
              }
            } else {
              text = f.payload.toString("utf8");
            }
            deliver({ opcode: f.opcode, text, bytes: f.payload.length });
          } else {
            fragOp = f.opcode;
            fragChunks = f.payload.length ? [f.payload] : [];
            fragBytes = f.payload.length;
            fragCount = 1;
          }
        } else if (f.opcode === WS_OP.CONT) {
          if (fragOp === null) {
            fail(new Error("WebSocket protocol error: unexpected continuation frame"));
            return;
          }
          fragCount++;
          if (fragCount > MAX_WS_FRAGMENTS) {
            fail(new Error(`WebSocket fragmented message exceeds max fragment count (${MAX_WS_FRAGMENTS})`));
            return;
          }
          fragBytes += f.payload.length;
          if (fragBytes > maxMsgBytes) {
            fail(new Error(`WebSocket fragmented message exceeds maxMessageBytes (${maxMsgBytes})`));
            return;
          }
          if (f.payload.length) fragChunks.push(f.payload);
          if (f.fin) {
            const full = Buffer.concat(fragChunks);
            const op = fragOp;
            fragOp = null;
            fragChunks = [];
            fragBytes = 0;
            fragCount = 0;
            let text: string;
            if (op === WS_OP.TEXT) {
              try {
                text = decodeWsTextUtf8(full);
              } catch {
                fail(new Error("WebSocket protocol error: invalid UTF-8 in TEXT frame"));
                return;
              }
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

    const session: WsProbeSession = {
      sendText(text: string): void {
        if (fatalError) throw fatalError;
        if (closed || !socket.writable || socket.destroyed) throw new Error("Cannot send on closed WebSocket");
        socket.write(encodeWsClientFrame(WS_OP.TEXT, text));
      },
      nextMessage(stepTimeoutMs: number): Promise<WsProbeMessage> {
        if (queue.length > 0) {
          const next = queue.shift()!;
          queuedBytes = Math.max(0, queuedBytes - next.bytes);
          return Promise.resolve(next);
        }
        if (fatalError) return Promise.reject(fatalError);
        if (closed) return Promise.reject(new Error(`WebSocket closed (code ${closeCode ?? "none"})`));
        return new Promise((resM, rejM) => {
          const t = setTimeout(() => {
            if (msgWaiter?.timer === t) msgWaiter = null;
            rejM(new VibecodeError("EXEC_TIMEOUT", `WebSocket expect timed out after ${stepTimeoutMs}ms`));
          }, stepTimeoutMs);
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

    const hsTimer = setTimeout(
      () => fail(new VibecodeError("EXEC_TIMEOUT", `WebSocket handshake timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
    socket.once(isTls ? "secureConnect" : "connect", () => {
      if (!closed && socket.writable && !socket.destroyed) socket.write(handshakeReq);
    });
    socket.on("data", (chunk: Buffer) => {
      if (handshakeDone) {
        consume(chunk);
        return;
      }
      hsBuf = Buffer.concat([hsBuf, chunk]);
      const end = hsBuf.indexOf("\r\n\r\n");
      if (end === -1) {
        if (hsBuf.length > MAX_HANDSHAKE_BYTES) fail(new Error("WebSocket handshake headers exceed 64 KiB"));
        return;
      }
      clearTimeout(hsTimer);
      if (end > MAX_HANDSHAKE_BYTES) {
        fail(new Error("WebSocket handshake headers exceed 64 KiB"));
        return;
      }
      const errMsg = validateWsHandshakeResponse(hsBuf.subarray(0, end).toString("latin1"), expectedAccept);
      const trailing = Buffer.from(hsBuf.subarray(end + 4));
      hsBuf = Buffer.alloc(0);
      if (errMsg) {
        fail(new Error(errMsg));
        return;
      }
      handshakeDone = true;
      resolve(session);
      if (trailing.length > 0) consume(trailing);
    });
    socket.on("error", (err: Error) => fail(err));
    socket.on("close", () => {
      closed = true;
      clearTimeout(hsTimer);
      if (!handshakeDone) {
        fail(new Error("WebSocket closed before handshake completed"));
        return;
      }
      if (!fatalError) {
        if (rawBuf.length > 0) {
          fatalError = new Error(`WebSocket closed mid-frame (${rawBuf.length} trailing bytes)`);
        } else if (fragOp !== null) {
          fatalError = new Error("WebSocket closed with unclosed fragmented message");
        }
      }
      rawBuf = Buffer.alloc(0);
      fragChunks = [];
      settleWaiters(fatalError ?? new Error(`WebSocket closed (code ${closeCode ?? "none"})`));
    });
  });
}

function buildWsExpectStep(
  msgText: string,
  vars: Record<string, string>,
  secrets: Set<string>,
  seedStep?: WsProtocolStep
): WsProtocolStep {
  const step: WsProtocolStep = { action: "expect" };
  let parsedJson: unknown;
  let hasJson = false;
  if (msgText.trim()) {
    try {
      parsedJson = JSON.parse(msgText);
      hasJson = true;
    } catch {
      // plain text frame
    }
  }
  if (hasJson && (isPlainObjectSafe(parsedJson) || Array.isArray(parsedJson))) {
    collectJsonSecrets(secrets, parsedJson, { maxDepth: 24, ...STREAM_SECRET_OPTS });
    const schema = synthesizeCleanSchema(parsedJson);
    if (schema) step.jsonSchema = schema;
    if (isPlainObjectSafe(parsedJson)) {
      const subset = sanitizeJsonForExpectation(parsedJson, vars, secrets);
      if (isPlainObjectSafe(subset) && Object.keys(subset).length > 0) {
        step.jsonSubset = subset;
      }
    }
  } else {
    step.textExact = scrubText(msgText, vars, secrets);
  }
  if (seedStep) {
    if (typeof seedStep.textExact === "string") step.textExact = scrubText(seedStep.textExact, vars, secrets);
    if (typeof seedStep.textContains === "string") step.textContains = scrubText(seedStep.textContains, vars, secrets);
    if (seedStep.jsonSchema) step.jsonSchema = seedStep.jsonSchema;
    if (seedStep.jsonSubset !== undefined) {
      step.jsonSubset = sanitizeJsonForExpectation(seedStep.jsonSubset, vars, secrets);
    }
    if (Array.isArray(seedStep.jsonPaths)) step.jsonPaths = seedStep.jsonPaths;
  }
  return step;
}

async function probeWsLive(
  url: URL,
  headers: Record<string, string>,
  explicitSteps: WsProtocolStep[] | undefined,
  timeoutMs: number,
  maxMsgBytes: number,
  vars: Record<string, string>,
  secrets: Set<string>
): Promise<{ steps: WsProtocolStep[]; closeCode?: number; frameCount: number }> {
  let session: WsProbeSession | null = null;
  const recordedSteps: WsProtocolStep[] = [];
  let frameCount = 0;

  try {
    session = await connectWsProbeClient(url, headers, timeoutMs, maxMsgBytes, vars, secrets);

    if (explicitSteps && explicitSteps.length > 0) {
      for (let i = 0; i < explicitSteps.length; i++) {
        const s = explicitSteps[i];
        if (s.action === "send") {
          const payloadRaw = s.text !== undefined
            ? String(interpolateRuntimeVars(s.text, vars))
            : s.json !== undefined
              ? JSON.stringify(interpolateRuntimeVars(s.json, vars))
              : "";
          if (s.json !== undefined) collectJsonSecrets(secrets, s.json, { maxDepth: 24, ...STREAM_SECRET_OPTS });
          session.sendText(payloadRaw);
          recordedSteps.push({
            action: "send",
            ...(s.text !== undefined ? { text: scrubText(s.text, vars, secrets) } : {}),
            ...(s.json !== undefined ? { json: scrubDeep(s.json, vars, secrets) } : {})
          });
        } else if (s.action === "expect") {
          const msg = await session.nextMessage(s.timeoutMs ?? timeoutMs);
          frameCount++;
          recordedSteps.push(buildWsExpectStep(msg.text, vars, secrets, s));
        } else if (s.action === "close") {
          const code = s.code ?? 1000;
          await session.close(code, Math.min(timeoutMs, 1500));
          recordedSteps.push({ action: "close", code });
        }
      }
      if (session.getCloseCode() === undefined && !session.getFatalError()) {
        await session.close(1000, Math.min(timeoutMs, 1000));
      }
    } else {
      // Default probe: listen briefly for an initial greeting; if none, send {"type":"ping"}
      let greeting: WsProbeMessage | null = null;
      try {
        greeting = await session.nextMessage(Math.min(timeoutMs, 600));
      } catch (err: unknown) {
        if (!(err instanceof VibecodeError && err.code === "EXEC_TIMEOUT") && session.getCloseCode() === undefined) {
          throw err;
        }
      }
      if (greeting) {
        frameCount++;
        recordedSteps.push(buildWsExpectStep(greeting.text, vars, secrets));
      } else if (session.getCloseCode() === undefined) {
        const pingPayload = { type: "ping" };
        session.sendText(JSON.stringify(pingPayload));
        recordedSteps.push({ action: "send", json: pingPayload });
        try {
          const reply = await session.nextMessage(timeoutMs);
          frameCount++;
          recordedSteps.push(buildWsExpectStep(reply.text, vars, secrets));
        } catch (err: unknown) {
          if (session.getCloseCode() === undefined) {
            throw err;
          }
        }
      }
      if (session.getCloseCode() === undefined && !session.getFatalError()) {
        await session.close(1000, Math.min(timeoutMs, 1200));
      }
      if (!recordedSteps.some((st) => st.action === "close")) {
        recordedSteps.push({ action: "close", code: 1000 });
      }
    }

    const rawCloseCode = session.getCloseCode();
    const closeCode =
      typeof rawCloseCode === "number" && rawCloseCode >= 1000 && rawCloseCode <= 4999 && rawCloseCode !== 1005
        ? rawCloseCode
        : undefined;

    if (frameCount === 0 && closeCode === undefined) {
      throw new VibecodeError(
        "EXEC_TIMEOUT",
        `WebSocket probe at ${scrubText(url.pathname, vars, secrets)} received 0 frames and no close code.`
      );
    }

    return { steps: recordedSteps, closeCode, frameCount };
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError(
      "EXEC_ERROR",
      `WebSocket probe failed for ${scrubText(url.pathname, vars, secrets)}: ${scrubText(errorMessage(err), vars, secrets)}`
    );
  } finally {
    session?.destroy();
  }
}

async function probeNegativeHttpBoundary(
  liveBaseUrl: URL,
  baseSafePath: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<{ path: string; query?: Record<string, string>; status: number } | null> {
  const candidates: Array<{ path: string; query?: Record<string, string> }> = [
    { path: baseSafePath, query: { __vibecode_invalid__: "1" } },
    { path: "/__vibecode_missing_stream__" }
  ];
  for (const cand of candidates) {
    const targetUrl = resolveSafeTargetUrl(cand.path, liveBaseUrl.toString().replace(/^ws:/i, "http:").replace(/^wss:/i, "https:"), {
      query: cand.query
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 1500));
    let fetchRes: SafeFetchResponseResult | null = null;
    try {
      fetchRes = await safeFetchResponse(targetUrl.toString(), {
        method: "GET",
        headers,
        timeoutMs: Math.min(timeoutMs, 1500),
        redirectPolicy: "same-origin",
        signal: ctrl.signal
      });
      const st = fetchRes.response.status;
      const ct = (fetchRes.headers["content-type"] || "").toLowerCase();
      if ((st >= 200 && st < 300) || ct.includes("text/event-stream") || /ndjson|jsonl|json-seq/i.test(ct)) {
        ctrl.abort();
        await fetchRes.response.body?.cancel().catch(() => {});
        continue;
      }
      await fetchRes.response.body?.cancel().catch(() => {});
      if (st === 400 || st === 404 || st === 422) {
        return { path: cand.path, ...(cand.query ? { query: cand.query } : {}), status: st };
      }
    } catch {
      // ignore unreachable negative probe candidate
    } finally {
      clearTimeout(timer);
      fetchRes?.cleanup();
    }
  }
  return null;
}

async function synthesizeVerifiedHttpStreamHoldout(
  inv: Invariant,
  obs: HttpStreamProbeObservation,
  liveTargetBase: string,
  liveHeaders: Record<string, string>,
  vars: Record<string, string>,
  secrets: Set<string>,
  usedIds: Set<string>
): Promise<Invariant | null> {
  if (obs.hitMaxBytes || obs.events.length === 0) return null;
  const last = obs.events[obs.events.length - 1];
  const boundaryExpectation = buildStreamEventExpectation(last, obs.format, vars, secrets);
  const stripSubset = (rule: StreamEventExpectation): StreamEventExpectation => ({
    ...(rule.event ? { event: rule.event } : {}),
    ...(rule.jsonSchema ? { jsonSchema: rule.jsonSchema } : {}),
    ...(rule.dataExact !== undefined ? { dataExact: rule.dataExact } : {})
  });
  const schemaOnlyExpectation = stripSubset(boundaryExpectation);
  const fullOrdered = obs.events
    .slice(0, Math.min(5, obs.events.length))
    .map((ev) => buildStreamEventExpectation(ev, obs.format, vars, secrets));
  const baseExpectedOrdered = Array.isArray(inv.expected.orderedEvents) && inv.expected.orderedEvents.length > 0
    ? inv.expected.orderedEvents
    : fullOrdered;

  const candidateConfigs: Array<{ orderedEvents?: StreamEventExpectation[]; terminalEvent?: StreamEventExpectation }> = [
    {
      ...(inv.expected.terminalEvent
        ? { orderedEvents: baseExpectedOrdered, terminalEvent: boundaryExpectation }
        : !obs.hitMaxEvents && !obs.timedOut
          ? { orderedEvents: baseExpectedOrdered, terminalEvent: boundaryExpectation }
          : { orderedEvents: fullOrdered })
    },
    {
      ...(inv.expected.terminalEvent
        ? { orderedEvents: baseExpectedOrdered.map(stripSubset), terminalEvent: schemaOnlyExpectation }
        : !obs.hitMaxEvents && !obs.timedOut
          ? { orderedEvents: baseExpectedOrdered.map(stripSubset), terminalEvent: schemaOnlyExpectation }
          : { orderedEvents: fullOrdered.map(stripSubset) })
    }
  ];

  for (const cfg of candidateConfigs) {
    const candidate: Invariant = {
      ...inv,
      id: allocateUniqueId(`${inv.id}-holdout`, usedIds),
      holdout: true,
      holdoutHint: "Holdout stream event boundary",
      description: `Holdout stream boundary verifies all ${obs.events.length} event(s) and final event on ${inv.input.path || "/"}`,
      tags: [...new Set([...inv.tags, "holdout"])],
      expected: {
        ...inv.expected,
        minEvents: obs.events.length,
        forbidMalformedEvents: true,
        ...(cfg.orderedEvents && cfg.orderedEvents.length > 0 ? { orderedEvents: cfg.orderedEvents } : {}),
        ...(cfg.terminalEvent ? { terminalEvent: cfg.terminalEvent } : {})
      }
    };
    try {
      const outcome = await verifyHttpStream(candidate, {
        target: liveTargetBase,
        headers: liveHeaders,
        vars
      });
      if (outcome.status === "pass") {
        return candidate;
      }
    } catch {
      // try looser schema-only holdout or skip
    }
  }
  return null;
}

async function synthesizeVerifiedWsHoldout(
  baseInv: Invariant,
  liveUrl: URL,
  liveTargetBase: string,
  liveGlobalHeaders: Record<string, string>,
  liveProbeHeaders: Record<string, string>,
  timeoutMs: number,
  maxMessageBytes: number,
  vars: Record<string, string>,
  secrets: Set<string>,
  usedIds: Set<string>
): Promise<Invariant | null> {
  // 1. Negative unknown op probe
  const unknownPayload = { type: "__vibecode_unknown_op__" };
  let session: WsProbeSession | null = null;
  let negCandidate: Invariant | null = null;
  try {
    session = await connectWsProbeClient(liveUrl, liveProbeHeaders, Math.min(timeoutMs, 2000), maxMessageBytes, vars, secrets);
    session.sendText(JSON.stringify(unknownPayload));
    let reply: WsProbeMessage | null = null;
    try {
      reply = await session.nextMessage(Math.min(timeoutMs, 1200));
    } catch {
      // might have closed cleanly with closeCode
    }
    const rawClose = session.getCloseCode();
    const closeCode =
      typeof rawClose === "number" && rawClose >= 1000 && rawClose <= 4999 && rawClose !== 1005 ? rawClose : undefined;

    if (reply || closeCode !== undefined) {
      // Verify server survived (did not crash)
      let survived = false;
      if (reply && session.getCloseCode() === undefined) {
        try {
          session.sendText(JSON.stringify({ type: "ping" }));
          await session.nextMessage(Math.min(timeoutMs, 1000));
          survived = true;
        } catch {
          // check reconnect below
        }
      }
      if (!survived) {
        let checkSession: WsProbeSession | null = null;
        try {
          checkSession = await connectWsProbeClient(liveUrl, liveProbeHeaders, Math.min(timeoutMs, 1200), maxMessageBytes, vars, secrets);
          survived = true;
        } catch {
          survived = false;
        } finally {
          checkSession?.destroy();
        }
      }

      if (survived) {
        const steps: WsProtocolStep[] = [{ action: "send", json: unknownPayload }];
        if (reply) {
          steps.push(buildWsExpectStep(reply.text, vars, secrets));
        }
        if (closeCode === undefined) {
          await session.close(1000, Math.min(timeoutMs, 1000));
          steps.push({ action: "close", code: 1000 });
        }
        const finalClose = session.getCloseCode();
        const validFinalClose =
          typeof finalClose === "number" && finalClose >= 1000 && finalClose <= 4999 && finalClose !== 1005
            ? finalClose
            : undefined;
        negCandidate = {
          ...baseInv,
          id: allocateUniqueId("inv-ws-holdout-neg", usedIds),
          holdout: true,
          holdoutHint: "Holdout WebSocket negative/boundary probe",
          description: `Holdout WebSocket negative op boundary on ${baseInv.input.path || "/"}`,
          tags: [...new Set([...baseInv.tags, "holdout"])],
          input: {
            ...baseInv.input,
            steps
          },
          expected: {
            ...(validFinalClose !== undefined ? { closeCode: validFinalClose } : {})
          },
          tolerance: {}
        };
      }
    }
  } catch {
    // ignore negative probe failure
  } finally {
    session?.destroy();
  }

  if (negCandidate) {
    try {
      const outcome = await verifyWsProtocol(negCandidate, {
        target: liveTargetBase,
        headers: liveGlobalHeaders,
        vars
      });
      if (outcome.status === "pass") return negCandidate;
    } catch {
      // fall through to boundary holdout
    }
  }

  // 2. Fallback boundary holdout verifying the observed ws_protocol roundtrip/close-code
  const boundaryCandidate: Invariant = {
    ...baseInv,
    id: allocateUniqueId(`${baseInv.id}-holdout`, usedIds),
    holdout: true,
    holdoutHint: "Holdout WebSocket boundary probe",
    description: `Holdout WebSocket boundary verification on ${baseInv.input.path || "/"}`,
    tags: [...new Set([...baseInv.tags, "holdout"])]
  };
  try {
    const outcome = await verifyWsProtocol(boundaryCandidate, {
      target: liveTargetBase,
      headers: liveGlobalHeaders,
      vars
    });
    if (outcome.status === "pass") return boundaryCandidate;
  } catch {
    // skip if non-deterministic
  }
  return null;
}

function flattenProbeInputs(rawProbes: IngestOptions["probes"]): unknown[] {
  if (rawProbes === undefined) return [];
  if (!Array.isArray(rawProbes)) return [rawProbes];
  const out: unknown[] = [];
  for (const item of rawProbes) {
    if (Array.isArray(item)) {
      for (const sub of item) out.push(sub);
    } else {
      out.push(item);
    }
  }
  return out;
}

/**
 * Ingest live HTTP SSE / NDJSON streams and/or RFC 6455 WebSocket endpoints into a
 * `"stream"`-domain `ContractV02` result with verified vault holdouts.
 */
export async function ingest(options: IngestOptions = {}, _deps: IngestDeps = {}): Promise<IngestResult> {
  const rawSource = options.source;
  if (typeof rawSource !== "string" || !rawSource.trim()) {
    throw new VibecodeError("TARGET_MISSING", "Stream ingestor requires --source <http(s)://... | ws(s)://...>");
  }

  assertSafeEnvObject(options.env);
  const vars = options.vars !== undefined ? validateRuntimeVarsObject(options.vars) : {};
  const globalHeaders = validateHeadersObject(options.headers, "Stream options.headers") ?? {};

  const secrets = new Set<string>();
  collectUrlSecrets(secrets, rawSource, STREAM_SECRET_OPTS);
  if (typeof options.baseUrl === "string") collectUrlSecrets(secrets, options.baseUrl, STREAM_SECRET_OPTS);
  collectHeaderSecrets(secrets, globalHeaders, STREAM_SECRET_OPTS);

  const interpolatedSource = Object.keys(vars).length > 0 ? String(interpolateRuntimeVars(rawSource, vars)) : rawSource;
  const parsedSource = validateStreamUrl(interpolatedSource, "Stream source URL", "CONTRACT_INVALID");
  if (options.baseUrl !== undefined) {
    const interpolatedBase = Object.keys(vars).length > 0 ? String(interpolateRuntimeVars(options.baseUrl, vars)) : options.baseUrl;
    validateStreamUrl(interpolatedBase, "Stream base URL", "CONFIG_INVALID");
  }

  const defaultMaxEvents =
    typeof options.maxFrames === "number" &&
    Number.isInteger(options.maxFrames) &&
    options.maxFrames >= 1 &&
    options.maxFrames <= 1000
      ? options.maxFrames
      : DEFAULT_STREAM_MAX_EVENTS;

  const cwd = options.cwd || process.cwd();
  const baseUrlStr =
    typeof options.baseUrl === "string" && options.baseUrl.trim()
      ? String(interpolateRuntimeVars(options.baseUrl.trim(), vars))
      : parsedSource.origin;
  const baseUrlObj = validateStreamUrl(baseUrlStr, "Stream base URL", "CONFIG_INVALID");

  // Collect explicit probes from endpoints, endpointsFile, probes, and flow
  const probes: ParsedStreamProbeSpec[] = [];

  if (Array.isArray(options.endpoints) && options.endpoints.length > 0) {
    for (const ep of options.endpoints) {
      const normalized = normalizeEndpointToProbe(ep);
      if (normalized) probes.push(normalized);
    }
  } else if (typeof options.endpointsFile === "string" && options.endpointsFile.trim()) {
    const fileArg = options.endpointsFile.trim();
    if (fileArg.includes("\0") || STRICT_CONTROL_CHARS_RE.test(fileArg)) {
      throw new VibecodeError("CONFIG_INVALID", "endpointsFile path contains invalid characters.");
    }
    const resolvedFile = path.resolve(cwd, fileArg);
    if (isInsideVaultDirectory(resolvedFile)) {
      throw new VibecodeError("CONFIG_INVALID", "Refusing to read endpointsFile from vault directory.");
    }
    if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
      throw new VibecodeError("TARGET_MISSING", `endpointsFile not found: ${fileArg}`);
    }
    let parsedFile: unknown;
    try {
      parsedFile = JSON.parse(fs.readFileSync(resolvedFile, "utf8"));
    } catch (err: unknown) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid JSON in endpointsFile: ${errorMessage(err)}`);
    }
    assertSafeProbeValue(parsedFile, "endpointsFile");
    const arr = Array.isArray(parsedFile)
      ? parsedFile
      : isPlainObjectSafe(parsedFile) && Array.isArray(parsedFile.endpoints)
        ? parsedFile.endpoints
        : [];
    for (const item of arr) {
      const normalized = normalizeEndpointToProbe(item as string | ApiEndpointOption);
      if (normalized) probes.push(normalized);
    }
  }

  for (const rawProbe of flattenProbeInputs(options.probes)) {
    probes.push(parseStreamProbeSpec(rawProbe));
  }

  if (options.flow !== undefined && options.flow !== null) {
    const rawSourcePath = extractRawPathAndSearch(rawSource);
    const flowItems = Array.isArray(options.flow) ? options.flow : [options.flow];
    if (flowItems.length === 0) {
      throw new VibecodeError("CONFIG_INVALID", "Stream --flow array must contain at least one flow object.");
    }
    for (let fi = 0; fi < flowItems.length; fi++) {
      const item = flowItems[fi];
      if (!isWebFlowOption(item) || !Array.isArray(item.steps) || item.steps.length === 0) {
        throw new VibecodeError("CONFIG_INVALID", `Stream --flow[${fi}] must be an object with a non-empty steps array.`);
      }
      assertSafeProbeValue(item, `Stream flow[${fi}]`);
      const flowSteps = parseWsSteps(item.steps, `Stream flow[${fi}]`);
      const rawPathField =
        typeof item.path === "string" && item.path.trim()
          ? item.path.trim()
          : typeof item.startPath === "string" && item.startPath.trim()
            ? item.startPath.trim()
            : rawSourcePath;
      probes.push({
        kind: "ws_protocol",
        ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
        path: rawPathField,
        steps: flowSteps,
        slug: slugify(["ws-flow", item.id || rawPathField])
      });
    }
  }

  const rawSourcePath = extractRawPathAndSearch(rawSource);
  const isSourceWs = parsedSource.protocol === "ws:" || parsedSource.protocol === "wss:";
  const sourceSanitized = sanitizePathAndQuery(
    rawSourcePath,
    undefined,
    parsedSource,
    isSourceWs,
    vars,
    secrets
  );
  const safeSourceRef = `${parsedSource.origin}${sourceSanitized.safeRefPath}`;

  if (probes.length === 0) {
    if (options.noDefaultProbes) {
      throw new VibecodeError("CONFIG_INVALID", "Stream ingestor requires at least one --probe or --endpoints when --no-default-probes is set.");
    }
    probes.push({
      kind: isSourceWs ? "ws_protocol" : "http_stream",
      ...(!isSourceWs ? { method: "GET" } : {}),
      path: rawSourcePath,
      slug: slugify([isSourceWs ? "ws" : "get", parsedSource.pathname || "root"])
    });
  }

  const warnings: Diagnostic[] = [];
  const invariants: Invariant[] = [];
  const usedIds = new Set<string>();
  let cleanHttpProbe: { inv: Invariant; obs: HttpStreamProbeObservation; safePath: string } | null = null;
  let cleanWsProbe: { inv: Invariant; liveUrl: URL; liveHeaders: Record<string, string>; timeoutMs: number; maxMessageBytes: number } | null = null;

  for (const probe of probes.slice(0, MAX_PROBES)) {
    const isWs = probe.kind === "ws_protocol";
    const rawTargetPath = probe.path ?? rawSourcePath;
    const probeSanitized = sanitizePathAndQuery(rawTargetPath, probe.query, baseUrlObj, isWs, vars, secrets);
    const mergedHeaders = mergeHeaders(probe.headers, globalHeaders);
    collectHeaderSecrets(secrets, mergedHeaders, STREAM_SECRET_OPTS);
    const liveHeaders =
      Object.keys(vars).length > 0
        ? (interpolateRuntimeVars(mergedHeaders, vars) as Record<string, string>)
        : mergedHeaders;
    const safeHeaders = redactHeaders(mergedHeaders, "strip");
    for (const [hk, hv] of Object.entries(safeHeaders)) {
      safeHeaders[hk] = scrubText(hv, vars, secrets);
    }

    const timeoutMs = probe.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;

    if (!isWs) {
      const method = probe.method || "GET";
      const maxBytes = probe.maxBytes ?? DEFAULT_STREAM_MAX_BYTES;
      const maxEvents = probe.maxEvents ?? defaultMaxEvents;
      const liveBody = probe.body !== undefined && Object.keys(vars).length > 0
        ? interpolateRuntimeVars(probe.body, vars)
        : probe.body;
      if (probe.body !== undefined) collectJsonSecrets(secrets, probe.body, { maxDepth: 24, ...STREAM_SECRET_OPTS });

      const obs = await probeHttpStreamLive(
        probeSanitized.liveUrl,
        method,
        liveHeaders,
        liveBody,
        probe.format ?? "auto",
        timeoutMs,
        maxBytes,
        maxEvents,
        secrets,
        vars
      );

      const expected: InvariantExpected = {
        status: probe.expected?.status ?? obs.status
      };
      const ct = obs.headers["content-type"];
      if (typeof ct === "string" && ct.trim()) {
        expected.headers = { "content-type": scrubText(ct.trim(), vars, secrets) };
      }

      if (obs.hitMaxBytes) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Stream probe ${method} ${probeSanitized.safePath} hit maxBytes (${maxBytes}); omitted minEvents and strict malformed check.`
        });
      } else if (obs.events.length === 0) {
        warnings.push({
          code: "ADAPTER_DEGRADED",
          message: `Stream probe ${method} ${probeSanitized.safePath} observed 0 complete events; omitted minEvents.`
        });
        if (obs.malformedCount === 0) expected.forbidMalformedEvents = true;
      } else {
        expected.minEvents = obs.events.length;
        if (obs.malformedCount === 0) {
          expected.forbidMalformedEvents = true;
        } else {
          warnings.push({
            code: "ADAPTER_DEGRADED",
            message: `Stream probe ${method} ${probeSanitized.safePath} observed ${obs.malformedCount} malformed/truncated event(s); omitted forbidMalformedEvents.`
          });
        }
      }

      const orderedCount = Math.min(3, obs.events.length);
      if (orderedCount > 0) {
        if (obs.format === "sse") {
          expected.ignoreEmptyKeepalives = true;
        }
        const builtEvents = obs.events
          .slice(0, orderedCount)
          .map((ev) => buildStreamEventExpectation(ev, obs.format, vars, secrets));
        // 2-sample stability diff on read-only GET streams strips volatile leaf fields (e.g. random ints/timestamps) while keeping jsonSchema.
        if (method === "GET" && !obs.hitMaxBytes && !probe.expected?.orderedEvents && obs.events.some((e) => e.hasJson || e.data.length > 0)) {
          try {
            const obs2 = await probeHttpStreamLive(
              probeSanitized.liveUrl,
              method,
              liveHeaders,
              liveBody,
              probe.format ?? "auto",
              Math.min(timeoutMs, 1500),
              maxBytes,
              Math.max(1, orderedCount),
              secrets,
              vars
            );
            const stripUnstableLeaves = (a: unknown, b: unknown, depth = 0): unknown => {
              if (depth > 12) return undefined;
              if (a === b) return a;
              if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
                const mapped = a.map((x, idx) => stripUnstableLeaves(x, b[idx], depth + 1));
                return mapped.every((m) => m !== undefined) ? mapped : undefined;
              }
              if (isPlainObjectSafe(a) && isPlainObjectSafe(b)) {
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(a)) {
                  if (isForbiddenObjectKey(k) || !Object.prototype.hasOwnProperty.call(b, k)) continue;
                  const kept = stripUnstableLeaves(v, b[k], depth + 1);
                  if (kept !== undefined) defineOwnProp(out, k, kept);
                }
                return Object.keys(out).length > 0 ? out : undefined;
              }
              return undefined;
            };
            for (let ei = 0; ei < builtEvents.length; ei++) {
              const e1 = obs.events[ei];
              const e2 = obs2.events[ei];
              if (!e2) continue;
              const rule = builtEvents[ei];
              if (rule.jsonSubset !== undefined && e2.hasJson) {
                const stable = stripUnstableLeaves(rule.jsonSubset, e2.json);
                if (isPlainObjectSafe(stable) && Object.keys(stable).length > 0) {
                  rule.jsonSubset = stable;
                } else {
                  delete rule.jsonSubset;
                }
              } else if (rule.dataExact !== undefined && e1.data !== e2.data) {
                delete rule.dataExact;
              }
            }
          } catch {
            // Single-shot or slow stream: keep first sample cleanly.
          }
        }
        expected.orderedEvents = builtEvents;
      }

      if (!obs.hitMaxEvents && !obs.hitMaxBytes && !obs.timedOut && !obs.sawTrailingIncomplete && obs.events.length > 0) {
        const lastEv = obs.events[obs.events.length - 1];
        if (isTerminalStreamEvent(lastEv)) {
          expected.terminalEvent = buildStreamEventExpectation(lastEv, obs.format, vars, secrets);
        }
      }

      if (probe.expected) {
        if (probe.expected.jsonPaths) expected.jsonPaths = probe.expected.jsonPaths;
        if (probe.expected.orderedEvents) expected.orderedEvents = probe.expected.orderedEvents;
        if (probe.expected.terminalEvent) expected.terminalEvent = probe.expected.terminalEvent;
      }

      const invId = allocateUniqueId(probe.id || `inv-stream-${probe.slug}`, usedIds);
      const safeBody = probe.body !== undefined ? scrubDeep(probe.body, vars, secrets) : undefined;
      const inv: Invariant = {
        id: invId,
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: `${method} ${probeSanitized.safeRefPath} preserves ${obs.format.toUpperCase()} stream contract`,
        tags: ["stream", "http_stream", obs.format],
        sourceId: "src-1",
        input: {
          method,
          path: probeSanitized.safePath,
          ...(probeSanitized.safeQuery ? { query: probeSanitized.safeQuery } : {}),
          ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
          ...(safeBody !== undefined ? { body: safeBody } : {}),
          format: probe.format && probe.format !== "auto" ? probe.format : obs.format,
          timeoutMs,
          maxBytes,
          maxEvents
        },
        expected,
        tolerance: {}
      };
      invariants.push(inv);

      if (!cleanHttpProbe && obs.status >= 200 && obs.status < 300 && obs.events.length >= 1 && !obs.hitMaxBytes) {
        cleanHttpProbe = { inv, obs, safePath: probeSanitized.safePath };
      }
    } else {
      const maxMessageBytes = DEFAULT_WS_MAX_MESSAGE_BYTES;
      const wsResult = await probeWsLive(
        probeSanitized.liveUrl,
        liveHeaders,
        probe.steps,
        timeoutMs,
        maxMessageBytes,
        vars,
        secrets
      );

      const invId = allocateUniqueId(probe.id || `inv-ws-${probe.slug}`, usedIds);
      const expected: InvariantExpected = {
        ...(wsResult.closeCode !== undefined ? { closeCode: wsResult.closeCode } : {}),
        ...(probe.expected?.closeCode !== undefined ? { closeCode: probe.expected.closeCode } : {})
      };
      const inv: Invariant = {
        id: invId,
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: `WebSocket ${probeSanitized.safeRefPath} preserves protocol frame contract`,
        tags: ["stream", "ws_protocol"],
        sourceId: "src-1",
        input: {
          path: probeSanitized.safePath,
          ...(probeSanitized.safeQuery ? { query: probeSanitized.safeQuery } : {}),
          ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
          timeoutMs,
          maxMessageBytes,
          steps: wsResult.steps
        },
        expected,
        tolerance: {}
      };
      invariants.push(inv);

      if (!cleanWsProbe && wsResult.frameCount >= 1) {
        cleanWsProbe = {
          inv,
          liveUrl: probeSanitized.liveUrl,
          liveHeaders,
          timeoutMs,
          maxMessageBytes
        };
      }
    }
  }

  // Synthesize live-verified vault holdouts
  const liveGlobalHeaders =
    Object.keys(vars).length > 0
      ? (interpolateRuntimeVars(globalHeaders, vars) as Record<string, string>)
      : globalHeaders;

  if (cleanHttpProbe) {
    if (!options.noDefaultProbes) {
      const negBoundary = await probeNegativeHttpBoundary(
        baseUrlObj,
        cleanHttpProbe.safePath,
        liveGlobalHeaders,
        DEFAULT_STREAM_TIMEOUT_MS
      );
      if (negBoundary) {
        invariants.push({
          id: allocateUniqueId("inv-stream-holdout-neg", usedIds),
          domain: "stream",
          type: "http",
          severity: "hard",
          holdout: true,
          holdoutHint: "Holdout stream boundary probe",
          description: `Holdout stream boundary GET ${negBoundary.path} returns ${negBoundary.status}`,
          tags: ["stream", "http", "holdout"],
          sourceId: "src-1",
          input: {
            method: "GET",
            path: negBoundary.path,
            ...(negBoundary.query ? { query: negBoundary.query } : {}),
            timeoutMs: DEFAULT_STREAM_TIMEOUT_MS
          },
          expected: { status: negBoundary.status },
          tolerance: {}
        });
      }
    }
    const streamHoldout = await synthesizeVerifiedHttpStreamHoldout(
      cleanHttpProbe.inv,
      cleanHttpProbe.obs,
      baseUrlObj.origin.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:"),
      liveGlobalHeaders,
      vars,
      secrets,
      usedIds
    );
    if (streamHoldout) invariants.push(streamHoldout);
  }

  if (cleanWsProbe) {
    const wsHoldout = await synthesizeVerifiedWsHoldout(
      cleanWsProbe.inv,
      cleanWsProbe.liveUrl,
      baseUrlObj.origin.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:"),
      liveGlobalHeaders,
      cleanWsProbe.liveHeaders,
      cleanWsProbe.timeoutMs,
      cleanWsProbe.maxMessageBytes,
      vars,
      secrets,
      usedIds
    );
    if (wsHoldout) invariants.push(wsHoldout);
  }

  return {
    domain: "stream",
    sources: [
      {
        id: "src-1",
        kind: "stream",
        ref: safeSourceRef,
        meta: {
          baseUrl: scrubText(baseUrlObj.origin, vars, secrets),
          protocol: parsedSource.protocol.replace(/:$/, "")
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings: warnings.map((w) => ({ ...w, message: scrubText(w.message, vars, secrets) }))
  };
}
