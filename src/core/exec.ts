import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import type { CommandExecOptions, CommandExecResult } from "./types.js";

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
  return args;
}

export function isWindowsCmdShim(target: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(target);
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
