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
import { createServer as createBrokenServer } from "./broken-gql.ts";
import { createServer as createFixedServer } from "./fixed-gql.ts";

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex08-"));

try {
  fs.copyFileSync(path.join(HERE, "schema.graphql"), path.join(workDir, "schema.graphql"));

  const brokenGql = await listen(createBrokenServer());
  const fixedGql = await listen(createFixedServer());

  try {
    const contractPath = path.join(workDir, ".vibecode", "contract.json");
    const specPath = path.join(workDir, ".vibecode", "SPEC.md");

    // 1. Zero-flag GraphQL SDL auto-ingest with secret Authorization header
    const ingested = await runVibecode(
      [
        "ingest",
        "--source",
        "schema.graphql",
        "--base-url",
        `${fixedGql.url}/graphql`,
        "--header",
        "Authorization: Bearer gql-secret-123",
        "--force"
      ],
      workDir
    );
    assert.equal(ingested.status, 0, `GraphQL ingest failed:\n${ingested.stdout}\n${ingested.stderr}`);
    assert.equal(ingested.json?.ok, true);
    assert.equal(ingested.json?.domain, "api", `expected domain=api, got ${ingested.json?.domain}`);
    assert.equal(ingested.json?.invariants, 2, `expected 2 Query invariants, got ${ingested.json?.invariants}`);
    assert.ok(
      ingested.json?.warnings?.some((w) => /Skipped 1 Mutation GraphQL operation/i.test(w.message)),
      `expected Mutation skipped warning, got ${JSON.stringify(ingested.json?.warnings)}`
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
      ["gql-secret-123"]
    );

    const contract = JSON.parse(contractRaw) as ContractV02;
    assert.equal(contract.target.sources[0]?.kind, "graphql");
    assert.equal(contract.target.sources[0]?.meta?.redactedSecrets, true);

    console.log(
      `1. ingest schema.graphql -> ok (domain=${ingested.json?.domain}, ${ingested.json?.invariants} invariants, 1 mutation skipped, secret stripped)`
    );

    // 2. Verify broken-gql.ts -> exits 1 (gate=fail) despite returning HTTP 200 JSON
    const broken = await runVibecode(["verify", "--target", `${brokenGql.url}/graphql`], workDir);
    assert.equal(broken.status, 1, `expected broken-gql exit 1, got ${broken.status}\n${broken.stdout}\n${broken.stderr}`);
    assert.equal(broken.json?.gate?.passed, false);
    assert.equal(broken.json?.gate?.status, "fail");
    assert.equal(broken.json?.hard?.passed, 0);
    assert.equal(broken.json?.hard?.failed, 2);

    const failedStatus = broken.json?.results?.find((r) => r.id === "inv-graphql-query-status");
    assert.ok(failedStatus && failedStatus.status === "fail", "expected status invariant failure on broken-gql");
    assert.ok(
      failedStatus.failures?.some((f) => /uptimeSeconds.*Expected type integer, got string/.test(f)),
      `expected uptimeSeconds type failure, got ${JSON.stringify(failedStatus.failures)}`
    );
    assert.ok(
      failedStatus.failures?.some((f) => /version/.test(f)),
      `expected missing non-null version failure, got ${JSON.stringify(failedStatus.failures)}`
    );

    const failedAccount = broken.json?.results?.find((r) => r.id === "inv-graphql-query-account");
    assert.ok(failedAccount && failedAccount.status === "fail", "expected account invariant failure on broken-gql");
    assert.ok(
      failedAccount.failures?.some((f) => /\$\.errors/.test(f)),
      `expected HTTP 200 partial errors failure, got ${JSON.stringify(failedAccount.failures)}`
    );

    console.log(
      `2. verify broken-gql -> exit ${broken.status} (gate=${broken.json?.gate?.status}, hard=${broken.json?.hard?.passed}/${broken.json?.hard?.evaluated}, caught HTTP 200 errors + schema drift)`
    );

    // 3. Verify fixed-gql.ts with --pretty -> exits 0 (100.0% PASS)
    const fixedPretty = await runVibecode(["verify", "--target", `${fixedGql.url}/graphql`, "--pretty"], workDir);
    assert.equal(
      fixedPretty.status,
      0,
      `expected fixed-gql exit 0, got ${fixedPretty.status}\n${fixedPretty.stdout}\n${fixedPretty.stderr}`
    );
    assert.ok(fixedPretty.stdout.includes("[PASS]"), `expected [PASS] in pretty output:\n${fixedPretty.stdout}`);
    assert.ok(fixedPretty.stdout.includes("100.0% (2/2 passed)"), `expected 100.0% (2/2 passed):\n${fixedPretty.stdout}`);
    assert.equal(fixedPretty.stdout.includes(ANSI_ESCAPE), false, "verify --pretty must emit zero ANSI codes when piped");

    console.log("3. verify fixed-gql --pretty -> exit 0 (gate=pass, hard=2/2, parity=100.0%)");

    // 4. Doctor pretty dashboard -> exits 0, scans 7 checks + coding agents, zero ANSI in pipe
    const doctorPretty = await runVibecode(["doctor", "--pretty"], workDir);
    assert.equal(
      doctorPretty.status,
      0,
      `expected doctor --pretty exit 0, got ${doctorPretty.status}\n${doctorPretty.stdout}\n${doctorPretty.stderr}`
    );
    assert.ok(
      doctorPretty.stdout.includes("Environment Checks:"),
      `expected Environment Checks section:\n${doctorPretty.stdout}`
    );
    assert.ok(
      doctorPretty.stdout.includes("Autonomous Coding Agents"),
      `expected Autonomous Coding Agents section:\n${doctorPretty.stdout}`
    );
    assert.ok(
      doctorPretty.stdout.includes("7 checks"),
      `expected 7 checks summary:\n${doctorPretty.stdout}`
    );
    assert.equal(doctorPretty.stdout.includes(ANSI_ESCAPE), false, "doctor --pretty must emit zero ANSI codes when piped");

    console.log("4. doctor --pretty -> ok (7 checks, agents scanned, zero ANSI in pipe)");
  } finally {
    await Promise.all([closeServer(brokenGql.server), closeServer(fixedGql.server)]);
  }
} finally {
  removeDirSafe(workDir);
}
