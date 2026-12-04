import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "./errors.js";
import { isSensitiveHeader } from "../ingestors/trace.js";
import type {
  ContractV02,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonPathAssertion,
  JsonSchema,
  Viewport,
  WebDomAssertion,
  WebFlowStep,
  WebInteractiveLandmark,
  WebLandmark,
  WebNetworkExpectation
} from "./types.js";

export interface ExportPlaywrightOptions {
  target?: string;
  contractPath?: string;
  includeSkippedComments?: boolean;
}

export interface ExportPlaywrightResult {
  format: "playwright";
  suggestedFilename: string;
  code: string;
  exportedCount: number;
  skippedCount: number;
  skippedIds: string[];
  excludedHoldoutCount: number;
}

export interface WritePlaywrightOptions extends ExportPlaywrightOptions {
  outPath: string;
}

export interface WritePlaywrightResult extends ExportPlaywrightResult {
  outPath: string;
}

type PlaywrightWaitUntil = "load" | "domcontentloaded" | "networkidle" | "commit";

const SUGGESTED_FILENAME = "vibecode-contract.spec.ts";
const EXPORTABLE_TYPES = new Set<string>(["web_route", "web_flow", "web_network", "http"]);
const VALID_WAIT_UNTIL = new Set<string>(["load", "domcontentloaded", "networkidle", "commit"]);

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const SENSITIVE_HEADER_RE =
  /^(?:api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]access[_-]token|x[_-]session[_-]token|x[_-]secret|x[_-](?:csrf|xsrf)[_-]token|csrf[_-]token|xsrf[_-]token|authorization|proxy[_-]authorization|cookie|set[_-]cookie)$/i;

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)$/i;

const SECRET_FIELD_NAME_RE =
  /(?:password|passwd|passphrase|secret|token|apikey|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|jwt|credentials?|bearer)$/i;

const SENSITIVE_SELECTOR_RE = /(?:type\s*=\s*["']?password|password|passwd|secret|token|api[-_]?key|auth)/i;

const VAULT_PATH_RE = /(?:[A-Za-z]:)?[^\s"'`<>]*\.vibecode-vault[^\s"'`<>]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;
const BEARER_OR_BASIC_VALUE_RE = /^\s*(?:bearer|basic)\s+\S+/i;
const INLINE_AUTH_TOKEN_RE = /\b(Bearer|Basic)\s+\S+/gi;

interface PreparedNetworkExpectation {
  method: string;
  pathPattern?: string;
  path?: string;
  status?: number;
  contentType?: string;
  jsonSchema?: JsonSchema;
}

interface PreparedFlowStep {
  action: "fill" | "click" | "press" | "goto" | "select" | "waitFor" | "waitForSelector";
  selector: string;
  value: string;
  key: string;
  path: string;
  waitUntil: PlaywrightWaitUntil;
  text: string;
  timeoutMs: number;
}

interface PreparedWebRouteSpec {
  id: string;
  description: string;
  type: "web_route";
  defaultTarget: string;
  routePath: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  viewport?: Viewport;
  waitUntil: PlaywrightWaitUntil;
  timeoutMs: number;
  status?: number | number[];
  titleContains?: string;
  landmarks: WebLandmark[];
  interactiveLandmarks: WebInteractiveLandmark[];
  visibleText: string[];
  hiddenText: string[];
  domAssertions: WebDomAssertion[];
  noConsoleErrors: boolean;
  enforceNoPageErrors: boolean;
  enforceNoServerErrors: boolean;
}

interface PreparedWebFlowSpec {
  id: string;
  description: string;
  type: "web_flow";
  defaultTarget: string;
  startPath: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  viewport?: Viewport;
  waitUntil: PlaywrightWaitUntil;
  timeoutMs: number;
  steps: PreparedFlowStep[];
  finalUrlIncludes?: string;
  visibleText: string[];
  hiddenText: string[];
  domAssertions: WebDomAssertion[];
  networkCalls: PreparedNetworkExpectation[];
  noConsoleErrors: boolean;
  enforceNoPageErrors: boolean;
  enforceNoServerErrors: boolean;
}

interface PreparedWebNetworkSpec {
  id: string;
  description: string;
  type: "web_network";
  defaultTarget: string;
  triggerPath: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  viewport?: Viewport;
  waitUntil: PlaywrightWaitUntil;
  timeoutMs: number;
  networkCalls: PreparedNetworkExpectation[];
}

interface PreparedHttpSpec {
  id: string;
  description: string;
  type: "http";
  defaultTarget: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  hasBody: boolean;
  timeoutMs: number;
  status?: number | number[];
  maxLatencyMs?: number;
  expectedHeaders: Record<string, string>;
  bodyExact?: string;
  bodyContains: string[];
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths: JsonPathAssertion[];
}

type PreparedPlaywrightSpec =
  | PreparedWebRouteSpec
  | PreparedWebFlowSpec
  | PreparedWebNetworkSpec
  | PreparedHttpSpec;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = String(name).trim();
  return isSensitiveHeader(trimmed) || SENSITIVE_HEADER_RE.test(trimmed);
}

function isSensitiveQueryName(name: string): boolean {
  return SENSITIVE_QUERY_PARAM_RE.test(String(name).trim());
}

function redactVaultPaths(text: string): string {
  return text.replace(VAULT_PATH_RE, "[REDACTED_VAULT_PATH]");
}

function sanitizeFragment(rawFragment: string): string {
  if (!rawFragment) return "";
  const body = rawFragment.startsWith("#") ? rawFragment.slice(1) : rawFragment;
  if (!body) return "";
  if (body.includes("=")) {
    const params = new URLSearchParams(body);
    const safe = new URLSearchParams();
    let keptParam = false;
    for (const [k, v] of params.entries()) {
      if (isSensitiveQueryName(k)) continue;
      keptParam = true;
      safe.append(k, sanitizeFreeText(v));
    }
    const serialized = safe.toString();
    return keptParam && serialized ? `#${serialized}` : "";
  }
  const clean = sanitizeFreeText(body);
  return clean ? `#${clean}` : "";
}

function sanitizeUrlString(rawUrl: string): string {
  const withoutVault = redactVaultPaths(rawUrl);
  const withoutBasicAuth = withoutVault.replace(URL_BASIC_AUTH_RE, "$1");
  try {
    const parsed = new URL(withoutBasicAuth);
    parsed.username = "";
    parsed.password = "";
    const safeParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (isSensitiveQueryName(k)) continue;
      safeParams.append(k, sanitizeFreeText(v));
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    parsed.hash = sanitizeFragment(parsed.hash);
    return parsed.toString();
  } catch {
    return withoutBasicAuth;
  }
}

function sanitizePathWithQuery(rawPath: string): string {
  const cleaned = redactVaultPaths(rawPath.trim());
  if (!cleaned) return "/";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) {
    return sanitizeUrlString(cleaned);
  }
  const withoutAuth = cleaned.replace(URL_BASIC_AUTH_RE, "$1");
  const qIdx = withoutAuth.indexOf("?");
  if (qIdx < 0) {
    const hOnlyIdx = withoutAuth.indexOf("#");
    if (hOnlyIdx < 0) return sanitizeFreeText(withoutAuth);
    return `${sanitizeFreeText(withoutAuth.slice(0, hOnlyIdx))}${sanitizeFragment(withoutAuth.slice(hOnlyIdx))}`;
  }
  const hashIdx = withoutAuth.indexOf("#", qIdx);
  const basePath = sanitizeFreeText(withoutAuth.slice(0, qIdx));
  const rawQuery = hashIdx >= 0 ? withoutAuth.slice(qIdx + 1, hashIdx) : withoutAuth.slice(qIdx + 1);
  const hashPart = hashIdx >= 0 ? sanitizeFragment(withoutAuth.slice(hashIdx)) : "";
  const rawParams = new URLSearchParams(rawQuery);
  const safeParams = new URLSearchParams();
  for (const [k, v] of rawParams.entries()) {
    if (isSensitiveQueryName(k)) continue;
    safeParams.append(k, sanitizeFreeText(v));
  }
  const serialized = safeParams.toString();
  return `${basePath}${serialized ? `?${serialized}` : ""}${hashPart}`;
}

function sanitizeFreeText(text: string): string {
  const noVault = redactVaultPaths(text);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlString(match));
  const noAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  return noAuth.replace(INLINE_AUTH_TOKEN_RE, (match, scheme: string) =>
    /^\[REDACTED\]$/i.test(match.slice(scheme.length).trim()) ? match : `${scheme} [REDACTED]`
  );
}

function sanitizeComment(text: string, maxLen = 220): string {
  const sanitized = sanitizeFreeText(text)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, " ")
    .replace(/\*\//g, "* /")
    .replace(/<\/(script)/gi, "<\\/$1")
    .replace(/\s+/g, " ")
    .trim();
  if (sanitized.length <= maxLen) return sanitized;
  return `${sanitized.slice(0, maxLen - 3)}...`;
}

function sanitizeTargetString(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/\.vibecode-vault/i.test(trimmed)) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return sanitizeUrlString(trimmed);
  }
  return sanitizeFreeText(trimmed);
}

function sanitizeHeaders(rawHeaders: Record<string, string> | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!isRecord(rawHeaders)) return headers;
  for (const rawKey of Object.keys(rawHeaders)) {
    const key = rawKey.trim();
    const rawVal = rawHeaders[rawKey];
    if (!key || FORBIDDEN_KEYS.has(key) || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    if (
      isSensitiveHeaderName(key) ||
      strVal.trim() === "[REDACTED]" ||
      BEARER_OR_BASIC_VALUE_RE.test(strVal)
    ) {
      continue;
    }
    headers[key] = sanitizeFreeText(strVal);
  }
  return headers;
}

function sanitizeQueryRecord(rawQuery: Record<string, string | number | boolean> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(rawQuery)) return out;
  for (const rawKey of Object.keys(rawQuery)) {
    const key = rawKey.trim();
    const rawVal = rawQuery[rawKey];
    if (!key || FORBIDDEN_KEYS.has(key) || rawVal === undefined || rawVal === null) continue;
    if (isSensitiveQueryName(key)) continue;
    out[key] = sanitizeFreeText(String(rawVal));
  }
  return out;
}

function isSecretJsonPath(jsonPath: string): boolean {
  const cleaned = jsonPath.replace(/\[[^\]]*\]/g, "");
  const parts = cleaned.split(".").filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  return Boolean(last && SECRET_FIELD_NAME_RE.test(last));
}

function sanitizeDeepValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
  maskSecrets = true
): unknown {
  if (depth > 20) return null;
  if (typeof value === "string") return sanitizeFreeText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeDeepValue(item, depth + 1, seen, maskSecrets));
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const v = obj[k];
      if (v === undefined) continue;
      if (maskSecrets && SECRET_FIELD_NAME_RE.test(k)) {
        out[k] = typeof v === "object" && v !== null ? sanitizeDeepValue(v, depth + 1, seen, true) : "[REDACTED]";
      } else {
        out[k] = sanitizeDeepValue(v, depth + 1, seen, maskSecrets);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeSchemaDeep(
  schema: unknown,
  inSecretField = false,
  depth = 0,
  seen = new Set<object>()
): unknown {
  if (depth > 20) return null;
  if (typeof schema === "string") return sanitizeFreeText(schema);
  if (schema === null || typeof schema !== "object") return schema;
  if (seen.has(schema)) return {};
  seen.add(schema);
  try {
    if (Array.isArray(schema)) {
      return schema.map((item) => sanitizeSchemaDeep(item, inSecretField, depth + 1, seen));
    }
    const obj = schema as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const v = obj[k];
      if (v === undefined) continue;
      if (inSecretField && (k === "example" || k === "examples" || k === "default" || k === "const" || k === "enum")) {
        continue;
      }
      if (k === "properties" && isRecord(v)) {
        const props: Record<string, unknown> = {};
        for (const propKey of Object.keys(v)) {
          if (FORBIDDEN_KEYS.has(propKey)) continue;
          props[propKey] = sanitizeSchemaDeep(
            v[propKey],
            inSecretField || SECRET_FIELD_NAME_RE.test(propKey),
            depth + 1,
            seen
          );
        }
        out.properties = props;
      } else if (k === "example" || k === "default" || k === "const" || k === "enum" || k === "examples") {
        out[k] = sanitizeDeepValue(v, depth + 1, seen, true);
      } else {
        out[k] = sanitizeSchemaDeep(v, inSecretField, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(schema);
  }
}

function sanitizeExpectedStatus(raw: unknown): number | number[] | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 100 && raw <= 599) {
    return raw;
  }
  if (Array.isArray(raw)) {
    const valid = raw.filter(
      (s): s is number => typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599
    );
    return valid.length > 0 ? valid : undefined;
  }
  return undefined;
}

function sanitizeBodyExact(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const sanitized = sanitizeDeepValue(parsed, 0, new Set<object>(), true);
      return JSON.stringify(sanitized);
    } catch {
      // Fall through to free-text sanitization
    }
  }
  return sanitizeFreeText(raw);
}

function safeJsonLiteral(value: unknown): string {
  const serialized = JSON.stringify(value === undefined ? null : value) ?? "null";
  return serialized
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function toStringArray(value: string | string[] | undefined): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

function normalizeWaitUntil(raw: unknown): PlaywrightWaitUntil {
  if (typeof raw === "string" && VALID_WAIT_UNTIL.has(raw)) {
    return raw as PlaywrightWaitUntil;
  }
  return "networkidle";
}

function sanitizeViewport(raw: unknown): Viewport | undefined {
  if (!isRecord(raw)) return undefined;
  const width = raw.width;
  const height = raw.height;
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  return undefined;
}

function expectsStatusGe500(expectedStatus: number | number[] | undefined): boolean {
  if (typeof expectedStatus === "number") return expectedStatus >= 500;
  if (Array.isArray(expectedStatus)) return expectedStatus.some((s) => typeof s === "number" && s >= 500);
  return false;
}

function validateContractInput(contract: unknown): asserts contract is ContractV02 {
  if (!isRecord(contract)) {
    throw new VibecodeError("CONTRACT_INVALID", "Contract must be a non-null object.");
  }
  if (!Array.isArray(contract.invariants)) {
    throw new VibecodeError("CONTRACT_INVALID", "Contract must contain an invariants array.");
  }
  if (contract.target !== undefined && !isRecord(contract.target)) {
    throw new VibecodeError("CONTRACT_INVALID", "Contract target must be an object when provided.");
  }
  for (let i = 0; i < contract.invariants.length; i++) {
    const inv = contract.invariants[i];
    if (!isRecord(inv) || typeof inv.id !== "string" || typeof inv.type !== "string") {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        `Contract invariant at index ${i} must be an object with string id and type.`
      );
    }
  }
}

function resolveDefaultTargetForContract(contract: ContractV02, explicitTarget?: string): string {
  const explicit = sanitizeTargetString(explicitTarget);
  if (explicit) return explicit;
  const sources = Array.isArray(contract.target?.sources) ? contract.target.sources : [];
  for (const src of sources) {
    if (isRecord(src) && typeof src.kind === "string" && typeof src.ref === "string") {
      const k = src.kind.toLowerCase();
      if (k === "web" || k === "url" || k === "api" || k === "http") {
        const clean = sanitizeTargetString(src.ref);
        if (clean) return clean;
      }
    }
  }
  for (const src of sources) {
    if (isRecord(src) && typeof src.ref === "string") {
      const clean = sanitizeTargetString(src.ref);
      if (clean) return clean;
    }
  }
  return "";
}

function resolveInvariantDefaultTarget(
  contract: ContractV02,
  inv: Invariant,
  explicitTarget?: string
): string {
  const explicit = sanitizeTargetString(explicitTarget);
  if (explicit) return explicit;
  const sources = Array.isArray(contract.target?.sources) ? contract.target.sources : [];
  const kindMatches = (kind: string): boolean => {
    const k = kind.toLowerCase();
    if (inv.type === "http") return k === "api" || k === "http" || k === "web" || k === "url";
    return k === "web" || k === "url" || k === "api" || k === "http";
  };

  if (inv.sourceId) {
    const byId = sources.find((s) => isRecord(s) && s.id === inv.sourceId);
    if (byId && typeof byId.ref === "string") {
      const clean = sanitizeTargetString(byId.ref);
      if (clean) return clean;
    }
  }
  const byKind = sources.find((s) => isRecord(s) && typeof s.kind === "string" && kindMatches(s.kind));
  if (byKind && typeof byKind.ref === "string") {
    const clean = sanitizeTargetString(byKind.ref);
    if (clean) return clean;
  }
  return resolveDefaultTargetForContract(contract, explicitTarget);
}

function prepareDomAssertions(raw: unknown): WebDomAssertion[] {
  if (!Array.isArray(raw)) return [];
  const out: WebDomAssertion[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.selector !== "string" || !item.selector.trim()) continue;
    const entry: WebDomAssertion = {
      selector: sanitizeFreeText(item.selector.trim())
    };
    if (typeof item.count === "number" && Number.isFinite(item.count)) {
      entry.count = item.count;
    }
    if (typeof item.minCount === "number" && Number.isFinite(item.minCount)) {
      entry.minCount = item.minCount;
    }
    out.push(entry);
  }
  return out;
}

function prepareNetworkExpectations(raw: unknown): PreparedNetworkExpectation[] {
  if (!Array.isArray(raw)) return [];
  const out: PreparedNetworkExpectation[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const call = item as WebNetworkExpectation;
    const method =
      typeof call.method === "string" && call.method.trim() ? call.method.trim().toUpperCase() : "GET";
    const entry: PreparedNetworkExpectation = { method };
    if (typeof call.pathPattern === "string" && call.pathPattern.length > 0) {
      entry.pathPattern = sanitizeFreeText(call.pathPattern);
    }
    if (typeof call.path === "string" && call.path.trim().length > 0) {
      entry.path = sanitizePathWithQuery(call.path);
    }
    if (typeof call.status === "number" && Number.isFinite(call.status)) {
      entry.status = call.status;
    }
    if (typeof call.contentType === "string" && call.contentType.trim().length > 0) {
      entry.contentType = sanitizeFreeText(call.contentType.trim());
    }
    if (isRecord(call.jsonSchema)) {
      entry.jsonSchema = sanitizeSchemaDeep(call.jsonSchema) as JsonSchema;
    }
    out.push(entry);
  }
  return out;
}

function prepareFlowSteps(rawSteps: unknown, defaultTimeoutMs: number): PreparedFlowStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const out: PreparedFlowStep[] = [];
  for (const raw of rawSteps) {
    if (!isRecord(raw) || typeof raw.action !== "string") continue;
    const step = raw as WebFlowStep;
    const action = step.action;
    if (
      action !== "fill" &&
      action !== "click" &&
      action !== "press" &&
      action !== "goto" &&
      action !== "select" &&
      action !== "waitFor" &&
      action !== "waitForSelector"
    ) {
      continue;
    }
    const timeoutMs =
      typeof step.timeoutMs === "number" && Number.isFinite(step.timeoutMs) && step.timeoutMs > 0
        ? step.timeoutMs
        : action === "goto"
          ? defaultTimeoutMs
          : action === "waitFor" || action === "waitForSelector"
            ? Math.min(defaultTimeoutMs, 5000)
            : Math.min(defaultTimeoutMs, 5000);
    const selector = typeof step.selector === "string" ? sanitizeFreeText(step.selector) : "";
    const isSensitiveFill = action === "fill" && SENSITIVE_SELECTOR_RE.test(selector);
    const rawVal = step.value !== undefined && step.value !== null ? sanitizeFreeText(String(step.value)) : "";
    out.push({
      action,
      selector,
      value: isSensitiveFill && rawVal.length > 0 ? "[REDACTED]" : rawVal,
      key: typeof step.key === "string" && step.key.length > 0 ? sanitizeFreeText(step.key) : "Enter",
      path: sanitizePathWithQuery(
        typeof step.url === "string" && step.url.trim()
          ? step.url
          : typeof step.path === "string" && step.path.trim()
            ? step.path
            : "/"
      ),
      waitUntil: normalizeWaitUntil(step.waitUntil),
      text:
        typeof step.text === "string"
          ? sanitizeFreeText(step.text)
          : step.value !== undefined && step.value !== null
            ? sanitizeFreeText(String(step.value))
            : "",
      timeoutMs
    });
  }
  return out;
}

function prepareInvariant(
  contract: ContractV02,
  inv: Invariant,
  explicitTarget?: string
): PreparedPlaywrightSpec | null {
  if (!EXPORTABLE_TYPES.has(inv.type)) return null;
  const input: InvariantInput = isRecord(inv.input) ? inv.input : {};
  const expected: InvariantExpected = isRecord(inv.expected) ? inv.expected : {};
  const defaultTarget = resolveInvariantDefaultTarget(contract, inv, explicitTarget);
  const safeId = sanitizeFreeText(inv.id);
  const safeDesc = sanitizeFreeText(inv.description || inv.id);
  const isHard = inv.severity === "hard";

  if (inv.type === "web_route") {
    const rawRoute =
      typeof input.urlPath === "string" && input.urlPath.trim()
        ? input.urlPath
        : typeof input.path === "string" && input.path.trim()
          ? input.path
          : "/";
    const landmarks: WebLandmark[] = Array.isArray(expected.landmarks)
      ? expected.landmarks
          .filter((lm): lm is WebLandmark => isRecord(lm) && typeof lm.tag === "string" && lm.tag.trim().length > 0)
          .map((lm) => ({
            tag: sanitizeFreeText(lm.tag.trim()),
            ...(lm.required !== undefined ? { required: Boolean(lm.required) } : {}),
            ...(typeof lm.textContains === "string" ? { textContains: sanitizeFreeText(lm.textContains) } : {})
          }))
      : [];
    const interactiveLandmarks: WebInteractiveLandmark[] = Array.isArray(expected.interactiveLandmarks)
      ? expected.interactiveLandmarks
          .filter(
            (il): il is WebInteractiveLandmark =>
              isRecord(il) &&
              ((typeof il.role === "string" && il.role.trim().length > 0) ||
                (typeof il.tag === "string" && il.tag.trim().length > 0))
          )
          .map((il) => ({
            role: typeof il.role === "string" ? sanitizeFreeText(il.role.trim()) : "",
            tag: typeof il.tag === "string" ? sanitizeFreeText(il.tag.trim()) : "",
            ...(typeof il.name === "string" && il.name.trim().length > 0
              ? { name: sanitizeFreeText(il.name.trim()) }
              : {})
          }))
      : [];
    const visibleText = [
      ...toStringArray(expected.visibleText),
      ...toStringArray(expected.bodyContains)
    ].map(sanitizeFreeText);
    const hiddenText = toStringArray(expected.hiddenText).map(sanitizeFreeText);
    const enforceNoPageErrors =
      Boolean(expected.noUncaughtExceptions) ||
      expected.noPageErrors === true ||
      (expected.noPageErrors !== false && isHard);
    const enforceNoServerErrors =
      !expectsStatusGe500(expected.status) &&
      (expected.noServerErrors === true || (expected.noServerErrors !== false && isHard));

    const routeStatus = sanitizeExpectedStatus(expected.status);
    return {
      id: safeId,
      description: safeDesc,
      type: "web_route",
      defaultTarget,
      routePath: sanitizePathWithQuery(rawRoute),
      query: sanitizeQueryRecord(input.query),
      headers: sanitizeHeaders(input.headers),
      viewport: sanitizeViewport(input.viewport),
      waitUntil: normalizeWaitUntil(input.waitUntil),
      timeoutMs:
        typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? input.timeoutMs
          : 15000,
      ...(routeStatus !== undefined ? { status: routeStatus } : {}),
      ...(typeof expected.titleContains === "string" && expected.titleContains.length > 0
        ? { titleContains: sanitizeFreeText(expected.titleContains) }
        : {}),
      landmarks,
      interactiveLandmarks,
      visibleText,
      hiddenText,
      domAssertions: prepareDomAssertions(expected.domAssertions),
      noConsoleErrors: Boolean(expected.noConsoleErrors),
      enforceNoPageErrors,
      enforceNoServerErrors
    };
  }

  if (inv.type === "web_flow") {
    const rawStart =
      typeof input.startPath === "string" && input.startPath.trim()
        ? input.startPath
        : typeof input.path === "string" && input.path.trim()
          ? input.path
          : "/";
    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 15000;
    const enforceNoPageErrors =
      Boolean(expected.noUncaughtExceptions) ||
      expected.noPageErrors === true ||
      (expected.noPageErrors !== false && isHard);
    const enforceNoServerErrors =
      !expectsStatusGe500(expected.status) &&
      (expected.noServerErrors === true || (expected.noServerErrors !== false && isHard));

    return {
      id: safeId,
      description: safeDesc,
      type: "web_flow",
      defaultTarget,
      startPath: sanitizePathWithQuery(rawStart),
      query: sanitizeQueryRecord(input.query),
      headers: sanitizeHeaders(input.headers),
      viewport: sanitizeViewport(input.viewport),
      waitUntil: normalizeWaitUntil(input.waitUntil),
      timeoutMs,
      steps: prepareFlowSteps(input.steps, timeoutMs),
      ...(typeof expected.finalUrlIncludes === "string" && expected.finalUrlIncludes.length > 0
        ? { finalUrlIncludes: sanitizeFreeText(expected.finalUrlIncludes) }
        : {}),
      visibleText: toStringArray(expected.visibleText).map(sanitizeFreeText),
      hiddenText: toStringArray(expected.hiddenText).map(sanitizeFreeText),
      domAssertions: prepareDomAssertions(expected.domAssertions),
      networkCalls: prepareNetworkExpectations(expected.networkCalls),
      noConsoleErrors: Boolean(expected.noConsoleErrors),
      enforceNoPageErrors,
      enforceNoServerErrors
    };
  }

  if (inv.type === "web_network") {
    const rawTrigger =
      typeof input.triggerPath === "string" && input.triggerPath.trim()
        ? input.triggerPath
        : typeof input.startPath === "string" && input.startPath.trim()
          ? input.startPath
          : typeof input.path === "string" && input.path.trim()
            ? input.path
            : "/";
    return {
      id: safeId,
      description: safeDesc,
      type: "web_network",
      defaultTarget,
      triggerPath: sanitizePathWithQuery(rawTrigger),
      query: sanitizeQueryRecord(input.query),
      headers: sanitizeHeaders(input.headers),
      viewport: sanitizeViewport(input.viewport),
      waitUntil: normalizeWaitUntil(input.waitUntil),
      timeoutMs:
        typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? input.timeoutMs
          : 15000,
      networkCalls: prepareNetworkExpectations(expected.networkCalls)
    };
  }

  // http
  const jsonPaths: JsonPathAssertion[] = Array.isArray(expected.jsonPaths)
    ? expected.jsonPaths
        .filter((jp): jp is JsonPathAssertion => isRecord(jp) && typeof jp.path === "string")
        .map((jp) => {
          const safePath = sanitizeFreeText(jp.path);
          return {
            path: safePath,
            ...(Object.prototype.hasOwnProperty.call(jp, "equals")
              ? { equals: isSecretJsonPath(safePath) ? "[REDACTED]" : sanitizeDeepValue(jp.equals) }
              : {}),
            ...(typeof jp.matches === "string" ? { matches: sanitizeFreeText(jp.matches) } : {})
          };
        })
    : [];
  const hasBody = input.body !== undefined && input.body !== null;
  const httpStatus = sanitizeExpectedStatus(expected.status);

  return {
    id: safeId,
    description: safeDesc,
    type: "http",
    defaultTarget,
    method: typeof input.method === "string" && input.method.trim() ? input.method.trim().toUpperCase() : "GET",
    path: sanitizePathWithQuery(typeof input.path === "string" ? input.path : "/"),
    query: sanitizeQueryRecord(input.query),
    headers: sanitizeHeaders(input.headers),
    body: hasBody ? sanitizeDeepValue(input.body) : null,
    hasBody,
    timeoutMs:
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 10000,
    ...(httpStatus !== undefined ? { status: httpStatus } : {}),
    ...(typeof expected.maxLatencyMs === "number" && Number.isFinite(expected.maxLatencyMs)
      ? { maxLatencyMs: expected.maxLatencyMs }
      : {}),
    expectedHeaders: sanitizeHeaders(expected.headers),
    ...(expected.bodyExact !== undefined ? { bodyExact: sanitizeBodyExact(String(expected.bodyExact)) } : {}),
    bodyContains: toStringArray(expected.bodyContains).map(sanitizeFreeText),
    ...(isRecord(expected.jsonSchema) ? { jsonSchema: sanitizeSchemaDeep(expected.jsonSchema) as JsonSchema } : {}),
    ...(expected.jsonSubset !== undefined ? { jsonSubset: sanitizeDeepValue(expected.jsonSubset) } : {}),
    jsonPaths
  };
}

function buildInteractiveSelector(il: WebInteractiveLandmark): string {
  const parts: string[] = [];
  const safeRole = il.role.replace(/[^a-zA-Z0-9_-]/g, "");
  const safeTag = il.tag.replace(/[^a-zA-Z0-9_-]/g, "");
  if (safeRole) parts.push(`[role="${safeRole}"]`);
  if (safeTag) parts.push(safeTag);
  return parts.length > 0 ? parts.join(", ") : "*";
}

function emitNetworkCallAssertions(
  lines: string[],
  calls: readonly PreparedNetworkExpectation[]
): void {
  for (const call of calls) {
    lines.push("    {");
    const predicates: string[] = [
      `c.method.toUpperCase() === ${safeJsonLiteral(call.method)}`
    ];
    if (call.pathPattern !== undefined) {
      lines.push(`      const pathRe = new RegExp(${safeJsonLiteral(call.pathPattern)});`);
      predicates.push("pathRe.test(c.pathname)");
    } else if (call.path !== undefined) {
      predicates.push(
        `(c.pathname === ${safeJsonLiteral(call.path)} || c.pathname.includes(${safeJsonLiteral(call.path)}))`
      );
    }
    if (call.status !== undefined) {
      predicates.push(`c.status === ${safeJsonLiteral(call.status)}`);
    }
    if (call.contentType !== undefined) {
      predicates.push(`c.contentType.toLowerCase().includes(${safeJsonLiteral(call.contentType.toLowerCase())})`);
    }
    lines.push(`      const matchedCall = telemetry.networkCalls.find((c) => ${predicates.join(" && ")});`);
    lines.push("      expect(matchedCall).toBeDefined();");
    if (call.jsonSchema !== undefined) {
      lines.push("      const matchedBody = matchedCall && matchedCall.bodyPromise ? await matchedCall.bodyPromise : undefined;");
      lines.push("      expect(matchedBody).toBeDefined();");
      lines.push(`      expect(validateSchema(${safeJsonLiteral(call.jsonSchema)}, matchedBody)).toEqual([]);`);
    }
    lines.push("    }");
  }
}

function emitPlaywrightHelpers(
  lines: string[],
  specs: readonly PreparedPlaywrightSpec[]
): void {
  if (specs.length === 0) return;

  const needsPageTelemetry = specs.some(
    (s) => s.type === "web_route" || s.type === "web_flow" || s.type === "web_network"
  );
  const needsJsonPath = specs.some((s) => s.type === "http" && s.jsonPaths.length > 0);
  const needsJsonSubset = specs.some((s) => s.type === "http" && s.jsonSubset !== undefined);
  const needsJsonSchema = specs.some(
    (s) =>
      (s.type === "http" && s.jsonSchema !== undefined) ||
      ((s.type === "web_network" || s.type === "web_flow") &&
        s.networkCalls.some((c) => c.jsonSchema !== undefined))
  );

  lines.push("function resolveTarget(kind: \"web\" | \"http\", fallback: string): string {");
  lines.push("  const specific =");
  lines.push('    kind === "http"');
  lines.push("      ? process.env.VIBECODE_API_TARGET || process.env.VIBECODE_HTTP_TARGET");
  lines.push("      : process.env.VIBECODE_WEB_TARGET || process.env.VIBECODE_API_TARGET || process.env.VIBECODE_HTTP_TARGET;");
  lines.push("  if (specific && specific.trim()) return specific.trim();");
  lines.push("  const raw = process.env.VIBECODE_TARGET;");
  lines.push("  if (raw && raw.trim()) {");
  lines.push("    const trimmed = raw.trim();");
  lines.push('    if (trimmed.startsWith("{")) {');
  lines.push("      try {");
  lines.push("        const parsed = JSON.parse(trimmed) as Record<string, unknown>;");
  lines.push('        if (parsed && typeof parsed === "object") {');
  lines.push('          const keys = kind === "http" ? ["http", "api", "default"] : ["web", "web_route", "http", "api", "default"];');
  lines.push("          for (const key of keys) {");
  lines.push("            const candidate = parsed[key];");
  lines.push('            if (typeof candidate === "string" && candidate.trim()) return candidate.trim();');
  lines.push("          }");
  lines.push("        }");
  lines.push("      } catch {");
  lines.push("        // Treat as plain URL string");
  lines.push("      }");
  lines.push("    }");
  lines.push("    return trimmed;");
  lines.push("  }");
  lines.push("  return fallback || BASE_TARGET;");
  lines.push("}");
  lines.push("");

  lines.push("function resolveUrl(baseUrl: string, pathOrUrl: string, query?: Record<string, string>): string {");
  lines.push('  if (!baseUrl && !/^https?:\\/\\//i.test(pathOrUrl)) {');
  lines.push('    throw new Error("Missing target URL: set VIBECODE_TARGET.");');
  lines.push("  }");
  lines.push('  const normalizedBase = /^https?:\\/\\//i.test(baseUrl) ? baseUrl : "http://" + baseUrl;');
  lines.push('  const url = /^https?:\\/\\//i.test(pathOrUrl) ? new URL(pathOrUrl) : new URL(pathOrUrl || "/", normalizedBase);');
  lines.push("  if (query) {");
  lines.push("    for (const [k, v] of Object.entries(query)) {");
  lines.push("      url.searchParams.set(k, String(v));");
  lines.push("    }");
  lines.push("  }");
  lines.push("  return url.toString();");
  lines.push("}");
  lines.push("");

  lines.push("function applyAuthHeaders(headers: Record<string, string>): Record<string, string> {");
  lines.push("  const out: Record<string, string> = { ...headers };");
  lines.push("  const raw = process.env.VIBECODE_AUTH_HEADER;");
  lines.push("  if (!raw || !raw.trim()) return out;");
  lines.push('  const idx = raw.indexOf(":");');
  lines.push("  if (idx > 0) {");
  lines.push("    const name = raw.slice(0, idx).trim();");
  lines.push("    const value = raw.slice(idx + 1).trim();");
  lines.push("    if (name) {");
  lines.push("      out[name] = value;");
  lines.push("      return out;");
  lines.push("    }");
  lines.push("  }");
  lines.push('  out["Authorization"] = raw.trim();');
  lines.push("  return out;");
  lines.push("}");
  lines.push("");

  if (needsJsonPath) {
    lines.push("function queryJsonPath(doc: unknown, jsonPath: string): { found: boolean; value: unknown } {");
    lines.push('  if (typeof jsonPath !== "string" || !jsonPath.startsWith("$")) return { found: false, value: undefined };');
    lines.push("  let cur: unknown = doc;");
    lines.push("  const tokens: Array<string | number> = [];");
    lines.push('  const re = /\\.([A-Za-z_$][A-Za-z0-9_$-]*)|\\[(\\d+)\\]|\\[(?:"([^"]*)"|\'([^\']*)\')\\]/g;');
    lines.push("  let i = 1;");
    lines.push("  while (i < jsonPath.length) {");
    lines.push("    re.lastIndex = i;");
    lines.push("    const m = re.exec(jsonPath);");
    lines.push("    if (!m || m.index !== i) return { found: false, value: undefined };");
    lines.push("    if (m[1] !== undefined) tokens.push(m[1]);");
    lines.push("    else if (m[2] !== undefined) tokens.push(Number(m[2]));");
    lines.push("    else if (m[3] !== undefined) tokens.push(m[3]);");
    lines.push("    else if (m[4] !== undefined) tokens.push(m[4]);");
    lines.push("    i = re.lastIndex;");
    lines.push("  }");
    lines.push("  for (const tok of tokens) {");
    lines.push("    if (cur === null || cur === undefined) return { found: false, value: undefined };");
    lines.push('    if (typeof tok === "number") {');
    lines.push("      if (!Array.isArray(cur) || tok < 0 || tok >= cur.length) return { found: false, value: undefined };");
    lines.push("      cur = cur[tok];");
    lines.push("    } else {");
    lines.push('      if (typeof cur !== "object" || !(tok in cur)) return { found: false, value: undefined };');
    lines.push("      cur = (cur as Record<string, unknown>)[tok];");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return { found: true, value: cur };");
    lines.push("}");
    lines.push("");
  }

  if (needsJsonSubset) {
    lines.push("function matchesJsonSubset(actual: unknown, expected: unknown): boolean {");
    lines.push("  if (Array.isArray(expected)) {");
    lines.push("    if (!Array.isArray(actual) || actual.length < expected.length) return false;");
    lines.push("    for (let i = 0; i < expected.length; i++) {");
    lines.push("      if (!matchesJsonSubset(actual[i], expected[i])) return false;");
    lines.push("    }");
    lines.push("    return true;");
    lines.push("  }");
    lines.push('  if (expected !== null && typeof expected === "object") {');
    lines.push('    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;');
    lines.push("    const actObj = actual as Record<string, unknown>;");
    lines.push("    for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {");
    lines.push("      if (!(k in actObj) || !matchesJsonSubset(actObj[k], v)) return false;");
    lines.push("    }");
    lines.push("    return true;");
    lines.push("  }");
    lines.push("  return actual === expected;");
    lines.push("}");
    lines.push("");
  }

  if (needsJsonSchema) {
    lines.push('function validateSchema(schema: Record<string, unknown>, value: unknown, path = "$"): string[] {');
    lines.push("  const errors: string[] = [];");
    lines.push('  if (!schema || typeof schema !== "object") return errors;');
    lines.push("  if (schema.nullable === true && value === null) return errors;");
    lines.push("  if (schema.type !== undefined) {");
    lines.push("    const types = Array.isArray(schema.type) ? schema.type : [schema.type];");
    lines.push("    const matches = (typ: unknown): boolean => {");
    lines.push('      if (typ === "null") return value === null;');
    lines.push('      if (typ === "array") return Array.isArray(value);');
    lines.push('      if (typ === "object") return value !== null && typeof value === "object" && !Array.isArray(value);');
    lines.push('      if (typ === "integer") return typeof value === "number" && Number.isInteger(value);');
    lines.push('      if (typ === "number") return typeof value === "number" && Number.isFinite(value);');
    lines.push('      if (typ === "string") return typeof value === "string";');
    lines.push('      if (typ === "boolean") return typeof value === "boolean";');
    lines.push("      return true;");
    lines.push("    };");
    lines.push('    if (!types.some(matches)) errors.push(path + ": expected type " + JSON.stringify(schema.type));');
    lines.push("  }");
    lines.push('  if (Object.prototype.hasOwnProperty.call(schema, "const") && JSON.stringify(value) !== JSON.stringify(schema.const)) {');
    lines.push('    errors.push(path + ": expected const " + JSON.stringify(schema.const));');
    lines.push("  }");
    lines.push("  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {");
    lines.push('    errors.push(path + ": value not in enum");');
    lines.push("  }");
    lines.push('  if (typeof value === "string") {');
    lines.push('    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(path + ": string shorter than minLength");');
    lines.push('    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(path + ": string longer than maxLength");');
    lines.push('    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) errors.push(path + ": string pattern mismatch");');
    lines.push("  }");
    lines.push('  if (typeof value === "number") {');
    lines.push('    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(path + ": number below minimum");');
    lines.push('    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(path + ": number above maximum");');
    lines.push("  }");
    lines.push("  if (Array.isArray(value)) {");
    lines.push('    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(path + ": fewer items than minItems");');
    lines.push('    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(path + ": more items than maxItems");');
    lines.push('    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {');
    lines.push("      for (let i = 0; i < value.length; i++) {");
    lines.push('        errors.push(...validateSchema(schema.items as Record<string, unknown>, value[i], path + "[" + i + "]"));');
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push('  if (value !== null && typeof value === "object" && !Array.isArray(value)) {');
    lines.push("    const rec = value as Record<string, unknown>;");
    lines.push("    if (Array.isArray(schema.required)) {");
    lines.push("      for (const reqKey of schema.required) {");
    lines.push('        if (typeof reqKey === "string" && !(reqKey in rec)) errors.push(path + "." + reqKey + ": missing required property");');
    lines.push("      }");
    lines.push("    }");
    lines.push('    if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {');
    lines.push("      for (const [k, sub] of Object.entries(schema.properties as Record<string, unknown>)) {");
    lines.push('        if (k in rec && sub && typeof sub === "object" && !Array.isArray(sub)) {');
    lines.push('          errors.push(...validateSchema(sub as Record<string, unknown>, rec[k], path + "." + k));');
    lines.push("        }");
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return errors;");
    lines.push("}");
    lines.push("");
  }

  if (needsPageTelemetry) {
    lines.push("interface TelemetryResponseLike {");
    lines.push("  url(): string;");
    lines.push("  status(): number;");
    lines.push("  request(): { method(): string };");
    lines.push("  headers(): Record<string, string>;");
    lines.push("  json?(): Promise<unknown>;");
    lines.push("}");
    lines.push("");
    lines.push("interface TelemetryPageLike {");
    lines.push('  on(event: "console", listener: (msg: { type(): string; text(): string }) => void): unknown;');
    lines.push('  on(event: "pageerror", listener: (err: Error) => void): unknown;');
    lines.push('  on(event: "response", listener: (res: TelemetryResponseLike) => void): unknown;');
    lines.push("}");
    lines.push("");
    lines.push("interface NetworkCallRecord {");
    lines.push("  method: string;");
    lines.push("  pathname: string;");
    lines.push("  status: number;");
    lines.push("  contentType: string;");
    lines.push("  bodyPromise?: Promise<unknown>;");
    lines.push("}");
    lines.push("");
    lines.push("function attachPageTelemetry(page: TelemetryPageLike, captureJsonBodies = false) {");
    lines.push("  const consoleErrors: string[] = [];");
    lines.push("  const pageErrors: string[] = [];");
    lines.push("  const serverErrors: NetworkCallRecord[] = [];");
    lines.push("  const networkCalls: NetworkCallRecord[] = [];");
    lines.push('  page.on("console", (msg) => {');
    lines.push('    if (msg.type() === "error") consoleErrors.push(msg.text());');
    lines.push("  });");
    lines.push('  page.on("pageerror", (err) => {');
    lines.push("    pageErrors.push(err?.message || String(err));");
    lines.push("  });");
    lines.push('  page.on("response", (res) => {');
    lines.push("    try {");
    lines.push("      const parsed = new URL(res.url());");
    lines.push("      const headers = res.headers();");
    lines.push('      const contentType = headers["content-type"] || "";');
    lines.push("      const rec: NetworkCallRecord = {");
    lines.push("        method: res.request().method().toUpperCase(),");
    lines.push("        pathname: parsed.pathname,");
    lines.push("        status: res.status(),");
    lines.push("        contentType,");
    lines.push('        ...(captureJsonBodies && typeof res.json === "function" ? { bodyPromise: res.json().catch(() => undefined) } : {})');
    lines.push("      };");
    lines.push("      networkCalls.push(rec);");
    lines.push("      if (rec.status >= 500) serverErrors.push(rec);");
    lines.push("    } catch {");
    lines.push("      // Ignore non-HTTP URLs (e.g. data:, blob:)");
    lines.push("    }");
    lines.push("  });");
    lines.push("  return { consoleErrors, pageErrors, serverErrors, networkCalls };");
    lines.push("}");
    lines.push("");
  }
}

function emitWebRouteTest(lines: string[], spec: PreparedWebRouteSpec): void {
  const label = `${spec.id}: ${spec.description}`;
  lines.push(`  test(${safeJsonLiteral(label)}, async ({ page }) => {`);
  lines.push(`    const baseTarget = resolveTarget("web", ${safeJsonLiteral(spec.defaultTarget)});`);
  lines.push(
    Object.keys(spec.query).length > 0
      ? `    const targetUrl = resolveUrl(baseTarget, ${safeJsonLiteral(spec.routePath)}, ${safeJsonLiteral(spec.query)});`
      : `    const targetUrl = resolveUrl(baseTarget, ${safeJsonLiteral(spec.routePath)});`
  );
  if (spec.viewport) {
    lines.push(`    await page.setViewportSize({ width: ${spec.viewport.width}, height: ${spec.viewport.height} });`);
  }
  lines.push(`    const extraHeaders = applyAuthHeaders(${safeJsonLiteral(spec.headers)});`);
  lines.push("    if (Object.keys(extraHeaders).length > 0) {");
  lines.push("      await page.setExtraHTTPHeaders(extraHeaders);");
  lines.push("    }");
  lines.push("    const telemetry = attachPageTelemetry(page);");
  lines.push(
    `    const response = await page.goto(targetUrl, { waitUntil: ${safeJsonLiteral(spec.waitUntil)}, timeout: ${safeJsonLiteral(spec.timeoutMs)} });`
  );
  lines.push("    const status = response ? response.status() : 200;");

  if (spec.status !== undefined) {
    if (Array.isArray(spec.status)) {
      lines.push(`    expect(${safeJsonLiteral(spec.status)}).toContain(status);`);
    } else {
      lines.push(`    expect(status).toBe(${safeJsonLiteral(spec.status)});`);
    }
  }
  if (spec.enforceNoServerErrors) {
    lines.push("    expect(status).toBeLessThan(500);");
    lines.push("    expect(telemetry.serverErrors).toEqual([]);");
  }
  if (spec.titleContains !== undefined) {
    lines.push(`    expect(await page.title()).toContain(${safeJsonLiteral(spec.titleContains)});`);
  }
  for (const lm of spec.landmarks) {
    if (lm.required === false) continue;
    lines.push("    {");
    lines.push(`      const landmark = page.locator(${safeJsonLiteral(lm.tag)});`);
    lines.push("      expect(await landmark.count()).toBeGreaterThan(0);");
    if (lm.textContains) {
      lines.push("      const landmarkTexts = await landmark.allInnerTexts();");
      lines.push(`      expect(landmarkTexts.some((t) => t.includes(${safeJsonLiteral(lm.textContains)}))).toBe(true);`);
    }
    lines.push("    }");
  }
  for (const il of spec.interactiveLandmarks) {
    const selector = buildInteractiveSelector(il);
    lines.push("    {");
    lines.push(`      const interactive = page.locator(${safeJsonLiteral(selector)});`);
    lines.push("      expect(await interactive.count()).toBeGreaterThan(0);");
    if (il.name) {
      lines.push("      const names = await interactive.evaluateAll((els) =>");
      lines.push("        els.map((el) =>");
      lines.push('          (el.getAttribute("aria-label") || (el as { innerText?: string }).innerText || el.textContent || el.getAttribute("title") || el.getAttribute("placeholder") || "")');
      lines.push("            .trim()");
      lines.push("            .toLowerCase()");
      lines.push("        )");
      lines.push("      );");
      lines.push(`      expect(names.some((n) => n.includes(${safeJsonLiteral(il.name.toLowerCase())}))).toBe(true);`);
    }
    lines.push("    }");
  }
  if (spec.visibleText.length > 0 || spec.hiddenText.length > 0) {
    lines.push('    const bodyText = await page.locator("body").innerText();');
    for (const needle of spec.visibleText) {
      lines.push(`    expect(bodyText).toContain(${safeJsonLiteral(needle)});`);
    }
    for (const needle of spec.hiddenText) {
      lines.push(`    expect(bodyText).not.toContain(${safeJsonLiteral(needle)});`);
    }
  }
  for (const dom of spec.domAssertions) {
    lines.push("    {");
    lines.push(`      const count = await page.locator(${safeJsonLiteral(dom.selector)}).count();`);
    if (typeof dom.count === "number") {
      lines.push(`      expect(count).toBe(${safeJsonLiteral(dom.count)});`);
    } else {
      lines.push(`      expect(count).toBeGreaterThanOrEqual(${safeJsonLiteral(dom.minCount ?? 1)});`);
    }
    lines.push("    }");
  }
  if (spec.noConsoleErrors) {
    lines.push("    expect(telemetry.consoleErrors).toEqual([]);");
  }
  if (spec.enforceNoPageErrors) {
    lines.push("    expect(telemetry.pageErrors).toEqual([]);");
  }
  lines.push("  });");
  lines.push("");
}

function emitWebFlowTest(lines: string[], spec: PreparedWebFlowSpec): void {
  const label = `${spec.id}: ${spec.description}`;
  const captureJsonBodies = spec.networkCalls.some((c) => c.jsonSchema !== undefined);
  lines.push(`  test(${safeJsonLiteral(label)}, async ({ page }) => {`);
  lines.push(`    const baseTarget = resolveTarget("web", ${safeJsonLiteral(spec.defaultTarget)});`);
  lines.push(
    Object.keys(spec.query).length > 0
      ? `    const startUrl = resolveUrl(baseTarget, ${safeJsonLiteral(spec.startPath)}, ${safeJsonLiteral(spec.query)});`
      : `    const startUrl = resolveUrl(baseTarget, ${safeJsonLiteral(spec.startPath)});`
  );
  if (spec.viewport) {
    lines.push(`    await page.setViewportSize({ width: ${spec.viewport.width}, height: ${spec.viewport.height} });`);
  }
  lines.push(`    const extraHeaders = applyAuthHeaders(${safeJsonLiteral(spec.headers)});`);
  lines.push("    if (Object.keys(extraHeaders).length > 0) {");
  lines.push("      await page.setExtraHTTPHeaders(extraHeaders);");
  lines.push("    }");
  lines.push(
    captureJsonBodies
      ? "    const telemetry = attachPageTelemetry(page, true);"
      : "    const telemetry = attachPageTelemetry(page);"
  );
  lines.push(
    `    await page.goto(startUrl, { waitUntil: ${safeJsonLiteral(spec.waitUntil)}, timeout: ${safeJsonLiteral(spec.timeoutMs)} });`
  );

  for (const step of spec.steps) {
    if (step.action === "fill") {
      lines.push(
        `    await page.fill(${safeJsonLiteral(step.selector)}, ${safeJsonLiteral(step.value)}, { timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    } else if (step.action === "click") {
      lines.push(
        `    await page.click(${safeJsonLiteral(step.selector)}, { timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    } else if (step.action === "press") {
      lines.push(
        `    await page.press(${safeJsonLiteral(step.selector)}, ${safeJsonLiteral(step.key)}, { timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    } else if (step.action === "goto") {
      lines.push(
        `    await page.goto(resolveUrl(baseTarget, ${safeJsonLiteral(step.path)}), { waitUntil: ${safeJsonLiteral(step.waitUntil)}, timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    } else if (step.action === "select") {
      lines.push(
        `    await page.selectOption(${safeJsonLiteral(step.selector)}, ${safeJsonLiteral(step.value)}, { timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    } else if (step.action === "waitFor") {
      lines.push(
        `    await page.waitForFunction((txt: string) => Boolean(document.body && document.body.innerText.includes(txt)), ${safeJsonLiteral(step.text)}, { timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    } else if (step.action === "waitForSelector") {
      lines.push(
        `    await page.waitForSelector(${safeJsonLiteral(step.selector)}, { timeout: ${safeJsonLiteral(step.timeoutMs)} });`
      );
    }
  }

  if (spec.finalUrlIncludes !== undefined) {
    lines.push(`    expect(page.url()).toContain(${safeJsonLiteral(spec.finalUrlIncludes)});`);
  }
  if (spec.visibleText.length > 0 || spec.hiddenText.length > 0) {
    lines.push('    const bodyText = await page.locator("body").innerText();');
    for (const needle of spec.visibleText) {
      lines.push(`    expect(bodyText).toContain(${safeJsonLiteral(needle)});`);
    }
    for (const needle of spec.hiddenText) {
      lines.push(`    expect(bodyText).not.toContain(${safeJsonLiteral(needle)});`);
    }
  }
  for (const dom of spec.domAssertions) {
    lines.push("    {");
    lines.push(`      const count = await page.locator(${safeJsonLiteral(dom.selector)}).count();`);
    if (typeof dom.count === "number") {
      lines.push(`      expect(count).toBe(${safeJsonLiteral(dom.count)});`);
    } else {
      lines.push(`      expect(count).toBeGreaterThanOrEqual(${safeJsonLiteral(dom.minCount ?? 1)});`);
    }
    lines.push("    }");
  }
  if (spec.networkCalls.length > 0) {
    emitNetworkCallAssertions(lines, spec.networkCalls);
  }
  if (spec.noConsoleErrors) {
    lines.push("    expect(telemetry.consoleErrors).toEqual([]);");
  }
  if (spec.enforceNoPageErrors) {
    lines.push("    expect(telemetry.pageErrors).toEqual([]);");
  }
  if (spec.enforceNoServerErrors) {
    const expected500 = spec.networkCalls.filter((c) => typeof c.status === "number" && c.status >= 500);
    if (expected500.length > 0) {
      lines.push(
        `    const expected500: Array<{ method: string; pathPattern: string | null; path: string | null; status: number }> = ${safeJsonLiteral(expected500.map((c) => ({ method: c.method, pathPattern: c.pathPattern ?? null, path: c.path ?? null, status: c.status! })))};`
      );
      lines.push("    const unexpectedServerErrors = telemetry.serverErrors.filter((c) =>");
      lines.push(
        "      !expected500.some((exp) => exp.method === c.method && exp.status === c.status && (exp.pathPattern ? new RegExp(exp.pathPattern).test(c.pathname) : exp.path ? (c.pathname === exp.path || c.pathname.includes(exp.path)) : true))"
      );
      lines.push("    );");
      lines.push("    expect(unexpectedServerErrors).toEqual([]);");
    } else {
      lines.push("    expect(telemetry.serverErrors).toEqual([]);");
    }
  }
  lines.push("  });");
  lines.push("");
}

function emitWebNetworkTest(lines: string[], spec: PreparedWebNetworkSpec): void {
  const label = `${spec.id}: ${spec.description}`;
  const captureJsonBodies = spec.networkCalls.some((c) => c.jsonSchema !== undefined);
  lines.push(`  test(${safeJsonLiteral(label)}, async ({ page }) => {`);
  lines.push(`    const baseTarget = resolveTarget("web", ${safeJsonLiteral(spec.defaultTarget)});`);
  lines.push(
    Object.keys(spec.query).length > 0
      ? `    const triggerUrl = resolveUrl(baseTarget, ${safeJsonLiteral(spec.triggerPath)}, ${safeJsonLiteral(spec.query)});`
      : `    const triggerUrl = resolveUrl(baseTarget, ${safeJsonLiteral(spec.triggerPath)});`
  );
  if (spec.viewport) {
    lines.push(`    await page.setViewportSize({ width: ${spec.viewport.width}, height: ${spec.viewport.height} });`);
  }
  lines.push(`    const extraHeaders = applyAuthHeaders(${safeJsonLiteral(spec.headers)});`);
  lines.push("    if (Object.keys(extraHeaders).length > 0) {");
  lines.push("      await page.setExtraHTTPHeaders(extraHeaders);");
  lines.push("    }");
  lines.push(
    captureJsonBodies
      ? "    const telemetry = attachPageTelemetry(page, true);"
      : "    const telemetry = attachPageTelemetry(page);"
  );
  lines.push(
    `    await page.goto(triggerUrl, { waitUntil: ${safeJsonLiteral(spec.waitUntil)}, timeout: ${safeJsonLiteral(spec.timeoutMs)} });`
  );
  if (spec.networkCalls.length > 0) {
    emitNetworkCallAssertions(lines, spec.networkCalls);
  }
  lines.push("  });");
  lines.push("");
}

function emitHttpTest(lines: string[], spec: PreparedHttpSpec): void {
  const label = `${spec.id}: ${spec.description}`;
  const sendBody = spec.hasBody && spec.method !== "GET" && spec.method !== "HEAD";
  lines.push(`  test(${safeJsonLiteral(label)}, async ({ request }) => {`);
  lines.push(`    const baseTarget = resolveTarget("http", ${safeJsonLiteral(spec.defaultTarget)});`);
  lines.push(
    Object.keys(spec.query).length > 0
      ? `    const url = resolveUrl(baseTarget, ${safeJsonLiteral(spec.path)}, ${safeJsonLiteral(spec.query)});`
      : `    const url = resolveUrl(baseTarget, ${safeJsonLiteral(spec.path)});`
  );
  lines.push(`    const headers = applyAuthHeaders(${safeJsonLiteral(spec.headers)});`);
  if (sendBody) {
    lines.push(`    const data = ${safeJsonLiteral(spec.body)};`);
    lines.push('    if (typeof data !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {');
    lines.push('      headers["content-type"] = "application/json";');
    lines.push("    }");
  }
  lines.push("    const startedAt = Date.now();");
  lines.push("    const response = await request.fetch(url, {");
  lines.push(`      method: ${safeJsonLiteral(spec.method)},`);
  lines.push("      headers,");
  if (sendBody) {
    lines.push("      data,");
  }
  lines.push(`      timeout: ${safeJsonLiteral(spec.timeoutMs)}`);
  lines.push("    });");
  lines.push("    const durationMs = Date.now() - startedAt;");
  lines.push("    const bodyText = await response.text();");

  if (spec.status !== undefined) {
    if (Array.isArray(spec.status)) {
      lines.push(`    expect(${safeJsonLiteral(spec.status)}).toContain(response.status());`);
    } else {
      lines.push(`    expect(response.status()).toBe(${safeJsonLiteral(spec.status)});`);
    }
  }
  if (spec.maxLatencyMs !== undefined) {
    lines.push(`    expect(durationMs).toBeLessThanOrEqual(${safeJsonLiteral(spec.maxLatencyMs)});`);
  }
  if (Object.keys(spec.expectedHeaders).length > 0) {
    lines.push("    const responseHeaders = response.headers();");
    for (const [hdrKey, hdrVal] of Object.entries(spec.expectedHeaders)) {
      lines.push("    {");
      lines.push(
        `      const actualHeader = Object.entries(responseHeaders).find(([k]) => k.toLowerCase() === ${safeJsonLiteral(hdrKey.toLowerCase())})?.[1];`
      );
      lines.push("      expect(actualHeader).toBeDefined();");
      lines.push(`      expect((actualHeader ?? "").toLowerCase()).toContain(${safeJsonLiteral(hdrVal.toLowerCase())});`);
      lines.push("    }");
    }
  }
  if (spec.bodyExact !== undefined) {
    lines.push(`    expect(bodyText).toBe(${safeJsonLiteral(spec.bodyExact)});`);
  }
  for (const needle of spec.bodyContains) {
    lines.push(`    expect(bodyText).toContain(${safeJsonLiteral(needle)});`);
  }

  const needsJson = spec.jsonSchema !== undefined || spec.jsonSubset !== undefined || spec.jsonPaths.length > 0;
  if (needsJson) {
    lines.push("    const parsedJson: unknown = JSON.parse(bodyText);");
    if (spec.jsonSchema !== undefined) {
      lines.push(`    expect(validateSchema(${safeJsonLiteral(spec.jsonSchema)}, parsedJson)).toEqual([]);`);
    }
    if (spec.jsonSubset !== undefined) {
      lines.push(`    expect(matchesJsonSubset(parsedJson, ${safeJsonLiteral(spec.jsonSubset)})).toBe(true);`);
    }
    for (const jp of spec.jsonPaths) {
      lines.push("    {");
      lines.push(`      const q = queryJsonPath(parsedJson, ${safeJsonLiteral(jp.path)});`);
      lines.push("      expect(q.found).toBe(true);");
      if (Object.prototype.hasOwnProperty.call(jp, "equals")) {
        lines.push(`      expect(q.value).toEqual(${safeJsonLiteral(jp.equals)});`);
      } else if (typeof jp.matches === "string") {
        lines.push(`      expect(String(q.value)).toMatch(new RegExp(${safeJsonLiteral(jp.matches)}));`);
      }
      lines.push("    }");
    }
  }
  lines.push("  });");
  lines.push("");
}

export function exportPlaywrightTests(
  contract: ContractV02,
  options: ExportPlaywrightOptions = {}
): ExportPlaywrightResult {
  validateContractInput(contract);

  const includeSkippedComments = options.includeSkippedComments !== false;
  let excludedHoldoutCount = 0;
  const skippedIds: string[] = [];
  const specs: PreparedPlaywrightSpec[] = [];

  for (const inv of contract.invariants) {
    if (inv.holdout === true) {
      excludedHoldoutCount += 1;
      continue;
    }
    const prepared = prepareInvariant(contract, inv, options.target);
    if (!prepared) {
      skippedIds.push(inv.id);
      continue;
    }
    specs.push(prepared);
  }

  const defaultTarget = resolveDefaultTargetForContract(contract, options.target);
  const suiteName = sanitizeComment(contract.target?.name || "vibecode-contract");
  const lines: string[] = [];

  lines.push(`// Standalone Playwright test suite generated from contract "${suiteName}".`);
  lines.push("// Zero runtime dependency on vibecode-anything.");
  if (
    typeof options.contractPath === "string" &&
    options.contractPath.trim() &&
    !/\.vibecode-vault/i.test(options.contractPath)
  ) {
    lines.push(`// Source contract: ${sanitizeComment(options.contractPath)}`);
  }
  if (excludedHoldoutCount > 0) {
    lines.push(`// Excluded ${excludedHoldoutCount} holdout invariant(s) (never exported to standalone tests).`);
  }
  if (includeSkippedComments && skippedIds.length > 0) {
    const safeSkipped = skippedIds.map((id) => sanitizeComment(id, 64)).join(", ");
    lines.push(`// Skipped ${skippedIds.length} unsupported invariant(s): ${safeSkipped}`);
    lines.push('// Run "vibecode-anything verify" for non-Playwright invariants (CLI, visual, video, repo).');
  }
  lines.push(
    "// Runtime env hooks: VIBECODE_TARGET (override base URL), VIBECODE_AUTH_HEADER (\"Key: Value\"), VIBECODE_STORAGE_STATE (Playwright storageState path)."
  );
  lines.push("");
  lines.push('import { test, expect } from "@playwright/test";');
  lines.push("");
  lines.push(`const DEFAULT_TARGET = ${safeJsonLiteral(defaultTarget)};`);
  lines.push("const BASE_TARGET = (process.env.VIBECODE_TARGET || DEFAULT_TARGET).trim();");
  lines.push("");
  lines.push("if (process.env.VIBECODE_STORAGE_STATE) {");
  lines.push("  test.use({ storageState: process.env.VIBECODE_STORAGE_STATE });");
  lines.push("}");
  lines.push("");

  emitPlaywrightHelpers(lines, specs);

  const suiteTitle = sanitizeFreeText(contract.target?.name || "vibecode-contract");
  lines.push(`test.describe(${safeJsonLiteral(suiteTitle)}, () => {`);
  for (const spec of specs) {
    if (spec.type === "web_route") {
      emitWebRouteTest(lines, spec);
    } else if (spec.type === "web_flow") {
      emitWebFlowTest(lines, spec);
    } else if (spec.type === "web_network") {
      emitWebNetworkTest(lines, spec);
    } else {
      emitHttpTest(lines, spec);
    }
  }
  lines.push("});");
  lines.push("");

  return {
    format: "playwright",
    suggestedFilename: SUGGESTED_FILENAME,
    code: lines.join("\n"),
    exportedCount: specs.length,
    skippedCount: skippedIds.length,
    skippedIds,
    excludedHoldoutCount
  };
}

export function writePlaywrightTests(
  contract: ContractV02,
  options: WritePlaywrightOptions
): WritePlaywrightResult {
  if (
    !isRecord(options) ||
    typeof options.outPath !== "string" ||
    !options.outPath.trim() ||
    options.outPath.includes("\0")
  ) {
    throw new VibecodeError("CONTRACT_INVALID", "writePlaywrightTests requires a valid non-empty outPath.");
  }

  const result = exportPlaywrightTests(contract, options);
  const resolvedOut = path.resolve(options.outPath.trim());
  const parentDir = path.dirname(resolvedOut);
  fs.mkdirSync(parentDir, { recursive: true });

  const tmpPath = path.join(
    parentDir,
    `.${path.basename(resolvedOut)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );

  try {
    fs.writeFileSync(tmpPath, result.code, "utf8");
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
