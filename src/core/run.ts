import fs from "node:fs";
import path from "node:path";
import { diagnoseReport } from "../diagnostics/diagnose.js";
import { appendTrendEntry } from "../diagnostics/trends.js";
import { ingest } from "../ingestors/index.js";
import { redactRuntimeVarsDeep, verifyContract } from "../oracles/index.js";
import type { PluginRegistry } from "../plugins/registry.js";
import {
  detectAvailableAgent,
  invokeAgent,
  parseAgentSpec,
  type AgentCommandRunner,
  type AgentFailingSummaryItem,
  type AgentInvokeContext,
  type AgentKind
} from "./agent-adapter.js";
import { formatCommandSpecForDisplay, validateArgvSpec } from "./config.js";
import { VibecodeError, toDiagnostic } from "./errors.js";
import { sha256Text } from "./fs-snapshot.js";
import { normalizeConcurrency } from "./scheduler.js";
import { makeDefaultContract, VALID_DOMAINS } from "./schema.js";
import { isHoldoutResultRecord, redactSensitiveText } from "./security.js";
import { deriveDefaultSlices } from "./slices.js";
import { writeSpecFile } from "./spec-writer.js";
import {
  readContract,
  readHoldouts,
  resolveWorkspace,
  writeContract,
  writeLastReport,
  writeTextFileAtomically
} from "./store.js";
import {
  redactRuntimeVars,
  validateRuntimeVarsObject,
  validateTargetMapObject,
  type TargetMap
} from "./target-map.js";
import { VALID_VERIFY_MODES, normalizeWcagLevel } from "./visual-semantic.js";
import type {
  ContractSlice,
  ContractV02,
  Diagnostic,
  Domain,
  IngestDeps,
  InvariantResult,
  OracleContext,
  ParityReport,
  ProbeSpec,
  VerifyDeps,
  VerifyMode,
  WcagLevel,
  WorkspacePaths
} from "./types.js";

export interface RunHistoryEntry {
  iteration: number;
  sliceId?: string;
  agent?: string;
  timestamp: string;
  durationMs: number;
  parity: number;
  compositeScore: number;
  hardPassed: number;
  hardTotal: number;
  gateStatus: string;
  failingInvariantIds: string[];
  diffPngPaths?: string[];
}

export interface RunLoopOptions {
  target?: string;
  targetArgv?: string[];
  targets?: TargetMap;
  vars?: Record<string, string>;
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  concurrency?: number;
  skipFixtures?: boolean;
  allowFixtureCommands?: boolean;
  pluginRegistry?: PluginRegistry;
  recordTrends?: boolean;
  cwd?: string;
  source?: string;
  sourceArgv?: string[];
  probes?: Array<string | string[] | ProbeSpec>;
  noDefaultProbes?: boolean;
  device?: string;
  env?: Record<string, string>;
  fsDiff?: boolean;
  ingestTimeoutMs?: number;
  domain?: string;
  agent?: string;
  maxIterations?: number;
  maxMinutes?: number;
  plateauLimit?: number;
  timeoutMs?: number;
  sliceIds?: string[];
  strict?: boolean;
  dryRun?: boolean;
  forceIngest?: boolean;
  useCache?: boolean;
  headers?: Record<string, string>;
  storageState?: string;
}

export type RunStopReason =
  | "passed"
  | "dry_run"
  | "max_iterations"
  | "max_minutes"
  | "plateau"
  | "quota_exceeded"
  | "contract_tampered"
  | "adapter_missing"
  | "agent_error";

export interface PlannedSliceInfo {
  id: string;
  title: string;
  invariantIds: string[];
}

export interface RunLoopResult {
  ok: boolean;
  dryRun: boolean;
  agent: string;
  specPath: string;
  historyPath: string;
  iterations: RunHistoryEntry[];
  plannedSlices: PlannedSliceInfo[];
  finalReport: ParityReport | null;
  stoppedReason: RunStopReason;
  tamperedFiles?: string[];
  diagnostic?: Diagnostic;
}

export interface RunLoopDeps {
  verifyDeps?: VerifyDeps;
  ingestDeps?: IngestDeps;
  commandRunner?: AgentCommandRunner;
  detectAgent?: (preferred?: AgentKind) => AgentKind | null;
}

const DEFAULT_MAX_ITERATIONS = 10;
const DEFAULT_MAX_MINUTES = 30;
const DEFAULT_PLATEAU_LIMIT = 3;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_DIFF_JSON_CHARS = 1500;

interface IntegritySnapshot {
  contractHash: string | null;
  specHash: string | null;
  holdoutsHash: string | null;
}

function sha256File(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return sha256Text(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function snapshotProtectedFiles(workspace: WorkspacePaths): IntegritySnapshot {
  return {
    contractHash: sha256File(workspace.contractPath),
    specHash: sha256File(workspace.specPath),
    holdoutsHash: sha256File(workspace.holdoutsPath)
  };
}

function detectTamperedFiles(before: IntegritySnapshot, workspace: WorkspacePaths): string[] {
  const after = snapshotProtectedFiles(workspace);
  const tampered: string[] = [];
  if (before.contractHash !== after.contractHash) {
    tampered.push(".vibecode/contract.json");
  }
  if (before.specHash !== after.specHash) {
    tampered.push(".vibecode/SPEC.md");
  }
  if (before.holdoutsHash !== null && before.holdoutsHash !== after.holdoutsHash) {
    tampered.push("holdout-vault");
  }
  return tampered;
}

export function sortSlicesTopologically(slices: readonly ContractSlice[]): ContractSlice[] {
  if (slices.length <= 1) return slices.map((s) => ({ ...s, invariantIds: [...s.invariantIds] }));

  const orderIndex = new Map<string, number>();
  const byId = new Map<string, ContractSlice>();
  slices.forEach((slice, idx) => {
    orderIndex.set(slice.id, idx);
    byId.set(slice.id, slice);
  });

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const slice of slices) {
    inDegree.set(slice.id, 0);
    dependents.set(slice.id, []);
  }

  for (const slice of slices) {
    const seenDeps = new Set<string>();
    for (const dep of slice.dependsOn ?? []) {
      if (!byId.has(dep) || dep === slice.id || seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      inDegree.set(slice.id, (inDegree.get(slice.id) ?? 0) + 1);
      dependents.get(dep)!.push(slice.id);
    }
  }

  const ready: string[] = [];
  for (const slice of slices) {
    if ((inDegree.get(slice.id) ?? 0) === 0) {
      ready.push(slice.id);
    }
  }

  const ordered: ContractSlice[] = [];
  const visited = new Set<string>();

  while (ready.length > 0) {
    ready.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
    const currentId = ready.shift()!;
    if (visited.has(currentId)) continue;
    visited.add(currentId);
    const slice = byId.get(currentId)!;
    ordered.push({ ...slice, invariantIds: [...slice.invariantIds] });

    for (const nextId of dependents.get(currentId) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0 && !visited.has(nextId)) {
        ready.push(nextId);
      }
    }
  }

  // Fallback for cyclic graphs: preserve original order for any unvisited slices.
  for (const slice of slices) {
    if (!visited.has(slice.id)) {
      ordered.push({ ...slice, invariantIds: [...slice.invariantIds] });
    }
  }

  return ordered;
}

export function resolveHistoryPath(workspaceDir: string): string {
  const workspace = resolveWorkspace(workspaceDir);
  return path.join(workspace.rootDir, ".vibecode", "history.json");
}

export function readRunHistory(workspaceDir: string): RunHistoryEntry[] {
  const historyPath = resolveHistoryPath(workspaceDir);
  if (!fs.existsSync(historyPath)) return [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    return Array.isArray(raw) ? (raw as RunHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export function writeRunHistory(workspaceDir: string, entries: readonly RunHistoryEntry[]): string {
  const historyPath = resolveHistoryPath(workspaceDir);
  return writeTextFileAtomically(historyPath, JSON.stringify(entries, null, 2) + "\n");
}

function resolvePlannedSlices(
  contract: ContractV02,
  holdoutIds: ReadonlySet<string>,
  requestedSliceIds?: string[]
): ContractSlice[] {
  const visibleIds = contract.invariants.filter((inv) => !holdoutIds.has(inv.id)).map((inv) => inv.id);
  const visibleSet = new Set(visibleIds);

  let baseSlices: ContractSlice[];
  if (Array.isArray(contract.slices) && contract.slices.length > 0) {
    baseSlices = contract.slices.map((s) => ({
      ...s,
      invariantIds: s.invariantIds.filter((id) => visibleSet.has(id))
    }));
  } else {
    const derived = deriveDefaultSlices({
      ...contract,
      invariants: contract.invariants.filter((inv) => !holdoutIds.has(inv.id))
    });
    baseSlices =
      derived.length > 0
        ? derived
        : [
            {
              id: "all",
              title: "All Invariants",
              invariantIds: visibleIds,
              status: "pending"
            }
          ];
  }

  let selected = baseSlices;
  if (Array.isArray(requestedSliceIds) && requestedSliceIds.length > 0) {
    const normalizedIds = requestedSliceIds.map((s) => s.trim()).filter((s) => s.length > 0);
    if (normalizedIds.length > 0) {
      const byId = new Map(baseSlices.map((s) => [s.id, s]));
      const unknown = normalizedIds.filter((id) => !byId.has(id));
      if (unknown.length > 0) {
        const valid = baseSlices.map((s) => s.id);
        throw new VibecodeError(
          "NOT_FOUND",
          `Unknown slice id(s): ${unknown.join(", ")}. Valid slice ids: ${valid.length > 0 ? valid.join(", ") : "(none)"}`,
          { details: { unknown, valid } }
        );
      }
      const uniqueIds = [...new Set(normalizedIds)];
      selected = uniqueIds.map((id) => byId.get(id)!);
    }
  }

  return sortSlicesTopologically(selected);
}

function isFailingResult(result: InvariantResult, strict: boolean): boolean {
  if (result.status === "fail" || result.status === "error") return true;
  if (strict && result.status === "warn") return true;
  return false;
}

function scrubRunText(text: string, vars?: Record<string, string>): string {
  return vars && Object.keys(vars).length > 0 ? redactRuntimeVars(text, vars) : redactSensitiveText(text);
}

function scrubTargetMapForDisplay(targets?: TargetMap, vars?: Record<string, string>): TargetMap | undefined {
  if (!targets) return undefined;
  const out: TargetMap = {};
  for (const [k, v] of Object.entries(targets)) {
    if (typeof v === "string" && v.trim().length > 0) {
      out[k as Domain] = scrubRunText(v, vars);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function attachVisibleReproCommands(
  report: ParityReport,
  target: string,
  targets: TargetMap | undefined,
  strict: boolean,
  holdoutIds: ReadonlySet<string>,
  vars?: Record<string, string>,
  mode?: VerifyMode,
  wcagLevel?: WcagLevel
): void {
  const safeTarget = target.trim() ? scrubRunText(target, vars) : "";
  const safeTargetMapFlag =
    !safeTarget && targets
      ? Object.entries(scrubTargetMapForDisplay(targets, vars) ?? {})
          .map(([d, t]) => `--target-map "${String(d)}=${String(t).replace(/"/g, '\\"')}"`)
          .join(" ")
      : "";
  const targetFlag = safeTarget
    ? `--target "${safeTarget.replace(/"/g, '\\"')}"`
    : safeTargetMapFlag;
  const strictSuffix = strict ? " --strict" : "";
  const modeSuffix = mode && mode !== "exact" ? ` --mode ${mode}` : "";
  const wcagSuffix = wcagLevel ? ` --wcag-level ${wcagLevel.toLowerCase()}` : "";
  for (const r of report.results || []) {
    if (r.metrics?.redacted === true || holdoutIds.has(r.id)) {
      if ("repro" in r) delete r.repro;
      continue;
    }
    if ((r.status === "fail" || r.status === "error") && targetFlag) {
      r.repro = `vibecode-anything verify ${targetFlag} --invariant ${r.id}${strictSuffix}${modeSuffix}${wcagSuffix}`;
    }
  }
}

function extractDiffPngPaths(report: ParityReport, holdoutIds: ReadonlySet<string>): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0 && !seen.has(value)) {
      seen.add(value);
      paths.push(value);
    }
  };
  for (const r of report.results || []) {
    if (r.metrics?.redacted === true || holdoutIds.has(r.id)) continue;
    add(r.metrics?.diffPng);
    add(r.metrics?.diffPngPath);
    add(r.diff?.diffPng);
    add(r.diff?.diffPath);
  }
  return paths;
}

function formatDiffSummary(diff: Record<string, unknown> | undefined, vars?: Record<string, string>): string | undefined {
  if (!diff || Object.keys(diff).length === 0) return undefined;
  const golden = diff.goldenStdout as { unified?: unknown } | undefined;
  if (golden && typeof golden.unified === "string" && golden.unified.trim().length > 0) {
    const clean = scrubRunText(golden.unified, vars);
    return clean.slice(0, MAX_DIFF_JSON_CHARS);
  }
  try {
    const serialized = JSON.stringify(diff, null, 2);
    if (!serialized || serialized === "{}") return undefined;
    const clean = scrubRunText(serialized, vars);
    return clean.length > MAX_DIFF_JSON_CHARS
      ? `${clean.slice(0, MAX_DIFF_JSON_CHARS)}\n... [truncated]`
      : clean;
  } catch {
    return undefined;
  }
}

function buildFailingSummary(
  report: ParityReport,
  holdoutIds: ReadonlySet<string>,
  strict: boolean,
  vars?: Record<string, string>
): AgentFailingSummaryItem[] {
  const summary: AgentFailingSummaryItem[] = [];
  for (const r of report.results || []) {
    if (!isFailingResult(r, strict)) continue;
    const isRedacted = holdoutIds.has(r.id) || r.metrics?.redacted === true;
    if (isRedacted) {
      summary.push({
        id: r.id,
        severity: r.severity,
        status: r.status,
        failures:
          r.failures && r.failures.length > 0
            ? r.failures.map((f) => scrubRunText(f, vars))
            : ["Holdout invariant failed (expected details redacted)"]
      });
      continue;
    }

    const diffSummary = formatDiffSummary(r.diff, vars);
    summary.push({
      id: r.id,
      severity: r.severity,
      status: r.status,
      failures:
        r.failures && r.failures.length > 0
          ? r.failures.map((f) => scrubRunText(f, vars))
          : [scrubRunText(r.reason || "Invariant failed", vars)],
      ...(r.repro ? { repro: scrubRunText(r.repro, vars) } : {}),
      ...(diffSummary ? { diffSummary } : {})
    });
  }
  return summary;
}

function buildHistoryEntry(
  iteration: number,
  report: ParityReport,
  durationMs: number,
  strict: boolean,
  holdoutIds: ReadonlySet<string>,
  sliceId?: string,
  agent?: string
): RunHistoryEntry {
  const failingInvariantIds = (report.results || [])
    .filter((r) => isFailingResult(r, strict))
    .map((r) => r.id);
  const diffPngPaths = extractDiffPngPaths(report, holdoutIds);

  return {
    iteration,
    ...(sliceId ? { sliceId } : {}),
    ...(agent ? { agent } : {}),
    timestamp: report.timestamp || new Date().toISOString(),
    durationMs,
    parity: report.parity,
    compositeScore: report.compositeScore,
    hardPassed: report.hard.passed,
    hardTotal: report.hard.total,
    gateStatus: report.gate.status,
    failingInvariantIds,
    ...(diffPngPaths.length > 0 ? { diffPngPaths } : {})
  };
}

function isStagnant(previous: RunHistoryEntry, current: RunHistoryEntry): boolean {
  if (current.compositeScore > previous.compositeScore + 1e-9) return false;
  if (current.hardPassed > previous.hardPassed) return false;
  if (previous.failingInvariantIds.length !== current.failingInvariantIds.length) return false;
  const prevSorted = [...previous.failingInvariantIds].sort();
  const currSorted = [...current.failingInvariantIds].sort();
  for (let i = 0; i < prevSorted.length; i++) {
    if (prevSorted[i] !== currSorted[i]) return false;
  }
  return true;
}

function validateOptions(options: RunLoopOptions): {
  target: string;
  targetArgv?: string[];
  sourceArgv?: string[];
  targets?: TargetMap;
  vars?: Record<string, string>;
  mode?: VerifyMode;
  wcagLevel?: WcagLevel;
  concurrency?: number;
  maxIterations: number;
  maxMinutes: number;
  plateauLimit: number;
  timeoutMs: number;
} {
  const targetArgv =
    options.targetArgv !== undefined
      ? validateArgvSpec(options.targetArgv, "targetArgv", { rejectControlChars: true })
      : undefined;
  const sourceArgv =
    options.sourceArgv !== undefined
      ? validateArgvSpec(options.sourceArgv, "sourceArgv", { rejectControlChars: true })
      : undefined;
  const rawTarget = typeof options.target === "string" ? options.target.trim() : "";
  const target = rawTarget || (targetArgv ? formatCommandSpecForDisplay(targetArgv) : "");
  const targets = options.targets !== undefined ? validateTargetMapObject(options.targets) : undefined;
  const hasTargets = Boolean(targets && Object.keys(targets).length > 0);
  if (!target && !hasTargets && !targetArgv) {
    throw new VibecodeError("TARGET_MISSING", "Missing target (or targets map) for closed-loop run.");
  }
  const vars = options.vars !== undefined ? validateRuntimeVarsObject(options.vars) : undefined;
  if (options.mode !== undefined && !VALID_VERIFY_MODES.has(options.mode)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid verify mode: ${String(options.mode)} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
    );
  }
  const wcagLevel = options.wcagLevel !== undefined ? normalizeWcagLevel(options.wcagLevel) : undefined;
  const concurrency = options.concurrency !== undefined ? normalizeConcurrency(options.concurrency) : undefined;

  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `maxIterations must be an integer >= 1 (got ${String(options.maxIterations)}).`
    );
  }

  const maxMinutes = options.maxMinutes ?? DEFAULT_MAX_MINUTES;
  if (typeof maxMinutes !== "number" || !Number.isFinite(maxMinutes) || maxMinutes <= 0) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `maxMinutes must be a positive number (got ${String(options.maxMinutes)}).`
    );
  }

  const plateauLimit = options.plateauLimit ?? DEFAULT_PLATEAU_LIMIT;
  if (!Number.isInteger(plateauLimit) || plateauLimit < 1) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `plateauLimit must be an integer >= 1 (got ${String(options.plateauLimit)}).`
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `timeoutMs must be a positive number (got ${String(options.timeoutMs)}).`
    );
  }

  if (
    options.ingestTimeoutMs !== undefined &&
    (typeof options.ingestTimeoutMs !== "number" ||
      !Number.isFinite(options.ingestTimeoutMs) ||
      options.ingestTimeoutMs <= 0)
  ) {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `ingestTimeoutMs must be a positive number (got ${String(options.ingestTimeoutMs)}).`
    );
  }

  return {
    target,
    ...(targetArgv ? { targetArgv } : {}),
    ...(sourceArgv ? { sourceArgv } : {}),
    ...(hasTargets ? { targets } : {}),
    ...(vars ? { vars } : {}),
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(wcagLevel !== undefined ? { wcagLevel } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    maxIterations,
    maxMinutes,
    plateauLimit,
    timeoutMs
  };
}

export async function runClosedLoop(
  options: RunLoopOptions,
  deps: RunLoopDeps = {}
): Promise<RunLoopResult> {
  const {
    target,
    targetArgv,
    sourceArgv,
    targets,
    vars,
    mode,
    wcagLevel,
    concurrency,
    maxIterations,
    maxMinutes,
    plateauLimit,
    timeoutMs
  } = validateOptions(options);
  const parsedAgent = parseAgentSpec(options.agent);
  const workspace = resolveWorkspace(options.cwd ?? process.cwd());
  const historyPath = resolveHistoryPath(workspace.rootDir);
  const strict = Boolean(options.strict);
  const dryRun = Boolean(options.dryRun);
  const detectFn = deps.detectAgent ?? ((pref?: AgentKind) => detectAvailableAgent(pref));

  const rawSource = typeof options.source === "string" ? options.source.trim() : "";
  const displaySource = rawSource || (sourceArgv ? formatCommandSpecForDisplay(sourceArgv) : "");
  if ((rawSource || sourceArgv) && !dryRun && (options.forceIngest || !fs.existsSync(workspace.contractPath))) {
    const ingestResult = await ingest(
      {
        ...(rawSource ? { source: rawSource } : {}),
        ...(sourceArgv ? { sourceArgv } : {}),
        ...(options.domain ? { domain: options.domain } : {}),
        cwd: workspace.rootDir,
        ...(options.probes !== undefined ? { probes: options.probes } : {}),
        ...(options.noDefaultProbes !== undefined ? { noDefaultProbes: options.noDefaultProbes } : {}),
        ...(options.device ? { device: options.device } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.fsDiff !== undefined ? { fsDiff: options.fsDiff } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.storageState ? { storageState: options.storageState } : {})
      },
      {
        ...(deps.ingestDeps ?? {}),
        ...(options.ingestTimeoutMs !== undefined ? { timeoutMs: options.ingestTimeoutMs } : {})
      }
    );
    const contractName = path.basename(workspace.rootDir) || (displaySource ? path.basename(displaySource) : "") || "unknown";
    const built = makeDefaultContract({
      name: contractName,
      domain: ingestResult.domain,
      source: displaySource
    });
    const invDomains = ingestResult.invariants.map((i) => i.domain).filter((d) => VALID_DOMAINS.has(d));
    built.target.domains = [...new Set([ingestResult.domain, ...invDomains].filter((d) => VALID_DOMAINS.has(d)))] as Domain[];
    built.target.sources = ingestResult.sources;
    built.artifacts = ingestResult.artifacts;
    built.invariants = ingestResult.invariants;

    writeContract(built, workspace.rootDir, { force: Boolean(options.forceIngest), replaceHoldouts: true });
    const holdoutCount = ingestResult.invariants.filter((i) => i.holdout === true).length;
    writeSpecFile(workspace.rootDir, { contract: built, holdoutCount });
  }

  const contract = readContract(workspace.rootDir);
  const holdouts = readHoldouts(workspace.rootDir);
  const holdoutIds = new Set<string>([
    ...holdouts.map((inv) => inv.id),
    ...contract.invariants.filter((inv) => inv.holdout === true).map((inv) => inv.id)
  ]);

  const orderedSlices = resolvePlannedSlices(contract, holdoutIds, options.sliceIds);
  const plannedSlices: PlannedSliceInfo[] = orderedSlices.map((s) => ({
    id: s.id,
    title: s.title,
    invariantIds: [...s.invariantIds]
  }));

  let resolvedAgentName: string =
    parsedAgent.kind === "mock" ? "mock" : (detectFn(parsedAgent.kind) ?? parsedAgent.kind);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      agent: resolvedAgentName,
      specPath: workspace.specPath,
      historyPath,
      iterations: [],
      plannedSlices,
      finalReport: null,
      stoppedReason: "dry_run"
    };
  }

  if (!fs.existsSync(workspace.specPath)) {
    writeSpecFile(workspace.rootDir, { contract, holdoutCount: holdouts.length });
  }

  const iterations: RunHistoryEntry[] = [];
  const deadlineMs = Date.now() + maxMinutes * 60_000;
  let agentAttempts = 0;
  let lastRecordedInvariantCount = -1;

  const safeTargetsForPrompt = scrubTargetMapForDisplay(targets, vars);
  const safeDisplayTarget = target
    ? scrubRunText(target, vars)
    : safeTargetsForPrompt
      ? JSON.stringify(safeTargetsForPrompt)
      : "";

  const verifyScope = async (invariantIds?: string[]): Promise<{ report: ParityReport; durationMs: number }> => {
    const started = Date.now();
    const ctx: OracleContext = {
      target,
      ...(targetArgv ? { targetArgv } : {}),
      ...(options.device ? { device: options.device } : {}),
      ...(targets ? { targets } : {}),
      ...(vars ? { vars } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(wcagLevel !== undefined ? { wcagLevel } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(options.skipFixtures ? { skipFixtures: true } : {}),
      ...(options.allowFixtureCommands ? { allowFixtureCommands: true } : {}),
      ...(options.pluginRegistry ? { pluginRegistry: options.pluginRegistry } : {}),
      cwd: workspace.rootDir,
      contract,
      artifactsDir: workspace.artifactsDir,
      cacheDir: workspace.cacheDir,
      strict,
      revealHoldouts: false,
      ...(options.useCache ? { useCache: true } : {}),
      ...(invariantIds && invariantIds.length > 0 ? { invariantIds } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.storageState ? { storageState: options.storageState } : {}),
      runtimeCache: {}
    };
    const report = await verifyContract(contract, ctx, deps.verifyDeps ?? {});
    attachVisibleReproCommands(report, target, targets, strict, holdoutIds, vars, mode, wcagLevel);
    return { report, durationMs: Date.now() - started };
  };

  const persistState = (reportToSave: ParityReport | null, stoppedReason: RunStopReason): void => {
    if (iterations.length > 0) {
      writeRunHistory(workspace.rootDir, iterations);
    }
    if (reportToSave) {
      writeLastReport(reportToSave, workspace.rootDir);
      if (options.recordTrends !== false && stoppedReason !== "contract_tampered") {
        try {
          const activeHoldoutIds = new Set<string>(holdoutIds);
          try {
            for (const h of readHoldouts(workspace.rootDir)) {
              activeHoldoutIds.add(h.id);
            }
          } catch {
            // Keep preloaded holdoutIds if vault cannot be re-read.
          }
          const reportForTrends: ParityReport =
            activeHoldoutIds.size > 0
              ? {
                  ...reportToSave,
                  results: (reportToSave.results || []).map((r) =>
                    activeHoldoutIds.has(r.id) || isHoldoutResultRecord(r)
                      ? { ...r, metrics: { ...(r.metrics ?? {}), holdout: true, redacted: true } }
                      : r
                  )
                }
              : reportToSave;
          const safeReportForTrends = vars ? redactRuntimeVarsDeep(reportForTrends, vars) : reportForTrends;
          appendTrendEntry(workspace.rootDir, safeReportForTrends, {
            ...(mode !== undefined ? { mode } : {})
          });
        } catch {
          // Non-fatal if workspace trends path is disallowed or inaccessible.
        }
      }
    }
  };

  const makeStopResult = (
    stoppedReason: RunStopReason,
    ok: boolean,
    reportToSave: ParityReport | null,
    extra: { tamperedFiles?: string[]; diagnostic?: Diagnostic } = {}
  ): RunLoopResult => {
    persistState(reportToSave, stoppedReason);
    return {
      ok,
      dryRun: false,
      agent: resolvedAgentName,
      specPath: workspace.specPath,
      historyPath,
      iterations,
      plannedSlices,
      finalReport: reportToSave,
      stoppedReason,
      ...(extra.tamperedFiles ? { tamperedFiles: extra.tamperedFiles } : {}),
      ...(extra.diagnostic ? { diagnostic: extra.diagnostic } : {})
    };
  };

  const runRefinementLoop = async (
    initialReport: ParityReport,
    initialDurationMs: number,
    scopeInvariantIds: string[] | undefined,
    sliceId: string | undefined,
    recordInitialEntry: boolean
  ): Promise<{ passed: boolean; report: ParityReport; stopResult?: RunLoopResult }> => {
    let currentReport = initialReport;

    let prevEntry: RunHistoryEntry;
    if (recordInitialEntry) {
      prevEntry = buildHistoryEntry(
        iterations.length + 1,
        currentReport,
        initialDurationMs,
        strict,
        holdoutIds,
        sliceId
      );
      iterations.push(prevEntry);
      lastRecordedInvariantCount = currentReport.total;
      writeRunHistory(workspace.rootDir, iterations);
    } else {
      prevEntry = iterations[iterations.length - 1]!;
    }

    let plateauCount = 0;

    while (!currentReport.gate.passed) {
      if (Date.now() >= deadlineMs) {
        return {
          passed: false,
          report: currentReport,
          stopResult: makeStopResult("max_minutes", false, currentReport)
        };
      }
      if (agentAttempts >= maxIterations) {
        return {
          passed: false,
          report: currentReport,
          stopResult: makeStopResult("max_iterations", false, currentReport)
        };
      }

      agentAttempts += 1;
      const beforeHashes = snapshotProtectedFiles(workspace);
      let diagnosisBrief: string | undefined;
      try {
        const diag = await diagnoseReport(currentReport, {
          contract,
          cwd: workspace.rootDir,
          includeVisualHeatmap: false,
          maxBriefChars: 1200
        });
        if (diag.repairBrief && diag.repairBrief.trim()) {
          diagnosisBrief = scrubRunText(diag.repairBrief, vars);
        }
      } catch {
        // Non-fatal: proceed with failingSummary only.
      }
      const invokeCtx: AgentInvokeContext = {
        workspaceDir: workspace.rootDir,
        specPath: workspace.specPath,
        target: safeDisplayTarget,
        ...(safeTargetsForPrompt ? { targets: safeTargetsForPrompt } : {}),
        ...(sliceId ? { sliceId } : {}),
        iteration: agentAttempts,
        maxIterations,
        failingSummary: buildFailingSummary(currentReport, holdoutIds, strict, vars),
        ...(diagnosisBrief ? { diagnosisBrief } : {})
      };

      let agentResult;
      try {
        agentResult = await invokeAgent(parsedAgent, invokeCtx, {
          timeoutMs,
          commandRunner: deps.commandRunner,
          detectAgent: deps.detectAgent
        });
      } catch (err: unknown) {
        const diag = toDiagnostic(err);
        if (diag.code === "ADAPTER_MISSING") {
          return {
            passed: false,
            report: currentReport,
            stopResult: makeStopResult("adapter_missing", false, currentReport, { diagnostic: diag })
          };
        }
        throw err;
      }

      resolvedAgentName = agentResult.agent;

      const tamperedFiles = detectTamperedFiles(beforeHashes, workspace);
      if (tamperedFiles.length > 0) {
        return {
          passed: false,
          report: currentReport,
          stopResult: makeStopResult("contract_tampered", false, currentReport, {
            tamperedFiles,
            diagnostic: {
              code: "CONTRACT_TAMPERED",
              message: `Contract integrity violation: agent modified protected file(s): ${tamperedFiles.join(", ")}`,
              details: { tamperedFiles }
            }
          })
        };
      }

      if (agentResult.quotaExceeded) {
        return {
          passed: false,
          report: currentReport,
          stopResult: makeStopResult("quota_exceeded", false, currentReport, {
            diagnostic: {
              code: "QUOTA_EXCEEDED",
              message: `Agent "${agentResult.agent}" stopped due to quota or rate limit.`,
              details: {
                exitCode: agentResult.exitCode,
                stderr: scrubRunText(agentResult.stderr.slice(0, 500), vars)
              }
            }
          })
        };
      }

      if (!agentResult.ok) {
        return {
          passed: false,
          report: currentReport,
          stopResult: makeStopResult("agent_error", false, currentReport, {
            diagnostic: {
              code: agentResult.timedOut ? "EXEC_TIMEOUT" : "EXEC_ERROR",
              message: agentResult.timedOut
                ? `Agent "${agentResult.agent}" timed out after ${timeoutMs}ms.`
                : `Agent "${agentResult.agent}" exited with code ${String(agentResult.exitCode)}.`,
              details: {
                exitCode: agentResult.exitCode,
                stderr: scrubRunText(agentResult.stderr.slice(0, 500), vars)
              }
            }
          })
        };
      }

      const nextCheck = await verifyScope(scopeInvariantIds);
      currentReport = nextCheck.report;

      const nextEntry = buildHistoryEntry(
        iterations.length + 1,
        currentReport,
        nextCheck.durationMs + agentResult.durationMs,
        strict,
        holdoutIds,
        sliceId,
        resolvedAgentName
      );
      iterations.push(nextEntry);
      lastRecordedInvariantCount = currentReport.total;
      writeRunHistory(workspace.rootDir, iterations);

      if (currentReport.gate.passed) {
        return { passed: true, report: currentReport };
      }

      if (isStagnant(prevEntry, nextEntry)) {
        plateauCount += 1;
      } else {
        plateauCount = 0;
      }
      prevEntry = nextEntry;

      if (plateauCount >= plateauLimit) {
        return {
          passed: false,
          report: currentReport,
          stopResult: makeStopResult("plateau", false, currentReport)
        };
      }
    }

    return { passed: true, report: currentReport };
  };

  for (const slice of orderedSlices) {
    if (slice.invariantIds.length === 0) continue;
    const initial = await verifyScope(slice.invariantIds);
    if (initial.report.gate.passed) {
      continue;
    }

    const sliceOutcome = await runRefinementLoop(
      initial.report,
      initial.durationMs,
      slice.invariantIds,
      slice.id,
      true
    );
    if (sliceOutcome.stopResult) {
      return sliceOutcome.stopResult;
    }
  }

  // Final full verification across all invariants (visible + holdouts).
  const finalCheck = await verifyScope(undefined);
  let finalReport = finalCheck.report;

  const shouldRecordFinal =
    iterations.length === 0 || !finalReport.gate.passed || finalReport.total !== lastRecordedInvariantCount;
  if (shouldRecordFinal) {
    iterations.push(
      buildHistoryEntry(iterations.length + 1, finalReport, finalCheck.durationMs, strict, holdoutIds)
    );
    lastRecordedInvariantCount = finalReport.total;
    writeRunHistory(workspace.rootDir, iterations);
  }

  if (!finalReport.gate.passed) {
    const finalOutcome = await runRefinementLoop(finalReport, finalCheck.durationMs, undefined, undefined, false);
    if (finalOutcome.stopResult) {
      return finalOutcome.stopResult;
    }
    finalReport = finalOutcome.report;
  }

  return makeStopResult("passed", true, finalReport);
}
