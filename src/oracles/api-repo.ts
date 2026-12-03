import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { validateJsonSchema, queryJsonPath } from "../core/schema.js";
import { diffJsonSubset } from "../core/diff.js";
import { scanExportsFromText } from "../ingestors/api-repo.js";
import { mergeHeaders } from "../ingestors/trace.js";
import type {
  HttpResponseObservation,
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function fetchWithTimeout(
  url: string,
  { method = "GET", headers = {}, body, timeoutMs = 10000 }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponseObservation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
      signal: ctrl.signal
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    const headersObj: Record<string, string> = {};
    for (const [k, v] of res.headers.entries()) headersObj[k.toLowerCase()] = v;
    return { status: res.status, headers: headersObj, text, json };
  } finally {
    clearTimeout(t);
  }
}

function buildUrl(base: string, p: string, query?: Record<string, string | number | boolean>): string {
  const baseUrl = /^https?:\/\//i.test(base) ? base : `http://${base}`;
  const url = /^https?:\/\//i.test(p) ? new URL(p) : new URL(p, baseUrl);
  if (isObject(query)) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function verifyHttp(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <base-url> for HTTP verification.");
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const url = buildUrl(ctx.target, input.path || "/", input.query);
  const method = String(input.method || "GET").toUpperCase();
  const headers = mergeHeaders(isObject(input.headers) ? input.headers : undefined, ctx.headers);
  const timeoutMs = input.timeoutMs || 10000;
  const body = input.body ?? null;

  let obs: HttpResponseObservation;
  const started = Date.now();
  try {
    obs = await (deps.fetchWithTimeout || fetchWithTimeout)(url, { method, headers, body, timeoutMs });
  } catch (err: unknown) {
    return { status: "fail", score: 0, failures: [`request failed: ${errorMessage(err)}`], metrics: { url, method } };
  }
  const durationMs = Date.now() - started;

  const failures: string[] = [];
  const diff: Record<string, unknown> = {};

  if (expected.status !== undefined) {
    const accepted = Array.isArray(expected.status) ? expected.status : [expected.status];
    if (!accepted.includes(obs.status)) {
      failures.push(`status expected ${JSON.stringify(accepted)}, got ${obs.status}`);
    }
  }

  if (typeof expected.maxLatencyMs === "number" && durationMs > expected.maxLatencyMs) {
    failures.push(`latency ${durationMs}ms > maxLatencyMs ${expected.maxLatencyMs}ms`);
  }

  if (expected.bodyExact !== undefined && obs.text !== String(expected.bodyExact)) {
    failures.push("bodyExact mismatch");
  }
  if (expected.bodyContains !== undefined) {
    const needles = Array.isArray(expected.bodyContains) ? expected.bodyContains : [expected.bodyContains];
    for (const n of needles) {
      if (!obs.text.includes(String(n))) failures.push(`body missing ${JSON.stringify(n)}`);
    }
  }

  if (isObject(expected.headers)) {
    for (const [k, v] of Object.entries(expected.headers)) {
      const actual = obs.headers[String(k).toLowerCase()];
      if (actual === undefined) failures.push(`missing header ${k}`);
      else if (String(actual).toLowerCase() !== String(v).toLowerCase() && !String(actual).toLowerCase().includes(String(v).toLowerCase())) {
        failures.push(`header ${k} expected ${JSON.stringify(v)}, got ${JSON.stringify(actual)}`);
      }
    }
  }

  if (expected.jsonSchema) {
    if (obs.json === null) {
      failures.push("response is not valid JSON (required by jsonSchema assertion)");
    } else {
      const schemaErrors = validateJsonSchema(obs.json, expected.jsonSchema, "$");
      if (schemaErrors.length) {
        for (const e of schemaErrors.slice(0, 10)) failures.push(`jsonSchema ${e.path}: ${e.message}`);
        diff.jsonSchema = schemaErrors;
      }
    }
  }

  if (expected.jsonSubset !== undefined) {
    const subsetDiff = diffJsonSubset(expected.jsonSubset, obs.json, "$");
    if (subsetDiff.length) {
      for (const e of subsetDiff.slice(0, 10)) failures.push(`jsonSubset ${e.path}: expected ${JSON.stringify(e.expected)}, got ${JSON.stringify(e.actual)}`);
      diff.jsonSubset = subsetDiff;
    }
  }

  const jsonPathDiffs: Array<Record<string, unknown>> = [];
  for (const assertion of expected.jsonPaths || []) {
    if (obs.json === null) {
      failures.push(`jsonPath ${assertion.path}: response is not valid JSON`);
      jsonPathDiffs.push({ path: assertion.path, expected: assertion.equals, actual: undefined });
      continue;
    }
    const q = queryJsonPath(obs.json, assertion.path);
    if (!q.found) {
      failures.push(`jsonPath ${assertion.path}: not found`);
      jsonPathDiffs.push({ path: assertion.path, expected: assertion.equals, actual: undefined });
      continue;
    }
    let ok = true;
    if (Object.prototype.hasOwnProperty.call(assertion, "equals")) {
      ok = JSON.stringify(q.value) === JSON.stringify(assertion.equals);
    } else if (Object.prototype.hasOwnProperty.call(assertion, "matches")) {
      try {
        ok = new RegExp(assertion.matches ?? "").test(String(q.value));
      } catch (err: unknown) {
        const msg = errorMessage(err);
        failures.push(`jsonPath ${assertion.path}: invalid regex ${assertion.matches}: ${msg}`);
        jsonPathDiffs.push({ path: assertion.path, expected: assertion.matches, actual: q.value, error: msg });
        continue;
      }
    }
    if (!ok) {
      const expectedVal = Object.prototype.hasOwnProperty.call(assertion, "equals") ? assertion.equals : assertion.matches;
      failures.push(`jsonPath ${assertion.path}: expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(q.value)}`);
      jsonPathDiffs.push({ path: assertion.path, expected: expectedVal, actual: q.value });
    }
  }
  if (jsonPathDiffs.length > 0) diff.jsonPaths = jsonPathDiffs;

  const trimmedText = obs.text.trim();
  const candidateOutputHash = trimmedText.length > 0
    ? crypto.createHash("sha256").update(trimmedText, "utf8").digest("hex")
    : undefined;

  return {
    status: failures.length ? "fail" : "pass",
    score: failures.length ? 0 : 1,
    failures,
    ...(Object.keys(diff).length ? { diff } : {}),
    metrics: {
      url,
      method,
      status: obs.status,
      bytes: obs.text.length,
      durationMs,
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    }
  };
}

async function verifyRepoExports(invariant: Invariant, ctx: OracleContext, _deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <repo-dir> for repo verification.");
  const repoDir = path.resolve(ctx.cwd || process.cwd(), ctx.target);
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new VibecodeError("TARGET_MISSING", `Repo target not found: ${ctx.target}`);
  }
  const expected = invariant.expected || {};
  const failures: string[] = [];

  for (const rel of expected.filesPresent || []) {
    const abs = path.join(repoDir, rel);
    if (!fs.existsSync(abs)) failures.push(`missing file ${rel}`);
  }

  const modulePath = invariant.input?.modulePath || (expected.filesPresent || [])[0];
  if (Array.isArray(expected.exports) && expected.exports.length) {
    if (!modulePath) {
      failures.push("no modulePath provided for export verification");
    } else {
      const abs = path.join(repoDir, modulePath);
      if (!fs.existsSync(abs)) {
        failures.push(`module not found: ${modulePath}`);
      } else {
        const text = fs.readFileSync(abs, "utf8");
        const actual = scanExportsFromText(text);
        const actualNames = new Set(actual.map((e) => e.name));
        for (const exp of expected.exports) {
          if (!actualNames.has(exp.name)) failures.push(`missing export ${exp.name}`);
          else if (exp.kind && exp.kind !== "unknown") {
            const found = actual.find((e) => e.name === exp.name);
            if (found && found.kind !== "unknown" && found.kind !== exp.kind) failures.push(`export ${exp.name} kind expected ${exp.kind}, got ${found.kind}`);
          }
        }
      }
    }
  }

  return {
    status: failures.length ? "fail" : "pass",
    score: failures.length ? 0 : 1,
    failures,
    metrics: { repoDir }
  };
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (invariant.type === "http") return verifyHttp(invariant, ctx, deps);
  if (invariant.type === "repo_exports") return verifyRepoExports(invariant, ctx, deps);
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported api-repo invariant type: ${invariant.type}`);
}
