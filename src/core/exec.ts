import fs from "node:fs";
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns
} from "node:child_process";
import { VibecodeError } from "./errors.js";
import type { CommandExecOptions, CommandExecResult } from "./types.js";

const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface SpawnBoundedCommandOptions extends CommandExecOptions {
  maxBufferBytes?: number;
  flattenWindowsCmdNewlines?: boolean;
}

/**
 * Cross-platform quote-aware command tokenizer.
 * Handles "double quotes", 'single quotes', and Windows paths with spaces.
 * Does NOT invoke a shell.
 */
export function splitCommand(cmdString: unknown): string[] {
  const s = String(cmdString ?? "");
  const args: string[] = [];
  let cur = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === "\\" && i + 1 < s.length && s[i + 1] === '"') { cur += '"'; i++; }
      else cur += ch;
    } else {
      if (ch === "'") { inSingle = true; hasToken = true; }
      else if (ch === '"') { inDouble = true; hasToken = true; }
      else if (/\s/.test(ch)) {
        if (hasToken) { args.push(cur); cur = ""; hasToken = false; }
      } else {
        cur += ch;
        hasToken = true;
      }
    }
  }
  if (hasToken) args.push(cur);
  // On Windows, recover unquoted drive-letter executable paths containing spaces (e.g. C:\Program Files\nodejs\node.exe script.mjs).
  if (process.platform === "win32" && args.length >= 2 && /^[A-Za-z]:\\/.test(args[0]) && !fs.existsSync(args[0])) {
    for (let end = args.length; end >= 2; end--) {
      const candidate = args.slice(0, end).join(" ");
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return [candidate, ...args.slice(end)];
        }
      } catch {
        // ignore invalid path chars
      }
    }
  }
  return args;
}

export const WINDOWS_CMD_UNSAFE_TOKEN_RE = /[\r\n%!&|<>^]/;

export function isWindowsCmdShim(target: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(target);
}

export function validateWindowsCmdShimTokens(
  tokens: readonly string[],
  label = "Command",
  platform: NodeJS.Platform = process.platform
): void {
  if (tokens.length === 0 || !isWindowsCmdShim(tokens[0], platform)) return;
  for (let i = 0; i < tokens.length; i++) {
    if (WINDOWS_CMD_UNSAFE_TOKEN_RE.test(tokens[i])) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        `${label} command token[${i}] contains characters unsafe for Windows .cmd/.bat shim execution.`
      );
    }
  }
}

export function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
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

export function appendBoundedTail(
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

export async function waitCloseBounded(
  closePromise: Promise<void>,
  isClosed: () => boolean,
  ms: number
): Promise<boolean> {
  if (isClosed()) return true;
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
  return isClosed();
}

export function quoteWindowsCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^(),;=%!]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export interface WindowsCmdSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments: true;
}

/**
 * Build a shell-free cmd.exe invocation for Windows .cmd/.bat shims so Node 24+
 * does not emit [DEP0190] (passing args with shell: true).
 */
export function buildWindowsCmdSpawn(
  target: string,
  args: readonly string[],
  comSpec: string = process.env.ComSpec || "cmd.exe"
): WindowsCmdSpawnSpec {
  const cmdLine = [quoteWindowsCmdArg(target), ...args.map(quoteWindowsCmdArg)].join(" ");
  return {
    command: comSpec,
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    windowsVerbatimArguments: true
  };
}

/**
 * Safe command execution wrapper.
 * Spawns directly (shell: false) by default to preserve exact arg boundaries
 * and prevent injection; on Windows, invokes .cmd/.bat shims via cmd.exe /d /s /c
 * with windowsVerbatimArguments: true to avoid Node 24+ [DEP0190] warnings.
 */
export function runCommand(
  target: string,
  args: readonly (string | number | boolean)[] = [],
  options: CommandExecOptions = {}
): CommandExecResult {
  const {
    stdin,
    env,
    cwd,
    timeoutMs = 10000,
    shell = false
  } = options;

  const started = Date.now();
  const strArgs = args.map(String);
  const winCmd = !shell && isWindowsCmdShim(target);

  const spawnOpts: SpawnSyncOptionsWithStringEncoding = {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    shell,
    windowsHide: true,
    ...(winCmd ? { windowsVerbatimArguments: true } : {}),
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 10 * 1024 * 1024
  };

  if (stdin !== undefined && stdin !== null) {
    spawnOpts.input = String(stdin);
  }

  let res: SpawnSyncReturns<string>;
  try {
    if (winCmd) {
      const spec = buildWindowsCmdSpawn(target, strArgs);
      res = spawnSync(spec.command, spec.args, spawnOpts);
    } else {
      res = spawnSync(target, strArgs, spawnOpts);
    }
  } catch (err: unknown) {
    const errObj = err instanceof Error ? err : new Error(String(err));
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: errObj.message,
      timedOut: false,
      durationMs: Date.now() - started,
      error: errObj
    };
  }

  const errno = res.error as NodeJS.ErrnoException | undefined;
  const timedOut = errno?.code === "ETIMEDOUT" || (res.signal === "SIGTERM" && Date.now() - started >= timeoutMs - 10);
  return {
    exitCode: res.status,
    signal: res.signal || null,
    stdout: res.stdout == null ? "" : String(res.stdout),
    stderr: res.stderr == null ? "" : String(res.stderr),
    timedOut: Boolean(timedOut),
    durationMs: Date.now() - started,
    error: res.error || null
  };
}

function appendBoundedChunk(chunks: Buffer[], currentBytes: number, chunk: Buffer | string, maxBytes: number): number {
  if (currentBytes >= maxBytes) return currentBytes;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const remaining = maxBytes - currentBytes;
  if (buf.length <= remaining) {
    chunks.push(buf);
    return currentBytes + buf.length;
  }
  chunks.push(buf.subarray(0, remaining));
  return maxBytes;
}

/** Terminates a spawned child and its process group/tree across POSIX and Windows. */
export function killProcessTree(child: ChildProcess): void {
  if (child.pid) {
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 5000,
          stdio: "ignore"
        });
      } catch {
        // Fallback to direct child kill below.
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
      return;
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore if already exited.
  }
}

/**
 * Executes an async command with deterministic stdio handling, bounded output buffering,
 * and full process-tree termination on timeout.
 */
export async function spawnBoundedCommand(
  target: string,
  args: readonly (string | number | boolean)[] = [],
  options: SpawnBoundedCommandOptions = {}
): Promise<CommandExecResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBufferBytes =
    typeof options.maxBufferBytes === "number" && Number.isFinite(options.maxBufferBytes) && options.maxBufferBytes >= 0
      ? Math.floor(options.maxBufferBytes)
      : DEFAULT_MAX_BUFFER_BYTES;
  const strArgs = args.map(String);
  const useShell = Boolean(options.shell);
  const winCmd = !useShell && isWindowsCmdShim(target);
  const env = options.env ? { ...process.env, ...options.env } : process.env;
  const started = Date.now();

  let child: ChildProcess;
  try {
    if (winCmd) {
      const winArgs = options.flattenWindowsCmdNewlines
        ? strArgs.map((arg) => arg.replace(/[\r\n]+/g, " "))
        : strArgs;
      const spec = buildWindowsCmdSpawn(target, winArgs);
      child = spawn(spec.command, spec.args, {
        cwd: options.cwd,
        env,
        shell: false,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        windowsHide: true,
        detached: false,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } else {
      child = spawn(target, strArgs, {
        cwd: options.cwd,
        env,
        shell: useShell,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"]
      });
    }
  } catch (err: unknown) {
    const errObj = err instanceof Error ? err : new Error(String(err));
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: errObj.message,
      timedOut: false,
      durationMs: Date.now() - started,
      error: errObj
    };
  }

  return new Promise<CommandExecResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let spawnErr: Error | null = null;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let postKillTimer: NodeJS.Timeout | null = null;

    const finish = (code: number | null, signal: NodeJS.Signals | null, err: Error | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      if (timedOut) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolve({
        exitCode: timedOut ? null : code,
        signal: signal || (timedOut ? "SIGKILL" : null),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - started,
        error: err
      });
    };

    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBytes = appendBoundedChunk(stdoutChunks, stdoutBytes, chunk, maxBufferBytes);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBytes = appendBoundedChunk(stderrChunks, stderrBytes, chunk, maxBufferBytes);
    });

    child.stdin?.on("error", () => {});
    if (options.stdin !== undefined && options.stdin !== null) {
      child.stdin?.end(String(options.stdin));
    } else {
      child.stdin?.end();
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(child);
        postKillTimer = setTimeout(() => {
          finish(null, "SIGKILL", spawnErr);
        }, 500);
        postKillTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.on("error", (err: Error) => {
      spawnErr = err;
      finish(null, null, err);
    });

    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      exitCode = code;
      exitSignal = signal;
      if (timedOut && !settled) {
        if (postKillTimer) clearTimeout(postKillTimer);
        postKillTimer = setTimeout(() => {
          finish(null, signal ?? "SIGKILL", spawnErr);
        }, 150);
        postKillTimer.unref?.();
      }
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish(code ?? exitCode, signal ?? exitSignal, spawnErr);
    });
  });
}
