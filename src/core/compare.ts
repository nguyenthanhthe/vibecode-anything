import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatCommandSpecForDisplay } from "./config.js";
import { VibecodeError, errorMessage } from "./errors.js";
import { validateHttpUrlNoSsrf } from "./net-security.js";
import { normalizeConcurrency } from "./scheduler.js";
import { makeDefaultContract } from "./schema.js";
import {
  ANSI,
  HTTP_HEADER_NAME_RE,
  HEADER_VALUE_UNSAFE_RE,
  STRICT_CONTROL_CHARS_RE,
  VALID_DOMAINS,
  collectSecretValue,
  defineOwnProp,
  hasCrossPlatformPathEscape,
  hasVaultOrHoldoutSegment,
  isForbiddenObjectKey,
  isHoldoutResultRecord,
  isInsideVaultDirectory,
  isPathWithinDir,
  isPlainObjectSafe,
  isSensitiveHeaderName,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  parseSafeHttpBaseUrl,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  resolvePathViaExistingAncestor,
  stripTerminalEscapes,
  styleAnsi
} from "./security.js";
import { writeSpecFile } from "./spec-writer.js";
import { resolveWorkspace, writeContract, writeLastReport } from "./store.js";
import {
  redactRuntimeVars,
  validateRuntimeVarsObject,
  validateTargetMapObject,
  type TargetMap
} from "./target-map.js";
import { VALID_VERIFY_MODES, normalizeWcagLevel } from "./visual-semantic.js";
import { detectDomain, ingest } from "../ingestors/index.js";
import { redactRuntimeVarsDeep, verifyContract } from "../oracles/index.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type {
  AntiCheatReport,
  ApiEndpointOption,
  ContractV02,
  Diagnostic,
  Domain,
  HttpWorkflowInput,
  IngestDeps,
  IngestDomain,
  Invariant,
  InvariantExpected,
  InvariantResult,
  NextAction,
  NormalizeMode,
  OracleContext,
  ParityReport,
  ProbeSpec,
  VerifyDeps,
  VerifyMode,
  WcagLevel,
  WebFlowOption,
  WebRouteOption
} from "./types.js";

export const VALID_COMPARE_NORMALIZE_MODES: ReadonlySet<NormalizeMode> = new Set([
  "crlf",
  "ansi",
  "timestamps",
  "paths",
  "trim",
  "ids",
  "uuids"
]);

export interface CompareOptions {
  ref?: string;
  refArgv?: string[];
  target?: string;
  targetArgv?: string[];
  targets?: TargetMap;
  domain?: IngestDomain | string;
  name?: string;
  cwd?: string;
  probes?: Array<string | string[] | ProbeSpec> | string | ProbeSpec;
  noDefaultProbes?: boolean;
  device?: string;
  routes?: Array<string | WebRouteOption>;
  crawlDepth?: number;
  holdoutRoutes?: string[];
  flow?: WebFlowOption | HttpWorkflowInput | Array<WebFlowOption | HttpWorkflowInput> | null;
  endpoints?: Array<string | ApiEndpointOption> | null;
  baseUrl?: string;
  env?: Record<string, string>;
  fsDiff?: boolean;
  headers?: Record<string, string>;
  storageState?: string;
  vars?: Record<string, string>;
  normalize?: NormalizeMode[];
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  concurrency?: number;
  pluginRegistry?: PluginRegistry;
  strict?: boolean;
  revealHoldouts?: boolean;
  save?: boolean;
  force?: boolean;
  noSpec?: boolean;
  noReport?: boolean;
}

export interface CompareSummary {
  total: number;
  visible: number;
  holdouts: number;
  passed: number;
  failed: number;
  warned: number;
  skipped: number;
  parity: number;
  compositeScore: number;
}

export interface CompareResult {
  ok: boolean;
  command: "compare";
  domain: Domain;
  ref: string;
  target: string;
  saved: boolean;
  contractPath?: string;
  specPath?: string;
  normalize: NormalizeMode[];
  durationMs: number;
  summary: CompareSummary;
  gate: ParityReport["gate"];
  nextAction: NextAction;
  antiCheat?: AntiCheatReport;
  warnings: Diagnostic[];
  results: InvariantResult[];
}

export interface CompareDeps {
  ingestDeps?: IngestDeps;
  verifyDeps?: VerifyDeps;
}

export interface FormatPrettyCompareOptions {
  color?: boolean;
  maxDiffLines?: number;
}

const MAX_JSON_SUBSET_PRUNE_DEPTH = 16;
const MAX_CLONE_DEPTH = 32;
const MAX_PRETTY_DIFF_LINES = 40;
const MAX_PRETTY_ITEMS = 15;
const MAX_PRETTY_JSON_LINES = 24;
const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const EPOCH_MS_RE = /^\d{13}$/;

const ARTIFACT_WRITING_DOMAINS: ReadonlySet<string> = new Set([
  "web",
  "url",
  "image",
  "video",
  "android"
]);

const API_SUB_DOMAINS: ReadonlySet<string> = new Set([
  "api",
  "postman",
  "curl",
  "graphql",
  "http-file",
  "insomnia",
  "bruno",
  "asyncapi",
  "openrpc",
  "proto"
]);

const DISALLOWED_URL_SCHEME_RE =
  /^(?:file|javascript|data|vbscript|blob|about|mailto|ftp|ftps|gopher):/i;
const EXPLICIT_HTTP_OR_WS_RE = /^(?:https?|wss?):/i;

function safeDeepClone<T>(value: T, depth = 0): T {
  if (depth > MAX_CLONE_DEPTH || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        arr.push(safeDeepClone(value[i], depth + 1));
      } else {
        arr.push(undefined);
      }
    }
    return arr as unknown as T;
  }
  if (!isPlainObjectSafe(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (isForbiddenObjectKey(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !("value" in desc) || desc.value === undefined) continue;
    defineOwnProp(out, key, safeDeepClone(desc.value, depth + 1));
  }
  return out as T;
}

/**
 * Parse and validate `--normalize` modes from a comma-separated string or string array.
 * Rejects empty strings/items and unknown modes with `VibecodeError("CONFIG_INVALID")`.
 */
export function parseNormalizeModes(input?: string | readonly string[]): NormalizeMode[] {
  if (input === undefined) return [];
  const validList = [...VALID_COMPARE_NORMALIZE_MODES].join(", ");
  const out: NormalizeMode[] = [];
  const seen = new Set<NormalizeMode>();

  const pushToken = (rawToken: string): void => {
    const token = rawToken.trim();
    if (!token) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Empty --normalize mode item is not allowed (expected one of ${validList}).`
      );
    }
    if (!VALID_COMPARE_NORMALIZE_MODES.has(token as NormalizeMode)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Invalid --normalize mode ${JSON.stringify(token)} (expected one of ${validList}).`
      );
    }
    const mode = token as NormalizeMode;
    if (!seen.has(mode)) {
      seen.add(mode);
      out.push(mode);
    }
  };

  if (typeof input === "string") {
    if (!input.trim()) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Invalid --normalize value: empty string (expected one of ${validList}).`
      );
    }
    for (const part of input.split(",")) {
      pushToken(part);
    }
    return out;
  }

  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(input, i) || typeof input[i] !== "string") {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Invalid --normalize entry at index ${i}: expected a non-empty mode string.`
        );
      }
      const raw = input[i];
      if (!raw.trim()) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Invalid --normalize entry: empty mode string (expected one of ${validList}).`
        );
      }
      for (const part of raw.split(",")) {
        pushToken(part);
      }
    }
    return out;
  }

  throw new VibecodeError(
    "CONFIG_INVALID",
    `Invalid --normalize value: expected a comma-separated string or array (valid modes: ${validList}).`
  );
}

function isTimestampLeafValue(value: unknown): boolean {
  if (typeof value === "string") {
    return ISO_TIMESTAMP_RE.test(value) || EPOCH_MS_RE.test(value);
  }
  if (typeof value === "number") {
    return (
      Number.isSafeInteger(value) &&
      value >= 1_000_000_000_000 &&
      value <= 9_999_999_999_999
    );
  }
  return false;
}

function pruneTimestampsInArray(arr: readonly unknown[], depth: number): unknown[] {
  if (depth >= MAX_JSON_SUBSET_PRUNE_DEPTH) {
    return safeDeepClone([...arr]);
  }
  const out: unknown[] = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (isPlainObjectSafe(item)) {
      out.push(pruneTimestampsInObject(item, depth + 1));
    } else if (Array.isArray(item)) {
      out.push(pruneTimestampsInArray(item, depth + 1));
    } else {
      out.push(item);
    }
  }
  return out;
}

function pruneTimestampsInObject(
  obj: Record<string, unknown>,
  depth: number
): Record<string, unknown> {
  if (depth >= MAX_JSON_SUBSET_PRUNE_DEPTH) {
    return safeDeepClone(obj);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (isForbiddenObjectKey(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !("value" in desc) || desc.value === undefined) continue;
    const val = desc.value;
    if (isTimestampLeafValue(val)) continue;
    if (isPlainObjectSafe(val)) {
      defineOwnProp(out, key, pruneTimestampsInObject(val, depth + 1));
    } else if (Array.isArray(val)) {
      defineOwnProp(out, key, pruneTimestampsInArray(val, depth + 1));
    } else {
      defineOwnProp(out, key, val);
    }
  }
  return out;
}

function mergeNormalizeModeList(
  existing: readonly unknown[] | undefined,
  modes: readonly NormalizeMode[]
): NormalizeMode[] {
  const merged: NormalizeMode[] = [];
  const seen = new Set<string>();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === "string" && !seen.has(item)) {
        seen.add(item);
        merged.push(item as NormalizeMode);
      }
    }
  }
  for (const mode of modes) {
    if (!seen.has(mode)) {
      seen.add(mode);
      merged.push(mode);
    }
  }
  return merged;
}

/**
 * Return deep-cloned invariants with live comparison normalization modes applied.
 * Never mutates the input array or invariant objects.
 */
export function applyNormalizeModesToInvariants(
  invariants: readonly Invariant[],
  modes: readonly NormalizeMode[]
): Invariant[] {
  if (!Array.isArray(invariants)) return [];
  const cloned = invariants.map((inv) => safeDeepClone(inv));
  if (!Array.isArray(modes) || modes.length === 0) {
    return cloned;
  }

  const hasTimestamps = modes.includes("timestamps");
  const hasIds = modes.includes("ids");
  const hasUuids = modes.includes("uuids");
  const UUID_VAL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const DYNAMIC_ID_KEY_RE = /^(?:id|_id|uuid|guid|requestId|request_id|traceId|trace_id|correlationId|createdAt|created_at|updatedAt|updated_at|timestamp|ts)$/i;
  const pruneVolatileValue = (val: unknown, depth: number): unknown => {
    if (depth > 16 || val === null || val === undefined) return val;
    if (Array.isArray(val)) return val.map((item) => pruneVolatileValue(item, depth + 1));
    if (!isPlainObjectSafe(val)) return val;
    const base = hasTimestamps ? pruneTimestampsInObject(val, depth) : val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(base)) {
      if (isForbiddenObjectKey(k)) continue;
      if (hasIds && DYNAMIC_ID_KEY_RE.test(k)) continue;
      if ((hasUuids || hasIds) && typeof v === "string" && UUID_VAL_RE.test(v)) continue;
      defineOwnProp(out, k, pruneVolatileValue(v, depth + 1));
    }
    return out;
  };
  const pruneJsonSubsetWithSchema = (obj: Record<string, unknown>): void => {
    if (!hasTimestamps && !hasIds && !hasUuids) return;
    if (Array.isArray(obj.jsonSubset)) {
      obj.jsonSubset = pruneVolatileValue(obj.jsonSubset, 0);
      return;
    }
    if (!isPlainObjectSafe(obj.jsonSubset)) return;
    if (obj.jsonSchema === undefined || obj.jsonSchema === null) {
      const required = Object.keys(obj.jsonSubset).filter((k) => !isForbiddenObjectKey(k));
      obj.jsonSchema = { type: "object", required };
    }
    const pruned = pruneVolatileValue(obj.jsonSubset, 0) as Record<string, unknown>;
    if (Object.keys(pruned).length === 0) {
      delete obj.jsonSubset;
    } else {
      obj.jsonSubset = pruned;
    }
  };

  for (const inv of cloned) {
    const expected: InvariantExpected = isPlainObjectSafe(inv.expected) ? inv.expected : {};
    const carriesTextSnapshot =
      expected.stdoutExact !== undefined ||
      expected.stderrExact !== undefined ||
      expected.goldenStdout !== undefined;

    if (inv.type === "command" || carriesTextSnapshot) {
      expected.normalize = mergeNormalizeModeList(expected.normalize, modes);
      inv.expected = expected;
    }

    if (inv.type === "http") {
      expected.normalize = mergeNormalizeModeList(expected.normalize, modes);
      if (isPlainObjectSafe(expected.jsonSubset) || Array.isArray(expected.jsonSubset)) {
        pruneJsonSubsetWithSchema(expected as unknown as Record<string, unknown>);
      }
      inv.expected = expected;
    }

    if (inv.type === "mcp_protocol") {
      const hasMcpTextOrSubset =
        expected.textExact !== undefined ||
        (Array.isArray(expected.textContains) && expected.textContains.length > 0) ||
        expected.jsonSubset !== undefined ||
        (Array.isArray(expected.jsonPaths) && expected.jsonPaths.length > 0);
      if (hasMcpTextOrSubset) {
        expected.normalize = mergeNormalizeModeList(expected.normalize, modes);
        inv.expected = expected;
      }
      if ((hasTimestamps || hasIds || hasUuids) && (isPlainObjectSafe(expected.jsonSubset) || Array.isArray(expected.jsonSubset))) {
        pruneJsonSubsetWithSchema(expected as unknown as Record<string, unknown>);
        inv.expected = expected;
      }
    }

    if (inv.type === "http_stream") {
      const hasOrdered = Array.isArray(expected.orderedEvents) && expected.orderedEvents.length > 0;
      const hasTerminal = isPlainObjectSafe(expected.terminalEvent);
      if (hasOrdered || hasTerminal) {
        expected.normalize = mergeNormalizeModeList(expected.normalize, modes);
        if (hasTimestamps || hasIds || hasUuids) {
          if (hasOrdered) {
            for (const ev of expected.orderedEvents!) {
              if (isPlainObjectSafe(ev)) {
                pruneJsonSubsetWithSchema(ev as unknown as Record<string, unknown>);
              }
            }
          }
          if (hasTerminal) {
            pruneJsonSubsetWithSchema(expected.terminalEvent as unknown as Record<string, unknown>);
          }
        }
        inv.expected = expected;
      }
    }

    if (inv.type === "ws_protocol") {
      const steps: unknown[] =
        isPlainObjectSafe(inv.input) && Array.isArray(inv.input.steps) ? inv.input.steps : [];
      const hasWsExpect = steps.some(
        (step: unknown) =>
          isPlainObjectSafe(step) &&
          step.action === "expect" &&
          (step.textExact !== undefined ||
            step.textContains !== undefined ||
            step.jsonSubset !== undefined ||
            (Array.isArray(step.jsonPaths) && step.jsonPaths.length > 0))
      );
      if (hasWsExpect) {
        expected.normalize = mergeNormalizeModeList(expected.normalize, modes);
        inv.expected = expected;
      }
      if (hasTimestamps) {
        for (const step of steps) {
          if (isPlainObjectSafe(step) && step.action === "expect") {
            pruneJsonSubsetWithSchema(step as unknown as Record<string, unknown>);
          }
        }
      }
    }
  }

  return cloned;
}

function scrubText(
  text: string,
  vars?: Record<string, string>,
  extraSecrets?: ReadonlySet<string>
): string {
  let out = String(text ?? "");
  if (vars && Object.keys(vars).length > 0) {
    out = redactRuntimeVars(out, vars);
  }
  if (extraSecrets && extraSecrets.size > 0) {
    out = redactSecretSpans(out, extraSecrets);
  }
  return redactSensitiveText(out);
}

function scrubDeep<T>(
  value: T,
  vars?: Record<string, string>,
  extraSecrets?: ReadonlySet<string>,
  preserveHashKeys = true
): T {
  const redacted = redactDeepValue(value, {
    maxDepth: MAX_CLONE_DEPTH,
    redactText: (s) => scrubText(s, undefined, extraSecrets),
    ...(preserveHashKeys ? { preserveKeys: PRESERVE_HASH_KEYS } : {})
  }) as T;
  return vars ? redactRuntimeVarsDeep(redacted, vars) : redacted;
}

function scrubErrorForCaller(
  err: unknown,
  vars?: Record<string, string>,
  extraSecrets?: ReadonlySet<string>
): Error {
  const msg = scrubText(errorMessage(err), vars, extraSecrets);
  if (err instanceof VibecodeError) {
    const scrubbedDetails =
      err.details !== undefined ? scrubDeep(err.details, vars, extraSecrets, false) : undefined;
    return new VibecodeError(err.code, msg, {
      ...(err.adapter !== undefined ? { adapter: scrubText(err.adapter, vars, extraSecrets) } : {}),
      ...(err.installHint !== undefined
        ? { installHint: scrubText(err.installHint, vars, extraSecrets) }
        : {}),
      ...(err.fallbackHint !== undefined
        ? { fallbackHint: scrubText(err.fallbackHint, vars, extraSecrets) }
        : {}),
      ...(scrubbedDetails !== undefined ? { details: scrubbedDetails } : {})
    });
  }
  return new Error(msg);
}

function validateUrlCandidate(
  rawValue: string,
  label: string,
  options: { requireHttpOrWs?: boolean; allowWs?: boolean } = {}
): void {
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  if (STRICT_CONTROL_CHARS_RE.test(rawValue)) {
    throw new VibecodeError("CONTRACT_INVALID", `${label} must not contain control characters.`);
  }
  if (DISALLOWED_URL_SCHEME_RE.test(trimmed)) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `${label} uses an unsupported URL scheme.`
    );
  }
  const looksLikeUrl =
    EXPLICIT_HTTP_OR_WS_RE.test(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\\\");
  if (looksLikeUrl) {
    validateHttpUrlNoSsrf(trimmed, {
      allowWs: options.allowWs !== false,
      allowUserinfo: false,
      errorCode: "CONTRACT_INVALID",
      label
    });
    return;
  }
  if (options.requireHttpOrWs) {
    let parsed: URL;
    try {
      parsed = parseSafeHttpBaseUrl(trimmed, { allowWs: options.allowWs === true });
    } catch (err: unknown) {
      throw new VibecodeError("CONTRACT_INVALID", redactSensitiveText(errorMessage(err)));
    }
    validateHttpUrlNoSsrf(parsed.toString(), {
      allowWs: options.allowWs === true,
      allowUserinfo: false,
      errorCode: "CONTRACT_INVALID",
      label
    });
  }
}

function validateEnvOption(
  rawEnv: unknown
): { env: Record<string, string>; secrets: Set<string> } {
  if (!isPlainObjectSafe(rawEnv)) {
    throw new VibecodeError("CONFIG_INVALID", "env must be a plain object mapping variable names to strings.");
  }
  const env: Record<string, string> = {};
  const secrets = new Set<string>();
  for (const key of Object.getOwnPropertyNames(rawEnv)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `env contains forbidden key ${JSON.stringify(key)}.`);
    }
    if (!key.trim() || STRICT_CONTROL_CHARS_RE.test(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid environment variable name ${JSON.stringify(key)}.`);
    }
    if (key.toUpperCase() === "VIBECODE_VAULT_DIR") {
      throw new VibecodeError("CONFIG_INVALID", "env cannot override VIBECODE_VAULT_DIR.");
    }
    const desc = Object.getOwnPropertyDescriptor(rawEnv, key);
    if (!desc || !("value" in desc) || typeof desc.value !== "string") {
      throw new VibecodeError("CONFIG_INVALID", `env "${key}" value must be a string.`);
    }
    if (desc.value.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", `env "${key}" value must not contain NUL bytes.`);
    }
    defineOwnProp(env, key, desc.value);
    if (isSensitiveKeyName(key) || redactSensitiveText(desc.value) !== desc.value) {
      collectSecretValue(secrets, desc.value, { skipVarPlaceholders: true });
    }
  }
  return { env, secrets };
}

function validateHeadersOption(
  rawHeaders: unknown
): { headers: Record<string, string>; secrets: Set<string> } {
  if (!isPlainObjectSafe(rawHeaders)) {
    throw new VibecodeError("CONFIG_INVALID", "headers must be a plain object mapping header names to strings.");
  }
  const headers: Record<string, string> = {};
  const secrets = new Set<string>();
  for (const key of Object.getOwnPropertyNames(rawHeaders)) {
    if (isForbiddenObjectKey(key) || !key.trim() || !HTTP_HEADER_NAME_RE.test(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Invalid HTTP header name ${JSON.stringify(key)}.`);
    }
    const desc = Object.getOwnPropertyDescriptor(rawHeaders, key);
    if (!desc || !("value" in desc) || typeof desc.value !== "string") {
      throw new VibecodeError("CONFIG_INVALID", `Header "${key}" value must be a string.`);
    }
    if (HEADER_VALUE_UNSAFE_RE.test(desc.value) || STRICT_CONTROL_CHARS_RE.test(desc.value)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Header "${key}" value contains unsafe control or newline characters.`
      );
    }
    defineOwnProp(headers, key, desc.value);
    if (isSensitiveHeaderName(key) && desc.value.trim().length > 0) {
      secrets.add(desc.value);
      const bearerMatch = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i.exec(desc.value.trim());
      if (bearerMatch && bearerMatch[1]) {
        secrets.add(bearerMatch[1].trim());
      }
    }
  }
  return { headers, secrets };
}

function validateContainedStorageState(realCwd: string, rawStorageState: unknown): string {
  if (typeof rawStorageState !== "string" || !rawStorageState.trim()) {
    throw new VibecodeError("CONTRACT_INVALID", "storageState must be a non-empty file path.");
  }
  if (STRICT_CONTROL_CHARS_RE.test(rawStorageState)) {
    throw new VibecodeError("CONTRACT_INVALID", "storageState path must not contain control characters.");
  }
  const trimmed = rawStorageState.trim();
  const resolved = path.resolve(realCwd, trimmed);
  if (
    hasCrossPlatformPathEscape(trimmed) ||
    !isPathWithinDir(resolved, realCwd, { allowEqual: false }) ||
    isInsideVaultDirectory(resolved) ||
    hasVaultOrHoldoutSegment(path.relative(realCwd, resolved))
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "storageState must be a regular file inside the workspace directory."
    );
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolved);
  } catch {
    throw new VibecodeError("CONTRACT_INVALID", `storageState file does not exist: ${trimmed}`);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      "storageState must be a regular non-symlink file inside the workspace."
    );
  }
  try {
    const realBase = fs.realpathSync(realCwd);
    const realFile = fs.realpathSync(resolved);
    if (
      !isPathWithinDir(realFile, realBase, { allowEqual: false }) ||
      isInsideVaultDirectory(realFile) ||
      hasVaultOrHoldoutSegment(path.relative(realBase, realFile))
    ) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        "storageState must resolve inside the workspace directory."
      );
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONTRACT_INVALID", "storageState path could not be resolved safely.");
  }
  return resolved;
}

function resolveRefForScratchIngest(realCwd: string, rawRef: string, domain: string): string {
  const lower = domain.toLowerCase();
  if (lower === "image" || lower === "video") {
    if (!EXPLICIT_HTTP_OR_WS_RE.test(rawRef)) {
      return path.resolve(realCwd, rawRef);
    }
    return rawRef;
  }
  if (lower === "android") {
    const sepIdx = rawRef.indexOf("::");
    if (sepIdx >= 0) {
      const apkPart = rawRef.slice(0, sepIdx).trim();
      const componentPart = rawRef.slice(sepIdx + 2).trim();
      if (apkPart) {
        return `${path.resolve(realCwd, apkPart)}::${componentPart}`;
      }
      return rawRef;
    }
    if (/\.apk$/i.test(rawRef)) {
      return path.resolve(realCwd, rawRef);
    }
    return rawRef;
  }
  return rawRef;
}

function quoteCliArg(value: string): string {
  if (value.includes('"') && !value.includes("'")) {
    return `'${value}'`;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

function buildCompareRepro(params: {
  save: boolean;
  ref: string;
  target: string;
  targets?: TargetMap;
  domain: Domain;
  normalize: readonly NormalizeMode[];
  strict: boolean;
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  vars?: Record<string, string>;
  extraSecrets?: ReadonlySet<string>;
  invariantId: string;
}): string {
  const parts: string[] = params.save
    ? ["vibecode-anything verify"]
    : ["vibecode-anything compare", `--ref ${quoteCliArg(params.ref)}`];

  if (params.target) {
    parts.push(`--target ${quoteCliArg(params.target)}`);
  }
  if (params.targets) {
    for (const [d, t] of Object.entries(params.targets)) {
      if (typeof t === "string") {
        parts.push(`--target-map ${quoteCliArg(`${d}=${t}`)}`);
      }
    }
  }
  if (params.save) {
    parts.push(`--invariant ${params.invariantId}`);
  } else {
    parts.push(`--domain ${params.domain}`);
    if (params.normalize.length > 0) {
      parts.push(`--normalize ${params.normalize.join(",")}`);
    }
  }
  if (params.strict) parts.push("--strict");
  if (params.mode && params.mode !== "exact") parts.push(`--mode ${params.mode}`);
  if (params.wcagLevel) parts.push(`--wcag-level ${params.wcagLevel.toLowerCase()}`);

  const scrubbedHead = scrubText(parts.join(" "), params.vars, params.extraSecrets);
  const varNames = params.vars ? Object.keys(params.vars) : [];
  const varFlags = varNames.map((name) => ` --var ${name}=<REDACTED>`).join("");
  return scrubbedHead + varFlags;
}

function scrubContractForPersistence(
  contract: ContractV02,
  vars?: Record<string, string>,
  extraSecrets?: ReadonlySet<string>
): ContractV02 {
  const cloned = safeDeepClone(contract);
  const scrubString = (s: string): string => scrubText(s, vars, extraSecrets);

  cloned.target.sources = (cloned.target.sources || []).map((src) => ({
    ...src,
    ref: scrubString(src.ref),
    meta: redactDeepValue(src.meta || {}, {
      maxDepth: 16,
      redactText: scrubString,
      sensitiveKeyMode: "strings"
    }) as Record<string, unknown>
  }));

  cloned.invariants = (cloned.invariants || []).map((inv) => {
    const nextInv = scrubDeep(inv, vars, extraSecrets, false);
    if (isPlainObjectSafe(nextInv.input)) {
      if (isPlainObjectSafe(nextInv.input.query)) {
        const cleanQuery: Record<string, string | number | boolean> = {};
        for (const [k, v] of Object.entries(nextInv.input.query)) {
          if (isForbiddenObjectKey(k) || v === undefined) continue;
          if (isSensitiveQueryParamName(k) || isSensitiveKeyName(k)) {
            defineOwnProp(cleanQuery, k, "[REDACTED]");
          } else {
            defineOwnProp(cleanQuery, k, v);
          }
        }
        nextInv.input.query = cleanQuery;
      }
      if (isPlainObjectSafe(nextInv.input.headers)) {
        const cleanHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(nextInv.input.headers)) {
          if (isForbiddenObjectKey(k) || typeof v !== "string") continue;
          defineOwnProp(
            cleanHeaders,
            k,
            isSensitiveHeaderName(k) || isSensitiveKeyName(k) ? "[REDACTED]" : scrubString(v)
          );
        }
        nextInv.input.headers = cleanHeaders;
      }
    }
    return nextInv;
  });

  return cloned;
}

/**
 * Compare a live reference (`--ref`) against a live candidate (`--target` / `--target-map`)
 * with zero `.vibecode/` residue unless `options.save === true`.
 */
export async function compareLiveTargets(
  options: CompareOptions = {},
  deps: CompareDeps = {}
): Promise<CompareResult> {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new VibecodeError("CONFIG_INVALID", "compareLiveTargets options must be an object.");
  }

  const startedAt = Date.now();
  if (options.cwd !== undefined) {
    if (typeof options.cwd !== "string" || STRICT_CONTROL_CHARS_RE.test(options.cwd)) {
      throw new VibecodeError("CONFIG_INVALID", "compareLiveTargets cwd must be a string without control characters.");
    }
  }
  const realCwd =
    typeof options.cwd === "string" && options.cwd.trim()
      ? path.resolve(options.cwd)
      : process.cwd();
  const resolvedCwdAncestor = resolvePathViaExistingAncestor(realCwd);
  if (isInsideVaultDirectory(realCwd) || !resolvedCwdAncestor || isInsideVaultDirectory(resolvedCwdAncestor)) {
    throw new VibecodeError("CONFIG_INVALID", "compareLiveTargets cwd must not point inside a holdout vault directory.");
  }

  const vars = options.vars !== undefined ? validateRuntimeVarsObject(options.vars) : undefined;
  let extraSecrets: Set<string> | undefined;

  try {
    let cleanHeaders: Record<string, string> | undefined;
    if (options.headers !== undefined) {
      const validated = validateHeadersOption(options.headers);
      cleanHeaders = validated.headers;
      if (validated.secrets.size > 0) extraSecrets = validated.secrets;
    }
    let cleanEnv: Record<string, string> | undefined;
    if (options.env !== undefined) {
      const validated = validateEnvOption(options.env);
      cleanEnv = validated.env;
      if (validated.secrets.size > 0) {
        extraSecrets ??= new Set<string>();
        for (const s of validated.secrets) extraSecrets.add(s);
      }
    }

    const normalizeModes = parseNormalizeModes(options.normalize);

    let mode: VerifyMode | undefined;
    if (options.mode !== undefined) {
      if (typeof options.mode !== "string" || !VALID_VERIFY_MODES.has(options.mode)) {
        throw new VibecodeError(
          "CONFIG_INVALID",
          `Invalid verify mode: ${String(options.mode)} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
        );
      }
      mode = options.mode;
    }
    const wcagLevel = options.wcagLevel !== undefined ? normalizeWcagLevel(options.wcagLevel) : undefined;

    const concurrency = normalizeConcurrency(options.concurrency);

    if (options.crawlDepth !== undefined) {
      if (
        typeof options.crawlDepth !== "number" ||
        !Number.isSafeInteger(options.crawlDepth) ||
        options.crawlDepth < 1 ||
        options.crawlDepth > 3
      ) {
        throw new VibecodeError("CONFIG_INVALID", "crawlDepth must be an integer between 1 and 3.");
      }
    }

    let rawRef = "";
    let refArgv: string[] | undefined;
    if (options.ref !== undefined) {
      if (typeof options.ref !== "string") {
        throw new VibecodeError("CONFIG_INVALID", "ref must be a non-empty string.");
      }
      rawRef = options.ref.trim();
    }
    if (options.refArgv !== undefined) {
      if (
        !Array.isArray(options.refArgv) ||
        options.refArgv.length === 0 ||
        options.refArgv.some((arg) => typeof arg !== "string") ||
        !options.refArgv[0].trim()
      ) {
        throw new VibecodeError(
          "TARGET_MISSING",
          'Missing --ref "<command-or-url>" for live comparison.'
        );
      }
      refArgv = [...options.refArgv];
      if (!rawRef) {
        rawRef = formatCommandSpecForDisplay(refArgv);
      }
    }
    if (!rawRef) {
      throw new VibecodeError(
        "TARGET_MISSING",
        'Missing --ref "<command-or-url>" for live comparison.'
      );
    }
    if (STRICT_CONTROL_CHARS_RE.test(rawRef)) {
      throw new VibecodeError("CONTRACT_INVALID", "ref must not contain control characters.");
    }

    let rawTarget = "";
    let targetArgv: string[] | undefined;
    if (options.target !== undefined) {
      if (typeof options.target !== "string") {
        throw new VibecodeError("CONFIG_INVALID", "target must be a non-empty string.");
      }
      rawTarget = options.target.trim();
    }
    if (options.targetArgv !== undefined) {
      if (
        !Array.isArray(options.targetArgv) ||
        options.targetArgv.some((arg) => typeof arg !== "string")
      ) {
        throw new VibecodeError("CONFIG_INVALID", "targetArgv must be an array of strings.");
      }
      if (options.targetArgv.length > 0 && options.targetArgv[0].trim()) {
        targetArgv = [...options.targetArgv];
        if (!rawTarget) {
          rawTarget = formatCommandSpecForDisplay(targetArgv);
        }
      }
    }

    let validatedTargets: TargetMap | undefined;
    if (options.targets !== undefined) {
      validatedTargets = validateTargetMapObject(options.targets);
      if (Object.keys(validatedTargets).length === 0) {
        throw new VibecodeError(
          "TARGET_MISSING",
          'Missing --target "<command-or-url>" (or non-empty --target-map <domain=target>) for live comparison.'
        );
      }
    }

    if (!rawTarget && !validatedTargets) {
      throw new VibecodeError(
        "TARGET_MISSING",
        'Missing --target "<command-or-url>" (or --target-map <domain=target>) for live comparison.'
      );
    }
    if (rawTarget && STRICT_CONTROL_CHARS_RE.test(rawTarget)) {
      throw new VibecodeError("CONTRACT_INVALID", "target must not contain control characters.");
    }

    const displayTarget =
      rawTarget ||
      Object.entries(validatedTargets!)
        .map(([d, t]) => `${d}=${t}`)
        .join(", ");

    const save = options.save === true;
    const force = options.force === true;
    if (save && !force && fs.existsSync(resolveWorkspace(realCwd).contractPath)) {
      throw new VibecodeError(
        "CONTRACT_INVALID",
        "Contract already exists at .vibecode/contract.json. Use --force to overwrite."
      );
    }

    const explicitDomain =
      typeof options.domain === "string" && options.domain.trim()
        ? options.domain.trim()
        : undefined;
    const requestedDomain =
      explicitDomain ??
      (Array.isArray(options.endpoints) && options.endpoints.length > 0
        ? "api"
        : detectDomain(rawRef));
    const lowerDomain = requestedDomain.toLowerCase();

    if (options.baseUrl !== undefined) {
      if (typeof options.baseUrl !== "string" || !options.baseUrl.trim()) {
        throw new VibecodeError("CONTRACT_INVALID", "baseUrl must be a non-empty HTTP(S) URL.");
      }
      validateUrlCandidate(options.baseUrl, "baseUrl", {
        requireHttpOrWs: true,
        allowWs: lowerDomain === "api" || lowerDomain === "stream" || API_SUB_DOMAINS.has(lowerDomain)
      });
    }

    if (lowerDomain === "mcp") {
      const mcpHttpOrWsRe = /^(?:https?|wss?):\/\//i;
      if (mcpHttpOrWsRe.test(rawRef) || (refArgv && mcpHttpOrWsRe.test(refArgv[0].trim()))) {
        throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
      }
      if (
        (rawTarget && mcpHttpOrWsRe.test(rawTarget)) ||
        (targetArgv && mcpHttpOrWsRe.test(targetArgv[0].trim()))
      ) {
        throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
      }
    }

    validateUrlCandidate(rawRef, "ref", {
      requireHttpOrWs: lowerDomain === "web" || lowerDomain === "url" || lowerDomain === "stream",
      allowWs: lowerDomain === "api" || lowerDomain === "stream" || API_SUB_DOMAINS.has(lowerDomain)
    });

    if (rawTarget) {
      const targetMustBeHttp =
        lowerDomain === "web" ||
        lowerDomain === "url" ||
        lowerDomain === "api" ||
        lowerDomain === "stream" ||
        API_SUB_DOMAINS.has(lowerDomain);
      validateUrlCandidate(rawTarget, "target", {
        requireHttpOrWs: targetMustBeHttp,
        allowWs: lowerDomain === "api" || lowerDomain === "stream" || API_SUB_DOMAINS.has(lowerDomain)
      });
    }
    if (validatedTargets) {
      for (const [dom, tgt] of Object.entries(validatedTargets)) {
        if (typeof tgt !== "string") continue;
        if (dom === "mcp" && /^(?:https?|wss?):\/\//i.test(tgt.trim())) {
          throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
        }
        validateUrlCandidate(tgt, `targets.${dom}`, {
          requireHttpOrWs: dom === "web" || dom === "api" || dom === "stream",
          allowWs: dom === "api" || dom === "stream"
        });
      }
    }

    const resolvedStorageState =
      options.storageState !== undefined
        ? validateContainedStorageState(realCwd, options.storageState)
        : undefined;

    const isArtifactDomain = ARTIFACT_WRITING_DOMAINS.has(lowerDomain);
    const scratchDir = save
      ? null
      : fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-compare-"));

    try {
      const ingestCwd = !save && isArtifactDomain && scratchDir ? scratchDir : realCwd;
      const ingestSource =
        !save && isArtifactDomain
          ? resolveRefForScratchIngest(realCwd, rawRef, lowerDomain)
          : rawRef;

      const contractName =
        typeof options.name === "string" && options.name.trim()
          ? options.name.trim()
          : path.basename(realCwd) || path.basename(rawRef) || "compare";

      const ingestResult = await ingest(
        {
          domain: requestedDomain,
          source: ingestSource,
          ...(refArgv && !isArtifactDomain ? { sourceArgv: refArgv } : {}),
          name: contractName,
          ...(options.probes !== undefined ? { probes: options.probes } : {}),
          ...(options.noDefaultProbes ? { noDefaultProbes: true } : {}),
          ...(options.device ? { device: options.device } : {}),
          ...(options.routes ? { routes: options.routes } : {}),
          ...(options.crawlDepth !== undefined ? { crawlDepth: options.crawlDepth } : {}),
          ...(options.holdoutRoutes ? { holdoutRoutes: options.holdoutRoutes } : {}),
          ...(options.flow !== undefined ? { flow: options.flow } : {}),
          ...(options.endpoints !== undefined ? { endpoints: options.endpoints } : {}),
          ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
          ...(cleanEnv ? { env: cleanEnv } : {}),
          ...(options.fsDiff ? { fsDiff: true } : {}),
          ...(cleanHeaders ? { headers: cleanHeaders } : {}),
          ...(resolvedStorageState ? { storageState: resolvedStorageState } : {}),
          ...(vars ? { vars } : {}),
          noSpec: true,
          cwd: ingestCwd
        },
        deps.ingestDeps ?? {}
      );

      const normalizedInvariants = applyNormalizeModesToInvariants(
        ingestResult.invariants || [],
        normalizeModes
      );

      const safeSourceLabel = scrubText(rawRef, vars, extraSecrets);
      const contract: ContractV02 = makeDefaultContract({
        name: contractName,
        domain: ingestResult.domain,
        source: safeSourceLabel
      });
      const invDomains = normalizedInvariants
        .map((i) => i.domain)
        .filter((d) => VALID_DOMAINS.has(d));
      contract.target.domains = [
        ...new Set([ingestResult.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))
      ] as Domain[];
      contract.target.sources = ingestResult.sources;
      contract.artifacts = ingestResult.artifacts;
      contract.invariants = normalizedInvariants;

      const workspacePaths = resolveWorkspace(realCwd);
      const artifactsDir =
        !save && isArtifactDomain && scratchDir
          ? path.join(scratchDir, ".vibecode", "artifacts")
          : workspacePaths.artifactsDir;
      const cacheDir =
        !save && scratchDir
          ? path.join(scratchDir, ".vibecode", "cache")
          : workspacePaths.cacheDir;

      const verifyCtx: OracleContext = {
        target: rawTarget,
        ...(targetArgv ? { targetArgv } : {}),
        ...(options.device ? { device: options.device } : {}),
        ...(validatedTargets ? { targets: validatedTargets } : {}),
        ...(vars ? { vars } : {}),
        cwd: realCwd,
        contract,
        artifactsDir,
        cacheDir,
        strict: Boolean(options.strict),
        ...(mode ? { mode } : {}),
        ...(wcagLevel !== undefined ? { wcagLevel } : {}),
        concurrency,
        ...(options.pluginRegistry ? { pluginRegistry: options.pluginRegistry } : {}),
        revealHoldouts: Boolean(options.revealHoldouts),
        useCache: false,
        ...(cleanHeaders ? { headers: cleanHeaders } : {}),
        ...(resolvedStorageState ? { storageState: resolvedStorageState } : {}),
        skipFixtures: true,
        skipWorkspaceHoldouts: true,
        runtimeCache: {}
      };

      const report = await verifyContract(contract, verifyCtx, deps.verifyDeps ?? {});

      const holdoutIds = new Set(
        normalizedInvariants.filter((inv) => inv.holdout === true).map((inv) => inv.id)
      );
      const scrubbedWarnings = scrubDeep(
        ingestResult.warnings || [],
        vars,
        extraSecrets,
        false
      );
      const scrubbedGate = scrubDeep(report.gate, vars, extraSecrets, false);
      const scrubbedAntiCheat = report.antiCheat
        ? scrubDeep(report.antiCheat, vars, extraSecrets, false)
        : undefined;

      const rawResults = report.results || [];
      const scrubbedResults: InvariantResult[] = rawResults.map((r) => {
        const cleaned = scrubDeep(r, vars, extraSecrets, true);
        if (
          (cleaned.status === "fail" || cleaned.status === "error") &&
          !holdoutIds.has(cleaned.id) &&
          cleaned.metrics?.redacted !== true &&
          !isHoldoutResultRecord(cleaned)
        ) {
          cleaned.repro = buildCompareRepro({
            save,
            ref: rawRef,
            target: rawTarget,
            targets: validatedTargets,
            domain: ingestResult.domain,
            normalize: normalizeModes,
            strict: Boolean(options.strict),
            mode,
            ...(wcagLevel !== undefined ? { wcagLevel } : {}),
            vars,
            extraSecrets,
            invariantId: cleaned.id
          });
        }
        return cleaned;
      });

      let contractPath: string | undefined;
      let specPath: string | undefined;

      if (save) {
        const persistedContract = scrubContractForPersistence(
          contract,
          vars,
          extraSecrets
        );
        contractPath = writeContract(persistedContract, realCwd, {
          force,
          replaceHoldouts: true
        });
        if (options.noSpec !== true) {
          specPath = writeSpecFile(realCwd, {
            contract: persistedContract,
            holdoutCount: holdoutIds.size
          });
        }
        const reportForSave: ParityReport = {
          ...report,
          gate: scrubbedGate,
          ...(scrubbedAntiCheat ? { antiCheat: scrubbedAntiCheat } : {}),
          results: scrubbedResults
        };
        writeLastReport(reportForSave, realCwd);
      }

      const holdoutsCount = holdoutIds.size;
      const total = scrubbedResults.length;
      const visibleCount = Math.max(0, total - holdoutsCount);
      const passedCount = scrubbedResults.filter((r) => r.status === "pass").length;
      const failedCount = scrubbedResults.filter(
        (r) => r.status === "fail" || r.status === "error"
      ).length;
      const warnedCount = scrubbedResults.filter((r) => r.status === "warn").length;
      const skippedCount = scrubbedResults.filter((r) => r.status === "skipped").length;

      return {
        ok: scrubbedGate.passed,
        command: "compare",
        domain: ingestResult.domain,
        ref: scrubText(rawRef, vars, extraSecrets),
        target: scrubText(displayTarget, vars, extraSecrets),
        saved: save,
        ...(contractPath ? { contractPath: scrubText(contractPath, vars, extraSecrets) } : {}),
        ...(specPath ? { specPath: scrubText(specPath, vars, extraSecrets) } : {}),
        normalize: [...normalizeModes],
        durationMs: Math.max(0, Date.now() - startedAt),
        summary: {
          total,
          visible: visibleCount,
          holdouts: holdoutsCount,
          passed: passedCount,
          failed: failedCount,
          warned: warnedCount,
          skipped: skippedCount,
          parity: report.parity,
          compositeScore: report.compositeScore
        },
        gate: scrubbedGate,
        nextAction: report.nextAction,
        ...(scrubbedAntiCheat ? { antiCheat: scrubbedAntiCheat } : {}),
        warnings: scrubbedWarnings,
        results: scrubbedResults
      };
    } finally {
      if (scratchDir) {
        fs.rmSync(scratchDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50
        });
      }
    }
  } catch (err: unknown) {
    throw scrubErrorForCaller(err, vars, extraSecrets);
  }
}

const style = styleAnsi;

function sanitizeCompareLine(value: unknown): string {
  return redactSensitiveText(stripTerminalEscapes(String(value ?? "")))
    .replace(/\r?\n/g, " ")
    .trim();
}

function sanitizeCompareMultiline(value: unknown): string {
  return redactSensitiveText(stripTerminalEscapes(String(value ?? ""))).replace(/\r\n?/g, "\n");
}

function formatPercent(ratio: number): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  return `${(clamped * 100).toFixed(1)}%`;
}

function gateBannerText(status: ParityReport["gate"]["status"]): string {
  switch (status) {
    case "pass":
      return "PASS";
    case "pass_with_warnings":
      return "PASS WITH WARNINGS";
    case "fail":
      return "FAIL";
    case "incomplete":
      return "INCOMPLETE";
  }
}

function gateBannerColor(status: ParityReport["gate"]["status"]): string {
  switch (status) {
    case "pass":
      return `${ANSI.bold}${ANSI.green}`;
    case "pass_with_warnings":
      return `${ANSI.bold}${ANSI.yellow}`;
    case "fail":
      return `${ANSI.bold}${ANSI.red}`;
    case "incomplete":
      return `${ANSI.bold}${ANSI.yellow}`;
  }
}

function formatStatusTag(status: InvariantResult["status"], useColor: boolean): string {
  switch (status) {
    case "pass":
      return style("[PASS]", `${ANSI.bold}${ANSI.green}`, useColor);
    case "warn":
      return style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, useColor);
    case "skipped":
      return style("[SKIP]", ANSI.dim, useColor);
    case "error":
    case "fail":
    default:
      return style("[FAIL]", `${ANSI.bold}${ANSI.red}`, useColor);
  }
}

function formatCompactJson(value: unknown): string {
  let raw: string;
  try {
    raw = JSON.stringify(value);
  } catch {
    raw = String(value);
  }
  const clean = sanitizeCompareLine(raw ?? "undefined");
  return clean.length > 140 ? `${clean.slice(0, 140)}...` : clean;
}

function formatDiffEntriesPretty(label: string, entries: unknown[], useColor: boolean): string[] {
  const out: string[] = [`    ${style(label, ANSI.bold, useColor)}`];
  for (const entry of entries.slice(0, MAX_PRETTY_ITEMS)) {
    if (isPlainObjectSafe(entry) || (entry !== null && typeof entry === "object" && !Array.isArray(entry))) {
      const rec = entry as Record<string, unknown>;
      const entryPath = sanitizeCompareLine(rec.path ?? "$");
      if (typeof rec.message === "string") {
        out.push(`      - ${entryPath}: ${sanitizeCompareLine(rec.message)}`);
      } else {
        const expVal = Object.prototype.hasOwnProperty.call(rec, "expected")
          ? rec.expected
          : rec.matches;
        out.push(
          `      - ${entryPath}: expected ${formatCompactJson(expVal)}, got ${formatCompactJson(rec.actual)}`
        );
      }
    } else {
      out.push(`      - ${formatCompactJson(entry)}`);
    }
  }
  if (entries.length > MAX_PRETTY_ITEMS) {
    out.push(`      ${style(`... and ${entries.length - MAX_PRETTY_ITEMS} more`, ANSI.dim, useColor)}`);
  }
  return out;
}

function extractUnifiedDiffText(diff: Record<string, unknown>): string | null {
  if (typeof diff.unified === "string" && diff.unified.trim()) {
    return diff.unified;
  }
  const golden = diff.goldenStdout;
  if (
    golden !== null &&
    typeof golden === "object" &&
    !Array.isArray(golden) &&
    typeof (golden as Record<string, unknown>).unified === "string" &&
    String((golden as Record<string, unknown>).unified).trim()
  ) {
    return String((golden as Record<string, unknown>).unified);
  }
  for (const [k, v] of Object.entries(diff)) {
    if (isForbiddenObjectKey(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const nested = (v as Record<string, unknown>).unified;
    if (typeof nested === "string" && nested.trim()) return nested;
  }
  return null;
}

function formatUnifiedDiffSnippet(
  unifiedText: string,
  useColor: boolean,
  maxDiffLines: number
): string[] {
  const cleanLines = sanitizeCompareMultiline(unifiedText).split("\n");
  const out: string[] = [`    ${style("Unified Diff:", ANSI.bold, useColor)}`];
  const shown = cleanLines.slice(0, maxDiffLines);
  for (const line of shown) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      out.push(`      ${style(line, ANSI.green, useColor)}`);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      out.push(`      ${style(line, ANSI.red, useColor)}`);
    } else if (line.startsWith("@@")) {
      out.push(`      ${style(line, ANSI.cyan, useColor)}`);
    } else {
      out.push(`      ${line}`);
    }
  }
  if (cleanLines.length > maxDiffLines) {
    out.push(
      `      ${style(`... (${cleanLines.length - maxDiffLines} more diff line(s) truncated)`, ANSI.dim, useColor)}`
    );
  }
  return out;
}

/**
 * Format a `CompareResult` into a terminal-safe, redacted human-readable summary.
 */
export function formatPrettyCompare(
  result: CompareResult,
  options: FormatPrettyCompareOptions = {}
): string {
  const useColor = options.color === true;
  const maxDiffLines =
    typeof options.maxDiffLines === "number" &&
    Number.isFinite(options.maxDiffLines) &&
    options.maxDiffLines > 0
      ? Math.floor(options.maxDiffLines)
      : MAX_PRETTY_DIFF_LINES;

  const lines: string[] = [];
  const banner = style(
    `[${gateBannerText(result.gate.status)}]`,
    gateBannerColor(result.gate.status),
    useColor
  );
  const safeDomain = sanitizeCompareLine(result.domain);
  const safeRef = sanitizeCompareLine(result.ref);
  const safeTarget = sanitizeCompareLine(result.target);

  lines.push(
    `${banner} ${style("vibecode-anything compare", ANSI.bold, useColor)} [${safeDomain}] ${safeRef} -> ${style(safeTarget, ANSI.cyan, useColor)}`
  );
  lines.push(
    `Parity:          ${formatPercent(result.summary.parity)} (${result.summary.passed}/${result.summary.total} passed, ${result.summary.failed} failed, ${result.summary.warned} warned, ${result.summary.skipped} skipped)`
  );
  lines.push(`Composite Score: ${formatPercent(result.summary.compositeScore)}`);
  lines.push(`Duration:        ${Math.max(0, Math.round(result.durationMs))}ms`);
  if (result.summary.holdouts > 0) {
    lines.push(
      `Invariants:      ${result.summary.visible} visible, ${result.summary.holdouts} holdout(s)`
    );
  }
  if (Array.isArray(result.normalize) && result.normalize.length > 0) {
    lines.push(`Normalize:       ${result.normalize.map(sanitizeCompareLine).join(", ")}`);
  }

  if (result.antiCheat) {
    const verdict =
      result.antiCheat.status === "clean"
        ? style("CLEAN", ANSI.green, useColor)
        : style("SUSPECTED", `${ANSI.bold}${ANSI.red}`, useColor);
    const reasonText =
      result.antiCheat.status === "suspected" && result.antiCheat.reasons.length > 0
        ? ` — ${result.antiCheat.reasons.map(sanitizeCompareLine).join("; ")}`
        : "";
    lines.push(`Anti-Cheat:      ${verdict}${reasonText}`);
  }

  if (Array.isArray(result.gate.reasons) && result.gate.reasons.length > 0) {
    lines.push(`Reasons:         ${result.gate.reasons.map(sanitizeCompareLine).join("; ")}`);
  }

  if (result.nextAction && result.nextAction !== "none") {
    lines.push(`Next Action:     ${sanitizeCompareLine(result.nextAction)}`);
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push(`Warnings (${result.warnings.length}):`);
    for (const w of result.warnings.slice(0, MAX_PRETTY_ITEMS)) {
      lines.push(`  - [${sanitizeCompareLine(w.code)}] ${sanitizeCompareLine(w.message)}`);
    }
    if (result.warnings.length > MAX_PRETTY_ITEMS) {
      lines.push(`  ... and ${result.warnings.length - MAX_PRETTY_ITEMS} more warning(s)`);
    }
  }

  const results = Array.isArray(result.results) ? result.results : [];
  if (results.length > 0) {
    lines.push(`Invariants (${results.length}):`);
    for (const item of results) {
      const tag = formatStatusTag(item.status, useColor);
      const redacted = isHoldoutResultRecord(item);
      const sev = style(`(${sanitizeCompareLine(item.severity)})`, ANSI.dim, useColor);
      const redactedSuffix = redacted
        ? ` ${style("[holdout redacted]", ANSI.dim, useColor)}`
        : "";
      const safeId = sanitizeCompareLine(item.id);

      if (redacted) {
        if (item.status === "fail" || item.status === "error") {
          const hint = sanitizeCompareLine(
            item.failures?.[0] || "Holdout invariant failed (expected details redacted)"
          );
          lines.push(`  ${tag} ${safeId} ${sev}${redactedSuffix}: ${hint}`);
        } else {
          lines.push(`  ${tag} ${safeId} ${sev}${redactedSuffix}`);
        }
        continue;
      }

      const headline =
        item.status === "pass"
          ? ""
          : sanitizeCompareLine(
              item.failures?.[0] ||
                item.reason ||
                item.diagnostic?.message ||
                `status=${item.status}`
            );
      lines.push(`  ${tag} ${safeId} ${sev}${headline ? `: ${headline}` : ""}`);

      if (item.status !== "pass") {
        if (Array.isArray(item.failures) && item.failures.length > 1) {
          for (const extra of item.failures.slice(1, MAX_PRETTY_ITEMS)) {
            lines.push(`    - ${sanitizeCompareLine(extra)}`);
          }
          if (item.failures.length > MAX_PRETTY_ITEMS) {
            lines.push(
              `    ${style(`... and ${item.failures.length - MAX_PRETTY_ITEMS} more failure(s)`, ANSI.dim, useColor)}`
            );
          }
        }
        if (typeof item.repro === "string" && item.repro.trim()) {
          lines.push(`    ${style("repro:", ANSI.dim, useColor)} ${sanitizeCompareLine(item.repro)}`);
        }
        if (item.diff && typeof item.diff === "object" && !Array.isArray(item.diff)) {
          const diffObj = item.diff;
          if (Array.isArray(diffObj.jsonPaths) && diffObj.jsonPaths.length > 0) {
            lines.push(...formatDiffEntriesPretty("JSON Path Diff:", diffObj.jsonPaths, useColor));
          }
          if (Array.isArray(diffObj.jsonSubset) && diffObj.jsonSubset.length > 0) {
            lines.push(
              ...formatDiffEntriesPretty("JSON Subset Diff:", diffObj.jsonSubset, useColor)
            );
          }
          if (Array.isArray(diffObj.jsonSchema) && diffObj.jsonSchema.length > 0) {
            lines.push(
              ...formatDiffEntriesPretty("JSON Schema Diff:", diffObj.jsonSchema, useColor)
            );
          }
          const unified = extractUnifiedDiffText(diffObj);
          if (unified) {
            lines.push(...formatUnifiedDiffSnippet(unified, useColor, maxDiffLines));
          } else if (
            !Array.isArray(diffObj.jsonPaths) &&
            !Array.isArray(diffObj.jsonSubset) &&
            !Array.isArray(diffObj.jsonSchema)
          ) {
            const safeDiff = scrubDeep(diffObj, undefined, undefined, false);
            const serialized = JSON.stringify(safeDiff, null, 2);
            if (serialized && serialized !== "{}") {
              const jsonLines = sanitizeCompareMultiline(serialized).split("\n");
              const cap = Math.min(maxDiffLines, MAX_PRETTY_JSON_LINES);
              lines.push(`    ${style("Diff:", ANSI.bold, useColor)}`);
              for (const jl of jsonLines.slice(0, cap)) {
                lines.push(`      ${jl}`);
              }
              if (jsonLines.length > cap) {
                lines.push(
                  `      ${style(`... (${jsonLines.length - cap} more line(s) truncated)`, ANSI.dim, useColor)}`
                );
              }
            }
          }
        }
      }
    }
  }

  if (result.saved) {
    if (result.contractPath) {
      lines.push(`Contract:        ${sanitizeCompareLine(result.contractPath)}`);
    }
    if (result.specPath) {
      lines.push(`Spec:            ${sanitizeCompareLine(result.specPath)}`);
    }
  }

  return lines.join("\n");
}
