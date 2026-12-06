import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { findExecutableInPath } from "./agent-adapter.js";
import { formatCommandSpecForDisplay } from "./config.js";
import { VibecodeError, errorMessage } from "./errors.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim, splitCommand } from "./exec.js";
import { resolveCommandForSandbox } from "./fs-snapshot.js";
import {
  createPinnedDnsLookup,
  isBlockedMetadataHostname,
  isIpv6Unspecified,
  isLoopbackIp,
  isNonCanonicalNumericIpv4Host
} from "./net-security.js";
import {
  STRICT_CONTROL_CHARS_RE,
  asciiLower,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPlainObjectSafe,
  redactSensitiveText
} from "./security.js";
import { redactRuntimeVars, validateRuntimeVarsObject } from "./target-map.js";
import type { CommandSpec } from "./types.js";

export const DEFAULT_SERVE_TIMEOUT_MS = 15_000;
export const MIN_SERVE_TIMEOUT_MS = 100;
export const MAX_SERVE_TIMEOUT_MS = 120_000;
export const DEFAULT_SERVE_POLL_INTERVAL_MS = 100;
export const MAX_SERVE_OUTPUT_TAIL_BYTES = 16 * 1024;

const DEFAULT_STABILITY_WINDOW_MS = 800;
const MAX_PROBE_TIMEOUT_MS = 1500;
const POSIX_SIGTERM_GRACE_MS = 300;
const STOP_CLOSE_TIMEOUT_MS = 1000;
const WINDOWS_CMD_UNSAFE_TOKEN_RE = /[\r\n%!&|<>^]/;
const ALLOWED_WAIT_ON_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "tcp:"]);

export { isLoopbackIp };

export interface WaitOnTarget {
  raw: string;
  normalized: string;
  kind: "http" | "tcp";
  host: string;
  port: number;
  url?: URL;
}

export interface ManagedServeOptions {
  command: CommandSpec;
  waitOn?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  cwd?: string;
  env?: Record<string, string>;
  vars?: Record<string, string>;
}

export interface ManagedServeHandle {
  readonly pid: number | undefined;
  readonly command: string;
  readonly waitOn?: string;
  readonly readyDurationMs: number;
  getOutputTail(): { stdout: string; stderr: string };
  stop(): Promise<void>;
}

function redactText(text: string, vars?: Record<string, string>): string {
  return redactSensitiveText(redactRuntimeVars(text, vars ?? {}));
}

function scanUnquotedShellOperators(cmd: string): string | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < cmd.length && cmd[i + 1] === '"') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === ";" || ch === "`" || ch === "<" || ch === ">" || ch === "|") {
      return ch === "|" && cmd[i + 1] === "|" ? "||" : ch;
    }
    if (ch === "&") {
      return cmd[i + 1] === "&" ? "&&" : "&";
    }
    if (ch === "$" && cmd[i + 1] === "(") {
      return "$(";
    }
  }
  return null;
}

function isBareCommandName(token: string, platform: NodeJS.Platform): boolean {
  if (!token) return false;
  if (token.includes("/") || token.includes("\\")) return false;
  if (platform === "win32") {
    if (/^[A-Za-z]:/.test(token)) return false;
    return path.win32.extname(token) === "";
  }
  return path.posix.extname(token) === "";
}

function validateCmdShimTokens(tokens: readonly string[], platform: NodeJS.Platform): void {
  if (!isWindowsCmdShim(tokens[0], platform)) return;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (WINDOWS_CMD_UNSAFE_TOKEN_RE.test(tok)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Serve command token[${i}] contains characters unsafe for Windows .cmd/.bat shim execution.`
      );
    }
  }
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

function resolveWin32ShimOnPosixHost(commandName: string, env: NodeJS.ProcessEnv): string | null {
  const pathVal = readEnvCaseInsensitive(env, "PATH");
  if (!pathVal || !pathVal.trim()) return null;

  const rawPathext = readEnvCaseInsensitive(env, "PATHEXT");
  const parsedExts = (rawPathext ?? ".com;.exe;.bat;.cmd")
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => (e.startsWith(".") ? e : `.${e}`));
  const exts = parsedExts.length > 0 ? parsedExts : [".com", ".exe", ".bat", ".cmd"];

  const pathSep = !pathVal.includes(";") && pathVal.startsWith("/") ? ":" : ";";
  const dirs = pathVal
    .split(pathSep)
    .map((d) => d.trim().replace(/^"+|"+$/g, ""))
    .filter((d) => d.length > 0 && !/^[A-Za-z]:/.test(d));

  for (const dir of dirs) {
    let dirEntriesLower: Map<string, string> | null = null;
    for (const ext of exts) {
      const variants = [
        `${commandName}${ext}`,
        `${commandName}${ext.toLowerCase()}`,
        `${commandName}${ext.toUpperCase()}`
      ];
      for (const name of variants) {
        const candidate = path.posix.join(dir, name);
        try {
          if (fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // try next variant
        }
      }
      if (dirEntriesLower === null) {
        dirEntriesLower = new Map<string, string>();
        try {
          for (const entry of fs.readdirSync(dir)) {
            const lowerEntry = entry.toLowerCase();
            if (!dirEntriesLower.has(lowerEntry)) {
              dirEntriesLower.set(lowerEntry, entry);
            }
          }
        } catch {
          // ignore unreadable dir
        }
      }
      const matchedName = dirEntriesLower.get(`${commandName}${ext}`.toLowerCase());
      if (matchedName) {
        const candidate = path.posix.join(dir, matchedName);
        try {
          if (fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // ignore stat error
        }
      }
    }
  }
  return null;
}

export function validateServeCommand(
  command: CommandSpec,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}
): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  let tokens: string[];

  if (typeof command === "string") {
    if (STRICT_CONTROL_CHARS_RE.test(command)) {
      throw new VibecodeError("CONFIG_INVALID", "Serve command must not contain control characters.");
    }
    if (!command.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "Serve command must be a non-empty string or argv array.");
    }
    const badOp = scanUnquotedShellOperators(command);
    if (badOp !== null) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `Serve command must not contain unquoted shell operator "${badOp}".`
      );
    }
    tokens = splitCommand(command);
  } else if (Array.isArray(command)) {
    if (command.length === 0) {
      throw new VibecodeError("CONFIG_INVALID", "Serve command argv array must not be empty.");
    }
    tokens = [];
    for (let i = 0; i < command.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(command, i) || typeof command[i] !== "string") {
        throw new VibecodeError("CONFIG_INVALID", `Serve command argv[${i}] must be a string.`);
      }
      const elem = command[i] as string;
      if (STRICT_CONTROL_CHARS_RE.test(elem)) {
        throw new VibecodeError("CONFIG_INVALID", `Serve command argv[${i}] must not contain control characters.`);
      }
      tokens.push(elem);
    }
  } else {
    throw new VibecodeError("CONFIG_INVALID", "Serve command must be a non-empty string or string[] argv array.");
  }

  if (tokens.length === 0 || !tokens[0].trim()) {
    throw new VibecodeError("CONFIG_INVALID", "Serve command executable must not be empty.");
  }

  if (platform === "win32" && isBareCommandName(tokens[0], platform)) {
    const resolved =
      findExecutableInPath(tokens[0], env, "win32") ??
      (process.platform !== "win32" ? resolveWin32ShimOnPosixHost(tokens[0], env) : null);
    if (resolved && isWindowsCmdShim(resolved, platform)) {
      tokens = [resolved, ...tokens.slice(1)];
    }
  }

  validateCmdShimTokens(tokens, platform);
  return tokens;
}

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const LOOPBACK_ONLY_DNS_LOOKUP = createPinnedDnsLookup({
  mode: "loopback-only",
  errorMessage: "waitOn DNS lookup resolved to a non-loopback IP address."
});

export function parseWaitOnTargetSyntax(raw: string): WaitOnTarget {
  if (typeof raw !== "string") {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target must be a non-empty string.");
  }
  if (STRICT_CONTROL_CHARS_RE.test(raw)) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target must not contain control characters.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target must not be empty.");
  }
  if (trimmed.startsWith("//") || trimmed.startsWith("\\")) {
    throw new VibecodeError("CONFIG_INVALID", "Malformed waitOn target URL.");
  }

  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx <= 0) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      'waitOn target must use an explicit "http://", "https://", or "tcp://" URL.'
    );
  }
  const afterScheme = trimmed.slice(schemeIdx + 3);
  if (!afterScheme || afterScheme.startsWith("/") || afterScheme.startsWith("\\")) {
    throw new VibecodeError("CONFIG_INVALID", "Malformed waitOn target authority.");
  }
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  if (authority.includes("\\") || authority.includes("@")) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target authority must not contain backslashes or userinfo.");
  }
  const rawAuthorityHost = (() => {
    if (authority.startsWith("[")) {
      const closeBracket = authority.indexOf("]");
      return closeBracket > 0 ? authority.slice(1, closeBracket) : authority;
    }
    const colonIdx = authority.indexOf(":");
    return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
  })();

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VibecodeError("CONFIG_INVALID", `Invalid waitOn target URL: ${redactSensitiveText(trimmed)}`);
  }

  const protocol = asciiLower(parsed.protocol);
  if (!ALLOWED_WAIT_ON_SCHEMES.has(protocol)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Unsupported waitOn scheme "${parsed.protocol}" (only http:, https:, and tcp: are allowed).`
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target must not embed userinfo credentials.");
  }
  if (!parsed.hostname) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target is missing a hostname.");
  }

  const rawHost = stripIpv6Brackets(parsed.hostname);
  if (!rawHost || rawHost.includes("%")) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target has an invalid hostname.");
  }
  if (isBlockedMetadataHostname(rawHost)) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn target points to a blocked cloud metadata hostname.");
  }

  let pollHost = rawHost;
  if (pollHost === "0.0.0.0") {
    pollHost = "127.0.0.1";
  } else if (isIpv6Unspecified(pollHost)) {
    pollHost = "::1";
  }

  if (protocol === "tcp:") {
    if (parsed.pathname !== "" || parsed.search !== "" || parsed.hash !== "") {
      throw new VibecodeError("CONFIG_INVALID", "tcp:// waitOn target must not include a path, query, or hash.");
    }
    if (isNonCanonicalNumericIpv4Host(rawAuthorityHost) || isNonCanonicalNumericIpv4Host(rawHost)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "tcp:// waitOn target must not use non-canonical numeric IPv4 encodings."
      );
    }
    if (!/^\d{1,5}$/.test(parsed.port)) {
      throw new VibecodeError("CONFIG_INVALID", "tcp:// waitOn target requires an explicit port (1..65535).");
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new VibecodeError("CONFIG_INVALID", "tcp:// waitOn port must be an integer between 1 and 65535.");
    }

    if (net.isIP(pollHost) !== 0 && !isLoopbackIp(pollHost)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "waitOn target must point to loopback (127.0.0.0/8, ::1, 0.0.0.0, or [::])."
      );
    }

    const formattedHost = pollHost.includes(":") ? `[${pollHost}]` : pollHost;
    return {
      raw: trimmed,
      normalized: `tcp://${formattedHost}:${port}`,
      kind: "tcp",
      host: pollHost,
      port
    };
  }

  // http: or https:
  if (isNonCanonicalNumericIpv4Host(rawAuthorityHost) || isNonCanonicalNumericIpv4Host(rawHost)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      "waitOn target must not use non-canonical numeric IPv4 encodings."
    );
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : (protocol === "https:" ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new VibecodeError("CONFIG_INVALID", "waitOn HTTP(S) port must be between 1 and 65535.");
  }
  if (net.isIP(pollHost) !== 0 && !isLoopbackIp(pollHost)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      "waitOn target must point to loopback (127.0.0.0/8, ::1, 0.0.0.0, or [::])."
    );
  }

  if (pollHost !== rawHost) {
    parsed.hostname = pollHost.includes(":") ? `[${pollHost}]` : pollHost;
  }

  return {
    raw: trimmed,
    normalized: parsed.toString(),
    kind: "http",
    host: pollHost,
    port,
    url: parsed
  };
}

export async function validateWaitOnTarget(raw: string): Promise<WaitOnTarget> {
  const target = parseWaitOnTargetSyntax(raw);

  if (net.isIP(target.host) !== 0) {
    if (!isLoopbackIp(target.host)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "waitOn target must resolve strictly to a loopback IP address."
      );
    }
    return target;
  }

  let records: dns.LookupAddress[];
  try {
    records = await dns.promises.lookup(target.host, { all: true });
  } catch (err: unknown) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Failed to resolve waitOn host "${target.host}": ${errorMessage(err)}`
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new VibecodeError("CONFIG_INVALID", `waitOn host "${target.host}" did not resolve to any IP address.`);
  }
  for (const record of records) {
    if (!record || typeof record.address !== "string" || !isLoopbackIp(record.address)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `waitOn host "${target.host}" resolved to a non-loopback IP address; only loopback targets are allowed.`
      );
    }
  }

  return target;
}

export function normalizeServeTimeoutMs(value: unknown): number {
  if (value === undefined) return DEFAULT_SERVE_TIMEOUT_MS;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < MIN_SERVE_TIMEOUT_MS ||
    value > MAX_SERVE_TIMEOUT_MS
  ) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Serve timeout must be a finite number between ${MIN_SERVE_TIMEOUT_MS} and ${MAX_SERVE_TIMEOUT_MS} ms.`
    );
  }
  return Math.floor(value);
}

function validateServeEnv(env: unknown): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  if (!isPlainObjectSafe(env)) {
    throw new VibecodeError("CONFIG_INVALID", "Serve env must be a plain object mapping keys to strings.");
  }
  const out: Record<string, string> = {};
  for (const key of Object.keys(env)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Serve env contains forbidden key "${key}".`);
    }
    if (key.toUpperCase() === "VIBECODE_VAULT_DIR") {
      throw new VibecodeError("CONFIG_INVALID", "Serve env must not override VIBECODE_VAULT_DIR.");
    }
    const desc = Object.getOwnPropertyDescriptor(env, key);
    if (!desc || !("value" in desc) || typeof desc.value !== "string") {
      throw new VibecodeError("CONFIG_INVALID", `Serve env "${key}" must be a plain string value.`);
    }
    if (desc.value.includes("\0")) {
      throw new VibecodeError("CONFIG_INVALID", `Serve env "${key}" must not contain NUL bytes.`);
    }
    out[key] = desc.value;
  }
  return out;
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

function probeTcpTarget(
  target: WaitOnTarget,
  probeTimeoutMs: number,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const socket = net.createConnection({
      host: target.host,
      port: target.port,
      lookup: LOOPBACK_ONLY_DNS_LOOKUP
    });

    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        socket.destroy();
      } catch {
        // ignore destroy error
      }
      resolve(ok);
    };

    const onAbort = (): void => done(false);
    signal.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => done(false), probeTimeoutMs);
    timer.unref?.();

    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function probeHttpTarget(
  target: WaitOnTarget,
  probeTimeoutMs: number,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted || !target.url) return Promise.resolve(false);
  const url = target.url;
  const transport = url.protocol === "https:" ? https : http;
  const reqPath = `${url.pathname || "/"}${url.search}`;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let req: http.ClientRequest | null = null;

    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!ok && req) {
        try {
          req.destroy();
        } catch {
          // ignore destroy error
        }
      }
      resolve(ok);
    };

    const onAbort = (): void => done(false);
    signal.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => done(false), probeTimeoutMs);
    timer.unref?.();

    try {
      req = transport.request({
        hostname: target.host,
        port: target.port,
        path: reqPath,
        method: "GET",
        agent: false,
        headers: {
          Host: url.host,
          Connection: "close",
          "User-Agent": "vibecode-serve-probe"
        },
        lookup: LOOPBACK_ONLY_DNS_LOOKUP
      });
    } catch {
      done(false);
      return;
    }

    req.once("response", (res) => {
      const status = res.statusCode ?? 0;
      res.on("error", () => {});
      res.resume();
      done(status > 0 && status < 500);
    });
    req.once("error", () => done(false));
    req.end();
  });
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function formatTailExcerpt(stdout: string, stderr: string): string {
  const errTail = stderr.trim();
  const outTail = stdout.trim();
  const parts: string[] = [];
  if (errTail) parts.push(`stderr: ${errTail.slice(-1024)}`);
  if (outTail) parts.push(`stdout: ${outTail.slice(-1024)}`);
  return parts.length > 0 ? ` (${parts.join(" | ")})` : "";
}

export async function startManagedServe(options: ManagedServeOptions): Promise<ManagedServeHandle> {
  if (!isPlainObjectSafe(options)) {
    throw new VibecodeError("CONFIG_INVALID", "Managed serve options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (isForbiddenObjectKey(key)) {
      throw new VibecodeError("CONFIG_INVALID", `Managed serve options contain forbidden key "${key}".`);
    }
  }

  const validatedTokens = validateServeCommand(options.command);
  const timeoutMs = normalizeServeTimeoutMs(options.timeoutMs);

  let pollIntervalMs = DEFAULT_SERVE_POLL_INTERVAL_MS;
  if (options.pollIntervalMs !== undefined) {
    if (
      typeof options.pollIntervalMs !== "number" ||
      !Number.isFinite(options.pollIntervalMs) ||
      options.pollIntervalMs <= 0
    ) {
      throw new VibecodeError("CONFIG_INVALID", "Serve pollIntervalMs must be a positive finite number.");
    }
    pollIntervalMs = Math.max(10, Math.min(5000, Math.floor(options.pollIntervalMs)));
  }

  let resolvedCwd: string | undefined;
  if (options.cwd !== undefined) {
    if (typeof options.cwd !== "string" || STRICT_CONTROL_CHARS_RE.test(options.cwd) || !options.cwd.trim()) {
      throw new VibecodeError("CONFIG_INVALID", "Serve cwd must be a non-empty valid directory path.");
    }
    resolvedCwd = path.resolve(options.cwd);
    if (isInsideVaultDirectory(resolvedCwd)) {
      throw new VibecodeError("CONFIG_INVALID", "Serve cwd must not point inside a holdout vault directory.");
    }
  }

  const extraEnv = validateServeEnv(options.env);
  const vars = options.vars !== undefined ? validateRuntimeVarsObject(options.vars) : undefined;
  const waitOnTarget = options.waitOn !== undefined ? await validateWaitOnTarget(options.waitOn) : undefined;

  const sandboxTokens = resolveCommandForSandbox(validatedTokens, resolvedCwd);
  validateCmdShimTokens(sandboxTokens, process.platform);

  const redactedCommand = redactText(formatCommandSpecForDisplay(options.command), vars);
  const redactedWaitOn = waitOnTarget ? redactText(waitOnTarget.normalized, vars) : undefined;

  const [targetExe, ...args] = sandboxTokens;
  const winCmd = isWindowsCmdShim(targetExe);
  const mergedEnv: NodeJS.ProcessEnv = extraEnv ? { ...process.env, ...extraEnv } : process.env;

  let child: ChildProcess;
  try {
    if (winCmd) {
      const spec = buildWindowsCmdSpawn(targetExe, args);
      child = spawn(spec.command, spec.args, {
        cwd: resolvedCwd,
        env: mergedEnv,
        shell: false,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        windowsHide: true,
        detached: false,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } else {
      child = spawn(targetExe, args, {
        cwd: resolvedCwd,
        env: mergedEnv,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });
    }
  } catch (err: unknown) {
    throw new VibecodeError(
      "SERVE_EXITED",
      `Managed serve command failed to start (${redactedCommand}): ${redactText(errorMessage(err), vars)}`,
      { details: { command: redactedCommand, ...(redactedWaitOn ? { waitOn: redactedWaitOn } : {}) } }
    );
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  let spawned = false;
  let exited = false;
  let closed = false;
  let stopping = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnErr: Error | null = null;

  const readyAbort = new AbortController();
  let resolveSpawn!: () => void;
  const spawnPromise = new Promise<void>((resolve) => {
    resolveSpawn = resolve;
  });
  let resolveClose!: () => void;
  const closePromise = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  // Attach stream and lifecycle listeners synchronously right after spawn().
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdoutBytes = appendBoundedTail(stdoutChunks, stdoutBytes, chunk, MAX_SERVE_OUTPUT_TAIL_BYTES);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBytes = appendBoundedTail(stderrChunks, stderrBytes, chunk, MAX_SERVE_OUTPUT_TAIL_BYTES);
  });

  child.on("spawn", () => {
    spawned = true;
    resolveSpawn();
  });

  child.on("error", (err: Error) => {
    spawnErr = err;
    exited = true;
    readyAbort.abort();
    resolveSpawn();
    if (!closed) {
      closed = true;
      resolveClose();
    }
  });

  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    exitCode = code;
    exitSignal = signal;
    exited = true;
    readyAbort.abort();
    resolveSpawn();
  });

  child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitCode === null && code !== null) exitCode = code;
    if (exitSignal === null && signal !== null) exitSignal = signal;
    exited = true;
    closed = true;
    readyAbort.abort();
    resolveSpawn();
    resolveClose();
  });

  const getOutputTail = (): { stdout: string; stderr: string } => ({
    stdout: redactText(Buffer.concat(stdoutChunks).toString("utf8"), vars),
    stderr: redactText(Buffer.concat(stderrChunks).toString("utf8"), vars)
  });

  let stopPromise: Promise<void> | null = null;
  const onProcessSignal = (): void => {
    void stop();
  };
  process.on("SIGINT", onProcessSignal);
  process.on("SIGTERM", onProcessSignal);

  const removeSignalHandlers = (): void => {
    process.removeListener("SIGINT", onProcessSignal);
    process.removeListener("SIGTERM", onProcessSignal);
  };

  const destroyStreams = (): void => {
    try {
      child.stdout?.destroy();
    } catch {
      // ignore stream destroy error
    }
    try {
      child.stderr?.destroy();
    } catch {
      // ignore stream destroy error
    }
  };

  const waitCloseBounded = async (ms: number): Promise<boolean> => {
    if (closed) return true;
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
    return closed;
  };

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    readyAbort.abort();
    removeSignalHandlers();

    stopPromise = (async () => {
      try {
        if (!closed) {
          const pid = child.pid;
          if (pid !== undefined) {
            if (process.platform === "win32") {
              try {
                spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
                  windowsHide: true,
                  timeout: 5000,
                  stdio: "ignore"
                });
              } catch {
                // Fallback to direct child kill below.
              }
              if (!exited) {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // Ignore if already exited.
                }
              }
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
                  // Ignore if already exited.
                }
              }
              if (sentTerm) {
                await waitCloseBounded(POSIX_SIGTERM_GRACE_MS);
              }
              if (!closed) {
                try {
                  process.kill(-pid, "SIGKILL");
                } catch {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // Ignore if already exited.
                  }
                }
              }
            }
          } else {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already exited.
            }
          }
          await waitCloseBounded(STOP_CLOSE_TIMEOUT_MS);
        }
      } finally {
        destroyStreams();
        try {
          child.unref?.();
        } catch {
          // ignore unref error
        }
      }
    })();

    return stopPromise;
  };

  const buildExitedError = (): VibecodeError => {
    const tail = getOutputTail();
    const reason = spawnErr
      ? `error: ${redactText(spawnErr.message, vars)}`
      : exitSignal
        ? `signal ${exitSignal}`
        : `exit code ${exitCode ?? "unknown"}`;
    const targetDesc = redactedWaitOn ? ` before ${redactedWaitOn} became ready` : "";
    return new VibecodeError(
      "SERVE_EXITED",
      `Managed serve command exited (${reason})${targetDesc}: ${redactedCommand}${formatTailExcerpt(tail.stdout, tail.stderr)}`,
      {
        details: {
          command: redactedCommand,
          ...(redactedWaitOn ? { waitOn: redactedWaitOn } : {}),
          exitCode,
          signal: exitSignal,
          stdout: tail.stdout,
          stderr: tail.stderr
        }
      }
    );
  };

  const startedAt = Date.now();

  if (!waitOnTarget) {
    const stabilityMs = Math.min(DEFAULT_STABILITY_WINDOW_MS, timeoutMs);
    await Promise.race([
      (async () => {
        await spawnPromise;
        if (!exited && !spawnErr && !stopping) {
          await sleepWithAbort(stabilityMs, readyAbort.signal);
        }
      })(),
      new Promise<void>((resolve) => {
        if (exited || spawnErr || stopping) {
          resolve();
          return;
        }
        readyAbort.signal.addEventListener("abort", () => resolve(), { once: true });
      })
    ]);

    if (spawnErr || exited || stopping || !spawned) {
      await stop();
      throw buildExitedError();
    }

    return {
      pid: child.pid,
      command: redactedCommand,
      readyDurationMs: Date.now() - startedAt,
      getOutputTail,
      stop
    };
  }

  const deadline = startedAt + timeoutMs;
  while (true) {
    if (spawnErr || exited || stopping) {
      await stop();
      throw buildExitedError();
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await stop();
      const tail = getOutputTail();
      throw new VibecodeError(
        "SERVE_TIMEOUT",
        `Managed serve timed out after ${timeoutMs}ms waiting for ${redactedWaitOn}: ${redactedCommand}${formatTailExcerpt(tail.stdout, tail.stderr)}`,
        {
          details: {
            command: redactedCommand,
            waitOn: redactedWaitOn,
            timeoutMs,
            stdout: tail.stdout,
            stderr: tail.stderr
          }
        }
      );
    }

    const probeTimeoutMs = Math.max(25, Math.min(MAX_PROBE_TIMEOUT_MS, remaining));
    const ready =
      waitOnTarget.kind === "tcp"
        ? await probeTcpTarget(waitOnTarget, probeTimeoutMs, readyAbort.signal)
        : await probeHttpTarget(waitOnTarget, probeTimeoutMs, readyAbort.signal);

    if (spawnErr || exited || stopping) {
      await stop();
      throw buildExitedError();
    }

    if (ready) {
      return {
        pid: child.pid,
        command: redactedCommand,
        waitOn: redactedWaitOn,
        readyDurationMs: Date.now() - startedAt,
        getOutputTail,
        stop
      };
    }

    const afterProbeRemaining = deadline - Date.now();
    if (afterProbeRemaining > 0) {
      await sleepWithAbort(Math.min(pollIntervalMs, afterProbeRemaining), readyAbort.signal);
    }
  }
}

export async function withManagedServe<T>(
  options: ManagedServeOptions,
  fn: (handle: ManagedServeHandle) => Promise<T>
): Promise<T> {
  const handle = await startManagedServe(options);
  try {
    return await fn(handle);
  } finally {
    await handle.stop();
  }
}
