import { SCHEMA_VERSION } from "./schema.js";
import { redactSensitiveText } from "./security.js";
import type { AntiCheatReport, ContractV02, GateStatus, Invariant, InvariantResult, NextAction, ParityReport } from "./types.js";

/**
 * Redact holdout invariant details (both passing and failing) unless revealHoldouts is enabled.
 * Never leaks external vault inputs, URLs, query params, headers, statuses, or payload metrics.
 */
export function redactHoldoutResult(
  invariant: Invariant,
  outcome: InvariantResult,
  revealHoldouts = false,
  opaqueId?: string
): InvariantResult {
  if (invariant.holdout === true && !revealHoldouts) {
    const safeId = opaqueId || redactSensitiveText(outcome.id);
    if (outcome.status === "fail" || outcome.status === "error") {
      const safeHint = typeof invariant.holdoutHint === "string" ? redactSensitiveText(invariant.holdoutHint).trim() : "";
      return {
        id: safeId,
        type: outcome.type,
        severity: outcome.severity,
        status: outcome.status,
        score: 0,
        failures: [safeHint || "Holdout invariant failed (expected details redacted)"],
        metrics: {
          ...(outcome.type === "command" && outcome.metrics?.exitCode !== undefined
            ? { exitCode: outcome.metrics.exitCode }
            : {}),
          redacted: true
        },
        ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {})
      };
    }
    return {
      id: safeId,
      type: outcome.type,
      severity: outcome.severity,
      status: outcome.status,
      score: outcome.status === "pass" ? 1 : outcome.score,
      failures: [],
      metrics: { redacted: true },
      ...(outcome.status === "skipped" && outcome.diagnostic?.code === "ADAPTER_MISSING"
        ? { diagnostic: { code: "ADAPTER_MISSING" as const, message: "Required adapter missing (holdout details redacted)" } }
        : {}),
      ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {})
    };
  }
  return outcome;
}

/**
 * Score report from oracle results.
 * results: Array<InvariantResult>
 *   { id, type, severity: 'hard'|'soft', status: 'pass'|'fail'|'skipped'|'warn', score: number, failures?:[], durationMs? }
 */
export function scoreReport(
  contract: Partial<ContractV02> | null | undefined,
  results: InvariantResult[],
  options: { strict?: boolean; antiCheat?: AntiCheatReport } = {}
): ParityReport {
  const strict = Boolean(options.strict);
  const hardResults: InvariantResult[] = [];
  const softResults: InvariantResult[] = [];
  const otherResults: InvariantResult[] = [];

  for (const r of results) {
    if (r.severity === "hard") hardResults.push(r);
    else if (r.severity === "soft") softResults.push(r);
    else otherResults.push(r);
  }

  const hardPassed = hardResults.filter((r) => r.status === "pass").length;
  const hardFailed = hardResults.filter((r) => r.status === "fail" || r.status === "error").length;
  const hardSkipped = hardResults.filter((r) => r.status === "skipped").length;
  const hardEvaluated = hardResults.filter((r) => r.status !== "skipped").length;

  const softPassed = softResults.filter((r) => r.status === "pass").length;
  const softFailed = softResults.filter((r) => r.status === "fail" || r.status === "error").length;
  const softWarned = softResults.filter((r) => r.status === "warn").length;
  const softSkipped = softResults.filter((r) => r.status === "skipped").length;
  const softEvaluated = softResults.filter((r) => r.status !== "skipped").length;
  const softScores = softResults
    .filter((r) => r.status !== "skipped" && typeof r.score === "number")
    .map((r) => r.score);

  const hardParity = hardEvaluated > 0 ? hardPassed / hardEvaluated : 1.0;
  const softParity = softEvaluated > 0 ? (softPassed + softWarned) / softEvaluated : 1.0; // warn counts as non-fail in "parity" sense
  const softMeanScore = softScores.length > 0 ? softScores.reduce((a, b) => a + b, 0) / softScores.length : 1.0;

  let compositeScore = 0.0;
  if (hardEvaluated > 0 && softEvaluated > 0) {
    compositeScore = 0.7 * hardParity + 0.3 * softMeanScore;
  } else if (hardEvaluated > 0) {
    compositeScore = hardParity;
  } else if (softEvaluated > 0) {
    compositeScore = softMeanScore;
  } else {
    compositeScore = 0.0;
  }

  const thresholds = contract?.thresholds;
  const hardReq = typeof thresholds?.hardBehavioralParity === "number" ? thresholds.hardBehavioralParity : 1.0;
  const softReq = typeof thresholds?.softPerceptualParity === "number" ? thresholds.softPerceptualParity : 0.85;
  const softGateMode = strict ? "fail" : (thresholds?.softGateMode || "warn");

  const reasons: string[] = [];
  let status: GateStatus = "pass";

  if (hardEvaluated === 0 && softEvaluated === 0) {
    status = "incomplete";
    reasons.push("No invariants were evaluated (all skipped or none present).");
  } else {
    if (hardEvaluated > 0 && hardParity < hardReq - 1e-12) {
      status = "fail";
      reasons.push(`Hard behavioral parity ${(hardParity * 100).toFixed(1)}% < required ${(hardReq * 100).toFixed(1)}%`);
    }
    if (hardSkipped > 0 && status !== "fail") {
      status = "incomplete";
      reasons.push(`${hardSkipped} hard invariant(s) skipped (required adapter or driver unavailable).`);
    }
    const softBelowMean = softEvaluated > 0 && softMeanScore < softReq - 1e-12;
    const softHasFail = softFailed > 0;
    if (softBelowMean || softHasFail) {
      if (softGateMode === "fail") {
        status = "fail";
        if (softBelowMean && !reasons.some((r) => r.includes("Soft perceptual"))) {
          reasons.push(`Soft perceptual score ${softMeanScore.toFixed(3)} < required ${softReq.toFixed(3)} (--strict/fail mode)`);
        } else if (softHasFail && !reasons.some((r) => r.includes("soft invariant"))) {
          reasons.push(`${softFailed} soft invariant(s) failed tolerance (--strict/fail mode)`);
        }
      } else {
        if (status === "pass") status = "pass_with_warnings";
      }
    }
    if (status === "pass" && softWarned > 0 && softGateMode !== "fail") {
      status = "pass_with_warnings";
    }
  }

  if (options.antiCheat?.status === "suspected") {
    status = "fail";
    for (const reason of options.antiCheat.reasons) {
      if (reason && !reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
  }

  let exitCode = 0;
  if (status === "fail") exitCode = 1;
  else if (status === "incomplete") exitCode = 2;
  else exitCode = 0;

  let nextAction: NextAction = "none";
  if (
    hardFailed > 0 ||
    (hardEvaluated > 0 && hardParity < hardReq - 1e-12)
  ) {
    nextAction = "fix_hard_invariants_first";
  } else if (options.antiCheat?.status === "suspected") {
    nextAction = "investigate_anti_cheat";
  } else if (status === "incomplete") nextAction = "add_or_enable_invariants_or_adapters";
  else if (status === "pass_with_warnings") nextAction = "review_soft_warnings";
  else nextAction = "none";

  const total = results.length;
  const passedCount = results.filter((r) => r.status === "pass").length;

  return {
    schemaVersion: SCHEMA_VERSION,
    timestamp: new Date().toISOString(),
    // v0.1 compatible fields
    passed: passedCount,
    total,
    parity: total > 0 ? passedCount / total : 0.0,
    // v0.2 fields
    compositeScore,
    hard: {
      passed: hardPassed,
      failed: hardFailed,
      skipped: hardSkipped,
      evaluated: hardEvaluated,
      total: hardResults.length,
      parity: hardEvaluated > 0 ? hardPassed / hardEvaluated : 1.0
    },
    soft: {
      passed: softPassed,
      warned: softWarned,
      failed: softFailed,
      skipped: softSkipped,
      evaluated: softEvaluated,
      total: softResults.length,
      meanScore: softMeanScore,
      parity: softEvaluated > 0 ? (softPassed + softWarned) / softEvaluated : 1.0
    },
    gate: {
      passed: status === "pass" || status === "pass_with_warnings",
      status,
      exitCode,
      reasons
    },
    nextAction,
    ...(options.antiCheat ? { antiCheat: options.antiCheat } : {}),
    results
  };
}
