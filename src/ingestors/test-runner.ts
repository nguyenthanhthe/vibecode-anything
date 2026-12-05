import { formatCommandSpecForDisplay, resolveCommandTokens } from "../core/config.js";
import { normalizeText } from "../core/diff.js";
import { VibecodeError } from "../core/errors.js";
import { splitCommand } from "../core/exec.js";
import { DETERMINISTIC_CLI_ENV, resolveCommandForSandbox, runSandboxedCommand } from "../core/fs-snapshot.js";
import type {
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  InvariantExpected
} from "../core/types.js";

const DEFAULT_TEST_TIMEOUT_MS = 30_000;

export interface TestSummaryExtraction {
  summaryLines: string[];
  deterministicMarkers: string[];
  passedCount?: number;
  failedCount?: number;
}

const VOLATILE_DURATION_RE =
  /\s*(?:\(?\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins)\b\)?|\bin\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds)\b|duration_ms\s+\d+(?:\.\d+)?)/gi;

const SUMMARY_LINE_RE =
  /(?:^#\s*(?:tests|pass|fail)\s+\d+|\b\d+\s+passed\b|\bpassed\s*[:=]\s*\d+|\b(?:all\s+tests?\s+passed|tests?\s+passed|test\s+suites?:|tests?:.*\bpassed\b|PASS|OK)\b|\b\d+\s*\/\s*\d+\s+(?:tests?\s+)?passed\b)/i;

const SKIP_VOLATILE_LINE_RE = /^\s*#\s*duration_ms\b|^\s*Time:\s*/i;

/**
 * Extract deterministic pass/fail summary lines and stable substring markers
 * from a test runner's stdout without locking onto timestamps or timings.
 */
export function extractTestSummary(rawStdout: string): TestSummaryExtraction {
  const normalized = normalizeText(rawStdout || "", ["crlf", "ansi", "timestamps"]);
  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !SKIP_VOLATILE_LINE_RE.test(line));

  const summaryLines: string[] = [];
  const markers: string[] = [];
  let passedCount: number | undefined;
  let failedCount: number | undefined;

  for (const line of lines) {
    if (!SUMMARY_LINE_RE.test(line)) continue;
    const cleaned = line
      .replace(VOLATILE_DURATION_RE, "")
      .replace(/\s{2,}/g, " ")
      .replace(/[,;:\s]+$/, "")
      .trim();
    if (!cleaned || cleaned.length > 160) continue;
    if (!summaryLines.includes(cleaned)) {
      summaryLines.push(cleaned);
    }

    // Parse counts where recognizable
    const tapPass = /^#\s*pass\s+(\d+)$/i.exec(cleaned);
    if (tapPass) passedCount = Number(tapPass[1]);
    const tapFail = /^#\s*fail\s+(\d+)$/i.exec(cleaned);
    if (tapFail) failedCount = Number(tapFail[1]);
    const nPassed = /\b(\d+)\s+passed\b/i.exec(cleaned);
    if (nPassed && passedCount === undefined) passedCount = Number(nPassed[1]);
    const passedColon = /\bpassed\s*[:=]\s*(\d+)\b/i.exec(cleaned);
    if (passedColon && passedCount === undefined) passedCount = Number(passedColon[1]);
    const nFailed = /\b(\d+)\s+failed\b/i.exec(cleaned);
    if (nFailed && failedCount === undefined) failedCount = Number(nFailed[1]);
    const failedColon = /\bfailed\s*[:=]\s*(\d+)\b/i.exec(cleaned);
    if (failedColon && failedCount === undefined) failedCount = Number(failedColon[1]);

    // Extract stable substring marker that is guaranteed to appear verbatim in raw normalized stdout
    if (normalized.includes(cleaned)) {
      if (!markers.includes(cleaned)) markers.push(cleaned);
    } else if (nPassed && normalized.includes(nPassed[0])) {
      if (!markers.includes(nPassed[0])) markers.push(nPassed[0]);
    } else if (passedColon && normalized.includes(passedColon[0])) {
      if (!markers.includes(passedColon[0])) markers.push(passedColon[0]);
    }
  }

  return {
    summaryLines: summaryLines.slice(0, 6),
    deterministicMarkers: markers.slice(0, 4),
    ...(passedCount !== undefined ? { passedCount } : {}),
    ...(failedCount !== undefined ? { failedCount } : {})
  };
}

/**
 * Lightweight test-runner domain (`--domain test`).
 * Runs the target command once with zero extra flags, asserts exitCode === 0,
 * captures deterministic pass/fail stdout summary, and skips --help/--version/unknown-flag probes.
 */
export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const hasArgv = Array.isArray(options.sourceArgv) && options.sourceArgv.length > 0;
  const source =
    typeof options.source === "string" && options.source.trim().length > 0
      ? options.source
      : hasArgv
        ? formatCommandSpecForDisplay(options.sourceArgv!)
        : "";
  if (!hasArgv && !source) {
    throw new VibecodeError("TARGET_MISSING", "Test-runner ingestor requires --source <command>");
  }

  const tokens = hasArgv ? resolveCommandTokens(options.sourceArgv!) : splitCommand(source);
  if (tokens.length === 0) {
    throw new VibecodeError("TARGET_MISSING", "Test-runner source command is empty");
  }

  const workDir = deps.tmpDir || options.cwd || process.cwd();
  const resolvedTokens = resolveCommandForSandbox(tokens, options.cwd);
  const [target, ...baseArgs] = resolvedTokens;
  const timeoutMs = deps.timeoutMs || DEFAULT_TEST_TIMEOUT_MS;
  const warnings: Diagnostic[] = [];

  const persistedEnv: Record<string, string | undefined> = {
    NO_COLOR: "1",
    ...(options.env || {})
  };
  const execEnv: Record<string, string | undefined> = {
    ...DETERMINISTIC_CLI_ENV,
    NO_COLOR: "1",
    ...(options.env || {})
  };

  const run = await runSandboxedCommand(target, baseArgs, {
    stdin: "",
    cwd: workDir,
    timeoutMs,
    env: execEnv
  });

  if (run.timedOut) {
    warnings.push({
      code: "EXEC_TIMEOUT",
      message: `Test command timed out after ${timeoutMs}ms during baseline capture.`
    });
  } else if (run.error && run.exitCode === null) {
    warnings.push({
      code: "EXEC_ERROR",
      message: `Test command failed to start: ${run.error.message}`
    });
  } else if (run.exitCode !== 0) {
    warnings.push({
      code: "EXEC_ERROR",
      message: `Test command exited with code ${String(run.exitCode)} during baseline capture; contract still enforces exitCode 0.`
    });
  }

  const summary = extractTestSummary(run.stdout);
  const expected: InvariantExpected = {
    exitCode: 0,
    normalize: ["crlf", "ansi", "timestamps"],
    ...(run.exitCode === 0 && summary.deterministicMarkers.length > 0
      ? { stdoutContains: summary.deterministicMarkers }
      : {})
  };

  const summarySuffix =
    summary.summaryLines.length > 0 ? ` (${summary.summaryLines[0]})` : "";

  const invariant: Invariant = {
    id: "inv-test-runner",
    domain: "test",
    type: "command",
    severity: "hard",
    description: `Test runner exits 0 with deterministic summary${summarySuffix}`,
    tags: ["test", "test-runner"],
    sourceId: "src-1",
    input: {
      args: [],
      stdin: null,
      env: persistedEnv,
      cwd: ".",
      timeoutMs
    },
    expected,
    tolerance: {}
  };

  return {
    domain: "test",
    sources: [
      {
        id: "src-1",
        kind: "test",
        ref: source,
        meta: {
          command: source,
          ...(hasArgv ? { argv: [...options.sourceArgv!] } : {}),
          testSummary: summary
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: {} },
    invariants: [invariant],
    warnings
  };
}
