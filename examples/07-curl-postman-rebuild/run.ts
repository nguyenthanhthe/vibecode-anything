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
  reportHtmlPath?: string;
  badgeSvgPath?: string;
  markdownPath?: string;
  sarifPath?: string;
  junitPath?: string;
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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex07-"));

try {
  fs.copyFileSync(path.join(HERE, "capture.curl"), path.join(workDir, "capture.curl"));
  fs.copyFileSync(
    path.join(HERE, "collection.postman_collection.json"),
    path.join(workDir, "collection.postman_collection.json")
  );

  const brokenApi = await listen(createBrokenServer());
  const fixedApi = await listen(createFixedServer());

  try {
    const contractPath = path.join(workDir, ".vibecode", "contract.json");
    const specPath = path.join(workDir, ".vibecode", "SPEC.md");

    // 1. Auto-ingest capture.curl with ZERO --domain flag
    const curlIngested = await runVibecode(
      ["ingest", "--source", "capture.curl", "--name", "orders-api", "--base-url", fixedApi.url],
      workDir
    );
    assert.equal(curlIngested.status, 0, `cURL ingest failed:\n${curlIngested.stdout}\n${curlIngested.stderr}`);
    assert.equal(curlIngested.json?.ok, true);
    assert.equal(curlIngested.json?.domain, "api", `expected domain=api, got ${curlIngested.json?.domain}`);
    assert.equal(curlIngested.json?.invariants, 2, `expected 2 GET invariants, got ${curlIngested.json?.invariants}`);
    assert.ok(
      curlIngested.json?.warnings?.some((w) => /Skipped 1 mutating cURL request/i.test(w.message)),
      `expected mutating DELETE skip warning, got ${JSON.stringify(curlIngested.json?.warnings)}`
    );

    assert.equal(fs.existsSync(contractPath), true, "expected .vibecode/contract.json");
    assert.equal(fs.existsSync(specPath), true, "expected .vibecode/SPEC.md");

    const curlContractRaw = fs.readFileSync(contractPath, "utf8");
    const curlSpecRaw = fs.readFileSync(specPath, "utf8");
    assertNoSecretsLeaked(
      [
        { label: ".vibecode/contract.json", content: curlContractRaw },
        { label: ".vibecode/SPEC.md", content: curlSpecRaw }
      ],
      ["super-secret-token", "sk_live_secret", "secret_cookie"]
    );

    const curlContract = JSON.parse(curlContractRaw) as ContractV02;
    assert.equal(curlContract.target.sources[0]?.kind, "curl");
    assert.equal(curlContract.target.sources[0]?.meta?.redactedSecrets, true);
    const ordersCurlInv = curlContract.invariants.find((inv) => inv.input.path === "/v1/orders");
    assert.ok(ordersCurlInv, "expected /v1/orders invariant from capture.curl");
    assert.deepEqual(ordersCurlInv.input.query, { status: "open" });

    console.log(
      `1. ingest capture.curl -> ok (domain=${curlIngested.json?.domain}, ${curlIngested.json?.invariants} invariants, 1 mutating skipped, secrets stripped)`
    );

    // 2. Verify broken-api.ts -> exits 1 (gate=fail) despite returning HTTP 200 OK JSON
    const broken = await runVibecode(["verify", "--target", brokenApi.url], workDir);
    assert.equal(broken.status, 1, `expected broken-api exit 1, got ${broken.status}\n${broken.stdout}\n${broken.stderr}`);
    assert.equal(broken.json?.gate?.passed, false);
    assert.equal(broken.json?.gate?.status, "fail");
    assert.equal(broken.json?.hard?.passed, 1);
    assert.equal(broken.json?.hard?.failed, 1);

    const failedOrders = broken.json?.results?.find((r) => r.status === "fail");
    assert.ok(failedOrders, "expected failing invariant result on broken-api");
    assert.ok(
      failedOrders.failures?.some((f) => /totalCents: Expected type integer, got string/.test(f)),
      `expected nested totalCents type failure, got ${JSON.stringify(failedOrders.failures)}`
    );
    assert.ok(
      failedOrders.failures?.some((f) => /currency/.test(f)),
      `expected missing currency failure, got ${JSON.stringify(failedOrders.failures)}`
    );

    console.log(
      `2. verify broken-api -> exit ${broken.status} (gate=${broken.json?.gate?.status}, hard=${broken.json?.hard?.passed}/${broken.json?.hard?.evaluated}, failed=${failedOrders.id})`
    );

    // 3. Verify fixed-api.ts with --pretty -> exits 0 (100% PASS)
    const fixedPretty = await runVibecode(["verify", "--target", fixedApi.url, "--pretty"], workDir);
    assert.equal(
      fixedPretty.status,
      0,
      `expected fixed-api exit 0, got ${fixedPretty.status}\n${fixedPretty.stdout}\n${fixedPretty.stderr}`
    );
    assert.ok(fixedPretty.stdout.includes("[PASS]"), `expected [PASS] in pretty output:\n${fixedPretty.stdout}`);
    assert.ok(fixedPretty.stdout.includes("100.0% (2/2 passed)"), `expected 100.0% (2/2 passed):\n${fixedPretty.stdout}`);
    assert.ok(fixedPretty.stdout.includes("Composite Score:"), `expected Composite Score:\n${fixedPretty.stdout}`);

    console.log("3. verify fixed-api --pretty -> exit 0 (gate=pass, hard=2/2, parity=100%)");

    // 4. Auto-ingest Postman v2.1.0 collection with ZERO --domain flag -> verify fixed-api exits 0
    const postmanIngested = await runVibecode(
      ["ingest", "--source", "collection.postman_collection.json", "--name", "orders-api", "--force", "--base-url", fixedApi.url],
      workDir
    );
    assert.equal(
      postmanIngested.status,
      0,
      `Postman ingest failed:\n${postmanIngested.stdout}\n${postmanIngested.stderr}`
    );
    assert.equal(postmanIngested.json?.ok, true);
    assert.equal(postmanIngested.json?.domain, "api", `expected domain=api, got ${postmanIngested.json?.domain}`);
    assert.equal(postmanIngested.json?.invariants, 2, `expected 2 invariants, got ${postmanIngested.json?.invariants}`);

    const postmanContractRaw = fs.readFileSync(contractPath, "utf8");
    const postmanSpecRaw = fs.readFileSync(specPath, "utf8");
    assertNoSecretsLeaked(
      [
        { label: ".vibecode/contract.json (postman)", content: postmanContractRaw },
        { label: ".vibecode/SPEC.md (postman)", content: postmanSpecRaw }
      ],
      ["pm-secret-999"]
    );

    const postmanContract = JSON.parse(postmanContractRaw) as ContractV02;
    assert.equal(postmanContract.target.sources[0]?.kind, "postman");

    const postmanVerified = await runVibecode(["verify", "--target", fixedApi.url], workDir);
    assert.equal(
      postmanVerified.status,
      0,
      `expected Postman verify exit 0, got ${postmanVerified.status}\n${postmanVerified.stdout}\n${postmanVerified.stderr}`
    );
    assert.equal(postmanVerified.json?.gate?.passed, true);
    assert.equal(postmanVerified.json?.gate?.status, "pass");
    assert.equal(postmanVerified.json?.hard?.passed, 2);
    assert.equal(postmanVerified.json?.hard?.failed, 0);

    console.log(
      `4. ingest collection.postman_collection.json + verify -> exit ${postmanVerified.status} (domain=${postmanIngested.json?.domain}, ${postmanIngested.json?.invariants} invariants, secret stripped, parity=100%)`
    );

    // 5. CLI DX & CI exports: status --pretty, diff --pretty, and report (--badge, --markdown, --sarif, --junit)
    const statusPretty = await runVibecode(["status", "--pretty"], workDir);
    assert.equal(statusPretty.status, 0, `status --pretty failed:\n${statusPretty.stdout}\n${statusPretty.stderr}`);
    assert.ok(statusPretty.stdout.includes("[CONTRACT]"), `expected [CONTRACT] in status:\n${statusPretty.stdout}`);
    assert.ok(statusPretty.stdout.includes("orders-api"), `expected orders-api in status:\n${statusPretty.stdout}`);
    assert.ok(statusPretty.stdout.includes("[PASS]"), `expected [PASS] in status:\n${statusPretty.stdout}`);
    assert.ok(statusPretty.stdout.includes("100.0%"), `expected 100.0% in status:\n${statusPretty.stdout}`);

    const diffPretty = await runVibecode(["diff", "--pretty"], workDir);
    assert.equal(diffPretty.status, 0, `diff --pretty failed:\n${diffPretty.stdout}\n${diffPretty.stderr}`);
    assert.ok(diffPretty.stdout.includes("[PASS] Parity Diff"), `expected [PASS] Parity Diff:\n${diffPretty.stdout}`);
    assert.ok(
      diffPretty.stdout.includes("No failing or warning invariants."),
      `expected clean diff summary:\n${diffPretty.stdout}`
    );

    const badgePath = path.join(workDir, "parity.svg");
    const markdownPath = path.join(workDir, "pr-summary.md");
    const sarifPath = path.join(workDir, "results.sarif");
    const junitPath = path.join(workDir, "results.xml");
    const reported = await runVibecode(
      ["report", "--badge", badgePath, "--markdown", markdownPath, "--sarif", sarifPath, "--junit", junitPath],
      workDir
    );
    assert.equal(reported.status, 0, `report failed:\n${reported.stdout}\n${reported.stderr}`);
    assert.equal(reported.json?.ok, true);
    assert.equal(reported.json?.gate?.passed, true);

    const htmlPath = path.join(workDir, ".vibecode", "report.html");
    assert.equal(path.resolve(reported.json?.reportHtmlPath ?? ""), path.resolve(htmlPath));
    assert.equal(path.resolve(reported.json?.badgeSvgPath ?? ""), path.resolve(badgePath));
    assert.equal(path.resolve(reported.json?.markdownPath ?? ""), path.resolve(markdownPath));
    assert.equal(path.resolve(reported.json?.sarifPath ?? ""), path.resolve(sarifPath));
    assert.equal(path.resolve(reported.json?.junitPath ?? ""), path.resolve(junitPath));

    for (const filePath of [htmlPath, badgePath, markdownPath, sarifPath, junitPath]) {
      assert.equal(fs.existsSync(filePath), true, `expected artifact ${filePath}`);
      assert.ok(fs.statSync(filePath).size > 0, `expected non-empty artifact ${filePath}`);
    }

    const htmlContent = fs.readFileSync(htmlPath, "utf8");
    assert.ok(htmlContent.includes("orders-api"), "expected contract name in report.html");
    assert.equal(/<script\b[^>]*\bsrc=/i.test(htmlContent), false, "report.html must not load external scripts");
    assert.equal(/<link\b[^>]*\bhref=/i.test(htmlContent), false, "report.html must not load external stylesheets");

    const svgContent = fs.readFileSync(badgePath, "utf8");
    assert.ok(svgContent.startsWith("<svg"), "expected valid <svg root in parity.svg");
    assert.ok(svgContent.includes("100% PASS"), "expected 100% PASS in parity.svg");

    const mdContent = fs.readFileSync(markdownPath, "utf8");
    assert.ok(mdContent.includes("## ✅ Vibecode Parity: PASS"), "expected PASS heading in pr-summary.md");
    assert.ok(mdContent.includes("| Hard Parity | 100.0% (2/2 passed) |"), "expected Markdown table row in pr-summary.md");

    const sarifContent = fs.readFileSync(sarifPath, "utf8");
    assert.ok(sarifContent.includes('"2.1.0"'), "expected SARIF version 2.1.0");
    const sarifDoc = JSON.parse(sarifContent) as {
      version?: string;
      runs?: Array<{ tool?: { driver?: { name?: string } }; invocations?: Array<{ executionSuccessful?: boolean }> }>;
    };
    assert.equal(sarifDoc.version, "2.1.0");
    assert.equal(sarifDoc.runs?.[0]?.tool?.driver?.name, "vibecode-anything");
    assert.equal(sarifDoc.runs?.[0]?.invocations?.[0]?.executionSuccessful, true);

    const junitContent = fs.readFileSync(junitPath, "utf8");
    assert.ok(junitContent.includes("<testsuites"), "expected <testsuites root in results.xml");
    assert.ok(junitContent.includes('tests="2"'), "expected 2 JUnit tests in results.xml");
    assert.ok(junitContent.includes('failures="0"'), "expected 0 JUnit failures in results.xml");

    assertNoSecretsLeaked(
      [
        { label: "report.html", content: htmlContent },
        { label: "pr-summary.md", content: mdContent },
        { label: "results.sarif", content: sarifContent },
        { label: "results.xml", content: junitContent }
      ],
      ["super-secret-token", "sk_live_secret", "secret_cookie", "pm-secret-999"]
    );

    console.log("5. status/diff/report CI exports -> ok (report.html, parity.svg, pr-summary.md, results.sarif, results.xml)");
  } finally {
    await Promise.all([closeServer(brokenApi.server), closeServer(fixedApi.server)]);
  }
} finally {
  removeDirSafe(workDir);
}
