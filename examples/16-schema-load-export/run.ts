#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  exportContractSchemas,
  exportLoadSuite,
  ingest,
  makeDefaultContract,
  parseYaml,
  readContract,
  readHoldouts,
  startContractMockServer,
  validateJsonSchema,
  writeContract,
  type ContractV02,
  type Domain
} from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  holdouts?: number;
  addedInvariants?: number;
  mergedDomains?: string[];
  schemaCount?: number;
  scenarioCount?: number;
  format?: string;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface NodeBenchSummary {
  title: string;
  format: string;
  baseUrl: string;
  strict: boolean;
  vus: number;
  iterations: number;
  scenarios: number;
  totalRequests: number;
  passedRequests: number;
  failedRequests: number;
  errorRate: number;
  durationMs: number;
  rps: number;
  latencyMs: {
    min: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    avg: number;
  };
  thresholds: {
    maxErrorRate: number;
    maxP95Ms: number;
    passed: boolean;
  };
  failures: string[];
}

type RuntimeGuardFn = (value: unknown) => boolean;

const ANSI_RE = /\x1b\[[0-9;]*m/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const OPENAPI_SPEC = path.join(HERE, "openapi.yaml");
const CLI_TOOL = path.join(HERE, "cli-tool.mjs");

const quote = (value: string): string => `"${value}"`;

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

function runProcess(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string | undefined> = {}
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...envOverrides },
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

function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliRunResult> {
  return runProcess([CLI, ...args], cwd, { VIBECODE_VAULT_DIR: vaultDir });
}

async function startDriftedOrderServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    const sendJson = (status: number, payload: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (method === "GET" && parsed.pathname === "/health") {
      // Subtle schema drift: service enum expects "order-pulse", drifted to "order-pulse-legacy"
      sendJson(200, { ok: true, service: "order-pulse-legacy", version: "1.2.0" });
      return;
    }

    if (method === "GET" && parsed.pathname === "/v1/orders") {
      // Subtle schema drift: total must be integer >= 1 and items minItems 1
      sendJson(200, { status: "confirmed", total: 0, items: [] });
      return;
    }

    if (method === "POST" && parsed.pathname === "/v1/orders") {
      // Subtle status drift: contract expects 201 Created, server returns 200 OK
      sendJson(200, {
        id: "11111111-1111-4111-8111-111111111111",
        customerEmail: "buyer@example.com",
        status: "pending",
        totalCents: 3990,
        items: [{ sku: "SKU-1042", qty: 2, unitCents: 1995 }]
      });
      return;
    }

    if (method === "GET" && parsed.pathname === "/v1/orders/101") {
      // Subtle schema drift: missing required customerEmail and wrong status enum
      sendJson(200, {
        id: "11111111-1111-4111-8111-111111111111",
        status: "cancelled",
        totalCents: 1995,
        items: [{ sku: "SKU-1042", qty: 1, unitCents: 1995 }]
      });
      return;
    }

    sendJson(404, { error: "not_found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex16-"));
const vaultDir = path.join(workDir, "vault");
const cliDir = path.join(workDir, "cli-ws");
const exportDir = path.join(workDir, "exports");
fs.mkdirSync(vaultDir, { recursive: true });
fs.mkdirSync(cliDir, { recursive: true });
fs.mkdirSync(exportDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // 1. Ingest OpenAPI 3.0.3 (GET + POST, auth headers stripped) + ingest CLI -> merge unified contract
  const apiIngested = await ingest({
    source: OPENAPI_SPEC,
    domain: "api",
    includeMutating: true,
    offline: true,
    headers: { Authorization: "Bearer order-pulse-secret-token-777" },
    cwd: workDir
  });
  assert.equal(apiIngested.domain, "api");
  assert.equal(apiIngested.invariants.length, 4, "expected 3 GET + 1 POST OpenAPI invariants");

  const apiBase = makeDefaultContract({
    name: "order-pulse",
    domain: "api",
    source: OPENAPI_SPEC
  });
  const apiContract: ContractV02 = {
    ...apiBase,
    target: {
      name: "order-pulse",
      domains: ["api"] as Domain[],
      sources: apiIngested.sources
    },
    artifacts: apiIngested.artifacts,
    invariants: apiIngested.invariants
  };
  writeContract(apiContract, workDir, { force: true, replaceHoldouts: true });

  const cliCommand = `${quote(process.execPath)} ${quote(CLI_TOOL)}`;
  const cliIngestRes = await runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      cliCommand,
      "--probe",
      "catalog --category hardware --json",
      "--probe",
      "quote --sku SKU-1042 --qty 2 --currency USD --json",
      "--name",
      "order-cli",
      "--force"
    ],
    cliDir,
    vaultDir
  );
  assert.equal(
    cliIngestRes.status,
    0,
    `cli ingest failed:\n${cliIngestRes.stdout}\n${cliIngestRes.stderr}`
  );
  assert.equal(cliIngestRes.json?.ok, true);
  assert.equal(cliIngestRes.json?.domain, "cli");

  const cliVisible = readContract(cliDir);
  const cliHoldouts = readHoldouts(cliDir);
  assert.ok(cliVisible.invariants.length >= 2, "expected visible CLI invariants");
  assert.ok(cliHoldouts.length >= 1, "expected CLI holdouts stored in isolated vault");

  const cliContractPath = path.join(cliDir, ".vibecode", "contract.json");
  const mergeRes = await runVibecode(
    ["merge", "--with", cliContractPath, "--name", "order-pulse"],
    workDir,
    vaultDir
  );
  assert.equal(mergeRes.status, 0, `merge failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`);
  assert.equal(mergeRes.json?.ok, true);
  assert.equal(mergeRes.json?.command, "merge");

  const unifiedContract = readContract(workDir);
  const httpCount = unifiedContract.invariants.filter((i) => i.type === "http").length;
  const cliCount = unifiedContract.invariants.filter((i) => i.type === "command").length;
  assert.equal(httpCount, 4, "merged contract must preserve 4 HTTP invariants");
  assert.ok(cliCount >= 2, "merged contract must include CLI invariants");
  assert.ok(unifiedContract.target.domains.includes("api"));
  assert.ok(unifiedContract.target.domains.includes("cli"));

  const mergedRaw = JSON.stringify(unifiedContract);
  const leakedSecrets = ["order-pulse-secret-token-777", "op_live_demo_secret_key", ".vibecode-vault"];
  for (const secret of leakedSecrets) {
    assert.equal(mergedRaw.includes(secret), false, `merged contract leaked secret: ${secret}`);
  }

  console.log(
    `1. ingest openapi.yaml + cli-tool.mjs & merge -> ok (domains=${unifiedContract.target.domains.join("+")}, visible=${unifiedContract.invariants.length}: ${httpCount} http + ${cliCount} cli, holdouts=${cliHoldouts.length} in vault, secretsStripped=true)`
  );

  // 2. export-schema (zod, json-schema, typescript --strict) + live JSON Schema & Node 24 TS guard checks
  const zodPath = path.join(exportDir, "order-pulse.zod.ts");
  const jsonSchemaPath = path.join(exportDir, "order-pulse.schema.json");
  const tsGuardPath = path.join(exportDir, "order-pulse.guards.ts");

  const zodCliRes = await runVibecode(
    [
      "export-schema",
      "--format",
      "zod",
      "--out",
      zodPath,
      "--name",
      "Order Pulse Schemas",
      "--strict",
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(zodCliRes.status, 0, `export-schema zod failed:\n${zodCliRes.stdout}\n${zodCliRes.stderr}`);
  assert.match(zodCliRes.stdout, /\[SCHEMA EXPORT\] zod/);
  assert.equal(ANSI_RE.test(zodCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const jsonSchemaCliRes = await runVibecode(
    [
      "export-schema",
      "--format",
      "json-schema",
      "--out",
      jsonSchemaPath,
      "--name",
      "Order Pulse Schemas",
      "--strict"
    ],
    workDir,
    vaultDir
  );
  assert.equal(
    jsonSchemaCliRes.status,
    0,
    `export-schema json-schema failed:\n${jsonSchemaCliRes.stdout}\n${jsonSchemaCliRes.stderr}`
  );
  assert.equal(jsonSchemaCliRes.json?.ok, true);
  assert.equal(jsonSchemaCliRes.json?.format, "json-schema");

  const tsGuardCliRes = await runVibecode(
    [
      "export-schema",
      "--format",
      "typescript",
      "--out",
      tsGuardPath,
      "--name",
      "Order Pulse Schemas",
      "--strict",
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(
    tsGuardCliRes.status,
    0,
    `export-schema typescript failed:\n${tsGuardCliRes.stdout}\n${tsGuardCliRes.stderr}`
  );
  assert.match(tsGuardCliRes.stdout, /\[SCHEMA EXPORT\] typescript/);
  assert.equal(ANSI_RE.test(tsGuardCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const zodRaw = fs.readFileSync(zodPath, "utf8");
  const jsonSchemaRaw = fs.readFileSync(jsonSchemaPath, "utf8");
  const tsGuardRaw = fs.readFileSync(tsGuardPath, "utf8");

  // Confirm CLI output matches programmatic SDK output byte-for-byte
  const sdkZod = exportContractSchemas(unifiedContract, {
    format: "zod",
    title: "Order Pulse Schemas",
    strict: true
  });
  const sdkJsonSchema = exportContractSchemas(unifiedContract, {
    format: "json-schema",
    title: "Order Pulse Schemas",
    strict: true
  });
  const sdkTs = exportContractSchemas(unifiedContract, {
    format: "typescript",
    title: "Order Pulse Schemas",
    strict: true
  });
  assert.equal(zodRaw, sdkZod.content);
  assert.equal(jsonSchemaRaw, sdkJsonSchema.content);
  assert.equal(tsGuardRaw, sdkTs.content);
  assert.ok(sdkZod.schemaCount >= 7, `expected >= 7 schemas (HTTP + CLI), got ${sdkZod.schemaCount}`);
  assert.equal(sdkJsonSchema.schemaCount, sdkZod.schemaCount);
  assert.equal(sdkTs.schemaCount, sdkZod.schemaCount);
  assert.match(zodRaw, /import \{ z \} from "zod";/);
  assert.match(zodRaw, /\.strict\(\)/);

  for (const secret of leakedSecrets) {
    assert.equal(zodRaw.includes(secret), false, `zod export leaked secret: ${secret}`);
    assert.equal(jsonSchemaRaw.includes(secret), false, `json-schema export leaked secret: ${secret}`);
    assert.equal(tsGuardRaw.includes(secret), false, `typescript export leaked secret: ${secret}`);
  }
  for (const holdout of cliHoldouts) {
    assert.equal(zodRaw.includes(holdout.id), false, `zod export leaked holdout ID: ${holdout.id}`);
    assert.equal(jsonSchemaRaw.includes(holdout.id), false, `json-schema export leaked holdout ID: ${holdout.id}`);
    assert.equal(tsGuardRaw.includes(holdout.id), false, `typescript export leaked holdout ID: ${holdout.id}`);
  }

  // Validate real payloads using validateJsonSchema() against emitted JSON Schema 2020-12 $defs
  const schemaBundle = JSON.parse(jsonSchemaRaw) as {
    $schema: string;
    title: string;
    $defs: Record<string, Record<string, unknown>>;
  };
  assert.equal(schemaBundle.$schema, "https://json-schema.org/draft/2020-12/schema");
  const defNames = Object.keys(schemaBundle.$defs);
  assert.equal(defNames.length, sdkJsonSchema.schemaCount);

  const healthRespDef = defNames.find((n) => n.endsWith("Response") && /health/i.test(n));
  const createOrderReqDef = defNames.find((n) => n.endsWith("Request") && /orders/i.test(n));
  const listOrdersRespDef = defNames.find((n) => n.endsWith("Response") && /get/i.test(n) && /orders/i.test(n) && !/101/.test(n));
  const quoteStdoutDef = defNames.find((n) => n.endsWith("Stdout") && /quote/i.test(n));
  assert.ok(healthRespDef, `expected Health Response def in ${defNames.join(", ")}`);
  assert.ok(createOrderReqDef, `expected Create Order Request def in ${defNames.join(", ")}`);
  assert.ok(listOrdersRespDef, `expected List Orders Response def in ${defNames.join(", ")}`);
  assert.ok(quoteStdoutDef, `expected CLI Quote Stdout def in ${defNames.join(", ")}`);

  const validHealth = { ok: true, service: "order-pulse", version: "1.2.0" };
  const validCreateReq = {
    customerEmail: "buyer@example.com",
    currency: "USD",
    items: [{ sku: "SKU-1042", qty: 2, unitCents: 1995 }]
  };
  const validListResp = {
    status: "confirmed",
    total: 1,
    items: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        customerEmail: "buyer@example.com",
        status: "confirmed",
        totalCents: 3990,
        items: [{ sku: "SKU-1042", qty: 2, unitCents: 1995 }]
      }
    ]
  };
  const validQuoteStdout = {
    ok: true,
    command: "quote",
    sku: "SKU-1042",
    qty: 2,
    currency: "USD",
    unitCents: 1995,
    subtotalCents: 3990,
    taxCents: 319,
    totalCents: 4309
  };

  assert.deepEqual(validateJsonSchema(validHealth, schemaBundle.$defs[healthRespDef]), []);
  assert.deepEqual(validateJsonSchema(validCreateReq, schemaBundle.$defs[createOrderReqDef]), []);
  assert.deepEqual(validateJsonSchema(validListResp, schemaBundle.$defs[listOrdersRespDef]), []);
  assert.deepEqual(validateJsonSchema(validQuoteStdout, schemaBundle.$defs[quoteStdoutDef]), []);

  // Drifted + extra-key payloads must fail validateJsonSchema() under --strict
  assert.ok(
    validateJsonSchema({ ok: true, service: "wrong-svc", version: "1.2.0" }, schemaBundle.$defs[healthRespDef]).length > 0,
    "drifted enum value must fail JSON Schema validation"
  );
  assert.ok(
    validateJsonSchema({ ...validHealth, injectedExtra: true }, schemaBundle.$defs[healthRespDef]).length > 0,
    "strict JSON Schema must reject extra properties"
  );
  assert.ok(
    validateJsonSchema(
      {
        ...validListResp,
        items: [{ ...validListResp.items[0], customerEmail: "not-an-email" }]
      },
      schemaBundle.$defs[listOrdersRespDef]
    ).length > 0,
    "invalid email format must fail JSON Schema validation"
  );
  assert.ok(
    validateJsonSchema(
      {
        ...validListResp,
        items: [{ ...validListResp.items[0], items: [{ sku: "BAD-SKU", qty: 2, unitCents: 1995 }] }]
      },
      schemaBundle.$defs[listOrdersRespDef]
    ).length > 0,
    "invalid SKU regex pattern must fail JSON Schema validation"
  );

  // Dynamically import the emitted TypeScript runtime guards directly on Node 24
  const guardModule = (await import(pathToFileURL(tsGuardPath).href)) as Record<string, unknown>;
  const getGuard = (name: string): RuntimeGuardFn => {
    const fn = guardModule[`is${name}`];
    assert.equal(typeof fn, "function", `expected exported runtime type guard is${name}()`);
    return fn as RuntimeGuardFn;
  };

  const isHealthResp = getGuard(healthRespDef);
  const isCreateOrderReq = getGuard(createOrderReqDef);
  const isListOrdersResp = getGuard(listOrdersRespDef);
  const isQuoteStdout = getGuard(quoteStdoutDef);

  // Valid payloads pass
  assert.equal(isHealthResp(validHealth), true);
  assert.equal(isCreateOrderReq(validCreateReq), true);
  assert.equal(isListOrdersResp(validListResp), true);
  assert.equal(isQuoteStdout(validQuoteStdout), true);

  // Drifted payloads fail
  assert.equal(isHealthResp({ ok: true, service: "drifted-svc", version: "1.2.0" }), false);
  assert.equal(isCreateOrderReq({ ...validCreateReq, currency: 42 }), false);
  assert.equal(
    isListOrdersResp({
      ...validListResp,
      items: [{ ...validListResp.items[0], id: "not-a-uuid" }]
    }),
    false
  );
  assert.equal(
    isListOrdersResp({
      ...validListResp,
      items: [{ ...validListResp.items[0], items: [{ sku: "BAD-SKU", qty: 2, unitCents: 1995 }] }]
    }),
    false
  );
  assert.equal(isQuoteStdout({ ...validQuoteStdout, totalCents: "4309" }), false);

  // Strict extra-key payloads fail
  assert.equal(isHealthResp({ ...validHealth, unexpectedKey: 123 }), false);
  assert.equal(isCreateOrderReq({ ...validCreateReq, adminOverride: true }), false);
  assert.equal(isListOrdersResp({ ...validListResp, shadowField: "drift" }), false);
  assert.equal(isQuoteStdout({ ...validQuoteStdout, extraField: "nope" }), false);

  // Prototype-pollution (__proto__) own-property payloads fail
  const protoHealth = JSON.parse('{"ok":true,"service":"order-pulse","version":"1.2.0","__proto__":{"polluted":true}}') as unknown;
  const protoCreateReq = JSON.parse(
    '{"customerEmail":"buyer@example.com","currency":"USD","items":[{"sku":"SKU-1042","qty":2,"unitCents":1995}],"__proto__":{"isAdmin":true}}'
  ) as unknown;
  assert.equal(isHealthResp(protoHealth), false, "TS guard must reject own __proto__ key");
  assert.equal(isCreateOrderReq(protoCreateReq), false, "TS guard must reject nested/root __proto__ key");

  console.log(
    `2. export-schema (zod, json-schema, typescript --strict) & live Node 24 guards -> ok (schemas=${sdkTs.schemaCount}, jsonSchemaChecked=4 valid + 4 rejected, tsGuards=4 valid pass / drifted+extraKey+__proto__ rejected)`
  );

  // 3. export-load (k6, artillery parsed via parseYaml, live node-bench against contract mock & drifted server)
  const contractMock = await startContractMockServer(unifiedContract, { host: "127.0.0.1", port: 0 });
  const driftedServer = await startDriftedOrderServer();

  try {
    assert.equal(contractMock.routes.length, 4, "expected 4 synthesized HTTP mock routes");

    const k6Path = path.join(exportDir, "order-pulse.k6.js");
    const artilleryPath = path.join(exportDir, "order-pulse.artillery.yml");
    const nodeBenchPath = path.join(exportDir, "order-pulse.bench.mjs");

    const k6CliRes = await runVibecode(
      [
        "export-load",
        "--format",
        "k6",
        "--out",
        k6Path,
        "--name",
        "Order Pulse Load",
        "--base-url",
        contractMock.url,
        "--strict",
        "--pretty"
      ],
      workDir,
      vaultDir
    );
    assert.equal(k6CliRes.status, 0, `export-load k6 failed:\n${k6CliRes.stdout}\n${k6CliRes.stderr}`);
    assert.match(k6CliRes.stdout, /\[LOAD EXPORT\] k6/);
    assert.equal(ANSI_RE.test(k6CliRes.stdout), false, "piped --pretty must emit zero ANSI");

    const artilleryCliRes = await runVibecode(
      [
        "export-load",
        "--format",
        "artillery",
        "--out",
        artilleryPath,
        "--name",
        "Order Pulse Load",
        "--base-url",
        contractMock.url
      ],
      workDir,
      vaultDir
    );
    assert.equal(
      artilleryCliRes.status,
      0,
      `export-load artillery failed:\n${artilleryCliRes.stdout}\n${artilleryCliRes.stderr}`
    );
    assert.equal(artilleryCliRes.json?.ok, true);
    assert.equal(artilleryCliRes.json?.format, "artillery");

    const benchCliRes = await runVibecode(
      [
        "export-load",
        "--format",
        "node-bench",
        "--out",
        nodeBenchPath,
        "--name",
        "Order Pulse Load",
        "--base-url",
        contractMock.url,
        "--pretty"
      ],
      workDir,
      vaultDir
    );
    assert.equal(
      benchCliRes.status,
      0,
      `export-load node-bench failed:\n${benchCliRes.stdout}\n${benchCliRes.stderr}`
    );
    assert.match(benchCliRes.stdout, /\[LOAD EXPORT\] node-bench/);
    assert.equal(ANSI_RE.test(benchCliRes.stdout), false, "piped --pretty must emit zero ANSI");

    const k6Raw = fs.readFileSync(k6Path, "utf8");
    const artilleryRaw = fs.readFileSync(artilleryPath, "utf8");
    const benchRaw = fs.readFileSync(nodeBenchPath, "utf8");

    // Verify SDK parity & zero secret/holdout leakage
    const sdkK6 = exportLoadSuite(unifiedContract, {
      format: "k6",
      title: "Order Pulse Load",
      baseUrl: contractMock.url,
      strict: true
    });
    const sdkArtillery = exportLoadSuite(unifiedContract, {
      format: "artillery",
      title: "Order Pulse Load",
      baseUrl: contractMock.url
    });
    const sdkBench = exportLoadSuite(unifiedContract, {
      format: "node-bench",
      title: "Order Pulse Load",
      baseUrl: contractMock.url
    });
    assert.equal(k6Raw, sdkK6.content);
    assert.equal(artilleryRaw, sdkArtillery.content);
    assert.equal(benchRaw, sdkBench.content);
    assert.equal(sdkK6.scenarioCount, 4);
    assert.equal(sdkArtillery.scenarioCount, 4);
    assert.equal(sdkBench.scenarioCount, 4);

    assert.match(k6Raw, /import http from "k6\/http";/);
    assert.match(k6Raw, /p\(95\)<250/);

    // Parse Artillery YAML with vibecode-anything's built-in zero-dep parseYaml()
    const artilleryDoc = parseYaml(artilleryRaw) as {
      config?: {
        target?: string;
        phases?: Array<{ duration?: number; arrivalRate?: number }>;
        defaults?: { headers?: { Authorization?: string } };
      };
      scenarios?: Array<{ name?: string; flow?: Array<Record<string, unknown>> }>;
    };
    assert.equal(artilleryDoc.config?.target, "{{$processEnvironment.API_BASE_URL}}");
    assert.equal(artilleryDoc.config?.defaults?.headers?.Authorization, "{{$processEnvironment.API_AUTH_HEADER}}");
    assert.ok(Array.isArray(artilleryDoc.config?.phases) && artilleryDoc.config.phases.length >= 1);
    assert.ok(Array.isArray(artilleryDoc.scenarios) && artilleryDoc.scenarios.length === 4);
    const totalArtillerySteps = artilleryDoc.scenarios.reduce(
      (sum, sc) => sum + (Array.isArray(sc.flow) ? sc.flow.length : 0),
      0
    );
    assert.equal(totalArtillerySteps, 4, "Artillery flow must contain all 4 HTTP scenarios");

    for (const secret of leakedSecrets) {
      assert.equal(k6Raw.includes(secret), false, `k6 suite leaked secret: ${secret}`);
      assert.equal(artilleryRaw.includes(secret), false, `artillery suite leaked secret: ${secret}`);
      assert.equal(benchRaw.includes(secret), false, `node-bench suite leaked secret: ${secret}`);
    }
    for (const holdout of cliHoldouts) {
      assert.equal(k6Raw.includes(holdout.id), false, `k6 suite leaked holdout ID: ${holdout.id}`);
      assert.equal(artilleryRaw.includes(holdout.id), false, `artillery suite leaked holdout ID: ${holdout.id}`);
      assert.equal(benchRaw.includes(holdout.id), false, `node-bench suite leaked holdout ID: ${holdout.id}`);
    }

    // Syntax-check generated node-bench ESM runner
    const syntaxCheck = spawnSync(process.execPath, ["--check", nodeBenchPath], {
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(syntaxCheck.status, 0, `node --check failed on node-bench:\n${syntaxCheck.stderr}`);

    // Run live node-bench against startContractMockServer() -> expect exit 0
    const passRun = await runProcess([nodeBenchPath], workDir, {
      API_BASE_URL: contractMock.url,
      LOAD_VUS: "2",
      LOAD_ITERATIONS: "5"
    });
    assert.equal(
      passRun.status,
      0,
      `node-bench against contract mock failed:\nstdout:\n${passRun.stdout}\nstderr:\n${passRun.stderr}`
    );
    const passSummary = JSON.parse(passRun.stdout) as NodeBenchSummary;
    assert.equal(passSummary.format, "node-bench");
    assert.equal(passSummary.scenarios, 4);
    assert.equal(passSummary.totalRequests, 20);
    assert.equal(passSummary.passedRequests, 20);
    assert.equal(passSummary.failedRequests, 0);
    assert.equal(passSummary.errorRate, 0);
    assert.equal(passSummary.thresholds.passed, true);
    assert.ok(passSummary.rps > 0, "expected positive RPS");

    // Run the EXACT same node-bench runner against subtly drifted local mock server -> expect exit 1
    const driftRun = await runProcess([nodeBenchPath], workDir, {
      API_BASE_URL: driftedServer.url,
      LOAD_VUS: "2",
      LOAD_ITERATIONS: "2"
    });
    assert.equal(
      driftRun.status,
      1,
      `node-bench against drifted server must exit 1, got ${String(driftRun.status)}:\n${driftRun.stdout}`
    );
    const driftSummary = JSON.parse(driftRun.stdout) as NodeBenchSummary;
    assert.ok(driftSummary.failedRequests > 0, "expected drifted server to trigger failedRequests > 0");
    assert.equal(driftSummary.thresholds.passed, false);
    assert.ok(driftSummary.failures.length > 0, "expected concrete failure diagnostics on drifted server");

    console.log(
      `3. export-load (k6, artillery YAML, live node-bench) -> ok (scenarios=${sdkBench.scenarioCount}, pass=exit 0 [${passSummary.passedRequests}/${passSummary.totalRequests}, p50=${passSummary.latencyMs.p50}ms, p95=${passSummary.latencyMs.p95}ms, rps=${passSummary.rps}], drifted=exit 1 [failed=${driftSummary.failedRequests}/${driftSummary.totalRequests}])`
    );
  } finally {
    await contractMock.close();
    await driftedServer.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(workDir);
}
