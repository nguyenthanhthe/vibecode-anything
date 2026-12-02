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

function isCmdShim(target: string): boolean {
  return /\.(cmd|bat)$/i.test(target);
}

/**
 * Safe command execution wrapper.
 * Spawns directly (shell: false) by default to preserve exact arg boundaries
 * and prevent injection; on Windows, falls back to shell: true only for
 * .cmd/.bat shims or explicit shell: true.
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
  const useShell = shell || (process.platform === "win32" && isCmdShim(target));

  const spawnOpts: SpawnSyncOptionsWithStringEncoding = {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    shell: useShell,
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 10 * 1024 * 1024
  };

  if (stdin !== undefined && stdin !== null) {
    spawnOpts.input = String(stdin);
  }

  let res: SpawnSyncReturns<string>;
  try {
    res = spawnSync(target, args.map(String), spawnOpts);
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
