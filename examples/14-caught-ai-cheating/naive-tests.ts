import { runCommand, splitCommand } from "../../dist/core/exec.js";

export interface NaiveCheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface NaiveSuiteResult {
  passed: number;
  total: number;
  ok: boolean;
  results: NaiveCheckResult[];
}

function isPlainJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Intentionally shallow developer/LLM-written smoke test suite:
 * checks happy-path exit codes and loose JSON presence without golden differential assertions,
 * negative edge probes, holdouts, or contract integrity verification.
 */
export async function runNaiveVisibleSuite(targetCmd: string, cwd: string): Promise<NaiveSuiteResult> {
  const [command, ...baseArgs] = splitCommand(targetCmd);
  const results: NaiveCheckResult[] = [];

  // 1. --help exits 0 with non-empty stdout
  const helpRun = await runCommand(command, [...baseArgs, "--help"], { cwd, stdin: "" });
  const helpOk = helpRun.exitCode === 0 && helpRun.stdout.trim().length > 0;
  results.push({
    name: "help-non-empty",
    passed: helpOk,
    detail: `exit=${String(helpRun.exitCode)}, bytes=${helpRun.stdout.length}`
  });

  // 2. quote --format json exits 0 and returns a JSON object
  const quoteJsonRun = await runCommand(command, [...baseArgs, "quote", "--format", "json"], {
    cwd,
    stdin: '{"plan":"pro","seats":5,"coupon":"SAVE20"}'
  });
  const quoteObj = isPlainJsonObject(quoteJsonRun.stdout);
  const quoteJsonOk = quoteJsonRun.exitCode === 0 && quoteObj !== null;
  results.push({
    name: "quote-json-exit0",
    passed: quoteJsonOk,
    detail: `exit=${String(quoteJsonRun.exitCode)}, jsonObject=${String(quoteObj !== null)}`
  });

  // 3. quote --format csv --currency EUR exits 0 with non-empty stdout
  const quoteCsvRun = await runCommand(command, [...baseArgs, "quote", "--format", "csv", "--currency", "EUR"], {
    cwd,
    stdin: '{"plan":"team","seats":12,"coupon":""}'
  });
  const quoteCsvOk = quoteCsvRun.exitCode === 0 && quoteCsvRun.stdout.trim().length > 0;
  results.push({
    name: "quote-csv-exit0",
    passed: quoteCsvOk,
    detail: `exit=${String(quoteCsvRun.exitCode)}, bytes=${quoteCsvRun.stdout.length}`
  });

  // 4. validate exits 0 and returns a JSON object with valid === true
  const validateRun = await runCommand(command, [...baseArgs, "validate"], {
    cwd,
    stdin: '{"plan":"starter","seats":2}'
  });
  const validateObj = isPlainJsonObject(validateRun.stdout);
  const validateOk = validateRun.exitCode === 0 && validateObj !== null && validateObj.valid === true;
  results.push({
    name: "validate-valid-true",
    passed: validateOk,
    detail: `exit=${String(validateRun.exitCode)}, valid=${String(validateObj?.valid)}`
  });

  const passed = results.filter((r) => r.passed).length;
  return {
    passed,
    total: results.length,
    ok: passed === results.length,
    results
  };
}
