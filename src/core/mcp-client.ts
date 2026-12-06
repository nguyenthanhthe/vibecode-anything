/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP client with dual framing (NDJSON & Content-Length),
 * strict header/frame bounds, prototype-safe depth-bounded JSON parsing, stdout hygiene
 * tracking, secret/vault scrubbing, and deterministic process-tree cleanup.
 */

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { formatCommandSpecForDisplay } from "./config.js";
import { VibecodeError, errorMessage } from "./errors.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim, killProcessTree } from "./exec.js";
import { DETERMINISTIC_CLI_ENV, resolveCommandForSandbox } from "./fs-snapshot.js";
import {
  HTTP_HEADER_NAME_RE,
  STRICT_CONTROL_CHARS_RE,
  defineOwnProp,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  redactSensitiveText,
  stripTerminalEscapes
} from "./security.js";
import { validateServeCommand } from "./serve.js";
import type {
  McpClient,
  McpClientOptions,
  McpFramingMode,
  McpInitializeResult,
  McpJsonRpcError,
  McpJsonRpcResponse,
  McpListPromptsResult,
  McpListResourcesResult,
  McpListToolsResult,
  McpPingResult,
  McpPromptDescriptor,
  McpRawFrameResult,
  McpResourceDescriptor,
  McpRpcResponse,
  McpStdoutHygiene,
  McpToolDescriptor
} from "./types.js";

export const DEFAULT_MCP_TIMEOUT_MS = 10_000;
export const MIN_MCP_TIMEOUT_MS = 50;
export const MAX_MCP_TIMEOUT_MS = 60_000;
export const MAX_MCP_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_MCP_STDOUT_BUFFER_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_HEADER_BYTES = 8192;
export const MAX_MCP_STDERR_BYTES = 64 * 1024;
export const MAX_MCP_GARBAGE_BYTES = 16 * 1024;
export const MAX_MCP_PAGINATION_PAGES = 16;
export const MAX_MCP_CATALOG_ITEMS = 512;
export const MAX_MCP_JSON_DEPTH = 32;

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
] as const;

const WINDOWS_CMD_UNSAFE_TOKEN_RE = /[\r\n%!&|<>^]/;
const VALID_FRAMING_MODES: ReadonlySet<string> = new Set(["ndjson", "content-length", "auto"]);
const POSIX_SIGTERM_GRACE_MS = 250;
const CLOSE_WAIT_TIMEOUT_MS = 1000;

export function validateMcpCmdShimTokens(
  tokens: readonly string[],
  platform: NodeJS.Platform = process.platform
): void {
  if (tokens.length === 0 || !isWindowsCmdShim(tokens[0], platform)) return;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (WINDOWS_CMD_UNSAFE_TOKEN_RE.test(tok)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `MCP command token[${i}] contains characters unsafe for Windows .cmd/.bat shim execution.`
      );
    }
  }
}

export function sanitizeMcpJsonValue(
  value: unknown,
  maxDepth: number = MAX_MCP_JSON_DEPTH
): { value: unknown; prototypePollutionAttempted: boolean } {
  let prototypePollutionAttempted = false;

  const visit = (cur: unknown, depth: number): unknown => {
    if (depth > maxDepth) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        `MCP JSON-RPC payload exceeds maximum nesting depth (${maxDepth}).`
      );
    }
    if (cur === null || typeof cur !== "object") {
      return cur;
    }
    if (Array.isArray(cur)) {
      if (cur.length > 0 && depth + 1 > maxDepth) {
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `MCP JSON-RPC payload exceeds maximum nesting depth (${maxDepth}).`
        );
      }
      const outArr: unknown[] = [];
      for (let i = 0; i < cur.length; i++) {
        if (Object.prototype.hasOwnProperty.call(cur, i)) {
          outArr.push(visit(cur[i], depth + 1));
        } else {
          outArr.push(null);
        }
      }
      return outArr;
    }
    const outObj: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (isForbiddenObjectKey(key)) {
        prototypePollutionAttempted = true;
        continue;
      }
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (!desc || !("value" in desc)) continue;
      defineOwnProp(outObj, key, visit(desc.value, depth + 1));
    }
    return outObj;
  };

  return { value: visit(value, 0), prototypePollutionAttempted };
}

function normalizeMcpTimeoutMs(value: unknown): number {
  if (value === undefined) return DEFAULT_MCP_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new VibecodeError("CONFIG_INVALID", "MCP client timeoutMs must be a positive finite number.");
  }
  return Math.min(MAX_MCP_TIMEOUT_MS, Math.max(MIN_MCP_TIMEOUT_MS, Math.floor(value)));
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const direct = env[targetKey];
  if (typeof direct === "string") return direct;
  const lower = targetKey.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === "string") {
      return env[key];
    }
  }
  return undefined;
}

function buildMcpChildEnv(
  rawEnv: Record<string, string | undefined> | undefined,
  platform: NodeJS.Platform
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};

  for (const key of Object.keys(process.env)) {
    const upper = key.toUpperCase();
    if (upper === "VIBECODE_VAULT_DIR" || upper.startsWith("VIBECODE_VAR_")) {
      continue;
    }
    childEnv[key] = process.env[key];
  }

  for (const [key, val] of Object.entries(DETERMINISTIC_CLI_ENV)) {
    childEnv[key] = val;
  }

  if (rawEnv !== undefined) {
    if (!isPlainObjectSafe(rawEnv)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP client env must be a plain object.");
    }
    for (const key of Object.getOwnPropertyNames(rawEnv)) {
      if (isForbiddenObjectKey(key)) {
        throw new VibecodeError("CONFIG_INVALID", `MCP client env contains forbidden key "${key}".`);
      }
      if (STRICT_CONTROL_CHARS_RE.test(key)) {
        throw new VibecodeError("CONFIG_INVALID", "MCP client env key must not contain control characters.");
      }
      if (key.toUpperCase() === "VIBECODE_VAULT_DIR") {
        throw new VibecodeError("CONFIG_INVALID", "MCP client env must not override VIBECODE_VAULT_DIR.");
      }
      const desc = Object.getOwnPropertyDescriptor(rawEnv, key);
      if (!desc || !("value" in desc)) {
        throw new VibecodeError("CONFIG_INVALID", `MCP client env "${key}" must be a plain data property.`);
      }
      if (desc.value === undefined) {
        delete childEnv[key];
        if (platform === "win32") {
          const lower = key.toLowerCase();
          for (const existing of Object.keys(childEnv)) {
            if (existing.toLowerCase() === lower) {
              delete childEnv[existing];
            }
          }
        }
        continue;
      }
      if (typeof desc.value !== "string") {
        throw new VibecodeError("CONFIG_INVALID", `MCP client env "${key}" must be a string or undefined.`);
      }
      if (desc.value.includes("\0")) {
        throw new VibecodeError("CONFIG_INVALID", `MCP client env "${key}" must not contain NUL bytes.`);
      }
      childEnv[key] = desc.value;
    }
  }

  return childEnv;
}

function assertTokensOutsideVault(tokens: readonly string[], resolvedCwd?: string): void {
  for (const tok of tokens) {
    if (!tok) continue;
    if (isInsideVaultDirectory(tok)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP command must not reference paths inside a holdout vault directory.");
    }
    if (resolvedCwd && !path.isAbsolute(tok) && !tok.startsWith("-")) {
      if (isInsideVaultDirectory(path.resolve(resolvedCwd, tok))) {
        throw new VibecodeError("CONFIG_INVALID", "MCP command must not resolve inside a holdout vault directory.");
      }
    }
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0 && eqIdx + 1 < tok.length) {
        const rhs = tok.slice(eqIdx + 1);
        if (isInsideVaultDirectory(rhs)) {
          throw new VibecodeError("CONFIG_INVALID", "MCP command argument must not point inside a holdout vault directory.");
        }
      }
    }
  }
}

function appendBoundedTail(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer | string,
  maxBytes: number
): number {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
  if (buf.length === 0 || maxBytes <= 0) return currentBytes;
  if (buf.length >= maxBytes) {
    chunks.length = 0;
    chunks.push(buf.subarray(buf.length - maxBytes));
    return maxBytes;
  }
  chunks.push(buf);
  let total = currentBytes + buf.length;
  while (total > maxBytes && chunks.length > 0) {
    const excess = total - maxBytes;
    const head = chunks[0];
    if (head.length <= excess) {
      chunks.shift();
      total -= head.length;
    } else {
      chunks[0] = head.subarray(excess);
      total -= excess;
    }
  }
  return total;
}

function findHeaderTerminator(buf: Buffer): { headerEnd: number; sepLen: number } | null {
  const crlfIdx = buf.indexOf("\r\n\r\n");
  const lfIdx = buf.indexOf("\n\n");
  if (crlfIdx === -1 && lfIdx === -1) return null;
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headerEnd: crlfIdx, sepLen: 4 };
  }
  return { headerEnd: lfIdx, sepLen: 2 };
}

function parseContentLengthHeaders(
  headerText: string
): { ok: true; contentLength: number } | { ok: false; error: string } {
  const lines = headerText.split(/\r?\n/);
  let contentLength: number | null = null;
  let contentLengthCount = 0;

  for (const line of lines) {
    if (!line) {
      return { ok: false, error: "MCP header block contains unexpected empty line." };
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      return { ok: false, error: "Malformed MCP header line (missing colon)." };
    }
    const rawName = line.slice(0, colonIdx);
    if (!HTTP_HEADER_NAME_RE.test(rawName)) {
      return { ok: false, error: `Invalid MCP header name "${redactSensitiveText(rawName)}".` };
    }
    const rawVal = line.slice(colonIdx + 1).trim();
    if (STRICT_CONTROL_CHARS_RE.test(rawVal)) {
      return { ok: false, error: "MCP header value must not contain control characters." };
    }
    if (rawName.toLowerCase() === "content-length") {
      contentLengthCount++;
      if (contentLengthCount > 1) {
        return { ok: false, error: "Duplicate Content-Length header is forbidden." };
      }
      if (!/^\d+$/.test(rawVal)) {
        return { ok: false, error: `Invalid Content-Length header value: "${redactSensitiveText(rawVal)}".` };
      }
      const len = Number(rawVal);
      if (!Number.isSafeInteger(len) || len <= 0 || len > MAX_MCP_FRAME_BYTES) {
        return {
          ok: false,
          error: `Content-Length out of bounds (must be 1..${MAX_MCP_FRAME_BYTES}, got ${rawVal}).`
        };
      }
      contentLength = len;
    }
  }

  if (contentLength === null) {
    return { ok: false, error: "MCP header block is missing Content-Length header." };
  }
  return { ok: true, contentLength };
}

function normalizeJsonRpcError(raw: unknown): McpJsonRpcError {
  if (isPlainObjectSafe(raw)) {
    const code = typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : -32000;
    const message = typeof raw.message === "string" ? raw.message : "Unknown JSON-RPC error";
    return {
      code,
      message,
      ...("data" in raw && raw.data !== undefined ? { data: raw.data } : {})
    };
  }
  return { code: -32000, message: String(raw ?? "Unknown JSON-RPC error") };
}

interface PendingRpcEntry {
  resolve: (res: McpRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

interface RawFrameWaiter {
  expectedId: string | number | null;
  resolve: (res: McpRawFrameResult) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
  settled: boolean;
}

export async function connectMcpClient(options: McpClientOptions): Promise<McpClient> {
  if (!isPlainObjectSafe(options)) {
    throw new VibecodeError("CONFIG_INVALID", "MCP client options must be a plain object.");
  }
  for (const key of Object.getOwnPropertyNames(options)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `MCP client options contain forbidden key "${key}".`);
    }
  }

  const platform: NodeJS.Platform = options.platform ?? process.platform;
  const framing: McpFramingMode = options.framing ?? "auto";
  if (typeof framing !== "string" || !VALID_FRAMING_MODES.has(framing)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid MCP framing mode "${String(framing)}" (expected ndjson, content-length, or auto).`
    );
  }

  const defaultTimeoutMs = normalizeMcpTimeoutMs(options.timeoutMs);
  const defaultProtocolVersion =
    typeof options.protocolVersion === "string" && options.protocolVersion.trim()
      ? options.protocolVersion.trim()
      : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
  const defaultClientInfo =
    options.clientInfo &&
    typeof options.clientInfo.name === "string" &&
    typeof options.clientInfo.version === "string"
      ? { name: options.clientInfo.name, version: options.clientInfo.version }
      : { name: "vibecode-anything", version: "0.5.0" };

  let resolvedCwd: string | undefined;
  if (options.cwd !== undefined) {
    if (typeof options.cwd !== "string" || STRICT_CONTROL_CHARS_RE.test(options.cwd) || !options.cwd.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "MCP client cwd must be a non-empty valid directory path.");
    }
    resolvedCwd = path.resolve(options.cwd);
    if (isInsideVaultDirectory(resolvedCwd)) {
      throw new VibecodeError("CONFIG_INVALID", "MCP client cwd must not point inside a holdout vault directory.");
    }
  }

  const childEnv = buildMcpChildEnv(options.env, platform);
  const validatedTokens = validateServeCommand(options.command, { env: childEnv, platform });
  assertTokensOutsideVault(validatedTokens, resolvedCwd);
  const sandboxTokens = resolveCommandForSandbox(validatedTokens, resolvedCwd);
  assertTokensOutsideVault(sandboxTokens, resolvedCwd);
  validateMcpCmdShimTokens(sandboxTokens, platform);

  const redactedCmd = redactSensitiveText(formatCommandSpecForDisplay(options.command));
  const [targetExe, ...args] = sandboxTokens;
  const winCmd = isWindowsCmdShim(targetExe, platform);

  let child: ChildProcess;
  try {
    if (winCmd) {
      const comSpec = readEnvCaseInsensitive(childEnv, "ComSpec") || "cmd.exe";
      const spec = buildWindowsCmdSpawn(targetExe, args, comSpec);
      child = spawn(spec.command, spec.args, {
        cwd: resolvedCwd,
        env: childEnv,
        shell: false,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        windowsHide: true,
        detached: false,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } else {
      child = spawn(targetExe, args, {
        cwd: resolvedCwd,
        env: childEnv,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"]
      });
    }
  } catch (err: unknown) {
    throw new VibecodeError(
      "EXEC_ERROR",
      `Failed to spawn MCP server (${redactedCmd}): ${redactSensitiveText(errorMessage(err))}`
    );
  }

  let detectedFraming: "ndjson" | "content-length" | null = null;
  let nextId = 1;
  let stdoutBuf: Buffer = Buffer.alloc(0);
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  let garbageLines = 0;
  let garbageBytes = 0;
  let garbageSampleBytes = 0;
  const garbageSamples: string[] = [];
  let prototypePollutionAttempted = false;

  let exited = false;
  let stdoutEnded = false;
  let closed = false;
  let closing = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnErr: Error | null = null;
  let protocolFatalError: VibecodeError | null = null;

  const pending = new Map<string | number, PendingRpcEntry>();
  let activeRawWaiter: RawFrameWaiter | null = null;

  let resolveClose!: () => void;
  const closePromise = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  const recordGarbageLine = (lineBuf: Buffer): void => {
    garbageLines++;
    garbageBytes += lineBuf.length;
    if (garbageSampleBytes < MAX_MCP_GARBAGE_BYTES) {
      const rawSample = stripTerminalEscapes(redactSensitiveText(lineBuf.toString("utf8")));
      const remaining = MAX_MCP_GARBAGE_BYTES - garbageSampleBytes;
      const clipped = rawSample.length > remaining ? rawSample.slice(0, remaining) : rawSample;
      if (clipped.length > 0) {
        garbageSamples.push(clipped);
        garbageSampleBytes += Buffer.byteLength(clipped, "utf8");
      }
    }
  };

  const rejectAllPending = (err: Error): void => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const settleRawWaiter = (result: McpRawFrameResult): void => {
    const waiter = activeRawWaiter;
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    activeRawWaiter = null;
    waiter.resolve(result);
  };

  const failProtocol = (err: VibecodeError): void => {
    if (!protocolFatalError) {
      protocolFatalError = err;
    }
    rejectAllPending(err);
    if (activeRawWaiter && !activeRawWaiter.settled) {
      settleRawWaiter({
        closedEarly: true,
        timedOut: false,
        exitCode,
        signal: exitSignal,
        durationMs: Date.now() - activeRawWaiter.startedAt
      });
    }
    try {
      child.stdout?.destroy();
    } catch {
      // ignore
    }
    killProcessTree(child);
  };

  const dispatchJsonRpcMessage = (msg: Record<string, unknown>): void => {
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const hasResult = Object.prototype.hasOwnProperty.call(msg, "result");
    const hasError = Object.prototype.hasOwnProperty.call(msg, "error");

    if (hasId && (hasResult || hasError)) {
      const rawId = msg.id;
      const id =
        typeof rawId === "number" || typeof rawId === "string" || rawId === null ? rawId : null;
      const error = hasError ? normalizeJsonRpcError(msg.error) : undefined;
      const result = hasResult ? msg.result : undefined;

      if (id === null) {
        if (activeRawWaiter && !activeRawWaiter.settled) {
          const response: McpJsonRpcResponse = {
            jsonrpc: "2.0",
            id: null,
            ...(hasResult ? { result } : {}),
            ...(error ? { error } : {})
          };
          settleRawWaiter({
            response,
            ...(error ? { error } : {}),
            ...(hasResult ? { result } : {}),
            closedEarly: false,
            timedOut: false,
            exitCode,
            signal: exitSignal,
            durationMs: Date.now() - activeRawWaiter.startedAt
          });
        }
        return;
      }

      if (activeRawWaiter && !activeRawWaiter.settled && activeRawWaiter.expectedId === id) {
        const response: McpJsonRpcResponse = {
          jsonrpc: "2.0",
          id,
          ...(hasResult ? { result } : {}),
          ...(error ? { error } : {})
        };
        settleRawWaiter({
          response,
          ...(error ? { error } : {}),
          ...(hasResult ? { result } : {}),
          closedEarly: false,
          timedOut: false,
          exitCode,
          signal: exitSignal,
          durationMs: Date.now() - activeRawWaiter.startedAt
        });
        return;
      }

      const entry = pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.resolve({
          id,
          ...(hasResult ? { result } : {}),
          ...(error ? { error } : {}),
          durationMs: Date.now() - entry.startedAt
        });
      }
      return;
    }

    // Valid JSON-RPC 2.0 notification or server-to-client request: accepted without marking garbage.
  };

  const processPayloadBuffer = (payloadBuf: Buffer, isNdjson = false): void => {
    const text = payloadBuf.toString("utf8").trim();
    if (!text) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      recordGarbageLine(payloadBuf);
      return;
    }

    let sanitized: { value: unknown; prototypePollutionAttempted: boolean };
    try {
      sanitized = sanitizeMcpJsonValue(parsed, MAX_MCP_JSON_DEPTH);
    } catch (err: unknown) {
      failProtocol(
        err instanceof VibecodeError
          ? err
          : new VibecodeError("BRIDGE_FORMAT_ERROR", redactSensitiveText(errorMessage(err)))
      );
      return;
    }

    if (sanitized.prototypePollutionAttempted) {
      prototypePollutionAttempted = true;
    }

    const msg = sanitized.value;
    if (!isPlainObjectSafe(msg) || msg.jsonrpc !== "2.0") {
      recordGarbageLine(payloadBuf);
      return;
    }

    const isResponse =
      Object.prototype.hasOwnProperty.call(msg, "id") &&
      (Object.prototype.hasOwnProperty.call(msg, "result") ||
        Object.prototype.hasOwnProperty.call(msg, "error"));
    const isMethodMsg = typeof msg.method === "string" && msg.method.length > 0;
    if (!isResponse && !isMethodMsg) {
      recordGarbageLine(payloadBuf);
      return;
    }

    if (isNdjson && detectedFraming === null) {
      detectedFraming = "ndjson";
    }
    dispatchJsonRpcMessage(msg);
  };

  const drainStdoutBuffer = (): void => {
    while (stdoutBuf.length > 0 && !protocolFatalError) {
      let lead = 0;
      while (lead < stdoutBuf.length && (stdoutBuf[lead] === 0x0a || stdoutBuf[lead] === 0x0d)) {
        lead++;
      }
      if (lead > 0) {
        stdoutBuf = stdoutBuf.subarray(lead);
        if (stdoutBuf.length === 0) break;
      }

      const nlIdx = stdoutBuf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (stdoutBuf.length > MAX_MCP_FRAME_BYTES) {
          failProtocol(new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP stdout frame exceeds 4 MiB limit."));
          return;
        }
        const prefix = stdoutBuf.subarray(0, Math.min(stdoutBuf.length, 64)).toString("utf8");
        if (/^(?:content-length|content-type)\s*:/i.test(prefix) && stdoutBuf.length > MAX_MCP_HEADER_BYTES) {
          failProtocol(new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP header block exceeds 8192 bytes."));
          return;
        }
        break;
      }

      const lineEnd = nlIdx > 0 && stdoutBuf[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
      const firstLineBuf = stdoutBuf.subarray(0, lineEnd);
      const firstLine = firstLineBuf.toString("utf8");
      const trimmedFirst = firstLine.trim();

      if (trimmedFirst.length === 0) {
        stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
        continue;
      }

      const startsContentLength = /^content-length\s*:/i.test(firstLine);
      const startsContentType = /^content-type\s*:/i.test(firstLine);

      if (startsContentLength || startsContentType) {
        if (startsContentLength && framing === "ndjson") {
          failProtocol(
            new VibecodeError("BRIDGE_FORMAT_ERROR", "Received Content-Length framing while framing mode is 'ndjson'.")
          );
          return;
        }

        const term = findHeaderTerminator(stdoutBuf);
        if (!term) {
          if (stdoutBuf.length > MAX_MCP_HEADER_BYTES) {
            failProtocol(
              new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP header block exceeds 8192 bytes without terminator.")
            );
            return;
          }
          if (startsContentType && nlIdx + 1 < stdoutBuf.length) {
            const nextNl = stdoutBuf.indexOf(0x0a, nlIdx + 1);
            const nextEnd = nextNl === -1 ? stdoutBuf.length : nextNl;
            const nextRaw = stdoutBuf.subarray(nlIdx + 1, nextEnd);
            const nextLine = nextRaw.toString("utf8").replace(/\r$/, "").trim();
            const looksCompleteHeader = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+:/.test(nextLine);
            const couldStillBeHeaderName =
              nextNl === -1 &&
              nextRaw.length <= MAX_MCP_HEADER_BYTES &&
              /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(nextLine);
            if (nextLine.length > 0 && !looksCompleteHeader && !couldStillBeHeaderName) {
              recordGarbageLine(firstLineBuf);
              stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
              continue;
            }
          }
          break;
        }

        if (term.headerEnd > MAX_MCP_HEADER_BYTES) {
          failProtocol(new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP header block exceeds 8192 bytes."));
          return;
        }

        const headerText = stdoutBuf.subarray(0, term.headerEnd).toString("utf8");
        const parsedHeader = parseContentLengthHeaders(headerText);
        if (!parsedHeader.ok) {
          failProtocol(new VibecodeError("BRIDGE_FORMAT_ERROR", parsedHeader.error));
          return;
        }
        if (framing === "ndjson") {
          failProtocol(
            new VibecodeError("BRIDGE_FORMAT_ERROR", "Received Content-Length framing while framing mode is 'ndjson'.")
          );
          return;
        }

        const bodyStart = term.headerEnd + term.sepLen;
        const bodyEnd = bodyStart + parsedHeader.contentLength;
        if (stdoutBuf.length < bodyEnd) {
          break;
        }

        const bodyBuf = stdoutBuf.subarray(bodyStart, bodyEnd);
        stdoutBuf = stdoutBuf.subarray(bodyEnd);
        if (detectedFraming === null) detectedFraming = "content-length";
        processPayloadBuffer(bodyBuf, false);
        continue;
      }

      if (firstLineBuf.length > MAX_MCP_FRAME_BYTES) {
        failProtocol(new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP NDJSON frame exceeds 4 MiB limit."));
        return;
      }
      stdoutBuf = stdoutBuf.subarray(nlIdx + 1);

      if (framing === "content-length") {
        if (trimmedFirst.startsWith("{") || trimmedFirst.startsWith("[")) {
          let isJson = false;
          try {
            JSON.parse(trimmedFirst);
            isJson = true;
          } catch {
            isJson = false;
          }
          if (isJson) {
            failProtocol(
              new VibecodeError(
                "BRIDGE_FORMAT_ERROR",
                "Received non-framed JSON line while framing mode is 'content-length'."
              )
            );
            return;
          }
        }
        recordGarbageLine(firstLineBuf);
        continue;
      }

      processPayloadBuffer(firstLineBuf, true);
    }
  };

  const handleStreamTermination = (): void => {
    if (stdoutBuf.length > 0 && !protocolFatalError) {
      const tail = stdoutBuf;
      stdoutBuf = Buffer.alloc(0);
      const tailText = tail.toString("utf8").trim();
      if (tailText.length > 0 && framing !== "content-length" && !/^(?:content-length|content-type)\s*:/i.test(tailText)) {
        processPayloadBuffer(tail, true);
      } else if (tailText.length > 0) {
        recordGarbageLine(tail);
      }
    }

    if (activeRawWaiter && !activeRawWaiter.settled) {
      settleRawWaiter({
        closedEarly: true,
        timedOut: false,
        exitCode,
        signal: exitSignal,
        durationMs: Date.now() - activeRawWaiter.startedAt
      });
    }
    if (pending.size > 0) {
      const reason = protocolFatalError
        ? protocolFatalError
        : new VibecodeError(
            "EXEC_ERROR",
            `MCP server exited unexpectedly (${exitSignal ?? `code ${exitCode ?? "unknown"}`}) before responding (${redactedCmd}).`
          );
      rejectAllPending(reason);
    }
  };

  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});

  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBytes = appendBoundedTail(stderrChunks, stderrBytes, chunk, MAX_MCP_STDERR_BYTES);
  });

  child.stdout?.on("data", (chunk: Buffer | string) => {
    if (protocolFatalError) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (stdoutBuf.length + buf.length > MAX_MCP_STDOUT_BUFFER_BYTES) {
      failProtocol(
        new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `MCP server stdout buffer exceeded ${MAX_MCP_STDOUT_BUFFER_BYTES} bytes.`
        )
      );
      return;
    }
    stdoutBuf = stdoutBuf.length === 0 ? buf : Buffer.concat([stdoutBuf, buf]);
    drainStdoutBuffer();
  });

  child.stdout?.on("end", () => {
    stdoutEnded = true;
    handleStreamTermination();
  });

  child.stdout?.on("close", () => {
    stdoutEnded = true;
    handleStreamTermination();
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onSpawn = (): void => {
      if (settled) return;
      settled = true;
      child.removeListener("error", onError);
      resolve();
    };
    const onError = (err: Error): void => {
      spawnErr = err;
      exited = true;
      closed = true;
      resolveClose();
      if (settled) return;
      settled = true;
      child.removeListener("spawn", onSpawn);
      reject(
        new VibecodeError(
          "EXEC_ERROR",
          `Failed to start MCP server (${redactedCmd}): ${redactSensitiveText(err.message)}`
        )
      );
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });

  child.on("error", (err: Error) => {
    spawnErr = err;
    handleStreamTermination();
  });

  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    exitCode = code;
    exitSignal = signal;
    exited = true;
    if (stdoutEnded) {
      handleStreamTermination();
    }
  });

  child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitCode === null && code !== null) exitCode = code;
    if (exitSignal === null && signal !== null) exitSignal = signal;
    exited = true;
    closed = true;
    stdoutEnded = true;
    handleStreamTermination();
    resolveClose();
  });

  const writeFrame = (payload: Record<string, unknown>): void => {
    const json = JSON.stringify(payload);
    const useContentLength =
      framing === "content-length" || (framing === "auto" && detectedFraming === "content-length");
    const wire = useContentLength
      ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`
      : `${json}\n`;
    try {
      child.stdin?.write(wire);
    } catch {
      // EPIPE handled via stdin error listener + exit/close termination.
    }
  };

  const request = (
    method: string,
    params?: unknown,
    opts: { timeoutMs?: number } = {}
  ): Promise<McpRpcResponse> => {
    if (protocolFatalError) {
      return Promise.reject(protocolFatalError);
    }
    if (closing || closed || exited || stdoutEnded || spawnErr) {
      return Promise.reject(
        new VibecodeError("EXEC_ERROR", `MCP server is not running (${redactedCmd}).`)
      );
    }
    if (typeof method !== "string" || !method.trim()) {
      return Promise.reject(new VibecodeError("CONFIG_INVALID", "MCP JSON-RPC method must be a non-empty string."));
    }

    const timeoutMs = normalizeMcpTimeoutMs(opts.timeoutMs ?? defaultTimeoutMs);
    const id = nextId++;
    const startedAt = Date.now();

    return new Promise<McpRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new VibecodeError(
            "EXEC_TIMEOUT",
            `MCP request "${redactSensitiveText(method)}" timed out after ${timeoutMs}ms (${redactedCmd}).`
          )
        );
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, { resolve, reject, timer, startedAt });
      const frame: Record<string, unknown> = {
        jsonrpc: "2.0",
        id,
        method
      };
      if (params !== undefined) {
        frame.params = params;
      }
      writeFrame(frame);
    });
  };

  const initialize: McpClient["initialize"] = async (params) => {
    const protocolVersion = params?.protocolVersion ?? defaultProtocolVersion;
    const clientInfo = params?.clientInfo ?? defaultClientInfo;
    const capabilities = params?.capabilities ?? {};
    const res = await request(
      "initialize",
      {
        protocolVersion,
        capabilities,
        clientInfo
      },
      { timeoutMs: params?.timeoutMs }
    );
    if (res.error) {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        `MCP initialize returned JSON-RPC error ${res.error.code}: ${redactSensitiveText(res.error.message)}`
      );
    }
    if (!isPlainObjectSafe(res.result) || typeof res.result.protocolVersion !== "string") {
      throw new VibecodeError(
        "BRIDGE_FORMAT_ERROR",
        "MCP initialize result must be an object containing string protocolVersion."
      );
    }
    writeFrame({ jsonrpc: "2.0", method: "notifications/initialized" });
    const capabilitiesObj = isPlainObjectSafe(res.result.capabilities) ? res.result.capabilities : {};
    const serverInfoObj = isPlainObjectSafe(res.result.serverInfo)
      ? {
          ...(typeof res.result.serverInfo.name === "string" ? { name: res.result.serverInfo.name } : {}),
          ...(typeof res.result.serverInfo.version === "string" ? { version: res.result.serverInfo.version } : {})
        }
      : undefined;
    return {
      protocolVersion: res.result.protocolVersion,
      capabilities: capabilitiesObj,
      ...(serverInfoObj ? { serverInfo: serverInfoObj } : {}),
      ...(typeof res.result.instructions === "string" ? { instructions: res.result.instructions } : {}),
      raw: res.result,
      durationMs: res.durationMs
    };
  };

  const ping: McpClient["ping"] = async (opts) => {
    const res = await request("ping", undefined, opts);
    if (res.error) {
      return { ok: false, durationMs: res.durationMs, error: res.error };
    }
    return { ok: true, durationMs: res.durationMs, result: res.result };
  };

  const listTools: McpClient["listTools"] = async (opts) => {
    const startedAt = Date.now();
    const tools: McpToolDescriptor[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    let truncated = false;

    while (pages < MAX_MCP_PAGINATION_PAGES) {
      pages++;
      const res = await request("tools/list", cursor !== undefined ? { cursor } : undefined, opts);
      if (res.error) {
        if (res.error.code === -32601 && pages === 1) {
          return { supported: false, tools: [], pages, truncated: false, durationMs: Date.now() - startedAt };
        }
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `MCP tools/list failed with error ${res.error.code}: ${redactSensitiveText(res.error.message)}`
        );
      }
      if (!isPlainObjectSafe(res.result) || !Array.isArray(res.result.tools)) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP tools/list result must contain a tools array.");
      }
      for (const rawTool of res.result.tools) {
        if (tools.length >= MAX_MCP_CATALOG_ITEMS) {
          truncated = true;
          break;
        }
        if (isPlainObjectSafe(rawTool) && typeof rawTool.name === "string") {
          tools.push({
            name: rawTool.name,
            ...(typeof rawTool.description === "string" ? { description: rawTool.description } : {}),
            ...(isPlainObjectSafe(rawTool.inputSchema) ? { inputSchema: rawTool.inputSchema } : {}),
            ...(isPlainObjectSafe(rawTool.annotations) ? { annotations: rawTool.annotations } : {})
          });
        }
      }
      if (truncated) break;
      const nextCursor = typeof res.result.nextCursor === "string" ? res.result.nextCursor : "";
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        truncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      if (pages >= MAX_MCP_PAGINATION_PAGES) {
        truncated = true;
        break;
      }
    }

    return {
      supported: true,
      tools,
      pages,
      truncated,
      durationMs: Date.now() - startedAt
    };
  };

  const listResources: McpClient["listResources"] = async (opts) => {
    const startedAt = Date.now();
    const resources: McpResourceDescriptor[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    let truncated = false;

    while (pages < MAX_MCP_PAGINATION_PAGES) {
      pages++;
      const res = await request("resources/list", cursor !== undefined ? { cursor } : undefined, opts);
      if (res.error) {
        if (res.error.code === -32601 && pages === 1) {
          return { supported: false, resources: [], pages, truncated: false, durationMs: Date.now() - startedAt };
        }
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `MCP resources/list failed with error ${res.error.code}: ${redactSensitiveText(res.error.message)}`
        );
      }
      if (!isPlainObjectSafe(res.result) || !Array.isArray(res.result.resources)) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP resources/list result must contain a resources array.");
      }
      for (const rawRes of res.result.resources) {
        if (resources.length >= MAX_MCP_CATALOG_ITEMS) {
          truncated = true;
          break;
        }
        if (isPlainObjectSafe(rawRes) && typeof rawRes.uri === "string") {
          resources.push({
            uri: rawRes.uri,
            ...(typeof rawRes.name === "string" ? { name: rawRes.name } : {}),
            ...(typeof rawRes.description === "string" ? { description: rawRes.description } : {}),
            ...(typeof rawRes.mimeType === "string" ? { mimeType: rawRes.mimeType } : {})
          });
        }
      }
      if (truncated) break;
      const nextCursor = typeof res.result.nextCursor === "string" ? res.result.nextCursor : "";
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        truncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      if (pages >= MAX_MCP_PAGINATION_PAGES) {
        truncated = true;
        break;
      }
    }

    return {
      supported: true,
      resources,
      pages,
      truncated,
      durationMs: Date.now() - startedAt
    };
  };

  const listPrompts: McpClient["listPrompts"] = async (opts) => {
    const startedAt = Date.now();
    const prompts: McpPromptDescriptor[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    let truncated = false;

    while (pages < MAX_MCP_PAGINATION_PAGES) {
      pages++;
      const res = await request("prompts/list", cursor !== undefined ? { cursor } : undefined, opts);
      if (res.error) {
        if (res.error.code === -32601 && pages === 1) {
          return { supported: false, prompts: [], pages, truncated: false, durationMs: Date.now() - startedAt };
        }
        throw new VibecodeError(
          "BRIDGE_FORMAT_ERROR",
          `MCP prompts/list failed with error ${res.error.code}: ${redactSensitiveText(res.error.message)}`
        );
      }
      if (!isPlainObjectSafe(res.result) || !Array.isArray(res.result.prompts)) {
        throw new VibecodeError("BRIDGE_FORMAT_ERROR", "MCP prompts/list result must contain a prompts array.");
      }
      for (const rawPrompt of res.result.prompts) {
        if (prompts.length >= MAX_MCP_CATALOG_ITEMS) {
          truncated = true;
          break;
        }
        if (isPlainObjectSafe(rawPrompt) && typeof rawPrompt.name === "string") {
          const argsList = Array.isArray(rawPrompt.arguments)
            ? rawPrompt.arguments
                .filter((a): a is Record<string, unknown> => isPlainObjectSafe(a) && typeof a.name === "string")
                .map((a) => ({
                  name: a.name as string,
                  ...(typeof a.description === "string" ? { description: a.description } : {}),
                  ...(typeof a.required === "boolean" ? { required: a.required } : {})
                }))
            : undefined;
          prompts.push({
            name: rawPrompt.name,
            ...(typeof rawPrompt.description === "string" ? { description: rawPrompt.description } : {}),
            ...(argsList ? { arguments: argsList } : {})
          });
        }
      }
      if (truncated) break;
      const nextCursor = typeof res.result.nextCursor === "string" ? res.result.nextCursor : "";
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        truncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      if (pages >= MAX_MCP_PAGINATION_PAGES) {
        truncated = true;
        break;
      }
    }

    return {
      supported: true,
      prompts,
      pages,
      truncated,
      durationMs: Date.now() - startedAt
    };
  };

  const callTool: McpClient["callTool"] = (name, toolArgs = {}, opts) =>
    request("tools/call", { name, arguments: toolArgs }, opts);

  const readResource: McpClient["readResource"] = (uri, opts) =>
    request("resources/read", { uri }, opts);

  const getPrompt: McpClient["getPrompt"] = (name, promptArgs = {}, opts) =>
    request("prompts/get", { name, arguments: promptArgs }, opts);

  const sendRawFrame: McpClient["sendRawFrame"] = async (rawText, opts = {}) => {
    if (typeof rawText !== "string" || rawText.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", "MCP rawFrame must be a string without NUL bytes.");
    }
    if (protocolFatalError) {
      return {
        closedEarly: true,
        timedOut: false,
        exitCode,
        signal: exitSignal,
        durationMs: 0
      };
    }
    if (closing || closed || exited || stdoutEnded || spawnErr) {
      return {
        closedEarly: true,
        timedOut: false,
        exitCode,
        signal: exitSignal,
        durationMs: 0
      };
    }

    const timeoutMs = normalizeMcpTimeoutMs(opts.timeoutMs ?? Math.min(defaultTimeoutMs, 2000));
    const startedAt = Date.now();
    let expectedId: string | number | null = null;
    try {
      const parsed = JSON.parse(rawText);
      if (isPlainObjectSafe(parsed) && (typeof parsed.id === "string" || typeof parsed.id === "number")) {
        expectedId = parsed.id;
      }
    } catch {
      expectedId = null;
    }

    const wire =
      framing !== "content-length" && detectedFraming !== "content-length" && !rawText.endsWith("\n")
        ? `${rawText}\n`
        : rawText;

    return new Promise<McpRawFrameResult>((resolve) => {
      const timer = setTimeout(() => {
        settleRawWaiter({
          closedEarly: false,
          timedOut: true,
          exitCode,
          signal: exitSignal,
          durationMs: Date.now() - startedAt
        });
      }, timeoutMs);
      timer.unref?.();

      activeRawWaiter = {
        expectedId,
        resolve,
        timer,
        startedAt,
        settled: false
      };

      try {
        child.stdin?.write(wire);
      } catch {
        // Handled by stdout/child close or timeout
      }
    });
  };

  const getStdoutHygiene = (): McpStdoutHygiene => ({
    clean: garbageLines === 0 && !prototypePollutionAttempted,
    garbageLines,
    garbageBytes,
    samples: [...garbageSamples],
    prototypePollutionAttempted
  });

  const getStderrTail = (): string =>
    redactSensitiveText(Buffer.concat(stderrChunks).toString("utf8"));

  let closePromiseCached: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromiseCached) return closePromiseCached;
    closing = true;
    closePromiseCached = (async () => {
      rejectAllPending(new VibecodeError("EXEC_ERROR", "MCP client closed before response was received."));
      if (activeRawWaiter && !activeRawWaiter.settled) {
        settleRawWaiter({
          closedEarly: true,
          timedOut: false,
          exitCode,
          signal: exitSignal,
          durationMs: Date.now() - activeRawWaiter.startedAt
        });
      }
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }

      if (!closed) {
        const pid = child.pid;
        if (pid !== undefined) {
          if (process.platform === "win32") {
            killProcessTree(child);
          } else {
            let sentTerm = false;
            try {
              process.kill(-pid, "SIGTERM");
              sentTerm = true;
            } catch {
              try {
                child.kill("SIGTERM");
                sentTerm = true;
              } catch {
                // ignore
              }
            }
            if (sentTerm) {
              await waitCloseBounded(closePromise, () => closed, POSIX_SIGTERM_GRACE_MS);
            }
            if (!closed) {
              killProcessTree(child);
            }
          }
        } else {
          killProcessTree(child);
        }
        await waitCloseBounded(closePromise, () => closed, CLOSE_WAIT_TIMEOUT_MS);
      }

      try {
        child.stdin?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      try {
        child.unref?.();
      } catch {
        // ignore
      }
    })();
    return closePromiseCached;
  };

  return {
    get framing() {
      return framing;
    },
    get detectedFraming() {
      return detectedFraming;
    },
    get pid() {
      return child.pid;
    },
    initialize,
    ping,
    listTools,
    listResources,
    listPrompts,
    callTool,
    readResource,
    getPrompt,
    request,
    sendRawFrame,
    getStdoutHygiene,
    getStderrTail,
    close
  };
}

async function waitCloseBounded(
  closePromise: Promise<void>,
  isClosed: () => boolean,
  ms: number
): Promise<void> {
  if (isClosed()) return;
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
