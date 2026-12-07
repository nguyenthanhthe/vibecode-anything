import fs from "node:fs";
import path from "node:path";
import { formatCommandSpecForDisplay, validateArgvSpec } from "./config.js";
import { VibecodeError, errorMessage, errorCode } from "./errors.js";
import { analyzeImpact, type ImpactAnalysisReport } from "./impact.js";
import { scoreReport } from "./parity.js";
import { ANSI, sanitizeSingleLine, styleAnsi } from "./security.js";
import { readContract, writeContract, writeLastReport, resolveWorkspace } from "./store.js";
import { redactRuntimeVars, type TargetMap } from "./target-map.js";
import { normalizeWcagLevel } from "./visual-semantic.js";
import { verifyContract as defaultVerifyContract } from "../oracles/index.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { resolveSliceInvariants, updateSliceProgress, summarizeSlices } from "./slices.js";
import type {
  ContractV02,
  GateStatus,
  InvariantResult,
  InvariantStatus,
  OracleContext,
  ParityReport,
  SliceSummary,
  VerifyDeps,
  VerifyMode,
  WcagLevel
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
  impact?: ImpactAnalysisReport;
  slices?: SliceSummary;
  newlyFixed: string[];
  newlyBroken: string[];
}

export interface WatchOptions {
  target?: string;
  targetArgv?: string[];
  targets?: TargetMap;
  vars?: Record<string, string>;
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  concurrency?: number;
  pluginRegistry?: PluginRegistry;
  smart?: boolean;
  impactGraph?: ReadonlyMap<string, ReadonlySet<string>>;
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
  useCache?: boolean;
  headers?: Record<string, string>;
  storageState?: string;
  skipFixtures?: boolean;
  allowFixtureCommands?: boolean;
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
  const targetArgv =
    options.targetArgv !== undefined
      ? validateArgvSpec(options.targetArgv, "targetArgv", { rejectControlChars: true })
      : undefined;
  const hasTarget = typeof options.target === "string" && options.target.trim().length > 0;
  const hasTargetArgv = Boolean(targetArgv && targetArgv.length > 0);
  const hasTargets = Boolean(
    options.targets &&
      typeof options.targets === "object" &&
      !Array.isArray(options.targets) &&
      Object.keys(options.targets).length > 0
  );
  if (!hasTarget && !hasTargetArgv && !hasTargets) {
    throw new VibecodeError("TARGET_MISSING", "A non-empty verification target (or non-empty targets map) is required");
  }
  const target = hasTarget
    ? (options.target as string)
    : targetArgv
      ? formatCommandSpecForDisplay(targetArgv)
      : "";
  const wcagLevel = options.wcagLevel !== undefined ? normalizeWcagLevel(options.wcagLevel) : undefined;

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
  const rawDebounce = options.debounceMs;
  if (
    rawDebounce !== undefined &&
    (typeof rawDebounce !== "number" || !Number.isFinite(rawDebounce) || rawDebounce < 0)
  ) {
    throw new VibecodeError("CONTRACT_INVALID", "debounceMs must be a non-negative finite number.");
  }
  const debounceMs = rawDebounce !== undefined ? Math.min(Math.floor(rawDebounce), 2_147_483_647) : 300;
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
  let lastReport: ParityReport | null = null;
  let lastResultsById = new Map<string, InvariantResult>();
  let lastResultOrder: string[] = [];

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
      let impact: ImpactAnalysisReport | undefined;
      let effectiveInvariantIds = evaluationIds;
      let isPartialSmartRun = false;
      let skipVerify = false;

      if (
        options.smart === true &&
        (reason === "change" || reason === "manual") &&
        files.length > 0 &&
        lastReport !== null &&
        lastResultsById.size > 0
      ) {
        const previousFailedIds = [...previousStatuses.entries()]
          .filter(([, status]) => status === "fail" || status === "error" || status === "warn")
          .map(([id]) => id);
        impact = analyzeImpact(contract, files, {
          cwd: rootDir,
          ...(options.impactGraph ? { graph: options.impactGraph } : {}),
          previousFailedIds
        });
        const evalSet = evaluationIds.length > 0 ? new Set(evaluationIds) : null;
        const selectedIds = impact.fallbackToFull
          ? evaluationIds
          : evalSet
            ? impact.selectedInvariantIds.filter((id) => evalSet.has(id))
            : impact.selectedInvariantIds;
        const fullEvalCount = evaluationIds.length > 0 ? evaluationIds.length : contract.invariants.length;

        if (!impact.fallbackToFull && selectedIds.length === 0) {
          skipVerify = true;
        } else if (!impact.fallbackToFull && selectedIds.length > 0 && selectedIds.length < fullEvalCount) {
          isPartialSmartRun = true;
          effectiveInvariantIds = selectedIds;
        } else {
          effectiveInvariantIds = evaluationIds;
        }
      }

      if (skipVerify && lastReport !== null) {
        const reusedReport: ParityReport = {
          ...lastReport,
          timestamp: new Date().toISOString()
        };
        lastReport = reusedReport;
        writeLast(reusedReport, rootDir);
        const slices = contract.slices && contract.slices.length > 0 ? summarizeSlices(contract) : undefined;
        const event: WatchRunEvent = {
          runIndex,
          reason,
          changedFiles: [...new Set(files)],
          timestamp: reusedReport.timestamp,
          durationMs: Date.now() - started,
          report: reusedReport,
          ...(impact ? { impact } : {}),
          ...(slices ? { slices } : {}),
          newlyFixed: [],
          newlyBroken: []
        };
        options.onRun?.(event);

        if (options.maxRuns !== undefined && runIndex >= options.maxRuns) {
          teardown();
          finish();
        }
        return;
      }

      const ctx: OracleContext = {
        target,
        ...(targetArgv ? { targetArgv } : {}),
        ...(hasTargets ? { targets: options.targets } : {}),
        ...(options.vars && Object.keys(options.vars).length > 0 ? { vars: options.vars } : {}),
        cwd: rootDir,
        contract,
        strict: options.strict === true,
        ...(options.mode ? { mode: options.mode } : {}),
        ...(wcagLevel !== undefined ? { wcagLevel } : {}),
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
        ...(options.pluginRegistry ? { pluginRegistry: options.pluginRegistry } : {}),
        ...(effectiveInvariantIds.length > 0 ? { invariantIds: effectiveInvariantIds } : {}),
        ...(options.useCache ? { useCache: true } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.storageState ? { storageState: options.storageState } : {}),
        ...(options.skipFixtures ? { skipFixtures: true } : {}),
        ...(options.allowFixtureCommands ? { allowFixtureCommands: true } : {})
      };
      const rawReport = await verify(contract, ctx, {});
      if (closed) return;

      let report: ParityReport;
      if (isPartialSmartRun) {
        for (const res of rawReport.results || []) {
          lastResultsById.set(res.id, res);
          if (!lastResultOrder.includes(res.id)) lastResultOrder.push(res.id);
        }
        const mergedResults: InvariantResult[] = [];
        const emittedIds = new Set<string>();
        for (const inv of contract.invariants) {
          const res = lastResultsById.get(inv.id);
          if (res && !emittedIds.has(inv.id)) {
            emittedIds.add(inv.id);
            mergedResults.push(res);
          }
        }
        for (const id of lastResultOrder) {
          const res = lastResultsById.get(id);
          if (res && !emittedIds.has(id)) {
            emittedIds.add(id);
            mergedResults.push(res);
          }
        }
        report = scoreReport(contract, mergedResults, {
          strict: options.strict === true,
          ...(rawReport.antiCheat?.status === "suspected" ? { antiCheat: rawReport.antiCheat } : {})
        });
      } else {
        report = rawReport;
        lastResultsById = new Map<string, InvariantResult>();
        lastResultOrder = [];
        for (const res of report.results || []) {
          lastResultsById.set(res.id, res);
          if (!lastResultOrder.includes(res.id)) lastResultOrder.push(res.id);
        }
      }
      lastReport = report;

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
        ...(impact ? { impact } : {}),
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

function formatSmartImpactTag(impact: ImpactAnalysisReport): string {
  if (impact.fallbackToFull) {
    return `smart=full(${sanitizeSingleLine(impact.fallbackReason)})`;
  }
  if (impact.docsOnly && impact.selectedInvariantIds.length === 0) {
    return "smart=docs-only";
  }
  const selected = Number.isFinite(impact.summary?.selected)
    ? impact.summary.selected
    : impact.selectedInvariantIds.length;
  const total = Number.isFinite(impact.summary?.total)
    ? impact.summary.total
    : selected;
  return `smart=${selected}/${total}`;
}

/** Concise one-line summary of a watch run, with follow-up details when relevant. */
export function formatWatchEvent(event: WatchRunEvent, options: { vars?: Record<string, string> } = {}): string {
  const fixed = event.newlyFixed.length > 0 ? event.newlyFixed.map((s) => sanitizeSingleLine(s)).join(", ") : "none";
  const broken = event.newlyBroken.length > 0 ? event.newlyBroken.map((s) => sanitizeSingleLine(s)).join(", ") : "none";
  const next = event.slices?.nextSlice ? sanitizeSingleLine(event.slices.nextSlice) : "none";
  const files = event.changedFiles.length > 0 ? String(event.changedFiles.length) : "0";
  const score = Number.isFinite(event.report.compositeScore) ? event.report.compositeScore.toFixed(3) : "0.000";
  const smartSuffix = event.impact ? ` ${formatSmartImpactTag(event.impact)}` : "";
  const line = `run #${event.runIndex} [${sanitizeSingleLine(String(event.reason))}] gate=${sanitizeSingleLine(String(event.report.gate.status))} score=${score} files=${files} newlyFixed=${fixed} newlyBroken=${broken} nextSlice=${next}${smartSuffix}`;
  return options.vars && Object.keys(options.vars).length > 0 ? redactRuntimeVars(line, options.vars) : line;
}

export interface FormatPrettyWatchOptions {
  color?: boolean;
  vars?: Record<string, string>;
}

const style = styleAnsi;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatPercent(ratio: number): string {
  return `${(clamp01(ratio) * 100).toFixed(1)}%`;
}

function watchGateBadge(status: GateStatus, useColor: boolean): string {
  switch (status) {
    case "pass":
      return style("[PASS]", `${ANSI.bold}${ANSI.green}`, useColor);
    case "pass_with_warnings":
      return style("[WARN]", `${ANSI.bold}${ANSI.yellow}`, useColor);
    case "fail":
      return style("[FAIL]", `${ANSI.bold}${ANSI.red}`, useColor);
    case "incomplete":
      return style("[INCOMPLETE]", `${ANSI.bold}${ANSI.yellow}`, useColor);
  }
}

/** High-signal colorized or plain terminal summary of a watch run. */
export function formatPrettyWatchEvent(
  event: WatchRunEvent,
  options: FormatPrettyWatchOptions = {}
): string {
  const useColor = options.color === true;
  const runLabel = style(`#${event.runIndex} [${sanitizeSingleLine(String(event.reason))}]`, `${ANSI.bold}${ANSI.cyan}`, useColor);
  const badge = watchGateBadge(event.report.gate.status, useColor);

  const hardPassed = Number.isFinite(event.report.hard?.passed) ? event.report.hard.passed : 0;
  const hardTotal = Number.isFinite(event.report.hard?.total) ? event.report.hard.total : 0;
  const hardParity = Number.isFinite(event.report.hard?.parity)
    ? event.report.hard.parity
    : hardTotal > 0
      ? hardPassed / hardTotal
      : 0;
  const composite = Number.isFinite(event.report.compositeScore) ? event.report.compositeScore : 0;
  const fileCount = event.changedFiles.length;
  const filesLabel = `${fileCount} ${fileCount === 1 ? "file" : "files"}`;
  const durationMs = Number.isFinite(event.durationMs) && event.durationMs >= 0 ? Math.round(event.durationMs) : 0;
  const sep = style("|", ANSI.dim, useColor);

  const smartSegment = event.impact
    ? ` ${sep} ${style(
        formatSmartImpactTag(event.impact),
        event.impact.fallbackToFull ? ANSI.yellow : ANSI.cyan,
        useColor
      )}`
    : "";

  const lines: string[] = [
    `${runLabel} ${badge} hard ${hardPassed}/${hardTotal} (${formatPercent(hardParity)}) ${sep} score ${formatPercent(composite)} ${sep} ${filesLabel}${smartSegment} ${sep} ${style(`${durationMs}ms`, ANSI.dim, useColor)}`
  ];

  if (event.newlyFixed.length > 0) {
    const fixed = event.newlyFixed.map((s) => sanitizeSingleLine(s)).join(", ");
    lines.push(`  ${style(`+newlyFixed: ${fixed}`, ANSI.green, useColor)}`);
  }
  if (event.newlyBroken.length > 0) {
    const broken = event.newlyBroken.map((s) => sanitizeSingleLine(s)).join(", ");
    lines.push(`  ${style(`-newlyBroken: ${broken}`, ANSI.red, useColor)}`);
  }
  if (event.slices?.nextSlice) {
    lines.push(
      `  ${style("next slice:", ANSI.dim, useColor)} ${style(sanitizeSingleLine(event.slices.nextSlice), ANSI.cyan, useColor)}`
    );
  }

  const output = lines.join("\n");
  return options.vars && Object.keys(options.vars).length > 0 ? redactRuntimeVars(output, options.vars) : output;
}
