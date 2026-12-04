import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage, errorCode } from "./errors.js";
import { readContract, writeContract, writeLastReport, resolveWorkspace } from "./store.js";
import { verifyContract as defaultVerifyContract } from "../oracles/index.js";
import { resolveSliceInvariants, updateSliceProgress, summarizeSlices } from "./slices.js";
import type {
  ContractV02,
  InvariantStatus,
  OracleContext,
  ParityReport,
  SliceSummary,
  VerifyDeps
} from "./types.js";

const DEFAULT_IGNORE = [".git", ".vibecode", "node_modules"];

export interface WatchFsWatcher {
  close(): void;
}

export type WatchRunReason = "initial" | "change" | "manual";

export interface WatchRunEvent {
  runIndex: number;
  reason: WatchRunReason;
  changedFiles: string[];
  timestamp: string;
  durationMs: number;
  report: ParityReport;
  slices?: SliceSummary;
  newlyFixed: string[];
  newlyBroken: string[];
}

export interface WatchOptions {
  target: string;
  cwd?: string;
  watchPaths?: string[];
  debounceMs?: number;
  strict?: boolean;
  sliceIds?: string[];
  invariantIds?: string[];
  ignore?: string[];
  maxRuns?: number;
  runOnStart?: boolean;
  updateSlices?: boolean;
  onRun?: (event: WatchRunEvent) => void;
  onError?: (error: unknown) => void;
  signal?: AbortSignal;
}

export interface WatchDeps {
  verifyContract?: (contract: ContractV02, ctx: OracleContext, deps?: VerifyDeps) => Promise<ParityReport>;
  readContract?: (cwd?: string) => ContractV02;
  writeContract?: (contract: unknown, cwd?: string, options?: { force?: boolean; preserveHoldouts?: boolean }) => string;
  writeLastReport?: (report: ParityReport, cwd?: string) => string;
  fsWatch?: (
    filename: string,
    options: { recursive: boolean },
    listener: (eventType: string, filename: string | Buffer | null) => void
  ) => WatchFsWatcher;
}

export interface WatchHandle {
  close(): Promise<void>;
  trigger(changedFiles?: string[]): void;
  done: Promise<void>;
  runCount(): number;
}

function normalizedSegments(filePath: string, rootDir: string): string[] {
  const normalized = filePath.replace(/\\/g, "/");
  const rel = path.relative(rootDir, filePath).replace(/\\/g, "/");
  const base = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : normalized.replace(/^[A-Za-z]:\//, "");
  return base.split("/").filter(Boolean);
}

function isIgnored(filePath: string, ignore: string[], rootDir: string): boolean {
  const ignored = new Set(ignore.map((entry) => entry.replace(/\\/g, "/").replace(/^\.\//, "")));
  return normalizedSegments(filePath, rootDir).some((segment) => ignored.has(segment));
}

function normalizeWatchError(error: unknown): unknown {
  if (error instanceof VibecodeError) return error;
  return new VibecodeError("INTERNAL_ERROR", errorMessage(error), { details: error });
}

/** Start a zero-dependency continuous verification watcher. */
export async function startWatch(options: WatchOptions, deps: WatchDeps = {}): Promise<WatchHandle> {
  if (typeof options.target !== "string" || !options.target.trim()) {
    throw new VibecodeError("TARGET_MISSING", "A non-empty verification target is required");
  }

  const rootDir = resolveWorkspace(options.cwd ?? process.cwd()).rootDir;
  const read = deps.readContract ?? readContract;
  const verify = deps.verifyContract ?? defaultVerifyContract;
  const writeLast = deps.writeLastReport ?? writeLastReport;
  const write = deps.writeContract ?? writeContract;
  const watcherFn =
    deps.fsWatch ??
    ((filename: string, opts: { recursive: boolean }, listener: (eventType: string, filename: string | Buffer | null) => void) =>
      fs.watch(filename, opts, listener));

  let contract = read(rootDir);
  const sliceIds = options.sliceIds ?? [];
  let sliceInvariantIds: string[] = [];
  if (sliceIds.length > 0) {
    sliceInvariantIds = resolveSliceInvariants(contract, sliceIds).invariantIds;
  }
  const evaluationIds: string[] = [];
  const seenEvaluationIds = new Set<string>();
  for (const id of [...(options.invariantIds ?? []), ...sliceInvariantIds]) {
    if (!seenEvaluationIds.has(id)) {
      seenEvaluationIds.add(id);
      evaluationIds.push(id);
    }
  }
  const updateSlices =
    options.updateSlices ?? Boolean(sliceIds.length > 0 || (contract.slices && contract.slices.length > 0));
  const ignore = options.ignore ?? DEFAULT_IGNORE;
  const debounceMs = options.debounceMs ?? 300;
  const watchPaths = (options.watchPaths && options.watchPaths.length > 0 ? options.watchPaths : [rootDir]).map(
    (entry) => path.resolve(rootDir, entry)
  );

  let doneResolve: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    doneResolve = resolve;
  });
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    doneResolve();
  };

  const watchers: WatchFsWatcher[] = [];
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let pendingRun = false;
  let pendingAllowEmpty = false;
  const pendingFiles = new Set<string>();
  let closed = false;
  let runIndex = 0;
  let activeRun: Promise<void> | null = null;
  let previousStatuses = new Map<string, InvariantStatus>();

  const onAbort = (): void => {
    void close();
  };

  const teardown = (): void => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // A watcher that is already closed needs no further cleanup.
      }
    }
    watchers.length = 0;
    if (options.signal) options.signal.removeEventListener("abort", onAbort);
  };

  const reportError = (error: unknown): void => {
    options.onError?.(normalizeWatchError(error));
  };

  const close = async (): Promise<void> => {
    teardown();
    if (activeRun) await activeRun.catch(() => {});
    finish();
  };

  const scheduleRun = (reason: WatchRunReason, immediate = false): void => {
    if (closed) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const launch = (): void => {
      timer = null;
      const changedFiles = [...pendingFiles];
      const allowEmpty = pendingAllowEmpty;
      pendingFiles.clear();
      pendingAllowEmpty = false;
      if (changedFiles.length > 0 || allowEmpty) void launchRun(reason, changedFiles);
    };
    if (immediate || debounceMs <= 0) {
      launch();
      return;
    }
    timer = setTimeout(launch, debounceMs);
    timer.unref?.();
  };

  const executeRun = async (reason: WatchRunReason, files: string[]): Promise<void> => {
    if (closed) return;
    const started = Date.now();
    running = true;
    runIndex += 1;
    try {
      const ctx: OracleContext = {
        target: options.target,
        cwd: rootDir,
        contract,
        strict: options.strict === true,
        ...(evaluationIds.length > 0 ? { invariantIds: evaluationIds } : {})
      };
      const report = await verify(contract, ctx, {});
      if (closed) return;

      const newlyFixed: string[] = [];
      const newlyBroken: string[] = [];
      const fixedSet = new Set<string>();
      const brokenSet = new Set<string>();
      const nextStatuses = new Map<string, InvariantStatus>();
      for (const result of report.results || []) {
        nextStatuses.set(result.id, result.status);
        const previous = previousStatuses.get(result.id);
        if (previous === undefined) continue;
        if (previous !== "pass" && result.status === "pass" && !fixedSet.has(result.id)) {
          fixedSet.add(result.id);
          newlyFixed.push(result.id);
        } else if (previous === "pass" && result.status !== "pass" && !brokenSet.has(result.id)) {
          brokenSet.add(result.id);
          newlyBroken.push(result.id);
        }
      }
      previousStatuses = nextStatuses;

      writeLast(report, rootDir);
      let slices: SliceSummary | undefined;
      if (updateSlices) {
        contract = updateSliceProgress(contract, report, { sliceIds, timestamp: report.timestamp });
        write(contract, rootDir, { force: true, preserveHoldouts: true });
        slices = summarizeSlices(contract);
      } else if (contract.slices && contract.slices.length > 0) {
        slices = summarizeSlices(contract);
      }

      const event: WatchRunEvent = {
        runIndex,
        reason,
        changedFiles: [...new Set(files)],
        timestamp: report.timestamp || new Date().toISOString(),
        durationMs: Date.now() - started,
        report,
        ...(slices ? { slices } : {}),
        newlyFixed,
        newlyBroken
      };
      options.onRun?.(event);

      if (options.maxRuns !== undefined && runIndex >= options.maxRuns) {
        teardown();
        finish();
      }
    } catch (error: unknown) {
      reportError(normalizeWatchError(error));
    } finally {
      running = false;
      if (!closed && pendingRun) {
        pendingRun = false;
        scheduleRun("change");
      }
    }
  };

  const launchRun = (reason: WatchRunReason, files: string[]): void => {
    if (closed) return;
    const active = executeRun(reason, files);
    activeRun = active;
    void active.finally(() => {
      if (activeRun === active) activeRun = null;
    });
  };

  const enqueue = (files: string[], reason: WatchRunReason, allowEmpty: boolean): void => {
    if (closed) return;
    for (const file of files) {
      if (!isIgnored(file, ignore, rootDir)) pendingFiles.add(file);
    }
    if (running) {
      if (allowEmpty) pendingAllowEmpty = true;
      pendingRun = true;
      return;
    }
    if (pendingFiles.size === 0 && !allowEmpty) return;
    if (allowEmpty) pendingAllowEmpty = true;
    scheduleRun(reason);
  };

  const trigger = (changedFiles: string[] = []): void => {
    enqueue(changedFiles, "manual", true);
  };

  try {
    for (const watchPath of watchPaths) {
      const listener = (_eventType: string, filename: string | Buffer | null): void => {
        if (filename === null || filename === undefined) return;
        const raw = String(filename);
        const absolute = path.isAbsolute(raw) ? raw : path.resolve(watchPath, raw);
        enqueue([absolute], "change", false);
      };
      let watcher: WatchFsWatcher;
      try {
        watcher = watcherFn(watchPath, { recursive: true }, listener);
      } catch (error: unknown) {
        const code = errorCode(error);
        if (code !== "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" && code !== "EINVAL") throw error;
        watcher = watcherFn(watchPath, { recursive: false }, listener);
      }
      watchers.push(watcher);
    }
  } catch (error: unknown) {
    teardown();
    finish();
    throw error;
  }

  if (options.signal) {
    if (options.signal.aborted) {
      teardown();
      finish();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  if (!closed && options.runOnStart !== false) {
    await executeRun("initial", []);
  }

  return { close, trigger, done, runCount: () => runIndex };
}

/** Concise one-line summary of a watch run, with follow-up details when relevant. */
export function formatWatchEvent(event: WatchRunEvent): string {
  const fixed = event.newlyFixed.length > 0 ? event.newlyFixed.join(", ") : "none";
  const broken = event.newlyBroken.length > 0 ? event.newlyBroken.join(", ") : "none";
  const next = event.slices?.nextSlice ?? "none";
  const files = event.changedFiles.length > 0 ? String(event.changedFiles.length) : "0";
  const score = Number.isFinite(event.report.compositeScore) ? event.report.compositeScore.toFixed(3) : "0.000";
  return `run #${event.runIndex} [${event.reason}] gate=${event.report.gate.status} score=${score} files=${files} newlyFixed=${fixed} newlyBroken=${broken} nextSlice=${next}`;
}
