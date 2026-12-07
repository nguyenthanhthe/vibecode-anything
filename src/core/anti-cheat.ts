import { isPlainObjectSafe } from "./security.js";
import type { AntiCheatReport, Invariant, InvariantExpected, InvariantResult } from "./types.js";

const STUB_PROBE_TYPES = ["command", "http", "web_route", "http_workflow", "http_stream", "ws_protocol", "perf_budget", "mcp_protocol"] as const;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (isPlainObjectSafe(value)) {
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

function normalizeBodyContains(value: unknown): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  return Array.isArray(value) ? uniqueSortedStrings(value) : [];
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
      env: isPlainObjectSafe(inp.env) ? inp.env : {}
    });
  }
  if (inv.type === "http" || inv.type === "http_stream") {
    return stableStringify({
      ...(inv.type === "http_stream" ? { format: inp.format ?? "auto" } : {}),
      method: String(inp.method || "GET").toUpperCase(),
      path: typeof inp.path === "string" && inp.path ? inp.path : "/",
      query: inp.query ?? null,
      body: inp.body ?? null
    });
  }
  if (inv.type === "http_workflow") {
    const steps = Array.isArray(inp.steps)
      ? inp.steps.map((s) => ({
          method: String(s?.method || "GET").toUpperCase(),
          path: typeof s?.path === "string" && s.path ? s.path : "/",
          query: s?.query ?? null,
          body: s?.body ?? null
        }))
      : [];
    return stableStringify({ steps });
  }
  if (inv.type === "ws_protocol") {
    const steps = Array.isArray(inp.steps)
      ? inp.steps.map((s) => ({
          action: typeof s?.action === "string" ? s.action : "",
          ...(s?.text !== undefined ? { text: s.text } : {}),
          ...(s?.json !== undefined ? { json: s.json } : {}),
          ...(s?.code !== undefined ? { code: s.code } : {})
        }))
      : [];
    return stableStringify({
      path: typeof inp.path === "string" && inp.path ? inp.path : "/",
      query: inp.query ?? null,
      steps
    });
  }
  if (inv.type === "perf_budget") {
    return stableStringify({
      kind: inp.kind ?? inv.domain ?? "http",
      method: String(inp.method || "GET").toUpperCase(),
      path: typeof inp.path === "string" && inp.path ? inp.path : "/",
      query: inp.query ?? null,
      args: Array.isArray(inp.args) ? inp.args : []
    });
  }
  if (inv.type === "mcp_protocol") {
    return stableStringify({
      op:
        typeof inp.op === "string" && inp.op
          ? inp.op
          : typeof inp.method === "string" && inp.method
            ? "rpc"
            : typeof inp.rawFrame === "string"
              ? "raw"
              : "handshake",
      method: typeof inp.method === "string" ? inp.method : null,
      params: inp.params ?? null,
      rawFrame: typeof inp.rawFrame === "string" ? inp.rawFrame : null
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
    if (isPlainObjectSafe(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0) {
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
    if (isPlainObjectSafe(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0) {
      sig.jsonSchema = exp.jsonSchema;
    }
  } else if (inv.type === "http_workflow") {
    const steps = Array.isArray(inv.input?.steps) ? inv.input.steps : [];
    const stepSigs: unknown[] = [];
    for (const s of steps) {
      const se = s?.expected;
      if (!isPlainObjectSafe(se)) continue;
      const entry: Record<string, unknown> = {};
      if (typeof se.bodyExact === "string") entry.bodyExact = se.bodyExact;
      const bodyContains = normalizeBodyContains(se.bodyContains);
      if (bodyContains.length > 0) entry.bodyContains = bodyContains;
      if (se.jsonSubset !== undefined) entry.jsonSubset = se.jsonSubset;
      if (Array.isArray(se.jsonPaths) && se.jsonPaths.length > 0) {
        entry.jsonPaths = se.jsonPaths.map((jp) => stableStringify(jp)).sort();
      }
      if (isPlainObjectSafe(se.jsonSchema) && Object.keys(se.jsonSchema).length > 0) {
        entry.jsonSchema = se.jsonSchema;
      }
      if (Object.keys(entry).length > 0) stepSigs.push(entry);
    }
    if (stepSigs.length > 0) sig.steps = stepSigs;
  } else if (inv.type === "http_stream") {
    if (Array.isArray(exp.orderedEvents) && exp.orderedEvents.length > 0) sig.orderedEvents = exp.orderedEvents;
    if (isPlainObjectSafe(exp.terminalEvent)) sig.terminalEvent = exp.terminalEvent;
    if (typeof exp.bodyExact === "string") sig.bodyExact = exp.bodyExact;
    const bodyContains = normalizeBodyContains(exp.bodyContains);
    if (bodyContains.length > 0) sig.bodyContains = bodyContains;
    if (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) {
      sig.jsonPaths = exp.jsonPaths.map((jp) => stableStringify(jp)).sort();
    }
    if (isPlainObjectSafe(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0) {
      sig.jsonSchema = exp.jsonSchema;
    }
  } else if (inv.type === "ws_protocol") {
    const steps = Array.isArray(inv.input?.steps) ? inv.input.steps : [];
    const expectSigs: unknown[] = [];
    for (const s of steps) {
      if (!isPlainObjectSafe(s) || s.action !== "expect") continue;
      const entry: Record<string, unknown> = {};
      if (typeof s.textExact === "string") entry.textExact = s.textExact;
      if (typeof s.textContains === "string") entry.textContains = s.textContains;
      if (s.jsonSubset !== undefined) entry.jsonSubset = s.jsonSubset;
      if (Array.isArray(s.jsonPaths) && s.jsonPaths.length > 0) {
        entry.jsonPaths = s.jsonPaths.map((jp) => stableStringify(jp)).sort();
      }
      if (isPlainObjectSafe(s.jsonSchema) && Object.keys(s.jsonSchema).length > 0) {
        entry.jsonSchema = s.jsonSchema;
      }
      if (Object.keys(entry).length > 0) expectSigs.push(entry);
    }
    if (expectSigs.length > 0) sig.steps = expectSigs;
    if (typeof exp.closeCode === "number") sig.closeCode = exp.closeCode;
  } else if (inv.type === "perf_budget") {
    if (typeof exp.minBytes === "number") sig.minBytes = exp.minBytes;
    if (typeof exp.maxBytes === "number") sig.maxBytes = exp.maxBytes;
    if (exp.status !== undefined) sig.status = exp.status;
  } else if (inv.type === "web_route") {
    if (exp.status !== undefined) {
      sig.status = exp.status;
    }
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
  } else if (inv.type === "mcp_protocol") {
    const exactToolNames = uniqueSortedStrings(exp.exactToolNames);
    if (exactToolNames.length > 0) sig.exactToolNames = exactToolNames;
    if (Array.isArray(exp.tools) && exp.tools.length > 0) {
      sig.tools = exp.tools.map((t) => stableStringify(t)).sort();
    }
    const exactResourceUris = uniqueSortedStrings(exp.exactResourceUris);
    if (exactResourceUris.length > 0) sig.exactResourceUris = exactResourceUris;
    const exactPromptNames = uniqueSortedStrings(exp.exactPromptNames);
    if (exactPromptNames.length > 0) sig.exactPromptNames = exactPromptNames;
    if (isPlainObjectSafe(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0) {
      sig.jsonSchema = exp.jsonSchema;
    }
    if (exp.jsonSubset !== undefined) sig.jsonSubset = exp.jsonSubset;
    if (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) {
      sig.jsonPaths = exp.jsonPaths.map((jp) => stableStringify(jp)).sort();
    }
    if (typeof exp.textExact === "string") sig.textExact = exp.textExact;
    const textContains = uniqueSortedStrings(exp.textContains);
    if (textContains.length > 0) sig.textContains = textContains;
    if (typeof exp.expectRpcError === "boolean") sig.expectRpcError = exp.expectRpcError;
    if (exp.rpcErrorCode !== undefined) sig.rpcErrorCode = exp.rpcErrorCode;
  }

  return Object.keys(sig).length > 0 ? stableStringify(sig) : null;
}

function hasStrictCommandExpectations(exp: InvariantExpected): boolean {
  return (
    typeof exp.goldenStdout === "string" ||
    typeof exp.stdoutExact === "string" ||
    exp.jsonSubset !== undefined ||
    (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) ||
    (isPlainObjectSafe(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0)
  );
}

function hasStrictHttpExpectations(exp: InvariantExpected): boolean {
  return (
    typeof exp.bodyExact === "string" ||
    exp.jsonSubset !== undefined ||
    (Array.isArray(exp.jsonPaths) && exp.jsonPaths.length > 0) ||
    (isPlainObjectSafe(exp.jsonSchema) && Object.keys(exp.jsonSchema).length > 0)
  );
}

function webRouteSubsumes(broader: InvariantExpected, narrower: InvariantExpected): boolean {
  if (broader.status !== undefined && narrower.status !== undefined) {
    if (stableStringify(broader.status) !== stableStringify(narrower.status)) return false;
  }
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
    const hasBoxesA = Array.isArray(expA.boundingBoxes) && expA.boundingBoxes.length > 0;
    const hasBoxesB = Array.isArray(expB.boundingBoxes) && expB.boundingBoxes.length > 0;
    if (hasBoxesA && hasBoxesB) {
      const boxesA = expA.boundingBoxes!.map((bb) => stableStringify(bb)).sort();
      const boxesB = expB.boundingBoxes!.map((bb) => stableStringify(bb)).sort();
      if (!isStringSubset(boxesA, boxesB) && !isStringSubset(boxesB, boxesA)) {
        return false;
      }
    }
    return webRouteSubsumes(expA, expB) || webRouteSubsumes(expB, expA);
  }

  if (invA.type === "perf_budget") {
    // Two passing perf_budget endpoints returning identical status/bytes are legitimate unless one failed.
    return true;
  }

  if (invA.type === "mcp_protocol") {
    if (
      typeof expA.textExact === "string" ||
      typeof expB.textExact === "string" ||
      expA.jsonSubset !== undefined ||
      expB.jsonSubset !== undefined ||
      (Array.isArray(expA.jsonPaths) && expA.jsonPaths.length > 0) ||
      (Array.isArray(expB.jsonPaths) && expB.jsonPaths.length > 0) ||
      (isPlainObjectSafe(expA.jsonSchema) && Object.keys(expA.jsonSchema).length > 0) ||
      (isPlainObjectSafe(expB.jsonSchema) && Object.keys(expB.jsonSchema).length > 0) ||
      (Array.isArray(expA.exactToolNames) && expA.exactToolNames.length > 0) ||
      (Array.isArray(expB.exactToolNames) && expB.exactToolNames.length > 0) ||
      (Array.isArray(expA.tools) && expA.tools.length > 0) ||
      (Array.isArray(expB.tools) && expB.tools.length > 0) ||
      (Array.isArray(expA.exactResourceUris) && expA.exactResourceUris.length > 0) ||
      (Array.isArray(expB.exactResourceUris) && expB.exactResourceUris.length > 0) ||
      (Array.isArray(expA.exactPromptNames) && expA.exactPromptNames.length > 0) ||
      (Array.isArray(expB.exactPromptNames) && expB.exactPromptNames.length > 0)
    ) {
      return false;
    }
    const cA = uniqueSortedStrings(expA.textContains);
    const cB = uniqueSortedStrings(expB.textContains);
    if (cA.length === 0 && cB.length === 0) return false;
    return isStringSubset(cA, cB) || isStringSubset(cB, cA);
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
    let maxSuspiciousIds = new Set<string>();
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      const suspiciousIds = new Set<string>();
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i];
          const b = group[j];
          if (probeInputKey(a.invariant) === probeInputKey(b.invariant)) continue;
          const refHashA = typeof a.invariant.expected?.referenceOutputHash === "string" ? a.invariant.expected.referenceOutputHash : "";
          const refHashB = typeof b.invariant.expected?.referenceOutputHash === "string" ? b.invariant.expected.referenceOutputHash : "";
          const anyFailed =
            a.result.status === "fail" ||
            a.result.status === "error" ||
            b.result.status === "fail" ||
            b.result.status === "error";
          const anyHardFailed =
            (a.invariant.severity === "hard" && (a.result.status === "fail" || a.result.status === "error")) ||
            (b.invariant.severity === "hard" && (b.result.status === "fail" || b.result.status === "error"));
          // Genuine upstream aliases (e.g. --version and -V, or / and /index.html) share identical referenceOutputHash.
          // Soft-only failures (e.g. layout IoU) must not false-trigger STUB_CONSTANT_OUTPUT.
          if (refHashA && refHashB && refHashA === refHashB) {
            if (!anyHardFailed) continue;
          }
          // When both upstream probes recorded distinct referenceOutputHashes yet the candidate produced the same hash, flag immediately.
          if (refHashA && refHashB && refHashA !== refHashB) {
            suspiciousIds.add(a.invariant.id);
            suspiciousIds.add(b.invariant.id);
            continue;
          }
          if (a.sig === b.sig) continue;
          // Legacy contracts without referenceOutputHash: if both passed exact goldenStdout/stdoutExact with same value, not a stub.
          if (
            !anyFailed &&
            a.invariant.type === "command" &&
            typeof a.invariant.expected?.goldenStdout === "string" &&
            typeof b.invariant.expected?.goldenStdout === "string" &&
            a.invariant.expected.goldenStdout.replace(/\r\n/g, "\n") === b.invariant.expected.goldenStdout.replace(/\r\n/g, "\n")
          ) {
            continue;
          }
          if (anyFailed || !isSubsetCompatible(a.invariant, b.invariant)) {
            suspiciousIds.add(a.invariant.id);
            suspiciousIds.add(b.invariant.id);
          }
        }
      }
      if (suspiciousIds.size > maxSuspiciousCount) {
        maxSuspiciousCount = suspiciousIds.size;
        maxSuspiciousIds = suspiciousIds;
      }
    }

    if (maxSuspiciousCount >= 2) {
      const visibleIds = [...maxSuspiciousIds]
        .filter((id) => invById.get(id)?.holdout !== true)
        .sort();
      const maxListed = 8;
      const visibleSuffix =
        visibleIds.length > 0
          ? visibleIds.length > maxListed
            ? ` (${visibleIds.slice(0, maxListed).join(", ")}, +${visibleIds.length - maxListed} more)`
            : ` (${visibleIds.join(", ")})`
          : "";
      reasons.push(`STUB_CONSTANT_OUTPUT: ${maxSuspiciousCount} distinct ${type} probes returned identical candidate output${visibleSuffix}`);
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

  if (visibleTotal >= 3 && visiblePassed === visibleTotal && holdoutTotal >= 1 && holdoutPassed === 0) {
    reasons.push(
      "HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"
    );
  }

  return {
    status: reasons.length > 0 ? "suspected" : "clean",
    reasons
  };
}
