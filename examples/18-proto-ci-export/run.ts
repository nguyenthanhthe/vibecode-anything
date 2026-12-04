#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  exportCiPipeline,
  parseYaml,
  readContract,
  readHoldouts,
  type ContractV02,
  type Invariant
} from "../../dist/index.js";

interface VerifySummaryBucket {
  passed?: number;
  total?: number;
  parity?: number;
}

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  holdouts?: number;
  addedInvariants?: number;
  mergedDomains?: string[];
  format?: string;
  invariantCount?: number;
  domainSummary?: string[];
  sliceIds?: string[];
  warnings?: unknown[];
  gate?: {
    status?: string;
    exitCode?: number;
  };
  hard?: VerifySummaryBucket;
  results?: Array<{
    id?: string;
    status?: string;
    failures?: string[];
  }>;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

type ReceiverMode = "honest" | "drifted";

interface RecordedRpcCall {
  method: string;
  pathname: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface EphemeralGrpcJsonServer {
  url: string;
  setMode: (mode: ReceiverMode) => void;
  getCalls: () => RecordedRpcCall[];
  clearCalls: () => void;
  close: () => Promise<void>;
}

const ANSI_RE = /\x1b\[[0-9;]*m/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const PROTO_SPEC = path.join(HERE, "orders.proto");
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

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw) as unknown);
      } catch {
        resolve(raw);
      }
    });
    req.on("error", reject);
  });
}

async function startGrpcJsonServer(): Promise<EphemeralGrpcJsonServer> {
  let mode: ReceiverMode = "honest";
  const calls: RecordedRpcCall[] = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = await readJsonBody(req);
      calls.push({ method, pathname: parsed.pathname, headers: req.headers, body });

      const sendJson = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      const bodyObj =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null;

      // 1. google.api.http POST /v1/orders
      if (method === "POST" && parsed.pathname === "/v1/orders") {
        if (mode === "drifted") {
          // Subtle drift: invalid OrderStatus enum value ("ORDER_STATUS_ARCHIVED")
          sendJson(200, {
            orderId: "ORD-9001",
            customerId: typeof bodyObj?.customerId === "string" ? bodyObj.customerId : "sample",
            status: "ORDER_STATUS_ARCHIVED",
            items: [{ sku: "SKU-1", quantity: 1, unitPrice: 12.5 }],
            totalAmount: 12.5,
            metadata: { channel: "api" }
          });
          return;
        }
        sendJson(200, {
          orderId: "ORD-9001",
          customerId: typeof bodyObj?.customerId === "string" ? bodyObj.customerId : "sample",
          status: "ORDER_STATUS_CONFIRMED",
          items: [{ sku: "SKU-1", quantity: 1, unitPrice: 12.5 }],
          totalAmount: 12.5,
          metadata: { channel: "api" }
        });
        return;
      }

      // 2. google.api.http GET /v1/orders/{order_id} -> /v1/orders/sample
      if (method === "GET" && parsed.pathname === "/v1/orders/sample") {
        if (mode === "drifted") {
          // Subtle drift: totalAmount encoded as string instead of number and missing required metadata
          sendJson(200, {
            orderId: "sample",
            customerId: "cust_acme",
            status: "ORDER_STATUS_PENDING",
            items: [{ sku: "SKU-2", quantity: 2, unitPrice: 25.0 }],
            totalAmount: "50.00"
          });
          return;
        }
        sendJson(200, {
          orderId: "sample",
          customerId: "cust_acme",
          status: "ORDER_STATUS_PENDING",
          items: [{ sku: "SKU-2", quantity: 2, unitPrice: 25.0 }],
          totalAmount: 50.0,
          metadata: { source: "catalog" }
        });
        return;
      }

      // 3. ConnectRPC / gRPC-JSON POST /orders.v1.OrderService/CancelOrder
      if (method === "POST" && parsed.pathname === "/orders.v1.OrderService/CancelOrder") {
        const orderId = typeof bodyObj?.orderId === "string" ? bodyObj.orderId : "sample";
        if (mode === "drifted") {
          // Subtle drift: wrong HTTP status (201) and non-boolean cancelled flag
          sendJson(201, {
            orderId,
            status: "ORDER_STATUS_CANCELLED",
            cancelled: "yes"
          });
          return;
        }
        sendJson(200, {
          orderId,
          status: "ORDER_STATUS_CANCELLED",
          cancelled: true
        });
        return;
      }

      sendJson(404, { error: "not_found" });
    })();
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
    setMode(nextMode: ReceiverMode): void {
      mode = nextMode;
    },
    getCalls(): RecordedRpcCall[] {
      return [...calls];
    },
    clearCalls(): void {
      calls.length = 0;
    },
    close: async (): Promise<void> => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as Record<string, unknown>;
}

function assertMakefileTabRecipes(makefileContent: string, expectedTargets: readonly string[]): void {
  const lines = makefileContent.split(/\r?\n/);
  for (const target of expectedTargets) {
    const idx = lines.findIndex((line) => line === `${target}:`);
    assert.ok(idx >= 0, `Makefile missing target "${target}:"`);
    const recipeLine = lines[idx + 1] ?? "";
    assert.ok(
      recipeLine.startsWith("\t"),
      `Makefile target "${target}:" must have a genuine TAB-indented recipe, got: ${JSON.stringify(recipeLine)}`
    );
  }
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex18-"));
const vaultDir = path.join(workDir, "vault");
const cliDir = path.join(workDir, "cli-ws");
const exportDir = path.join(workDir, "exports");
fs.mkdirSync(vaultDir, { recursive: true });
fs.mkdirSync(cliDir, { recursive: true });
fs.mkdirSync(exportDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

const LEAKED_SECRETS = [
  "ord_cli_runtime_secret_999",
  "ord_demo_api_secret_444",
  "ord_comment_secret_777",
  "ord_injected_secret_555",
  ".vibecode-vault"
];

try {
  // 1. Zero-flag .proto ingest (auto-detected without --domain) + cli-tool.mjs ingest -> merge unified contract
  const protoIngestRes = await runVibecode(
    [
      "ingest",
      "--source",
      PROTO_SPEC,
      "--header",
      "Authorization: Bearer ord_cli_runtime_secret_999",
      "--header",
      "X-API-Key: ord_demo_api_secret_444",
      "--header",
      "X-Client-App: orders-gateway",
      "--name",
      "orders-svc",
      "--force"
    ],
    workDir,
    vaultDir
  );
  assert.equal(
    protoIngestRes.status,
    0,
    `proto ingest failed:\n${protoIngestRes.stdout}\n${protoIngestRes.stderr}`
  );
  assert.equal(protoIngestRes.json?.ok, true);
  assert.equal(protoIngestRes.json?.domain, "api");
  assert.equal(protoIngestRes.json?.invariants, 3, "expected 3 unary proto RPC HTTP invariants");

  const cliCommand = `${quote(process.execPath)} ${quote(CLI_TOOL)}`;
  const cliIngestRes = await runVibecode(
    [
      "ingest",
      "--domain",
      "cli",
      "--source",
      cliCommand,
      "--probe",
      "catalog --status confirmed --json",
      "--probe",
      "inspect --order ORD-1001 --discount 10 --json",
      "--name",
      "orders-cli",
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
    ["merge", "--with", cliContractPath, "--name", "orders-svc"],
    workDir,
    vaultDir
  );
  assert.equal(mergeRes.status, 0, `merge failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`);
  assert.equal(mergeRes.json?.ok, true);
  assert.equal(mergeRes.json?.command, "merge");

  const unifiedContract = readContract(workDir);
  const httpInvs = unifiedContract.invariants.filter((i) => i.type === "http");
  const cliInvs = unifiedContract.invariants.filter((i) => i.type === "command");
  assert.equal(httpInvs.length, 3, "merged contract must preserve 3 proto RPC HTTP invariants");
  assert.ok(cliInvs.length >= 2, "merged contract must include CLI invariants");
  assert.ok(unifiedContract.target.domains.includes("api"));
  assert.ok(unifiedContract.target.domains.includes("cli"));

  const createInv = httpInvs.find((i) => i.input.method === "POST" && i.input.path === "/v1/orders");
  const getInv = httpInvs.find((i) => i.input.method === "GET" && i.input.path === "/v1/orders/sample");
  const cancelInv = httpInvs.find(
    (i) => i.input.method === "POST" && i.input.path === "/orders.v1.OrderService/CancelOrder"
  );
  assert.ok(createInv, "expected google.api.http POST /v1/orders invariant");
  assert.ok(getInv, "expected google.api.http GET /v1/orders/sample invariant");
  assert.ok(cancelInv, "expected ConnectRPC POST /orders.v1.OrderService/CancelOrder invariant");
  assert.equal(createInv.input.headers?.["X-Client-App"], "orders-gateway");

  const mergedRaw = JSON.stringify(unifiedContract);
  for (const secret of LEAKED_SECRETS) {
    assert.equal(mergedRaw.includes(secret), false, `merged contract leaked secret: ${secret}`);
  }

  console.log(
    `1. ingest orders.proto + cli-tool.mjs & merge -> ok (domains=${unifiedContract.target.domains.join("+")}, visible=${unifiedContract.invariants.length}: ${httpInvs.length} http [2 google.api.http + 1 ConnectRPC] + ${cliInvs.length} cli, holdouts=${cliHoldouts.length} in vault, secretsStripped=true)`
  );

  // 2. Ephemeral 127.0.0.1:0 gRPC-JSON HTTP server: honest passes (exit 0), subtly drifted fails (exit 1)
  const grpcServer = await startGrpcJsonServer();
  try {
    grpcServer.setMode("honest");
    const honestVerify = await runVibecode(
      ["verify", "--target", grpcServer.url, "--slice", "api-endpoints", "--no-report"],
      workDir,
      vaultDir
    );
    assert.equal(
      honestVerify.status,
      0,
      `honest gRPC-JSON verify failed:\n${honestVerify.stdout}\n${honestVerify.stderr}`
    );
    assert.equal(honestVerify.json?.gate?.status, "pass");
    assert.equal(honestVerify.json?.hard?.passed, 3);
    assert.equal(honestVerify.json?.hard?.total, 3);
    assert.equal(honestVerify.json?.hard?.parity, 1);

    const honestCalls = grpcServer.getCalls();
    assert.equal(honestCalls.length, 3, "expected 3 live gRPC-JSON HTTP requests");
    for (const call of honestCalls) {
      assert.equal(call.headers.authorization, undefined, "redacted Authorization header must not be sent");
      assert.equal(call.headers["x-api-key"], undefined, "redacted X-API-Key header must not be sent");
      assert.equal(call.headers["x-client-app"], "orders-gateway", "safe X-Client-App header must be sent");
    }

    grpcServer.clearCalls();
    grpcServer.setMode("drifted");
    const driftedVerify = await runVibecode(
      ["verify", "--target", grpcServer.url, "--slice", "api-endpoints", "--no-report"],
      workDir,
      vaultDir
    );
    assert.equal(
      driftedVerify.status,
      1,
      `drifted gRPC-JSON verify must exit 1, got ${String(driftedVerify.status)}:\n${driftedVerify.stdout}`
    );
    assert.equal(driftedVerify.json?.gate?.status, "fail");
    assert.equal(driftedVerify.json?.hard?.passed, 0);
    assert.equal(driftedVerify.json?.hard?.total, 3);
    const failedCount = (driftedVerify.json?.results ?? []).filter((r) => r.status === "fail").length;
    assert.equal(failedCount, 3, "expected all 3 drifted gRPC-JSON checks to fail");

    console.log(
      `2. live gRPC-JSON verify -> ok (honest=exit 0 [3/3, parity=100%], drifted=exit 1 [failed=${failedCount}/3], serverClosed=true)`
    );
  } finally {
    await grpcServer.close();
  }

  // 3. export-ci across github-actions, gitlab-ci, and makefile --strict --cache (+ --pretty)
  // Re-read contract after Step 2 verify so slice progress persisted to .vibecode/contract.json matches CLI output.
  const contractForCi = readContract(workDir);
  const ghaPath = path.join(exportDir, "vibecode-parity.yml");
  const gitlabPath = path.join(exportDir, ".gitlab-ci.yml");
  const makefilePath = path.join(exportDir, "Makefile.vibecode");
  const ciTarget = "https://orders.prod.example.com";
  const ciTitle = "Orders Parity CI";

  const ghaCliRes = await runVibecode(
    [
      "export-ci",
      "--format",
      "github-actions",
      "--out",
      ghaPath,
      "--name",
      ciTitle,
      "--target",
      ciTarget,
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(ghaCliRes.status, 0, `export-ci github-actions failed:\n${ghaCliRes.stdout}\n${ghaCliRes.stderr}`);
  assert.match(ghaCliRes.stdout, /\[CI EXPORT\] GitHub Actions/);
  assert.equal(ANSI_RE.test(ghaCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const gitlabCliRes = await runVibecode(
    [
      "export-ci",
      "--format",
      "gitlab-ci",
      "--out",
      gitlabPath,
      "--name",
      ciTitle,
      "--target",
      ciTarget
    ],
    workDir,
    vaultDir
  );
  assert.equal(gitlabCliRes.status, 0, `export-ci gitlab-ci failed:\n${gitlabCliRes.stdout}\n${gitlabCliRes.stderr}`);
  assert.equal(gitlabCliRes.json?.ok, true);
  assert.equal(gitlabCliRes.json?.format, "gitlab-ci");
  assert.equal(gitlabCliRes.json?.invariantCount, contractForCi.invariants.length);
  assert.deepEqual(gitlabCliRes.json?.domainSummary, ["api", "cli"]);

  const makefileCliRes = await runVibecode(
    [
      "export-ci",
      "--format",
      "makefile",
      "--out",
      makefilePath,
      "--name",
      ciTitle,
      "--target",
      ciTarget,
      "--strict",
      "--cache",
      "--pretty"
    ],
    workDir,
    vaultDir
  );
  assert.equal(
    makefileCliRes.status,
    0,
    `export-ci makefile failed:\n${makefileCliRes.stdout}\n${makefileCliRes.stderr}`
  );
  assert.match(makefileCliRes.stdout, /\[CI EXPORT\] Makefile/);
  assert.equal(ANSI_RE.test(makefileCliRes.stdout), false, "piped --pretty must emit zero ANSI");

  const ghaRaw = fs.readFileSync(ghaPath, "utf8");
  const gitlabRaw = fs.readFileSync(gitlabPath, "utf8");
  const makefileRaw = fs.readFileSync(makefilePath, "utf8");

  // Confirm CLI output matches programmatic SDK output byte-for-byte
  const sdkGha = exportCiPipeline(contractForCi, {
    format: "github-actions",
    title: ciTitle,
    target: ciTarget
  });
  const sdkGitlab = exportCiPipeline(contractForCi, {
    format: "gitlab-ci",
    title: ciTitle,
    target: ciTarget
  });
  const sdkMakefile = exportCiPipeline(contractForCi, {
    format: "makefile",
    title: ciTitle,
    target: ciTarget,
    strict: true,
    cache: true
  });
  assert.equal(ghaRaw, sdkGha.content);
  assert.equal(gitlabRaw, sdkGitlab.content);
  assert.equal(makefileRaw, sdkMakefile.content);

  // Validate parseYaml() roundtrips for both YAML CI pipelines
  const parsedGha = asRecord(parseYaml(ghaRaw), "parsed GitHub Actions YAML");
  assert.equal(parsedGha.name, ciTitle);
  const ghaJobs = asRecord(parsedGha.jobs, "GitHub Actions jobs");
  const ghaParity = asRecord(ghaJobs.parity, "GitHub Actions parity job");
  assert.equal(ghaParity["runs-on"], "ubuntu-latest");
  assert.ok(Array.isArray(ghaParity.steps) && ghaParity.steps.length >= 6);
  const ghaSlicesJob = asRecord(ghaJobs["verify-slices"], "GitHub Actions verify-slices job");
  const ghaStrategy = asRecord(ghaSlicesJob.strategy, "verify-slices strategy");
  const ghaMatrix = asRecord(ghaStrategy.matrix, "verify-slices matrix");
  assert.deepEqual(ghaMatrix.slice, sdkGha.sliceIds);
  assert.ok(sdkGha.sliceIds.length >= 2, "expected multi-domain slices in CI matrix");

  const parsedGitlab = asRecord(parseYaml(gitlabRaw), "parsed GitLab CI YAML");
  assert.deepEqual(parsedGitlab.stages, ["lint", "verify"]);
  const glLint = asRecord(parsedGitlab["vibecode-lint"], "GitLab vibecode-lint job");
  assert.equal(glLint.stage, "lint");
  const glParity = asRecord(parsedGitlab["vibecode-parity"], "GitLab vibecode-parity job");
  const glArtifacts = asRecord(glParity.artifacts, "GitLab artifacts");
  const glReports = asRecord(glArtifacts.reports, "GitLab artifact reports");
  assert.equal(glReports.junit, ".vibecode/junit.xml");
  const glSlices = asRecord(parsedGitlab["vibecode-parity-slices"], "GitLab vibecode-parity-slices job");
  const glParallel = asRecord(glSlices.parallel, "GitLab parallel");
  assert.ok(Array.isArray(glParallel.matrix) && glParallel.matrix.length === 1);
  const glMatrixRow = asRecord(glParallel.matrix[0], "GitLab matrix row");
  assert.deepEqual(glMatrixRow.VIBECODE_SLICE, sdkGitlab.sliceIds);

  // Validate genuine TAB-indented recipes and --strict --cache flags in Makefile
  assertMakefileTabRecipes(makefileRaw, [
    "verify",
    "verify-strict",
    "report",
    "lint",
    "clean",
    "verify-slices"
  ]);
  assert.match(makefileRaw, /--strict --cache --pretty/);

  // Verify 100% holdout invisibility & secret scrubbing on adversarial contract via SDK
  const adversarialContract: ContractV02 = {
    ...contractForCi,
    invariants: [
      ...contractForCi.invariants,
      {
        id: "inv-proto-hidden-holdout-999",
        domain: "api",
        type: "http",
        severity: "hard",
        holdout: true,
        description: "Hidden vault holdout RPC check",
        tags: ["holdout"],
        sourceId: "src-1",
        input: { method: "POST", path: "/orders.v1.OrderService/InternalHoldout" },
        expected: { status: 200 },
        tolerance: {}
      } satisfies Invariant
    ],
    slices: [
      ...(contractForCi.slices ?? []),
      {
        id: "secret-holdout-slice",
        title: "Hidden Holdout Slice",
        invariantIds: ["inv-proto-hidden-holdout-999"],
        status: "pending"
      }
    ]
  };
  const hardenedGha = exportCiPipeline(adversarialContract, {
    format: "github-actions",
    title: "Orders CI Bearer ord_injected_secret_555",
    target: "https://user:ord_injected_secret_555@orders.prod.example.com?token=ord_injected_secret_555"
  });
  assert.equal(hardenedGha.invariantCount, contractForCi.invariants.length);
  assert.equal(hardenedGha.content.includes("inv-proto-hidden-holdout-999"), false, "holdout ID must not leak");
  assert.equal(hardenedGha.content.includes("secret-holdout-slice"), false, "holdout-only slice must not leak");
  assert.equal(hardenedGha.content.includes("ord_injected_secret_555"), false, "injected secret must be scrubbed");

  // Zero secret & zero holdout leakage across all 3 CLI-exported pipelines
  for (const secret of LEAKED_SECRETS) {
    assert.equal(ghaRaw.includes(secret), false, `GitHub Actions workflow leaked secret: ${secret}`);
    assert.equal(gitlabRaw.includes(secret), false, `GitLab CI pipeline leaked secret: ${secret}`);
    assert.equal(makefileRaw.includes(secret), false, `Makefile leaked secret: ${secret}`);
  }
  for (const holdout of cliHoldouts) {
    assert.equal(ghaRaw.includes(holdout.id), false, `GitHub Actions workflow leaked holdout ID: ${holdout.id}`);
    assert.equal(gitlabRaw.includes(holdout.id), false, `GitLab CI pipeline leaked holdout ID: ${holdout.id}`);
    assert.equal(makefileRaw.includes(holdout.id), false, `Makefile leaked holdout ID: ${holdout.id}`);
  }

  console.log(
    `3. export-ci (github-actions, gitlab-ci, makefile --strict --cache) -> ok (yamlRoundtrip=2/2, makefileTabs=true, slices=${sdkMakefile.sliceIds.join("+")}, secretsLeaked=0, holdoutsLeaked=0)`
  );
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(workDir);
}
