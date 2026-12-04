#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractV02, Diagnostic, ParityReport } from "../../dist/core/types.js";
import { createServer as createBrokenServer } from "./broken-api.ts";
import { createServer as createFixedServer } from "./fixed-api.ts";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  warnings?: Diagnostic[];
  contractPath?: string;
  specPath?: string;
  gate?: { passed?: boolean; status?: string };
  hard?: { passed?: number; failed?: number; evaluated?: number; parity?: number };
  results?: ParityReport["results"];
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const DEMO_SECRET = "HTTP_DEMO_SECRET";

function listen(server: Server): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from HTTP server"));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

// Must use async spawn (never spawnSync) because the ephemeral HTTP servers run in this process.
function runVibecode(args: string[], cwd: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      let json: CliJson | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as CliJson) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function assertNoSecretsLeaked(files: Array<{ label: string; content: string }>, secrets: readonly string[]): void {
  for (const file of files) {
    for (const secret of secrets) {
      assert.equal(
        file.content.includes(secret),
        false,
        `${file.label} must never contain stripped secret "${secret}"`
      );
    }
  }
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex09-"));

try {
  fs.copyFileSync(path.join(HERE, "requests.http"), path.join(workDir, "requests.http"));

  const fixedApi = await listen(createFixedServer());
  const brokenApi = await listen(createBrokenServer());

  try {
    const contractPath = path.join(workDir, ".vibecode", "contract.json");
    const specPath = path.join(workDir, ".vibecode", "SPEC.md");
    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const baselinePassPath = path.join(workDir, "baseline-pass.json");
    const baselineFailPath = path.join(workDir, "baseline-fail.json");

    // 1. Zero-flag .http auto-ingest against fixed-api: strip @apiToken secret & safely skip DELETE
    const ingested = await runVibecode(
      ["ingest", "--source", "requests.http", "--base-url", fixedApi.url, "--force"],
      workDir
    );
    assert.equal(ingested.status, 0, `.http ingest failed:\n${ingested.stdout}\n${ingested.stderr}`);
    assert.equal(ingested.json?.ok, true);
    assert.equal(ingested.json?.domain, "api", `expected domain=api, got ${ingested.json?.domain}`);
    assert.equal(ingested.json?.invariants, 2, `expected 2 safe GET invariants, got ${ingested.json?.invariants}`);
    assert.ok(
      ingested.json?.warnings?.some((w) => /Skipped 1 mutating HTTP file request/i.test(w.message)),
      `expected DELETE mutating skip warning, got ${JSON.stringify(ingested.json?.warnings)}`
    );

    assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
    assert.equal(fs.existsSync(specPath), true, "expected .vibecode/SPEC.md");

    const contractRaw = fs.readFileSync(contractPath, "utf8");
    const specRaw = fs.readFileSync(specPath, "utf8");
    assertNoSecretsLeaked(
      [
        { label: ".vibecode/contract.json", content: contractRaw },
        { label: ".vibecode/SPEC.md", content: specRaw }
      ],
      [DEMO_SECRET]
    );

    const contract = JSON.parse(contractRaw) as ContractV02;
    assert.equal(contract.target.sources[0]?.kind, "http-file");
    assert.equal(contract.target.sources[0]?.meta?.redactedSecrets, true);
    assert.equal(
      contract.invariants.some((inv) => inv.input.method === "DELETE"),
      false,
      "DELETE request must be skipped in default read-only ingest"
    );
    const ordersInv = contract.invariants.find((inv) => inv.input.path === "/v1/orders");
    assert.ok(ordersInv, "expected /v1/orders invariant from requests.http");
    assert.deepEqual(ordersInv.input.query, { status: "open" });
    assert.equal(ordersInv.input.headers?.Authorization, undefined);

    console.log(
      `1. ingest requests.http -> ok (domain=${ingested.json?.domain}, ${ingested.json?.invariants} invariants, 1 DELETE skipped, secret stripped)`
    );

    // 2. Baseline verify against fixed-api -> exit 0 -> snapshot baseline-pass.json
    const baselineVerify = await runVibecode(["verify", "--target", fixedApi.url, "--no-report"], workDir);
    assert.equal(
      baselineVerify.status,
      0,
      `expected baseline fixed-api verify exit 0, got ${baselineVerify.status}\n${baselineVerify.stdout}\n${baselineVerify.stderr}`
    );
    assert.equal(baselineVerify.json?.gate?.passed, true);
    assert.equal(baselineVerify.json?.gate?.status, "pass");
    assert.equal(baselineVerify.json?.hard?.passed, 2);
    assert.equal(baselineVerify.json?.hard?.failed, 0);
    assert.equal(fs.existsSync(lastReportPath), true, "expected .vibecode/last-report.json");

    fs.copyFileSync(lastReportPath, baselinePassPath);
    assertNoSecretsLeaked(
      [{ label: "baseline-pass.json", content: fs.readFileSync(baselinePassPath, "utf8") }],
      [DEMO_SECRET]
    );

    console.log(
      `2. baseline verify fixed-api -> exit ${baselineVerify.status} (gate=${baselineVerify.json?.gate?.status}, hard=${baselineVerify.json?.hard?.passed}/${baselineVerify.json?.hard?.evaluated}, saved baseline-pass.json)`
    );

    // 3. Verify broken-api -> exit 1 -> snapshot baseline-fail.json -> diff --baseline baseline-pass.json --pretty -> exit 1 ([REGRESSION])
    const brokenVerify = await runVibecode(["verify", "--target", brokenApi.url, "--no-report"], workDir);
    assert.equal(
      brokenVerify.status,
      1,
      `expected broken-api verify exit 1, got ${brokenVerify.status}\n${brokenVerify.stdout}\n${brokenVerify.stderr}`
    );
    assert.equal(brokenVerify.json?.gate?.passed, false);
    assert.equal(brokenVerify.json?.gate?.status, "fail");
    assert.equal(brokenVerify.json?.hard?.passed, 1);
    assert.equal(brokenVerify.json?.hard?.failed, 1);

    fs.copyFileSync(lastReportPath, baselineFailPath);

    const regressionDiff = await runVibecode(["diff", "--baseline", baselinePassPath, "--pretty"], workDir);
    assert.equal(
      regressionDiff.status,
      1,
      `expected regression diff exit 1, got ${regressionDiff.status}\n${regressionDiff.stdout}\n${regressionDiff.stderr}`
    );
    assert.ok(
      regressionDiff.stdout.includes("[REGRESSION]"),
      `expected [REGRESSION] in diff output:\n${regressionDiff.stdout}`
    );
    assert.ok(
      regressionDiff.stdout.includes("Newly Broken (1):"),
      `expected Newly Broken (1) in diff output:\n${regressionDiff.stdout}`
    );
    assert.equal(
      regressionDiff.stdout.includes(ANSI_ESCAPE),
      false,
      "diff --baseline --pretty must emit zero ANSI codes when piped"
    );
    assertNoSecretsLeaked([{ label: "regression diff stdout", content: regressionDiff.stdout }], [DEMO_SECRET]);

    console.log(
      `3. regression diff --baseline (broken-api) -> exit ${regressionDiff.status} ([REGRESSION], gate pass -> fail, hard 100.0% -> 50.0%, 1 newly broken)`
    );

    // 4. Verify fixed-api -> exit 0 -> diff --baseline baseline-fail.json --pretty -> exit 0 ([IMPROVED])
    const recoveryVerify = await runVibecode(["verify", "--target", fixedApi.url, "--no-report"], workDir);
    assert.equal(
      recoveryVerify.status,
      0,
      `expected recovery fixed-api verify exit 0, got ${recoveryVerify.status}\n${recoveryVerify.stdout}\n${recoveryVerify.stderr}`
    );
    assert.equal(recoveryVerify.json?.gate?.passed, true);
    assert.equal(recoveryVerify.json?.gate?.status, "pass");
    assert.equal(recoveryVerify.json?.hard?.passed, 2);
    assert.equal(recoveryVerify.json?.hard?.failed, 0);

    const recoveryDiff = await runVibecode(["diff", "--baseline", baselineFailPath, "--pretty"], workDir);
    assert.equal(
      recoveryDiff.status,
      0,
      `expected recovery diff exit 0, got ${recoveryDiff.status}\n${recoveryDiff.stdout}\n${recoveryDiff.stderr}`
    );
    assert.ok(
      recoveryDiff.stdout.includes("[IMPROVED]"),
      `expected [IMPROVED] in diff output:\n${recoveryDiff.stdout}`
    );
    assert.ok(
      recoveryDiff.stdout.includes("Newly Fixed (1):"),
      `expected Newly Fixed (1) in diff output:\n${recoveryDiff.stdout}`
    );
    assert.equal(
      recoveryDiff.stdout.includes(ANSI_ESCAPE),
      false,
      "diff --baseline --pretty must emit zero ANSI codes when piped"
    );
    assertNoSecretsLeaked([{ label: "recovery diff stdout", content: recoveryDiff.stdout }], [DEMO_SECRET]);

    console.log(
      `4. recovery diff --baseline (fixed-api) -> exit ${recoveryDiff.status} ([IMPROVED], gate fail -> pass, hard 50.0% -> 100.0%, 1 newly fixed)`
    );
  } finally {
    await Promise.all([closeServer(fixedApi.server), closeServer(brokenApi.server)]);
  }
} finally {
  removeDirSafe(workDir);
}
