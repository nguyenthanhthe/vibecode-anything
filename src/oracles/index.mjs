import { scoreReport } from "../core/parity.mjs";
import { toDiagnostic } from "../core/errors.mjs";
import { verifyInvariant as verifyCli } from "./cli.mjs";

const DIRECT = {
  command: verifyCli
};

const LAZY = {
  image_layout: () => import("./image.mjs"),
  image_perceptual: () => import("./image.mjs"),
  web_route: () => import("./web.mjs"),
  web_flow: () => import("./web.mjs"),
  web_network: () => import("./web.mjs"),
  http: () => import("./api-repo.mjs"),
  repo_exports: () => import("./api-repo.mjs"),
  video_timeline: () => import("./video.mjs")
};

export async function getOracle(type) {
  if (DIRECT[type]) return DIRECT[type];
  if (LAZY[type]) {
    const mod = await LAZY[type]();
    return mod.verifyInvariant;
  }
  return null;
}

export async function verifyInvariant(invariant, ctx, deps = {}) {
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
  } catch (err) {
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
      failures: [err?.message || String(err)],
      diagnostic: diag,
      durationMs: Date.now() - started
    };
  }
}

export async function verifyContract(contract, ctx, deps = {}) {
  const results = [];
  const ids = Array.isArray(ctx.invariantIds) && ctx.invariantIds.length ? new Set(ctx.invariantIds) : null;
  for (const inv of contract.invariants || []) {
    if (ids && !ids.has(inv.id)) continue;
    results.push(await verifyInvariant(inv, ctx, deps));
  }
  return scoreReport(contract, results, { strict: Boolean(ctx.strict) });
}
