import { scoreReport } from "../core/parity.js";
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
    return {
      id: invariant.id,
      type: invariant.type,
      severity: invariant.severity,
      status: result.status || "fail",
      score: typeof result.score === "number" ? result.score : (result.status === "pass" ? 1 : 0),
      ...(result.failures ? { failures: result.failures } : {}),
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

function redactHoldoutResult(invariant: Invariant, outcome: InvariantResult, ctx: OracleContext): InvariantResult {
  if (invariant.holdout !== true || ctx.revealHoldouts) return outcome;
  if (outcome.status !== "fail" && outcome.status !== "error") return outcome;
  const metrics: Record<string, unknown> = { redacted: true };
  if (outcome.metrics && outcome.metrics.exitCode !== undefined) {
    metrics.exitCode = outcome.metrics.exitCode;
  }
  const redacted: InvariantResult = {
    id: outcome.id,
    type: outcome.type,
    severity: outcome.severity,
    status: "fail",
    score: 0,
    failures: [invariant.holdoutHint || "Holdout invariant failed (expected details redacted)"],
    metrics,
    durationMs: outcome.durationMs
  };
  return redacted;
}

export async function verifyContract(
  contract: ContractV02,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<ParityReport> {
  const results: InvariantResult[] = [];
  const ids = Array.isArray(ctx.invariantIds) && ctx.invariantIds.length ? new Set(ctx.invariantIds) : null;
  for (const inv of contract.invariants || []) {
    if (ids && !ids.has(inv.id)) continue;
    const outcome = await verifyInvariant(inv, ctx, deps);
    results.push(redactHoldoutResult(inv, outcome, ctx));
  }
  return scoreReport(contract, results, { strict: Boolean(ctx.strict) });
}
