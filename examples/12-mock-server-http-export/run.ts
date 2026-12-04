#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  exportHttpCollection,
  importPostmanCollection,
  ingestCurl,
  ingestHttpFile,
  isCurlCommandText,
  isHttpFileText,
  isPostmanCollectionDoc,
  parseCurlCommands,
  parseHttpFile,
  readContract,
  startContractMockServer,
  type ContractV02,
  type HttpExportFormat,
  type ParityReport
} from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  dryRun?: boolean;
  routes?: Array<{ invariantId: string; method: string; path: string; status: number }>;
  skippedIds?: string[];
  excludedHoldoutCount?: number;
  format?: HttpExportFormat;
  exportedCount?: number;
  skippedCount?: number;
  outPath?: string;
  content?: string;
  mergedDomains?: string[];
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
const OPENAPI_SPEC = path.join(HERE, "openapi.yaml");
const WEB_ROUTES_CONTRACT = path.join(HERE, "web-routes.contract.json");

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

// Async spawn (never spawnSync) so the in-process contract mock server stays responsive.
function runVibecode(args: string[], cwd: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: CliJson | null = null;
      try {
        json = JSON.parse(stdout) as CliJson;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function normalizeRouteKey(method: unknown, pathname: unknown, query?: Record<string, unknown>): string {
  const m = String(method || "GET").toUpperCase();
  const p = String(pathname || "/");
  const entries = query
    ? Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => [k, String(v)] as const)
        .sort(([a], [b]) => a.localeCompare(b))
    : [];
  const qs = entries.map(([k, v]) => `${k}=${v}`).join("&");
  return qs ? `${m} ${p}?${qs}` : `${m} ${p}`;
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex12-"));
const exportsDir = path.join(workDir, "exports");
fs.mkdirSync(exportsDir, { recursive: true });

try {
  // 1. Ingest OpenAPI 3.0.3 YAML -> merge web_route contract -> preview mock --dry-run
  const ingestRes = await runVibecode(
    ["ingest", "--source", OPENAPI_SPEC, "--name", "inventory-hub", "--force"],
    workDir
  );
  assert.equal(
    ingestRes.status,
    0,
    `openapi ingest failed:\n${ingestRes.stdout}\n${ingestRes.stderr}`
  );
  assert.equal(ingestRes.json?.ok, true);
  assert.equal(ingestRes.json?.domain, "api");
  assert.equal(ingestRes.json?.invariants, 3);

  const mergeRes = await runVibecode(
    ["merge", "--with", WEB_ROUTES_CONTRACT, "--name", "inventory-hub"],
    workDir
  );
  assert.equal(
    mergeRes.status,
    0,
    `merge web-routes failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`
  );
  assert.equal(mergeRes.json?.ok, true);

  const contract: ContractV02 = readContract(workDir);
  assert.equal(contract.invariants.length, 4, "expected 3 HTTP + 1 web_route invariants");
  assert.ok(contract.target.domains.includes("api"), "expected api domain");
  assert.ok(contract.target.domains.includes("web"), "expected web domain");

  const dryRunJson = await runVibecode(["mock", "--port", "0", "--dry-run"], workDir);
  assert.equal(
    dryRunJson.status,
    0,
    `mock --dry-run failed:\n${dryRunJson.stdout}\n${dryRunJson.stderr}`
  );
  assert.equal(dryRunJson.json?.ok, true);
  assert.equal(dryRunJson.json?.dryRun, true);
  assert.equal(dryRunJson.json?.routes?.length, 4);
  assert.equal(dryRunJson.json?.excludedHoldoutCount, 0);

  const dryRunPretty = await runVibecode(["mock", "--port", "0", "--dry-run", "--pretty"], workDir);
  assert.equal(dryRunPretty.status, 0);
  assert.match(dryRunPretty.stdout, /\[MOCK SERVER\]/);
  assert.match(dryRunPretty.stdout, /\/v1\/items\?status=in_stock/);
  assert.match(dryRunPretty.stdout, /\/dashboard/);

  console.log(
    `1. ingest openapi.yaml + merge web-routes -> ok (domains=${contract.target.domains.join(",")}, ${contract.invariants.length} invariants, dry-run mock=${dryRunJson.json?.routes?.length} routes)`
  );

  // 2. Start live contract mock server on 127.0.0.1 ephemeral port 0, verify 100% parity & 404 fallback
  const mockHandle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  let mockUrl = mockHandle.url;
  try {
    assert.equal(mockHandle.host, "127.0.0.1");
    assert.ok(mockHandle.port > 0, "expected ephemeral port > 0");
    assert.equal(mockHandle.routes.length, 4);
    assert.equal(mockHandle.skippedIds.length, 0);
    assert.equal(mockHandle.excludedHoldoutCount, 0);

    // Self-verify the live mock server using the CLI oracle
    const verifyRes = await runVibecode(
      ["verify", "--target", mockHandle.url, "--no-report"],
      workDir
    );
    assert.equal(
      verifyRes.status,
      0,
      `verify against mock server failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`
    );
    assert.equal(verifyRes.json?.gate?.passed, true);
    assert.equal(verifyRes.json?.hard?.passed, 4);
    assert.equal(verifyRes.json?.hard?.failed, 0);
    assert.equal(verifyRes.json?.hard?.parity, 1);

    // Inspect synthesized HTML web_route response directly
    const webRes = await fetch(`${mockHandle.url}/dashboard`);
    assert.equal(webRes.status, 200);
    assert.match(webRes.headers.get("content-type") ?? "", /text\/html/i);
    const dashboardHtml = await webRes.text();
    assert.ok(dashboardHtml.includes("<title>Inventory Hub</title>"), "expected synthesized HTML title");
    assert.ok(dashboardHtml.includes("Warehouse Stock"), "expected visible text in HTML");
    assert.ok(dashboardHtml.includes("Refresh Stock"), "expected interactive button label");
    assert.equal(
      dashboardHtml.includes("INTERNAL_ONLY_DEBUG_BANNER"),
      false,
      "hiddenText must never appear in synthesized HTML"
    );

    // Verify unknown path returns structured HTTP 404
    const missingRes = await fetch(`${mockHandle.url}/does-not-exist`);
    assert.equal(missingRes.status, 404);
    const missingJson = (await missingRes.json()) as {
      error?: string;
      method?: string;
      path?: string;
    };
    assert.equal(missingJson.error, "not_found");
    assert.equal(missingJson.method, "GET");
    assert.equal(missingJson.path, "/does-not-exist");

    console.log(
      `2. mock server & verify -> ok (${verifyRes.json?.hard?.passed}/${verifyRes.json?.hard?.evaluated} hard parity=100%, exit ${verifyRes.status}, web_route=${webRes.status} html, unknown=${missingRes.status})`
    );
  } finally {
    await mockHandle.close();
  }

  // 3. Export http-file, curl, and postman bundles & prove lossless roundtrip ingestion
  const httpOutPath = path.join(exportsDir, "inventory-hub.http");
  const curlOutPath = path.join(exportsDir, "inventory-hub.curl");
  const postmanOutPath = path.join(exportsDir, "inventory-hub.postman_collection.json");

  const expectedRouteKeys = contract.invariants
    .filter((inv) => inv.type === "http")
    .map((inv) =>
      normalizeRouteKey(
        inv.input.method,
        inv.input.path,
        inv.input.query as Record<string, unknown> | undefined
      )
    )
    .sort();
  assert.deepEqual(expectedRouteKeys, [
    "GET /health",
    "GET /v1/items/42",
    "GET /v1/items?status=in_stock"
  ]);

  const formats: Array<{ format: HttpExportFormat; outPath: string }> = [
    { format: "http-file", outPath: httpOutPath },
    { format: "curl", outPath: curlOutPath },
    { format: "postman", outPath: postmanOutPath }
  ];

  for (const entry of formats) {
    const cliExport = await runVibecode(
      [
        "export-http",
        "--format",
        entry.format,
        "--out",
        entry.outPath,
        "--name",
        "Inventory Hub API",
        "--base-url",
        mockUrl
      ],
      workDir
    );
    assert.equal(
      cliExport.status,
      0,
      `export-http --format ${entry.format} failed:\n${cliExport.stdout}\n${cliExport.stderr}`
    );
    assert.equal(cliExport.json?.ok, true);
    assert.equal(cliExport.json?.format, entry.format);
    assert.equal(cliExport.json?.exportedCount, 3);
    assert.equal(cliExport.json?.skippedCount, 1);
    assert.deepEqual(cliExport.json?.skippedIds, ["inv-web-dashboard"]);
    assert.equal(cliExport.json?.excludedHoldoutCount, 0);
    assert.equal(fs.existsSync(entry.outPath), true, `expected exported file ${entry.outPath}`);

    // Cross-check CLI output matches programmatic SDK exportHttpCollection byte-for-byte
    const sdkExport = exportHttpCollection(contract, {
      format: entry.format,
      title: "Inventory Hub API",
      baseUrl: mockUrl
    });
    const writtenContent = fs.readFileSync(entry.outPath, "utf8");
    assert.equal(writtenContent, sdkExport.content);
  }

  // Roundtrip 1: .http file -> isHttpFileText, parseHttpFile, ingestHttpFile({ source })
  const httpRaw = fs.readFileSync(httpOutPath, "utf8");
  assert.equal(isHttpFileText(httpRaw), true);
  assert.equal(parseHttpFile(httpRaw).requests.length, 3);
  const httpRoundtrip = await ingestHttpFile({ source: httpOutPath, offline: true });
  const httpRoundtripKeys = httpRoundtrip.invariants
    .map((inv) =>
      normalizeRouteKey(
        inv.input.method,
        inv.input.path,
        inv.input.query as Record<string, unknown> | undefined
      )
    )
    .sort();
  assert.deepEqual(httpRoundtripKeys, expectedRouteKeys);

  // Roundtrip 2: .curl bundle -> isCurlCommandText, parseCurlCommands, ingestCurl({ source })
  const curlRaw = fs.readFileSync(curlOutPath, "utf8");
  assert.equal(isCurlCommandText(curlRaw), true);
  assert.equal(parseCurlCommands(curlRaw).length, 3);
  const curlRoundtrip = await ingestCurl({ source: curlOutPath, offline: true });
  const curlRoundtripKeys = curlRoundtrip.invariants
    .map((inv) =>
      normalizeRouteKey(
        inv.input.method,
        inv.input.path,
        inv.input.query as Record<string, unknown> | undefined
      )
    )
    .sort();
  assert.deepEqual(curlRoundtripKeys, expectedRouteKeys);

  // Roundtrip 3: Postman v2.1.0 JSON -> isPostmanCollectionDoc, importPostmanCollection(source)
  const postmanDoc = JSON.parse(fs.readFileSync(postmanOutPath, "utf8")) as Record<string, unknown>;
  assert.equal(isPostmanCollectionDoc(postmanDoc), true);
  const postmanRoundtrip = await importPostmanCollection(postmanOutPath);
  const postmanRoundtripKeys = postmanRoundtrip.invariants
    .map((inv) =>
      normalizeRouteKey(
        inv.input.method,
        inv.input.path,
        inv.input.query as Record<string, unknown> | undefined
      )
    )
    .sort();
  assert.deepEqual(postmanRoundtripKeys, expectedRouteKeys);
  assert.ok(
    postmanRoundtrip.invariants.every((inv) => inv.expected.status === 200),
    "expected Postman roundtrip invariants to preserve HTTP 200 status"
  );

  console.log(
    `3. export-http (http-file, curl, postman) & roundtrip -> ok (exported=3, skipped=1, http-file=${httpRoundtrip.invariants.length}, curl=${curlRoundtrip.invariants.length}, postman=${postmanRoundtrip.invariants.length})`
  );
} finally {
  removeDirSafe(workDir);
}
