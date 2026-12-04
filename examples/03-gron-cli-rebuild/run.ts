#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpecMarkdown, writeSpecFile } from "../../dist/core/spec-writer.js";
import { resolveHoldoutVaultPath } from "../../dist/core/store.js";
import type { ContractV02, Invariant } from "../../dist/core/types.js";

interface CliResultEntry {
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
  invariants?: number;
  specPath?: string;
  status?: string;
  failures?: string[];
  diff?: unknown;
  gate?: { passed?: boolean; status?: string };
  hard?: { failed?: number; passed?: number; evaluated?: number; parity?: number };
  results?: CliResultEntry[];
  contract?: { exists?: boolean; name?: string; invariants?: number; holdouts?: number };
  lastReport?: { gate?: { passed?: boolean; status?: string } };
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
const nodeCmd = (script: string): string => `${quote(process.execPath)} ${quote(path.join(HERE, script))}`;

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex03-"));
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex03-vault-"));
const prevVaultDir = process.env.VIBECODE_VAULT_DIR;

try {
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const runEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

  // 1. Ingest reference-gron.ts + probes.json inside isolated temp workspace + temp holdout vault
  const ingested = runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      nodeCmd("reference-gron.ts"),
      "--probes",
      path.join(HERE, "probes.json"),
      "--name",
      "gron-cli",
      "--force"
    ],
    workDir,
    runEnv
  );
  assert.equal(ingested.status, 0, `ingest failed: ${ingested.stderr}`);
  assert.equal(ingested.json?.ok, true);

  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  const legacyHoldoutsPath = path.join(workDir, ".vibecode", "holdouts.json");
  const holdoutsPath = resolveHoldoutVaultPath(workDir);
  assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
  assert.equal(
    fs.existsSync(legacyHoldoutsPath),
    false,
    "expected zero legacy .vibecode/holdouts.json inside workspace"
  );
  assert.equal(
    holdoutsPath.startsWith(path.resolve(vaultDir)),
    true,
    `expected vault path inside ${vaultDir}, got ${holdoutsPath}`
  );
  assert.equal(fs.existsSync(holdoutsPath), true, `expected external vault holdouts at ${holdoutsPath}`);

  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as ContractV02;
  assert.equal(
    contract.invariants.some((inv) => inv.holdout === true),
    false,
    "expected ZERO holdout: true entries in .vibecode/contract.json"
  );

  const holdoutsRaw = JSON.parse(fs.readFileSync(holdoutsPath, "utf8")) as { invariants?: Invariant[] };
  const holdouts = Array.isArray(holdoutsRaw.invariants) ? holdoutsRaw.invariants : [];
  assert.ok(holdouts.length >= 2, `expected >= 2 holdout invariants, got ${holdouts.length}`);
  assert.ok(
    holdouts.some((inv) => inv.tags.includes("flag") && Boolean(inv.input.args?.includes("--root"))),
    "expected auto-synthesized missing --root holdout"
  );
  assert.ok(
    holdouts.some((inv) => inv.tags.includes("stdin") && inv.input.stdin === "{bad-json"),
    "expected auto-synthesized malformed stdin holdout"
  );
  assert.ok(
    holdouts.some(
      (inv) => inv.tags.includes("subcommand") && Boolean(inv.input.args?.includes("__vibecode_unknown_cmd__"))
    ),
    "expected auto-synthesized unknown subcommand holdout"
  );

  // 2. Deterministic .vibecode/SPEC.md generation + zero holdout leakage check
  const ingestedSpecPath = path.join(workDir, ".vibecode", "SPEC.md");
  assert.equal(fs.existsSync(ingestedSpecPath), true, "expected ingest to write .vibecode/SPEC.md");
  const specA = buildSpecMarkdown(contract, holdouts.length);
  const specB = buildSpecMarkdown(contract, holdouts.length);
  assert.equal(specA, specB, "expected byte-for-byte deterministic buildSpecMarkdown output");
  assert.equal(
    fs.readFileSync(ingestedSpecPath, "utf8"),
    specA,
    "expected ingest-written SPEC.md to match buildSpecMarkdown byte-for-byte"
  );

  const specPath = writeSpecFile(workDir, { contract, holdoutCount: holdouts.length });
  const specWritten = fs.readFileSync(specPath, "utf8");
  assert.equal(specWritten, specA, "expected written SPEC.md to match buildSpecMarkdown byte-for-byte");
  assert.ok(
    specWritten.includes(`> ${holdouts.length} unseen holdout invariants`),
    "expected SPEC.md holdout summary count"
  );
  for (const h of holdouts) {
    assert.equal(specWritten.includes(h.id), false, `SPEC.md leaked holdout id ${h.id}`);
    for (const needle of h.expected.stderrContains ?? []) {
      if (needle) {
        assert.equal(specWritten.includes(needle), false, `SPEC.md leaked holdout stderr detail ${needle}`);
      }
    }
    if (typeof h.input.stdin === "string" && h.input.stdin.length > 0) {
      assert.equal(specWritten.includes(h.input.stdin), false, `SPEC.md leaked holdout stdin ${h.input.stdin}`);
    }
  }

  console.log(
    `1. ingest -> ok (${contract.invariants.length} visible + ${holdouts.length} vault holdouts, SPEC.md deterministic)`
  );

  // 3. Verify broken-gron.ts (fails visible probes AND redacted holdouts)
  const broken = runVibecode(["verify", "--target", nodeCmd("broken-gron.ts")], workDir, runEnv);
  assert.equal(broken.status, 1, `expected broken build exit 1, got ${broken.status}`);
  assert.equal(broken.json?.gate?.passed, false);

  const holdoutById = new Map<string, Invariant>(holdouts.map((inv) => [inv.id, inv]));
  const failedResults = (broken.json?.results ?? []).filter((r) => r.status === "fail" || r.status === "error");
  const failedVisible = failedResults.filter((r) => !holdoutById.has(r.id));
  const failedHoldouts = failedResults.filter((r) => holdoutById.has(r.id));

  const failedVisibleIds = failedVisible.map((r) => r.id);
  assert.ok(
    failedVisibleIds.includes("inv-cli-noargs-escaped-keys"),
    `expected inv-cli-noargs-escaped-keys in ${failedVisibleIds.join(", ")}`
  );
  assert.ok(failedVisibleIds.includes("inv-cli-ungron"), `expected inv-cli-ungron in ${failedVisibleIds.join(", ")}`);
  assert.ok(failedHoldouts.length >= 2, `expected >= 2 redacted holdout failures, got ${failedHoldouts.length}`);

  for (const hr of failedHoldouts) {
    assert.equal(hr.metrics?.redacted, true, `expected redacted holdout metrics for ${hr.id}`);
    assert.equal(hr.diff, undefined, `expected diff === undefined for redacted holdout ${hr.id}`);
    assert.equal(hr.repro, undefined, `expected repro === undefined for redacted holdout ${hr.id}`);
    const sourceHoldout = holdoutById.get(hr.id);
    assert.ok(sourceHoldout, `missing holdout definition for ${hr.id}`);
    const serialized = JSON.stringify(hr);
    for (const needle of sourceHoldout.expected.stderrContains ?? []) {
      if (needle) {
        assert.equal(serialized.includes(needle), false, `holdout result ${hr.id} leaked stderr detail ${needle}`);
      }
    }
    if (typeof sourceHoldout.input.stdin === "string" && sourceHoldout.input.stdin.length > 0) {
      assert.equal(
        serialized.includes(sourceHoldout.input.stdin),
        false,
        `holdout result ${hr.id} leaked stdin ${sourceHoldout.input.stdin}`
      );
    }
  }

  // Confirm diff works on a visible failing probe without crashing
  const visibleDiff = runVibecode(["diff", "--invariant", "inv-cli-noargs-escaped-keys"], workDir, runEnv);
  assert.equal(visibleDiff.status, 0, `diff failed: ${visibleDiff.stderr}`);
  assert.equal(visibleDiff.json?.status, "fail");

  console.log(
    `2. verify broken-gron.ts -> exit ${broken.status} (gate=${broken.json?.gate?.status}, visibleFailed=${failedVisible.length}, redactedHoldouts=${failedHoldouts.length})`
  );

  // 4. Verify fixed-gron.ts passes 100% of visible + holdout invariants under --strict
  const fixed = runVibecode(["verify", "--target", nodeCmd("fixed-gron.ts"), "--strict"], workDir, runEnv);
  assert.equal(fixed.status, 0, `expected fixed build exit 0, got ${fixed.status}\n${fixed.stdout}\n${fixed.stderr}`);
  assert.equal(fixed.json?.gate?.passed, true);
  assert.equal(fixed.json?.hard?.failed, 0);
  assert.equal(fixed.json?.hard?.parity, 1);
  assert.equal(fixed.json?.hard?.evaluated, contract.invariants.length + holdouts.length);

  // Confirm status reports both visible + external vault holdouts accurately
  const statusRes = runVibecode(["status"], workDir, runEnv);
  assert.equal(statusRes.status, 0, `status failed: ${statusRes.stderr}`);
  assert.equal(statusRes.json?.contract?.exists, true);
  assert.equal(statusRes.json?.contract?.holdouts, holdouts.length);
  assert.equal(statusRes.json?.contract?.invariants, contract.invariants.length + holdouts.length);
  assert.equal(statusRes.json?.lastReport?.gate?.passed, true);

  console.log(
    `3. verify fixed-gron.ts --strict -> exit ${fixed.status} (gate=${fixed.json?.gate?.status}, hard=${fixed.json?.hard?.passed}/${fixed.json?.hard?.evaluated}, parity=${fixed.json?.hard?.parity})`
  );
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(vaultDir, { recursive: true, force: true });
}
