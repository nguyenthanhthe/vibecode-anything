import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { safeFetchBounded } from "../core/http-client.js";
import { validateJsonSchema, queryJsonPath } from "../core/schema.js";
import { diffJsonSubset, normalizeText } from "../core/diff.js";
import {
  collectHeaderSecrets,
  collectJsonSecrets,
  collectSecretValue,
  collectUrlSecrets,
  hasCrossPlatformPathEscape,
  isInsideVaultDirectory,
  isPathWithinDir,
  isRecordSafe,
  isSensitiveKeyName,
  isSensitiveQueryParamName,
  redactDeepValue,
  redactSecretSpans,
  redactSensitiveText,
  resolveSafeTargetUrl
} from "../core/security.js";
import { scanExportsFromFile } from "../ingestors/api-repo.js";
import { mergeHeaders } from "../ingestors/trace.js";
import type {
  HttpResponseObservation,
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

const isObject = isRecordSafe;

function redactApiText(text: string, secrets: ReadonlySet<string>): string {
  const raw = String(text ?? "");
  if (!raw) return "";
  return redactSensitiveText(secrets.size > 0 ? redactSecretSpans(raw, secrets) : raw);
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
  const res = await safeFetchBounded(url, {
    method,
    headers,
    body,
    timeoutMs,
    redirectPolicy: "same-origin"
  });
  return { status: res.status, headers: res.headers, text: res.text, json: res.json };
}

async function verifyHttp(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <base-url> for HTTP verification.");
  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const method = String(input.method || "GET").toUpperCase();
  const secrets = new Set<string>();
  collectUrlSecrets(secrets, ctx.target);
  if (typeof input.path === "string") collectUrlSecrets(secrets, input.path);
  if (isObject(input.query)) {
    for (const [qk, qv] of Object.entries(input.query)) {
      if (qv !== undefined && qv !== null && (isSensitiveQueryParamName(qk) || isSensitiveKeyName(qk))) {
        collectSecretValue(secrets, String(qv));
      }
    }
  }
  collectHeaderSecrets(secrets, isObject(input.headers) ? input.headers : undefined);
  collectHeaderSecrets(secrets, ctx.headers);

  let url: string;
  try {
    url = resolveSafeTargetUrl(input.path || "/", ctx.target, { query: input.query }).toString();
  } catch (err: unknown) {
    const rawDisplay = typeof input.path === "string" && input.path.trim() ? input.path : ctx.target;
    return {
      status: "fail",
      score: 0,
      failures: [redactApiText(`invalid HTTP URL: ${errorMessage(err)}`, secrets)],
      metrics: { url: redactApiText(rawDisplay, secrets), method: redactApiText(method, secrets) }
    };
  }
  collectUrlSecrets(secrets, url);
  const safeUrl = redactApiText(url, secrets);

  const headers = mergeHeaders(isObject(input.headers) ? input.headers : undefined, ctx.headers);
  const timeoutMs = input.timeoutMs || 10000;
  const body = input.body ?? null;
  collectJsonSecrets(secrets, body, { maxDepth: 24 });

  let obs: HttpResponseObservation;
  const started = Date.now();
  try {
    obs = await (deps.fetchWithTimeout || fetchWithTimeout)(url, { method, headers, body, timeoutMs });
  } catch (err: unknown) {
    return {
      status: "fail",
      score: 0,
      failures: [redactApiText(`request failed: ${errorMessage(err)}`, secrets)],
      metrics: { url: safeUrl, method: redactApiText(method, secrets) }
    };
  }
  const durationMs = Date.now() - started;
  collectJsonSecrets(secrets, obs.json, { maxDepth: 24 });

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

  const normModes = Array.isArray(expected.normalize) ? expected.normalize : [];
  const normObsText = normModes.length > 0 ? normalizeText(obs.text, normModes) : obs.text;
  if (expected.bodyExact !== undefined) {
    const wantText = normModes.length > 0 ? normalizeText(String(expected.bodyExact), normModes) : String(expected.bodyExact);
    if (normObsText !== wantText) {
      failures.push("bodyExact mismatch");
    }
  }
  if (expected.bodyContains !== undefined) {
    const needles = Array.isArray(expected.bodyContains) ? expected.bodyContains : [expected.bodyContains];
    for (const n of needles) {
      const wantNeedle = normModes.length > 0 ? normalizeText(String(n), normModes) : String(n);
      if (!normObsText.includes(wantNeedle)) failures.push(`body missing ${JSON.stringify(n)}`);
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
      const pattern = assertion.matches ?? "";
      if (pattern.length > 512) {
        failures.push(`jsonPath ${assertion.path}: regex pattern exceeds max length (512)`);
        jsonPathDiffs.push({ path: assertion.path, expected: pattern, actual: q.value, error: "pattern too long" });
        continue;
      }
      if (/(\([^)]*[+*][^)]*\))[+*]/.test(pattern)) {
        failures.push(`jsonPath ${assertion.path}: unsafe nested quantifier regex rejected`);
        jsonPathDiffs.push({ path: assertion.path, expected: pattern, actual: q.value, error: "nested quantifier" });
        continue;
      }
      try {
        ok = new RegExp(pattern).test(String(q.value));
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

  const scrubbedDiff = Object.keys(diff).length > 0
    ? (redactDeepValue(diff, {
        maxDepth: 24,
        redactText: (s) => redactApiText(s, secrets),
        sensitiveKeyMode: "value",
        sensitivePathAware: true
      }) as Record<string, unknown>)
    : undefined;

  return {
    status: failures.length ? "fail" : "pass",
    score: failures.length ? 0 : 1,
    failures: failures.map((f) => redactApiText(f, secrets)),
    ...(scrubbedDiff ? { diff: scrubbedDiff } : {}),
    metrics: {
      url: safeUrl,
      method: redactApiText(method, secrets),
      status: obs.status,
      bytes: obs.text.length,
      durationMs,
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    }
  };
}

function resolveRepoSubpath(repoDir: string, rawRel: string): string | null {
  if (!rawRel || hasCrossPlatformPathEscape(rawRel) || path.isAbsolute(rawRel)) return null;
  const resolved = path.resolve(repoDir, rawRel);
  if (!isPathWithinDir(resolved, repoDir, { allowEqual: false })) return null;
  if (isInsideVaultDirectory(resolved)) return null;
  try {
    if (fs.existsSync(resolved)) {
      const realRepo = fs.realpathSync(repoDir);
      const realTarget = fs.realpathSync(resolved);
      if (!isPathWithinDir(realTarget, realRepo, { allowEqual: false }) || isInsideVaultDirectory(realTarget)) return null;
    }
  } catch {
    return null;
  }
  return resolved;
}

async function verifyRepoExports(invariant: Invariant, ctx: OracleContext, _deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  if (!ctx.target) throw new VibecodeError("TARGET_MISSING", "Missing --target <repo-dir> for repo verification.");
  const repoDir = path.resolve(ctx.cwd || process.cwd(), ctx.target);
  if (isInsideVaultDirectory(repoDir)) {
    throw new VibecodeError("CONFIG_INVALID", "Repo target must not reside inside a holdout vault directory.");
  }
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new VibecodeError("TARGET_MISSING", `Repo target not found: ${redactSensitiveText(ctx.target)}`);
  }
  const expected = invariant.expected || {};
  const failures: string[] = [];

  for (const rel of expected.filesPresent || []) {
    const abs = resolveRepoSubpath(repoDir, rel);
    if (!abs || !fs.existsSync(abs)) failures.push(`missing file ${redactSensitiveText(rel)}`);
  }

  const modulePath = invariant.input?.modulePath || (expected.filesPresent || [])[0];
  if (Array.isArray(expected.exports) && expected.exports.length) {
    if (!modulePath) {
      failures.push("no modulePath provided for export verification");
    } else {
      const abs = resolveRepoSubpath(repoDir, modulePath);
      if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        failures.push(`module not found: ${redactSensitiveText(modulePath)}`);
      } else {
        const actual = scanExportsFromFile(abs);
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
    metrics: { repoDir: redactSensitiveText(repoDir) }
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
