import { launchBrowser } from "../core/adapters.js";
import { scoreReport, redactHoldoutResult } from "../core/parity.js";
import { evaluateAntiCheat } from "../core/anti-cheat.js";
import { loadReplayCache, lookupCachedResult, saveReplayCache, storeCachedResult, type ReplayCacheStore } from "../core/cache.js";
import { runWithFixtures, type FixtureExecutionOptions } from "../core/fixtures.js";
import { readHoldouts } from "../core/store.js";
import { VibecodeError, errorMessage, toDiagnostic } from "../core/errors.js";
import { redactDeepValue, redactSensitiveText } from "../core/security.js";
import { normalizeConcurrency, runBoundedParallel } from "../core/scheduler.js";
import { VALID_VERIFY_MODES, applyVerifyModeToInvariant, normalizeWcagLevel } from "../core/visual-semantic.js";
import {
  redactRuntimeVars,
  resolveTargetForInvariant,
  validateRuntimeVarsObject,
  validateTargetMapObject
} from "../core/target-map.js";
import { createDefaultPluginRegistry } from "../plugins/builtins.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { verifyInvariant as verifyCli } from "./cli.js";
import type {
  ContractV02,
  FixtureRunSummary,
  Invariant,
  InvariantResult,
  McpClient,
  OracleContext,
  OracleFn,
  ParityReport,
  PlaywrightBrowserLike,
  PlaywrightLike,
  VerifyDeps,
  VerifyMode
} from "../core/types.js";

const DIRECT: Record<string, OracleFn> = {
  command: verifyCli
};

const LAZY: Record<string, () => Promise<OracleFn>> = {
  image_layout: async () => (await import("./image.js")).verifyInvariant,
  image_perceptual: async () => (await import("./image.js")).verifyInvariant,
  web_route: async () => (await import("./web.js")).verifyInvariant,
  web_flow: async () => (await import("./web.js")).verifyInvariant,
  web_network: async () => (await import("./web.js")).verifyInvariant,
  web_ui_states: async () => (await import("./ui-states.js")).verifyInvariant,
  http: async () => (await import("./api-repo.js")).verifyInvariant,
  http_workflow: async () => (await import("./http-workflow.js")).verifyHttpWorkflow,
  http_stream: async () => (await import("./stream.js")).verifyHttpStream,
  ws_protocol: async () => (await import("./stream.js")).verifyWsProtocol,
  perf_budget: async () => (await import("./perf-budget.js")).verifyInvariant,
  repo_exports: async () => (await import("./api-repo.js")).verifyInvariant,
  mcp_protocol: async () => (await import("./mcp.js")).verifyInvariant
};

let defaultPluginRegistry: PluginRegistry | null = null;

function getDefaultPluginRegistry(): PluginRegistry {
  if (!defaultPluginRegistry) {
    defaultPluginRegistry = createDefaultPluginRegistry();
  }
  return defaultPluginRegistry;
}

export async function getOracle(type: string): Promise<OracleFn | null> {
  if (DIRECT[type]) return DIRECT[type];
  if (LAZY[type]) {
    return LAZY[type]();
  }
  return null;
}

const MAX_SCRUB_DEPTH = 32;
const PRESERVE_HASH_KEYS: ReadonlySet<string> = new Set(["candidateOutputHash"]);

function hasRuntimeVars(ctx: OracleContext): ctx is OracleContext & { vars: Record<string, string> } {
  return Boolean(ctx.vars && typeof ctx.vars === "object" && Object.keys(ctx.vars).length > 0);
}

function hasConfiguredContractFixtures(fixtures: ContractV02["fixtures"]): boolean {
  if (!fixtures || typeof fixtures !== "object") return false;
  return Boolean(
    (Array.isArray(fixtures.seedFiles) && fixtures.seedFiles.length > 0) ||
    (Array.isArray(fixtures.snapshotPaths) && fixtures.snapshotPaths.length > 0) ||
    (Array.isArray(fixtures.httpSetup) && fixtures.httpSetup.length > 0) ||
    (Array.isArray(fixtures.httpTeardown) && fixtures.httpTeardown.length > 0) ||
    (Array.isArray(fixtures.commandSetup) && fixtures.commandSetup.length > 0) ||
    (Array.isArray(fixtures.commandTeardown) && fixtures.commandTeardown.length > 0)
  );
}

/** Validate optional ctx.targets / ctx.vars once, returning a context holding validated copies. */
function normalizeRuntimeContext(ctx: OracleContext): OracleContext {
  if (ctx.targets === undefined && ctx.vars === undefined) return ctx;
  return {
    ...ctx,
    ...(ctx.targets !== undefined ? { targets: validateTargetMapObject(ctx.targets) } : {}),
    ...(ctx.vars !== undefined ? { vars: validateRuntimeVarsObject(ctx.vars) } : {})
  };
}

/** Context whose `target` is the per-invariant resolved target (domain override or fallback). */
function contextForInvariant(invariant: Invariant, ctx: OracleContext): OracleContext {
  if (!ctx.targets) return ctx;
  return { ...ctx, target: resolveTargetForInvariant(invariant, ctx) };
}

/** Deep, cycle-safe, depth-bounded runtime-var scrub of every string (values and keys) in any JSON-like value. */
export function redactRuntimeVarsDeep<T>(value: T, vars?: Record<string, string>): T {
  if (!vars || typeof vars !== "object" || Object.keys(vars).length === 0) return value;
  return scrubRuntimeValue(value, vars) as T;
}

/** Cycle-safe, depth-bounded deep scrub of every string (values and keys) with runtime var redaction. */
function scrubRuntimeValue(value: unknown, vars: Record<string, string>): unknown {
  return redactDeepValue(value, {
    maxDepth: MAX_SCRUB_DEPTH,
    redactText: (s) => redactRuntimeVars(s, vars),
    preserveKeys: PRESERVE_HASH_KEYS
  });
}

/** Scrub runtime var values from every free-text field of a result (failures/reason/diagnostic/diff/metrics). */
function scrubRuntimeResult(result: InvariantResult, ctx: OracleContext): InvariantResult {
  if (!hasRuntimeVars(ctx)) return result;
  const vars = ctx.vars;
  const out: InvariantResult = { ...result };
  for (const key of ["id", "repro", "failures", "reason", "diagnostic", "diff", "metrics"] as const) {
    if (result[key] !== undefined) (out as unknown as Record<string, unknown>)[key] = scrubRuntimeValue(result[key], vars);
  }
  return out;
}

async function executeInvariantRaw(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<InvariantResult> {
  return scrubRuntimeResult(await executeInvariantUnscrubbed(invariant, ctx, deps), ctx);
}

async function executeInvariantUnscrubbed(
  invariant: Invariant,
  baseCtx: OracleContext,
  deps: VerifyDeps = {}
): Promise<InvariantResult> {
  const started = Date.now();
  const mode: VerifyMode = baseCtx.mode ?? "exact";
  const decision = applyVerifyModeToInvariant(invariant, mode);
  if (!decision.shouldRun) {
    return {
      id: invariant.id,
      type: invariant.type,
      severity: invariant.severity,
      status: "skipped",
      score: 0,
      failures: [],
      reason: decision.skipReason ?? `Skipped in ${mode} verification mode`,
      durationMs: Date.now() - started
    };
  }
  const effectiveInvariant = decision.adjustedInvariant;
  const ctx = contextForInvariant(effectiveInvariant, baseCtx);
  const fn = await getOracle(effectiveInvariant.type);
  if (!fn) {
    if (typeof effectiveInvariant.type === "string" && effectiveInvariant.type.startsWith("plugin_")) {
      const registry = ctx.pluginRegistry ?? getDefaultPluginRegistry();
      const outcome = await registry.runOracle(effectiveInvariant, ctx, deps);
      if (!outcome) {
        return {
          id: invariant.id,
          type: invariant.type,
          severity: invariant.severity,
          status: "skipped",
          score: 0,
          failures: [],
          reason: `No plugin registered for invariant type: ${invariant.type}`,
          durationMs: Date.now() - started
        };
      }
      return {
        id: invariant.id,
        type: invariant.type,
        severity: invariant.severity,
        status: outcome.status || "fail",
        score: typeof outcome.score === "number" ? outcome.score : (outcome.status === "pass" ? 1 : 0),
        ...(outcome.failures ? { failures: outcome.failures } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.diff ? { diff: outcome.diff } : {}),
        ...(outcome.metrics ? { metrics: outcome.metrics } : {}),
        ...(outcome.diagnostic ? { diagnostic: outcome.diagnostic } : {}),
        durationMs: Date.now() - started
      };
    }
    return {
      id: invariant.id,
      type: invariant.type,
      severity: invariant.severity,
      status: "skipped",
      score: 0,
      failures: [],
      reason: `Unsupported oracle type: ${invariant.type}`,
      durationMs: Date.now() - started
    };
  }
  try {
    const result = await fn(effectiveInvariant, ctx, deps);
    return {
      id: invariant.id,
      type: invariant.type,
      severity: invariant.severity,
      status: result.status || "fail",
      score: typeof result.score === "number" ? result.score : (result.status === "pass" ? 1 : 0),
      ...(result.failures ? { failures: result.failures } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.diff ? { diff: result.diff } : {}),
      ...(result.metrics ? { metrics: result.metrics } : {}),
      ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
      durationMs: Date.now() - started
    };
  } catch (err: unknown) {
    const rawDiag = toDiagnostic(err);
    const diag = {
      ...rawDiag,
      message: redactSensitiveText(rawDiag.message),
      ...(rawDiag.installHint !== undefined ? { installHint: redactSensitiveText(rawDiag.installHint) } : {}),
      ...(rawDiag.fallbackHint !== undefined ? { fallbackHint: redactSensitiveText(rawDiag.fallbackHint) } : {})
    };
    if (diag.code === "ADAPTER_MISSING") {
      return {
        id: invariant.id,
        type: invariant.type,
        severity: invariant.severity,
        status: "skipped",
        score: 0,
        failures: [],
        reason: diag.message,
        diagnostic: diag,
        durationMs: Date.now() - started
      };
    }
    return {
      id: invariant.id,
      type: invariant.type,
      severity: invariant.severity,
      status: "fail",
      score: 0,
      failures: [redactSensitiveText(errorMessage(err))],
      diagnostic: diag,
      durationMs: Date.now() - started
    };
  }
}

const LEAKY_HAR_HOLDOUT_ID_RE = /^inv-har-(?!holdout(?:-\d+)?$)/i;
const LEAKY_WEB_HOLDOUT_ID_RE = /^inv-web-holdout-(?!\d+(?:-\d+)?$|404(?:-\d+)?$)/i;

function resolveOpaqueHoldoutId(invariant: Invariant, revealHoldouts: boolean, nextSeq: () => number): string | undefined {
  if (invariant.holdout !== true || revealHoldouts) return undefined;
  if (LEAKY_HAR_HOLDOUT_ID_RE.test(invariant.id)) return `inv-har-holdout-${nextSeq()}`;
  if (LEAKY_WEB_HOLDOUT_ID_RE.test(invariant.id)) return `inv-web-holdout-${nextSeq()}`;
  return undefined;
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<InvariantResult> {
  const normCtx = normalizeRuntimeContext(ctx);
  const rawOutcome = await executeInvariantRaw(invariant, normCtx, deps);
  const reveal = Boolean(normCtx.revealHoldouts);
  const opaqueId = resolveOpaqueHoldoutId(invariant, reveal, () => 1);
  return scrubRuntimeResult(redactHoldoutResult(invariant, rawOutcome, reveal, opaqueId), normCtx);
}

export async function verifyContract(
  contract: ContractV02,
  rawCtx: OracleContext,
  deps: VerifyDeps = {}
): Promise<ParityReport> {
  const baseCtx = normalizeRuntimeContext(rawCtx);
  const mode: VerifyMode = baseCtx.mode ?? "exact";
  if (!VALID_VERIFY_MODES.has(mode)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid verify mode: ${String(mode)} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
    );
  }
  const normalizedWcagLevel =
    baseCtx.wcagLevel !== undefined ? normalizeWcagLevel(baseCtx.wcagLevel) : undefined;
  const ctx: OracleContext = {
    ...baseCtx,
    contract: baseCtx.contract ?? contract,
    ...(normalizedWcagLevel !== undefined ? { wcagLevel: normalizedWcagLevel } : {})
  };
  const concurrency = normalizeConcurrency(ctx.concurrency);
  const mergedInvariants: Invariant[] = [...(contract.invariants || [])];
  if (ctx.cwd && !ctx.skipWorkspaceHoldouts) {
    const seen = new Set(mergedInvariants.map((inv) => inv.id));
    for (const inv of readHoldouts(ctx.cwd)) {
      if (!seen.has(inv.id)) {
        seen.add(inv.id);
        mergedInvariants.push(inv);
      }
    }
  }
  const ids = Array.isArray(ctx.invariantIds) && ctx.invariantIds.length ? new Set(ctx.invariantIds) : null;
  const evaluatedInvariants = mergedInvariants.filter((inv) => !ids || ids.has(inv.id));
  const shouldRunFixtures = contract.fixtures !== undefined && !ctx.skipFixtures;
  const fixturesActive = shouldRunFixtures && hasConfiguredContractFixtures(contract.fixtures);
  // Runtime vars (secrets), stateful contract fixtures, and --fs-diff overrides bypass the replay cache so secrets
  // never taint .vibecode/cache.json and mutated fixture/fs states never replay stale passes.
  const useReplayCache = Boolean(ctx.useCache && ctx.cwd && mode === "exact" && !hasRuntimeVars(ctx) && !fixturesActive && !ctx.fsDiff);

  const executeEvaluation = async (): Promise<ParityReport> => {
    const replayCache: ReplayCacheStore | null = useReplayCache && ctx.cwd ? loadReplayCache(ctx.cwd) : null;

    // Perform replay-cache lookups sequentially before launching bounded parallel workers
    // so replayCache is never mutated concurrently.
    const cachedByIndex = new Map<number, InvariantResult>();
    for (let i = 0; i < evaluatedInvariants.length; i++) {
      const inv = evaluatedInvariants[i];
      if (inv.type === "perf_budget") continue;
      if (typeof inv.type === "string" && inv.type.startsWith("plugin_")) {
        const registry = ctx.pluginRegistry ?? getDefaultPluginRegistry();
        if (!registry.getOracle(inv.type)) continue;
      }
      const hit = replayCache ? lookupCachedResult(replayCache, inv, contextForInvariant(inv, ctx)) : null;
      if (hit) cachedByIndex.set(i, hit);
    }

    // Shared browser & MCP client pools scoped strictly to this verifyContract run.
    const browserPool = new Map<object, Promise<PlaywrightBrowserLike>>();
    const mcpPool = new Map<string, Promise<McpClient>>();
    const pooledDeps: VerifyDeps = {
      ...deps,
      ...(deps.getSharedBrowser
        ? {}
        : {
            getSharedBrowser: (pw: PlaywrightLike, featureName?: string): Promise<PlaywrightBrowserLike> => {
              const key = pw as unknown as object;
              let pending = browserPool.get(key);
              if (!pending) {
                pending = launchBrowser(pw, { headless: true, featureName: featureName || "Browser verification" }).catch((err) => {
                  browserPool.delete(key);
                  throw err;
                });
                browserPool.set(key, pending);
              }
              return pending;
            }
          }),
      ...(deps.getPooledMcpClient
        ? {}
        : {
            getPooledMcpClient: (key: string, create: () => Promise<McpClient>): Promise<McpClient> => {
              let pending = mcpPool.get(key);
              if (!pending) {
                pending = create().catch((err) => {
                  mcpPool.delete(key);
                  throw err;
                });
                mcpPool.set(key, pending);
              }
              return pending;
            },
            dropPooledMcpClient: async (key: string): Promise<void> => {
              const pending = mcpPool.get(key);
              mcpPool.delete(key);
              if (pending) {
                try {
                  const client = await pending;
                  await client.close();
                } catch { /* ignore close error */ }
              }
            }
          })
    };

    let executionRecords: Array<{ rawOutcome: InvariantResult; fromCache: boolean }>;
    try {
      executionRecords = await runBoundedParallel(
        evaluatedInvariants,
        async (inv, idx): Promise<{ rawOutcome: InvariantResult; fromCache: boolean }> => {
          const cached = cachedByIndex.get(idx);
          if (cached) return { rawOutcome: cached, fromCache: true };
          const rawOutcome = await executeInvariantRaw(inv, ctx, pooledDeps);
          return { rawOutcome, fromCache: false };
        },
        { concurrency }
      );
    } finally {
      for (const pending of browserPool.values()) {
        try {
          const b = await pending;
          await b.close();
        } catch { /* ignore */ }
      }
      browserPool.clear();
      for (const pending of mcpPool.values()) {
        try {
          const c = await pending;
          await c.close();
        } catch { /* ignore */ }
      }
      mcpPool.clear();
    }

    const results: InvariantResult[] = [];
    const antiCheatResults: InvariantResult[] = [];
    const candidateHashes = new Map<string, string>();
    let cacheDirty = false;
    let holdoutSeq = 0;
    for (let i = 0; i < evaluatedInvariants.length; i++) {
      const inv = evaluatedInvariants[i];
      const { rawOutcome, fromCache } = executionRecords[i];
      if (
        !fromCache &&
        inv.type !== "perf_budget" &&
        replayCache &&
        storeCachedResult(replayCache, inv, contextForInvariant(inv, ctx), rawOutcome)
      ) {
        cacheDirty = true;
      }
      const rawHash = rawOutcome.metrics?.candidateOutputHash;
      if (typeof rawHash === "string" && rawHash.length > 0) {
        candidateHashes.set(inv.id, rawHash);
      }
      const reveal = Boolean(ctx.revealHoldouts);
      const opaqueId = resolveOpaqueHoldoutId(inv, reveal, () => ++holdoutSeq);
      const redacted = scrubRuntimeResult(redactHoldoutResult(inv, rawOutcome, reveal, opaqueId), ctx);
      results.push(redacted);
      antiCheatResults.push(opaqueId ? { ...redacted, id: inv.id } : redacted);
    }
    if (replayCache && cacheDirty && ctx.cwd) {
      saveReplayCache(ctx.cwd, replayCache);
    }
    const antiCheat = evaluateAntiCheat(evaluatedInvariants, antiCheatResults, candidateHashes);
    return scoreReport({ ...contract, invariants: mergedInvariants }, results, {
      strict: Boolean(ctx.strict),
      antiCheat
    });
  };

  if (!shouldRunFixtures) {
    return executeEvaluation();
  }

  const fixtureOpts: FixtureExecutionOptions = {
    cwd: ctx.cwd ?? process.cwd(),
    target: ctx.target,
    ...(ctx.targets ? { targets: ctx.targets } : {}),
    ...(ctx.vars ? { vars: ctx.vars } : {}),
    ...(ctx.headers ? { headers: ctx.headers } : {}),
    allowCommandHooks: Boolean(ctx.allowFixtureCommands),
    skipFixtures: Boolean(ctx.skipFixtures),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
  };

  const { result: report, fixtureSummary } = await runWithFixtures(contract.fixtures, fixtureOpts, executeEvaluation);
  if (!fixtureSummary.applied) {
    return report;
  }
  const safeSummary: FixtureRunSummary = hasRuntimeVars(ctx)
    ? (scrubRuntimeValue(fixtureSummary, ctx.vars) as FixtureRunSummary)
    : fixtureSummary;
  return {
    ...report,
    fixtureSummary: safeSummary
  };
}
