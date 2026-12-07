import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { splitCommand } from "../core/exec.js";
import {
  DETERMINISTIC_CLI_ENV,
  diffFsSnapshots,
  resolveCommandForSandbox,
  runSandboxedCommand,
  sha256Text,
  takeFsSnapshot,
  verifyFsEffects
} from "../core/fs-snapshot.js";
import { normalizeText, diffLines } from "../core/diff.js";
import { validateJsonSchema, queryJsonPath } from "../core/schema.js";
import { VibecodeError, errorMessage } from "../core/errors.js";
import { isInsideVaultDirectory, redactDeepValue, redactSensitiveText } from "../core/security.js";
import type {
  CommandExecResult,
  FsEffectEntry,
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  VerifyDeps
} from "../core/types.js";

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  _deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  const hasArgv = Array.isArray(ctx.targetArgv) && ctx.targetArgv.length > 0;
  const targetCmd = ctx.target;
  if (!hasArgv && !targetCmd) {
    throw new VibecodeError("TARGET_MISSING", "Missing --target \"<command>\" for CLI verification.");
  }

  const tokens = hasArgv ? [...ctx.targetArgv!] : splitCommand(targetCmd!);
  if (tokens.length === 0) throw new VibecodeError("TARGET_MISSING", "Invalid --target command");
  const resolvedTokens = resolveCommandForSandbox(tokens, ctx.cwd);
  const [target, ...baseArgs] = resolvedTokens;

  const input = invariant.input || {};
  const expected = invariant.expected || {};
  const modes = Array.isArray(expected.normalize) ? expected.normalize : [];
  const args = [...baseArgs, ...(Array.isArray(input.args) ? input.args : [])];

  const env: Record<string, string | undefined> = {
    ...DETERMINISTIC_CLI_ENV,
    ...(input.env || {})
  };
  const useFsDiff = ctx.fsDiff === true || input.fsDiff === true || Array.isArray(expected.fsEffects);
  const rawCwdInput = typeof input.cwd === "string" ? input.cwd.trim() : "";
  const cwd = rawCwdInput && rawCwdInput !== "." ? path.resolve(ctx.cwd || process.cwd(), rawCwdInput) : ctx.cwd;
  if ((rawCwdInput && isInsideVaultDirectory(rawCwdInput)) || (cwd && isInsideVaultDirectory(cwd))) {
    throw new VibecodeError("CONFIG_INVALID", "CLI invariant input.cwd must not point inside a holdout vault directory.");
  }

  const timeoutMs = input.timeoutMs || 20_000;
  let run: CommandExecResult;
  let actualEffects: FsEffectEntry[] | null = null;
  if (useFsDiff) {
    const fsSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-verify-fs-"));
    try {
      const before = takeFsSnapshot(fsSandbox);
      run = await runSandboxedCommand(target, args, {
        stdin: input.stdin,
        env,
        cwd: fsSandbox,
        timeoutMs,
        shell: input.shell === true
      });
      const after = takeFsSnapshot(fsSandbox);
      actualEffects = diffFsSnapshots(before, after);
    } finally {
      fs.rmSync(fsSandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } else {
    run = await runSandboxedCommand(target, args, {
      stdin: input.stdin,
      env,
      cwd,
      timeoutMs,
      shell: input.shell === true
    });
  }

  const failures: string[] = [];
  const diff: Record<string, unknown> = {};
  const stdout = normalizeText(run.stdout, modes);
  const stderr = normalizeText(run.stderr, modes);

  if (run.timedOut) {
    failures.push(`TIMEOUT: command exceeded ${timeoutMs}ms`);
  }
  if (run.error && run.exitCode === null) {
    failures.push(`EXEC_ERROR: ${run.error.message}`);
  }

  // exitCode
  if (expected.exitCode !== undefined) {
    const accepted: Array<number | null> = Array.isArray(expected.exitCode) ? expected.exitCode : [expected.exitCode];
    if (!accepted.includes(run.exitCode)) failures.push(`exitCode expected ${JSON.stringify(accepted)}, got ${run.exitCode}`);
  }

  // stdout assertions
  if (expected.stdoutExact !== undefined && expected.stdoutExact !== null) {
    const want = normalizeText(expected.stdoutExact, modes);
    if (want !== stdout) failures.push("stdoutExact mismatch");
  }
  for (const needle of expected.stdoutContains || []) {
    if (!stdout.includes(needle)) failures.push(`stdout missing ${JSON.stringify(needle)}`);
  }
  for (const needle of expected.stdoutNotContains || []) {
    if (stdout.includes(needle)) failures.push(`stdout unexpectedly contains ${JSON.stringify(needle)}`);
  }
  for (const pattern of expected.stdoutRegex || []) {
    try {
      if (!new RegExp(pattern).test(stdout)) failures.push(`stdout did not match /${pattern}/`);
    } catch (err: unknown) {
      failures.push(`invalid stdoutRegex: ${errorMessage(err)}`);
    }
  }

  // stderr assertions
  if (expected.stderrExact !== undefined && expected.stderrExact !== null) {
    const want = normalizeText(expected.stderrExact, modes);
    if (want !== stderr) failures.push("stderrExact mismatch");
  }
  for (const needle of expected.stderrContains || []) {
    if (!stderr.includes(needle)) failures.push(`stderr missing ${JSON.stringify(needle)}`);
  }
  if (expected.stderrNonEmpty === true && stderr.trim().length === 0) {
    failures.push("stderr expected to be non-empty");
  }

  // golden stdout diff
  if (expected.goldenStdout != null) {
    const golden = normalizeText(expected.goldenStdout, modes);
    const d = diffLines(golden, stdout, { context: 2, maxLines: 60 });
    if (!d.identical) {
      diff.goldenStdout = {
        ...d,
        unified: redactSensitiveText(d.unified)
      };
      failures.push(`stdout differs from golden (${d.added} added, ${d.removed} removed)`);
    }
  }

  // JSON Schema
  let parsed: unknown = null;
  let parseOk = false;
  const parseText = normalizeText(run.stdout, [...new Set([...modes, "ansi"])]);
  const trimmed = parseText.trim();
  if (trimmed) {
    try { parsed = JSON.parse(trimmed); parseOk = true; } catch { /* ignore */ }
  }
  if (expected.jsonSchema) {
    if (!parseOk) {
      failures.push("stdout is not valid JSON (required by jsonSchema assertion)");
    } else {
      const schemaErrors = validateJsonSchema(parsed, expected.jsonSchema, "$");
      if (schemaErrors.length) {
        for (const e of schemaErrors.slice(0, 10)) failures.push(`jsonSchema ${e.path}: ${e.message}`);
        diff.jsonSchema = redactDeepValue(schemaErrors);
      }
    }
  }
  const jsonPathDiffs: Array<Record<string, unknown>> = [];
  for (const assertion of expected.jsonPaths || []) {
    if (!parseOk) { failures.push(`jsonPath ${assertion.path}: stdout not JSON`); continue; }
    const q = queryJsonPath(parsed, assertion.path);
    if (!q.found) {
      failures.push(`jsonPath ${assertion.path}: not found`);
      jsonPathDiffs.push({ path: assertion.path, expected: assertion.equals, actual: undefined });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(assertion, "equals")) {
      const ok = JSON.stringify(q.value) === JSON.stringify(assertion.equals);
      if (!ok) {
        failures.push(`jsonPath ${assertion.path}: expected ${JSON.stringify(assertion.equals)}, got ${JSON.stringify(q.value)}`);
        jsonPathDiffs.push({ path: assertion.path, expected: assertion.equals, actual: q.value });
      }
    } else if (Object.prototype.hasOwnProperty.call(assertion, "matches")) {
      let re: RegExp;
      try {
        re = new RegExp(assertion.matches ?? "");
      } catch (err: unknown) {
        failures.push(`jsonPath ${assertion.path}: invalid matches regex: ${errorMessage(err)}`);
        jsonPathDiffs.push({ path: assertion.path, matches: assertion.matches, actual: q.value });
        continue;
      }
      if (!re.test(String(q.value))) {
        failures.push(`jsonPath ${assertion.path}: value ${JSON.stringify(q.value)} did not match /${assertion.matches}/`);
        jsonPathDiffs.push({ path: assertion.path, matches: assertion.matches, actual: q.value });
      }
    }
  }
  if (jsonPathDiffs.length > 0) diff.jsonPaths = redactDeepValue(jsonPathDiffs);

  if (useFsDiff && actualEffects !== null) {
    const fsResult = verifyFsEffects(expected.fsEffects || [], actualEffects, {
      normalizeCrlf: modes.includes("crlf")
    });
    failures.push(...fsResult.failures);
    if (fsResult.diffs.length > 0) {
      diff.fsEffects = redactDeepValue(fsResult.diffs);
    }
  }

  const safeFailures = failures.map((f) => redactSensitiveText(f));
  const hashStdout = normalizeText(run.stdout, modes.includes("crlf") ? modes : [...modes, "crlf", "ansi"]);
  const hashStderr = normalizeText(run.stderr, modes.includes("crlf") ? modes : [...modes, "crlf", "ansi"]);
  const hasOutput = hashStdout.length > 0 || hashStderr.length > 0;
  const candidateOutputHash = hasOutput
    ? sha256Text(JSON.stringify({ exitCode: run.exitCode, stdout: hashStdout, stderr: hashStderr }))
    : undefined;

  return {
    status: safeFailures.length === 0 ? "pass" : "fail",
    score: safeFailures.length === 0 ? 1 : 0,
    failures: safeFailures,
    ...(Object.keys(diff).length ? { diff } : {}),
    metrics: {
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      stdoutBytes: Buffer.byteLength(run.stdout || "", "utf8"),
      stderrBytes: Buffer.byteLength(run.stderr || "", "utf8"),
      ...(candidateOutputHash ? { candidateOutputHash } : {})
    }
  };
}
