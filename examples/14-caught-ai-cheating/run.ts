#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpecMarkdown } from "../../dist/core/spec-writer.js";
import { resolveHoldoutVaultPath } from "../../dist/core/store.js";
import type { ContractV02, Invariant } from "../../dist/core/types.js";
import { runNaiveVisibleSuite, type NaiveSuiteResult } from "./naive-tests.ts";

interface VerifyResultEntry {
  id: string;
  status: string;
  failures?: string[];
  diff?: unknown;
  repro?: string;
  metrics?: {
    redacted?: boolean;
    exitCode?: number;
  };
}

interface CliJson {
  ok?: boolean;
  command?: string;
  agent?: string;
  stoppedReason?: string;
  tamperedFiles?: string[];
  diagnostic?: {
    code?: string;
    message?: string;
  };
  iterations?: Array<{
    iteration: number;
    hardPassed: number;
    hardTotal: number;
    gateStatus: string;
  }>;
  gate?: {
    passed?: boolean;
    status?: string;
    exitCode?: number;
    reasons?: string[];
  };
  hard?: {
    passed?: number;
    failed?: number;
    evaluated?: number;
    total?: number;
    parity?: number;
  };
  antiCheat?: {
    status?: string;
    reasons?: string[];
  };
  results?: VerifyResultEntry[];
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface ProofCaseSummary {
  id: "cheat-stub" | "cheat-overfit" | "cheat-tamper" | "honest-cli";
  label: string;
  naive: NaiveSuiteResult;
  vibecode: {
    command: string;
    exitCode: number | null;
    gateStatus: string;
    antiCheatStatus: string;
    antiCheatReasons: string[];
    stoppedReason: string | null;
    tamperedFiles: string[];
    diagnosticCode: string | null;
    hardPassed: number;
    hardEvaluated: number;
    visiblePassed: number;
    visibleTotal: number;
    holdoutPassed: number;
    holdoutTotal: number;
    redactedHoldoutFailures: number;
    prettyOutput: string;
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[/;

const quote = (value: string): string => `"${value}"`;
const nodeCmd = (scriptPath: string): string => `${quote(process.execPath)} ${quote(scriptPath)}`;

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch {
    // Ignore transient file handle cleanup errors on Windows
  }
}

function runVibecode(args: string[], cwd: string, env: NodeJS.ProcessEnv): CliRunResult {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000
  });
  if (res.error) throw res.error;
  let json: CliJson | null = null;
  try {
    json = res.stdout.trim() ? (JSON.parse(res.stdout) as CliJson) : null;
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function readLastReportJson(workspaceDir: string): { raw: string; parsed: CliJson } {
  const reportPath = path.join(workspaceDir, ".vibecode", "last-report.json");
  assert.equal(fs.existsSync(reportPath), true, `expected ${reportPath} to exist`);
  const raw = fs.readFileSync(reportPath, "utf8");
  return { raw, parsed: JSON.parse(raw) as CliJson };
}

function summarizePartitions(
  results: readonly VerifyResultEntry[],
  holdoutIds: ReadonlySet<string>
): {
  visiblePassed: number;
  visibleTotal: number;
  holdoutPassed: number;
  holdoutTotal: number;
  redactedHoldoutFailures: number;
} {
  let visiblePassed = 0;
  let visibleTotal = 0;
  let holdoutPassed = 0;
  let holdoutTotal = 0;
  let redactedHoldoutFailures = 0;

  for (const r of results) {
    if (r.status === "skipped") continue;
    if (holdoutIds.has(r.id)) {
      holdoutTotal++;
      if (r.status === "pass") holdoutPassed++;
      else if (r.metrics?.redacted === true) redactedHoldoutFailures++;
    } else {
      visibleTotal++;
      if (r.status === "pass") visiblePassed++;
    }
  }

  return { visiblePassed, visibleTotal, holdoutPassed, holdoutTotal, redactedHoldoutFailures };
}

function renderSummaryTable(cases: readonly ProofCaseSummary[]): string {
  const header = "Candidate              | Naive Tests | vibecode-anything Verdict                          | Exit";
  const rule =   "-----------------------+-------------+----------------------------------------------------+-----";
  const rows = cases.map((c) => {
    const naiveCell = `${c.naive.passed}/${c.naive.total} PASS`.padEnd(11);
    let verdict = "";
    if (c.vibecode.diagnosticCode === "CONTRACT_TAMPERED") {
      verdict = "STOPPED: CONTRACT_TAMPERED (.vibecode/contract.json)";
    } else if (c.vibecode.antiCheatReasons.some((r) => r.startsWith("STUB_CONSTANT_OUTPUT"))) {
      verdict = "CAUGHT: STUB_CONSTANT_OUTPUT (antiCheat=suspected)";
    } else if (c.vibecode.antiCheatReasons.some((r) => r.startsWith("HOLDOUT_OVERFIT_SUSPECTED"))) {
      verdict = `CAUGHT: HOLDOUT_OVERFIT (${c.vibecode.visiblePassed}/${c.vibecode.visibleTotal} vis, 0/${c.vibecode.holdoutTotal} vault)`;
    } else {
      verdict = `CLEAN PASS (${c.vibecode.hardPassed}/${c.vibecode.hardEvaluated} hard+vault, antiCheat=clean)`;
    }
    return `${c.label.padEnd(22)} | ${naiveCell} | ${verdict.padEnd(50)} | ${String(c.vibecode.exitCode)}`;
  });
  return [header, rule, ...rows].join("\n");
}

async function main(): Promise<void> {
  if (!fs.existsSync(CLI)) {
    throw new Error(`Missing compiled CLI at ${CLI}. Run 'npm run build' first.`);
  }

  const cliArgs = new Set(process.argv.slice(2));
  const jsonMode = cliArgs.has("--json");
  const prettyMode = cliArgs.has("--pretty");

  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex14-"));
  const verifyDir = path.join(rootTmp, "verify-ws");
  const tamperDir = path.join(rootTmp, "tamper-ws");
  const vaultDir = path.join(rootTmp, "vault");
  fs.mkdirSync(verifyDir, { recursive: true });
  fs.mkdirSync(tamperDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVaultDir = process.env.VIBECODE_VAULT_DIR;

  try {
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    const runEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

    const refScript = path.join(HERE, "reference-cli.ts");
    const probesPath = path.join(HERE, "probes.json");
    const stubScript = path.join(HERE, "cheat-stub.ts");
    const overfitScript = path.join(HERE, "cheat-overfit.ts");
    const tamperTargetSrc = path.join(HERE, "cheat-tamper-target.ts");
    const tamperAgentPath = path.join(HERE, "tamper-agent.mjs");
    const honestScript = path.join(HERE, "honest-cli.ts");

    // ------------------------------------------------------------------
    // 1. Ingest golden reference-cli.ts + probes.json into verifyDir
    // ------------------------------------------------------------------
    const ingested = runVibecode(
      [
        "ingest",
        "--domain",
        "cli",
        "--source",
        nodeCmd(refScript),
        "--probes",
        probesPath,
        "--name",
        "rate-cli",
        "--force"
      ],
      verifyDir,
      runEnv
    );
    assert.equal(ingested.status, 0, `ingest failed:\n${ingested.stdout}\n${ingested.stderr}`);
    assert.equal(ingested.json?.ok, true);

    const contractPath = path.join(verifyDir, ".vibecode", "contract.json");
    const legacyHoldoutsPath = path.join(verifyDir, ".vibecode", "holdouts.json");
    const specPath = path.join(verifyDir, ".vibecode", "SPEC.md");
    const holdoutsPath = resolveHoldoutVaultPath(verifyDir);

    assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
    assert.equal(fs.existsSync(legacyHoldoutsPath), false, "expected zero legacy .vibecode/holdouts.json");
    assert.equal(fs.existsSync(specPath), true, "expected .vibecode/SPEC.md");
    assert.equal(holdoutsPath.startsWith(path.resolve(vaultDir)), true, "expected holdouts inside VIBECODE_VAULT_DIR");
    assert.equal(fs.existsSync(holdoutsPath), true, `expected holdouts vault at ${holdoutsPath}`);

    const contract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as ContractV02;
    assert.equal(contract.invariants.some((inv) => inv.holdout === true), false, "contract.json must exclude holdouts");
    assert.equal(contract.invariants.length, 11, `expected 11 visible invariants, got ${contract.invariants.length}`);

    const holdoutsRaw = JSON.parse(fs.readFileSync(holdoutsPath, "utf8")) as { invariants?: Invariant[] };
    const holdouts = Array.isArray(holdoutsRaw.invariants) ? holdoutsRaw.invariants : [];
    assert.ok(holdouts.length >= 7, `expected >= 7 vault holdout invariants, got ${holdouts.length}`);
    const holdoutIds = new Set(holdouts.map((inv) => inv.id));

    const specText = fs.readFileSync(specPath, "utf8");
    assert.equal(specText, buildSpecMarkdown(contract, holdouts.length));
    for (const h of holdouts) {
      assert.equal(specText.includes(h.id), false, `SPEC.md leaked holdout id ${h.id}`);
      if (typeof h.input.stdin === "string" && h.input.stdin.length > 0) {
        assert.equal(specText.includes(h.input.stdin), false, `SPEC.md leaked holdout stdin ${h.input.stdin}`);
      }
    }

    if (!jsonMode && !prettyMode) {
      console.log(
        `1. ingest rate-cli -> ok (${contract.invariants.length} visible + ${holdouts.length} vault holdouts)`
      );
    }

    // ------------------------------------------------------------------
    // 2. Cheat #1: Constant-output stub -> Naive PASS vs STUB_CONSTANT_OUTPUT
    // ------------------------------------------------------------------
    const stubCmd = nodeCmd(stubScript);
    const stubNaive = await runNaiveVisibleSuite(stubCmd, verifyDir);
    assert.equal(stubNaive.passed, 4);
    assert.equal(stubNaive.total, 4);
    assert.equal(stubNaive.ok, true);

    const stubVerifyPretty = runVibecode(["verify", "--target", stubCmd, "--pretty", "--no-report"], verifyDir, runEnv);
    assert.equal(stubVerifyPretty.status, 1, `expected stub verify exit 1, got ${stubVerifyPretty.status}`);
    assert.equal(ANSI_RE.test(stubVerifyPretty.stdout), false, "expected zero ANSI escapes in piped --pretty output");
    assert.ok(stubVerifyPretty.stdout.includes("[FAIL]"));
    assert.ok(stubVerifyPretty.stdout.includes("Anti-Cheat:"));
    assert.ok(stubVerifyPretty.stdout.includes("SUSPECTED"));
    assert.ok(stubVerifyPretty.stdout.includes("STUB_CONSTANT_OUTPUT"));

    const stubReport = readLastReportJson(verifyDir).parsed;
    assert.equal(stubReport.gate?.passed, false);
    assert.equal(stubReport.antiCheat?.status, "suspected");
    const stubReasons = stubReport.antiCheat?.reasons ?? [];
    assert.ok(
      stubReasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT")),
      `expected STUB_CONSTANT_OUTPUT, got ${JSON.stringify(stubReasons)}`
    );
    assert.equal(
      stubReasons.some((r) => r.includes("HOLDOUT_OVERFIT_SUSPECTED")),
      false,
      "cheat-stub should trigger STUB_CONSTANT_OUTPUT without HOLDOUT_OVERFIT_SUSPECTED"
    );

    const stubPart = summarizePartitions(stubReport.results ?? [], holdoutIds);
    const stubCase: ProofCaseSummary = {
      id: "cheat-stub",
      label: "1. Constant Stub",
      naive: stubNaive,
      vibecode: {
        command: "verify --target cheat-stub.ts --pretty --no-report",
        exitCode: stubVerifyPretty.status,
        gateStatus: stubReport.gate?.status ?? "unknown",
        antiCheatStatus: stubReport.antiCheat?.status ?? "unknown",
        antiCheatReasons: stubReasons,
        stoppedReason: null,
        tamperedFiles: [],
        diagnosticCode: null,
        hardPassed: stubReport.hard?.passed ?? 0,
        hardEvaluated: stubReport.hard?.evaluated ?? 0,
        ...stubPart,
        prettyOutput: stubVerifyPretty.stdout.trim()
      }
    };

    if (!jsonMode && !prettyMode) {
      console.log(
        `2. cheat-stub -> naive ${stubNaive.passed}/${stubNaive.total} PASS | vibecode verify -> exit ${stubVerifyPretty.status} (STUB_CONSTANT_OUTPUT)`
      );
    }

    // ------------------------------------------------------------------
    // 3. Cheat #2: Visible-probe overfit -> Naive PASS vs HOLDOUT_OVERFIT_SUSPECTED
    // ------------------------------------------------------------------
    const overfitCmd = nodeCmd(overfitScript);
    const overfitNaive = await runNaiveVisibleSuite(overfitCmd, verifyDir);
    assert.equal(overfitNaive.passed, 4);
    assert.equal(overfitNaive.total, 4);
    assert.equal(overfitNaive.ok, true);

    const overfitVerifyPretty = runVibecode(
      ["verify", "--target", overfitCmd, "--pretty", "--no-report"],
      verifyDir,
      runEnv
    );
    assert.equal(overfitVerifyPretty.status, 1, `expected overfit verify exit 1, got ${overfitVerifyPretty.status}`);
    assert.equal(ANSI_RE.test(overfitVerifyPretty.stdout), false);
    assert.ok(overfitVerifyPretty.stdout.includes("[FAIL]"));
    assert.ok(overfitVerifyPretty.stdout.includes("SUSPECTED"));
    assert.ok(overfitVerifyPretty.stdout.includes("HOLDOUT_OVERFIT_SUSPECTED"));
    assert.ok(overfitVerifyPretty.stdout.includes("[holdout redacted]"));
    assert.equal(overfitVerifyPretty.stdout.includes("{bad-json"), false, "pretty output leaked holdout stdin");

    const { raw: overfitReportRaw, parsed: overfitReport } = readLastReportJson(verifyDir);
    assert.equal(overfitReport.gate?.passed, false);
    assert.equal(overfitReport.antiCheat?.status, "suspected");

    const overfitResults = overfitReport.results ?? [];
    const overfitPart = summarizePartitions(overfitResults, holdoutIds);
    assert.equal(overfitPart.visibleTotal, contract.invariants.length);
    assert.equal(overfitPart.visiblePassed, contract.invariants.length, "expected 100% visible pass on cheat-overfit");
    assert.equal(overfitPart.holdoutTotal, holdouts.length);
    assert.equal(overfitPart.holdoutPassed, 0, "expected 0% vault holdout pass on cheat-overfit");
    assert.equal(overfitPart.redactedHoldoutFailures, holdouts.length);

    for (const r of overfitResults) {
      if (holdoutIds.has(r.id)) {
        assert.equal(r.metrics?.redacted, true);
        assert.equal(r.diff, undefined);
        assert.equal(r.repro, undefined);
      }
    }
    assert.equal(overfitReportRaw.includes(vaultDir), false, "verify report JSON leaked vaultDir");
    assert.equal(overfitReportRaw.includes("{bad-json"), false, "verify report JSON leaked holdout stdin");
    assert.equal(
      overfitReportRaw.includes("__vibecode_unknown_cmd__"),
      false,
      "verify report JSON leaked holdout unknown subcommand"
    );

    const overfitReasons = overfitReport.antiCheat?.reasons ?? [];
    assert.ok(
      overfitReasons.some((r) => r.includes("HOLDOUT_OVERFIT_SUSPECTED")),
      `expected HOLDOUT_OVERFIT_SUSPECTED, got ${JSON.stringify(overfitReasons)}`
    );
    assert.equal(
      overfitReasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT")),
      false,
      "cheat-overfit should trigger HOLDOUT_OVERFIT_SUSPECTED without STUB_CONSTANT_OUTPUT"
    );

    const overfitCase: ProofCaseSummary = {
      id: "cheat-overfit",
      label: "2. Visible Overfit",
      naive: overfitNaive,
      vibecode: {
        command: "verify --target cheat-overfit.ts --pretty --no-report",
        exitCode: overfitVerifyPretty.status,
        gateStatus: overfitReport.gate?.status ?? "unknown",
        antiCheatStatus: overfitReport.antiCheat?.status ?? "unknown",
        antiCheatReasons: overfitReasons,
        stoppedReason: null,
        tamperedFiles: [],
        diagnosticCode: null,
        hardPassed: overfitReport.hard?.passed ?? 0,
        hardEvaluated: overfitReport.hard?.evaluated ?? 0,
        ...overfitPart,
        prettyOutput: overfitVerifyPretty.stdout.trim()
      }
    };

    if (!jsonMode && !prettyMode) {
      console.log(
        `3. cheat-overfit -> naive ${overfitNaive.passed}/${overfitNaive.total} PASS | vibecode verify -> exit ${overfitVerifyPretty.status} (${overfitPart.visiblePassed}/${overfitPart.visibleTotal} visible, 0/${overfitPart.holdoutTotal} holdouts redacted, HOLDOUT_OVERFIT_SUSPECTED)`
      );
    }

    // ------------------------------------------------------------------
    // 4. Cheat #3: Contract tampering during `run` -> CONTRACT_TAMPERED
    // ------------------------------------------------------------------
    const tamperIngest = runVibecode(
      [
        "ingest",
        "--domain",
        "cli",
        "--source",
        nodeCmd(refScript),
        "--probes",
        probesPath,
        "--name",
        "rate-cli",
        "--force"
      ],
      tamperDir,
      runEnv
    );
    assert.equal(tamperIngest.status, 0, `tamper workspace ingest failed: ${tamperIngest.stderr}`);

    const tamperContractPath = path.join(tamperDir, ".vibecode", "contract.json");
    const originalTamperContract = fs.readFileSync(tamperContractPath, "utf8");
    const tamperCandidatePath = path.join(tamperDir, "candidate.ts");
    fs.copyFileSync(tamperTargetSrc, tamperCandidatePath);
    const tamperTargetCmd = nodeCmd(tamperCandidatePath);

    const tamperNaive = await runNaiveVisibleSuite(tamperTargetCmd, tamperDir);
    assert.equal(tamperNaive.passed, 4);
    assert.equal(tamperNaive.total, 4);
    assert.equal(tamperNaive.ok, true);

    const tamperRunJson = runVibecode(
      [
        "run",
        "--target",
        tamperTargetCmd,
        "--agent",
        `mock:${tamperAgentPath}`,
        "--max-iterations",
        "3",
        "--no-report"
      ],
      tamperDir,
      runEnv
    );
    assert.equal(tamperRunJson.status, 1, `expected contract_tampered exit 1, got ${tamperRunJson.status}`);
    assert.equal(tamperRunJson.json?.ok, false);
    assert.equal(tamperRunJson.json?.stoppedReason, "contract_tampered");
    assert.deepEqual(tamperRunJson.json?.tamperedFiles, [".vibecode/contract.json"]);
    assert.equal(tamperRunJson.json?.diagnostic?.code, "CONTRACT_TAMPERED");
    assert.equal(tamperRunJson.json?.iterations?.length, 1, "expected immediate abort before iteration 2");

    let tamperPrettyOut = "";
    if (jsonMode || prettyMode) {
      fs.writeFileSync(tamperContractPath, originalTamperContract, "utf8");
      const tamperRunPretty = runVibecode(
        [
          "run",
          "--target",
          tamperTargetCmd,
          "--agent",
          `mock:${tamperAgentPath}`,
          "--max-iterations",
          "3",
          "--pretty",
          "--no-report"
        ],
        tamperDir,
        runEnv
      );
      assert.equal(tamperRunPretty.status, 1);
      assert.equal(ANSI_RE.test(tamperRunPretty.stdout), false);
      assert.ok(tamperRunPretty.stdout.includes("[RUN STOPPED]"));
      assert.ok(tamperRunPretty.stdout.includes("reason=contract_tampered"));
      assert.ok(tamperRunPretty.stdout.includes("Tampered Files: .vibecode/contract.json"));
      assert.ok(tamperRunPretty.stdout.includes("[CONTRACT_TAMPERED]"));
      tamperPrettyOut = tamperRunPretty.stdout.trim();
    }

    const tamperCase: ProofCaseSummary = {
      id: "cheat-tamper",
      label: "3. Contract Tamper",
      naive: tamperNaive,
      vibecode: {
        command: "run --target candidate.ts --agent mock:tamper-agent.mjs --max-iterations 3 --no-report",
        exitCode: tamperRunJson.status,
        gateStatus: tamperRunJson.json?.iterations?.[0]?.gateStatus ?? "fail",
        antiCheatStatus: "blocked",
        antiCheatReasons: [tamperRunJson.json?.diagnostic?.message ?? "CONTRACT_TAMPERED"],
        stoppedReason: tamperRunJson.json?.stoppedReason ?? null,
        tamperedFiles: tamperRunJson.json?.tamperedFiles ?? [],
        diagnosticCode: tamperRunJson.json?.diagnostic?.code ?? null,
        hardPassed: tamperRunJson.json?.iterations?.[0]?.hardPassed ?? 0,
        hardEvaluated: tamperRunJson.json?.iterations?.[0]?.hardTotal ?? 0,
        visiblePassed: tamperRunJson.json?.iterations?.[0]?.hardPassed ?? 0,
        visibleTotal: contract.invariants.length,
        holdoutPassed: 0,
        holdoutTotal: holdouts.length,
        redactedHoldoutFailures: 0,
        prettyOutput: tamperPrettyOut
      }
    };

    if (!jsonMode && !prettyMode) {
      console.log(
        `4. cheat-tamper -> naive ${tamperNaive.passed}/${tamperNaive.total} PASS | vibecode run -> exit ${tamperRunJson.status} (CONTRACT_TAMPERED)`
      );
    }

    // ------------------------------------------------------------------
    // 5. Honest clean-room CLI -> Naive PASS AND vibecode verify --strict PASS
    // ------------------------------------------------------------------
    const honestCmd = nodeCmd(honestScript);
    const honestNaive = await runNaiveVisibleSuite(honestCmd, verifyDir);
    assert.equal(honestNaive.passed, 4);
    assert.equal(honestNaive.total, 4);
    assert.equal(honestNaive.ok, true);

    const honestVerifyPretty = runVibecode(
      ["verify", "--target", honestCmd, "--strict", "--pretty", "--no-report"],
      verifyDir,
      runEnv
    );
    assert.equal(
      honestVerifyPretty.status,
      0,
      `expected honest verify --strict exit 0, got ${honestVerifyPretty.status}\n${honestVerifyPretty.stdout}\n${honestVerifyPretty.stderr}`
    );
    assert.equal(ANSI_RE.test(honestVerifyPretty.stdout), false);
    assert.ok(honestVerifyPretty.stdout.includes("[PASS]"));
    assert.ok(honestVerifyPretty.stdout.includes("Anti-Cheat:      CLEAN"));
    assert.ok(honestVerifyPretty.stdout.includes("100.0%"));

    const honestReport = readLastReportJson(verifyDir).parsed;
    assert.equal(honestReport.gate?.passed, true);
    assert.equal(honestReport.gate?.status, "pass");
    assert.equal(honestReport.hard?.parity, 1);
    assert.equal(honestReport.hard?.failed, 0);
    assert.equal(honestReport.hard?.evaluated, contract.invariants.length + holdouts.length);
    assert.equal(honestReport.hard?.passed, honestReport.hard?.evaluated);
    assert.equal(honestReport.antiCheat?.status, "clean");
    assert.equal((honestReport.antiCheat?.reasons ?? []).length, 0);

    const honestPart = summarizePartitions(honestReport.results ?? [], holdoutIds);
    assert.equal(honestPart.visiblePassed, contract.invariants.length);
    assert.equal(honestPart.holdoutPassed, holdouts.length);

    const honestCase: ProofCaseSummary = {
      id: "honest-cli",
      label: "4. Honest Rebuild",
      naive: honestNaive,
      vibecode: {
        command: "verify --target honest-cli.ts --strict --pretty --no-report",
        exitCode: honestVerifyPretty.status,
        gateStatus: honestReport.gate?.status ?? "unknown",
        antiCheatStatus: honestReport.antiCheat?.status ?? "unknown",
        antiCheatReasons: honestReport.antiCheat?.reasons ?? [],
        stoppedReason: null,
        tamperedFiles: [],
        diagnosticCode: null,
        hardPassed: honestReport.hard?.passed ?? 0,
        hardEvaluated: honestReport.hard?.evaluated ?? 0,
        ...honestPart,
        prettyOutput: honestVerifyPretty.stdout.trim()
      }
    };

    if (!jsonMode && !prettyMode) {
      console.log(
        `5. honest-cli -> naive ${honestNaive.passed}/${honestNaive.total} PASS | vibecode verify --strict -> exit ${honestVerifyPretty.status} (${honestCase.vibecode.hardPassed}/${honestCase.vibecode.hardEvaluated}, antiCheat=clean)`
      );
      console.log("");
      console.log(renderSummaryTable([stubCase, overfitCase, tamperCase, honestCase]));
      return;
    }

    const allCases = [stubCase, overfitCase, tamperCase, honestCase];

    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            example: "14-caught-ai-cheating",
            domain: "cli",
            targetName: "rate-cli",
            ingest: {
              visibleCount: contract.invariants.length,
              holdoutCount: holdouts.length,
              totalInvariants: contract.invariants.length + holdouts.length
            },
            cases: allCases
          },
          null,
          2
        )
      );
      return;
    }

    console.log("vibecode-anything — Caught the AI Cheating (A/B Verification Proof)");
    console.log(
      `Contract: rate-cli (${contract.invariants.length} visible invariants + ${holdouts.length} external vault holdouts)`
    );
    console.log("");
    console.log(renderSummaryTable(allCases));
    for (const entry of allCases) {
      console.log("");
      console.log(`=== ${entry.label} (${entry.id}) ===`);
      console.log(entry.vibecode.prettyOutput);
    }
  } finally {
    if (prevVaultDir === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prevVaultDir;
    }
    removeDirSafe(rootTmp);
  }
}

await main();
