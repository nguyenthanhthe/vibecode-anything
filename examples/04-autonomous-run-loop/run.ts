#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHoldoutVaultPath } from "../../dist/core/store.js";
import type { ContractV02, Invariant } from "../../dist/core/types.js";

interface RunIterationEntry {
  iteration: number;
  sliceId?: string;
  agent?: string;
  parity: number;
  compositeScore: number;
  hardPassed: number;
  hardTotal: number;
  gateStatus: string;
  failingInvariantIds: string[];
}

interface CliJson {
  ok?: boolean;
  command?: string;
  invariants?: number;
  agent?: string;
  stoppedReason?: string;
  reportHtmlPath?: string;
  iterations?: RunIterationEntry[];
  finalReport?: {
    gate?: { passed?: boolean; status?: string };
    hard?: { failed?: number; passed?: number; evaluated?: number; parity?: number };
  };
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const quote = (value: string): string => `"${value}"`;
const nodeCmd = (scriptPath: string): string => `${quote(process.execPath)} ${quote(scriptPath)}`;

function runVibecode(args: string[], cwd: string, env: NodeJS.ProcessEnv): CliRunResult {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
  if (res.error) throw res.error;
  let json: CliJson | null = null;
  try {
    json = res.stdout.trim() ? (JSON.parse(res.stdout) as CliJson) : null;
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex04-"));
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex04-vault-"));
const prevVaultDir = process.env.VIBECODE_VAULT_DIR;

try {
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const runEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

  // Copy broken-app.ts into the isolated temp workspace so repo files stay untouched
  const candidateFile = path.join(workDir, "candidate-app.ts");
  fs.copyFileSync(path.join(HERE, "broken-app.ts"), candidateFile);

  // 1. Ingest reference-app.ts + probes.json into .vibecode/contract.json + external holdout vault
  const ingested = runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      nodeCmd(path.join(HERE, "reference-app.ts")),
      "--probes",
      path.join(HERE, "probes.json"),
      "--name",
      "kvfmt-cli",
      "--force"
    ],
    workDir,
    runEnv
  );
  assert.equal(ingested.status, 0, `ingest failed:\n${ingested.stdout}\n${ingested.stderr}`);
  assert.equal(ingested.json?.ok, true);

  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  const holdoutsPath = resolveHoldoutVaultPath(workDir);
  assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
  assert.equal(fs.existsSync(holdoutsPath), true, `expected vault holdouts at ${holdoutsPath}`);

  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as ContractV02;
  assert.equal(
    contract.invariants.some((inv) => inv.holdout === true),
    false,
    "expected zero holdouts inside .vibecode/contract.json"
  );

  const holdoutsRaw = JSON.parse(fs.readFileSync(holdoutsPath, "utf8")) as { invariants?: Invariant[] };
  const holdouts = Array.isArray(holdoutsRaw.invariants) ? holdoutsRaw.invariants : [];
  assert.ok(holdouts.length >= 3, `expected >= 3 holdout invariants, got ${holdouts.length}`);
  assert.ok(
    holdouts.some((inv) => inv.tags.includes("flag") && Boolean(inv.input.args?.includes("--mode"))),
    "expected auto-synthesized missing --mode holdout"
  );
  assert.ok(
    holdouts.some((inv) => inv.tags.includes("stdin") && inv.input.stdin === "{bad-json"),
    "expected auto-synthesized malformed stdin holdout"
  );

  console.log(`1. ingest -> ok (${contract.invariants.length} visible + ${holdouts.length} vault holdouts)`);

  // 2. Run closed-loop autonomous convergence with fresh-context mock agent
  const mockAgentPath = path.join(HERE, "mock-agent.mjs");
  const loopRun = runVibecode(
    [
      "run",
      "--target",
      nodeCmd(candidateFile),
      "--agent",
      `mock:${mockAgentPath}`,
      "--max-iterations",
      "4"
    ],
    workDir,
    runEnv
  );
  assert.equal(loopRun.status, 0, `run closed-loop failed:\n${loopRun.stdout}\n${loopRun.stderr}`);
  assert.equal(loopRun.json?.ok, true);
  assert.equal(loopRun.json?.agent, "mock");
  assert.equal(loopRun.json?.stoppedReason, "passed");

  const iterations = loopRun.json?.iterations ?? [];
  assert.ok(iterations.length >= 3, `expected >= 3 recorded iterations, got ${iterations.length}`);
  assert.equal(iterations[0]?.gateStatus, "fail", "expected iteration 1 to fail on initial broken draft");
  assert.ok(
    iterations.some((entry, idx) => idx > 0 && entry.gateStatus === "fail"),
    "expected an intermediate holdout failure before final convergence"
  );

  const finalIter = iterations[iterations.length - 1];
  assert.equal(finalIter?.gateStatus, "pass", "expected final iteration to pass");
  assert.equal(finalIter?.parity, 1, "expected final iteration parity === 1");
  assert.equal(loopRun.json?.finalReport?.gate?.passed, true);
  assert.equal(loopRun.json?.finalReport?.hard?.failed, 0);
  assert.equal(loopRun.json?.finalReport?.hard?.parity, 1);
  assert.equal(
    loopRun.json?.finalReport?.hard?.evaluated,
    contract.invariants.length + holdouts.length,
    "expected final verification to evaluate all visible + holdout invariants"
  );

  console.log(
    `2. run closed-loop -> iter 1 fail (${iterations[0].hardPassed}/${iterations[0].hardTotal}) -> patched -> iter ${finalIter.iteration} pass (${finalIter.hardPassed}/${finalIter.hardTotal}, parity=${finalIter.parity})`
  );

  // 3. Verify self-contained visual HTML proof (.vibecode/report.html)
  const expectedReportPath = path.join(workDir, ".vibecode", "report.html");
  assert.equal(
    path.resolve(loopRun.json?.reportHtmlPath ?? ""),
    path.resolve(expectedReportPath),
    "expected reportHtmlPath to point to .vibecode/report.html"
  );
  assert.equal(fs.existsSync(expectedReportPath), true, "expected .vibecode/report.html to exist");

  const reportHtml = fs.readFileSync(expectedReportPath, "utf8");
  assert.ok(reportHtml.includes("<svg"), "expected convergence <svg> chart in report.html");
  assert.ok(reportHtml.includes("Iteration Convergence"), "expected Iteration Convergence section in report.html");
  assert.ok(reportHtml.includes("Redacted Holdout Invariant"), "expected redacted holdout cards in report.html");

  // Assert zero external assets
  assert.equal(/<script\b[^>]*\bsrc=/i.test(reportHtml), false, "report.html must not load external <script src>");
  assert.equal(/<link\b[^>]*\bhref=/i.test(reportHtml), false, "report.html must not load external <link href>");
  assert.equal(/https?:\/\//i.test(reportHtml), false, "report.html must not reference external http(s) URLs");

  // Assert zero leaked holdout secrets or vault paths
  assert.equal(reportHtml.includes(".vibecode-vault"), false, "report.html leaked .vibecode-vault path");
  assert.equal(reportHtml.includes(vaultDir), false, "report.html leaked VIBECODE_VAULT_DIR path");
  for (const h of holdouts) {
    if (typeof h.input.stdin === "string" && h.input.stdin.length > 0) {
      assert.equal(reportHtml.includes(h.input.stdin), false, `report.html leaked holdout stdin ${h.input.stdin}`);
    }
    for (const needle of h.expected.stderrContains ?? []) {
      if (needle) {
        assert.equal(reportHtml.includes(needle), false, `report.html leaked holdout stderr ${needle}`);
      }
    }
    if (h.input.args?.includes("__vibecode_unknown_cmd__")) {
      assert.equal(
        reportHtml.includes("__vibecode_unknown_cmd__"),
        false,
        "report.html leaked unknown subcommand holdout argument"
      );
    }
  }

  console.log("3. report.html -> generated (self-contained, convergence SVG, holdouts redacted)");
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(vaultDir, { recursive: true, force: true });
}
