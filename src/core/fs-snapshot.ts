import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { diffLines } from "./diff.js";
import { spawnBoundedCommand } from "./exec.js";
import type { CommandExecOptions, CommandExecResult, DiffLinesResult, FsEffectEntry } from "./types.js";

export const DETERMINISTIC_CLI_ENV: Readonly<Record<string, string>> = {
  TZ: "UTC",
  LC_ALL: "C",
  PYTHONUTF8: "1",
  PYTHONIOENCODING: "utf-8"
};

export const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
export const MAX_SNAPSHOT_PREVIEW_CHARS = 4096;
export const IGNORED_DIRS = new Set<string>([".git", "node_modules"]);

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface FsSnapshotFile {
  size: number;
  sha256?: string;
  normalizedSha256?: string;
  normalizedSize?: number;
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
            const text = buf.toString("utf8");
            const lfText = text.replace(/\r\n/g, "\n");
            record.normalizedSha256 = crypto.createHash("sha256").update(lfText, "utf8").digest("hex");
            record.normalizedSize = Buffer.byteLength(lfText, "utf8");
            record.preview = text.slice(0, MAX_SNAPSHOT_PREVIEW_CHARS);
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
        ...(next.normalizedSha256 ? { normalizedSha256: next.normalizedSha256 } : {}),
        ...(next.normalizedSize !== undefined ? { normalizedSize: next.normalizedSize } : {}),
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
        ...(next.normalizedSha256 ? { normalizedSha256: next.normalizedSha256 } : {}),
        ...(next.normalizedSize !== undefined ? { normalizedSize: next.normalizedSize } : {}),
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
  actual: readonly FsEffectEntry[],
  options: { normalizeCrlf?: boolean } = {}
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

    const canNormText =
      options.normalizeCrlf === true &&
      exp.normalizedSha256 !== undefined &&
      act.normalizedSha256 !== undefined;
    const shaMismatch = canNormText
      ? exp.normalizedSha256 !== act.normalizedSha256
      : exp.sha256 !== undefined && act.sha256 !== exp.sha256;
    const sizeMismatch = canNormText
      ? exp.normalizedSize !== undefined && act.normalizedSize !== undefined && exp.normalizedSize !== act.normalizedSize
      : exp.size !== undefined && act.size !== exp.size;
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

/**
 * Execute a CLI command with deterministic stdio handling, bounded output buffering,
 * and full process-tree termination on timeout.
 */
export async function runSandboxedCommand(
  target: string,
  args: readonly (string | number | boolean)[] = [],
  options: CommandExecOptions = {}
): Promise<CommandExecResult> {
  return spawnBoundedCommand(target, args, { ...options, maxBufferBytes: MAX_BUFFER_BYTES });
}
