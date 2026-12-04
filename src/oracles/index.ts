import { scoreReport, redactHoldoutResult } from "../core/parity.js";
import { evaluateAntiCheat } from "../core/anti-cheat.js";
import { loadReplayCache, lookupCachedResult, saveReplayCache, storeCachedResult, type ReplayCacheStore } from "../core/cache.js";
import { readHoldouts } from "../core/store.js";
import { VibecodeError, errorMessage, toDiagnostic } from "../core/errors.js";
import { normalizeConcurrency, runBoundedParallel } from "../core/scheduler.js";
import { VALID_VERIFY_MODES, applyVerifyModeToInvariant } from "../core/visual-semantic.js";
import { createDefaultPluginRegistry } from "../plugins/builtins.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { verifyInvariant as verifyCli } from "./cli.js";
import type {
  ContractV02,
  Invariant,
  InvariantResult,
  OracleContext,
  OracleFn,
  ParityReport,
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
  http: async () => (await import("./api-repo.js")).verifyInvariant,
  http_workflow: async () => (await import("./http-workflow.js")).verifyHttpWorkflow,
  http_stream: async () => (await import("./stream.js")).verifyHttpStream,
  ws_protocol: async () => (await import("./stream.js")).verifyWsProtocol,
  repo_exports: async () => (await import("./api-repo.js")).verifyInvariant,
  video_timeline: async () => (await import("./video.js")).verifyInvariant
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

async function executeInvariantRaw(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<InvariantResult> {
  const started = Date.now();
  const mode: VerifyMode = ctx.mode ?? "exact";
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
    const diag = toDiagnostic(err);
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
      failures: [errorMessage(err)],
      diagnostic: diag,
      durationMs: Date.now() - started
    };
  }
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<InvariantResult> {
  const rawOutcome = await executeInvariantRaw(invariant, ctx, deps);
  return redactHoldoutResult(invariant, rawOutcome, Boolean(ctx.revealHoldouts));
}

export async function verifyContract(
  contract: ContractV02,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<ParityReport> {
  const mode: VerifyMode = ctx.mode ?? "exact";
  if (!VALID_VERIFY_MODES.has(mode)) {
    throw new VibecodeError(
      "CONFIG_INVALID",
      `Invalid verify mode: ${String(mode)} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`
    );
  }
  const concurrency = normalizeConcurrency(ctx.concurrency);
  const mergedInvariants: Invariant[] = [...(contract.invariants || [])];
  if (ctx.cwd) {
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
  const useReplayCache = Boolean(ctx.useCache && ctx.cwd && mode === "exact");
  const replayCache: ReplayCacheStore | null = useReplayCache && ctx.cwd ? loadReplayCache(ctx.cwd) : null;

  // Perform replay-cache lookups sequentially before launching bounded parallel workers
  // so replayCache is never mutated concurrently.
  const cachedByIndex = new Map<number, InvariantResult>();
  for (let i = 0; i < evaluatedInvariants.length; i++) {
    const inv = evaluatedInvariants[i];
    if (typeof inv.type === "string" && inv.type.startsWith("plugin_")) {
      const registry = ctx.pluginRegistry ?? getDefaultPluginRegistry();
      if (!registry.getOracle(inv.type)) continue;
    }
    const hit = replayCache ? lookupCachedResult(replayCache, inv, ctx) : null;
    if (hit) cachedByIndex.set(i, hit);
  }

  const executionRecords = await runBoundedParallel(
    evaluatedInvariants,
    async (inv, idx): Promise<{ rawOutcome: InvariantResult; fromCache: boolean }> => {
      const cached = cachedByIndex.get(idx);
      if (cached) return { rawOutcome: cached, fromCache: true };
      const rawOutcome = await executeInvariantRaw(inv, ctx, deps);
      return { rawOutcome, fromCache: false };
    },
    { concurrency }
  );

  const results: InvariantResult[] = [];
  const candidateHashes = new Map<string, string>();
  let cacheDirty = false;
  for (let i = 0; i < evaluatedInvariants.length; i++) {
    const inv = evaluatedInvariants[i];
    const { rawOutcome, fromCache } = executionRecords[i];
    if (!fromCache && replayCache && storeCachedResult(replayCache, inv, ctx, rawOutcome)) {
      cacheDirty = true;
    }
    const rawHash = rawOutcome.metrics?.candidateOutputHash;
    if (typeof rawHash === "string" && rawHash.length > 0) {
      candidateHashes.set(inv.id, rawHash);
    }
    results.push(redactHoldoutResult(inv, rawOutcome, Boolean(ctx.revealHoldouts)));
  }
  if (replayCache && cacheDirty && ctx.cwd) {
    saveReplayCache(ctx.cwd, replayCache);
  }
  const antiCheat = evaluateAntiCheat(evaluatedInvariants, results, candidateHashes);
  return scoreReport({ ...contract, invariants: mergedInvariants }, results, {
    strict: Boolean(ctx.strict),
    antiCheat
  });
}
