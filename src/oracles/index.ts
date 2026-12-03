import { scoreReport, redactHoldoutResult } from "../core/parity.js";
import { readHoldouts } from "../core/store.js";
import { errorMessage, toDiagnostic } from "../core/errors.js";
import { verifyInvariant as verifyCli } from "./cli.js";
import type {
  ContractV02,
  Invariant,
  InvariantResult,
  OracleContext,
  OracleFn,
  ParityReport,
  VerifyDeps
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
  repo_exports: async () => (await import("./api-repo.js")).verifyInvariant,
  video_timeline: async () => (await import("./video.js")).verifyInvariant
};

export async function getOracle(type: string): Promise<OracleFn | null> {
  if (DIRECT[type]) return DIRECT[type];
  if (LAZY[type]) {
    return LAZY[type]();
  }
  return null;
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<InvariantResult> {
  const started = Date.now();
  const fn = await getOracle(invariant.type);
  if (!fn) {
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
    const result = await fn(invariant, ctx, deps);
    const rawOutcome: InvariantResult = {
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
    return redactHoldoutResult(invariant, rawOutcome, Boolean(ctx.revealHoldouts));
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
    const rawFailure: InvariantResult = {
      id: invariant.id,
      type: invariant.type,
      severity: invariant.severity,
      status: "fail",
      score: 0,
      failures: [errorMessage(err)],
      diagnostic: diag,
      durationMs: Date.now() - started
    };
    return redactHoldoutResult(invariant, rawFailure, Boolean(ctx.revealHoldouts));
  }
}

export async function verifyContract(
  contract: ContractV02,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<ParityReport> {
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
  const results: InvariantResult[] = [];
  const ids = Array.isArray(ctx.invariantIds) && ctx.invariantIds.length ? new Set(ctx.invariantIds) : null;
  for (const inv of mergedInvariants) {
    if (ids && !ids.has(inv.id)) continue;
    results.push(await verifyInvariant(inv, ctx, deps));
  }
  return scoreReport({ ...contract, invariants: mergedInvariants }, results, { strict: Boolean(ctx.strict) });
}
