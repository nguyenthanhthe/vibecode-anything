/**
 * Zero-dependency MCP (Model Context Protocol) stdio ingestor.
 *
 * Connects to a reference stdio MCP server via `connectMcpClient`, records handshake
 * capabilities, tool/resource/prompt catalogs, explicit `--probe` calls, up to 3 safe
 * read-only auto-probes, and verified negative holdouts without invoking destructive tools.
 */

import path from "node:path";
import { formatCommandSpecForDisplay, resolveCommandTokens } from "../core/config.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { splitCommand } from "../core/exec.js";
import { connectMcpClient, extractMcpText } from "../core/mcp-client.js";
import { VALID_MCP_OPS } from "../core/schema.js";
import {
  STRICT_CONTROL_CHARS_RE,
  defineOwnProp,
  interpolateRuntimeVars,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  isSensitiveKeyName,
  redactDeepValue,
  redactSensitiveText,
  stripTerminalEscapes
} from "../core/security.js";
import { redactRuntimeVars, validateRuntimeVarsObject } from "../core/target-map.js";
import type {
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected,
  JsonSchema,
  McpClient,
  McpListPromptsResult,
  McpListResourcesResult,
  McpListToolsResult,
  McpProtocolOp,
  McpToolDescriptor
} from "../core/types.js";

const MAX_READONLY_AUTO_PROBES = 3;
const MAX_PROBE_DEPTH = 24;
const MAX_SCHEMA_DEPTH = 24;
const MAX_RUNTIME_DEPTH = 32;
const HTTP_OR_WS_URL_RE = /^(?:https?|wss?):\/\//i;
const RUNTIME_VARS_TEMPLATE_RE = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
const VAR_PLACEHOLDER_ONLY_RE = /^\{\{\s*vars\.[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\}$/;

export interface ParsedMcpProbeSpec {
  op: McpProtocolOp;
  method?: string;
  params?: unknown;
  rawFrame?: string;
  name?: string;
  expected?: InvariantExpected;
  holdout?: boolean;
  holdoutHint?: string;
  slug: string;
}

function slugify(parts: readonly string[]): string {
  const joined = parts
    .filter((p) => typeof p === "string" && p.length > 0)
    .join("-")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return joined || "probe";
}

function allocateId(baseId: string, usedIds: Set<string>): string {
  let id = baseId;
  if (usedIds.has(id)) {
    let n = 2;
    while (usedIds.has(`${baseId}-${n}`)) n++;
    id = `${baseId}-${n}`;
  }
  usedIds.add(id);
  return id;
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

function buildProbeSlug(op: McpProtocolOp, method: string | undefined, params: unknown, name: string | undefined): string {
  if (name) return slugify([name]);
  if (op === "raw") return "raw";
  if (method === "tools/call" && isPlainObjectSafe(params) && typeof params.name === "string") {
    return slugify(["tool", params.name]);
  }
  if (method === "resources/read" && isPlainObjectSafe(params) && typeof params.uri === "string") {
    return slugify(["resource", params.uri]);
  }
  if (method === "prompts/get" && isPlainObjectSafe(params) && typeof params.name === "string") {
    return slugify(["prompt", params.name]);
  }
  return slugify([method || op]);
}

function parseProbeObject(raw: Record<string, unknown>): ParsedMcpProbeSpec {
  assertSafeProbeValue(raw, "MCP probe");
  if ("args" in raw) {
    throw new VibecodeError("CONFIG_INVALID", 'CLI probe spec ({ args }) is not supported for "--domain mcp".');
  }

  let name: string | undefined;
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim() || STRICT_CONTROL_CHARS_RE.test(raw.name)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP probe name must be a non-empty string without control characters.");
    }
    name = raw.name.trim();
  }

  let expected: InvariantExpected | undefined;
  if (raw.expected !== undefined) {
    if (!isPlainObjectSafe(raw.expected)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP probe expected must be a plain JSON object.");
    }
    expected = raw.expected as InvariantExpected;
  }

  const holdout = raw.holdout === true;
  const holdoutHint =
    typeof raw.holdoutHint === "string" && raw.holdoutHint.trim() ? raw.holdoutHint.trim() : undefined;

  if (raw.op === "raw" || ("rawFrame" in raw && raw.method === undefined)) {
    if (typeof raw.rawFrame !== "string" || raw.rawFrame.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", "MCP raw probe requires a string rawFrame without NUL bytes.");
    }
    return {
      op: "raw",
      rawFrame: raw.rawFrame,
      ...(name ? { name } : {}),
      ...(expected ? { expected } : {}),
      ...(holdout ? { holdout: true } : {}),
      ...(holdoutHint ? { holdoutHint } : {}),
      slug: buildProbeSlug("raw", undefined, undefined, name)
    };
  }

  let op: McpProtocolOp = "rpc";
  if (raw.op !== undefined) {
    if (typeof raw.op !== "string" || !VALID_MCP_OPS.has(raw.op)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Invalid MCP probe op "${String(raw.op)}" (expected one of ${[...VALID_MCP_OPS].join(", ")}).`
      );
    }
    op = raw.op as McpProtocolOp;
  }

  let method: string | undefined;
  if (raw.method !== undefined) {
    if (typeof raw.method !== "string" || !raw.method.trim() || STRICT_CONTROL_CHARS_RE.test(raw.method)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP probe method must be a non-empty string without control characters.");
    }
    method = raw.method.trim();
  } else if (op === "rpc") {
    throw new VibecodeError("CONFIG_INVALID", "MCP probe requires a non-empty method string.");
  }

  const params = "params" in raw ? raw.params : undefined;
  return {
    op,
    ...(method ? { method } : {}),
    ...(params !== undefined ? { params } : {}),
    ...(name ? { name } : {}),
    ...(expected ? { expected } : {}),
    ...(holdout ? { holdout: true } : {}),
    ...(holdoutHint ? { holdoutHint } : {}),
    slug: buildProbeSlug(op, method, params, name)
  };
}

/**
 * Parse an MCP probe specification string or object.
 * Supports `"tool:<name>"`, `"tool:<name>=<json>"`, `"resource:<uri>"`, `"prompt:<name>"`,
 * `"prompt:<name>=<json>"`, JSON object string `'{"method":...}'`, and `McpProbeSpec` objects.
 */
export function parseMcpProbeSpec(raw: unknown): ParsedMcpProbeSpec {
  if (typeof raw === "string") {
    if (raw.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", "MCP probe spec must not contain NUL bytes.");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new VibecodeError("CONFIG_INVALID", "MCP probe spec must not be empty.");
    }

    if (trimmed.startsWith("tool:")) {
      const rest = trimmed.slice("tool:".length);
      const eqIdx = rest.indexOf("=");
      const toolName = (eqIdx === -1 ? rest : rest.slice(0, eqIdx)).trim();
      if (!toolName || STRICT_CONTROL_CHARS_RE.test(toolName)) {
        throw new VibecodeError("CONFIG_INVALID", `Invalid MCP tool probe "${redactSensitiveText(trimmed)}".`);
      }
      const args =
        eqIdx === -1 ? {} : parseJsonObjectSafe(rest.slice(eqIdx + 1).trim(), `tool:${toolName} arguments`);
      return {
        op: "rpc",
        method: "tools/call",
        params: { name: toolName, arguments: args },
        name: toolName,
        slug: slugify(["tool", toolName])
      };
    }

    if (trimmed.startsWith("resource:")) {
      const uri = trimmed.slice("resource:".length).trim();
      if (!uri || STRICT_CONTROL_CHARS_RE.test(uri)) {
        throw new VibecodeError("CONFIG_INVALID", `Invalid MCP resource probe "${redactSensitiveText(trimmed)}".`);
      }
      return {
        op: "rpc",
        method: "resources/read",
        params: { uri },
        name: uri,
        slug: slugify(["resource", uri])
      };
    }

    if (trimmed.startsWith("prompt:")) {
      const rest = trimmed.slice("prompt:".length);
      const eqIdx = rest.indexOf("=");
      const promptName = (eqIdx === -1 ? rest : rest.slice(0, eqIdx)).trim();
      if (!promptName || STRICT_CONTROL_CHARS_RE.test(promptName)) {
        throw new VibecodeError("CONFIG_INVALID", `Invalid MCP prompt probe "${redactSensitiveText(trimmed)}".`);
      }
      const args =
        eqIdx === -1 ? {} : parseJsonObjectSafe(rest.slice(eqIdx + 1).trim(), `prompt:${promptName} arguments`);
      return {
        op: "rpc",
        method: "prompts/get",
        params: { name: promptName, arguments: args },
        name: promptName,
        slug: slugify(["prompt", promptName])
      };
    }

    if (trimmed.startsWith("{")) {
      const parsed = parseJsonObjectSafe(trimmed, "MCP probe JSON");
      return parseProbeObject(parsed);
    }

    throw new VibecodeError(
      "CONFIG_INVALID",
      `Unsupported MCP probe syntax "${redactSensitiveText(trimmed)}". Expected tool:<name>[=<json>], resource:<uri>, prompt:<name>[=<json>], or JSON object.`
    );
  }

  if (isPlainObjectSafe(raw)) {
    return parseProbeObject(raw);
  }

  throw new VibecodeError(
    "CONFIG_INVALID",
    "MCP probe must be a probe string (tool:/resource:/prompt:/JSON) or an McpProbeSpec object."
  );
}

function synthesizeSchema(value: unknown, vars?: Record<string, string>, depth = 0): JsonSchema {
  if (depth > MAX_SCHEMA_DEPTH) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    if (value.length === 0) return { type: "array", items: {} };
    const first = synthesizeSchema(value[0], vars, depth + 1);
    if (value.length === 1) return { type: "array", items: first };
    const firstKey = JSON.stringify(first);
    for (let i = 1; i < value.length; i++) {
      if (JSON.stringify(synthesizeSchema(value[i], vars, depth + 1)) !== firstKey) {
        return value.every((item) => isPlainObjectSafe(item))
          ? { type: "array", items: { type: "object" } }
          : { type: "array", items: {} };
      }
    }
    return { type: "array", items: first };
  }
  if (isPlainObjectSafe(value)) {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const k of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(k) || isSensitiveKeyName(k) || !isSecretFreeText(k, vars)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      defineOwnProp(properties, k, synthesizeSchema(desc.value, vars, depth + 1));
      required.push(k);
    }
    return { type: "object", required, properties };
  }
  return { type: typeof value };
}

function sanitizeToolInputSchema(schema: JsonSchema, vars?: Record<string, string>): JsonSchema {
  return redactDeepValue(schema, {
    maxDepth: MAX_SCHEMA_DEPTH,
    redactText: (s) => scrubTextPreservingVars(s, vars),
    sensitiveKeyMode: "none",
    sanitizeNonFiniteNumbers: true
  }) as JsonSchema;
}

function scrubTextWithVars(text: string, vars?: Record<string, string>): string {
  return vars && Object.keys(vars).length > 0
    ? redactRuntimeVars(String(text ?? ""), vars)
    : redactSensitiveText(String(text ?? ""));
}

function scrubTextPreservingVars(text: string, vars?: Record<string, string>): string {
  const raw = String(text ?? "");
  if (!raw) return "";
  RUNTIME_VARS_TEMPLATE_RE.lastIndex = 0;
  if (!RUNTIME_VARS_TEMPLATE_RE.test(raw)) {
    return scrubTextWithVars(raw, vars);
  }
  RUNTIME_VARS_TEMPLATE_RE.lastIndex = 0;
  const out: string[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = RUNTIME_VARS_TEMPLATE_RE.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      out.push(scrubTextWithVars(raw.slice(lastIdx, match.index), vars));
    }
    out.push(match[0]);
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < raw.length) {
    out.push(scrubTextWithVars(raw.slice(lastIdx), vars));
  }
  return out.join("");
}

function scrubProbeParamsPreservingVars(
  value: unknown,
  vars?: Record<string, string>,
  depth = 0,
  seen = new WeakSet<object>()
): unknown {
  if (typeof value === "string") {
    return scrubTextPreservingVars(value, vars);
  }
  if (value === null || typeof value !== "object" || depth >= MAX_RUNTIME_DEPTH || seen.has(value)) {
    return value;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubProbeParamsPreservingVars(item, vars, depth + 1, seen));
    }
    if (!isPlainObjectSafe(value)) return value;
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc)) continue;
      const safeKey = scrubTextPreservingVars(key, vars);
      if (isForbiddenObjectKey(safeKey)) continue;
      const val = desc.value;
      if (isSensitiveKeyName(key)) {
        if (typeof val === "string") {
          if (VAR_PLACEHOLDER_ONLY_RE.test(val.trim())) {
            defineOwnProp(out, safeKey, val);
          } else {
            RUNTIME_VARS_TEMPLATE_RE.lastIndex = 0;
            if (RUNTIME_VARS_TEMPLATE_RE.test(val)) {
              defineOwnProp(out, safeKey, scrubTextPreservingVars(val, vars));
            } else {
              defineOwnProp(out, safeKey, "[REDACTED]");
            }
          }
        } else if (val !== null && typeof val === "object") {
          defineOwnProp(out, safeKey, scrubProbeParamsPreservingVars(val, vars, depth + 1, seen));
        } else if (val !== undefined && val !== null) {
          defineOwnProp(out, safeKey, "[REDACTED]");
        } else {
          defineOwnProp(out, safeKey, val);
        }
        continue;
      }
      defineOwnProp(out, safeKey, scrubProbeParamsPreservingVars(val, vars, depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function scrubDeepWithVars<T>(value: T, vars?: Record<string, string>): T {
  return redactDeepValue(value, {
    maxDepth: MAX_RUNTIME_DEPTH,
    redactText: (s) => scrubTextWithVars(s, vars),
    sensitiveKeyMode: "value",
    sensitivePathAware: true
  }) as T;
}

function isSecretFreeText(value: string, vars?: Record<string, string>): boolean {
  const stripped = stripTerminalEscapes(value);
  if (redactSensitiveText(stripped) !== stripped) return false;
  if (vars && Object.keys(vars).length > 0 && redactRuntimeVars(stripped, vars) !== stripped) {
    return false;
  }
  return true;
}

function stripSensitiveFromSubset(value: unknown, vars?: Record<string, string>, depth = 0): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    return isSecretFreeText(value, vars) ? value : undefined;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = stripSensitiveFromSubset(item, vars, depth + 1);
      if (cleaned === undefined) return undefined;
      out.push(cleaned);
    }
    return out;
  }
  if (isPlainObjectSafe(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isForbiddenObjectKey(key) || isSensitiveKeyName(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || desc.value === undefined) continue;
      const cleaned = stripSensitiveFromSubset(desc.value, vars, depth + 1);
      if (cleaned !== undefined) {
        defineOwnProp(out, key, cleaned);
      }
    }
    return out;
  }
  return undefined;
}

function getToolRequiredArgs(tool: McpToolDescriptor): string[] {
  const req = tool.inputSchema?.required;
  if (!Array.isArray(req)) return [];
  return req.filter((arg): arg is string => typeof arg === "string" && arg.length > 0);
}

function sanitizePersistedEnv(
  rawEnv?: Record<string, string>,
  vars?: Record<string, string>
): Record<string, string> | undefined {
  if (!rawEnv || !isPlainObjectSafe(rawEnv)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const key of Object.getOwnPropertyNames(rawEnv)) {
    if (isForbiddenObjectKey(key)) continue;
    const upper = key.toUpperCase();
    if (upper === "VIBECODE_VAULT_DIR" || upper.startsWith("VIBECODE_VAR_")) continue;
    const desc = Object.getOwnPropertyDescriptor(rawEnv, key);
    if (!desc || !("value" in desc) || typeof desc.value !== "string") continue;
    const isTemplatePlaceholder = VAR_PLACEHOLDER_ONLY_RE.test(desc.value.trim());
    if (isSensitiveKeyName(key) && !isTemplatePlaceholder) continue;
    if (!isSecretFreeText(desc.value, vars)) continue;
    defineOwnProp(out, key, desc.value);
    count++;
  }
  return count > 0 ? out : undefined;
}

function buildExpectedFromRpc(
  result: unknown,
  error: { code: number; message: string } | undefined,
  requireCleanStdout: boolean,
  vars?: Record<string, string>
): InvariantExpected {
  if (error) {
    return {
      expectRpcError: true,
      rpcErrorCode: error.code,
      requireCleanStdout
    };
  }
  const isToolError = isPlainObjectSafe(result) && result.isError === true;
  const schema = synthesizeSchema(result, vars);
  const subset = stripSensitiveFromSubset(result, vars);
  const text = extractMcpText(result);
  const safeText = text !== null && isSecretFreeText(text, vars) ? text : null;
  return {
    ...(isToolError ? { expectToolIsError: true } : {}),
    jsonSchema: schema,
    ...(subset !== undefined ? { jsonSubset: subset } : {}),
    ...(safeText !== null ? { textExact: safeText } : {}),
    requireCleanStdout
  };
}

/**
 * Safe MCP stdio ingestor.
 * Spawns the reference MCP server, inspects capabilities/catalogs, runs explicit `--probe` calls
 * and up to 3 read-only auto-probes, verifies non-mutating holdouts against `--source`, and
 * guarantees zero zombie child processes.
 */
export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const hasArgv = Array.isArray(options.sourceArgv) && options.sourceArgv.length > 0;
  const source =
    typeof options.source === "string" && options.source.trim().length > 0
      ? options.source.trim()
      : hasArgv
        ? formatCommandSpecForDisplay(options.sourceArgv!)
        : "";
  if (!hasArgv && !source) {
    throw new VibecodeError("TARGET_MISSING", "MCP ingestor requires --source <command>");
  }
  if (source && STRICT_CONTROL_CHARS_RE.test(source)) {
    throw new VibecodeError("CONFIG_INVALID", "MCP source command must not contain control characters.");
  }
  if (source && HTTP_OR_WS_URL_RE.test(source)) {
    throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
  }

  const commandTokens = hasArgv ? resolveCommandTokens(options.sourceArgv!) : splitCommand(source);
  if (commandTokens.length === 0) {
    throw new VibecodeError("TARGET_MISSING", "MCP source command is empty.");
  }
  if (commandTokens.some((tok) => STRICT_CONTROL_CHARS_RE.test(tok))) {
    throw new VibecodeError("CONFIG_INVALID", "MCP source command tokens must not contain control characters.");
  }
  if (HTTP_OR_WS_URL_RE.test(commandTokens[0].trim())) {
    throw new VibecodeError("CONFIG_INVALID", "MCP domain requires a local stdio command, not an HTTP/WS URL.");
  }

  if (options.cwd !== undefined) {
    if (typeof options.cwd !== "string" || STRICT_CONTROL_CHARS_RE.test(options.cwd)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP ingest cwd must not contain control characters.");
    }
    if (options.cwd.trim() && isInsideVaultDirectory(path.resolve(options.cwd))) {
      throw new VibecodeError("CONFIG_INVALID", "MCP ingest cwd must not point inside a holdout vault directory.");
    }
  }

  // Validate explicit probes & optional --holdout-probes upfront before spawning.
  const rawProbesInput = options.probes === undefined ? [] : Array.isArray(options.probes) ? options.probes : [options.probes];
  const rawHoldoutInput =
    options.holdoutProbes === undefined
      ? []
      : Array.isArray(options.holdoutProbes)
        ? options.holdoutProbes
        : [options.holdoutProbes];
  const parsedProbes = [
    ...rawProbesInput.map((p) => parseMcpProbeSpec(p)),
    ...rawHoldoutInput.map((p) => ({ ...parseMcpProbeSpec(p), holdout: true }))
  ];

  const vars = options.vars !== undefined ? validateRuntimeVarsObject(options.vars) : undefined;
  const hasVars = Boolean(vars && Object.keys(vars).length > 0);
  const liveEnv =
    options.env !== undefined
      ? ((hasVars ? interpolateRuntimeVars(options.env, vars!) : options.env) as Record<string, string>)
      : undefined;

  const noDefaultProbes = options.noDefaultProbes === true;
  const persistedEnv = sanitizePersistedEnv(options.env, vars);
  const timeoutMs = deps.timeoutMs;
  const clientFactory = deps.mcpClientFactory ?? connectMcpClient;

  const spawnClient = async (): Promise<McpClient> =>
    await clientFactory({
      command: commandTokens,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(liveEnv ? { env: liveEnv } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    });

  let client: McpClient = await spawnClient();
  const ensureAliveClient = async (): Promise<McpClient> => {
    try {
      const p = await client.ping();
      if (p.ok) return client;
    } catch {
      // fall through to respawn
    }
    try { await client.close(); } catch { /* ignore */ }
    client = await spawnClient();
    await client.initialize();
    return client;
  };

  const invariants: Invariant[] = [];
  const warnings: Diagnostic[] = [];
  const usedIds = new Set<string>();
  let initMeta: Record<string, unknown> = {};

  try {
    // 1. Handshake
    const initRes = await client.initialize();
    const hygieneAfterInit = client.getStdoutHygiene();
    if (!hygieneAfterInit.clean) {
      warnings.push({
        code: "PARSE_WARNING",
        message: "Reference MCP server emitted non-JSON-RPC bytes on stdout; disabling strict stdout hygiene expectation."
      });
    }
    const capabilityKeys = isPlainObjectSafe(initRes.capabilities)
      ? Object.keys(initRes.capabilities).sort()
      : [];

    initMeta = {
      protocolVersion: initRes.protocolVersion,
      capabilities: capabilityKeys,
      ...(initRes.serverInfo ? { serverInfo: redactDeepValue(initRes.serverInfo, { sensitiveKeyMode: "value" }) } : {})
    };

    invariants.push({
      id: allocateId("inv-mcp-handshake", usedIds),
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "MCP initialize handshake, protocolVersion, capabilities, and stdout hygiene",
      tags: ["mcp", "handshake"],
      sourceId: "src-1",
      input: {
        op: "handshake",
        ...(persistedEnv ? { env: persistedEnv } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      },
      expected: {
        protocolVersion: initRes.protocolVersion,
        ...(capabilityKeys.length > 0 ? { capabilities: capabilityKeys } : {}),
        ...(initRes.serverInfo?.name ? { serverInfo: { name: scrubTextPreservingVars(initRes.serverInfo.name, vars) } } : {}),
        requireCleanStdout: hygieneAfterInit.clean
      },
      tolerance: {}
    });

    // 2. Default ping
    if (!noDefaultProbes) {
      try {
        const pingRes = await client.ping();
        const hygieneNow = client.getStdoutHygiene();
        if (pingRes.ok) {
          invariants.push({
            id: allocateId("inv-mcp-ping", usedIds),
            domain: "mcp",
            type: "mcp_protocol",
            severity: "hard",
            description: "MCP ping RPC",
            tags: ["mcp", "ping"],
            sourceId: "src-1",
            input: {
              op: "rpc",
              method: "ping",
              ...(persistedEnv ? { env: persistedEnv } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {})
            },
            expected: {
              jsonSchema: { type: "object" },
              requireCleanStdout: hygieneNow.clean
            },
            tolerance: {}
          });
        } else if (pingRes.error) {
          warnings.push({
            code: "PARSE_WARNING",
            message: `Reference MCP server ping returned error ${pingRes.error.code}: ${redactSensitiveText(pingRes.error.message)}`
          });
        }
      } catch (err: unknown) {
        warnings.push({
          code: "EXEC_ERROR",
          message: `Reference MCP ping probe failed: ${redactSensitiveText(errorMessage(err))}`
        });
      }
    }

    // 3. Tool catalog
    let toolsRes: McpListToolsResult = { supported: false, tools: [], pages: 0, truncated: false, durationMs: 0 };
    try {
      toolsRes = await client.listTools();
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP tools/list failed during ingest: ${redactSensitiveText(errorMessage(err))}`
      });
    }
    if (toolsRes.supported) {
      const exactToolNames = toolsRes.tools.map((t) => t.name);
      const toolExpectations = toolsRes.tools.map((t) => {
        const requiredArgs = getToolRequiredArgs(t);
        const sanitizedSchema = t.inputSchema ? sanitizeToolInputSchema(t.inputSchema, vars) : undefined;
        const sanitizedOutSchema = t.outputSchema ? sanitizeToolInputSchema(t.outputSchema, vars) : undefined;
        return {
          name: t.name,
          ...(typeof t.title === "string" && t.title ? { title: redactSensitiveText(t.title) } : {}),
          ...(requiredArgs.length > 0 ? { requiredArgs } : {}),
          ...(sanitizedSchema ? { inputSchema: sanitizedSchema } : {}),
          ...(sanitizedOutSchema ? { outputSchema: sanitizedOutSchema } : {})
        };
      });
      invariants.push({
        id: allocateId("inv-mcp-tools-list", usedIds),
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: `MCP tools/list catalog (${exactToolNames.length} tools)`,
        tags: ["mcp", "catalog", "tools"],
        sourceId: "src-1",
        input: {
          op: "list_tools",
          ...(persistedEnv ? { env: persistedEnv } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        },
        expected: {
          exactToolNames,
          tools: toolExpectations,
          requireCleanStdout: client.getStdoutHygiene().clean
        },
        tolerance: {}
      });
    }

    // 4. Resource catalog
    let resourcesRes: McpListResourcesResult = { supported: false, resources: [], pages: 0, truncated: false, durationMs: 0 };
    try {
      resourcesRes = await client.listResources();
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP resources/list failed during ingest: ${redactSensitiveText(errorMessage(err))}`
      });
    }
    if (resourcesRes.supported) {
      const exactResourceUris = resourcesRes.resources.map((r) => r.uri);
      const resourceExpectations = resourcesRes.resources.map((r) => ({
        uri: r.uri,
        ...(r.name ? { name: r.name } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {})
      }));
      invariants.push({
        id: allocateId("inv-mcp-resources-list", usedIds),
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: `MCP resources/list catalog (${exactResourceUris.length} resources)`,
        tags: ["mcp", "catalog", "resources"],
        sourceId: "src-1",
        input: {
          op: "list_resources",
          ...(persistedEnv ? { env: persistedEnv } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        },
        expected: {
          exactResourceUris,
          resources: resourceExpectations,
          requireCleanStdout: client.getStdoutHygiene().clean
        },
        tolerance: {}
      });
    }

    // 5. Prompt catalog
    let promptsRes: McpListPromptsResult = { supported: false, prompts: [], pages: 0, truncated: false, durationMs: 0 };
    try {
      promptsRes = await client.listPrompts();
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP prompts/list failed during ingest: ${redactSensitiveText(errorMessage(err))}`
      });
    }
    if (promptsRes.supported) {
      const exactPromptNames = promptsRes.prompts.map((p) => p.name);
      const promptExpectations = promptsRes.prompts.map((p) => {
        const reqArgs = (p.arguments || []).filter((a) => a.required === true).map((a) => a.name);
        return {
          name: p.name,
          ...(reqArgs.length > 0 ? { requiredArgs: reqArgs } : {})
        };
      });
      invariants.push({
        id: allocateId("inv-mcp-prompts-list", usedIds),
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: `MCP prompts/list catalog (${exactPromptNames.length} prompts)`,
        tags: ["mcp", "catalog", "prompts"],
        sourceId: "src-1",
        input: {
          op: "list_prompts",
          ...(persistedEnv ? { env: persistedEnv } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        },
        expected: {
          exactPromptNames,
          prompts: promptExpectations,
          requireCleanStdout: client.getStdoutHygiene().clean
        },
        tolerance: {}
      });
    }

    initMeta.toolCount = toolsRes.tools.length;
    initMeta.resourceCount = resourcesRes.resources.length;
    initMeta.promptCount = promptsRes.prompts.length;

    // 6. Explicit non-raw probes (--probe / --probes)
    const probedTools = new Set<string>();
    const rawProbes: ParsedMcpProbeSpec[] = [];
    for (const probe of parsedProbes) {
      if (probe.op === "raw") {
        rawProbes.push(probe);
        continue;
      }
      if (probe.method === "tools/call" && isPlainObjectSafe(probe.params) && typeof probe.params.name === "string") {
        probedTools.add(probe.params.name);
      }

      const id = allocateId(probe.holdout ? "inv-mcp-holdout-probe" : `inv-mcp-probe-${probe.slug}`, usedIds);
      const persistedParams =
        probe.params !== undefined ? scrubProbeParamsPreservingVars(probe.params, vars) : undefined;

      if (probe.op !== "rpc") {
        invariants.push({
          id,
          domain: "mcp",
          type: "mcp_protocol",
          severity: "hard",
          description: `MCP ${probe.op} probe${probe.name ? ` (${probe.name})` : ""}`,
          tags: ["mcp", "probe", "explicit"],
          sourceId: "src-1",
          input: {
            op: probe.op,
            ...(probe.method ? { method: probe.method } : {}),
            ...(persistedParams !== undefined ? { params: persistedParams } : {}),
            ...(persistedEnv ? { env: persistedEnv } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          },
          expected: probe.expected ? { ...probe.expected } : { requireCleanStdout: client.getStdoutHygiene().clean },
          tolerance: {}
        });
        continue;
      }

      try {
        const liveParams =
          hasVars && probe.params !== undefined ? interpolateRuntimeVars(probe.params, vars!) : probe.params;
        // Isolate each non-readOnly explicit tools/call probe in a fresh session so stateful servers achieve 100% self-parity with verify.
        const calledToolName =
          probe.method === "tools/call" && isPlainObjectSafe(probe.params) && typeof probe.params.name === "string"
            ? probe.params.name
            : undefined;
        const calledTool = calledToolName ? toolsRes.tools.find((t) => t.name === calledToolName) : undefined;
        const isReadOnlyTool =
          isPlainObjectSafe(calledTool?.annotations) &&
          calledTool!.annotations.readOnlyHint === true &&
          calledTool!.annotations.destructiveHint !== true;
        const shouldIsolate = probe.method === "tools/call" && !isReadOnlyTool;
        let probeClient = client;
        let ownsProbeClient = false;
        if (shouldIsolate) {
          const fresh = await spawnClient();
          if (fresh !== client) {
            ownsProbeClient = true;
            probeClient = fresh;
            await probeClient.initialize();
          }
        }
        let rpcRes;
        let cleanStdout: boolean;
        try {
          rpcRes = await probeClient.request(probe.method!, liveParams);
          cleanStdout = probeClient.getStdoutHygiene().clean;
        } finally {
          if (ownsProbeClient) {
            try { await probeClient.close(); } catch { /* ignore */ }
          }
        }
        const expected: InvariantExpected = probe.expected
          ? { ...probe.expected }
          : buildExpectedFromRpc(rpcRes.result, rpcRes.error, cleanStdout, vars);
        const isHoldoutProbe = probe.holdout === true;
        invariants.push({
          id,
          domain: "mcp",
          type: "mcp_protocol",
          severity: "hard",
          description: `${isHoldoutProbe ? "Holdout " : ""}MCP RPC probe: ${probe.method}${probe.name ? ` (${probe.name})` : ""}`,
          tags: ["mcp", "probe", "explicit", ...(isHoldoutProbe ? ["holdout"] : [])],
          sourceId: "src-1",
          ...(isHoldoutProbe ? { holdout: true, holdoutHint: probe.holdoutHint || "MCP holdout probe failed" } : {}),
          input: {
            op: "rpc",
            method: probe.method,
            ...(persistedParams !== undefined ? { params: persistedParams } : {}),
            ...(persistedEnv ? { env: persistedEnv } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          },
          expected,
          tolerance: {}
        });
      } catch (err: unknown) {
        warnings.push({
          code: "EXEC_ERROR",
          message: `Explicit MCP probe "${redactSensitiveText(probe.method || id)}" failed: ${redactSensitiveText(errorMessage(err))}`
        });
      }
    }

    // 7. Safe read-only auto-probes (up to 3 tools with readOnlyHint === true, destructiveHint !== true, 0 required args)
    if (!noDefaultProbes && toolsRes.supported) {
      let autoCount = 0;
      for (const tool of toolsRes.tools) {
        if (autoCount >= MAX_READONLY_AUTO_PROBES) break;
        if (probedTools.has(tool.name)) continue;
        const annotations = isPlainObjectSafe(tool.annotations) ? tool.annotations : null;
        if (!annotations || annotations.readOnlyHint !== true || annotations.destructiveHint === true) {
          continue;
        }
        if (getToolRequiredArgs(tool).length > 0) continue;

        try {
          const callRes = await client.callTool(tool.name, {});
          const expected = buildExpectedFromRpc(
            callRes.result,
            callRes.error,
            client.getStdoutHygiene().clean,
            vars
          );
          invariants.push({
            id: allocateId(`inv-mcp-probe-tool-${slugify([tool.name])}`, usedIds),
            domain: "mcp",
            type: "mcp_protocol",
            severity: "hard",
            description: `MCP read-only auto-probe: tools/call ${tool.name}`,
            tags: ["mcp", "probe", "auto-probe", "read-only"],
            sourceId: "src-1",
            input: {
              op: "rpc",
              method: "tools/call",
              params: { name: tool.name, arguments: {} },
              ...(persistedEnv ? { env: persistedEnv } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {})
            },
            expected,
            tolerance: {}
          });
          probedTools.add(tool.name);
          autoCount++;
        } catch (err: unknown) {
          warnings.push({
            code: "EXEC_ERROR",
            message: `Read-only auto-probe for tool "${redactSensitiveText(tool.name)}" failed: ${redactSensitiveText(errorMessage(err))}`
          });
        }
      }
    }

    // 8. Verified negative holdout invariants (ordered safest-first: 8b -> 8c -> 8a -> 8d; bounded timeout + crash respawn)
    const negTimeoutMs = Math.min(timeoutMs ?? 2000, 2000);
    const rawNegTimeoutMs = Math.min(timeoutMs ?? 800, 800);

    // 8b. Unknown tool call (safe; run first so Python mcp==1.4.1 cannot crash on 8a before 8b is captured)
    try {
      const c = await ensureAliveClient();
      const unknownToolRes = await c.callTool("__vibecode_unknown_tool__", {}, { timeoutMs: negTimeoutMs });
      const pingAfter = await c.ping({ timeoutMs: negTimeoutMs });
      const isToolError = isPlainObjectSafe(unknownToolRes.result) && unknownToolRes.result.isError === true;
      if ((Boolean(unknownToolRes.error) || isToolError) && pingAfter.ok) {
        invariants.push({
          id: allocateId("inv-mcp-holdout-unknown-tool", usedIds),
          domain: "mcp",
          type: "mcp_protocol",
          severity: "hard",
          description: "Holdout MCP probe: unknown tool error handling and server survival",
          tags: ["mcp", "holdout", "negative"],
          sourceId: "src-1",
          holdout: true,
          holdoutHint: "MCP server failed unknown tool handling",
          input: {
            op: "rpc",
            method: "tools/call",
            params: { name: "__vibecode_unknown_tool__", arguments: {} },
            ...(persistedEnv ? { env: persistedEnv } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          },
          expected: {
            allowToolOrRpcError: true,
            mustSurviveAfter: true,
            requireCleanStdout: c.getStdoutHygiene().clean
          },
          tolerance: {}
        });
      }
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP holdout probe 8b (unknown tool) skipped: ${redactSensitiveText(errorMessage(err))}`
      });
    }

    // 8c. Missing tool name parameter (accept -32602, -32600, and TS SDK v1's -32603)
    try {
      const c = await ensureAliveClient();
      const missingToolNameRes = await c.request("tools/call", {}, { timeoutMs: negTimeoutMs });
      const pingAfter = await c.ping({ timeoutMs: negTimeoutMs });
      if (
        missingToolNameRes.error &&
        (missingToolNameRes.error.code === -32602 ||
          missingToolNameRes.error.code === -32600 ||
          missingToolNameRes.error.code === -32603) &&
        pingAfter.ok
      ) {
        const allowedCodes =
          missingToolNameRes.error.code === -32603 ? [-32602, -32600, -32603] : [-32602, -32600];
        invariants.push({
          id: allocateId("inv-mcp-holdout-missing-tool-name", usedIds),
          domain: "mcp",
          type: "mcp_protocol",
          severity: "hard",
          description: "Holdout MCP probe: missing tool name parameter validation and server survival",
          tags: ["mcp", "holdout", "negative"],
          sourceId: "src-1",
          holdout: true,
          holdoutHint: "MCP server failed missing tool name validation",
          input: {
            op: "rpc",
            method: "tools/call",
            params: {},
            ...(persistedEnv ? { env: persistedEnv } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          },
          expected: {
            expectRpcError: true,
            rpcErrorCode: allowedCodes,
            mustSurviveAfter: true,
            requireCleanStdout: c.getStdoutHygiene().clean
          },
          tolerance: {}
        });
      }
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP holdout probe 8c (missing tool name) skipped: ${redactSensitiveText(errorMessage(err))}`
      });
    }

    // 8a. Unknown JSON-RPC method (bounded <= 2000ms so Python FastMCP does not stall 10s)
    try {
      const c = await ensureAliveClient();
      const unknownMethodRes = await c.request("__vibecode_unknown_method_probe__", undefined, { timeoutMs: negTimeoutMs });
      const pingAfter = await c.ping({ timeoutMs: negTimeoutMs });
      if (
        unknownMethodRes.error &&
        (unknownMethodRes.error.code === -32601 || unknownMethodRes.error.code === -32600) &&
        pingAfter.ok
      ) {
        invariants.push({
          id: allocateId("inv-mcp-holdout-unknown-method", usedIds),
          domain: "mcp",
          type: "mcp_protocol",
          severity: "hard",
          description: "Holdout MCP probe: unknown method rejection and server survival",
          tags: ["mcp", "holdout", "negative"],
          sourceId: "src-1",
          holdout: true,
          holdoutHint: "MCP server failed unknown method handling",
          input: {
            op: "rpc",
            method: "__vibecode_unknown_method_probe__",
            ...(persistedEnv ? { env: persistedEnv } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          },
          expected: {
            expectRpcError: true,
            rpcErrorCode: [-32601, -32600],
            mustSurviveAfter: true,
            requireCleanStdout: c.getStdoutHygiene().clean
          },
          tolerance: {}
        });
      }
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP holdout probe 8a (unknown method) skipped: ${redactSensitiveText(errorMessage(err))}`
      });
    }

    // 8d. Malformed JSON-RPC frame (short <= 400ms wait; supports both -32700 reply and silent-drop survival)
    try {
      const c = await ensureAliveClient();
      const malformedRes = await c.sendRawFrame("{not-valid-json\n", { timeoutMs: rawNegTimeoutMs });
      if (!malformedRes.closedEarly) {
        const pingAfter = await c.ping({ timeoutMs: negTimeoutMs });
        if (
          pingAfter.ok &&
          !malformedRes.timedOut &&
          malformedRes.error &&
          (malformedRes.error.code === -32700 || malformedRes.error.code === -32600)
        ) {
          invariants.push({
            id: allocateId("inv-mcp-holdout-malformed-json", usedIds),
            domain: "mcp",
            type: "mcp_protocol",
            severity: "hard",
            description: "Holdout MCP probe: malformed JSON-RPC frame error handling and survival",
            tags: ["mcp", "holdout", "negative"],
            sourceId: "src-1",
            holdout: true,
            holdoutHint: "MCP server failed malformed JSON-RPC recovery",
            input: {
              op: "raw",
              rawFrame: "{not-valid-json\n",
              ...(persistedEnv ? { env: persistedEnv } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              rawTimeoutMs: rawNegTimeoutMs
            },
            expected: {
              expectRpcError: true,
              rpcErrorCode: [-32700, -32600],
              mustSurviveAfter: true,
              requireCleanStdout: false
            },
            tolerance: {}
          });
        } else if (pingAfter.ok && malformedRes.timedOut && !malformedRes.error) {
          invariants.push({
            id: allocateId("inv-mcp-holdout-malformed-json", usedIds),
            domain: "mcp",
            type: "mcp_protocol",
            severity: "hard",
            description: "Holdout MCP probe: malformed JSON-RPC frame survival",
            tags: ["mcp", "holdout", "negative"],
            sourceId: "src-1",
            holdout: true,
            holdoutHint: "MCP server failed to survive malformed JSON-RPC frame",
            input: {
              op: "raw",
              rawFrame: "{not-valid-json\n",
              ...(persistedEnv ? { env: persistedEnv } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              rawTimeoutMs: rawNegTimeoutMs
            },
            expected: {
              allowSilentDrop: true,
              mustSurviveAfter: true,
              requireCleanStdout: false
            },
            tolerance: {}
          });
        }
      }
    } catch (err: unknown) {
      warnings.push({
        code: "PARSE_WARNING",
        message: `MCP holdout probe 8d (malformed json) skipped: ${redactSensitiveText(errorMessage(err))}`
      });
    }

    // 9. Explicit raw probes (respawn client if 8a-8d killed or stalled the server)
    for (const probe of rawProbes) {
      const id = allocateId(probe.holdout ? "inv-mcp-holdout-probe" : `inv-mcp-probe-${probe.slug}`, usedIds);
      try {
        const c = await ensureAliveClient();
        const liveRawFrame =
          hasVars && typeof probe.rawFrame === "string"
            ? String(interpolateRuntimeVars(probe.rawFrame, vars!))
            : (probe.rawFrame ?? "");
        const rawRes = await c.sendRawFrame(liveRawFrame);
        let survived = false;
        try {
          const p = await c.ping({ timeoutMs: negTimeoutMs });
          survived = p.ok;
        } catch {
          survived = false;
        }
        if (rawRes.closedEarly) {
          warnings.push({
            code: "EXEC_ERROR",
            message: `Explicit raw MCP probe "${id}" closed the server early; skipped.`
          });
          continue;
        }
        const expected: InvariantExpected = probe.expected
          ? { ...probe.expected }
          : {
              ...(rawRes.error ? { expectRpcError: true, rpcErrorCode: rawRes.error.code } : {}),
              ...(rawRes.result !== undefined ? { jsonSchema: synthesizeSchema(rawRes.result, vars) } : {}),
              ...(survived ? { mustSurviveAfter: true } : {}),
              requireCleanStdout: false
            };
        const isHoldoutProbe = probe.holdout === true;
        invariants.push({
          id,
          domain: "mcp",
          type: "mcp_protocol",
          severity: "hard",
          description: `${isHoldoutProbe ? "Holdout " : ""}MCP raw probe: ${probe.name || id}`,
          tags: ["mcp", "probe", "explicit", ...(isHoldoutProbe ? ["holdout"] : [])],
          sourceId: "src-1",
          ...(isHoldoutProbe ? { holdout: true, holdoutHint: probe.holdoutHint || "MCP raw holdout probe failed" } : {}),
          input: {
            op: "raw",
            rawFrame: scrubTextPreservingVars(probe.rawFrame ?? "", vars),
            ...(persistedEnv ? { env: persistedEnv } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          },
          expected,
          tolerance: {}
        });
      } catch (err: unknown) {
        warnings.push({
          code: "EXEC_ERROR",
          message: `Explicit raw MCP probe failed: ${redactSensitiveText(errorMessage(err))}`
        });
      }
    }
  } finally {
    await client.close();
  }

  if (!noDefaultProbes && !invariants.some((inv) => inv.holdout === true)) {
    warnings.push({
      code: "PARSE_WARNING",
      message: "MCP ingest captured 0 holdout invariants; pass --holdout-probes <file.json> for hidden verification coverage."
    });
  }

  const scrubbedWarnings = hasVars
    ? warnings.map((w) => ({ ...w, message: scrubTextWithVars(w.message, vars) }))
    : warnings;

  return {
    domain: "mcp",
    sources: [
      {
        id: "src-1",
        kind: "mcp",
        ref: scrubTextWithVars(source, vars),
        meta: scrubDeepWithVars(initMeta, vars)
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants,
    warnings: scrubbedWarnings
  };
}

export const ingestMcp = ingest;
