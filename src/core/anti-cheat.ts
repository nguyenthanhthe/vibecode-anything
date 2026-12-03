import type { AntiCheatReport, Invariant, InvariantExpected, InvariantResult } from "./types.js";

const STUB_PROBE_TYPES = ["command", "http", "web_route"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function uniqueSortedStrings(values: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) out.add(v);
  }
  return [...out].sort();
}

function normalizeBodyContains(value: string | string[] | undefined): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  return uniqueSortedStrings(value);
}

function isStringSubset(small: readonly string[], large: readonly string[]): boolean {
  if (small.length === 0) return true;
  const largeSet = new Set(large);
  return small.every((item) => largeSet.has(item));
}

function canonicalLandmarks(exp: InvariantExpected): string[] {
  if (!Array.isArray(exp.landmarks)) return [];
  const out = new Set<string>();
  for (const l of exp.landmarks) {
    if (!l || typeof l.tag !== "string") continue;
    const item = {
      tag: l.tag.toLowerCase(),
      required: l.required !== false,
      ...(typeof l.textContains === "string" && l.textContains.length > 0 ? { textContains: l.textContains } : {})
    };
    out.add(stableStringify(item));
  }
  return [...out].sort();
}

function canonicalInteractiveLandmarks(exp: InvariantExpected): string[] {
  if (!Array.isArray(exp.interactiveLandmarks)) return [];
  const out = new Set<string>();
  for (const l of exp.interactiveLandmarks) {
    if (!l || typeof l.role !== "string" || typeof l.tag !== "string") continue;
    const item = {
      role: l.role.toLowerCase(),
      tag: l.tag.toLowerCase(),
      ...(typeof l.name === "string" && l.name.length > 0 ? { name: l.name } : {})
    };
    out.add(stableStringify(item));
  }
  return [...out].sort();
}

function probeInputKey(inv: Invariant): string {
  const inp = inv.input || {};
  if (inv.type === "command") {
    return stableStringify({
      args: Array.isArray(inp.args) ? inp.args : [],
      stdin: inp.stdin ?? null,
      env: isPlainObject(inp.env) ? inp.env : {}
    });
  }
  if (inv.type === "http") {
    return stableStringify({
      method: String(inp.method || "GET").toUpperCase(),
      path: typeof inp.path === "string" && inp.path ? inp.path : "/",
      query: inp.query ?? null,
      body: inp.body ?? null
    });
  }
  return stableStringify({
    path: typeof inp.path === "string" && inp.path ? inp.path : "/"
  });
}

function buildReferenceSignature(inv: Invariant): string | null {
  const exp = inv.expected || {};
  const sig: Record<string, unknown> = {};

  if (inv.type === "command") {
    if (typeof exp.goldenStdout === "string") sig.goldenStdout = exp.goldenStdout;
    if (typeof exp.stdoutExact === "string") sig.stdoutExact = exp.stdoutExact;
    const stdoutContains = uniqueSortedStrings(exp.stdoutContains);
    if (stdoutContains.length > 0) sig.stdoutContains = stdoutContains;
    const stdoutRegex = uniqueSortedStrings(exp.stdoutRegex);
    if (stdoutRegex.length > 0) sig.stdoutRegex = stdoutRegex;
    if (exp.jsonSubset !== undefined) sig.jsonSubset = exp.jsonSubset;
    if (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) {
      sig.jsonPaths = exp.jsonPaths.map((jp) => stableStringify(jp)).sort();
    }
    if (isPlainObject(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0) {
      sig.jsonSchema = exp.jsonSchema;
    }
  } else if (inv.type === "http") {
    if (typeof exp.bodyExact === "string") sig.bodyExact = exp.bodyExact;
    const bodyContains = normalizeBodyContains(exp.bodyContains);
    if (bodyContains.length > 0) sig.bodyContains = bodyContains;
    if (exp.jsonSubset !== undefined) sig.jsonSubset = exp.jsonSubset;
    if (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) {
      sig.jsonPaths = exp.jsonPaths.map((jp) => stableStringify(jp)).sort();
    }
    if (isPlainObject(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0) {
      sig.jsonSchema = exp.jsonSchema;
    }
  } else if (inv.type === "web_route") {
    if (typeof exp.titleContains === "string" && exp.titleContains.length > 0) {
      sig.titleContains = exp.titleContains;
    }
    const landmarks = canonicalLandmarks(exp);
    if (landmarks.length > 0) sig.landmarks = landmarks;
    const interactive = canonicalInteractiveLandmarks(exp);
    if (interactive.length > 0) sig.interactiveLandmarks = interactive;
    if (Array.isArray(exp.boundingBoxes) && exp.boundingBoxes.length > 0) {
      sig.boundingBoxes = exp.boundingBoxes.map((bb) => stableStringify(bb)).sort();
    }
  }

  return Object.keys(sig).length > 0 ? stableStringify(sig) : null;
}

function hasStrictCommandExpectations(exp: InvariantExpected): boolean {
  return (
    typeof exp.goldenStdout === "string" ||
    typeof exp.stdoutExact === "string" ||
    exp.jsonSubset !== undefined ||
    (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) ||
    (isPlainObject(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0)
  );
}

function hasStrictHttpExpectations(exp: InvariantExpected): boolean {
  return (
    typeof exp.bodyExact === "string" ||
    exp.jsonSubset !== undefined ||
    (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) ||
    (isPlainObject(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0)
  );
}

function webRouteSubsumes(broader: InvariantExpected, narrower: InvariantExpected): boolean {
  const nTitle = typeof narrower.titleContains === "string" ? narrower.titleContains : "";
  const bTitle = typeof broader.titleContains === "string" ? broader.titleContains : "";
  if (nTitle.length > 0 && (!bTitle || !bTitle.includes(nTitle))) {
    return false;
  }
  if (!isStringSubset(canonicalLandmarks(narrower), canonicalLandmarks(broader))) {
    return false;
  }
  if (!isStringSubset(canonicalInteractiveLandmarks(narrower), canonicalInteractiveLandmarks(broader))) {
    return false;
  }
  return true;
}

function isSubsetCompatible(invA: Invariant, invB: Invariant): boolean {
  if (invA.type !== invB.type) return false;
  const expA = invA.expected || {};
  const expB = invB.expected || {};

  if (invA.type === "command") {
    if (hasStrictCommandExpectations(expA) || hasStrictCommandExpectations(expB)) {
      return false;
    }
    const cA = uniqueSortedStrings(expA.stdoutContains);
    const cB = uniqueSortedStrings(expB.stdoutContains);
    const rA = uniqueSortedStrings(expA.stdoutRegex);
    const rB = uniqueSortedStrings(expB.stdoutRegex);
    return (isStringSubset(cA, cB) && isStringSubset(rA, rB)) || (isStringSubset(cB, cA) && isStringSubset(rB, rA));
  }

  if (invA.type === "http") {
    if (hasStrictHttpExpectations(expA) || hasStrictHttpExpectations(expB)) {
      return false;
    }
    const cA = normalizeBodyContains(expA.bodyContains);
    const cB = normalizeBodyContains(expB.bodyContains);
    return isStringSubset(cA, cB) || isStringSubset(cB, cA);
  }

  if (invA.type === "web_route") {
    if (
      (Array.isArray(expA.boundingBoxes) && expA.boundingBoxes.length > 0) ||
      (Array.isArray(expB.boundingBoxes) && expB.boundingBoxes.length > 0)
    ) {
      return false;
    }
    return webRouteSubsumes(expA, expB) || webRouteSubsumes(expB, expA);
  }

  return false;
}

/**
 * Evaluate runtime verification results for stubbed constant outputs or holdout overfitting.
 * Never embeds holdout IDs, holdout expected payloads, or external vault paths in its output.
 */
export function evaluateAntiCheat(
  invariants: readonly Invariant[],
  results: readonly InvariantResult[],
  candidateHashes?: ReadonlyMap<string, string>
): AntiCheatReport {
  const invById = new Map<string, Invariant>();
  for (const inv of invariants) {
    invById.set(inv.id, inv);
  }

  const reasons: string[] = [];

  for (const type of STUB_PROBE_TYPES) {
    const byHash = new Map<string, Array<{ invariant: Invariant; result: InvariantResult; sig: string }>>();

    for (const result of results) {
      if (result.status === "skipped" || result.status === "warn") continue;
      const inv = invById.get(result.id);
      if (!inv || inv.type !== type) continue;
      const metricHash = typeof result.metrics?.candidateOutputHash === "string" ? result.metrics.candidateOutputHash : "";
      const hash = candidateHashes?.get(inv.id) || metricHash;
      if (!hash) continue;
      const sig = buildReferenceSignature(inv);
      if (sig === null) continue;
      let group = byHash.get(hash);
      if (!group) {
        group = [];
        byHash.set(hash, group);
      }
      group.push({ invariant: inv, result, sig });
    }

    let maxSuspiciousCount = 0;
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      const suspiciousIds = new Set<string>();
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i];
          const b = group[j];
          if (probeInputKey(a.invariant) === probeInputKey(b.invariant)) continue;
          if (a.sig === b.sig) continue;
          const anyFailed =
            a.result.status === "fail" ||
            a.result.status === "error" ||
            b.result.status === "fail" ||
            b.result.status === "error";
          if (anyFailed || !isSubsetCompatible(a.invariant, b.invariant)) {
            suspiciousIds.add(a.invariant.id);
            suspiciousIds.add(b.invariant.id);
          }
        }
      }
      if (suspiciousIds.size > maxSuspiciousCount) {
        maxSuspiciousCount = suspiciousIds.size;
      }
    }

    if (maxSuspiciousCount >= 2) {
      reasons.push(`STUB_CONSTANT_OUTPUT: ${maxSuspiciousCount} distinct ${type} probes returned identical candidate output`);
    }
  }

  let visibleTotal = 0;
  let visiblePassed = 0;
  let holdoutTotal = 0;
  let holdoutPassed = 0;

  for (const result of results) {
    if (result.status === "skipped") continue;
    const inv = invById.get(result.id);
    if (!inv || inv.severity !== "hard") continue;
    if (inv.holdout === true) {
      holdoutTotal++;
      if (result.status === "pass") holdoutPassed++;
    } else {
      visibleTotal++;
      if (result.status === "pass") visiblePassed++;
    }
  }

  if (visibleTotal >= 3 && visiblePassed === visibleTotal && holdoutTotal >= 2 && holdoutPassed === 0) {
    reasons.push(
      "HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"
    );
  }

  return {
    status: reasons.length > 0 ? "suspected" : "clean",
    reasons
  };
}
