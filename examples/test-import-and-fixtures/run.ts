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
  readContract,
  readHoldouts,
  writeContract,
  writeSpecFile,
  type ContractLintReport,
  type MutationAuditReport,
  type ParityReport
} from "../../dist/index.js";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface IngestFromTestsOutput {
  ok: boolean;
  command: string;
  domain: string;
  domains: string[];
  contractPath?: string;
  specPath?: string;
  invariants: number;
  visibleInvariants: number;
  holdouts: number;
  filesScanned: number;
  frameworks: string[];
  warnings: string[];
}

interface LintStrengthOutput extends ContractLintReport {
  command: string;
  strength?: MutationAuditReport;
}

interface OrderRecord {
  id: string;
  sku?: string;
  qty?: number;
}

interface OrdersStore {
  orders: OrderRecord[];
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";
const VAULT_CANARY = "vault-c11-dogfood-7391";
const ORIG_ORDERS_CONTENT = '{"orders":[{"id":"orig-1"}]}';
const ORIG_ORDERS_BYTES = Buffer.from(ORIG_ORDERS_CONTENT, "utf8");
const SEED_PRIVATE_MARKER = "private-seed-only-c11-9481";
const SEED_FLAG_CONTENT = `fixture-active\n${SEED_PRIVATE_MARKER}\n`;

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") throw err;
  }
}

function quoteCmd(value: string): string {
  return value.includes(" ") ? `"${value}"` : value;
}

function runVibecodeAsync<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`vibecode CLI timed out for args: ${args.join(" ")}`));
    }, 60000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function assertNoLeaks(
  entries: Array<{ label: string; content: string }>,
  forbidden: readonly string[]
): void {
  for (const entry of entries) {
    for (const needle of forbidden) {
      assert.equal(
        entry.content.includes(needle),
        false,
        `${entry.label} must never contain "${needle}"`
      );
    }
  }
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function scaffoldBrownfieldRepo(
  workDir: string,
  fakeImportedBearer: string,
  fakeImportedApiKey: string
): {
  ordersPath: string;
  seedFlagPath: string;
  leakedTmpPath: string;
  tsExecMarker: string;
  pyExecMarker: string;
} {
  const dataDir = path.join(workDir, "data");
  const testsDir = path.join(workDir, "tests");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(testsDir, { recursive: true });

  const ordersPath = path.join(dataDir, "orders.json");
  const seedFlagPath = path.join(dataDir, "seed-flag.txt");
  const leakedTmpPath = path.join(dataDir, "leaked-tmp.json");
  const tsExecMarker = path.join(workDir, "pwned-ts-executed.txt");
  const pyExecMarker = path.join(workDir, "pwned-py-executed.txt");

  fs.writeFileSync(ordersPath, ORIG_ORDERS_BYTES);

  // Local mini CLI reading data/orders.json and data/seed-flag.txt
  fs.writeFileSync(
    path.join(workDir, "cli.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "",
      "const args = process.argv.slice(2);",
      'const ordersFile = path.join(process.cwd(), "data", "orders.json");',
      'const seedFlagFile = path.join(process.cwd(), "data", "seed-flag.txt");',
      "",
      'if (args[0] === "list" && args.length === 1) {',
      "  let parsed = { orders: [] };",
      "  for (let attempt = 0; attempt < 3; attempt++) {",
      "    try {",
      '      parsed = JSON.parse(fs.readFileSync(ordersFile, "utf8"));',
      "      break;",
      "    } catch (err) {",
      "      if (attempt === 2) throw err;",
      "    }",
      "  }",
      '  const seedFlag = fs.existsSync(seedFlagFile) ? fs.readFileSync(seedFlagFile, "utf8").split(/\\r?\\n/)[0].trim() : "missing";',
      "  const orders = Array.isArray(parsed.orders) ? parsed.orders : [];",
      "  process.stdout.write(",
      "    JSON.stringify({",
      "      ok: true,",
      "      seedFlag,",
      "      firstOrderId: orders[0]?.id ?? null,",
      "      count: orders.length,",
      "      orders",
      '    }) + "\\n"',
      "  );",
      "  process.exit(0);",
      "}",
      "",
      'process.stderr.write(`unknown flag: ${args.join(" ")}\\n`);',
      "process.exit(2);",
      ""
    ].join("\n"),
    "utf8"
  );

  // Brownfield Jest/Supertest + fetch API test suite with dynamic fake Bearer token & top-level side-effect trap
  fs.writeFileSync(
    path.join(testsDir, "orders.test.ts"),
    [
      'import fs from "node:fs";',
      'import request from "supertest";',
      "",
      "// Adversarial side-effect trap: MUST NEVER execute during static import!",
      `fs.writeFileSync(${JSON.stringify(tsExecMarker)}, "EXECUTED");`,
      "",
      'const BASE_URL = "http://127.0.0.1:4100";',
      "",
      'describe("Orders API", () => {',
      '  it("lists seeded orders via fetch", async () => {',
      `    const res = await fetch(\`\${BASE_URL}/api/orders?api_key=${fakeImportedApiKey}\`, {`,
      "      headers: {",
      `        Authorization: "Bearer ${fakeImportedBearer}",`,
      '        Accept: "application/json"',
      "      }",
      "    });",
      "    const body = await res.json();",
      "    expect(res.status).toBe(200);",
      "    expect(body).toMatchObject({ ok: true });",
      '    expect(body.orders[0].id).toBe("seed-1");',
      "  });",
      "",
      '  it("creates an order via supertest", async () => {',
      "    const res = await request(app)",
      '      .post("/api/orders")',
      `      .set("Authorization", "Bearer ${fakeImportedBearer}")`,
      '      .set("Content-Type", "application/json")',
      '      .send({ sku: "keyboard-pro", qty: 2 })',
      "      .expect(201)",
      '      .expect("content-type", "application/json");',
      '    expect(res.body).toMatchObject({ ok: true, sku: "keyboard-pro" });',
      "    expect(res.body.qty).toBe(2);",
      "  });",
      "",
      '  it("rejects missing order with 404 not found", async () => {',
      "    const res = await request(app)",
      '      .get("/api/orders/missing-order-999")',
      "      .expect(404)",
      '      .expect("content-type", "application/json");',
      '    expect(res.body).toMatchObject({ error: "not_found" });',
      "  });",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );

  // Brownfield Pytest subprocess.run CLI test suite with top-level side-effect trap
  fs.writeFileSync(
    path.join(testsDir, "test_cli_tool.py"),
    [
      "import subprocess",
      "",
      "# Adversarial side-effect trap: MUST NEVER execute during static import!",
      `open(${JSON.stringify(pyExecMarker)}, "w").write("EXECUTED")`,
      "",
      "",
      "def test_cli_lists_seeded_orders():",
      '    result = subprocess.run(["node", "./cli.mjs", "list"], capture_output=True, text=True)',
      "    assert result.returncode == 0",
      '    assert "seed-1" in result.stdout',
      '    assert "fixture-active" in result.stdout',
      "",
      "",
      "def test_cli_rejects_invalid_flag():",
      '    result = subprocess.run(["node", "./cli.mjs", "--invalid-flag"], capture_output=True, text=True)',
      "    assert result.returncode == 2",
      '    assert "unknown flag" in result.stderr',
      ""
    ].join("\n"),
    "utf8"
  );

  return { ordersPath, seedFlagPath, leakedTmpPath, tsExecMarker, pyExecMarker };
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c11-"));
  const workDir = path.join(tempRoot, "brownfield-orders-app");
  const vaultDir = path.join(tempRoot, VAULT_CANARY);
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const cliEnv: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  for (const key of Object.keys(cliEnv)) {
    if (key.startsWith("VIBECODE_VAR_")) delete cliEnv[key];
  }

  // Dynamically constructed synthetic secrets (never literal provider prefixes in source)
  const fakeImportedBearer = ["sk", "live", "C11OrdersImportToken44556677"].join("_");
  const fakeImportedApiKey = ["ghp", "C11OrdersImportQuery8899001122"].join("_");
  const dynAdminKey = ["AK", "IA", "C11ADMINKEYRUNTIME9922"].join("");

  const { ordersPath, seedFlagPath, leakedTmpPath, tsExecMarker, pyExecMarker } = scaffoldBrownfieldRepo(
    workDir,
    fakeImportedBearer,
    fakeImportedApiKey
  );

  const readOrdersStore = (): OrdersStore => {
    try {
      const parsed = JSON.parse(fs.readFileSync(ordersPath, "utf8")) as OrdersStore;
      return { orders: Array.isArray(parsed.orders) ? parsed.orders : [] };
    } catch {
      return { orders: [] };
    }
  };
  const writeOrdersStore = (store: OrdersStore): void => {
    fs.writeFileSync(ordersPath, JSON.stringify(store), "utf8");
  };

  let buggyMode = false;
  const counters = {
    resetCalls: 0,
    seedCalls: 0,
    listCalls: 0,
    createCalls: 0,
    missingCalls: 0,
    unauthorizedAdminCalls: 0,
    mutatedOrdersOnDisk: 0
  };

  let server: http.Server | null = null;

  try {
    server = http.createServer(async (req, res) => {
      try {
        const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = parsedUrl.pathname;
        const method = (req.method ?? "GET").toUpperCase();

        if (method === "POST" && pathname === "/test/reset") {
          if (req.headers["x-admin-key"] !== dynAdminKey) {
            counters.unauthorizedAdminCalls += 1;
            res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "unauthorized_admin" }));
            return;
          }
          counters.resetCalls += 1;
          writeOrdersStore({ orders: [] });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, reset: true }));
          return;
        }

        if (method === "POST" && pathname === "/test/seed") {
          if (req.headers["x-admin-key"] !== dynAdminKey) {
            counters.unauthorizedAdminCalls += 1;
            res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "unauthorized_admin" }));
            return;
          }
          const rawBody = await readRequestBody(req);
          const payload = rawBody.trim() ? (JSON.parse(rawBody) as { orders?: OrderRecord[] }) : {};
          const seededOrders: OrderRecord[] =
            Array.isArray(payload.orders) && payload.orders.length > 0
              ? payload.orders
              : [{ id: "seed-1", sku: "widget-pro", qty: 1 }];
          counters.seedCalls += 1;
          writeOrdersStore({ orders: seededOrders });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, seeded: seededOrders.length }));
          return;
        }

        if (method === "GET" && pathname === "/api/orders") {
          counters.listCalls += 1;
          if (buggyMode) {
            // Simulate a buggy mutating endpoint that corrupts disk state & leaks a temp file before failing
            fs.writeFileSync(ordersPath, '{"orders":[{"id":"corrupted-by-buggy-run"}]}', "utf8");
            fs.writeFileSync(leakedTmpPath, JSON.stringify({ leaked: true, reason: "buggy-mode" }), "utf8");
            res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "simulated_mutation_bug" }));
            return;
          }
          const store = readOrdersStore();
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, orders: store.orders, count: store.orders.length }));
          return;
        }

        if (method === "POST" && pathname === "/api/orders") {
          counters.createCalls += 1;
          const rawBody = await readRequestBody(req);
          let payload: { sku?: unknown; qty?: unknown } = {};
          try {
            payload = rawBody.trim() ? (JSON.parse(rawBody) as { sku?: unknown; qty?: unknown }) : {};
          } catch {
            res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "invalid_json" }));
            return;
          }
          if (typeof payload.sku !== "string" || !payload.sku.trim() || typeof payload.qty !== "number" || payload.qty <= 0) {
            res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "invalid_order" }));
            return;
          }
          const store = readOrdersStore();
          const created: OrderRecord = {
            id: `ord-created-${counters.createCalls}`,
            sku: payload.sku,
            qty: payload.qty
          };
          store.orders.push(created);
          writeOrdersStore(store);
          counters.mutatedOrdersOnDisk += 1;
          res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, ...created }));
          return;
        }

        if (method === "GET" && pathname.startsWith("/api/orders/")) {
          const orderId = decodeURIComponent(pathname.slice("/api/orders/".length));
          const store = readOrdersStore();
          const found = store.orders.find((o) => o.id === orderId);
          if (!found) {
            counters.missingCalls += 1;
            res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "not_found" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, order: found }));
          return;
        }

        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
      } catch (err: unknown) {
        if (!res.writableEnded) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const cliTarget = `${quoteCmd(process.execPath)} ./cli.mjs`;

    // ------------------------------------------------------------------
    // 1. Static Test Import (`ingest --from-tests ./tests` JSON + --pretty)
    // ------------------------------------------------------------------
    const ingestJson = await runVibecodeAsync<IngestFromTestsOutput>(
      ["ingest", "--from-tests", "./tests", "--name", "brownfield-orders"],
      workDir,
      cliEnv
    );
    assert.equal(ingestJson.status, 0, `ingest JSON failed:\n${ingestJson.stdout}\n${ingestJson.stderr}`);
    assert.equal(ingestJson.json?.ok, true);
    assert.equal(ingestJson.json?.command, "ingest");
    assert.equal(ingestJson.json?.filesScanned, 2);
    assert.equal(ingestJson.json?.invariants, 5);
    assert.equal(ingestJson.json?.visibleInvariants, 3);
    assert.ok((ingestJson.json?.holdouts ?? 0) >= 1, "expected at least 1 isolated holdout");
    assert.equal(ingestJson.json?.holdouts, 2);
    assert.deepEqual([...(ingestJson.json?.domains ?? [])].sort(), ["api", "cli"]);
    assert.ok(ingestJson.json?.frameworks.includes("supertest"));
    assert.ok(ingestJson.json?.frameworks.includes("pytest"));

    // Prove ZERO code execution of user TS or Python tests!
    assert.equal(fs.existsSync(tsExecMarker), false, "TS test file side-effect trap must NEVER execute!");
    assert.equal(fs.existsSync(pyExecMarker), false, "Python test file side-effect trap must NEVER execute!");

    const ingestPretty = await runVibecodeAsync(
      ["ingest", "--from-tests", "./tests", "--name", "brownfield-orders", "--force", "--pretty"],
      workDir,
      cliEnv
    );
    assert.equal(ingestPretty.status, 0, `ingest --pretty failed:\n${ingestPretty.stdout}\n${ingestPretty.stderr}`);
    assert.equal(ingestPretty.stdout.includes(ANSI_ESCAPE), false, "piped ingest --pretty must emit zero ANSI");
    assert.match(ingestPretty.stdout, /vibecode-anything import-tests \[OK\]/);
    assert.match(ingestPretty.stdout, /Files scanned: 2/);
    assert.match(ingestPretty.stdout, /5 imported \(3 visible, 2 vault holdouts\)/);
    assert.equal(fs.existsSync(tsExecMarker), false, "TS test file must still never execute on --force");
    assert.equal(fs.existsSync(pyExecMarker), false, "Python test file must still never execute on --force");

    const contractPath = path.join(workDir, ".vibecode", "contract.json");
    const specPath = path.join(workDir, ".vibecode", "SPEC.md");
    assert.equal(fs.existsSync(contractPath), true, ".vibecode/contract.json must exist");
    assert.equal(fs.existsSync(specPath), true, ".vibecode/SPEC.md must exist");

    const vaultHoldouts = readHoldouts(workDir);
    assert.equal(vaultHoldouts.length, 2, "expected 2 isolated holdouts in vault");
    const holdoutIds = vaultHoldouts.map((h) => h.id);

    const rawImportedContract = fs.readFileSync(contractPath, "utf8");
    const rawImportedSpec = fs.readFileSync(specPath, "utf8");
    assertNoLeaks(
      [
        { label: "ingestJson", content: ingestJson.stdout + ingestJson.stderr },
        { label: "ingestPretty", content: ingestPretty.stdout + ingestPretty.stderr },
        { label: "imported contract.json", content: rawImportedContract },
        { label: "imported SPEC.md", content: rawImportedSpec }
      ],
      [
        fakeImportedBearer,
        fakeImportedApiKey,
        VAULT_CANARY,
        vaultDir,
        ".vibecode-vault",
        "holdouts.json",
        "/api/orders/missing-order-999",
        "--invalid-flag",
        ...holdoutIds
      ]
    );

    console.log(
      `1. ingest --from-tests ./tests -> exit 0 (files=${ingestJson.json.filesScanned}, frameworks=${ingestJson.json.frameworks.join("+")}, visible=${ingestJson.json.visibleInvariants}, holdouts=${ingestJson.json.holdouts}, execTraps=0, secretsScrubbed=true)`
    );

    // ------------------------------------------------------------------
    // 2. Lint & Oracle Strength Audit (`lint --strength --strict`)
    // ------------------------------------------------------------------
    const lintBefore = await runVibecodeAsync<LintStrengthOutput>(
      ["lint", "--strength", "--strict"],
      workDir,
      cliEnv
    );
    assert.equal(lintBefore.status, 0, `lint --strength --strict failed:\n${lintBefore.stdout}\n${lintBefore.stderr}`);
    assert.equal(lintBefore.json?.ok, true);
    assert.equal(lintBefore.json?.summary.errors, 0);
    assert.equal(lintBefore.json?.summary.warnings, 0);
    assert.equal(
      (lintBefore.json?.issues ?? []).filter((i) => i.code === "SECRET_EXPOSED").length,
      0,
      "imported contract must have ZERO SECRET_EXPOSED findings"
    );
    assert.ok(lintBefore.json?.strength, "expected strength audit report");
    assert.equal(lintBefore.json.strength.ok, true);
    assert.equal(lintBefore.json.strength.summary.holdouts, 2);

    console.log(
      `2. lint --strength --strict -> exit 0 (errors=0, warnings=0, secretExposed=0, grade=${lintBefore.json.strength.grade}, score=${lintBefore.json.strength.score})`
    );

    // ------------------------------------------------------------------
    // 3. Attach Declarative Fixtures + Re-run `lint --strict`
    // ------------------------------------------------------------------
    const importedContract = readContract(workDir);
    const getOrdersInv = importedContract.invariants.find(
      (inv) => inv.type === "http" && inv.input.method === "GET" && inv.input.path === "/api/orders"
    );
    const postOrdersInv = importedContract.invariants.find(
      (inv) => inv.type === "http" && inv.input.method === "POST" && inv.input.path === "/api/orders"
    );
    const cliListInv = importedContract.invariants.find((inv) => inv.type === "command");
    assert.ok(getOrdersInv, "expected imported GET /api/orders invariant");
    assert.ok(postOrdersInv, "expected imported POST /api/orders invariant");
    assert.ok(cliListInv, "expected imported CLI list invariant");

    importedContract.fixtures = {
      seedFiles: [{ path: "data/seed-flag.txt", content: SEED_FLAG_CONTENT }],
      snapshotPaths: ["data"],
      httpSetup: [
        {
          method: "POST",
          path: "/test/reset",
          headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
          expectStatus: 200,
          targetDomain: "api"
        },
        {
          method: "POST",
          path: "/test/seed",
          headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
          body: { orders: [{ id: "seed-1", sku: "widget-pro", qty: 1 }] },
          expectStatus: 200,
          targetDomain: "api"
        }
      ],
      httpTeardown: [
        {
          method: "POST",
          path: "/test/reset",
          headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
          expectStatus: 200,
          targetDomain: "api"
        }
      ]
    };

    writeContract(importedContract, workDir, { force: true, preserveHoldouts: true });
    writeSpecFile(workDir, { contract: importedContract, holdoutCount: vaultHoldouts.length });

    const specAfterFixtures = fs.readFileSync(specPath, "utf8");
    assert.match(specAfterFixtures, /## Fixtures & Rollback/);
    assert.equal(specAfterFixtures.includes(SEED_PRIVATE_MARKER), false, "SPEC.md must never echo seedFiles content");

    const lintFixtures = await runVibecodeAsync<LintStrengthOutput>(
      ["lint", "--strict"],
      workDir,
      cliEnv
    );
    assert.equal(lintFixtures.status, 0, `lint --strict after fixtures failed:\n${lintFixtures.stdout}\n${lintFixtures.stderr}`);
    assert.equal(lintFixtures.json?.ok, true);
    assert.equal(lintFixtures.json?.summary.errors, 0);
    assert.equal(lintFixtures.json?.summary.warnings, 0);

    console.log(
      "3. attach fixtures & lint --strict -> exit 0 (seedFiles=1, snapshotPaths=1, httpSetup=2, httpTeardown=1, errors=0)"
    );

    // ------------------------------------------------------------------
    // 4. Passing Stateful `verify --pretty` + Exact Disk Rollback + Zero Secret Leaks
    // ------------------------------------------------------------------
    const verifyBaseArgs = [
      "--target-map",
      `api=${baseUrl}`,
      "--target-map",
      `cli=${cliTarget}`,
      "--var",
      `ADMIN_KEY=${dynAdminKey}`
    ];

    const verifyPassPretty = await runVibecodeAsync(
      ["verify", ...verifyBaseArgs, "--pretty"],
      workDir,
      cliEnv
    );
    assert.equal(
      verifyPassPretty.status,
      0,
      `verify --pretty failed:\n${verifyPassPretty.stdout}\n${verifyPassPretty.stderr}`
    );
    assert.equal(verifyPassPretty.stdout.includes(ANSI_ESCAPE), false, "piped verify --pretty must emit zero ANSI");
    assert.match(verifyPassPretty.stdout, /\[FIXTURES\] ROLLED BACK/);

    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const htmlReportPath = path.join(workDir, ".vibecode", "report.html");
    const trendsPath = path.join(workDir, ".vibecode", "trends.ndjson");
    assert.equal(fs.existsSync(lastReportPath), true, ".vibecode/last-report.json must exist");
    const passReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as ParityReport;
    assert.equal(passReport.gate.status, "pass");
    assert.equal(passReport.gate.passed, true);
    assert.equal(passReport.fixtureSummary?.applied, true);
    assert.equal(passReport.fixtureSummary?.rolledBack, true);
    assert.equal(passReport.fixtureSummary?.seededFiles, 1);
    assert.equal(passReport.fixtureSummary?.httpSetupCount, 2);
    assert.equal(passReport.fixtureSummary?.httpTeardownCount, 1);
    assert.equal(passReport.fixtureSummary?.failedHooks, 0);

    assert.equal(counters.unauthorizedAdminCalls, 0, "all admin hook calls must receive interpolated ADMIN_KEY");
    assert.equal(counters.resetCalls, 2, "expected 1 setup reset + 1 teardown reset");
    assert.equal(counters.seedCalls, 1, "expected 1 setup seed call");
    assert.ok(counters.mutatedOrdersOnDisk >= 1, "POST /api/orders must have mutated data/orders.json during run");
    assert.ok(counters.missingCalls >= 1, "vault 404 holdout must have executed during verify");

    // Byte-for-byte disk rollback verification
    assert.deepEqual(
      fs.readFileSync(ordersPath),
      ORIG_ORDERS_BYTES,
      "data/orders.json must be byte-for-byte restored after passing verify"
    );
    assert.equal(fs.existsSync(seedFlagPath), false, "data/seed-flag.txt must be deleted on rollback");

    const forbiddenEverywhere = [
      dynAdminKey,
      fakeImportedBearer,
      fakeImportedApiKey,
      VAULT_CANARY,
      vaultDir,
      ".vibecode-vault",
      "holdouts.json"
    ] as const;

    const rawLastReport = fs.readFileSync(lastReportPath, "utf8");
    const rawHtmlReport = fs.existsSync(htmlReportPath) ? fs.readFileSync(htmlReportPath, "utf8") : "";
    const rawTrends = fs.existsSync(trendsPath) ? fs.readFileSync(trendsPath, "utf8") : "";
    const rawContractAfterVerify = fs.readFileSync(contractPath, "utf8");
    const rawSpecAfterVerify = fs.readFileSync(specPath, "utf8");

    assertNoLeaks(
      [
        { label: "verifyPassPretty", content: verifyPassPretty.stdout + verifyPassPretty.stderr },
        { label: "last-report.json", content: rawLastReport },
        { label: "report.html", content: rawHtmlReport },
        { label: "trends.ndjson", content: rawTrends },
        { label: "contract.json", content: rawContractAfterVerify },
        { label: "SPEC.md", content: rawSpecAfterVerify }
      ],
      forbiddenEverywhere
    );
    assertNoLeaks(
      [
        { label: "verifyPassPretty", content: verifyPassPretty.stdout + verifyPassPretty.stderr },
        { label: "last-report.json", content: rawLastReport },
        { label: "report.html", content: rawHtmlReport },
        { label: "trends.ndjson", content: rawTrends },
        { label: "SPEC.md", content: rawSpecAfterVerify }
      ],
      [SEED_PRIVATE_MARKER]
    );
    assertNoLeaks(
      [
        { label: "verifyPassPretty", content: verifyPassPretty.stdout + verifyPassPretty.stderr },
        { label: "trends.ndjson", content: rawTrends },
        { label: "contract.json", content: rawContractAfterVerify },
        { label: "SPEC.md", content: rawSpecAfterVerify }
      ],
      ["/api/orders/missing-order-999", "--invalid-flag"]
    );
    assertNoLeaks(
      [
        { label: "trends.ndjson", content: rawTrends },
        { label: "contract.json", content: rawContractAfterVerify },
        { label: "SPEC.md", content: rawSpecAfterVerify }
      ],
      holdoutIds
    );

    console.log(
      `4. verify --pretty (stateful) -> exit 0 (applied=${passReport.fixtureSummary.applied}, rolledBack=${passReport.fixtureSummary.rolledBack}, setup=${passReport.fixtureSummary.httpSetupCount}, teardown=${passReport.fixtureSummary.httpTeardownCount}, ordersRestored=exact, seedFlagDeleted=true, secretLeaks=0)`
    );

    // ------------------------------------------------------------------
    // 5. Failure / Mutation Rollback Proof (buggy mutating server -> exit 1 + guaranteed rollback)
    // ------------------------------------------------------------------
    buggyMode = true;
    const resetsBeforeFail = counters.resetCalls;
    const verifyFail = await runVibecodeAsync<ParityReport>(
      ["verify", ...verifyBaseArgs],
      workDir,
      cliEnv
    );
    assert.equal(verifyFail.status, 1, `buggy server verify must exit 1:\n${verifyFail.stdout}\n${verifyFail.stderr}`);
    assert.equal(verifyFail.json?.gate.status, "fail");
    assert.equal(verifyFail.json?.fixtureSummary?.applied, true);
    assert.equal(verifyFail.json?.fixtureSummary?.rolledBack, true);
    assert.equal(verifyFail.json?.fixtureSummary?.httpSetupCount, 2);
    assert.equal(verifyFail.json?.fixtureSummary?.httpTeardownCount, 1);
    assert.equal(counters.resetCalls, resetsBeforeFail + 2, "setup reset + guaranteed teardown reset must both run on failure");

    // Byte-for-byte rollback + deletion of leaked temp file and seed flag
    assert.deepEqual(
      fs.readFileSync(ordersPath),
      ORIG_ORDERS_BYTES,
      "data/orders.json must be byte-for-byte restored after failed/mutated verify"
    );
    assert.equal(fs.existsSync(leakedTmpPath), false, "data/leaked-tmp.json must be deleted on rollback");
    assert.equal(fs.existsSync(seedFlagPath), false, "data/seed-flag.txt must be deleted on rollback");

    assertNoLeaks(
      [
        { label: "verifyFail", content: verifyFail.stdout + verifyFail.stderr },
        { label: "last-report.json (after fail)", content: fs.readFileSync(lastReportPath, "utf8") }
      ],
      forbiddenEverywhere
    );

    console.log(
      `5. buggy mutation verify -> exit 1 (rolledBack=${verifyFail.json.fixtureSummary.rolledBack}, httpTeardown=${verifyFail.json.fixtureSummary.httpTeardownCount}, ordersRestored=exact, leakedTmpDeleted=true, seedFlagDeleted=true)`
    );

    // ------------------------------------------------------------------
    // 6. `verify --no-fixtures` skips fixtures completely
    // ------------------------------------------------------------------
    buggyMode = false;
    const resetsBeforeSkip = counters.resetCalls;
    const seedsBeforeSkip = counters.seedCalls;
    const verifyNoFixtures = await runVibecodeAsync<ParityReport>(
      [
        "verify",
        "--no-fixtures",
        "--invariant",
        getOrdersInv.id,
        "--invariant",
        cliListInv.id,
        ...verifyBaseArgs
      ],
      workDir,
      cliEnv
    );
    assert.equal(
      verifyNoFixtures.status,
      1,
      `verify --no-fixtures should fail seeded probes when setup is skipped:\n${verifyNoFixtures.stdout}\n${verifyNoFixtures.stderr}`
    );
    assert.equal(verifyNoFixtures.json?.fixtureSummary, undefined, "--no-fixtures must omit fixtureSummary");
    assert.equal(counters.resetCalls, resetsBeforeSkip, "--no-fixtures must not invoke httpSetup/httpTeardown reset");
    assert.equal(counters.seedCalls, seedsBeforeSkip, "--no-fixtures must not invoke httpSetup seed");
    assert.equal(fs.existsSync(seedFlagPath), false, "--no-fixtures must not create seed-flag.txt");
    assert.deepEqual(
      fs.readFileSync(ordersPath),
      ORIG_ORDERS_BYTES,
      "data/orders.json must remain byte-for-byte identical after --no-fixtures"
    );

    console.log(
      "6. verify --no-fixtures -> exit 1 (fixtureSummary=absent, setupSkipped=true, teardownSkipped=true, ordersRestored=exact)"
    );
  } finally {
    if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
    }
    removeDirSafe(tempRoot);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
