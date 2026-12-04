#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractV02, ParityReport } from "../../dist/core/types.js";
import { createServer as createBrokenServer } from "./broken-api.ts";
import { createServer as createFixedServer } from "./fixed-api.ts";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  contractPath?: string;
  specPath?: string;
  reportHtmlPath?: string;
  badgeSvgPath?: string;
  markdownPath?: string;
  gate?: { passed?: boolean; status?: string };
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex05-"));

try {
  // Copy petstore.yaml into the isolated temp workspace so we can ingest with a clean relative path
  fs.copyFileSync(path.join(HERE, "petstore.yaml"), path.join(workDir, "petstore.yaml"));

  // 1. Direct OpenAPI 3.0.3 YAML auto-ingest with ZERO --domain flag
  const ingested = await runVibecode(
    ["ingest", "--source", "petstore.yaml", "--name", "petstore", "--force"],
    workDir
  );
  assert.equal(ingested.status, 0, `ingest failed:\n${ingested.stdout}\n${ingested.stderr}`);
  assert.equal(ingested.json?.ok, true);
  assert.equal(ingested.json?.domain, "api", `expected auto-detected domain="api", got ${ingested.json?.domain}`);
  assert.equal(ingested.json?.invariants, 4, `expected 4 invariants, got ${ingested.json?.invariants}`);

  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  const specPath = path.join(workDir, ".vibecode", "SPEC.md");
  assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
  assert.equal(fs.existsSync(specPath), true, "expected .vibecode/SPEC.md");

  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as ContractV02;
  assert.equal(contract.target.name, "petstore");
  assert.equal(contract.target.sources[0]?.kind, "openapi");
  const petsInv = contract.invariants.find((inv) => inv.id === "inv-openapi-get-pets");
  assert.ok(petsInv, "expected inv-openapi-get-pets invariant");
  assert.deepEqual(petsInv.input.query, { status: "available" });
  assert.equal(petsInv.expected.jsonSchema?.properties?.count?.type, "integer");

  const notFoundInv = contract.invariants.find((inv) => inv.id === "inv-openapi-get-pets-999");
  assert.ok(notFoundInv, "expected inv-openapi-get-pets-999 invariant");
  assert.equal(notFoundInv.expected.status, 404);

  console.log(`1. ingest petstore.yaml -> ok (domain=${ingested.json?.domain}, ${ingested.json?.invariants} invariants)`);

  // Start ephemeral loopback broken & fixed API servers
  const brokenApi = await listen(createBrokenServer());
  const fixedApi = await listen(createFixedServer());

  try {
    // 2. Verify broken-api.ts with --pretty (returns HTTP 200 OK JSON everywhere, yet fails parity)
    const broken = await runVibecode(["verify", "--target", brokenApi.url, "--pretty"], workDir);
    assert.equal(broken.status, 1, `expected broken-api exit 1, got ${broken.status}\n${broken.stdout}\n${broken.stderr}`);
    assert.ok(broken.stdout.includes("[FAIL]"), `expected [FAIL] in pretty output:\n${broken.stdout}`);
    assert.ok(broken.stdout.includes("petstore"), `expected contract name in pretty output:\n${broken.stdout}`);
    assert.ok(broken.stdout.includes("50.0% (2/4 passed)"), `expected 50.0% (2/4 passed) in pretty output:\n${broken.stdout}`);
    assert.ok(broken.stdout.includes("inv-openapi-get-pets"), "expected inv-openapi-get-pets in pretty issues");
    assert.ok(broken.stdout.includes("inv-openapi-get-pets-999"), "expected inv-openapi-get-pets-999 in pretty issues");

    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const brokenReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as ParityReport;
    assert.equal(brokenReport.gate.passed, false);
    assert.equal(brokenReport.gate.status, "fail");
    assert.equal(brokenReport.hard.passed, 2);
    assert.equal(brokenReport.hard.failed, 2);

    const petsResult = brokenReport.results.find((r) => r.id === "inv-openapi-get-pets");
    assert.equal(petsResult?.status, "fail");
    assert.ok(
      petsResult?.failures?.some((f) => /jsonSchema \$\.count: Expected type integer, got string/.test(f)),
      `expected count type mismatch failure, got ${JSON.stringify(petsResult?.failures)}`
    );
    assert.ok(
      petsResult?.failures?.some((f) => /jsonSchema \$\.statusFilter:/.test(f)),
      `expected statusFilter mismatch failure, got ${JSON.stringify(petsResult?.failures)}`
    );
    assert.ok(
      petsResult?.failures?.some((f) => /jsonSchema \$\.items\[1\]\.status:/.test(f)),
      `expected leaked sold pet status failure, got ${JSON.stringify(petsResult?.failures)}`
    );

    const notFoundResult = brokenReport.results.find((r) => r.id === "inv-openapi-get-pets-999");
    assert.equal(notFoundResult?.status, "fail");
    assert.ok(
      notFoundResult?.failures?.some((f) => /status expected \[404\], got 200/.test(f)),
      `expected 404 status mismatch failure, got ${JSON.stringify(notFoundResult?.failures)}`
    );

    const failedIds = brokenReport.results.filter((r) => r.status === "fail").map((r) => r.id);
    console.log(
      `2. verify broken-api -> exit ${broken.status} (gate=${brokenReport.gate.status}, hard=${brokenReport.hard.passed}/${brokenReport.hard.evaluated}, failed=${failedIds.join(", ")})`
    );

    // 3. Verify fixed-api.ts with --pretty (passes 100% hard parity)
    const fixed = await runVibecode(["verify", "--target", fixedApi.url, "--pretty"], workDir);
    assert.equal(fixed.status, 0, `expected fixed-api exit 0, got ${fixed.status}\n${fixed.stdout}\n${fixed.stderr}`);
    assert.ok(fixed.stdout.includes("[PASS]"), `expected [PASS] in pretty output:\n${fixed.stdout}`);
    assert.ok(fixed.stdout.includes("100.0% (4/4 passed)"), `expected 100.0% (4/4 passed) in pretty output:\n${fixed.stdout}`);
    assert.ok(fixed.stdout.includes("Composite Score:"), "expected Composite Score line in pretty output");

    const fixedReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as ParityReport;
    assert.equal(fixedReport.gate.passed, true);
    assert.equal(fixedReport.gate.status, "pass");
    assert.equal(fixedReport.hard.passed, 4);
    assert.equal(fixedReport.hard.failed, 0);
    assert.equal(fixedReport.hard.parity, 1);

    console.log(
      `3. verify fixed-api --pretty -> exit ${fixed.status} (gate=${fixedReport.gate.status}, hard=${fixedReport.hard.passed}/${fixedReport.hard.evaluated}, parity=100%)`
    );

    // 4. Emit CI deliverables: report.html + flat-square SVG badge + PR Markdown summary
    const badgePath = path.join(workDir, "parity.svg");
    const markdownPath = path.join(workDir, "pr-summary.md");
    const reported = await runVibecode(
      ["report", "--badge", badgePath, "--markdown", markdownPath],
      workDir
    );
    assert.equal(reported.status, 0, `report failed:\n${reported.stdout}\n${reported.stderr}`);
    assert.equal(reported.json?.ok, true);
    assert.equal(reported.json?.gate?.passed, true);

    const expectedHtmlPath = path.join(workDir, ".vibecode", "report.html");
    assert.equal(path.resolve(reported.json?.reportHtmlPath ?? ""), path.resolve(expectedHtmlPath));
    assert.equal(path.resolve(reported.json?.badgeSvgPath ?? ""), path.resolve(badgePath));
    assert.equal(path.resolve(reported.json?.markdownPath ?? ""), path.resolve(markdownPath));

    assert.equal(fs.existsSync(expectedHtmlPath), true, "expected .vibecode/report.html");
    assert.equal(fs.existsSync(badgePath), true, "expected parity.svg");
    assert.equal(fs.existsSync(markdownPath), true, "expected pr-summary.md");

    const reportHtml = fs.readFileSync(expectedHtmlPath, "utf8");
    assert.ok(reportHtml.includes("petstore"), "expected contract name in report.html");
    assert.equal(/<script\b[^>]*\bsrc=/i.test(reportHtml), false, "report.html must not load external scripts");
    assert.equal(/<link\b[^>]*\bhref=/i.test(reportHtml), false, "report.html must not load external stylesheets");

    const badgeSvg = fs.readFileSync(badgePath, "utf8");
    assert.ok(badgeSvg.startsWith("<svg"), "expected valid SVG root in parity.svg");
    assert.ok(badgeSvg.includes("vibecode parity"), "expected default label in parity.svg");
    assert.ok(badgeSvg.includes("100% PASS"), "expected 100% PASS in parity.svg");
    assert.ok(badgeSvg.includes("#16a34a"), "expected green pass fill in parity.svg");

    const prMarkdown = fs.readFileSync(markdownPath, "utf8");
    assert.ok(prMarkdown.includes("## ✅ Vibecode Parity: PASS"), "expected PASS header in pr-summary.md");
    assert.ok(prMarkdown.includes("`petstore`"), "expected contract name in pr-summary.md");
    assert.ok(prMarkdown.includes("| Hard Parity | 100.0% (4/4 passed) |"), "expected hard parity table row in pr-summary.md");
    assert.ok(prMarkdown.includes("| Gate Exit Code | `0` (PASS) |"), "expected exit code table row in pr-summary.md");

    console.log("4. report --badge --markdown -> ok (report.html, parity.svg, pr-summary.md)");
  } finally {
    await Promise.all([closeServer(brokenApi.server), closeServer(fixedApi.server)]);
  }
} finally {
  removeDirSafe(workDir);
}
