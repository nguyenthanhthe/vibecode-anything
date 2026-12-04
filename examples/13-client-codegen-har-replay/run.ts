#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  exportClientCode,
  exportHarArchive,
  ingest,
  makeDefaultContract,
  readContract,
  readHoldouts,
  startContractMockServer,
  verifyContract,
  writeContract,
  type ClientExportFormat,
  type ContractV02,
  type Domain
} from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  mergedDomains?: string[];
  addedInvariants?: number;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface HarLogDoc {
  log?: {
    version?: string;
    creator?: { name?: string; version?: string };
    pages?: Array<{ id?: string; title?: string }>;
    entries?: Array<{
      request?: { method?: string; url?: string; postData?: { text?: string } };
      response?: { status?: number; content?: { mimeType?: string; text?: string } };
    }>;
  };
}

interface GeneratedTsClientModule {
  createClient: (opts?: { baseUrl?: string; headers?: Record<string, string> }) => {
    getHealth: () => Promise<{ ok: boolean; service: string; version: string }>;
    getV1Tasks: (opts?: { query?: Record<string, string> }) => Promise<{
      statusFilter: string;
      count: number;
      items: Array<{ id: string; code: string; title: string; status: string; priority: string }>;
    }>;
    getV1Tasks42: () => Promise<{
      id: string;
      code: string;
      title: string;
      status: string;
      priority: string;
    }>;
    postV1Tasks: (body?: { title: string; priority: string }) => Promise<{
      id: string;
      code: string;
      title: string;
      status: string;
      priority: string;
    }>;
  };
  ApiClientError: new (...args: unknown[]) => Error & {
    status: number;
    expectedStatuses: readonly number[];
    method: string;
    url: string;
  };
}

const ANSI_RE = /\x1b\[[0-9;]*m/;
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
function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex13-"));
const vaultDir = path.join(workDir, "vault");
const clientsDir = path.join(workDir, "clients");
const roundtripDir = path.join(workDir, "har-roundtrip");
fs.mkdirSync(vaultDir, { recursive: true });
fs.mkdirSync(clientsDir, { recursive: true });
fs.mkdirSync(roundtripDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // 1. Ingest OpenAPI 3.0.3 YAML + merge POST & web_route contract -> unified multi-domain contract
  const ingestRes = await runVibecode(
    ["ingest", "--source", OPENAPI_SPEC, "--name", "task-ledger", "--force"],
    workDir,
    vaultDir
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
    ["merge", "--with", WEB_ROUTES_CONTRACT, "--name", "task-ledger"],
    workDir,
    vaultDir
  );
  assert.equal(
    mergeRes.status,
    0,
    `merge web-routes failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`
  );
  assert.equal(mergeRes.json?.ok, true);
  assert.equal(mergeRes.json?.addedInvariants, 2);

  const contract: ContractV02 = readContract(workDir);
  const httpCount = contract.invariants.filter((inv) => inv.type === "http").length;
  const webCount = contract.invariants.filter((inv) => inv.type === "web_route").length;
  assert.equal(contract.invariants.length, 5, "expected 4 HTTP + 1 web_route invariants");
  assert.equal(httpCount, 4);
  assert.equal(webCount, 1);
  assert.ok(contract.target.domains.includes("api"), "expected api domain");
  assert.ok(contract.target.domains.includes("web"), "expected web domain");

  console.log(
    `1. ingest openapi.yaml + merge web-routes -> ok (domains=${contract.target.domains.join(",")}, ${contract.invariants.length} invariants: ${httpCount} http + ${webCount} web_route)`
  );

  // Start deterministic loopback contract mock server on 127.0.0.1:0 (always closed in finally)
  const mockHandle = await startContractMockServer(contract, {
    host: "127.0.0.1",
    port: 0,
    strictQuery: true
  });

  try {
    assert.equal(mockHandle.host, "127.0.0.1");
    assert.ok(mockHandle.port > 0, "expected ephemeral port > 0");
    assert.equal(mockHandle.routes.length, 5);
    assert.equal(mockHandle.skippedIds.length, 0);

    // 2. CLI export-client for ts-fetch, python, and go (--out + --pretty), then execute emitted ts-fetch live
    const tsOutPath = path.join(clientsDir, "task-ledger-client.ts");
    const pyOutPath = path.join(clientsDir, "task_ledger_client.py");
    const goOutPath = path.join(clientsDir, "task_ledger_client.go");

    const clientTargets: Array<{ format: ClientExportFormat; outPath: string; expectedToken: string }> = [
      { format: "ts-fetch", outPath: tsOutPath, expectedToken: "export class ApiClientError" },
      { format: "python", outPath: pyOutPath, expectedToken: "class ApiClientError" },
      { format: "go", outPath: goOutPath, expectedToken: "type ApiError struct" }
    ];

    for (const target of clientTargets) {
      const exportRes = await runVibecode(
        [
          "export-client",
          "--format",
          target.format,
          "--out",
          target.outPath,
          "--name",
          "Task Ledger API",
          "--base-url",
          mockHandle.url,
          "--pretty"
        ],
        workDir,
        vaultDir
      );
      assert.equal(
        exportRes.status,
        0,
        `export-client --format ${target.format} failed:\n${exportRes.stdout}\n${exportRes.stderr}`
      );
      assert.match(exportRes.stdout, /\[CLIENT SDK\]/);
      assert.ok(exportRes.stdout.includes(target.format));
      assert.equal(ANSI_RE.test(exportRes.stdout), false, "piped --pretty must emit zero ANSI");
      assert.equal(fs.existsSync(target.outPath), true, `expected emitted client at ${target.outPath}`);

      const written = fs.readFileSync(target.outPath, "utf8");
      assert.ok(written.includes(target.expectedToken), `expected ${target.expectedToken} in ${target.format}`);

      // Cross-check CLI output matches programmatic SDK exportClientCode byte-for-byte
      const sdkClient = exportClientCode(contract, {
        format: target.format,
        title: "Task Ledger API",
        baseUrl: mockHandle.url
      });
      assert.equal(sdkClient.exportedCount, 4);
      assert.equal(sdkClient.skippedCount, 1);
      assert.equal(written, sdkClient.content);
    }

    // Dynamically import and execute the generated ts-fetch TypeScript client in Node 24
    const mod = (await import(pathToFileURL(tsOutPath).href)) as GeneratedTsClientModule;
    const client = mod.createClient({
      baseUrl: mockHandle.url,
      headers: { "X-Example-Runner": "ex13" }
    });

    // Typed 200 GET /health
    const health = await client.getHealth();
    assert.equal(typeof health.ok, "boolean");
    assert.equal(health.service, "task-ledger");
    assert.ok(health.version.length >= 1);

    // Typed 200 GET /v1/tasks?status=open
    const list = await client.getV1Tasks();
    assert.equal(list.statusFilter, "open");
    assert.ok(list.count >= 1);
    assert.ok(Array.isArray(list.items) && list.items.length >= 1);
    assert.equal(list.items[0].status, "open");
    assert.match(list.items[0].code, /^TSK-[0-9]+$/);

    // Typed 200 GET /v1/tasks/42
    const single = await client.getV1Tasks42();
    assert.match(single.code, /^TSK-[0-9]+$/);
    assert.ok(single.title.length >= 2);

    // Typed 201 POST /v1/tasks
    const created = await client.postV1Tasks({
      title: "Ship release checklist",
      priority: "high"
    });
    assert.equal(created.title, "Ship release checklist");
    assert.equal(created.status, "created");
    assert.equal(created.priority, "high");
    assert.match(created.code, /^TSK-[0-9]+$/);

    // Typed 404 ApiClientError on mismatched query under strictQuery
    await assert.rejects(
      () => client.getV1Tasks({ query: { status: "nonexistent" } }),
      (err: unknown) => {
        assert.ok(err instanceof mod.ApiClientError, "expected ApiClientError instance");
        assert.equal(err.status, 404);
        assert.deepEqual([...err.expectedStatuses], [200]);
        assert.equal(err.method, "GET");
        assert.ok(err.message.includes("expected status 200, got 404"));
        return true;
      }
    );

    console.log(
      "2. export-client (ts-fetch, python, go) & live ts-fetch execution -> ok (exported=4, skipped=1, live=200/201 ok, 404=ApiClientError)"
    );

    // 3. CLI export-har (W3C HAR 1.2) -> lossless roundtrip ingest -> verifyContract 100% hard parity
    const harOutPath = path.join(workDir, "task-ledger.har");
    const harCliRes = await runVibecode(
      [
        "export-har",
        "--out",
        harOutPath,
        "--name",
        "Task Ledger Archive",
        "--base-url",
        mockHandle.url,
        "--pretty"
      ],
      workDir,
      vaultDir
    );
    assert.equal(
      harCliRes.status,
      0,
      `export-har failed:\n${harCliRes.stdout}\n${harCliRes.stderr}`
    );
    assert.match(harCliRes.stdout, /\[HAR EXPORT\] W3C HAR 1\.2/);
    assert.equal(ANSI_RE.test(harCliRes.stdout), false, "piped --pretty must emit zero ANSI");
    assert.equal(fs.existsSync(harOutPath), true, "expected exported HAR file on disk");

    const harRaw = fs.readFileSync(harOutPath, "utf8");
    const harDoc = JSON.parse(harRaw) as HarLogDoc;
    assert.equal(harDoc.log?.version, "1.2");
    assert.equal(harDoc.log?.creator?.name, "vibecode-anything");
    assert.equal(harDoc.log?.entries?.length, 5, "expected 4 HTTP + 1 web_route HAR entries");

    const sdkHar = exportHarArchive(contract, {
      title: "Task Ledger Archive",
      baseUrl: mockHandle.url,
      pretty: true
    });
    assert.equal(sdkHar.exportedCount, 5);
    assert.equal(sdkHar.skippedCount, 0);
    assert.equal(harRaw, sdkHar.content);

    // Roundtrip ingest the exported HAR 1.2 archive into an isolated scratch workspace
    const ingested = await ingest({
      source: harOutPath,
      domain: "api",
      cwd: roundtripDir,
      baseUrl: mockHandle.url
    });
    assert.equal(ingested.invariants.length, 5, "expected all 5 HAR entries to roundtrip");

    const postRoundtrip = ingested.invariants.find(
      (inv) => inv.type === "http" && inv.input.method === "POST" && inv.input.path === "/v1/tasks"
    );
    assert.ok(postRoundtrip, "expected POST /v1/tasks to survive HAR roundtrip");
    assert.equal(postRoundtrip.expected.status, 201);

    const webRoundtrip = ingested.invariants.find((inv) => inv.type === "web_route");
    assert.ok(webRoundtrip, "expected web_route /board to survive HAR roundtrip");
    assert.equal(webRoundtrip.expected.titleContains, "Task Ledger");

    const baseRoundtrip = makeDefaultContract({
      name: "task-ledger-har-roundtrip",
      domain: ingested.domain,
      source: mockHandle.url
    });
    const roundtripDomains = [...new Set(ingested.invariants.map((inv) => inv.domain))] as Domain[];
    const roundtripped: ContractV02 = {
      ...baseRoundtrip,
      target: {
        name: "task-ledger-har-roundtrip",
        domains: roundtripDomains,
        sources: ingested.sources
      },
      artifacts: ingested.artifacts,
      invariants: ingested.invariants
    };

    writeContract(roundtripped, roundtripDir, { force: true, replaceHoldouts: true });
    const storedVisible = readContract(roundtripDir);
    const storedHoldouts = readHoldouts(roundtripDir);
    assert.equal(storedVisible.invariants.length + storedHoldouts.length, 5);
    assert.ok(storedHoldouts.length >= 1, "expected 80/20 holdout partition in isolated vault");

    const report = await verifyContract(
      storedVisible,
      { target: mockHandle.url, cwd: roundtripDir },
      { playwright: null }
    );
    assert.equal(
      report.gate.passed,
      true,
      `HAR roundtrip verify failed:\n${JSON.stringify(report.results, null, 2)}`
    );
    assert.equal(report.hard.passed, 5);
    assert.equal(report.hard.failed, 0);
    assert.equal(report.hard.parity, 1);
    assert.equal(report.antiCheat?.status, "clean");

    console.log(
      `3. export-har (HAR 1.2) & lossless roundtrip verify -> ok (version=${harDoc.log?.version}, entries=${harDoc.log?.entries?.length}, holdouts=${storedHoldouts.length}, verify=${report.hard.passed}/${report.hard.evaluated} hard parity=100%, antiCheat=${report.antiCheat?.status})`
    );
  } finally {
    await mockHandle.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(workDir);
}
