import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { diffLines } from "./diff.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim } from "./exec.js";
import type { CommandExecOptions, CommandExecResult, DiffLinesResult, FsEffectEntry } from "./types.js";

export const DETERMINISTIC_CLI_ENV: Readonly<Record<string, string>> = {
  TZ: "UTC",
  LC_ALL: "C"
};

export const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
export const MAX_SNAPSHOT_PREVIEW_CHARS = 4096;
export const IGNORED_DIRS = new Set<string>([".git", "node_modules"]);

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface FsSnapshotFile {
  size: number;
  sha256?: string;
  preview?: string;
}

export type FsSnapshot = Map<string, FsSnapshotFile>;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeEffectPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Recursively snapshot regular files under rootDir, keyed by sorted POSIX relative paths.
 */
export function takeFsSnapshot(rootDir: string): FsSnapshot {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return new Map();
  }

  const collected: Array<[string, FsSnapshotFile]> = [];

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;

      const fullPath = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      const rel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      const record: FsSnapshotFile = { size: stat.size };

      if (stat.size <= MAX_SNAPSHOT_FILE_BYTES) {
        try {
          const buf = fs.readFileSync(fullPath);
          record.sha256 = crypto.createHash("sha256").update(buf).digest("hex");
          if (!buf.includes(0)) {
            record.preview = buf.toString("utf8").slice(0, MAX_SNAPSHOT_PREVIEW_CHARS);
          }
        } catch {
          // Leave hash/preview unset if file became unreadable mid-walk.
        }
      }

      collected.push([rel, record]);
    }
  };

  walk(rootDir);
  collected.sort((a, b) => compareStrings(a[0], b[0]));
  return new Map(collected);
}

/**
 * Compute sorted filesystem side effects between two directory snapshots.
 */
export function diffFsSnapshots(before: FsSnapshot, after: FsSnapshot): FsEffectEntry[] {
  const allPaths = Array.from(new Set([...before.keys(), ...after.keys()])).sort(compareStrings);
  const effects: FsEffectEntry[] = [];

  for (const rel of allPaths) {
    const prev = before.get(rel);
    const next = after.get(rel);

    if (!prev && next) {
      effects.push({
        path: rel,
        status: "created",
        ...(next.sha256 ? { sha256: next.sha256 } : {}),
        size: next.size,
        ...(next.preview !== undefined ? { preview: next.preview } : {})
      });
    } else if (prev && !next) {
      effects.push({ path: rel, status: "deleted" });
    } else if (prev && next && (prev.size !== next.size || prev.sha256 !== next.sha256)) {
      effects.push({
        path: rel,
        status: "modified",
        ...(next.sha256 ? { sha256: next.sha256 } : {}),
        size: next.size,
        ...(next.preview !== undefined ? { preview: next.preview } : {})
      });
    }
  }

  return effects;
}

/**
 * Verify actual filesystem side effects against expected effects from a contract invariant.
 */
export function verifyFsEffects(
  expected: readonly FsEffectEntry[],
  actual: readonly FsEffectEntry[]
): { failures: string[]; diffs: Array<Record<string, unknown>> } {
  const expectedMap = new Map<string, FsEffectEntry>();
  for (const entry of expected) {
    expectedMap.set(normalizeEffectPath(entry.path), entry);
  }

  const actualMap = new Map<string, FsEffectEntry>();
  for (const entry of actual) {
    actualMap.set(normalizeEffectPath(entry.path), entry);
  }

  const allPaths = Array.from(new Set([...expectedMap.keys(), ...actualMap.keys()])).sort(compareStrings);
  const failures: string[] = [];
  const diffs: Array<Record<string, unknown>> = [];

  for (const rel of allPaths) {
    const exp = expectedMap.get(rel);
    const act = actualMap.get(rel);

    if (exp && !act) {
      failures.push(`fsEffect ${rel}: expected ${exp.status}, got none`);
      diffs.push({ path: rel, kind: "missing", expected: exp, actual: null });
      continue;
    }

    if (!exp && act) {
      failures.push(`fsEffect ${rel}: unexpected ${act.status}`);
      diffs.push({ path: rel, kind: "unexpected", expected: null, actual: act });
      continue;
    }

    if (!exp || !act) continue;

    if (exp.status !== act.status) {
      failures.push(`fsEffect ${rel}: expected status ${exp.status}, got ${act.status}`);
      diffs.push({ path: rel, kind: "status", expected: exp.status, actual: act.status });
      continue;
    }

    if (exp.status === "deleted") {
      continue;
    }

    const shaMismatch = exp.sha256 !== undefined && act.sha256 !== exp.sha256;
    const sizeMismatch = exp.size !== undefined && act.size !== exp.size;
    let lineDiff: DiffLinesResult | undefined;

    if (exp.preview !== undefined && act.preview !== undefined) {
      lineDiff = diffLines(exp.preview, act.preview, { context: 2, maxLines: 40 });
    }

    if (shaMismatch) {
      failures.push(
        `fsEffect ${rel}: sha256 mismatch (expected ${exp.sha256!.slice(0, 12)}, got ${act.sha256 ? act.sha256.slice(0, 12) : "none"})`
      );
    }
    if (sizeMismatch) {
      failures.push(`fsEffect ${rel}: size mismatch (expected ${exp.size}, got ${act.size ?? "unknown"})`);
    }
    if (lineDiff && !lineDiff.identical && !shaMismatch) {
      failures.push(`fsEffect ${rel}: preview content mismatch (${lineDiff.added} added, ${lineDiff.removed} removed)`);
    }

    if (shaMismatch || sizeMismatch || (lineDiff && !lineDiff.identical)) {
      const entryDiff: Record<string, unknown> = {
        path: rel,
        kind: shaMismatch || (lineDiff && !lineDiff.identical) ? "content" : "size"
      };
      if (shaMismatch) {
        entryDiff.expectedSha256 = exp.sha256;
        entryDiff.actualSha256 = act.sha256;
      }
      if (sizeMismatch) {
        entryDiff.expectedSize = exp.size;
        entryDiff.actualSize = act.size;
      }
      if (lineDiff && !lineDiff.identical) {
        entryDiff.unified = lineDiff.unified;
        entryDiff.diff = lineDiff;
      }
      diffs.push(entryDiff);
    }
  }

  return { failures, diffs };
}

/**
 * Resolve relative executable and script/fixture path tokens against workspaceCwd
 * before running the command inside an isolated temp directory.
 */
export function resolveCommandForSandbox(tokens: readonly string[], workspaceCwd?: string): string[] {
  const baseCwd = workspaceCwd || process.cwd();
  return tokens.map((tok, idx) => {
    if (!tok || path.isAbsolute(tok)) return tok;
    if (idx === 0) {
      if (tok.startsWith(".") || tok.includes("/") || tok.includes("\\")) {
        const candidate = path.resolve(baseCwd, tok);
        if (fs.existsSync(candidate)) return candidate;
      }
      return tok;
    }
    if (!tok.startsWith("-")) {
      const candidate = path.resolve(baseCwd, tok);
      if (fs.existsSync(candidate)) return candidate;
    }
    return tok;
  });
}

function appendBoundedChunk(chunks: Buffer[], currentBytes: number, chunk: Buffer | string): number {
  if (currentBytes >= MAX_BUFFER_BYTES) return currentBytes;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const remaining = MAX_BUFFER_BYTES - currentBytes;
  if (buf.length <= remaining) {
    chunks.push(buf);
    return currentBytes + buf.length;
  }
  chunks.push(buf.subarray(0, remaining));
  return MAX_BUFFER_BYTES;
}

function killProcessTree(child: ChildProcess): void {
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
 * Execute a CLI command with deterministic stdio handling, bounded output buffering,
 * and full process-tree termination on timeout.
 */
export async function runSandboxedCommand(
  target: string,
  args: readonly (string | number | boolean)[] = [],
  options: CommandExecOptions = {}
): Promise<CommandExecResult> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const strArgs = args.map(String);
  const useShell = Boolean(options.shell);
  const winCmd = !useShell && isWindowsCmdShim(target);
  const env = options.env ? { ...process.env, ...options.env } : process.env;
  const started = Date.now();

  let child: ChildProcess;
  try {
    if (winCmd) {
      const spec = buildWindowsCmdSpawn(target, strArgs);
      child = spawn(spec.command, spec.args, {
        cwd: options.cwd,
        env,
        shell: false,
        windowsVerbatimArguments: true,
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

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBytes = appendBoundedChunk(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBytes = appendBoundedChunk(stderrChunks, stderrBytes, chunk);
    });

    // Absorb EPIPE when child closes stdin early; close immediately when no stdin is provided.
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
