import { VibecodeError } from "./errors.js";
import { exportPlaywrightTests } from "./playwright-exporter.js";
import {
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isRecordSafe,
  isSensitiveHeaderName as sharedIsSensitiveHeaderName,
  isSensitiveQueryParamName,
  redactSensitiveTextWithOptions,
  redactVaultPaths
} from "./security.js";
import { writeExportOutputFile } from "./store.js";
import { isSensitiveHeader } from "../ingestors/trace.js";
import type {
  ContractV02,
  HttpWorkflowCallbackSpec,
  HttpWorkflowHmacSpec,
  HttpWorkflowPollSpec,
  Invariant,
  InvariantExpected,
  InvariantInput,
  JsonPathAssertion,
  JsonSchema,
  NormalizeMode,
  RepoExportEntry,
  WebLandmark
} from "./types.js";

export type TestExportFormat = "node-test" | "vitest" | "pytest" | "shell" | "playwright";

export interface ExportTestsOptions {
  format?: TestExportFormat;
  target?: string;
  contractPath?: string;
  includeSkippedComments?: boolean;
}

export interface ExportTestsResult {
  format: TestExportFormat;
  suggestedFilename: string;
  code: string;
  exportedCount: number;
  skippedCount: number;
  skippedIds: string[];
  excludedHoldoutCount: number;
}

export interface WriteExportedTestsOptions extends ExportTestsOptions {
  outPath: string;
}

export interface WriteExportedTestsResult extends ExportTestsResult {
  outPath: string;
}

type ExportableType = "command" | "http" | "http_stream" | "http_workflow" | "web_route" | "repo_exports";

const VALID_FORMATS = new Set<string>(["node-test", "vitest", "pytest", "shell", "playwright"]);

const SUGGESTED_FILENAMES: Record<TestExportFormat, string> = {
  "node-test": "vibecode-contract.test.mjs",
  vitest: "vibecode-contract.test.ts",
  pytest: "test_vibecode_contract.py",
  shell: "vibecode-contract.sh",
  playwright: "vibecode-contract.spec.ts"
};

const EXPORTABLE_TYPES = new Set<string>(["command", "http", "http_stream", "http_workflow", "web_route", "repo_exports"]);
const HTTP_METHOD_RE = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/;

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]auth[_-]token|secret|client[_-]?secret|password|passwd|auth|jwt|session[_-]?id|sig|signature|private[_-]?key)$/i;

const EXTRA_SENSITIVE_HEADER_RE =
  /^(?:api[_-]?key|apikey|x[_-]api[_-]?key|x[_-]auth[_-]?token|x[_-]access[_-]?token|x[_-]session[_-]?token|x[_-]secret)$/i;

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|AUTH_HEADER|AUTHORIZATION|COOKIE)(?:$|_)/i;

const VAULT_PATH_RE = /(?:[A-Za-z]:)?[^\s"'`<>]*\.vibecode-vault[^\s"'`<>]*/gi;
const URL_IN_TEXT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const URL_BASIC_AUTH_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;
const BEARER_OR_BASIC_VALUE_RE = /^\s*(?:bearer|basic)\s+\S+/i;
const INLINE_AUTH_TOKEN_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

interface SanitizedHeadersResult {
  headers: Record<string, string>;
  hadSensitiveHeaders: boolean;
}

interface PreparedCommandSpec {
  id: string;
  description: string;
  type: "command";
  defaultTarget: string;
  args: string[];
  stdin: string | null;
  env: Record<string, string>;
  cwd: string | null;
  timeoutMs: number;
  normalize: NormalizeMode[];
  exitCode?: number | number[];
  stdoutExact?: string;
  stdoutContains: string[];
  stdoutNotContains: string[];
  stdoutRegex: string[];
  stderrExact?: string;
  stderrContains: string[];
  goldenStdout?: string;
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths: JsonPathAssertion[];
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
  hadSensitiveHeaders: boolean;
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

interface PreparedStreamEventSpec {
  event?: string;
  dataExact?: string;
  dataContains?: string;
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths: JsonPathAssertion[];
}

interface PreparedHttpStreamSpec {
  id: string;
  description: string;
  type: "http_stream";
  defaultTarget: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  hadSensitiveHeaders: boolean;
  body: unknown;
  hasBody: boolean;
  format: "sse" | "ndjson" | "auto";
  timeoutMs: number;
  maxBytes: number;
  maxEventsCap?: number;
  status?: number | number[];
  expectedHeaders: Record<string, string>;
  normalize: NormalizeMode[];
  minEvents?: number;
  maxEvents?: number;
  maxDurationMs?: number;
  forbidMalformedEvents: boolean;
  orderedEvents: PreparedStreamEventSpec[];
  terminalEvent?: PreparedStreamEventSpec;
}

interface PreparedWebRouteSpec {
  id: string;
  description: string;
  type: "web_route";
  defaultTarget: string;
  routePath: string;
  headers: Record<string, string>;
  hadSensitiveHeaders: boolean;
  timeoutMs: number;
  status?: number | number[];
  titleContains?: string;
  bodyContains: string[];
  landmarks: WebLandmark[];
}

interface PreparedRepoExportsSpec {
  id: string;
  description: string;
  type: "repo_exports";
  defaultTarget: string;
  filesPresent: string[];
  modulePath: string | null;
  exports: RepoExportEntry[];
}

interface PreparedWorkflowHmacSpec {
  header: string;
  secretVar?: string;
  secretTemplate?: string;
  missingSecretRef?: boolean;
  algorithm: "sha256" | "sha1" | "sha512";
  prefix?: string;
  encoding: "hex" | "base64";
  format: "raw" | "github" | "stripe";
  timestampHeader?: string;
  timestampSec?: number;
  toleranceSec?: number;
}

interface PreparedWorkflowStepExpected {
  status?: number | number[];
  maxLatencyMs?: number;
  headers: Record<string, string>;
  bodyExact?: string;
  bodyContains: string[];
  jsonSchema?: JsonSchema;
  jsonSubset?: unknown;
  jsonPaths: JsonPathAssertion[];
}

interface PreparedWorkflowStepSpec {
  id: string;
  method: string;
  path?: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  hadSensitiveHeaders: boolean;
  body: unknown;
  hasBody: boolean;
  timeoutMs?: number;
  extract: Record<string, string>;
  expected?: PreparedWorkflowStepExpected;
  poll?: HttpWorkflowPollSpec;
  callback?: {
    method: string;
    path: string;
    timeoutMs?: number;
    hmac?: PreparedWorkflowHmacSpec;
  };
  hmacSign?: PreparedWorkflowHmacSpec;
}

interface PreparedHttpWorkflowSpec {
  id: string;
  description: string;
  type: "http_workflow";
  defaultTarget: string;
  steps: PreparedWorkflowStepSpec[];
  finallySteps: PreparedWorkflowStepSpec[];
  vars: Record<string, string>;
  cookieJar: boolean;
  timeoutMs: number;
  callbackServer: boolean;
  hadSensitiveHeaders: boolean;
  usesCallback: boolean;
  usesHmac: boolean;
}

type PreparedSpec =
  | PreparedCommandSpec
  | PreparedHttpSpec
  | PreparedHttpStreamSpec
  | PreparedHttpWorkflowSpec
  | PreparedWebRouteSpec
  | PreparedRepoExportsSpec;

const isRecord = isRecordSafe;

function isSensitiveHeaderName(name: string): boolean {
  const trimmed = String(name).trim();
  return isSensitiveHeader(trimmed) || sharedIsSensitiveHeaderName(trimmed);
}

function isSensitiveQueryName(name: string): boolean {
  return isSensitiveQueryParamName(name);
}

function isVaultPathLike(raw: string): boolean {
  return /\.vibecode-vault/i.test(raw) || isInsideVaultDirectory(raw);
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
      safeParams.append(k, redactSensitiveTextWithOptions(redactVaultPaths(v), { vaultToken: "[REDACTED_VAULT_PATH]" }));
    }
    const serialized = safeParams.toString();
    parsed.search = serialized ? `?${serialized}` : "";
    return redactSensitiveTextWithOptions(parsed.toString(), { vaultToken: "[REDACTED_VAULT_PATH]" });
  } catch {
    return redactSensitiveTextWithOptions(withoutBasicAuth, { vaultToken: "[REDACTED_VAULT_PATH]" });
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
  if (qIdx < 0) return redactSensitiveTextWithOptions(withoutAuth, { vaultToken: "[REDACTED_VAULT_PATH]" });
  const hashIdx = withoutAuth.indexOf("#", qIdx);
  const basePath = withoutAuth.slice(0, qIdx);
  const rawQuery = hashIdx >= 0 ? withoutAuth.slice(qIdx + 1, hashIdx) : withoutAuth.slice(qIdx + 1);
  const hashPart = hashIdx >= 0 ? withoutAuth.slice(hashIdx) : "";
  const rawParams = new URLSearchParams(rawQuery);
  const safeParams = new URLSearchParams();
  for (const [k, v] of rawParams.entries()) {
    if (isSensitiveQueryName(k)) continue;
    safeParams.append(k, redactSensitiveTextWithOptions(redactVaultPaths(v), { vaultToken: "[REDACTED_VAULT_PATH]" }));
  }
  const serialized = safeParams.toString();
  return redactSensitiveTextWithOptions(
    `${basePath}${serialized ? `?${serialized}` : ""}${hashPart}`,
    { vaultToken: "[REDACTED_VAULT_PATH]" }
  );
}

function sanitizeFreeText(text: string): string {
  const noVault = redactVaultPaths(text);
  const noUrls = noVault.replace(URL_IN_TEXT_RE, (match) => sanitizeUrlString(match));
  const noAuth = noUrls.replace(URL_BASIC_AUTH_RE, "$1");
  const noInline = noAuth.replace(INLINE_AUTH_TOKEN_RE, "$1 [REDACTED]");
  return redactSensitiveTextWithOptions(noInline, { vaultToken: "[REDACTED_VAULT_PATH]" });
}

function sanitizeComment(text: string, maxLen = 220): string {
  const sanitized = sanitizeFreeText(text)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, " ")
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
  if (isVaultPathLike(trimmed)) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return sanitizeUrlString(trimmed);
  }
  return sanitizeFreeText(trimmed);
}

function sanitizeHeaders(rawHeaders: Record<string, string> | undefined): SanitizedHeadersResult {
  const headers: Record<string, string> = {};
  let hadSensitiveHeaders = false;
  if (!isRecord(rawHeaders)) {
    return { headers, hadSensitiveHeaders };
  }
  for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    if (
      isSensitiveHeaderName(key) ||
      strVal.trim() === "[REDACTED]" ||
      BEARER_OR_BASIC_VALUE_RE.test(strVal)
    ) {
      hadSensitiveHeaders = true;
      continue;
    }
    headers[key] = sanitizeFreeText(strVal);
  }
  return { headers, hadSensitiveHeaders };
}

function sanitizeQueryRecord(rawQuery: Record<string, string | number | boolean> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(rawQuery)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawQuery)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    if (isSensitiveQueryName(key)) continue;
    out[key] = sanitizeFreeText(String(rawVal));
  }
  return out;
}

function sanitizeEnvRecord(rawEnv: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(rawEnv)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawEnv)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key) || isSensitiveQueryName(key)) continue;
    const strVal = String(rawVal);
    if (isVaultPathLike(strVal) || BEARER_OR_BASIC_VALUE_RE.test(strVal)) continue;
    out[key] = sanitizeFreeText(strVal);
  }
  return out;
}

function sanitizeDeepValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (typeof value === "string") return sanitizeFreeText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeepValue(item, depth + 1));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = sanitizeDeepValue(v, depth + 1);
    }
    return out;
  }
  return value;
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

function safePyString(value: string): string {
  const json = JSON.stringify(String(value)) ?? '""';
  return json
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/\x7f/g, "\\u007f");
}

function safePyLiteral(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "None";
  if (typeof value === "string") return safePyString(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => safePyLiteral(item)).join(", ")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${safePyString(k)}: ${safePyLiteral(v)}`);
    return `{${entries.join(", ")}}`;
  }
  return "None";
}

function safeShellSingleQuote(value: string): string {
  const clean = String(value).replace(/\0/g, "");
  const escaped = clean.replace(/'/g, "'\\''");
  const quoted = `'${escaped}'`;
  return quoted
    .replace(/\r/g, () => "'$'\\r''")
    .replace(/\n/g, () => "'$'\\n''")
    .replace(/\u2028/g, () => "'$'\\u2028''")
    .replace(/\u2029/g, () => "'$'\\u2029''");
}

function toStringArray(value: string | string[] | undefined): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

function normalizeNumericExpectation(raw: unknown): number | number[] | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (Array.isArray(raw)) {
    const nums = raw.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
    return nums.length > 0 ? nums : undefined;
  }
  return undefined;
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
    if (inv.type === "command") return k === "cli" || k === "command" || k === "script";
    if (inv.type === "http" || inv.type === "http_stream" || inv.type === "http_workflow") return k === "api" || k === "http" || k === "stream" || k === "web";
    if (inv.type === "web_route") return k === "web" || k === "url" || k === "api" || k === "http";
    if (inv.type === "repo_exports") return k === "repo";
    return k === inv.domain;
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

function prepareStreamEventRule(raw: unknown): PreparedStreamEventSpec | null {
  if (!isRecord(raw)) return null;
  const jsonPaths: JsonPathAssertion[] = Array.isArray(raw.jsonPaths)
    ? raw.jsonPaths
        .filter((jp): jp is JsonPathAssertion => isRecord(jp) && typeof jp.path === "string")
        .map((jp) => ({
          path: jp.path,
          ...(Object.prototype.hasOwnProperty.call(jp, "equals") ? { equals: sanitizeDeepValue(jp.equals) } : {}),
          ...(typeof jp.matches === "string" ? { matches: sanitizeFreeText(jp.matches) } : {})
        }))
    : [];
  return {
    ...(typeof raw.event === "string" ? { event: sanitizeFreeText(raw.event) } : {}),
    ...(typeof raw.dataExact === "string" ? { dataExact: sanitizeFreeText(raw.dataExact) } : {}),
    ...(typeof raw.dataContains === "string" ? { dataContains: sanitizeFreeText(raw.dataContains) } : {}),
    ...(isRecord(raw.jsonSchema) ? { jsonSchema: sanitizeDeepValue(raw.jsonSchema) as JsonSchema } : {}),
    ...(raw.jsonSubset !== undefined ? { jsonSubset: sanitizeDeepValue(raw.jsonSubset) } : {}),
    jsonPaths
  };
}

function isWorkflowTemplateSafe(val: string): boolean {
  if (!val.includes("{{")) return false;
  const stripped = val.replace(/\{\{[^{}]+\}\}/g, "");
  return (
    !isVaultPathLike(val) &&
    !isVaultPathLike(stripped) &&
    !BEARER_OR_BASIC_VALUE_RE.test(stripped) &&
    redactSensitiveTextWithOptions(stripped, { vaultToken: "[REDACTED_VAULT_PATH]" }) === stripped
  );
}

function collectTemplateVarNames(text: string, out: Set<string>): void {
  const re = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.add(m[1]);
  }
}

function collectWorkflowSensitiveVarNames(steps: readonly PreparedWorkflowStepSpec[]): Set<string> {
  const names = new Set<string>();
  const scanHmac = (h: PreparedWorkflowHmacSpec | undefined): void => {
    if (!h) return;
    if (h.secretVar) names.add(h.secretVar);
    if (h.secretTemplate) collectTemplateVarNames(h.secretTemplate, names);
  };
  for (const step of steps) {
    scanHmac(step.hmacSign);
    scanHmac(step.callback?.hmac);
    for (const [hk, hv] of Object.entries(step.headers)) {
      if (isSensitiveHeaderName(hk) || BEARER_OR_BASIC_VALUE_RE.test(hv.replace(/\{\{[^{}]+\}\}/g, ""))) {
        collectTemplateVarNames(hv, names);
      }
    }
    for (const [qk, qv] of Object.entries(step.query)) {
      if (isSensitiveQueryName(qk)) {
        collectTemplateVarNames(qv, names);
      }
    }
  }
  return names;
}

function sanitizeWorkflowHeaders(rawHeaders: Record<string, string> | undefined): SanitizedHeadersResult {
  const headers: Record<string, string> = {};
  let hadSensitiveHeaders = false;
  if (!isRecord(rawHeaders)) return { headers, hadSensitiveHeaders };
  for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
    const key = rawKey.trim();
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype" || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    if (isWorkflowTemplateSafe(strVal)) {
      headers[key] = strVal;
      continue;
    }
    if (
      isSensitiveHeaderName(key) ||
      strVal.trim() === "[REDACTED]" ||
      BEARER_OR_BASIC_VALUE_RE.test(strVal)
    ) {
      hadSensitiveHeaders = true;
      continue;
    }
    headers[key] = sanitizeFreeText(strVal);
  }
  return { headers, hadSensitiveHeaders };
}

function sanitizeWorkflowQueryRecord(rawQuery: Record<string, string | number | boolean> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(rawQuery)) return out;
  for (const [rawKey, rawVal] of Object.entries(rawQuery)) {
    const key = rawKey.trim();
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype" || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    if (isWorkflowTemplateSafe(strVal)) {
      out[key] = strVal;
      continue;
    }
    if (isSensitiveQueryName(key)) continue;
    out[key] = sanitizeFreeText(strVal);
  }
  return out;
}

function sanitizeWorkflowDeepValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (typeof value === "string") {
    return isWorkflowTemplateSafe(value) ? value : sanitizeFreeText(value);
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeWorkflowDeepValue(item, depth + 1));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = sanitizeWorkflowDeepValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function prepareWorkflowHmacSpec(raw: unknown): PreparedWorkflowHmacSpec | undefined {
  if (!isRecord(raw) || typeof raw.header !== "string") return undefined;
  const header = raw.header.trim();
  if (!header || STRICT_CONTROL_CHARS_RE.test(raw.header) || !HTTP_HEADER_NAME_RE.test(header) || isForbiddenObjectKey(header)) {
    return undefined;
  }
  if (raw.prefix !== undefined && (typeof raw.prefix !== "string" || STRICT_CONTROL_CHARS_RE.test(raw.prefix))) {
    return undefined;
  }
  let secretVar: string | undefined;
  if (raw.secretVar !== undefined) {
    if (typeof raw.secretVar !== "string" || STRICT_CONTROL_CHARS_RE.test(raw.secretVar)) return undefined;
    const trimmedVar = raw.secretVar.trim();
    if (trimmedVar) {
      if (isForbiddenObjectKey(trimmedVar)) return undefined;
      secretVar = trimmedVar;
    }
  }
  let timestampHeader: string | undefined;
  if (raw.timestampHeader !== undefined) {
    if (typeof raw.timestampHeader !== "string" || STRICT_CONTROL_CHARS_RE.test(raw.timestampHeader)) return undefined;
    const trimmedTs = raw.timestampHeader.trim();
    if (trimmedTs) {
      if (!HTTP_HEADER_NAME_RE.test(trimmedTs) || isForbiddenObjectKey(trimmedTs)) return undefined;
      timestampHeader = trimmedTs;
    }
  }
  const algRaw = typeof raw.algorithm === "string" ? raw.algorithm : "sha256";
  const algorithm: "sha256" | "sha1" | "sha512" =
    algRaw === "sha1" || algRaw === "sha512" ? algRaw : "sha256";
  const encRaw = typeof raw.encoding === "string" ? raw.encoding : "hex";
  const encoding: "hex" | "base64" = encRaw === "base64" ? "base64" : "hex";
  const fmtRaw = typeof raw.format === "string" ? raw.format : "raw";
  const format: "raw" | "github" | "stripe" =
    fmtRaw === "github" || fmtRaw === "stripe" ? fmtRaw : "raw";
  const rawSecret = typeof raw.secret === "string" ? raw.secret.trim() : undefined;
  const secretTemplate =
    !secretVar && rawSecret && isWorkflowTemplateSafe(rawSecret) ? rawSecret : undefined;
  const missingSecretRef = !secretVar && !secretTemplate;

  return {
    header,
    ...(secretVar ? { secretVar } : {}),
    ...(secretTemplate ? { secretTemplate } : {}),
    ...(missingSecretRef ? { missingSecretRef: true } : {}),
    algorithm,
    ...(typeof raw.prefix === "string" ? { prefix: raw.prefix } : {}),
    encoding,
    format,
    ...(timestampHeader ? { timestampHeader } : {}),
    ...(typeof raw.timestampSec === "number" && Number.isFinite(raw.timestampSec) && raw.timestampSec >= 0
      ? { timestampSec: Math.floor(raw.timestampSec) }
      : {}),
    ...(typeof raw.toleranceSec === "number" && Number.isFinite(raw.toleranceSec) && raw.toleranceSec >= 0
      ? { toleranceSec: Math.floor(raw.toleranceSec) }
      : {})
  };
}

function prepareWorkflowStep(rawStep: unknown): PreparedWorkflowStepSpec | null {
  if (!isRecord(rawStep) || typeof rawStep.id !== "string" || !rawStep.id.trim()) return null;
  const id = rawStep.id.trim();
  if (id === "__proto__" || id === "constructor" || id === "prototype") return null;

  const hasCallback = isRecord(rawStep.callback);
  if (!hasCallback && typeof rawStep.path !== "string") return null;

  const reqHeaders = sanitizeWorkflowHeaders(isRecord(rawStep.headers) ? (rawStep.headers as Record<string, string>) : undefined);
  const query = sanitizeWorkflowQueryRecord(
    isRecord(rawStep.query) ? (rawStep.query as Record<string, string | number | boolean>) : undefined
  );

  const extract: Record<string, string> = {};
  if (isRecord(rawStep.extract)) {
    for (const [k, v] of Object.entries(rawStep.extract)) {
      const varName = k.trim();
      if (!varName || varName === "__proto__" || varName === "constructor" || varName === "prototype") continue;
      if (typeof v === "string" && v.trim()) {
        extract[varName] = v.trim();
      }
    }
  }

  let expectedSpec: PreparedWorkflowStepExpected | undefined;
  if (isRecord(rawStep.expected)) {
    const exp = rawStep.expected;
    const expHeaders = sanitizeWorkflowHeaders(isRecord(exp.headers) ? (exp.headers as Record<string, string>) : undefined);
    const jsonPaths: JsonPathAssertion[] = Array.isArray(exp.jsonPaths)
      ? exp.jsonPaths
          .filter((jp): jp is JsonPathAssertion => isRecord(jp) && typeof jp.path === "string")
          .map((jp) => ({
            path: jp.path,
            ...(Object.prototype.hasOwnProperty.call(jp, "equals") ? { equals: sanitizeWorkflowDeepValue(jp.equals) } : {}),
            ...(typeof jp.matches === "string" ? { matches: sanitizeFreeText(jp.matches) } : {})
          }))
      : [];
    const status = normalizeNumericExpectation(exp.status);
    expectedSpec = {
      ...(status !== undefined ? { status } : {}),
      ...(typeof exp.maxLatencyMs === "number" && Number.isFinite(exp.maxLatencyMs) ? { maxLatencyMs: exp.maxLatencyMs } : {}),
      headers: expHeaders.headers,
      ...(exp.bodyExact !== undefined ? { bodyExact: sanitizeFreeText(String(exp.bodyExact)) } : {}),
      bodyContains: toStringArray(exp.bodyContains as string | string[] | undefined).map((s) => (isWorkflowTemplateSafe(s) ? s : sanitizeFreeText(s))),
      ...(isRecord(exp.jsonSchema) ? { jsonSchema: sanitizeWorkflowDeepValue(exp.jsonSchema) as JsonSchema } : {}),
      ...(exp.jsonSubset !== undefined ? { jsonSubset: sanitizeWorkflowDeepValue(exp.jsonSubset) } : {}),
      jsonPaths
    };
  }

  let pollSpec: HttpWorkflowPollSpec | undefined;
  if (isRecord(rawStep.poll)) {
    const p = rawStep.poll;
    const untilStatus = normalizeNumericExpectation(p.untilStatus);
    const untilJsonPath: JsonPathAssertion[] | undefined = Array.isArray(p.untilJsonPath)
      ? p.untilJsonPath
          .filter((jp): jp is JsonPathAssertion => isRecord(jp) && typeof jp.path === "string")
          .map((jp) => ({
            path: jp.path,
            ...(Object.prototype.hasOwnProperty.call(jp, "equals") ? { equals: sanitizeWorkflowDeepValue(jp.equals) } : {}),
            ...(typeof jp.matches === "string" ? { matches: sanitizeFreeText(jp.matches) } : {})
          }))
      : undefined;
    const untilBodyContains =
      typeof p.untilBodyContains === "string"
        ? (isWorkflowTemplateSafe(p.untilBodyContains) ? p.untilBodyContains : sanitizeFreeText(p.untilBodyContains))
        : Array.isArray(p.untilBodyContains)
          ? p.untilBodyContains
              .filter((s): s is string => typeof s === "string")
              .map((s) => (isWorkflowTemplateSafe(s) ? s : sanitizeFreeText(s)))
          : undefined;
    pollSpec = {
      ...(typeof p.intervalMs === "number" && Number.isFinite(p.intervalMs) && p.intervalMs > 0 ? { intervalMs: p.intervalMs } : {}),
      ...(typeof p.maxAttempts === "number" && Number.isFinite(p.maxAttempts) && p.maxAttempts > 0 ? { maxAttempts: p.maxAttempts } : {}),
      ...(typeof p.maxDurationMs === "number" && Number.isFinite(p.maxDurationMs) && p.maxDurationMs > 0 ? { maxDurationMs: p.maxDurationMs } : {}),
      ...(untilStatus !== undefined ? { untilStatus } : {}),
      ...(untilJsonPath !== undefined ? { untilJsonPath } : {}),
      ...(untilBodyContains !== undefined ? { untilBodyContains } : {})
    };
  }

  let callbackSpec: PreparedWorkflowStepSpec["callback"];
  if (hasCallback) {
    const cb = rawStep.callback as HttpWorkflowCallbackSpec;
    if (cb.method !== undefined && (typeof cb.method !== "string" || STRICT_CONTROL_CHARS_RE.test(cb.method))) {
      return null;
    }
    const cbMethod = typeof cb.method === "string" && cb.method.trim() ? cb.method.trim().toUpperCase() : "POST";
    if (!HTTP_METHOD_RE.test(cbMethod)) return null;
    const rawCbPath = typeof cb.path === "string" ? cb.path : typeof rawStep.path === "string" ? rawStep.path : "/";
    const cbHmac = prepareWorkflowHmacSpec(cb.hmac);
    callbackSpec = {
      method: cbMethod,
      path: sanitizePathWithQuery(rawCbPath),
      ...(typeof cb.timeoutMs === "number" && Number.isFinite(cb.timeoutMs) && cb.timeoutMs > 0 ? { timeoutMs: cb.timeoutMs } : {}),
      ...(cbHmac ? { hmac: cbHmac } : {})
    };
  }

  const hmacSign = prepareWorkflowHmacSpec(rawStep.hmacSign);
  const hasBody = rawStep.body !== undefined && rawStep.body !== null;
  if (rawStep.method !== undefined && (typeof rawStep.method !== "string" || STRICT_CONTROL_CHARS_RE.test(rawStep.method))) {
    return null;
  }
  const rawMethod = typeof rawStep.method === "string" && rawStep.method.trim()
    ? rawStep.method.trim().toUpperCase()
    : hasCallback
      ? callbackSpec!.method
      : "GET";
  if (!HTTP_METHOD_RE.test(rawMethod)) return null;

  const rawPath = typeof rawStep.path === "string" ? rawStep.path : undefined;
  const safePath = rawPath !== undefined
    ? (isWorkflowTemplateSafe(rawPath) ? rawPath.trim() : sanitizePathWithQuery(rawPath))
    : undefined;

  return {
    id,
    method: rawMethod,
    ...(safePath !== undefined ? { path: safePath } : {}),
    query,
    headers: reqHeaders.headers,
    hadSensitiveHeaders: reqHeaders.hadSensitiveHeaders,
    body: hasBody ? sanitizeWorkflowDeepValue(rawStep.body) : null,
    hasBody,
    ...(typeof rawStep.timeoutMs === "number" && Number.isFinite(rawStep.timeoutMs) && rawStep.timeoutMs > 0
      ? { timeoutMs: rawStep.timeoutMs }
      : {}),
    extract,
    ...(expectedSpec ? { expected: expectedSpec } : {}),
    ...(pollSpec ? { poll: pollSpec } : {}),
    ...(callbackSpec ? { callback: callbackSpec } : {}),
    ...(hmacSign ? { hmacSign } : {})
  };
}

function prepareInvariant(
  contract: ContractV02,
  inv: Invariant,
  explicitTarget?: string,
  format?: TestExportFormat
): PreparedSpec | null {
  if (!EXPORTABLE_TYPES.has(inv.type)) return null;
  if ((inv.type === "http_stream" || inv.type === "http_workflow") && format !== "node-test" && format !== "vitest") {
    return null;
  }
  const input: InvariantInput = isRecord(inv.input) ? inv.input : {};
  const expected: InvariantExpected = isRecord(inv.expected) ? inv.expected : {};
  const defaultTarget = resolveInvariantDefaultTarget(contract, inv, explicitTarget);
  const safeId = sanitizeFreeText(inv.id);
  const safeDesc = sanitizeFreeText(inv.description || inv.id);

  if (inv.type === "command") {
    const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    const safeCwd = rawCwd && rawCwd !== "." && !isVaultPathLike(rawCwd) ? sanitizeFreeText(rawCwd) : null;
    const args = Array.isArray(input.args) ? input.args.map((a) => sanitizeFreeText(String(a))) : [];
    const normalize = Array.isArray(expected.normalize)
      ? expected.normalize.filter((m): m is NormalizeMode => typeof m === "string")
      : [];
    const jsonPaths: JsonPathAssertion[] = Array.isArray(expected.jsonPaths)
      ? expected.jsonPaths
          .filter((jp): jp is JsonPathAssertion => isRecord(jp) && typeof jp.path === "string")
          .map((jp) => ({
            path: jp.path,
            ...(Object.prototype.hasOwnProperty.call(jp, "equals") ? { equals: sanitizeDeepValue(jp.equals) } : {}),
            ...(typeof jp.matches === "string" ? { matches: sanitizeFreeText(jp.matches) } : {})
          }))
      : [];
    const exitCode = normalizeNumericExpectation(expected.exitCode);

    return {
      id: safeId,
      description: safeDesc,
      type: "command",
      defaultTarget,
      args,
      stdin: input.stdin !== undefined && input.stdin !== null ? sanitizeFreeText(String(input.stdin)) : null,
      env: sanitizeEnvRecord(input.env),
      cwd: safeCwd,
      timeoutMs: typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 10000,
      normalize,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(expected.stdoutExact !== undefined && expected.stdoutExact !== null
        ? { stdoutExact: sanitizeFreeText(String(expected.stdoutExact)) }
        : {}),
      stdoutContains: toStringArray(expected.stdoutContains).map(sanitizeFreeText),
      stdoutNotContains: toStringArray(expected.stdoutNotContains).map(sanitizeFreeText),
      stdoutRegex: toStringArray(expected.stdoutRegex).map(sanitizeFreeText),
      ...(expected.stderrExact !== undefined && expected.stderrExact !== null
        ? { stderrExact: sanitizeFreeText(String(expected.stderrExact)) }
        : {}),
      stderrContains: toStringArray(expected.stderrContains).map(sanitizeFreeText),
      ...(expected.goldenStdout !== undefined && expected.goldenStdout !== null
        ? { goldenStdout: sanitizeFreeText(String(expected.goldenStdout)) }
        : {}),
      ...(expected.jsonSchema ? { jsonSchema: sanitizeDeepValue(expected.jsonSchema) as JsonSchema } : {}),
      ...(expected.jsonSubset !== undefined ? { jsonSubset: sanitizeDeepValue(expected.jsonSubset) } : {}),
      jsonPaths
    };
  }

  if (inv.type === "http") {
    const reqHeaders = sanitizeHeaders(input.headers);
    const expHeaders = sanitizeHeaders(expected.headers);
    const jsonPaths: JsonPathAssertion[] = Array.isArray(expected.jsonPaths)
      ? expected.jsonPaths
          .filter((jp): jp is JsonPathAssertion => isRecord(jp) && typeof jp.path === "string")
          .map((jp) => ({
            path: jp.path,
            ...(Object.prototype.hasOwnProperty.call(jp, "equals") ? { equals: sanitizeDeepValue(jp.equals) } : {}),
            ...(typeof jp.matches === "string" ? { matches: sanitizeFreeText(jp.matches) } : {})
          }))
      : [];
    const status = normalizeNumericExpectation(expected.status);

    const hasBody = input.body !== undefined && input.body !== null;
    return {
      id: safeId,
      description: safeDesc,
      type: "http",
      defaultTarget,
      method: typeof input.method === "string" && input.method.trim() ? input.method.trim().toUpperCase() : "GET",
      path: sanitizePathWithQuery(typeof input.path === "string" ? input.path : "/"),
      query: sanitizeQueryRecord(input.query),
      headers: reqHeaders.headers,
      hadSensitiveHeaders: reqHeaders.hadSensitiveHeaders,
      body: hasBody ? sanitizeDeepValue(input.body) : null,
      hasBody,
      timeoutMs: typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 10000,
      ...(status !== undefined ? { status } : {}),
      ...(typeof expected.maxLatencyMs === "number" && Number.isFinite(expected.maxLatencyMs)
        ? { maxLatencyMs: expected.maxLatencyMs }
        : {}),
      expectedHeaders: expHeaders.headers,
      ...(expected.bodyExact !== undefined ? { bodyExact: sanitizeFreeText(String(expected.bodyExact)) } : {}),
      bodyContains: toStringArray(expected.bodyContains).map(sanitizeFreeText),
      ...(expected.jsonSchema ? { jsonSchema: sanitizeDeepValue(expected.jsonSchema) as JsonSchema } : {}),
      ...(expected.jsonSubset !== undefined ? { jsonSubset: sanitizeDeepValue(expected.jsonSubset) } : {}),
      jsonPaths
    };
  }

  if (inv.type === "http_stream") {
    const reqHeaders = sanitizeHeaders(input.headers);
    const expHeaders = sanitizeHeaders(expected.headers);
    const status = normalizeNumericExpectation(expected.status);
    const normalize = Array.isArray(expected.normalize)
      ? expected.normalize.filter((m): m is NormalizeMode => typeof m === "string")
      : [];
    const rawFormat = typeof input.format === "string" ? input.format.trim().toLowerCase() : "auto";
    const streamFormat: "sse" | "ndjson" | "auto" =
      rawFormat === "sse" || rawFormat === "ndjson" ? rawFormat : "auto";
    const hasBody = input.body !== undefined && input.body !== null;
    const orderedEvents: PreparedStreamEventSpec[] = Array.isArray(expected.orderedEvents)
      ? expected.orderedEvents
          .map((item) => prepareStreamEventRule(item))
          .filter((item): item is PreparedStreamEventSpec => item !== null)
      : [];
    const terminalEvent = prepareStreamEventRule(expected.terminalEvent) ?? undefined;

    return {
      id: safeId,
      description: safeDesc,
      type: "http_stream",
      defaultTarget,
      method: typeof input.method === "string" && input.method.trim() ? input.method.trim().toUpperCase() : "GET",
      path: sanitizePathWithQuery(typeof input.path === "string" ? input.path : "/"),
      query: sanitizeQueryRecord(input.query),
      headers: reqHeaders.headers,
      hadSensitiveHeaders: reqHeaders.hadSensitiveHeaders,
      body: hasBody ? sanitizeDeepValue(input.body) : null,
      hasBody,
      format: streamFormat,
      timeoutMs: typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 10000,
      maxBytes: typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
        ? Math.floor(input.maxBytes)
        : 4 * 1024 * 1024,
      ...(typeof input.maxEvents === "number" && Number.isFinite(input.maxEvents) && input.maxEvents > 0
        ? { maxEventsCap: Math.floor(input.maxEvents) }
        : {}),
      ...(status !== undefined ? { status } : {}),
      expectedHeaders: expHeaders.headers,
      normalize,
      ...(typeof expected.minEvents === "number" && Number.isFinite(expected.minEvents)
        ? { minEvents: Math.floor(expected.minEvents) }
        : {}),
      ...(typeof expected.maxEvents === "number" && Number.isFinite(expected.maxEvents)
        ? { maxEvents: Math.floor(expected.maxEvents) }
        : {}),
      ...(typeof expected.maxDurationMs === "number" && Number.isFinite(expected.maxDurationMs)
        ? { maxDurationMs: expected.maxDurationMs }
        : {}),
      forbidMalformedEvents: expected.forbidMalformedEvents !== false,
      orderedEvents,
      ...(terminalEvent ? { terminalEvent } : {})
    };
  }

  if (inv.type === "http_workflow") {
    const rawSteps = Array.isArray(input.steps) ? input.steps : [];
    const preparedSteps = rawSteps.map((s) => prepareWorkflowStep(s)).filter((s): s is PreparedWorkflowStepSpec => s !== null);
    if (preparedSteps.length === 0) return null;
    const rawFinally = Array.isArray(input.finallySteps) ? input.finallySteps : [];
    const preparedFinally = rawFinally.map((s) => prepareWorkflowStep(s)).filter((s): s is PreparedWorkflowStepSpec => s !== null);
    const safeVars = sanitizeEnvRecord(isRecord(input.vars) ? (input.vars as Record<string, string>) : undefined);
    const allPrepared = [...preparedSteps, ...preparedFinally];
    const sensitiveWorkflowVarNames = collectWorkflowSensitiveVarNames(allPrepared);
    for (const varName of sensitiveWorkflowVarNames) {
      delete safeVars[varName];
    }
    const callbackServer = input.callbackServer === true;
    const usesCallback = callbackServer || allPrepared.some((s) => s.callback !== undefined);
    const usesHmac = allPrepared.some((s) => s.hmacSign !== undefined || s.callback?.hmac !== undefined);
    const hadSensitiveHeaders = allPrepared.some((s) => s.hadSensitiveHeaders);

    return {
      id: safeId,
      description: safeDesc,
      type: "http_workflow",
      defaultTarget,
      steps: preparedSteps,
      finallySteps: preparedFinally,
      vars: safeVars,
      cookieJar: input.cookieJar !== false,
      timeoutMs: typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : 10000,
      callbackServer,
      hadSensitiveHeaders,
      usesCallback,
      usesHmac
    };
  }

  if (inv.type === "web_route") {
    const reqHeaders = sanitizeHeaders(input.headers);
    const rawRoute = typeof input.urlPath === "string" && input.urlPath.trim()
      ? input.urlPath
      : (typeof input.path === "string" && input.path.trim() ? input.path : "/");
    const landmarks: WebLandmark[] = Array.isArray(expected.landmarks)
      ? expected.landmarks
          .filter((lm): lm is WebLandmark => isRecord(lm) && typeof lm.tag === "string" && lm.tag.trim().length > 0)
          .map((lm) => ({
            tag: lm.tag.trim(),
            ...(lm.required !== undefined ? { required: Boolean(lm.required) } : {}),
            ...(typeof lm.textContains === "string" ? { textContains: sanitizeFreeText(lm.textContains) } : {})
          }))
      : [];
    const status = normalizeNumericExpectation(expected.status);

    return {
      id: safeId,
      description: safeDesc,
      type: "web_route",
      defaultTarget,
      routePath: sanitizePathWithQuery(rawRoute),
      headers: reqHeaders.headers,
      hadSensitiveHeaders: reqHeaders.hadSensitiveHeaders,
      timeoutMs: typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 15000,
      ...(status !== undefined ? { status } : {}),
      ...(typeof expected.titleContains === "string" && expected.titleContains.length > 0
        ? { titleContains: sanitizeFreeText(expected.titleContains) }
        : {}),
      bodyContains: toStringArray(expected.bodyContains).map(sanitizeFreeText),
      landmarks
    };
  }

  // repo_exports
  const filesPresent = Array.isArray(expected.filesPresent)
    ? expected.filesPresent
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0 && !isVaultPathLike(f))
        .map((f) => f.trim())
    : [];
  const rawModulePath = typeof input.modulePath === "string" && input.modulePath.trim()
    ? input.modulePath.trim()
    : (filesPresent[0] || null);
  const modulePath = rawModulePath && !isVaultPathLike(rawModulePath) ? rawModulePath : null;
  const exportsList: RepoExportEntry[] = Array.isArray(expected.exports)
    ? expected.exports
        .filter((e): e is RepoExportEntry => isRecord(e) && typeof e.name === "string" && e.name.trim().length > 0)
        .map((e) => ({ name: sanitizeFreeText(e.name.trim()), kind: typeof e.kind === "string" ? e.kind : "unknown" }))
    : [];

  return {
    id: safeId,
    description: safeDesc,
    type: "repo_exports",
    defaultTarget,
    filesPresent,
    modulePath,
    exports: exportsList
  };
}

function buildHeaderLines(
  commentPrefix: string,
  contract: ContractV02,
  options: ExportTestsOptions,
  skippedIds: readonly string[],
  includeSkippedComments: boolean
): string[] {
  const lines: string[] = [];
  const name = sanitizeComment(contract.target?.name || "contract");
  lines.push(`${commentPrefix} Standalone regression test suite generated from contract "${name}".`);
  lines.push(`${commentPrefix} Zero runtime dependency on vibecode-anything.`);
  if (typeof options.contractPath === "string" && options.contractPath.trim() && !isVaultPathLike(options.contractPath)) {
    lines.push(`${commentPrefix} Source contract: ${sanitizeComment(options.contractPath)}`);
  }
  lines.push(`${commentPrefix} Override target via VIBECODE_TARGET (or per-domain VIBECODE_CLI_TARGET / VIBECODE_API_TARGET / VIBECODE_WEB_TARGET / VIBECODE_REPO_TARGET).`);
  if (includeSkippedComments && skippedIds.length > 0) {
    const safeSkipped = skippedIds.map((id) => sanitizeComment(id, 64)).join(", ");
    lines.push(`${commentPrefix} Skipped ${skippedIds.length} unsupported invariant(s): ${safeSkipped}`);
    lines.push(`${commentPrefix} Run "vibecode-anything verify" for visual/video/browser-flow/mcp_protocol invariants.`);
  }
  return lines;
}

function emitJsSharedHelpers(
  lines: string[],
  typesUsed: Set<ExportableType>,
  anySensitiveHeaders: boolean,
  anyWorkflowCallback: boolean,
  anyWorkflowHmac: boolean,
  isTs: boolean
): void {
  const t = isTs;
  lines.push(
    t
      ? "function resolveTarget(kind: string, fallback: string): string {"
      : "function resolveTarget(kind, fallback) {"
  );
  lines.push("  const envByKind = {");
  lines.push('    command: process.env.VIBECODE_CLI_TARGET,');
  lines.push('    http: process.env.VIBECODE_API_TARGET || process.env.VIBECODE_HTTP_TARGET,');
  lines.push('    http_stream: process.env.VIBECODE_STREAM_TARGET || process.env.VIBECODE_API_TARGET || process.env.VIBECODE_HTTP_TARGET,');
  lines.push('    http_workflow: process.env.VIBECODE_API_TARGET || process.env.VIBECODE_HTTP_TARGET,');
  lines.push('    web_route: process.env.VIBECODE_WEB_TARGET || process.env.VIBECODE_API_TARGET || process.env.VIBECODE_HTTP_TARGET,');
  lines.push('    repo_exports: process.env.VIBECODE_REPO_TARGET');
  lines.push("  };");
  lines.push(t ? "  const specific = envByKind[kind as keyof typeof envByKind];" : "  const specific = envByKind[kind];");
  lines.push("  if (specific && specific.trim()) return specific.trim();");
  lines.push("  const raw = process.env.VIBECODE_TARGET;");
  lines.push("  if (raw && raw.trim()) {");
  lines.push('    const trimmed = raw.trim();');
  lines.push('    if (trimmed.startsWith("{")) {');
  lines.push("      try {");
  lines.push(t ? "        const parsed = JSON.parse(trimmed) as Record<string, unknown>;" : "        const parsed = JSON.parse(trimmed);");
  lines.push("        if (parsed && typeof parsed === \"object\") {");
  lines.push("          const aliases = {");
  lines.push('            command: ["command", "cli", "default"],');
  lines.push('            http: ["http", "api", "default"],');
  lines.push('            http_stream: ["http_stream", "stream", "http", "api", "default"],');
  lines.push('            http_workflow: ["http_workflow", "http", "api", "default"],');
  lines.push('            web_route: ["web_route", "web", "http", "api", "default"],');
  lines.push('            repo_exports: ["repo_exports", "repo", "default"]');
  lines.push("          };");
  lines.push(t ? "          for (const key of aliases[kind as keyof typeof aliases] || []) {" : "          for (const key of aliases[kind] || []) {");
  lines.push('            const candidate = parsed[key];');
  lines.push('            if (typeof candidate === "string" && candidate.trim()) return candidate.trim();');
  lines.push("          }");
  lines.push("        }");
  lines.push("      } catch { /* treat as plain string target */ }");
  lines.push("    }");
  lines.push("    return trimmed;");
  lines.push("  }");
  lines.push("  return fallback || DEFAULT_TARGET;");
  lines.push("}");
  lines.push("");

  if (anySensitiveHeaders) {
    lines.push(
      t
        ? "function applyOptionalAuthHeader(headers: Record<string, string>): Record<string, string> {"
        : "function applyOptionalAuthHeader(headers) {"
    );
    lines.push("  const raw = process.env.VIBECODE_AUTH_HEADER;");
    lines.push("  if (!raw || !raw.trim()) return { ...headers };");
    lines.push('  const idx = raw.indexOf(":");');
    lines.push("  if (idx > 0) {");
    lines.push("    const name = raw.slice(0, idx).trim();");
    lines.push("    const value = raw.slice(idx + 1).trim();");
    lines.push("    if (name) return { ...headers, [name]: value };");
    lines.push("  }");
    lines.push("  return { ...headers, Authorization: raw.trim() };");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("command")) {
    lines.push(t ? "function splitCommand(cmdString: string): string[] {" : "function splitCommand(cmdString) {");
    lines.push("  const s = String(cmdString ?? \"\");");
    lines.push(t ? "  const args: string[] = [];" : "  const args = [];");
    lines.push('  let cur = "";');
    lines.push("  let hasToken = false;");
    lines.push("  let inSingle = false;");
    lines.push("  let inDouble = false;");
    lines.push("  for (let i = 0; i < s.length; i++) {");
    lines.push("    const ch = s[i];");
    lines.push("    if (inSingle) {");
    lines.push('      if (ch === "\'") inSingle = false;');
    lines.push("      else cur += ch;");
    lines.push("    } else if (inDouble) {");
    lines.push('      if (ch === \'"\') inDouble = false;');
    lines.push('      else if (ch === "\\\\" && i + 1 < s.length && s[i + 1] === \'"\') { cur += \'"\'; i++; }');
    lines.push("      else cur += ch;");
    lines.push("    } else {");
    lines.push('      if (ch === "\'") { inSingle = true; hasToken = true; }');
    lines.push('      else if (ch === \'"\') { inDouble = true; hasToken = true; }');
    lines.push("      else if (/\\s/.test(ch)) {");
    lines.push('        if (hasToken) { args.push(cur); cur = ""; hasToken = false; }');
    lines.push("      } else {");
    lines.push("        cur += ch;");
    lines.push("        hasToken = true;");
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push("  if (hasToken) args.push(cur);");
    lines.push("  return args;");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function quoteWinCmdArg(arg: string): string {" : "function quoteWinCmdArg(arg) {");
    lines.push('  if (arg.length === 0) return \'""\';');
    lines.push('  if (!/[\\s"&|<>^(),;=%!]/.test(arg)) return arg;');
    lines.push('  const escaped = arg.replace(/(\\\\*)\\"/g, \'$1$1\\\\"\').replace(/(\\\\+)$/, "$1$1");');
    lines.push('  return \'"\' + escaped + \'"\';');
    lines.push("}");
    lines.push("");

    lines.push(
      t
        ? "function runCommand(targetCmd: string, extraArgs: string[], opts: { stdin: string | null; env: Record<string, string>; cwd: string | null; timeoutMs: number }) {"
        : "function runCommand(targetCmd, extraArgs, opts) {"
    );
    lines.push("  const tokens = splitCommand(targetCmd);");
    lines.push('  if (tokens.length === 0) throw new Error("Empty command target");');
    lines.push("  const [bin, ...baseArgs] = tokens;");
    lines.push("  const allArgs = [...baseArgs, ...extraArgs];");
    lines.push('  const isWinCmd = process.platform === "win32" && /\\.(cmd|bat)$/i.test(bin);');
    lines.push("  const spawnOpts = {");
    lines.push('    encoding: "utf8" as const,');
    lines.push("    timeout: opts.timeoutMs,");
    lines.push("    windowsHide: true,");
    lines.push("    maxBuffer: 10 * 1024 * 1024,");
    lines.push("    env: { ...process.env, ...opts.env },");
    lines.push("    ...(opts.cwd ? { cwd: path.resolve(opts.cwd) } : {}),");
    lines.push("    ...(opts.stdin !== null ? { input: opts.stdin } : {}),");
    lines.push("    ...(isWinCmd ? { windowsVerbatimArguments: true } : {})");
    lines.push("  };");
    if (!t) {
      // Remove `as const` for plain JS
      lines[lines.length - 9] = '    encoding: "utf8",';
    }
    lines.push("  if (isWinCmd) {");
    lines.push('    const cmdLine = [quoteWinCmdArg(bin), ...allArgs.map(quoteWinCmdArg)].join(" ");');
    lines.push('    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", \'"\' + cmdLine + \'"\'], spawnOpts);');
    lines.push("  }");
    lines.push("  return spawnSync(bin, allArgs, spawnOpts);");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function normalizeGolden(text: string): string {" : "function normalizeGolden(text) {");
    lines.push('  return String(text ?? "").replace(/\\r\\n/g, "\\n").replace(/\\n$/, "");');
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("command") || typesUsed.has("http_stream")) {
    lines.push(t ? "function normalizeText(text: string, modes: string[]): string {" : "function normalizeText(text, modes) {");
    lines.push('  let out = text == null ? "" : String(text);');
    lines.push("  for (const mode of modes) {");
    lines.push('    if (mode === "crlf") out = out.replace(/\\r\\n/g, "\\n");');
    lines.push('    else if (mode === "ansi") out = out.replace(/\\x1B\\[[0-?]*[ -/]*[@-~]/g, "");');
    lines.push('    else if (mode === "timestamps") {');
    lines.push('      out = out.replace(/\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z?/g, "<TS>");');
    lines.push('      out = out.replace(/\\b\\d{13}\\b/g, "<TS_MS>");');
    lines.push("    } else if (mode === \"paths\") {");
    lines.push('      out = out.replace(/[A-Za-z]:\\\\[^\\s"\']+/g, (m) => m.replace(/\\\\/g, "/"));');
    lines.push('    } else if (mode === "trim") out = out.trim();');
    lines.push("  }");
    lines.push("  return out;");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("command") || typesUsed.has("http") || typesUsed.has("http_stream") || typesUsed.has("http_workflow")) {
    lines.push(
      t
        ? "function diffJsonSubset(expected: unknown, actual: unknown, currentPath = \"$\"): string[] {"
        : "function diffJsonSubset(expected, actual, currentPath = \"$\") {"
    );
    lines.push(t ? "  const diffs: string[] = [];" : "  const diffs = [];");
    lines.push("  if (Array.isArray(expected)) {");
    lines.push("    if (!Array.isArray(actual)) {");
    lines.push("      diffs.push(currentPath + \": expected array, got \" + typeof actual);");
    lines.push("      return diffs;");
    lines.push("    }");
    lines.push("    for (let i = 0; i < expected.length; i++) {");
    lines.push("      if (i >= actual.length) diffs.push(currentPath + \"[\" + i + \"]: missing element\");");
    lines.push("      else diffs.push(...diffJsonSubset(expected[i], actual[i], currentPath + \"[\" + i + \"]\"));");
    lines.push("    }");
    lines.push("    return diffs;");
    lines.push("  }");
    lines.push('  if (expected && typeof expected === "object") {');
    lines.push('    if (!actual || typeof actual !== "object" || Array.isArray(actual)) {');
    lines.push("      diffs.push(currentPath + \": expected object, got \" + JSON.stringify(actual));");
    lines.push("      return diffs;");
    lines.push("    }");
    lines.push(t ? "    const expObj = expected as Record<string, unknown>;" : "    const expObj = expected;");
    lines.push(t ? "    const actObj = actual as Record<string, unknown>;" : "    const actObj = actual;");
    lines.push("    for (const k of Object.keys(expObj)) {");
    lines.push('      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;');
    lines.push("      if (!Object.prototype.hasOwnProperty.call(actObj, k)) diffs.push(currentPath + \".\" + k + \": missing key\");");
    lines.push("      else diffs.push(...diffJsonSubset(expObj[k], actObj[k], currentPath + \".\" + k));");
    lines.push("    }");
    lines.push("    return diffs;");
    lines.push("  }");
    lines.push("  if (expected !== actual) {");
    lines.push('    diffs.push(currentPath + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));');
    lines.push("  }");
    lines.push("  return diffs;");
    lines.push("}");
    lines.push("");

    lines.push(
      t
        ? "function queryJsonPath(obj: unknown, expr: string): { found: boolean; value: unknown } {"
        : "function queryJsonPath(obj, expr) {"
    );
    lines.push('  if (typeof expr !== "string" || !expr.startsWith("$") || expr.length > 2048 || /(?:^|[.[\\]"\'\\s])(?:__proto__|constructor|prototype)(?:$|[.[\\]"\'\\s])/.test(expr)) return { found: false, value: undefined };');
    lines.push("  let cur = obj;");
    lines.push(t ? "  const tokens: Array<string | number> = [];" : "  const tokens = [];");
    lines.push('  const re = /\\.([A-Za-z_$][A-Za-z0-9_$-]*)|\\[(\\d+)\\]|\\[(?:"([^"]*)"|\'([^\']*)\')\\]/g;');
    lines.push("  let i = 1;");
    lines.push("  while (i < expr.length) {");
    lines.push("    if (tokens.length >= 64) return { found: false, value: undefined };");
    lines.push("    re.lastIndex = i;");
    lines.push("    const m = re.exec(expr);");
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
    lines.push('      if (tok === "__proto__" || tok === "constructor" || tok === "prototype") return { found: false, value: undefined };');
    lines.push('      if (typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, tok)) return { found: false, value: undefined };');
    lines.push(t ? "      cur = (cur as Record<string, unknown>)[tok];" : "      cur = cur[tok];");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return { found: true, value: cur };");
    lines.push("}");
    lines.push("");

    lines.push(
      t
        ? "function validateJsonSchema(value: unknown, schema: Record<string, unknown>, currentPath = \"$\"): string[] {"
        : "function validateJsonSchema(value, schema, currentPath = \"$\") {"
    );
    lines.push(t ? "  const errors: string[] = [];" : "  const errors = [];");
    lines.push('  if (!schema || typeof schema !== "object") return errors;');
    lines.push("  if (schema.nullable === true && value === null) return errors;");
    lines.push("  if (schema.type !== undefined) {");
    lines.push("    const types = Array.isArray(schema.type) ? schema.type : [schema.type];");
    lines.push(t ? "    const matches = (typ: unknown): boolean => {" : "    const matches = (typ) => {");
    lines.push('      if (typ === "null") return value === null;');
    lines.push('      if (typ === "array") return Array.isArray(value);');
    lines.push('      if (typ === "object") return value !== null && typeof value === "object" && !Array.isArray(value);');
    lines.push('      if (typ === "integer") return typeof value === "number" && Number.isInteger(value);');
    lines.push('      if (typ === "number") return typeof value === "number" && Number.isFinite(value);');
    lines.push('      if (typ === "string") return typeof value === "string";');
    lines.push('      if (typ === "boolean") return typeof value === "boolean";');
    lines.push("      return true;");
    lines.push("    };");
    lines.push("    if (!types.some(matches)) errors.push(currentPath + \": expected type \" + JSON.stringify(schema.type));");
    lines.push("  }");
    lines.push('  if (Object.prototype.hasOwnProperty.call(schema, "const") && JSON.stringify(value) !== JSON.stringify(schema.const)) {');
    lines.push('    errors.push(currentPath + ": expected const " + JSON.stringify(schema.const));');
    lines.push("  }");
    lines.push("  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {");
    lines.push('    errors.push(currentPath + ": value not in enum");');
    lines.push("  }");
    lines.push('  if (typeof value === "string") {');
    lines.push('    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(currentPath + ": string too short");');
    lines.push('    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(currentPath + ": string too long");');
    lines.push('    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) errors.push(currentPath + ": pattern mismatch");');
    lines.push("  }");
    lines.push('  if (typeof value === "number") {');
    lines.push('    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(currentPath + ": below minimum");');
    lines.push('    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(currentPath + ": above maximum");');
    lines.push("  }");
    lines.push("  if (Array.isArray(value)) {");
    lines.push('    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(currentPath + ": too few items");');
    lines.push('    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(currentPath + ": too many items");');
    lines.push('    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {');
    lines.push("      for (let i = 0; i < value.length; i++) {");
    lines.push(
      t
        ? "        errors.push(...validateJsonSchema(value[i], schema.items as Record<string, unknown>, currentPath + \"[\" + i + \"]\"));"
        : "        errors.push(...validateJsonSchema(value[i], schema.items, currentPath + \"[\" + i + \"]\"));"
    );
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push('  if (value !== null && typeof value === "object" && !Array.isArray(value)) {');
    lines.push(t ? "    const rec = value as Record<string, unknown>;" : "    const rec = value;");
    lines.push("    if (Array.isArray(schema.required)) {");
    lines.push("      for (const reqKey of schema.required) {");
    lines.push('        if (typeof reqKey === "string" && !Object.prototype.hasOwnProperty.call(rec, reqKey)) errors.push(currentPath + "." + reqKey + ": missing required property");');
    lines.push("      }");
    lines.push("    }");
    lines.push('    if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {');
    lines.push(
      t
        ? "      for (const [k, sub] of Object.entries(schema.properties as Record<string, unknown>)) {"
        : "      for (const [k, sub] of Object.entries(schema.properties)) {"
    );
    lines.push('        if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && Object.prototype.hasOwnProperty.call(rec, k) && sub && typeof sub === "object") {');
    lines.push(
      t
        ? '          errors.push(...validateJsonSchema(rec[k], sub as Record<string, unknown>, currentPath + "." + k));'
        : '          errors.push(...validateJsonSchema(rec[k], sub, currentPath + "." + k));'
    );
    lines.push("        }");
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return errors;");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("http") || typesUsed.has("http_stream") || typesUsed.has("http_workflow") || typesUsed.has("web_route")) {
    lines.push(
      t
        ? "function buildRequestUrl(base: string, routePath: string, query?: Record<string, string>): string {"
        : "function buildRequestUrl(base, routePath, query) {"
    );
    lines.push('  const normalizedBase = /^https?:\\/\\//i.test(base) ? base : "http://" + base;');
    lines.push('  const url = /^https?:\\/\\//i.test(routePath) ? new URL(routePath) : new URL(routePath || "/", normalizedBase);');
    lines.push("  if (query) {");
    lines.push("    for (const [k, v] of Object.entries(query)) {");
    lines.push("      url.searchParams.set(k, String(v));");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return url.toString();");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("http_workflow")) {
    lines.push(t ? "function resolveWorkflowVar(name: string, vars: Record<string, unknown>): unknown {" : "function resolveWorkflowVar(name, vars) {");
    lines.push("  const direct = process.env[name];");
    lines.push('  if (typeof direct === "string" && direct.length > 0) return direct;');
    lines.push('  const prefixed = process.env["VIBECODE_VAR_" + name];');
    lines.push('  if (typeof prefixed === "string" && prefixed.length > 0) return prefixed;');
    lines.push("  if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];");
    lines.push("  return undefined;");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function resolveWorkflowExpr(expr: string, scope: { vars: Record<string, unknown>; steps: Record<string, { status: number; headers: Record<string, string>; body: unknown; text: string; extracted: Record<string, unknown> }>; callback: { baseUrl: string; url: string; byStepId: Record<string, string> } }): { found: boolean; value: unknown } {" : "function resolveWorkflowExpr(expr, scope) {");
    lines.push('  const trimmed = expr.trim();');
    lines.push('  if (!trimmed || /(?:^|[.[\\]"\'\\s])(?:__proto__|constructor|prototype)(?:$|[.[\\]"\'\\s])/.test(trimmed)) return { found: false, value: undefined };');
    lines.push('  if (trimmed.startsWith("vars.")) {');
    lines.push("    const vName = trimmed.slice(5);");
    lines.push("    const val = resolveWorkflowVar(vName, scope.vars);");
    lines.push("    return val !== undefined ? { found: true, value: val } : { found: false, value: undefined };");
    lines.push("  }");
    lines.push('  if (trimmed === "callback.baseUrl") return scope.callback.baseUrl ? { found: true, value: scope.callback.baseUrl } : { found: false, value: undefined };');
    lines.push('  if (trimmed === "callback.url") return scope.callback.url ? { found: true, value: scope.callback.url } : { found: false, value: undefined };');
    lines.push('  if (trimmed.startsWith("callback.") && trimmed.endsWith(".url")) {');
    lines.push("    const sid = trimmed.slice(9, -4);");
    lines.push('    if (sid && Object.prototype.hasOwnProperty.call(scope.callback.byStepId, sid)) return { found: true, value: scope.callback.byStepId[sid] };');
    lines.push("    return { found: false, value: undefined };");
    lines.push("  }");
    lines.push('  if (trimmed.startsWith("steps.")) {');
    lines.push("    const after = trimmed.slice(6);");
    lines.push('    const dot = after.indexOf(".");');
    lines.push("    if (dot <= 0) return { found: false, value: undefined };");
    lines.push("    const stepId = after.slice(0, dot);");
    lines.push("    if (!Object.prototype.hasOwnProperty.call(scope.steps, stepId)) return { found: false, value: undefined };");
    lines.push("    const rec = scope.steps[stepId];");
    lines.push("    const rest = after.slice(dot + 1);");
    lines.push('    if (rest === "status") return { found: true, value: rec.status };');
    lines.push('    if (rest === "body") return { found: true, value: rec.body };');
    lines.push('    if (rest.startsWith("headers.")) {');
    lines.push("      const hk = rest.slice(8).trim().toLowerCase();");
    lines.push("      if (Object.prototype.hasOwnProperty.call(rec.headers, hk)) return { found: true, value: rec.headers[hk] };");
    lines.push("      return { found: false, value: undefined };");
    lines.push("    }");
    lines.push('    if (rest.startsWith("extracted.")) {');
    lines.push("      const ek = rest.slice(10);");
    lines.push("      if (Object.prototype.hasOwnProperty.call(rec.extracted, ek)) return { found: true, value: rec.extracted[ek] };");
    lines.push("      return { found: false, value: undefined };");
    lines.push("    }");
    lines.push('    if (rest.startsWith("body.") || rest.startsWith("body[")) {');
    lines.push('      const jp = "$" + (rest.startsWith("body.") ? rest.slice(4) : rest.slice(4));');
    lines.push("      return queryJsonPath(rec.body, jp);");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return { found: false, value: undefined };");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function interpolateWorkflow(value: unknown, scope: { vars: Record<string, unknown>; steps: Record<string, { status: number; headers: Record<string, string>; body: unknown; text: string; extracted: Record<string, unknown> }>; callback: { baseUrl: string; url: string; byStepId: Record<string, string> } }): unknown {" : "function interpolateWorkflow(value, scope) {");
    lines.push('  if (typeof value === "string") {');
    lines.push('    if (!value.includes("{{")) return value;');
    lines.push('    const single = /^\\{\\{([^{}]+)\\}\\}$/.exec(value);');
    lines.push("    if (single) {");
    lines.push("      const res = resolveWorkflowExpr(single[1], scope);");
    lines.push('      if (!res.found) throw new Error("Unresolved workflow template: " + single[1].trim());');
    lines.push("      return res.value;");
    lines.push("    }");
    lines.push(t
      ? '    return value.replace(/\\{\\{([^{}]+)\\}\\}/g, (_full: string, expr: string) => {'
      : '    return value.replace(/\\{\\{([^{}]+)\\}\\}/g, (_full, expr) => {');
    lines.push("      const res = resolveWorkflowExpr(expr, scope);");
    lines.push('      if (!res.found) throw new Error("Unresolved workflow template: " + String(expr).trim());');
    lines.push('      return res.value == null ? "" : typeof res.value === "object" ? JSON.stringify(res.value) : String(res.value);');
    lines.push("    });");
    lines.push("  }");
    lines.push(t ? "  if (Array.isArray(value)) return value.map((v: unknown) => interpolateWorkflow(v, scope));" : "  if (Array.isArray(value)) return value.map((v) => interpolateWorkflow(v, scope));");
    lines.push('  if (value !== null && typeof value === "object") {');
    lines.push(t ? "    const out: Record<string, unknown> = {};" : "    const out = {};");
    lines.push("    for (const [k, v] of Object.entries(value)) {");
    lines.push('      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;');
    lines.push("      out[k] = interpolateWorkflow(v, scope);");
    lines.push("    }");
    lines.push("    return out;");
    lines.push("  }");
    lines.push("  return value;");
    lines.push("}");
    lines.push("");

    if (anyWorkflowHmac) {
      lines.push(t ? "function resolveWorkflowHmacSecret(hmac: Record<string, unknown>, stepId: string): string {" : "function resolveWorkflowHmacSecret(hmac, stepId) {");
      lines.push('  const readEnv = (name: string): string | undefined => {');
      if (!t) lines[lines.length - 1] = "  const readEnv = (name) => {";
      lines.push("    const direct = process.env[name];");
      lines.push('    if (typeof direct === "string" && direct.length > 0) return direct;');
      lines.push('    const prefixed = process.env["VIBECODE_VAR_" + name];');
      lines.push('    return typeof prefixed === "string" && prefixed.length > 0 ? prefixed : undefined;');
      lines.push("  };");
      lines.push('  if (typeof hmac.secretVar === "string" && hmac.secretVar) {');
      lines.push("    const val = readEnv(hmac.secretVar);");
      lines.push('    if (val) return val;');
      lines.push('    throw new Error("Missing HMAC secret env var " + hmac.secretVar + " (or VIBECODE_VAR_" + hmac.secretVar + ") for step " + stepId);');
      lines.push("  }");
      lines.push('  if (typeof hmac.secretTemplate === "string" && hmac.secretTemplate) {');
      lines.push(t
      ? "    const resolved = hmac.secretTemplate.replace(/\\{\\{\\s*vars\\.([^{}]+)\\s*\\}\\}/g, (_m: string, name: string) => {"
      : "    const resolved = hmac.secretTemplate.replace(/\\{\\{\\s*vars\\.([^{}]+)\\s*\\}\\}/g, (_m, name) => {");
      lines.push("      const v = readEnv(String(name).trim());");
      lines.push('      if (!v) throw new Error("Missing HMAC secret env var " + String(name).trim() + " for step " + stepId);');
      lines.push("      return v;");
      lines.push("    });");
      lines.push("    if (resolved.length > 0) return resolved;");
      lines.push("  }");
      lines.push('  throw new Error("HMAC secret for step " + stepId + " must be provided via secretVar or {{vars.NAME}} env var");');
      lines.push("}");
      lines.push("");

      lines.push(t ? 'function timingSafeEqualStr(a: string, b: string): boolean {' : "function timingSafeEqualStr(a, b) {");
      lines.push('  const ab = Buffer.from(a, "utf8");');
      lines.push('  const bb = Buffer.from(b, "utf8");');
      lines.push("  if (ab.length !== bb.length) return false;");
      lines.push("  return crypto.timingSafeEqual(ab, bb);");
      lines.push("}");
      lines.push("");

      lines.push(t ? 'function applyWorkflowHmacSign(hmac: Record<string, unknown>, headers: Record<string, string>, bodyText: string, stepId: string): void {' : "function applyWorkflowHmacSign(hmac, headers, bodyText, stepId) {");
      lines.push("  const secret = resolveWorkflowHmacSecret(hmac, stepId);");
      lines.push(t
        ? '  const alg = (typeof hmac.algorithm === "string" ? hmac.algorithm : "sha256") as "sha256" | "sha1" | "sha512";'
        : '  const alg = typeof hmac.algorithm === "string" ? hmac.algorithm : "sha256";');
      lines.push(t
        ? '  const enc = (typeof hmac.encoding === "string" ? hmac.encoding : "hex") as "hex" | "base64";'
        : '  const enc = typeof hmac.encoding === "string" ? hmac.encoding : "hex";');
      lines.push('  const fmt = typeof hmac.format === "string" ? hmac.format : "raw";');
      lines.push("  const headerName = String(hmac.header);");
      lines.push("  const tsHeader = typeof hmac.timestampHeader === \"string\" ? hmac.timestampHeader : undefined;");
      lines.push("  for (const k of Object.keys(headers)) {");
      lines.push("    if (k.toLowerCase() === headerName.toLowerCase() || (tsHeader && k.toLowerCase() === tsHeader.toLowerCase())) delete headers[k];");
      lines.push("  }");
      lines.push('  const bodyBuf = Buffer.from(bodyText, "utf8");');
      lines.push('  const ts = typeof hmac.timestampSec === "number" ? Math.floor(hmac.timestampSec) : Math.floor(Date.now() / 1000);');
      lines.push('  if (fmt === "stripe") {');
      lines.push('    const payload = Buffer.concat([Buffer.from(ts + ".", "utf8"), bodyBuf]);');
      lines.push("    const sig = crypto.createHmac(alg, secret).update(payload).digest(enc);");
      lines.push('    headers[headerName] = "t=" + ts + ",v1=" + sig;');
      lines.push("    if (tsHeader) headers[tsHeader] = String(ts);");
      lines.push("    return;");
      lines.push("  }");
      lines.push('  const prefix = fmt === "github" ? (typeof hmac.prefix === "string" ? hmac.prefix : alg + "=") : (typeof hmac.prefix === "string" ? hmac.prefix : "");');
      lines.push("  const digest = crypto.createHmac(alg, secret).update(bodyBuf).digest(enc);");
      lines.push("  headers[headerName] = prefix + digest;");
      lines.push("  if (tsHeader) headers[tsHeader] = String(ts);");
      lines.push("}");
      lines.push("");

      lines.push(t ? "function verifyWorkflowCallbackHmac(hmac: Record<string, unknown>, headers: Record<string, string>, rawBody: Buffer, stepId: string): void {" : "function verifyWorkflowCallbackHmac(hmac, headers, rawBody, stepId) {");
      lines.push("  const secret = resolveWorkflowHmacSecret(hmac, stepId);");
      lines.push(t
        ? '  const alg = (typeof hmac.algorithm === "string" ? hmac.algorithm : "sha256") as "sha256" | "sha1" | "sha512";'
        : '  const alg = typeof hmac.algorithm === "string" ? hmac.algorithm : "sha256";');
      lines.push(t
        ? '  const enc = (typeof hmac.encoding === "string" ? hmac.encoding : "hex") as "hex" | "base64";'
        : '  const enc = typeof hmac.encoding === "string" ? hmac.encoding : "hex";');
      lines.push('  const fmt = typeof hmac.format === "string" ? hmac.format : "raw";');
      lines.push("  const actual = headers[String(hmac.header).toLowerCase()];");
      lines.push('  if (!actual) throw new Error("HMAC_VERIFICATION_FAILED: missing signature header " + String(hmac.header));');
      lines.push('  if (fmt === "stripe") {');
      lines.push(t ? "    let ts: number | null = null;" : "    let ts = null;");
      lines.push(t ? "    const v1s: string[] = [];" : "    const v1s = [];");
      lines.push('    for (const part of actual.split(",")) {');
      lines.push('      const eq = part.indexOf("=");');
      lines.push("      if (eq <= 0) continue;");
      lines.push("      const k = part.slice(0, eq).trim();");
      lines.push("      const v = part.slice(eq + 1).trim();");
      lines.push('      if (k === "t") {');
      lines.push('        if (ts !== null || !/^-?\\d+$/.test(v)) throw new Error("HMAC_VERIFICATION_FAILED: malformed stripe signature header");');
      lines.push("        const n = Number(v);");
      lines.push('        if (!Number.isSafeInteger(n)) throw new Error("HMAC_VERIFICATION_FAILED: malformed stripe signature header");');
      lines.push("        ts = n;");
      lines.push('      } else if (k === "v1" && v) v1s.push(v);');
      lines.push("    }");
      lines.push('    if (ts === null || v1s.length === 0) throw new Error("HMAC_VERIFICATION_FAILED: malformed stripe signature header");');
      lines.push('    const tol = typeof hmac.toleranceSec === "number" ? Math.max(0, Math.floor(hmac.toleranceSec)) : 300;');
      lines.push('    if (Math.abs(Math.floor(Date.now() / 1000) - ts) > tol) throw new Error("HMAC_VERIFICATION_FAILED: stripe timestamp outside tolerance");');
      lines.push('    const expected = crypto.createHmac(alg, secret).update(Buffer.concat([Buffer.from(ts + ".", "utf8"), rawBody])).digest(enc);');
      lines.push('    const expCmp = enc === "hex" ? expected.toLowerCase() : expected;');
      lines.push(t
        ? '    if (!v1s.some((c: string) => timingSafeEqualStr(enc === "hex" ? c.toLowerCase() : c, expCmp))) throw new Error("HMAC_VERIFICATION_FAILED: stripe signature mismatch");'
        : '    if (!v1s.some((c) => timingSafeEqualStr(enc === "hex" ? c.toLowerCase() : c, expCmp))) throw new Error("HMAC_VERIFICATION_FAILED: stripe signature mismatch");');
      lines.push("    return;");
      lines.push("  }");
      lines.push('  const prefix = fmt === "github" ? (typeof hmac.prefix === "string" ? hmac.prefix : alg + "=") : (typeof hmac.prefix === "string" ? hmac.prefix : "");');
      lines.push("  const digest = crypto.createHmac(alg, secret).update(rawBody).digest(enc);");
      lines.push('  const ok = fmt === "github"');
      lines.push('    ? (enc === "hex" ? timingSafeEqualStr(actual.toLowerCase(), (prefix + digest).toLowerCase()) : timingSafeEqualStr(actual, prefix + digest))');
      lines.push('    : (enc === "hex" ? (prefix ? actual.startsWith(prefix) && timingSafeEqualStr(actual.slice(prefix.length).toLowerCase(), digest.toLowerCase()) : timingSafeEqualStr(actual.toLowerCase(), digest.toLowerCase())) : timingSafeEqualStr(actual, prefix + digest));');
      lines.push('  if (!ok) throw new Error("HMAC_VERIFICATION_FAILED: signature mismatch");');
      lines.push("}");
      lines.push("");
    }

    lines.push(t ? "function evaluateWorkflowStepExpectations(stepId: string, expected: Record<string, unknown> | undefined, obs: { status: number; headers: Record<string, string>; text: string; json: unknown }, durationMs: number): void {" : "function evaluateWorkflowStepExpectations(stepId, expected, obs, durationMs) {");
    lines.push("  if (!expected) return;");
    lines.push("  if (expected.status !== undefined) {");
    lines.push("    const acc = Array.isArray(expected.status) ? expected.status : [expected.status];");
    lines.push('    if (!acc.includes(obs.status)) throw new Error("step " + stepId + " status expected " + JSON.stringify(acc) + ", got " + obs.status);');
    lines.push("  }");
    lines.push('  if (typeof expected.maxLatencyMs === "number" && durationMs > expected.maxLatencyMs) throw new Error("step " + stepId + " latency exceeded maxLatencyMs");');
    lines.push('  if (typeof expected.bodyExact === "string" && obs.text !== expected.bodyExact) throw new Error("step " + stepId + " bodyExact mismatch");');
    lines.push("  if (Array.isArray(expected.bodyContains)) {");
    lines.push("    for (const n of expected.bodyContains) {");
    lines.push('      if (!obs.text.includes(String(n))) throw new Error("step " + stepId + " body missing " + JSON.stringify(n));');
    lines.push("    }");
    lines.push("  }");
    lines.push('  if (expected.headers && typeof expected.headers === "object") {');
    lines.push(t ? "    for (const [k, v] of Object.entries(expected.headers as Record<string, string>)) {" : "    for (const [k, v] of Object.entries(expected.headers)) {");
    lines.push("      const actual = obs.headers[k.toLowerCase()];");
    lines.push("      const exp = String(v).toLowerCase();");
    lines.push('      if (actual === undefined || (actual.toLowerCase() !== exp && !actual.toLowerCase().includes(exp))) throw new Error("step " + stepId + " header mismatch for " + k);');
    lines.push("    }");
    lines.push("  }");
    lines.push("  if (expected.jsonSchema) {");
    lines.push(t ? '    const errs = validateJsonSchema(obs.json, expected.jsonSchema as Record<string, unknown>);' : '    const errs = validateJsonSchema(obs.json, expected.jsonSchema);');
    lines.push('    if (errs.length > 0) throw new Error("step " + stepId + " jsonSchema error: " + errs.join("; "));');
    lines.push("  }");
    lines.push("  if (expected.jsonSubset !== undefined) {");
    lines.push("    const diffs = diffJsonSubset(expected.jsonSubset, obs.json);");
    lines.push('    if (diffs.length > 0) throw new Error("step " + stepId + " jsonSubset error: " + diffs.join("; "));');
    lines.push("  }");
    lines.push("  if (Array.isArray(expected.jsonPaths)) {");
    lines.push(t ? "    for (const jp of expected.jsonPaths as Array<{ path: string; equals?: unknown; matches?: string }>) {" : "    for (const jp of expected.jsonPaths) {");
    lines.push('      if (typeof jp.path !== "string" || /(?:^|[.[\\]"\'\\s])(?:__proto__|constructor|prototype)(?:$|[.[\\]"\'\\s])/.test(jp.path)) throw new Error("step " + stepId + " unsafe jsonPath: " + String(jp.path));');
    lines.push("      const q = queryJsonPath(obs.json, jp.path);");
    lines.push('      if (!q.found) throw new Error("step " + stepId + " jsonPath not found: " + jp.path);');
    lines.push('      if (Object.prototype.hasOwnProperty.call(jp, "equals") && JSON.stringify(q.value) !== JSON.stringify(jp.equals)) throw new Error("step " + stepId + " jsonPath equals mismatch: " + jp.path);');
    lines.push('      if (typeof jp.matches === "string") {');
    lines.push('        if (jp.matches.length > 512) throw new Error("step " + stepId + " jsonPath regex too long: " + jp.path);');
    lines.push(t ? "        let re: RegExp;" : "        let re;");
    lines.push('        try { re = new RegExp(jp.matches); } catch { throw new Error("step " + stepId + " invalid jsonPath regex: " + jp.path); }');
    lines.push('        if (!re.test(String(q.value))) throw new Error("step " + stepId + " jsonPath regex mismatch: " + jp.path);');
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function extractWorkflowStepVars(extract: Record<string, string>, obs: { status: number; headers: Record<string, string>; json: unknown }, vars: Record<string, unknown>): Record<string, unknown> {" : "function extractWorkflowStepVars(extract, obs, vars) {");
    lines.push(t ? "  const out: Record<string, unknown> = {};" : "  const out = {};");
    lines.push("  for (const [k, expr] of Object.entries(extract)) {");
    lines.push('    if (expr.toLowerCase() === "status") { out[k] = obs.status; vars[k] = obs.status; }');
    lines.push('    else if (/^header:/i.test(expr)) {');
    lines.push("      const hk = expr.slice(7).trim().toLowerCase();");
    lines.push('      if (!Object.prototype.hasOwnProperty.call(obs.headers, hk)) throw new Error("extract " + k + " header not found: " + hk);');
    lines.push("      out[k] = obs.headers[hk]; vars[k] = out[k];");
    lines.push('    } else if (expr.startsWith("$")) {');
    lines.push("      const q = queryJsonPath(obs.json, expr);");
    lines.push('      if (!q.found) throw new Error("extract " + k + " jsonPath not found: " + expr);');
    lines.push("      out[k] = q.value; vars[k] = q.value;");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return out;");
    lines.push("}");
    lines.push("");

    if (anyWorkflowCallback) {
      lines.push(t ? "interface WorkflowCallbackRoute { stepId: string; expectedMethod: string; fullPath: string; url: string; queue: Array<{ rawBody: Buffer; text: string; json: unknown; headers: Record<string, string> }>; waiters: Array<(d: { rawBody: Buffer; text: string; json: unknown; headers: Record<string, string> }) => void>; }" : "// callback route container");
      lines.push(t ? "async function startWorkflowCallbackServer(steps: Array<Record<string, unknown>>): Promise<{ server: http.Server; baseUrl: string; routes: WorkflowCallbackRoute[]; routeMap: Map<Record<string, unknown>, WorkflowCallbackRoute>; cancelWaiters: Set<() => void> }> {" : "async function startWorkflowCallbackServer(steps) {");
      lines.push('  const nonce = Math.random().toString(16).slice(2) + Date.now().toString(16);');
      lines.push(t ? "  const routes: WorkflowCallbackRoute[] = [];" : "  const routes = [];");
      lines.push(t ? "  const routeMap = new Map<Record<string, unknown>, WorkflowCallbackRoute>();" : "  const routeMap = new Map();");
      lines.push(t ? "  const cancelWaiters = new Set<() => void>();" : "  const cancelWaiters = new Set();");
      lines.push(t ? "  const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {" : "  const server = http.createServer((req, res) => {");
      lines.push('    req.on("error", () => { if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json" }); res.end(); });');
      lines.push('    const method = String(req.method || "GET").trim().toUpperCase();');
      lines.push('    const rawReqUrl = req.url || "/";');
      lines.push('    if (rawReqUrl.startsWith("//")) { res.writeHead(400, { "Content-Type": "application/json", "Connection": "close" }); res.end(\'{"error":"bad_request"}\'); return; }');
      lines.push('    let pathname = "/";');
      lines.push('    try { pathname = new URL(rawReqUrl, "http://127.0.0.1").pathname; } catch { res.writeHead(404, { "Content-Type": "application/json" }); res.end(\'{"error":"not_found"}\'); return; }');
      lines.push("    const route = routes.find((r) => r.fullPath === pathname && r.expectedMethod === method);");
      lines.push('    if (!route) { res.writeHead(404, { "Content-Type": "application/json" }); res.end(\'{"error":"not_found"}\'); return; }');
      lines.push(t ? "    const chunks: Buffer[] = [];" : "    const chunks = [];");
      lines.push("    let total = 0;");
      lines.push("    let tooLarge = false;");
      lines.push(t ? '    req.on("data", (chunk: Buffer | string) => {' : '    req.on("data", (chunk) => {');
      lines.push("      if (tooLarge) return;");
      lines.push("      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);");
      lines.push("      total += buf.length;");
      lines.push('      if (total > 1048576) { tooLarge = true; chunks.length = 0; if (!res.headersSent) { res.writeHead(413, { "Content-Type": "application/json", "Connection": "close" }); res.end(\'{"error":"payload_too_large"}\'); } const gt = setTimeout(() => { if (!req.destroyed) req.destroy(); }, 2000); gt.unref?.(); req.once("end", () => clearTimeout(gt)); req.once("close", () => clearTimeout(gt)); return; }');
      lines.push("      chunks.push(buf);");
      lines.push("    });");
      lines.push('    req.on("end", () => {');
      lines.push("      if (tooLarge) return;");
      lines.push('      if (route.waiters.length === 0 && route.queue.length >= 64) { res.writeHead(429, { "Content-Type": "application/json", "Connection": "close" }); res.end(\'{"error":"too_many_requests"}\'); return; }');
      lines.push("      const rawBody = Buffer.concat(chunks);");
      lines.push('      const text = rawBody.toString("utf8");');
      lines.push(t ? "      let json: unknown = null;" : "      let json = null;");
      lines.push("      if (text) { try { json = JSON.parse(text); } catch { /* ignore */ } }");
      lines.push(t ? "      const headers: Record<string, string> = {};" : "      const headers = {};");
      lines.push("      for (const [hk, hv] of Object.entries(req.headers)) {");
      lines.push("        const lk = hk.toLowerCase();");
      lines.push('        if (!lk || lk === "__proto__" || lk === "constructor" || lk === "prototype" || hv === undefined) continue;');
      lines.push('        headers[lk] = Array.isArray(hv) ? hv.join(", ") : String(hv);');
      lines.push("      }");
      lines.push("      const delivery = { rawBody, text, json, headers };");
      lines.push("      const w = route.waiters.shift();");
      lines.push("      if (w) w(delivery); else route.queue.push(delivery);");
      lines.push('      res.writeHead(200, { "Content-Type": "application/json" });');
      lines.push('      res.end(\'{"ok":true}\');');
      lines.push("    });");
      lines.push("  });");
      lines.push("  server.requestTimeout = 30000;");
      lines.push("  server.headersTimeout = 10000;");
      lines.push(t
        ? '  await new Promise<void>((resolve, reject) => { const onErr = (err: Error) => { server.off("listening", onListen); reject(err); }; const onListen = () => { server.off("error", onErr); resolve(); }; server.once("error", onErr); server.once("listening", onListen); server.listen(0, "127.0.0.1"); });'
        : '  await new Promise((resolve, reject) => { const onErr = (err) => { server.off("listening", onListen); reject(err); }; const onListen = () => { server.off("error", onErr); resolve(); }; server.once("error", onErr); server.once("listening", onListen); server.listen(0, "127.0.0.1"); });');
      lines.push('  server.on("error", () => {});');
      lines.push("  const addr = server.address();");
      lines.push('  if (!addr || typeof addr === "string") { try { server.close(); } catch { /* ignore */ } throw new Error("Failed to bind callback server"); }');
      lines.push('  const baseUrl = "http://127.0.0.1:" + addr.port + "/_cb/" + nonce;');
      lines.push("  let idx = 0;");
      lines.push("  for (const step of steps) {");
      lines.push('    if (!step.callback || typeof step.callback !== "object") continue;');
      lines.push(t ? "    const cb = step.callback as Record<string, unknown>;" : "    const cb = step.callback;");
      lines.push('    const expectedMethod = typeof cb.method === "string" ? cb.method.toUpperCase() : "POST";');
      lines.push('    const rawRouteInput = typeof cb.path === "string" ? cb.path : "/";');
      lines.push('    const noQuery = (rawRouteInput.split(/[?#]/, 1)[0] || "/").trim() || "/";');
      lines.push('    const withSlash = noQuery.startsWith("/") ? noQuery : "/" + noQuery;');
      lines.push('    const normRoute = withSlash.replace(/\\/{2,}/g, "/") || "/";');
      lines.push('    const slug = String(step.id || "step").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "step";');
      lines.push('    const fullPath = "/_cb/" + nonce + "/" + idx + "-" + slug + (normRoute === "/" ? "" : normRoute);');
      lines.push('    const url = "http://127.0.0.1:" + addr.port + fullPath;');
      lines.push("    const r = { stepId: String(step.id), expectedMethod, fullPath, url, queue: [], waiters: [] };");
      lines.push("    routes.push(r);");
      lines.push("    routeMap.set(step, r);");
      lines.push("    idx += 1;");
      lines.push("  }");
      lines.push("  return { server, baseUrl, routes, routeMap, cancelWaiters };");
      lines.push("}");
      lines.push("");
    }

    lines.push(t ? "async function runHttpWorkflowSpec(base: string, spec: Record<string, unknown>): Promise<void> {" : "async function runHttpWorkflowSpec(base, spec) {");
    lines.push(t ? "  const steps = (Array.isArray(spec.steps) ? spec.steps : []) as Array<Record<string, unknown>>;" : "  const steps = Array.isArray(spec.steps) ? spec.steps : [];");
    lines.push(t ? "  const finallySteps = (Array.isArray(spec.finallySteps) ? spec.finallySteps : []) as Array<Record<string, unknown>>;" : "  const finallySteps = Array.isArray(spec.finallySteps) ? spec.finallySteps : [];");
    lines.push(t ? "  const vars: Record<string, unknown> = { ...((spec.vars || {}) as Record<string, unknown>) };" : "  const vars = { ...(spec.vars || {}) };");
    lines.push(t ? "  const stepsScope: Record<string, { status: number; headers: Record<string, string>; body: unknown; text: string; extracted: Record<string, unknown> }> = {};" : "  const stepsScope = {};");
    lines.push(t ? '  const callbackScope: { baseUrl: string; url: string; byStepId: Record<string, string> } = { baseUrl: "", url: "", byStepId: {} };' : '  const callbackScope = { baseUrl: "", url: "", byStepId: {} };');
    lines.push("  const scope = { vars, steps: stepsScope, callback: callbackScope };");
    lines.push(t ? "  const cookies = new Map<string, string>();" : "  const cookies = new Map();");
    lines.push("  const useJar = spec.cookieJar !== false;");
    lines.push('  const workflowTimeoutMs = typeof spec.timeoutMs === "number" ? spec.timeoutMs : 10000;');
    if (anyWorkflowCallback) {
      lines.push(t ? "  let cbState: Awaited<ReturnType<typeof startWorkflowCallbackServer>> | null = null;" : "  let cbState = null;");
      lines.push("  let cbCursor = 0;");
      lines.push("  if (spec.usesCallback) {");
      lines.push("    cbState = await startWorkflowCallbackServer([...steps, ...finallySteps]);");
      lines.push("    callbackScope.baseUrl = cbState.baseUrl;");
      lines.push("    for (const r of cbState.routes) callbackScope.byStepId[r.stepId] = r.url;");
      lines.push("    callbackScope.url = cbState.routes[0]?.url ?? cbState.baseUrl;");
      lines.push("  }");
    }
    lines.push(t ? "  const runOne = async (step: Record<string, unknown>): Promise<void> => {" : "  const runOne = async (step) => {");
    lines.push('    const stepId = String(step.id || "step");');
    if (anyWorkflowCallback) {
      lines.push("    if (step.callback && cbState) {");
      lines.push("      const route = cbState.routeMap.get(step);");
      lines.push('      if (!route) throw new Error("Callback route missing for step " + stepId);');
      lines.push(t ? "      const cb = step.callback as Record<string, unknown>;" : "      const cb = step.callback;");
      lines.push('      const cbTimeoutMs = typeof cb.timeoutMs === "number" ? cb.timeoutMs : typeof step.timeoutMs === "number" ? step.timeoutMs : workflowTimeoutMs;');
      lines.push(t ? "      const resolvedExpected = step.expected ? (interpolateWorkflow(step.expected, scope) as Record<string, unknown>) : undefined;" : "      const resolvedExpected = step.expected ? interpolateWorkflow(step.expected, scope) : undefined;");
      lines.push("      const cbStart = Date.now();");
      lines.push("      try {");
      lines.push("        let delivery = route.queue.shift() ?? null;");
      lines.push("        if (!delivery) {");
      lines.push(t ? "          delivery = await new Promise<{ rawBody: Buffer; text: string; json: unknown; headers: Record<string, string> } | null>((resolve) => {" : "          delivery = await new Promise((resolve) => {");
      lines.push("            let done = false;");
      lines.push(t ? "            const onWait = (d: { rawBody: Buffer; text: string; json: unknown; headers: Record<string, string> }): void => { if (!done) { done = true; clearTimeout(timer); cbState?.cancelWaiters.delete(cancel); resolve(d); } };" : "            const onWait = (d) => { if (!done) { done = true; clearTimeout(timer); cbState?.cancelWaiters.delete(cancel); resolve(d); } };");
      lines.push("            const cancel = () => { if (!done) { done = true; clearTimeout(timer); const i = route.waiters.indexOf(onWait); if (i >= 0) route.waiters.splice(i, 1); cbState?.cancelWaiters.delete(cancel); resolve(null); } };");
      lines.push("            const timer = setTimeout(cancel, cbTimeoutMs);");
      lines.push("            cbState?.cancelWaiters.add(cancel);");
      lines.push("            route.waiters.push(onWait);");
      lines.push("          });");
      lines.push("        }");
      lines.push('        if (!delivery) throw new Error("CALLBACK_TIMEOUT: step " + stepId + " timed out after " + cbTimeoutMs + "ms");');
      if (anyWorkflowHmac) {
        lines.push(t
          ? '        if (cb.hmac && typeof cb.hmac === "object") verifyWorkflowCallbackHmac(cb.hmac as Record<string, unknown>, delivery.headers, delivery.rawBody, stepId);'
          : '        if (cb.hmac && typeof cb.hmac === "object") verifyWorkflowCallbackHmac(cb.hmac, delivery.headers, delivery.rawBody, stepId);');
      }
      lines.push("        const obs = { status: 200, headers: delivery.headers, text: delivery.text, json: delivery.json };");
      lines.push(t ? '        const extracted = extractWorkflowStepVars((step.extract || {}) as Record<string, string>, obs, vars);' : '        const extracted = extractWorkflowStepVars(step.extract || {}, obs, vars);');
      lines.push("        stepsScope[stepId] = { status: 200, headers: obs.headers, body: obs.json, text: obs.text, extracted };");
      lines.push("        evaluateWorkflowStepExpectations(stepId, resolvedExpected, obs, Date.now() - cbStart);");
      lines.push("      } finally {");
      lines.push("        cbCursor += 1;");
      lines.push("        callbackScope.url = cbState.routes[cbCursor]?.url ?? cbState.routes[cbState.routes.length - 1]?.url ?? cbState.baseUrl;");
      lines.push("      }");
      lines.push("      return;");
      lines.push("    }");
    }
    lines.push('    if (!base) throw new Error("Missing target URL for http_workflow step " + stepId);');
    lines.push('    const method = String(step.method || "GET").toUpperCase();');
    lines.push(t ? "    const poll = step.poll && typeof step.poll === \"object\" ? (step.poll as Record<string, unknown>) : null;" : '    const poll = step.poll && typeof step.poll === "object" ? step.poll : null;');
    lines.push('    const intervalMs = poll && typeof poll.intervalMs === "number" ? Math.min(5000, Math.max(10, Math.floor(poll.intervalMs))) : 100;');
    lines.push('    const maxAttempts = poll ? (typeof poll.maxAttempts === "number" ? Math.min(100, Math.max(1, Math.floor(poll.maxAttempts))) : 10) : 1;');
    lines.push('    const maxDurationMs = poll && typeof poll.maxDurationMs === "number" ? Math.min(60000, Math.max(50, Math.floor(poll.maxDurationMs))) : 5000;');
    lines.push("    const pollStart = Date.now();");
    lines.push('    let lastErr = "poll condition not met";');
    lines.push("    for (let attempt = 1; attempt <= maxAttempts; attempt++) {");
    lines.push('      const rPath = String(interpolateWorkflow(step.path || "/", scope));');
    lines.push(t ? "      const rQuery = interpolateWorkflow(step.query || {}, scope) as Record<string, string>;" : "      const rQuery = interpolateWorkflow(step.query || {}, scope);");
    lines.push("      const url = buildRequestUrl(base, rPath, rQuery);");
    lines.push(t ? "      const rawHdrs = interpolateWorkflow(step.headers || {}, scope) as Record<string, string>;" : "      const rawHdrs = interpolateWorkflow(step.headers || {}, scope);");
    lines.push(t ? "      const headers: Record<string, string> = step.hadSensitiveHeaders ? applyOptionalAuthHeader(rawHdrs) : { ...rawHdrs };" : "      const headers = step.hadSensitiveHeaders ? applyOptionalAuthHeader(rawHdrs) : { ...rawHdrs };");
    if (!anySensitiveHeaders) {
      lines[lines.length - 1] = t ? "      const headers: Record<string, string> = { ...rawHdrs };" : "      const headers = { ...rawHdrs };";
    }
    lines.push("      if (useJar && cookies.size > 0) {");
    lines.push('        const jarVal = [...cookies.entries()].map(([k, v]) => k + "=" + v).join("; ");');
    lines.push('        const cookieKey = Object.keys(headers).find((k) => k.toLowerCase() === "cookie") || "Cookie";');
    lines.push('        headers[cookieKey] = headers[cookieKey] ? headers[cookieKey] + "; " + jarVal : jarVal;');
    lines.push("      }");
    lines.push("      const hasBody = Boolean(step.hasBody) && method !== \"GET\" && method !== \"HEAD\";");
    lines.push("      const rBody = hasBody ? interpolateWorkflow(step.body, scope) : undefined;");
    lines.push('      const bodyText = !hasBody ? "" : typeof rBody === "string" ? rBody : JSON.stringify(rBody);');
    lines.push('      if (hasBody && typeof rBody !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";');
    if (anyWorkflowHmac) {
      lines.push(t ? '      if (step.hmacSign && typeof step.hmacSign === "object") applyWorkflowHmacSign(step.hmacSign as Record<string, unknown>, headers, bodyText, stepId);' : '      if (step.hmacSign && typeof step.hmacSign === "object") applyWorkflowHmacSign(step.hmacSign, headers, bodyText, stepId);');
    }
    lines.push("      const ctrl = new AbortController();");
    lines.push('      const stepTimeoutMs = typeof step.timeoutMs === "number" ? step.timeoutMs : workflowTimeoutMs;');
    lines.push("      const timer = setTimeout(() => ctrl.abort(), stepTimeoutMs);");
    lines.push("      const t0 = Date.now();");
    lines.push(t ? "      let res: Response | null = null;" : "      let res = null;");
    lines.push('      let text = "";');
    lines.push(t ? "      let fetchErr: unknown = null;" : "      let fetchErr = null;");
    lines.push("      try {");
    lines.push("        res = await fetch(url, { method, headers, ...(hasBody ? { body: bodyText } : {}), signal: ctrl.signal });");
    lines.push("        text = await res.text();");
    lines.push("      } catch (err) {");
    lines.push("        fetchErr = err;");
    lines.push("      } finally { clearTimeout(timer); }");
    lines.push("      if (fetchErr || !res) {");
    lines.push('        if (!poll) throw (fetchErr instanceof Error ? fetchErr : new Error(String(fetchErr || "request failed")));');
    lines.push('        lastErr = fetchErr instanceof Error ? fetchErr.message : String(fetchErr || "request failed");');
    lines.push("        const rem = maxDurationMs - (Date.now() - pollStart);");
    lines.push("        if (attempt >= maxAttempts || rem <= 0) break;");
    lines.push(t
      ? "        await new Promise<void>((r) => setTimeout(r, Math.min(intervalMs, rem)));"
      : "        await new Promise((r) => setTimeout(r, Math.min(intervalMs, rem)));");
    lines.push("        continue;");
    lines.push("      }");
    lines.push("      const durationMs = Date.now() - t0;");
    lines.push(t ? "      const resHeaders: Record<string, string> = {};" : "      const resHeaders = {};");
    lines.push(t
      ? "      res.headers.forEach((v: string, k: string) => { resHeaders[k.toLowerCase()] = v; });"
      : "      res.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });");
    lines.push("      if (useJar) {");
    lines.push(t
      ? "        const getSc = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;"
      : "        const getSc = res.headers.getSetCookie;");
    lines.push('        const scList = typeof getSc === "function" ? getSc.call(res.headers) : resHeaders["set-cookie"] ? [resHeaders["set-cookie"]] : [];');
    lines.push("        for (const sc of scList) {");
    lines.push('          const first = sc.split(";")[0] || "";');
    lines.push('          const eq = first.indexOf("=");');
    lines.push("          if (eq > 0) cookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());");
    lines.push("        }");
    lines.push("      }");
    lines.push(t ? "      let json: unknown = null;" : "      let json = null;");
    lines.push("      if (text) { try { json = JSON.parse(text); } catch { /* non-JSON */ } }");
    lines.push("      const obs = { status: res.status, headers: resHeaders, text, json };");
    lines.push(t ? "      const resolvedExpected = step.expected ? (interpolateWorkflow(step.expected, scope) as Record<string, unknown>) : undefined;" : "      const resolvedExpected = step.expected ? interpolateWorkflow(step.expected, scope) : undefined;");
    lines.push("      if (poll) {");
    lines.push("        let ok = true;");
    lines.push('        const hasUntil = poll.untilStatus !== undefined || (Array.isArray(poll.untilJsonPath) && poll.untilJsonPath.length > 0) || poll.untilBodyContains !== undefined;');
    lines.push("        if (!hasUntil) {");
    lines.push("          if (resolvedExpected && resolvedExpected.status !== undefined) {");
    lines.push("            const acc = Array.isArray(resolvedExpected.status) ? resolvedExpected.status : [resolvedExpected.status];");
    lines.push("            if (!acc.includes(obs.status)) { ok = false; lastErr = \"status \" + obs.status; }");
    lines.push('          } else if (obs.status < 200 || obs.status >= 300) { ok = false; lastErr = "status " + obs.status; }');
    lines.push("        } else {");
    lines.push("          if (poll.untilStatus !== undefined) {");
    lines.push("            const acc = Array.isArray(poll.untilStatus) ? poll.untilStatus : [poll.untilStatus];");
    lines.push('            if (!acc.includes(obs.status)) { ok = false; lastErr = "untilStatus " + obs.status; }');
    lines.push("          }");
    lines.push("          if (ok && poll.untilBodyContains !== undefined) {");
    lines.push("            const needles = Array.isArray(poll.untilBodyContains) ? poll.untilBodyContains : [poll.untilBodyContains];");
    lines.push('            for (const n of needles) if (!obs.text.includes(String(n))) { ok = false; lastErr = "missing body " + String(n); break; }');
    lines.push("          }");
    lines.push("          if (ok && Array.isArray(poll.untilJsonPath)) {");
    lines.push(t ? "            for (const jp of poll.untilJsonPath as Array<{ path: string; equals?: unknown; matches?: string }>) {" : "            for (const jp of poll.untilJsonPath) {");
    lines.push('              if (typeof jp.path !== "string" || /(?:^|[.[\\]"\'\\s])(?:__proto__|constructor|prototype)(?:$|[.[\\]"\'\\s])/.test(jp.path)) { ok = false; lastErr = "unsafe jsonPath " + String(jp.path); break; }');
    lines.push("              const q = queryJsonPath(obs.json, jp.path);");
    lines.push('              if (!q.found) { ok = false; lastErr = "missing " + jp.path; break; }');
    lines.push('              if (Object.prototype.hasOwnProperty.call(jp, "equals") && JSON.stringify(q.value) !== JSON.stringify(jp.equals)) { ok = false; lastErr = jp.path + " != " + JSON.stringify(jp.equals); break; }');
    lines.push('              if (typeof jp.matches === "string") {');
    lines.push(t ? "                let re: RegExp | null = null;" : "                let re = null;");
    lines.push('                if (jp.matches.length <= 512) { try { re = new RegExp(jp.matches); } catch { re = null; } }');
    lines.push('                if (!re || !re.test(String(q.value))) { ok = false; lastErr = jp.path + " !~ /" + jp.matches + "/"; break; }');
    lines.push("              }");
    lines.push("            }");
    lines.push("          }");
    lines.push("        }");
    lines.push("        if (!ok) {");
    lines.push("          const rem = maxDurationMs - (Date.now() - pollStart);");
    lines.push("          if (attempt >= maxAttempts || rem <= 0) break;");
    lines.push(t
      ? "          await new Promise<void>((r) => setTimeout(r, Math.min(intervalMs, rem)));"
      : "          await new Promise((r) => setTimeout(r, Math.min(intervalMs, rem)));");
    lines.push("          continue;");
    lines.push("        }");
    lines.push("      }");
    lines.push(t ? "      const extracted = extractWorkflowStepVars((step.extract || {}) as Record<string, string>, obs, vars);" : "      const extracted = extractWorkflowStepVars(step.extract || {}, obs, vars);");
    lines.push("      stepsScope[stepId] = { status: obs.status, headers: obs.headers, body: obs.json, text: obs.text, extracted };");
    lines.push("      evaluateWorkflowStepExpectations(stepId, resolvedExpected, obs, durationMs);");
    lines.push("      return;");
    lines.push("    }");
    lines.push('    throw new Error("POLL_TIMEOUT: step " + stepId + " exhausted: " + lastErr);');
    lines.push("  };");
    lines.push("  try {");
    lines.push(t ? "    let wfErr: unknown = null;" : "    let wfErr = null;");
    lines.push("    try {");
    lines.push("      for (const step of steps) await runOne(step);");
    lines.push("    } catch (err) {");
    lines.push("      wfErr = err;");
    lines.push("    }");
    lines.push("    for (const fStep of finallySteps) {");
    lines.push("      try { await runOne(fStep); } catch (err) { if (!wfErr) wfErr = err; }");
    lines.push("    }");
    lines.push("    if (wfErr) throw wfErr;");
    lines.push("  } finally {");
    if (anyWorkflowCallback) {
      lines.push("    const srv = cbState?.server;");
      lines.push("    if (cbState) { for (const c of cbState.cancelWaiters) c(); cbState.cancelWaiters.clear(); }");
      lines.push("    srv?.closeAllConnections?.();");
      lines.push(t ? "    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));" : "    if (srv) await new Promise((resolve) => srv.close(() => resolve()));");
    }
    lines.push("  }");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("http_stream")) {
    lines.push(t ? "function normalizeJsonLeaves(val: unknown, modes: string[]): unknown {" : "function normalizeJsonLeaves(val, modes) {");
    lines.push("  if (!modes || modes.length === 0) return val;");
    lines.push('  if (typeof val === "string") return normalizeText(val, modes);');
    lines.push("  if (Array.isArray(val)) return val.map((v) => normalizeJsonLeaves(v, modes));");
    lines.push('  if (val !== null && typeof val === "object") {');
    lines.push(t ? "    const out: Record<string, unknown> = {};" : "    const out = {};");
    lines.push("    for (const [k, v] of Object.entries(val)) {");
    lines.push('      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;');
    lines.push("      out[k] = normalizeJsonLeaves(v, modes);");
    lines.push("    }");
    lines.push("    return out;");
    lines.push("  }");
    lines.push("  return val;");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function parseSseText(raw: string): Array<{ event: string; data: string; hasJson: boolean; json: unknown; truncated?: boolean }> {" : "function parseSseText(raw) {");
    lines.push(t ? "  const events: Array<{ event: string; data: string; hasJson: boolean; json: unknown; truncated?: boolean }> = [];" : "  const events = [];");
    lines.push('  let source = String(raw || "");');
    lines.push('  if (source.startsWith("\\uFEFF")) source = source.slice(1);');
    lines.push("  const rawLines = source.split(/\\r\\n|\\r|\\n/);");
    lines.push(t ? "  let eventName: string | undefined;" : "  let eventName;");
    lines.push(t ? "  let dataLines: string[] = [];" : "  let dataLines = [];");
    lines.push("  let hasData = false;");
    lines.push("  let hasEvent = false;");
    lines.push(t ? "  const flush = (truncated: boolean): void => {" : "  const flush = (truncated) => {");
    lines.push("    if (hasData || (truncated && hasEvent)) {");
    lines.push('      const data = dataLines.join("\\n");');
    lines.push("      let hasJson = false;");
    lines.push(t ? "      let json: unknown;" : "      let json;");
    lines.push("      if (data.trim()) {");
    lines.push("        try { json = JSON.parse(data); hasJson = true; } catch { /* non-JSON SSE data */ }");
    lines.push("      }");
    lines.push('      events.push({ event: eventName || "message", data, hasJson, json, ...(truncated ? { truncated: true } : {}) });');
    lines.push("    }");
    lines.push("    eventName = undefined;");
    lines.push("    dataLines = [];");
    lines.push("    hasData = false;");
    lines.push("    hasEvent = false;");
    lines.push("  };");
    lines.push("  for (let i = 0; i < rawLines.length; i++) {");
    lines.push("    const line = rawLines[i];");
    lines.push("    const isTrailingEof = i === rawLines.length - 1;");
    lines.push('    if (line === "") { if (!isTrailingEof) flush(false); continue; }');
    lines.push('    if (line.startsWith(":")) continue;');
    lines.push('    const colon = line.indexOf(":");');
    lines.push("    const field = colon === -1 ? line : line.slice(0, colon);");
    lines.push('    let val = colon === -1 ? "" : line.slice(colon + 1);');
    lines.push('    if (val.startsWith(" ")) val = val.slice(1);');
    lines.push('    if (field === "data") { dataLines.push(val); hasData = true; }');
    lines.push('    else if (field === "event") { eventName = val; hasEvent = true; }');
    lines.push("  }");
    lines.push("  if (hasData || hasEvent) flush(true);");
    lines.push("  return events;");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function parseNdjsonText(raw: string): { items: Array<{ event: string; data: string; hasJson: boolean; json: unknown; truncated?: boolean }>; errors: Array<{ line: number; message: string }> } {" : "function parseNdjsonText(raw) {");
    lines.push(t ? "  const items: Array<{ event: string; data: string; hasJson: boolean; json: unknown; truncated?: boolean }> = [];" : "  const items = [];");
    lines.push(t ? "  const errors: Array<{ line: number; message: string }> = [];" : "  const errors = [];");
    lines.push('  let source = String(raw || "");');
    lines.push('  if (source.startsWith("\\uFEFF")) source = source.slice(1);');
    lines.push("  const rawLines = source.split(/\\n/);");
    lines.push("  for (let i = 0; i < rawLines.length; i++) {");
    lines.push("    const rawLine = rawLines[i];");
    lines.push('    const trimmed = (rawLine.endsWith("\\r") ? rawLine.slice(0, -1) : rawLine).trim();');
    lines.push("    if (!trimmed) continue;");
    lines.push("    try {");
    lines.push("      const parsed = JSON.parse(trimmed);");
    lines.push('      items.push({ event: "message", data: JSON.stringify(parsed), hasJson: true, json: parsed });');
    lines.push("    } catch (err) {");
    lines.push('      errors.push({ line: i + 1, message: err instanceof Error ? err.message : String(err) });');
    lines.push("    }");
    lines.push("  }");
    lines.push("  return { items, errors };");
    lines.push("}");
    lines.push("");

    lines.push(t ? 'function resolveStreamFormat(reqFmt: string, contentType: string, sample: string): "sse" | "ndjson" {' : "function resolveStreamFormat(reqFmt, contentType, sample) {");
    lines.push('  if (reqFmt === "sse" || reqFmt === "ndjson") return reqFmt;');
    lines.push('  const ct = String(contentType || "").toLowerCase();');
    lines.push('  if (ct.includes("text/event-stream")) return "sse";');
    lines.push('  if (/ndjson|jsonl|json-seq/i.test(ct)) return "ndjson";');
    lines.push('  const firstNonEmpty = String(sample || "").replace(/^\\uFEFF/, "").split(/\\r\\n|\\r|\\n/).find((l) => l.trim().length > 0) || "";');
    lines.push('  return /^(?:data|event|id|retry)?:/.test(firstNonEmpty) ? "sse" : "ndjson";');
    lines.push("}");
    lines.push("");

    lines.push(t ? 'async function readHttpStreamBounded(url: string, init: RequestInit, timeoutMs: number, maxBytes: number, maxEventsCap: number | null, reqFmt = "auto") {' : 'async function readHttpStreamBounded(url, init, timeoutMs, maxBytes, maxEventsCap, reqFmt = "auto") {');
    lines.push("  const ctrl = new AbortController();");
    lines.push("  const timer = setTimeout(() => ctrl.abort(), timeoutMs);");
    lines.push("  const started = Date.now();");
    lines.push(t ? "  let res: Response;" : "  let res;");
    lines.push('  let text = "";');
    lines.push("  let exceededMaxBytes = false;");
    lines.push("  try {");
    lines.push("    res = await fetch(url, { ...init, signal: ctrl.signal });");
    lines.push("    if (res.body) {");
    lines.push("      const reader = res.body.getReader();");
    lines.push('      const decoder = new TextDecoder("utf-8");');
    lines.push("      let totalBytes = 0;");
    lines.push("      try {");
    lines.push("        while (true) {");
    lines.push("          const chunk = await reader.read();");
    lines.push("          if (chunk.done) break;");
    lines.push("          totalBytes += chunk.value.byteLength;");
    lines.push("          if (totalBytes > maxBytes) { exceededMaxBytes = true; ctrl.abort(); break; }");
    lines.push("          text += decoder.decode(chunk.value, { stream: true });");
    lines.push("          if (maxEventsCap !== null && maxEventsCap > 0) {");
    lines.push('            const fmt = resolveStreamFormat(reqFmt, res.headers.get("content-type") || "", text);');
    lines.push('            const count = fmt === "sse" ? parseSseText(text).filter((e) => !e.truncated).length : parseNdjsonText(text).items.length;');
    lines.push("            if (count >= maxEventsCap) { ctrl.abort(); break; }");
    lines.push("          }");
    lines.push("        }");
    lines.push("        text += decoder.decode();");
    lines.push("      } finally {");
    lines.push("        await reader.cancel().catch(() => {});");
    lines.push("        try { reader.releaseLock(); } catch { /* ignore */ }");
    lines.push("      }");
    lines.push("    }");
    lines.push("  } finally {");
    lines.push("    clearTimeout(timer);");
    lines.push("  }");
    lines.push('  const format = resolveStreamFormat(reqFmt, res.headers.get("content-type") || "", text);');
    lines.push(
      t
        ? '  const parsed = format === "sse" ? { items: parseSseText(text), errors: [] as Array<{ line: number; message: string }> } : parseNdjsonText(text);'
        : '  const parsed = format === "sse" ? { items: parseSseText(text), errors: [] } : parseNdjsonText(text);'
    );
    lines.push("  return { status: res.status, headers: res.headers, durationMs: Date.now() - started, format, items: parsed.items, errors: parsed.errors, exceededMaxBytes };");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function matchStreamEvent(prefix: string, actual: { event: string; data: string; hasJson: boolean; json: unknown; truncated?: boolean }, rule: Record<string, unknown>, modes: string[]): string[] {" : "function matchStreamEvent(prefix, actual, rule, modes) {");
    lines.push(t ? "  const errs: string[] = [];" : "  const errs = [];");
    lines.push('  if (typeof rule.event === "string" && actual.event !== rule.event) {');
    lines.push('    errs.push(prefix + ".event: expected " + JSON.stringify(rule.event) + ", got " + JSON.stringify(actual.event));');
    lines.push("  }");
    lines.push("  const normData = normalizeText(actual.data, modes);");
    lines.push('  if (typeof rule.dataExact === "string") {');
    lines.push("    const expExact = normalizeText(rule.dataExact, modes);");
    lines.push('    if (normData !== expExact) errs.push(prefix + ": dataExact mismatch");');
    lines.push("  }");
    lines.push('  if (typeof rule.dataContains === "string") {');
    lines.push("    const expContains = normalizeText(rule.dataContains, modes);");
    lines.push('    if (!normData.includes(expContains)) errs.push(prefix + ": dataContains missing " + JSON.stringify(expContains));');
    lines.push("  }");
    lines.push("  const normJson = actual.hasJson ? normalizeJsonLeaves(actual.json, modes) : undefined;");
    lines.push("  if (rule.jsonSchema) {");
    lines.push('    if (!actual.hasJson) errs.push(prefix + ": payload is not valid JSON");');
    lines.push(t ? '    else errs.push(...validateJsonSchema(normJson, rule.jsonSchema as Record<string, unknown>, "$"));' : '    else errs.push(...validateJsonSchema(normJson, rule.jsonSchema, "$"));');
    lines.push("  }");
    lines.push("  if (rule.jsonSubset !== undefined) {");
    lines.push('    if (!actual.hasJson) errs.push(prefix + ": payload is not valid JSON");');
    lines.push('    else errs.push(...diffJsonSubset(normalizeJsonLeaves(rule.jsonSubset, modes), normJson, "$"));');
    lines.push("  }");
    lines.push("  if (Array.isArray(rule.jsonPaths)) {");
    lines.push(t ? "    for (const jp of rule.jsonPaths as Array<{ path: string; equals?: unknown; matches?: string }>) {" : "    for (const jp of rule.jsonPaths) {");
    lines.push('      if (!actual.hasJson) { errs.push(prefix + ".jsonPath " + jp.path + ": not JSON"); continue; }');
    lines.push("      const q = queryJsonPath(normJson, jp.path);");
    lines.push('      if (!q.found) { errs.push(prefix + ".jsonPath " + jp.path + ": not found"); continue; }');
    lines.push('      if (Object.prototype.hasOwnProperty.call(jp, "equals")) {');
    lines.push("        const expEq = normalizeJsonLeaves(jp.equals, modes);");
    lines.push('        if (JSON.stringify(q.value) !== JSON.stringify(expEq)) errs.push(prefix + ".jsonPath " + jp.path + ": equals mismatch");');
    lines.push('      } else if (typeof jp.matches === "string") {');
    lines.push('        if (!new RegExp(jp.matches).test(String(q.value))) errs.push(prefix + ".jsonPath " + jp.path + ": regex mismatch");');
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push("  return errs;");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("web_route")) {
    lines.push(t ? "function stripHtml(html: string): string {" : "function stripHtml(html) {");
    lines.push("  return String(html)");
    lines.push('    .replace(/<script[\\s\\S]*?<\\/script>/gi, " ")');
    lines.push('    .replace(/<style[\\s\\S]*?<\\/style>/gi, " ")');
    lines.push('    .replace(/<[^>]+>/g, " ")');
    lines.push('    .replace(/&nbsp;/g, " ")');
    lines.push('    .replace(/&amp;/g, "&")');
    lines.push('    .replace(/&lt;/g, "<")');
    lines.push('    .replace(/&gt;/g, ">")');
    lines.push('    .replace(/\\s+/g, " ")');
    lines.push("    .trim();");
    lines.push("}");
    lines.push("");

    lines.push(t ? "function extractHtmlTitle(html: string): string {" : "function extractHtmlTitle(html) {");
    lines.push("  const m = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.exec(html);");
    lines.push('  return m ? stripHtml(m[1]) : "";');
    lines.push("}");
    lines.push("");

    lines.push(
      t
        ? "function checkHtmlLandmark(html: string, tag: string, textContains?: string): boolean {"
        : "function checkHtmlLandmark(html, tag, textContains) {"
    );
    lines.push('  const safeTag = tag.replace(/[^a-zA-Z0-9_-]/g, "");');
    lines.push("  if (!safeTag) return false;");
    lines.push('  const pairRe = new RegExp("<" + safeTag + "\\\\b[^>]*>([\\\\s\\\\S]*?)<\\\\/" + safeTag + ">", "gi");');
    lines.push("  let matchedAny = false;");
    lines.push(t ? "  let m: RegExpExecArray | null;" : "  let m;");
    lines.push("  while ((m = pairRe.exec(html)) !== null) {");
    lines.push("    matchedAny = true;");
    lines.push("    if (!textContains) return true;");
    lines.push("    if (stripHtml(m[1]).includes(textContains)) return true;");
    lines.push("  }");
    lines.push("  if (!textContains && !matchedAny) {");
    lines.push('    return new RegExp("<" + safeTag + "\\\\b[^>]*>", "i").test(html);');
    lines.push("  }");
    lines.push("  return false;");
    lines.push("}");
    lines.push("");
  }

  if (typesUsed.has("repo_exports")) {
    lines.push(t ? "function scanExportsRegex(source: string): Set<string> {" : "function scanExportsRegex(source) {");
    lines.push(t ? "  const names = new Set<string>();" : "  const names = new Set();");
    lines.push("  const declRe = /export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function|class|const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;");
    lines.push(t ? "  let m: RegExpExecArray | null;" : "  let m;");
    lines.push("  while ((m = declRe.exec(source)) !== null) names.add(m[1]);");
    lines.push("  const listRe = /export\\s*\\{([^}]+)\\}/g;");
    lines.push("  while ((m = listRe.exec(source)) !== null) {");
    lines.push('    for (const part of m[1].split(",")) {');
    lines.push('      const cleaned = part.replace(/\\btype\\s+/g, "").trim();');
    lines.push("      if (!cleaned) continue;");
    lines.push("      const asMatch = /\\bas\\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);");
    lines.push("      if (asMatch) names.add(asMatch[1]);");
    lines.push("      else {");
    lines.push("        const idMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(cleaned);");
    lines.push("        if (idMatch) names.add(idMatch[1]);");
    lines.push("      }");
    lines.push("    }");
    lines.push("  }");
    lines.push('  if (/export\\s+default\\b/.test(source)) names.add("default");');
    lines.push("  const cjsRe = /(?:module\\.)?exports\\.([A-Za-z_$][A-Za-z0-9_$]*)\\s*=/g;");
    lines.push("  while ((m = cjsRe.exec(source)) !== null) names.add(m[1]);");
    lines.push("  return names;");
    lines.push("}");
    lines.push("");

    lines.push(
      t
        ? "async function loadModuleExports(absPath: string): Promise<Set<string>> {"
        : "async function loadModuleExports(absPath) {"
    );
    lines.push(t ? "  const exported = new Set<string>();" : "  const exported = new Set();");
    lines.push("  try {");
    lines.push("    const mod = await import(pathToFileURL(absPath).href);");
    lines.push("    for (const key of Object.keys(mod)) exported.add(key);");
    lines.push("    return exported;");
    lines.push("  } catch {");
    lines.push('    return scanExportsRegex(fs.readFileSync(absPath, "utf8"));');
    lines.push("  }");
    lines.push("}");
    lines.push("");
  }
}

function emitJsTestBody(
  lines: string[],
  spec: PreparedSpec,
  style: "node-test" | "vitest"
): void {
  const isVitest = style === "vitest";
  const assertEq = (actualExpr: string, expectedExpr: string, msg?: string): string =>
    isVitest
      ? `expect(${actualExpr}).toBe(${expectedExpr});`
      : msg
        ? `assert.equal(${actualExpr}, ${expectedExpr}, ${safeJsonLiteral(msg)});`
        : `assert.equal(${actualExpr}, ${expectedExpr});`;
  const assertTrue = (condExpr: string, msg: string): string =>
    isVitest
      ? `expect(${condExpr}, ${safeJsonLiteral(msg)}).toBe(true);`
      : `assert.ok(${condExpr}, ${safeJsonLiteral(msg)});`;
  const assertDeepEmpty = (arrExpr: string, label: string): string =>
    isVitest
      ? `expect(${arrExpr}, ${safeJsonLiteral(label)}).toEqual([]);`
      : `assert.deepEqual(${arrExpr}, [], ${safeJsonLiteral(label)});`;

  if (spec.type === "command") {
    lines.push(`    const target = resolveTarget("command", ${safeJsonLiteral(spec.defaultTarget)});`);
    lines.push("    const run = runCommand(target, " + safeJsonLiteral(spec.args) + ", {");
    lines.push(`      stdin: ${safeJsonLiteral(spec.stdin)},`);
    lines.push(`      env: ${safeJsonLiteral(spec.env)},`);
    lines.push(`      cwd: ${safeJsonLiteral(spec.cwd)},`);
    lines.push(`      timeoutMs: ${safeJsonLiteral(spec.timeoutMs)}`);
    lines.push("    });");
    lines.push(`    ${assertTrue("!run.error || run.status !== null", `command failed to spawn: ${spec.id}`)}`);
    lines.push(`    const stdout = normalizeText(run.stdout || "", ${safeJsonLiteral(spec.normalize)});`);
    lines.push(`    const stderr = normalizeText(run.stderr || "", ${safeJsonLiteral(spec.normalize)});`);

    if (spec.exitCode !== undefined) {
      if (Array.isArray(spec.exitCode)) {
        lines.push(`    const acceptedCodes = ${safeJsonLiteral(spec.exitCode)};`);
        lines.push(`    ${assertTrue("run.status !== null && acceptedCodes.includes(run.status)", `unexpected exitCode for ${spec.id}`)}`);
      } else {
        lines.push(`    ${assertEq("run.status", safeJsonLiteral(spec.exitCode), `exitCode mismatch for ${spec.id}`)}`);
      }
    }
    if (spec.stdoutExact !== undefined) {
      lines.push(`    ${assertEq("stdout", `normalizeText(${safeJsonLiteral(spec.stdoutExact)}, ${safeJsonLiteral(spec.normalize)})`, "stdoutExact mismatch")}`);
    }
    for (const needle of spec.stdoutContains) {
      lines.push(`    ${assertTrue(`stdout.includes(${safeJsonLiteral(needle)})`, `stdout missing expected substring`)}`);
    }
    for (const needle of spec.stdoutNotContains) {
      lines.push(`    ${assertTrue(`!stdout.includes(${safeJsonLiteral(needle)})`, `stdout contained forbidden substring`)}`);
    }
    for (const pattern of spec.stdoutRegex) {
      lines.push(`    ${assertTrue(`new RegExp(${safeJsonLiteral(pattern)}).test(stdout)`, `stdout regex mismatch`)}`);
    }
    if (spec.stderrExact !== undefined) {
      lines.push(`    ${assertEq("stderr", `normalizeText(${safeJsonLiteral(spec.stderrExact)}, ${safeJsonLiteral(spec.normalize)})`, "stderrExact mismatch")}`);
    }
    for (const needle of spec.stderrContains) {
      lines.push(`    ${assertTrue(`stderr.includes(${safeJsonLiteral(needle)})`, `stderr missing expected substring`)}`);
    }
    if (spec.goldenStdout !== undefined) {
      lines.push(
        `    ${assertEq(
          "normalizeGolden(stdout)",
          `normalizeGolden(normalizeText(${safeJsonLiteral(spec.goldenStdout)}, ${safeJsonLiteral(spec.normalize)}))`,
          "goldenStdout mismatch"
        )}`
      );
    }

    const needsJson = spec.jsonSchema !== undefined || spec.jsonSubset !== undefined || spec.jsonPaths.length > 0;
    if (needsJson) {
      lines.push('    const parsedJson = JSON.parse(normalizeText(run.stdout || "", ["ansi"]).trim());');
      if (spec.jsonSchema !== undefined) {
        lines.push(`    const schemaErrors = validateJsonSchema(parsedJson, ${safeJsonLiteral(spec.jsonSchema)});`);
        lines.push(`    ${assertDeepEmpty("schemaErrors", "stdout jsonSchema validation errors")}`);
      }
      if (spec.jsonSubset !== undefined) {
        lines.push(`    const subsetDiffs = diffJsonSubset(${safeJsonLiteral(spec.jsonSubset)}, parsedJson);`);
        lines.push(`    ${assertDeepEmpty("subsetDiffs", "stdout jsonSubset mismatch")}`);
      }
      for (const jp of spec.jsonPaths) {
        lines.push("    {");
        lines.push(`      const q = queryJsonPath(parsedJson, ${safeJsonLiteral(jp.path)});`);
        lines.push(`      ${assertTrue("q.found", `jsonPath not found: ${jp.path}`)}`);
        if (Object.prototype.hasOwnProperty.call(jp, "equals")) {
          lines.push(`      ${assertEq("JSON.stringify(q.value)", `JSON.stringify(${safeJsonLiteral(jp.equals)})`, `jsonPath equals mismatch: ${jp.path}`)}`);
        } else if (typeof jp.matches === "string") {
          lines.push(`      ${assertTrue(`new RegExp(${safeJsonLiteral(jp.matches)}).test(String(q.value))`, `jsonPath regex mismatch: ${jp.path}`)}`);
        }
        lines.push("    }");
      }
    }
    return;
  }

  if (spec.type === "http") {
    lines.push(`    const base = resolveTarget("http", ${safeJsonLiteral(spec.defaultTarget)});`);
    lines.push(`    const url = buildRequestUrl(base, ${safeJsonLiteral(spec.path)}, ${safeJsonLiteral(spec.query)});`);
    const headerDecl = isVitest ? "const headers: Record<string, string> =" : "const headers =";
    lines.push(
      spec.hadSensitiveHeaders
        ? `    ${headerDecl} applyOptionalAuthHeader(${safeJsonLiteral(spec.headers)});`
        : `    ${headerDecl} { ...${safeJsonLiteral(spec.headers)} };`
    );
    const hasBody = spec.hasBody && spec.method !== "GET" && spec.method !== "HEAD";
    if (hasBody) {
      lines.push(`    const rawBody = ${safeJsonLiteral(spec.body)};`);
      lines.push('    const body = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);');
      lines.push('    if (typeof rawBody !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {');
      lines.push('      headers["content-type"] = "application/json";');
      lines.push("    }");
    }
    lines.push("    const ctrl = new AbortController();");
    lines.push(`    const timer = setTimeout(() => ctrl.abort(), ${safeJsonLiteral(spec.timeoutMs)});`);
    lines.push("    const started = Date.now();");
    lines.push(isVitest ? "    let res: Response;" : "    let res;");
    lines.push('    let text = "";');
    lines.push("    try {");
    lines.push(`      res = await fetch(url, { method: ${safeJsonLiteral(spec.method)}, headers${hasBody ? ", body" : ""}, signal: ctrl.signal });`);
    lines.push("      text = await res.text();");
    lines.push("    } finally {");
    lines.push("      clearTimeout(timer);");
    lines.push("    }");
    lines.push("    const durationMs = Date.now() - started;");

    if (spec.status !== undefined) {
      if (Array.isArray(spec.status)) {
        lines.push(`    const acceptedStatuses = ${safeJsonLiteral(spec.status)};`);
        lines.push(`    ${assertTrue("acceptedStatuses.includes(res.status)", `unexpected HTTP status for ${spec.id}`)}`);
      } else {
        lines.push(`    ${assertEq("res.status", safeJsonLiteral(spec.status), `HTTP status mismatch for ${spec.id}`)}`);
      }
    }
    if (spec.maxLatencyMs !== undefined) {
      lines.push(`    ${assertTrue(`durationMs <= ${safeJsonLiteral(spec.maxLatencyMs)}`, `latency exceeded maxLatencyMs (${spec.maxLatencyMs}ms)`)}`);
    }
    for (const [hdrKey, hdrVal] of Object.entries(spec.expectedHeaders)) {
      lines.push("    {");
      lines.push(`      const actualHdr = res.headers.get(${safeJsonLiteral(hdrKey)});`);
      lines.push(`      ${assertTrue("actualHdr !== null", `missing response header: ${hdrKey}`)}`);
      lines.push(`      const wantHdr = ${safeJsonLiteral(hdrVal)}.toLowerCase();`);
      lines.push(`      const actualLower = (actualHdr ?? "").toLowerCase();`);
      lines.push(`      ${assertTrue("actualLower === wantHdr || actualLower.includes(wantHdr)", `header mismatch for ${hdrKey}`)}`);
      lines.push("    }");
    }
    if (spec.bodyExact !== undefined) {
      lines.push(`    ${assertEq("text", safeJsonLiteral(spec.bodyExact), "bodyExact mismatch")}`);
    }
    for (const needle of spec.bodyContains) {
      lines.push(`    ${assertTrue(`text.includes(${safeJsonLiteral(needle)})`, "response body missing expected substring")}`);
    }
    const needsJson = spec.jsonSchema !== undefined || spec.jsonSubset !== undefined || spec.jsonPaths.length > 0;
    if (needsJson) {
      lines.push("    const parsedJson = JSON.parse(text);");
      if (spec.jsonSchema !== undefined) {
        lines.push(`    const schemaErrors = validateJsonSchema(parsedJson, ${safeJsonLiteral(spec.jsonSchema)});`);
        lines.push(`    ${assertDeepEmpty("schemaErrors", "response jsonSchema validation errors")}`);
      }
      if (spec.jsonSubset !== undefined) {
        lines.push(`    const subsetDiffs = diffJsonSubset(${safeJsonLiteral(spec.jsonSubset)}, parsedJson);`);
        lines.push(`    ${assertDeepEmpty("subsetDiffs", "response jsonSubset mismatch")}`);
      }
      for (const jp of spec.jsonPaths) {
        lines.push("    {");
        lines.push(`      const q = queryJsonPath(parsedJson, ${safeJsonLiteral(jp.path)});`);
        lines.push(`      ${assertTrue("q.found", `jsonPath not found: ${jp.path}`)}`);
        if (Object.prototype.hasOwnProperty.call(jp, "equals")) {
          lines.push(`      ${assertEq("JSON.stringify(q.value)", `JSON.stringify(${safeJsonLiteral(jp.equals)})`, `jsonPath equals mismatch: ${jp.path}`)}`);
        } else if (typeof jp.matches === "string") {
          lines.push(`      ${assertTrue(`new RegExp(${safeJsonLiteral(jp.matches)}).test(String(q.value))`, `jsonPath regex mismatch: ${jp.path}`)}`);
        }
        lines.push("    }");
      }
    }
    return;
  }

  if (spec.type === "http_stream") {
    lines.push(`    const base = resolveTarget("http_stream", ${safeJsonLiteral(spec.defaultTarget)});`);
    lines.push(`    const url = buildRequestUrl(base, ${safeJsonLiteral(spec.path)}, ${safeJsonLiteral(spec.query)});`);
    const headerDecl = isVitest ? "const headers: Record<string, string> =" : "const headers =";
    lines.push(
      spec.hadSensitiveHeaders
        ? `    ${headerDecl} applyOptionalAuthHeader(${safeJsonLiteral(spec.headers)});`
        : `    ${headerDecl} { ...${safeJsonLiteral(spec.headers)} };`
    );
    const hasBody = spec.hasBody && spec.method !== "GET" && spec.method !== "HEAD";
    if (hasBody) {
      lines.push(`    const rawBody = ${safeJsonLiteral(spec.body)};`);
      lines.push('    const body = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);');
      lines.push('    if (typeof rawBody !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {');
      lines.push('      headers["content-type"] = "application/json";');
      lines.push("    }");
    }
    lines.push(
      `    const stream = await readHttpStreamBounded(url, { method: ${safeJsonLiteral(spec.method)}, headers${hasBody ? ", body" : ""} }, ${safeJsonLiteral(spec.timeoutMs)}, ${safeJsonLiteral(spec.maxBytes)}, ${safeJsonLiteral(spec.maxEventsCap ?? null)}, ${safeJsonLiteral(spec.format)});`
    );
    lines.push(`    ${assertTrue("!stream.exceededMaxBytes", `stream exceeded maxBytes limit for ${spec.id}`)}`);
    if (spec.status !== undefined) {
      if (Array.isArray(spec.status)) {
        lines.push(`    const acceptedStatuses = ${safeJsonLiteral(spec.status)};`);
        lines.push(`    ${assertTrue("acceptedStatuses.includes(stream.status)", `unexpected HTTP stream status for ${spec.id}`)}`);
      } else {
        lines.push(`    ${assertEq("stream.status", safeJsonLiteral(spec.status), `HTTP stream status mismatch for ${spec.id}`)}`);
      }
    }
    for (const [hdrKey, hdrVal] of Object.entries(spec.expectedHeaders)) {
      lines.push("    {");
      lines.push(`      const actualHdr = stream.headers.get(${safeJsonLiteral(hdrKey)});`);
      lines.push(`      ${assertTrue("actualHdr !== null", `missing response header: ${hdrKey}`)}`);
      lines.push(`      const wantHdr = ${safeJsonLiteral(hdrVal)}.toLowerCase();`);
      lines.push('      const actualLower = (actualHdr ?? "").toLowerCase();');
      lines.push(`      ${assertTrue("actualLower === wantHdr || actualLower.includes(wantHdr)", `header mismatch for ${hdrKey}`)}`);
      lines.push("    }");
    }
    if (spec.maxDurationMs !== undefined) {
      lines.push(`    ${assertTrue(`stream.durationMs <= ${safeJsonLiteral(spec.maxDurationMs)}`, `stream duration exceeded maxDurationMs (${spec.maxDurationMs}ms)`)}`);
    }
    if (spec.forbidMalformedEvents) {
      lines.push('    if (stream.format === "sse") {');
      lines.push(`      ${assertTrue("!stream.items.some((e) => e.truncated)", `stream truncated: incomplete final SSE event for ${spec.id}`)}`);
      lines.push("    } else {");
      lines.push(`      ${assertDeepEmpty("stream.errors", `malformed NDJSON events for ${spec.id}`)}`);
      lines.push("    }");
    }
    if (spec.minEvents !== undefined) {
      lines.push(`    ${assertTrue(`stream.items.length >= ${safeJsonLiteral(spec.minEvents)}`, `stream event count below minEvents (${spec.minEvents})`)}`);
    }
    if (spec.maxEvents !== undefined) {
      lines.push(`    ${assertTrue(`stream.items.length <= ${safeJsonLiteral(spec.maxEvents)}`, `stream event count above maxEvents (${spec.maxEvents})`)}`);
    }
    if (spec.orderedEvents.length > 0) {
      lines.push(`    const orderedRules = ${safeJsonLiteral(spec.orderedEvents)};`);
      lines.push(`    const normModes = ${safeJsonLiteral(spec.normalize)};`);
      lines.push("    for (let i = 0; i < orderedRules.length; i++) {");
      lines.push(`      ${assertTrue("i < stream.items.length", `stream truncated before orderedEvents for ${spec.id}`)}`);
      lines.push('      const evErrs = matchStreamEvent("event[" + i + "]", stream.items[i], orderedRules[i], normModes);');
      lines.push(`      ${assertDeepEmpty("evErrs", `orderedEvents mismatch for ${spec.id}`)}`);
      lines.push("    }");
    }
    if (spec.terminalEvent) {
      lines.push(`    ${assertTrue("stream.items.length > 0", `missing terminal event (0 events) for ${spec.id}`)}`);
      lines.push("    const lastItem = stream.items[stream.items.length - 1];");
      lines.push(`    ${assertTrue("!lastItem.truncated", `terminal SSE event was truncated for ${spec.id}`)}`);
      lines.push(`    const termErrs = matchStreamEvent("terminalEvent", lastItem, ${safeJsonLiteral(spec.terminalEvent)}, ${safeJsonLiteral(spec.normalize)});`);
      lines.push(`    ${assertDeepEmpty("termErrs", `terminalEvent mismatch for ${spec.id}`)}`);
    }
    return;
  }

  if (spec.type === "http_workflow") {
    lines.push(`    const base = resolveTarget("http_workflow", ${safeJsonLiteral(spec.defaultTarget)});`);
    lines.push(`    await runHttpWorkflowSpec(base, ${safeJsonLiteral({
      steps: spec.steps,
      finallySteps: spec.finallySteps,
      vars: spec.vars,
      cookieJar: spec.cookieJar,
      timeoutMs: spec.timeoutMs,
      callbackServer: spec.callbackServer,
      usesCallback: spec.usesCallback
    })});`);
    return;
  }

  if (spec.type === "web_route") {
    lines.push(`    const base = resolveTarget("web_route", ${safeJsonLiteral(spec.defaultTarget)});`);
    lines.push(`    const url = buildRequestUrl(base, ${safeJsonLiteral(spec.routePath)});`);
    const headerDecl = isVitest ? "const headers: Record<string, string> =" : "const headers =";
    lines.push(
      spec.hadSensitiveHeaders
        ? `    ${headerDecl} applyOptionalAuthHeader(${safeJsonLiteral(spec.headers)});`
        : `    ${headerDecl} { ...${safeJsonLiteral(spec.headers)} };`
    );
    lines.push("    const ctrl = new AbortController();");
    lines.push(`    const timer = setTimeout(() => ctrl.abort(), ${safeJsonLiteral(spec.timeoutMs)});`);
    lines.push(isVitest ? "    let res: Response;" : "    let res;");
    lines.push('    let html = "";');
    lines.push("    try {");
    lines.push('      res = await fetch(url, { redirect: "follow", headers, signal: ctrl.signal });');
    lines.push("      html = await res.text();");
    lines.push("    } finally {");
    lines.push("      clearTimeout(timer);");
    lines.push("    }");
    if (spec.status !== undefined) {
      if (Array.isArray(spec.status)) {
        lines.push(`    const acceptedStatuses = ${safeJsonLiteral(spec.status)};`);
        lines.push(`    ${assertTrue("acceptedStatuses.includes(res.status)", `unexpected web_route status for ${spec.id}`)}`);
      } else {
        lines.push(`    ${assertEq("res.status", safeJsonLiteral(spec.status), `web_route status mismatch for ${spec.id}`)}`);
      }
    } else {
      lines.push(`    ${assertTrue("res.status >= 200 && res.status < 400", `expected 2xx/3xx status for ${spec.id}`)}`);
    }
    if (spec.titleContains !== undefined) {
      lines.push("    const title = extractHtmlTitle(html);");
      lines.push(`    ${assertTrue(`title.includes(${safeJsonLiteral(spec.titleContains)})`, `title missing expected text for ${spec.id}`)}`);
    }
    for (const needle of spec.bodyContains) {
      lines.push(`    ${assertTrue(`html.includes(${safeJsonLiteral(needle)})`, `HTML body missing expected substring`)}`);
    }
    for (const lm of spec.landmarks) {
      if (lm.required === false) continue;
      lines.push(
        `    ${assertTrue(
          `checkHtmlLandmark(html, ${safeJsonLiteral(lm.tag)}, ${safeJsonLiteral(lm.textContains ?? "")})`,
          `missing HTML landmark <${lm.tag}>`
        )}`
      );
    }
    return;
  }

  // repo_exports
  lines.push(`    const root = path.resolve(resolveTarget("repo_exports", ${safeJsonLiteral(spec.defaultTarget)}));`);
  lines.push(`    ${assertTrue("fs.existsSync(root) && fs.statSync(root).isDirectory()", `repo target directory missing for ${spec.id}`)}`);
  for (const rel of spec.filesPresent) {
    lines.push(`    ${assertTrue(`fs.existsSync(path.join(root, ${safeJsonLiteral(rel)}))`, `missing expected file: ${rel}`)}`);
  }
  if (spec.exports.length > 0 && spec.modulePath) {
    lines.push(`    const modPath = path.join(root, ${safeJsonLiteral(spec.modulePath)});`);
    lines.push(`    ${assertTrue("fs.existsSync(modPath) && fs.statSync(modPath).isFile()", `missing module file: ${spec.modulePath}`)}`);
    lines.push("    const exportedNames = await loadModuleExports(modPath);");
    for (const exp of spec.exports) {
      lines.push(`    ${assertTrue(`exportedNames.has(${safeJsonLiteral(exp.name)})`, `missing expected export: ${exp.name}`)}`);
    }
  }
}

function generateNodeTestOrVitest(
  format: "node-test" | "vitest",
  contract: ContractV02,
  specs: readonly PreparedSpec[],
  skippedIds: readonly string[],
  options: ExportTestsOptions,
  includeSkippedComments: boolean
): string {
  const isVitest = format === "vitest";
  const typesUsed = new Set<ExportableType>(specs.map((s) => s.type));
  const anySensitiveHeaders = specs.some(
    (s) => (s.type === "http" || s.type === "http_stream" || s.type === "http_workflow" || s.type === "web_route") && s.hadSensitiveHeaders
  );
  const anyWorkflowCallback = specs.some((s) => s.type === "http_workflow" && s.usesCallback);
  const anyWorkflowHmac = specs.some((s) => s.type === "http_workflow" && s.usesHmac);
  const defaultTarget = resolveDefaultTargetForContract(contract, options.target);
  const lines: string[] = [];

  lines.push(...buildHeaderLines("//", contract, options, skippedIds, includeSkippedComments));
  lines.push("");

  const needsAssertOrExpect = specs.some((s) => s.type !== "http_workflow");
  if (isVitest) {
    lines.push(needsAssertOrExpect ? 'import { describe, it, expect } from "vitest";' : 'import { describe, it } from "vitest";');
  } else {
    lines.push('import test, { describe } from "node:test";');
    if (needsAssertOrExpect) {
      lines.push('import assert from "node:assert/strict";');
    }
  }
  if (typesUsed.has("command")) {
    lines.push('import { spawnSync } from "node:child_process";');
  }
  if (anyWorkflowHmac) {
    lines.push('import crypto from "node:crypto";');
  }
  if (typesUsed.has("repo_exports")) {
    lines.push('import fs from "node:fs";');
  }
  if (anyWorkflowCallback) {
    lines.push('import http from "node:http";');
  }
  if (typesUsed.has("command") || typesUsed.has("repo_exports")) {
    lines.push('import path from "node:path";');
  }
  if (typesUsed.has("repo_exports")) {
    lines.push('import { pathToFileURL } from "node:url";');
  }
  lines.push("");
  lines.push(`const DEFAULT_TARGET = process.env.VIBECODE_TARGET || ${safeJsonLiteral(defaultTarget)};`);
  lines.push("");

  if (specs.length > 0) {
    emitJsSharedHelpers(lines, typesUsed, anySensitiveHeaders, anyWorkflowCallback, anyWorkflowHmac, isVitest);
  }

  const suiteTitle = sanitizeFreeText(contract.target?.name || "vibecode-contract");
  lines.push(`describe(${safeJsonLiteral(suiteTitle)}, () => {`);
  const testFn = isVitest ? "it" : "test";
  for (const spec of specs) {
    const label = `${spec.id}: ${spec.description}`;
    const isAsync =
      spec.type === "http" ||
      spec.type === "http_stream" ||
      spec.type === "http_workflow" ||
      spec.type === "web_route" ||
      spec.type === "repo_exports";
    lines.push(`  ${testFn}(${safeJsonLiteral(label)}, ${isAsync ? "async " : ""}() => {`);
    emitJsTestBody(lines, spec, format);
    lines.push("  });");
    lines.push("");
  }
  lines.push("});");
  lines.push("");

  return lines.join("\n");
}

function makeUniquePyTestName(id: string, used: Set<string>): string {
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "invariant";
  let candidate = `test_${slug}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let idx = 2;
  while (used.has(`${candidate}_${idx}`)) idx += 1;
  candidate = `${candidate}_${idx}`;
  used.add(candidate);
  return candidate;
}

function generatePytest(
  contract: ContractV02,
  specs: readonly PreparedSpec[],
  skippedIds: readonly string[],
  options: ExportTestsOptions,
  includeSkippedComments: boolean
): string {
  const typesUsed = new Set<ExportableType>(specs.map((s) => s.type));
  const anySensitiveHeaders = specs.some(
    (s) => (s.type === "http" || s.type === "http_stream" || s.type === "web_route") && s.hadSensitiveHeaders
  );
  const defaultTarget = resolveDefaultTargetForContract(contract, options.target);
  const lines: string[] = [];

  lines.push(...buildHeaderLines("#", contract, options, skippedIds, includeSkippedComments));
  lines.push("");
  lines.push("import json");
  lines.push("import os");
  lines.push("import re");
  if (typesUsed.has("command")) {
    lines.push("import shlex");
    lines.push("import subprocess");
  }
  if (typesUsed.has("http") || typesUsed.has("http_stream") || typesUsed.has("http_workflow") || typesUsed.has("web_route")) {
    lines.push("import time");
    lines.push("import urllib.error");
    lines.push("import urllib.parse");
    lines.push("import urllib.request");
  }
  if (typesUsed.has("repo_exports")) {
    lines.push("from pathlib import Path");
  }
  lines.push("");
  lines.push(`DEFAULT_TARGET = os.environ.get("VIBECODE_TARGET") or ${safePyLiteral(defaultTarget)}`);
  lines.push("");

  if (specs.length > 0) {
    lines.push("def resolve_target(kind, fallback):");
    lines.push("    env_by_kind = {");
    lines.push('        "command": os.environ.get("VIBECODE_CLI_TARGET"),');
    lines.push('        "http": os.environ.get("VIBECODE_API_TARGET") or os.environ.get("VIBECODE_HTTP_TARGET"),');
    lines.push('        "web_route": os.environ.get("VIBECODE_WEB_TARGET") or os.environ.get("VIBECODE_API_TARGET") or os.environ.get("VIBECODE_HTTP_TARGET"),');
    lines.push('        "repo_exports": os.environ.get("VIBECODE_REPO_TARGET"),');
    lines.push("    }");
    lines.push("    specific = env_by_kind.get(kind)");
    lines.push("    if specific and specific.strip():");
    lines.push("        return specific.strip()");
    lines.push('    raw = os.environ.get("VIBECODE_TARGET")');
    lines.push("    if raw and raw.strip():");
    lines.push("        trimmed = raw.strip()");
    lines.push('        if trimmed.startswith("{"):');
    lines.push("            try:");
    lines.push("                parsed = json.loads(trimmed)");
    lines.push("                if isinstance(parsed, dict):");
    lines.push("                    aliases = {");
    lines.push('                        "command": ("command", "cli", "default"),');
    lines.push('                        "http": ("http", "api", "default"),');
    lines.push('                        "web_route": ("web_route", "web", "http", "api", "default"),');
    lines.push('                        "repo_exports": ("repo_exports", "repo", "default"),');
    lines.push("                    }");
    lines.push("                    for key in aliases.get(kind, ()):");
    lines.push("                        val = parsed.get(key)");
    lines.push("                        if isinstance(val, str) and val.strip():");
    lines.push("                            return val.strip()");
    lines.push("            except Exception:");
    lines.push("                pass");
    lines.push("        return trimmed");
    lines.push("    return fallback or DEFAULT_TARGET");
    lines.push("");
  }

  if (anySensitiveHeaders) {
    lines.push("def apply_optional_auth_header(headers):");
    lines.push("    out = dict(headers)");
    lines.push('    raw = os.environ.get("VIBECODE_AUTH_HEADER")');
    lines.push("    if raw and raw.strip():");
    lines.push('        if ":" in raw:');
    lines.push('            name, val = raw.split(":", 1)');
    lines.push("            if name.strip():");
    lines.push("                out[name.strip()] = val.strip()");
    lines.push("                return out");
    lines.push('        out["Authorization"] = raw.strip()');
    lines.push("    return out");
    lines.push("");
  }

  if (typesUsed.has("command")) {
    lines.push("def normalize_text(text, modes):");
    lines.push('    out = "" if text is None else str(text)');
    lines.push("    for mode in modes:");
    lines.push('        if mode == "crlf":');
    lines.push('            out = out.replace("\\r\\n", "\\n")');
    lines.push('        elif mode == "ansi":');
    lines.push('            out = re.sub(r"\\x1B\\[[0-?]*[ -/]*[@-~]", "", out)');
    lines.push('        elif mode == "timestamps":');
    lines.push('            out = re.sub(r"\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z?", "<TS>", out)');
    lines.push('            out = re.sub(r"\\b\\d{13}\\b", "<TS_MS>", out)');
    lines.push('        elif mode == "paths":');
    lines.push('            out = re.sub(r"[A-Za-z]:\\\\[^\\s\\\"\\\']+", lambda m: m.group(0).replace("\\\\", "/"), out)');
    lines.push('        elif mode == "trim":');
    lines.push("            out = out.strip()");
    lines.push("    return out");
    lines.push("");
    lines.push("def normalize_golden(text):");
    lines.push('    s = ("" if text is None else str(text)).replace("\\r\\n", "\\n")');
    lines.push('    return s[:-1] if s.endswith("\\n") else s');
    lines.push("");
    lines.push("def run_command(target_cmd, extra_args, stdin_text, env_extra, cwd_path, timeout_ms):");
    lines.push("    tokens = shlex.split(target_cmd, posix=(os.name != 'nt'))");
    lines.push('    assert len(tokens) > 0, "Empty command target"');
    lines.push("    env = dict(os.environ)");
    lines.push("    env.update(env_extra)");
    lines.push("    return subprocess.run(");
    lines.push("        tokens + list(extra_args),");
    lines.push("        input=stdin_text,");
    lines.push("        capture_output=True,");
    lines.push("        text=True,");
    lines.push("        env=env,");
    lines.push("        cwd=cwd_path or None,");
    lines.push("        timeout=max(0.1, timeout_ms / 1000.0),");
    lines.push("        shell=False,");
    lines.push("    )");
    lines.push("");
  }

  if (typesUsed.has("command") || typesUsed.has("http")) {
    lines.push('def diff_json_subset(expected, actual, current_path="$"):');
    lines.push("    diffs = []");
    lines.push("    if isinstance(expected, list):");
    lines.push("        if not isinstance(actual, list):");
    lines.push('            return [f"{current_path}: expected list"]');
    lines.push("        for idx, item in enumerate(expected):");
    lines.push("            if idx >= len(actual):");
    lines.push('                diffs.append(f"{current_path}[{idx}]: missing element")');
    lines.push("            else:");
    lines.push('                diffs.extend(diff_json_subset(item, actual[idx], f"{current_path}[{idx}]"))');
    lines.push("        return diffs");
    lines.push("    if isinstance(expected, dict):");
    lines.push("        if not isinstance(actual, dict):");
    lines.push('            return [f"{current_path}: expected dict"]');
    lines.push("        for k, v in expected.items():");
    lines.push("            if k not in actual:");
    lines.push('                diffs.append(f"{current_path}.{k}: missing key")');
    lines.push("            else:");
    lines.push('                diffs.extend(diff_json_subset(v, actual[k], f"{current_path}.{k}"))');
    lines.push("        return diffs");
    lines.push("    if type(expected) is bool or type(actual) is bool:");
    lines.push("        if expected is not actual:");
    lines.push('            diffs.append(f"{current_path}: expected {expected!r}, got {actual!r}")');
    lines.push("    elif expected != actual:");
    lines.push('        diffs.append(f"{current_path}: expected {expected!r}, got {actual!r}")');
    lines.push("    return diffs");
    lines.push("");
    lines.push("def query_json_path(obj, expr):");
    lines.push('    if not isinstance(expr, str) or not expr.startswith("$"):');
    lines.push("        return (False, None)");
    lines.push("    cur = obj");
    lines.push("    token_re = re.compile(r'''\\.([A-Za-z_$][A-Za-z0-9_$-]*)|\\[(\\d+)\\]|\\[(?:\"([^\"]*)\"|'([^']*)')\\]''')");
    lines.push("    pos = 1");
    lines.push("    tokens = []");
    lines.push("    while pos < len(expr):");
    lines.push("        m = token_re.match(expr, pos)");
    lines.push("        if not m:");
    lines.push("            return (False, None)");
    lines.push("        if m.group(1) is not None:");
    lines.push("            tokens.append(m.group(1))");
    lines.push("        elif m.group(2) is not None:");
    lines.push("            tokens.append(int(m.group(2)))");
    lines.push("        elif m.group(3) is not None:");
    lines.push("            tokens.append(m.group(3))");
    lines.push("        elif m.group(4) is not None:");
    lines.push("            tokens.append(m.group(4))");
    lines.push("        pos = m.end()");
    lines.push("    for tok in tokens:");
    lines.push("        if isinstance(tok, int):");
    lines.push("            if not isinstance(cur, list) or tok < 0 or tok >= len(cur):");
    lines.push("                return (False, None)");
    lines.push("            cur = cur[tok]");
    lines.push("        else:");
    lines.push("            if not isinstance(cur, dict) or tok not in cur:");
    lines.push("                return (False, None)");
    lines.push("            cur = cur[tok]");
    lines.push("    return (True, cur)");
    lines.push("");
    lines.push('def validate_json_schema(value, schema, current_path="$"):');
    lines.push("    errors = []");
    lines.push("    if not isinstance(schema, dict):");
    lines.push("        return errors");
    lines.push('    if schema.get("nullable") is True and value is None:');
    lines.push("        return errors");
    lines.push('    if "type" in schema:');
    lines.push('        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]');
    lines.push("        def _matches(t):");
    lines.push('            if t == "null": return value is None');
    lines.push('            if t == "array": return isinstance(value, list)');
    lines.push('            if t == "object": return isinstance(value, dict)');
    lines.push('            if t == "boolean": return isinstance(value, bool)');
    lines.push('            if t == "integer": return isinstance(value, int) and not isinstance(value, bool)');
    lines.push('            if t == "number": return isinstance(value, (int, float)) and not isinstance(value, bool)');
    lines.push('            if t == "string": return isinstance(value, str)');
    lines.push("            return True");
    lines.push("        if not any(_matches(t) for t in types):");
    lines.push('            errors.append(f"{current_path}: type mismatch")');
    lines.push("    if isinstance(value, dict):");
    lines.push('        for req_key in schema.get("required", []):');
    lines.push("            if req_key not in value:");
    lines.push('                errors.append(f"{current_path}.{req_key}: missing required")');
    lines.push('        props = schema.get("properties")');
    lines.push("        if isinstance(props, dict):");
    lines.push("            for k, sub in props.items():");
    lines.push("                if k in value and isinstance(sub, dict):");
    lines.push('                    errors.extend(validate_json_schema(value[k], sub, f"{current_path}.{k}"))');
    lines.push("    elif isinstance(value, list):");
    lines.push('        items_schema = schema.get("items")');
    lines.push("        if isinstance(items_schema, dict):");
    lines.push("            for idx, item in enumerate(value):");
    lines.push('                errors.extend(validate_json_schema(item, items_schema, f"{current_path}[{idx}]"))');
    lines.push("    return errors");
    lines.push("");
  }

  if (typesUsed.has("http") || typesUsed.has("http_stream") || typesUsed.has("http_workflow") || typesUsed.has("web_route")) {
    lines.push("def build_url(base, route_path, query=None):");
    lines.push('    norm_base = base if re.match(r"^https?://", base, re.I) else "http://" + base');
    lines.push('    url = route_path if re.match(r"^https?://", route_path, re.I) else urllib.parse.urljoin(norm_base.rstrip("/") + "/", route_path.lstrip("/"))');
    lines.push("    if query:");
    lines.push("        parts = urllib.parse.urlsplit(url)");
    lines.push("        existing = dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))");
    lines.push("        existing.update({str(k): str(v) for k, v in query.items()})");
    lines.push("        url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(existing), parts.fragment))");
    lines.push("    return url");
    lines.push("");
    lines.push("def send_http(url, method, headers, body_bytes, timeout_ms):");
    lines.push("    req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method)");
    lines.push("    started = time.monotonic()");
    lines.push("    try:");
    lines.push("        with urllib.request.urlopen(req, timeout=max(0.1, timeout_ms / 1000.0)) as resp:");
    lines.push('            text = resp.read().decode("utf-8", errors="replace")');
    lines.push("            hdrs = {k.lower(): v for k, v in resp.headers.items()}");
    lines.push("            return resp.status, hdrs, text, (time.monotonic() - started) * 1000.0");
    lines.push("    except urllib.error.HTTPError as err:");
    lines.push('        text = err.read().decode("utf-8", errors="replace")');
    lines.push("        hdrs = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}");
    lines.push("        return err.code, hdrs, text, (time.monotonic() - started) * 1000.0");
    lines.push("");
  }

  if (typesUsed.has("web_route")) {
    lines.push("def strip_html(html):");
    lines.push('    s = re.sub(r"<script[\\s\\S]*?</script>", " ", html, flags=re.I)');
    lines.push('    s = re.sub(r"<style[\\s\\S]*?</style>", " ", s, flags=re.I)');
    lines.push('    s = re.sub(r"<[^>]+>", " ", s)');
    lines.push('    s = s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")');
    lines.push('    return re.sub(r"\\s+", " ", s).strip()');
    lines.push("");
    lines.push("def extract_html_title(html):");
    lines.push('    m = re.search(r"<title[^>]*>([\\s\\S]*?)</title>", html, flags=re.I)');
    lines.push('    return strip_html(m.group(1)) if m else ""');
    lines.push("");
    lines.push('def check_html_landmark(html, tag, text_contains=""):');
    lines.push('    safe_tag = re.sub(r"[^a-zA-Z0-9_-]", "", tag)');
    lines.push("    if not safe_tag:");
    lines.push("        return False");
    lines.push('    matches = list(re.finditer(rf"<{safe_tag}\\b[^>]*>([\\s\\S]*?)</{safe_tag}>", html, flags=re.I))');
    lines.push("    if matches:");
    lines.push("        if not text_contains:");
    lines.push("            return True");
    lines.push("        return any(text_contains in strip_html(m.group(1)) for m in matches)");
    lines.push("    if not text_contains:");
    lines.push('        return re.search(rf"<{safe_tag}\\b[^>]*>", html, flags=re.I) is not None');
    lines.push("    return False");
    lines.push("");
  }

  if (typesUsed.has("repo_exports")) {
    lines.push("def scan_exports(source_text):");
    lines.push("    names = set()");
    lines.push('    for m in re.finditer(r"export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function|class|const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)", source_text):');
    lines.push("        names.add(m.group(1))");
    lines.push('    for m in re.finditer(r"export\\s*\\{([^}]+)\\}", source_text):');
    lines.push('        for part in m.group(1).split(","):');
    lines.push('            cleaned = re.sub(r"\\btype\\s+", "", part).strip()');
    lines.push("            if not cleaned:");
    lines.push("                continue");
    lines.push('            as_m = re.search(r"\\bas\\s+([A-Za-z_$][A-Za-z0-9_$]*)$", cleaned)');
    lines.push("            if as_m:");
    lines.push("                names.add(as_m.group(1))");
    lines.push("            else:");
    lines.push('                id_m = re.match(r"^([A-Za-z_$][A-Za-z0-9_$]*)", cleaned)');
    lines.push("                if id_m:");
    lines.push("                    names.add(id_m.group(1))");
    lines.push('    if re.search(r"export\\s+default\\b", source_text):');
    lines.push('        names.add("default")');
    lines.push('    for m in re.finditer(r"(?:module\\.)?exports\\.([A-Za-z_$][A-Za-z0-9_$]*)\\s*=", source_text):');
    lines.push("        names.add(m.group(1))");
    lines.push('    for m in re.finditer(r"^(?:async\\s+)?(?:def|class)\\s+([A-Za-z_][A-Za-z0-9_]*)", source_text, flags=re.M):');
    lines.push("        names.add(m.group(1))");
    lines.push("    return names");
    lines.push("");
  }

  const usedNames = new Set<string>();
  for (const spec of specs) {
    const fnName = makeUniquePyTestName(spec.id, usedNames);
    lines.push(`def ${fnName}():`);
    lines.push(`    # ${sanitizeComment(`${spec.id}: ${spec.description}`)}`);

    if (spec.type === "command") {
      lines.push(`    target = resolve_target("command", ${safePyLiteral(spec.defaultTarget)})`);
      lines.push(
        `    run = run_command(target, ${safePyLiteral(spec.args)}, ${safePyLiteral(spec.stdin)}, ${safePyLiteral(spec.env)}, ${safePyLiteral(spec.cwd)}, ${safePyLiteral(spec.timeoutMs)})`
      );
      lines.push(`    stdout = normalize_text(run.stdout, ${safePyLiteral(spec.normalize)})`);
      lines.push(`    stderr = normalize_text(run.stderr, ${safePyLiteral(spec.normalize)})`);
      if (spec.exitCode !== undefined) {
        if (Array.isArray(spec.exitCode)) {
          lines.push(`    assert run.returncode in ${safePyLiteral(spec.exitCode)}, f"unexpected exitCode: {run.returncode}"`);
        } else {
          lines.push(`    assert run.returncode == ${safePyLiteral(spec.exitCode)}, f"expected exitCode ${spec.exitCode}, got {run.returncode}"`);
        }
      }
      if (spec.stdoutExact !== undefined) {
        lines.push(`    assert stdout == normalize_text(${safePyLiteral(spec.stdoutExact)}, ${safePyLiteral(spec.normalize)})`);
      }
      for (const needle of spec.stdoutContains) {
        lines.push(`    assert ${safePyLiteral(needle)} in stdout`);
      }
      for (const needle of spec.stdoutNotContains) {
        lines.push(`    assert ${safePyLiteral(needle)} not in stdout`);
      }
      for (const pattern of spec.stdoutRegex) {
        lines.push(`    assert re.search(${safePyLiteral(pattern)}, stdout) is not None`);
      }
      if (spec.stderrExact !== undefined) {
        lines.push(`    assert stderr == normalize_text(${safePyLiteral(spec.stderrExact)}, ${safePyLiteral(spec.normalize)})`);
      }
      for (const needle of spec.stderrContains) {
        lines.push(`    assert ${safePyLiteral(needle)} in stderr`);
      }
      if (spec.goldenStdout !== undefined) {
        lines.push(
          `    assert normalize_golden(stdout) == normalize_golden(normalize_text(${safePyLiteral(spec.goldenStdout)}, ${safePyLiteral(spec.normalize)}))`
        );
      }
      const needsJson = spec.jsonSchema !== undefined || spec.jsonSubset !== undefined || spec.jsonPaths.length > 0;
      if (needsJson) {
        lines.push('    parsed_json = json.loads(normalize_text(run.stdout, ["ansi"]).strip())');
        if (spec.jsonSchema !== undefined) {
          lines.push(`    assert validate_json_schema(parsed_json, ${safePyLiteral(spec.jsonSchema)}) == []`);
        }
        if (spec.jsonSubset !== undefined) {
          lines.push(`    assert diff_json_subset(${safePyLiteral(spec.jsonSubset)}, parsed_json) == []`);
        }
        for (const jp of spec.jsonPaths) {
          lines.push(`    found, val = query_json_path(parsed_json, ${safePyLiteral(jp.path)})`);
          lines.push("    assert found");
          if (Object.prototype.hasOwnProperty.call(jp, "equals")) {
            lines.push(`    assert val == ${safePyLiteral(jp.equals)}`);
          } else if (typeof jp.matches === "string") {
            lines.push(`    assert re.search(${safePyLiteral(jp.matches)}, str(val)) is not None`);
          }
        }
      }
    } else if (spec.type === "http") {
      lines.push(`    base = resolve_target("http", ${safePyLiteral(spec.defaultTarget)})`);
      lines.push(`    url = build_url(base, ${safePyLiteral(spec.path)}, ${safePyLiteral(spec.query)})`);
      lines.push(
        spec.hadSensitiveHeaders
          ? `    headers = apply_optional_auth_header(${safePyLiteral(spec.headers)})`
          : `    headers = dict(${safePyLiteral(spec.headers)})`
      );
      const hasBody = spec.hasBody && spec.method !== "GET" && spec.method !== "HEAD";
      if (hasBody) {
        lines.push(`    raw_body = ${safePyLiteral(spec.body)}`);
        lines.push('    body_bytes = (raw_body if isinstance(raw_body, str) else json.dumps(raw_body)).encode("utf-8")');
        lines.push('    if not isinstance(raw_body, str) and not any(k.lower() == "content-type" for k in headers):');
        lines.push('        headers["Content-Type"] = "application/json"');
      } else {
        lines.push("    body_bytes = None");
      }
      lines.push(`    status, resp_headers, text, duration_ms = send_http(url, ${safePyLiteral(spec.method)}, headers, body_bytes, ${safePyLiteral(spec.timeoutMs)})`);
      if (spec.status !== undefined) {
        if (Array.isArray(spec.status)) {
          lines.push(`    assert status in ${safePyLiteral(spec.status)}, f"unexpected status: {status}"`);
        } else {
          lines.push(`    assert status == ${safePyLiteral(spec.status)}, f"expected status ${spec.status}, got {status}"`);
        }
      }
      if (spec.maxLatencyMs !== undefined) {
        lines.push(`    assert duration_ms <= ${safePyLiteral(spec.maxLatencyMs)}`);
      }
      for (const [hdrKey, hdrVal] of Object.entries(spec.expectedHeaders)) {
        lines.push(`    hdr_actual = resp_headers.get(${safePyLiteral(hdrKey.toLowerCase())})`);
        lines.push("    assert hdr_actual is not None");
        lines.push(`    assert ${safePyLiteral(hdrVal.toLowerCase())} in hdr_actual.lower()`);
      }
      if (spec.bodyExact !== undefined) {
        lines.push(`    assert text == ${safePyLiteral(spec.bodyExact)}`);
      }
      for (const needle of spec.bodyContains) {
        lines.push(`    assert ${safePyLiteral(needle)} in text`);
      }
      const needsJson = spec.jsonSchema !== undefined || spec.jsonSubset !== undefined || spec.jsonPaths.length > 0;
      if (needsJson) {
        lines.push("    parsed_json = json.loads(text)");
        if (spec.jsonSchema !== undefined) {
          lines.push(`    assert validate_json_schema(parsed_json, ${safePyLiteral(spec.jsonSchema)}) == []`);
        }
        if (spec.jsonSubset !== undefined) {
          lines.push(`    assert diff_json_subset(${safePyLiteral(spec.jsonSubset)}, parsed_json) == []`);
        }
        for (const jp of spec.jsonPaths) {
          lines.push(`    found, val = query_json_path(parsed_json, ${safePyLiteral(jp.path)})`);
          lines.push("    assert found");
          if (Object.prototype.hasOwnProperty.call(jp, "equals")) {
            lines.push(`    assert val == ${safePyLiteral(jp.equals)}`);
          } else if (typeof jp.matches === "string") {
            lines.push(`    assert re.search(${safePyLiteral(jp.matches)}, str(val)) is not None`);
          }
        }
      }
    } else if (spec.type === "web_route") {
      lines.push(`    base = resolve_target("web_route", ${safePyLiteral(spec.defaultTarget)})`);
      lines.push(`    url = build_url(base, ${safePyLiteral(spec.routePath)})`);
      lines.push(
        spec.hadSensitiveHeaders
          ? `    headers = apply_optional_auth_header(${safePyLiteral(spec.headers)})`
          : `    headers = dict(${safePyLiteral(spec.headers)})`
      );
      lines.push(`    status, _, html, _ = send_http(url, "GET", headers, None, ${safePyLiteral(spec.timeoutMs)})`);
      if (spec.status !== undefined) {
        if (Array.isArray(spec.status)) {
          lines.push(`    assert status in ${safePyLiteral(spec.status)}, f"unexpected status: {status}"`);
        } else {
          lines.push(`    assert status == ${safePyLiteral(spec.status)}, f"expected status ${spec.status}, got {status}"`);
        }
      } else {
        lines.push("    assert 200 <= status < 400");
      }
      if (spec.titleContains !== undefined) {
        lines.push(`    assert ${safePyLiteral(spec.titleContains)} in extract_html_title(html)`);
      }
      for (const needle of spec.bodyContains) {
        lines.push(`    assert ${safePyLiteral(needle)} in html`);
      }
      for (const lm of spec.landmarks) {
        if (lm.required === false) continue;
        lines.push(`    assert check_html_landmark(html, ${safePyLiteral(lm.tag)}, ${safePyLiteral(lm.textContains ?? "")})`);
      }
    } else if (spec.type === "repo_exports") {
      // repo_exports
      lines.push(`    root = Path(resolve_target("repo_exports", ${safePyLiteral(spec.defaultTarget)})).resolve()`);
      lines.push("    assert root.is_dir()");
      for (const rel of spec.filesPresent) {
        lines.push(`    assert (root / ${safePyLiteral(rel)}).exists()`);
      }
      if (spec.exports.length > 0 && spec.modulePath) {
        lines.push(`    mod_file = root / ${safePyLiteral(spec.modulePath)}`);
        lines.push("    assert mod_file.is_file()");
        lines.push('    exported = scan_exports(mod_file.read_text(encoding="utf-8"))');
        for (const exp of spec.exports) {
          lines.push(`    assert ${safePyLiteral(exp.name)} in exported`);
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

function generateShell(
  contract: ContractV02,
  specs: readonly PreparedSpec[],
  skippedIds: readonly string[],
  options: ExportTestsOptions,
  includeSkippedComments: boolean
): string {
  const defaultTarget = resolveDefaultTargetForContract(contract, options.target);
  const lines: string[] = [];

  lines.push("#!/usr/bin/env bash");
  lines.push("set -euo pipefail");
  lines.push("");
  lines.push(...buildHeaderLines("#", contract, options, skippedIds, includeSkippedComments));
  lines.push("");
  lines.push(`DEFAULT_TARGET=${safeShellSingleQuote(defaultTarget)}`);
  lines.push('if [ -n "${VIBECODE_TARGET:-}" ]; then');
  lines.push('  DEFAULT_TARGET="$VIBECODE_TARGET"');
  lines.push("fi");
  lines.push("");
  lines.push("PASSED=0");
  lines.push("FAILED=0");
  lines.push('TMP_DIR="$(mktemp -d)"');
  lines.push('trap \'rm -rf "$TMP_DIR"\' EXIT');
  lines.push("");
  lines.push("pass_case() {");
  lines.push("  PASSED=$((PASSED + 1))");
  lines.push('  printf \'PASS: %s\\n\' "$1"');
  lines.push("}");
  lines.push("");
  lines.push("fail_case() {");
  lines.push("  FAILED=$((FAILED + 1))");
  lines.push('  printf \'FAIL: %s (%s)\\n\' "$1" "$2" >&2');
  lines.push("}");
  lines.push("");
  lines.push("resolve_target() {");
  lines.push('  local kind="$1"');
  lines.push('  local fallback="$2"');
  lines.push('  case "$kind" in');
  lines.push('    command) if [ -n "${VIBECODE_CLI_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_CLI_TARGET"; return; fi ;;');
  lines.push('    http) if [ -n "${VIBECODE_API_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_API_TARGET"; return; fi');
  lines.push('          if [ -n "${VIBECODE_HTTP_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_HTTP_TARGET"; return; fi ;;');
  lines.push('    web_route) if [ -n "${VIBECODE_WEB_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_WEB_TARGET"; return; fi');
  lines.push('               if [ -n "${VIBECODE_API_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_API_TARGET"; return; fi');
  lines.push('               if [ -n "${VIBECODE_HTTP_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_HTTP_TARGET"; return; fi ;;');
  lines.push('    repo_exports) if [ -n "${VIBECODE_REPO_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_REPO_TARGET"; return; fi ;;');
  lines.push("  esac");
  lines.push('  if [ -n "${VIBECODE_TARGET:-}" ]; then printf \'%s\' "$VIBECODE_TARGET"; return; fi');
  lines.push('  if [ -n "$fallback" ]; then printf \'%s\' "$fallback"; return; fi');
  lines.push('  printf \'%s\' "$DEFAULT_TARGET"');
  lines.push("}");
  lines.push("");

  specs.forEach((spec, idx) => {
    const fnName = `run_case_${idx + 1}`;
    const safeLabel = safeShellSingleQuote(sanitizeComment(`${spec.id}: ${spec.description}`));
    lines.push(`# ${sanitizeComment(`${spec.id}: ${spec.description}`)}`);
    lines.push(`${fnName}() {`);
    lines.push(`  local label=${safeLabel}`);

    if (spec.type === "command") {
      lines.push(`  local target="$(resolve_target 'command' ${safeShellSingleQuote(spec.defaultTarget)})"`);
      lines.push('  local out_file="$TMP_DIR/stdout.txt"');
      lines.push('  local err_file="$TMP_DIR/stderr.txt"');
      lines.push('  local -a cmd_tokens=()');
      lines.push('  read -r -a cmd_tokens <<< "$target"');
      lines.push("  if [ ${#cmd_tokens[@]} -eq 0 ]; then fail_case \"$label\" 'empty command target'; return; fi");
      for (const arg of spec.args) {
        lines.push(`  cmd_tokens+=(${safeShellSingleQuote(arg)})`);
      }
      lines.push("  local rc=0");
      lines.push("  set +e");
      const envPrefixParts = Object.entries(spec.env).map(
        ([k, v]) => `${safeShellSingleQuote(`${k}=${v}`)}`
      );
      const runLine = envPrefixParts.length > 0
        ? `env ${envPrefixParts.join(" ")} "\${cmd_tokens[@]}"`
        : '"${cmd_tokens[@]}"';
      if (spec.stdin !== null) {
        lines.push(`  printf '%s' ${safeShellSingleQuote(spec.stdin)} | ${runLine} >"$out_file" 2>"$err_file"`);
      } else {
        lines.push(`  ${runLine} >"$out_file" 2>"$err_file"`);
      }
      lines.push("  rc=$?");
      lines.push("  set -e");

      if (spec.exitCode !== undefined) {
        if (Array.isArray(spec.exitCode)) {
          const checks = spec.exitCode.map((c) => `[ "$rc" -ne ${safeShellSingleQuote(String(c))} ]`).join(" && ");
          lines.push(`  if ${checks}; then fail_case "$label" "unexpected exit code $rc"; return; fi`);
        } else {
          lines.push(`  if [ "$rc" -ne ${safeShellSingleQuote(String(spec.exitCode))} ]; then fail_case "$label" "expected exit code ${spec.exitCode}, got $rc"; return; fi`);
        }
      }
      if (spec.stdoutExact !== undefined) {
        lines.push('  local actual_out="$(cat "$out_file")"');
        lines.push(`  if [ "$actual_out" != ${safeShellSingleQuote(spec.stdoutExact)} ]; then fail_case "$label" 'stdoutExact mismatch'; return; fi`);
      }
      for (const needle of spec.stdoutContains) {
        lines.push(`  if ! grep -Fq -- ${safeShellSingleQuote(needle)} "$out_file"; then fail_case "$label" 'stdout missing substring'; return; fi`);
      }
      for (const needle of spec.stdoutNotContains) {
        lines.push(`  if grep -Fq -- ${safeShellSingleQuote(needle)} "$out_file"; then fail_case "$label" 'stdout contained forbidden substring'; return; fi`);
      }
      for (const pattern of spec.stdoutRegex) {
        lines.push(`  if ! grep -Eq -- ${safeShellSingleQuote(pattern)} "$out_file"; then fail_case "$label" 'stdout regex mismatch'; return; fi`);
      }
      if (spec.stderrExact !== undefined) {
        lines.push('  local actual_err="$(cat "$err_file")"');
        lines.push(`  if [ "$actual_err" != ${safeShellSingleQuote(spec.stderrExact)} ]; then fail_case "$label" 'stderrExact mismatch'; return; fi`);
      }
      for (const needle of spec.stderrContains) {
        lines.push(`  if ! grep -Fq -- ${safeShellSingleQuote(needle)} "$err_file"; then fail_case "$label" 'stderr missing substring'; return; fi`);
      }
      if (spec.goldenStdout !== undefined) {
        lines.push('  local actual_golden="$(cat "$out_file")"');
        lines.push(`  if [ "$actual_golden" != ${safeShellSingleQuote(spec.goldenStdout.replace(/\r\n/g, "\n").replace(/\n$/, ""))} ]; then fail_case "$label" 'goldenStdout mismatch'; return; fi`);
      }
      lines.push('  pass_case "$label"');
    } else if (spec.type === "http") {
      lines.push(`  local base="$(resolve_target 'http' ${safeShellSingleQuote(spec.defaultTarget)})"`);
      const qs = new URLSearchParams(spec.query).toString();
      const relPath = qs ? (spec.path.includes("?") ? `${spec.path}&${qs}` : `${spec.path}?${qs}`) : spec.path;
      lines.push(`  local req_path=${safeShellSingleQuote(relPath)}`);
      lines.push('  local url=""');
      lines.push('  case "$req_path" in');
      lines.push('    http://*|https://*) url="$req_path" ;;');
      lines.push('    *) url="${base%/}/${req_path#/}" ;;');
      lines.push("  esac");
      lines.push('  local body_file="$TMP_DIR/http_body.txt"');
      lines.push('  local hdr_file="$TMP_DIR/http_headers.txt"');
      lines.push(`  local -a curl_args=('-sS' '-X' ${safeShellSingleQuote(spec.method)} '-D' "$hdr_file" '-o' "$body_file" '-w' '%{http_code}')`);
      for (const [k, v] of Object.entries(spec.headers)) {
        lines.push(`  curl_args+=('-H' ${safeShellSingleQuote(`${k}: ${v}`)})`);
      }
      if (spec.hadSensitiveHeaders) {
        lines.push('  if [ -n "${VIBECODE_AUTH_HEADER:-}" ]; then');
        lines.push('    case "${VIBECODE_AUTH_HEADER}" in');
        lines.push('      *:*) curl_args+=(\'-H\' "${VIBECODE_AUTH_HEADER}") ;;');
        lines.push('      *) curl_args+=(\'-H\' "Authorization: ${VIBECODE_AUTH_HEADER}") ;;');
        lines.push("    esac");
        lines.push("  fi");
      }
      const hasBody = spec.hasBody && spec.method !== "GET" && spec.method !== "HEAD";
      if (hasBody) {
        const serializedBody = typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body);
        if (typeof spec.body !== "string" && !Object.keys(spec.headers).some((k) => k.toLowerCase() === "content-type")) {
          lines.push("  curl_args+=('-H' 'Content-Type: application/json')");
        }
        lines.push(`  curl_args+=('--data-raw' ${safeShellSingleQuote(serializedBody)})`);
      }
      lines.push('  local status=""');
      lines.push('  status="$(curl "${curl_args[@]}" "$url")" || { fail_case "$label" \'curl request failed\'; return; }');
      if (spec.status !== undefined) {
        if (Array.isArray(spec.status)) {
          const checks = spec.status.map((s) => `[ "$status" != ${safeShellSingleQuote(String(s))} ]`).join(" && ");
          lines.push(`  if ${checks}; then fail_case "$label" "unexpected status $status"; return; fi`);
        } else {
          lines.push(`  if [ "$status" != ${safeShellSingleQuote(String(spec.status))} ]; then fail_case "$label" "expected status ${spec.status}, got $status"; return; fi`);
        }
      }
      for (const [hdrKey, hdrVal] of Object.entries(spec.expectedHeaders)) {
        lines.push(`  if ! grep -Fiq -- ${safeShellSingleQuote(`${hdrKey}:`)} "$hdr_file" || ! grep -Fiq -- ${safeShellSingleQuote(hdrVal)} "$hdr_file"; then fail_case "$label" 'expected header mismatch'; return; fi`);
      }
      if (spec.bodyExact !== undefined) {
        lines.push('  local actual_body="$(cat "$body_file")"');
        lines.push(`  if [ "$actual_body" != ${safeShellSingleQuote(spec.bodyExact)} ]; then fail_case "$label" 'bodyExact mismatch'; return; fi`);
      }
      for (const needle of spec.bodyContains) {
        lines.push(`  if ! grep -Fq -- ${safeShellSingleQuote(needle)} "$body_file"; then fail_case "$label" 'body missing substring'; return; fi`);
      }
      lines.push('  pass_case "$label"');
    } else if (spec.type === "web_route") {
      lines.push(`  local base="$(resolve_target 'web_route' ${safeShellSingleQuote(spec.defaultTarget)})"`);
      lines.push(`  local req_path=${safeShellSingleQuote(spec.routePath)}`);
      lines.push('  local url=""');
      lines.push('  case "$req_path" in');
      lines.push('    http://*|https://*) url="$req_path" ;;');
      lines.push('    *) url="${base%/}/${req_path#/}" ;;');
      lines.push("  esac");
      lines.push('  local html_file="$TMP_DIR/web_body.html"');
      lines.push('  local -a curl_args=(\'-sSL\' \'-o\' "$html_file" \'-w\' \'%{http_code}\')');
      for (const [k, v] of Object.entries(spec.headers)) {
        lines.push(`  curl_args+=('-H' ${safeShellSingleQuote(`${k}: ${v}`)})`);
      }
      if (spec.hadSensitiveHeaders) {
        lines.push('  if [ -n "${VIBECODE_AUTH_HEADER:-}" ]; then');
        lines.push('    case "${VIBECODE_AUTH_HEADER}" in');
        lines.push('      *:*) curl_args+=(\'-H\' "${VIBECODE_AUTH_HEADER}") ;;');
        lines.push('      *) curl_args+=(\'-H\' "Authorization: ${VIBECODE_AUTH_HEADER}") ;;');
        lines.push("    esac");
        lines.push("  fi");
      }
      lines.push('  local status=""');
      lines.push('  status="$(curl "${curl_args[@]}" "$url")" || { fail_case "$label" \'curl request failed\'; return; }');
      if (spec.status !== undefined) {
        if (Array.isArray(spec.status)) {
          const checks = spec.status.map((s) => `[ "$status" != ${safeShellSingleQuote(String(s))} ]`).join(" && ");
          lines.push(`  if ${checks}; then fail_case "$label" "unexpected status $status"; return; fi`);
        } else {
          lines.push(`  if [ "$status" != ${safeShellSingleQuote(String(spec.status))} ]; then fail_case "$label" "expected status ${spec.status}, got $status"; return; fi`);
        }
      } else {
        lines.push('  if [ "$status" -lt 200 ] || [ "$status" -ge 400 ]; then fail_case "$label" "expected 2xx/3xx status, got $status"; return; fi');
      }
      if (spec.titleContains !== undefined) {
        lines.push(`  if ! grep -Fiq -- ${safeShellSingleQuote(spec.titleContains)} "$html_file"; then fail_case "$label" 'title missing expected text'; return; fi`);
      }
      for (const needle of spec.bodyContains) {
        lines.push(`  if ! grep -Fq -- ${safeShellSingleQuote(needle)} "$html_file"; then fail_case "$label" 'html missing substring'; return; fi`);
      }
      for (const lm of spec.landmarks) {
        if (lm.required === false) continue;
        const safeTag = lm.tag.replace(/[^a-zA-Z0-9_-]/g, "");
        if (safeTag) {
          lines.push(`  if ! grep -Eiq -- ${safeShellSingleQuote(`<${safeTag}\\b`)} "$html_file"; then fail_case "$label" 'missing HTML landmark'; return; fi`);
        }
        if (lm.textContains) {
          lines.push(`  if ! grep -Fq -- ${safeShellSingleQuote(lm.textContains)} "$html_file"; then fail_case "$label" 'landmark text missing'; return; fi`);
        }
      }
      lines.push('  pass_case "$label"');
    } else if (spec.type === "repo_exports") {
      // repo_exports
      lines.push(`  local root="$(resolve_target 'repo_exports' ${safeShellSingleQuote(spec.defaultTarget)})"`);
      lines.push('  if [ ! -d "$root" ]; then fail_case "$label" \'repo target directory missing\'; return; fi');
      for (const rel of spec.filesPresent) {
        lines.push(`  if [ ! -e "$root/"${safeShellSingleQuote(rel)} ]; then fail_case "$label" 'missing expected file'; return; fi`);
      }
      if (spec.exports.length > 0 && spec.modulePath) {
        lines.push(`  local mod_file="$root/"${safeShellSingleQuote(spec.modulePath)}`);
        lines.push('  if [ ! -f "$mod_file" ]; then fail_case "$label" \'module file missing\'; return; fi');
        for (const exp of spec.exports) {
          lines.push(`  if ! grep -Fq -- ${safeShellSingleQuote(exp.name)} "$mod_file"; then fail_case "$label" 'missing expected export'; return; fi`);
        }
      }
      lines.push('  pass_case "$label"');
    }

    lines.push("}");
    lines.push("");
  });

  specs.forEach((_spec, idx) => {
    lines.push(`run_case_${idx + 1}`);
  });
  lines.push("");
  lines.push('printf \'Summary: %d passed, %d failed\\n\' "$PASSED" "$FAILED"');
  lines.push('if [ "$FAILED" -gt 0 ]; then exit 1; fi');
  lines.push("");

  return lines.join("\n");
}

export function exportContractTests(
  contract: ContractV02,
  options: ExportTestsOptions = {}
): ExportTestsResult {
  validateContractInput(contract);

  const formatRaw = options.format ?? "node-test";
  if (typeof formatRaw !== "string" || !VALID_FORMATS.has(formatRaw)) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      `Unsupported test export format: ${String(formatRaw)}. Expected one of: node-test, vitest, pytest, shell, playwright.`
    );
  }
  const format = formatRaw as TestExportFormat;
  const includeSkippedComments = options.includeSkippedComments !== false;

  if (format === "playwright") {
    return exportPlaywrightTests(contract, {
      target: options.target,
      contractPath: options.contractPath,
      includeSkippedComments
    });
  }

  let excludedHoldoutCount = 0;
  const skippedIds: string[] = [];
  const specs: PreparedSpec[] = [];

  for (const inv of contract.invariants) {
    if (inv.holdout === true) {
      excludedHoldoutCount += 1;
      continue;
    }
    const prepared = prepareInvariant(contract, inv, options.target, format);
    if (!prepared) {
      skippedIds.push(inv.id);
      continue;
    }
    specs.push(prepared);
  }

  let code: string;
  if (format === "node-test" || format === "vitest") {
    code = generateNodeTestOrVitest(format, contract, specs, skippedIds, options, includeSkippedComments);
  } else if (format === "pytest") {
    code = generatePytest(contract, specs, skippedIds, options, includeSkippedComments);
  } else {
    code = generateShell(contract, specs, skippedIds, options, includeSkippedComments);
  }

  return {
    format,
    suggestedFilename: SUGGESTED_FILENAMES[format],
    code,
    exportedCount: specs.length,
    skippedCount: skippedIds.length,
    skippedIds,
    excludedHoldoutCount
  };
}

export function writeExportedTests(
  contract: ContractV02,
  options: WriteExportedTestsOptions
): WriteExportedTestsResult {
  if (!isRecord(options)) {
    throw new VibecodeError("CONTRACT_INVALID", "writeExportedTests requires a valid non-empty outPath.");
  }
  let result!: ExportTestsResult;
  const resolvedOut = writeExportOutputFile(
    "writeExportedTests",
    options.outPath,
    () => {
      result = exportContractTests(contract, options);
      return result.code;
    },
    { label: "exported tests" }
  );
  return {
    ...result,
    outPath: resolvedOut
  };
}
