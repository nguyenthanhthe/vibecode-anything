#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface CliJson {
  ok?: boolean;
  invariants?: number;
  status?: string;
  failures?: string[];
  gate?: { passed?: boolean; status?: string };
  hard?: { failed?: number; passed?: number; evaluated?: number; parity?: number };
  results?: Array<{ id: string; status: string }>;
  diff?: { goldenStdout?: unknown };
  contract?: { exists?: boolean; name?: string; invariants?: number };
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

function runVibecode(args: string[], cwd: string): CliRunResult {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  if (res.error) throw res.error;
  let json: CliJson | null = null;
  try {
    json = res.stdout.trim() ? (JSON.parse(res.stdout) as CliJson) : null;
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex01-"));

try {
  // 1. Ingest reference-cli.ts + probes.json into .vibecode/contract.json
  const ingested = runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      nodeCmd("reference-cli.ts"),
      "--probes",
      path.join(HERE, "probes.json"),
      "--name",
      "invoice-cli",
      "--force"
    ],
    workDir
  );
  assert.equal(ingested.status, 0, `ingest failed: ${ingested.stderr}`);
  assert.equal(ingested.json?.ok, true);
  assert.ok((ingested.json?.invariants ?? 0) >= 10, `expected >= 10 invariants, got ${ingested.json?.invariants}`);
  console.log(`1. ingest -> ok (${ingested.json?.invariants} invariants saved in temp workspace)`);

  // 2. Verify broken-cli.ts (still exits 0 on summary/format, yet fails oracle parity)
  const broken = runVibecode(["verify", "--target", nodeCmd("broken-cli.ts")], workDir);
  assert.equal(broken.status, 1, `expected broken build exit 1, got ${broken.status}`);
  assert.equal(broken.json?.gate?.passed, false);
  assert.ok((broken.json?.hard?.failed ?? 0) >= 2, `expected >= 2 failed hard invariants, got ${broken.json?.hard?.failed}`);
  const failedIds = (broken.json?.results ?? []).filter((r) => r.status === "fail").map((r) => r.id);
  assert.ok(failedIds.includes("inv-cli-summary-tax-0-1"), `expected inv-cli-summary-tax-0-1 in ${failedIds.join(", ")}`);
  assert.ok(failedIds.includes("inv-cli-format"), `expected inv-cli-format in ${failedIds.join(", ")}`);
  console.log(`2. verify broken-cli.ts -> exit ${broken.status} (gate=${broken.json?.gate?.status}, failed=${failedIds.join(", ")})`);

  // 3. Inspect exact line/JSON diff for the failing summary probe
  const diff = runVibecode(["diff", "--invariant", "inv-cli-summary-tax-0-1"], workDir);
  assert.equal(diff.status, 0, `diff failed: ${diff.stderr}`);
  assert.equal(diff.json?.status, "fail");
  assert.ok(diff.json?.diff?.goldenStdout, "expected goldenStdout diff");
  console.log(`3. diff inv-cli-summary-tax-0-1 -> ${(diff.json?.failures ?? []).join("; ")}`);

  // 4. Verify fixed-cli.ts passes 100% of hard invariants
  const fixed = runVibecode(["verify", "--target", nodeCmd("fixed-cli.ts")], workDir);
  assert.equal(fixed.status, 0, `expected fixed build exit 0, got ${fixed.status}\n${fixed.stdout}\n${fixed.stderr}`);
  assert.equal(fixed.json?.gate?.passed, true);
  assert.equal(fixed.json?.hard?.failed, 0);
  assert.equal(fixed.json?.hard?.parity, 1);
  console.log(
    `4. verify fixed-cli.ts -> exit ${fixed.status} (gate=${fixed.json?.gate?.status}, hard=${fixed.json?.hard?.passed}/${fixed.json?.hard?.evaluated}, parity=${fixed.json?.hard?.parity})`
  );

  // 5. Inspect workspace status
  const status = runVibecode(["status"], workDir);
  assert.equal(status.status, 0, `status failed: ${status.stderr}`);
  assert.equal(status.json?.contract?.exists, true);
  assert.equal(status.json?.lastReport?.gate?.passed, true);
  console.log(
    `5. status -> contract="${status.json?.contract?.name}" invariants=${status.json?.contract?.invariants} lastGate=${status.json?.lastReport?.gate?.status}`
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
