#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractV02 } from "../../dist/core/types.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  format?: string;
  exportedCount?: number;
  skippedCount?: number;
  outPath?: string;
}

interface ChildRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface CliRunResult extends ChildRunResult {
  json: CliJson | null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const ANSI_ESCAPE = "\x1b[";

const BRUNO_SECRETS = [
  "BRUNO_DEMO_QUERY_KEY_901",
  "BRUNO_DEMO_BEARER_TOKEN_902"
] as const;

const INSOMNIA_SECRETS = [
  "INSOMNIA_DEMO_ENV_TOKEN_903",
  "INSOMNIA_DEMO_BEARER_TOKEN_904",
  "INSOMNIA_DEMO_QUERY_KEY_905",
  "INSOMNIA_DEMO_HEADER_KEY_906"
] as const;

const ALL_SECRETS = [...BRUNO_SECRETS, ...INSOMNIA_SECRETS] as const;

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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

// Must use async spawn (never spawnSync) because the ephemeral HTTP server runs in this process.
function spawnNode(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
): Promise<ChildRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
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
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out running node ${args.join(" ")}`));
    }, 30_000);
    child.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

async function runVibecode(args: string[], cwd: string): Promise<CliRunResult> {
  const res = await spawnNode([CLI, ...args], cwd);
  let json: CliJson | null = null;
  try {
    json = res.stdout.trim() ? (JSON.parse(res.stdout) as CliJson) : null;
  } catch {
    json = null;
  }
  return { ...res, json };
}

function runStandaloneNodeTest(testFilePath: string, cwd: string): Promise<ChildRunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnNode(["--test", testFilePath], cwd, env);
}

function assertNoSecretsLeaked(
  files: Array<{ label: string; content: string }>,
  secrets: readonly string[]
): void {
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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex10-"));

try {
  const brunoDir = path.join(workDir, "bruno-workspace");
  const insomniaDir = path.join(workDir, "insomnia-workspace");
  fs.mkdirSync(brunoDir, { recursive: true });
  fs.mkdirSync(insomniaDir, { recursive: true });

  fs.copyFileSync(path.join(HERE, "request.bru"), path.join(brunoDir, "request.bru"));
  fs.copyFileSync(path.join(HERE, "insomnia.yaml"), path.join(insomniaDir, "insomnia.yaml"));

  const brunoContractPath = path.join(brunoDir, ".vibecode", "contract.json");
  const brunoSpecPath = path.join(brunoDir, ".vibecode", "SPEC.md");
  const insomniaContractPath = path.join(insomniaDir, ".vibecode", "contract.json");
  const insomniaSpecPath = path.join(insomniaDir, ".vibecode", "SPEC.md");

  // 1. Zero-flag Bruno .bru ingest with auth:bearer + query api_key secret stripping
  const brunoIngest = await runVibecode(
    ["ingest", "--source", "request.bru", "--force"],
    brunoDir
  );
  assert.equal(
    brunoIngest.status,
    0,
    `Bruno ingest failed:\n${brunoIngest.stdout}\n${brunoIngest.stderr}`
  );
  assert.equal(brunoIngest.json?.ok, true);
  assert.equal(brunoIngest.json?.domain, "api");
  assert.equal(brunoIngest.json?.invariants, 1);
  assert.equal(fs.existsSync(brunoContractPath), true, "expected bruno .vibecode/contract.json");
  assert.equal(fs.existsSync(brunoSpecPath), true, "expected bruno .vibecode/SPEC.md");

  const brunoContractRaw = fs.readFileSync(brunoContractPath, "utf8");
  const brunoSpecRaw = fs.readFileSync(brunoSpecPath, "utf8");
  assertNoSecretsLeaked(
    [
      { label: "bruno contract.json", content: brunoContractRaw },
      { label: "bruno SPEC.md", content: brunoSpecRaw },
      { label: "bruno ingest stdout", content: brunoIngest.stdout },
      { label: "bruno ingest stderr", content: brunoIngest.stderr }
    ],
    BRUNO_SECRETS
  );

  const brunoContract = JSON.parse(brunoContractRaw) as ContractV02;
  assert.equal(brunoContract.target.sources[0]?.kind, "bruno");
  assert.equal(brunoContract.target.sources[0]?.meta?.redactedSecrets, true);
  const catalogInv = brunoContract.invariants[0];
  assert.ok(catalogInv, "expected catalog invariant from request.bru");
  assert.equal(catalogInv.input.method, "GET");
  assert.equal(catalogInv.input.path, "/v1/catalog");
  assert.deepEqual(catalogInv.input.query, { category: "books" });
  assert.equal(catalogInv.input.headers?.Authorization, undefined);
  assert.equal(catalogInv.expected.status, 200);
  assert.deepEqual(catalogInv.expected.jsonPaths, [
    { path: "$.ok", equals: true },
    { path: "$.service", equals: "catalog" }
  ]);

  console.log(
    `1. bruno ingest -> ok (domain=${brunoIngest.json?.domain}, ${brunoIngest.json?.invariants} invariant, secrets stripped)`
  );

  // 2. Zero-flag Insomnia v4 YAML ingest in second temp subdir with auto-detection + secret stripping
  const insomniaIngest = await runVibecode(
    ["ingest", "--source", "insomnia.yaml", "--force"],
    insomniaDir
  );
  assert.equal(
    insomniaIngest.status,
    0,
    `Insomnia YAML ingest failed:\n${insomniaIngest.stdout}\n${insomniaIngest.stderr}`
  );
  assert.equal(insomniaIngest.json?.ok, true);
  assert.equal(insomniaIngest.json?.domain, "api");
  assert.equal(insomniaIngest.json?.invariants, 2);
  assert.equal(fs.existsSync(insomniaContractPath), true, "expected insomnia .vibecode/contract.json");
  assert.equal(fs.existsSync(insomniaSpecPath), true, "expected insomnia .vibecode/SPEC.md");

  const insomniaContractRaw = fs.readFileSync(insomniaContractPath, "utf8");
  const insomniaSpecRaw = fs.readFileSync(insomniaSpecPath, "utf8");
  assertNoSecretsLeaked(
    [
      { label: "insomnia contract.json", content: insomniaContractRaw },
      { label: "insomnia SPEC.md", content: insomniaSpecRaw },
      { label: "insomnia ingest stdout", content: insomniaIngest.stdout },
      { label: "insomnia ingest stderr", content: insomniaIngest.stderr }
    ],
    INSOMNIA_SECRETS
  );

  const insomniaContract = JSON.parse(insomniaContractRaw) as ContractV02;
  assert.equal(insomniaContract.target.sources[0]?.kind, "insomnia");
  assert.equal(insomniaContract.target.sources[0]?.meta?.redactedSecrets, true);
  const ordersInv = insomniaContract.invariants.find((inv) => inv.input.path === "/v1/orders");
  assert.ok(ordersInv, "expected /v1/orders invariant from insomnia.yaml");
  assert.deepEqual(ordersInv.input.query, { status: "open", tenant: "acme" });
  assert.equal(ordersInv.input.headers?.Authorization, undefined);
  assert.equal(ordersInv.input.headers?.["X-API-Key"], undefined);

  console.log(
    `2. insomnia yaml ingest -> ok (domain=${insomniaIngest.json?.domain}, ${insomniaIngest.json?.invariants} invariants, secrets stripped)`
  );

  // 3. Compose both contracts in primary temp workspace with merge --with --prefix insomnia --pretty
  const merged = await runVibecode(
    ["merge", "--with", insomniaContractPath, "--prefix", "insomnia", "--pretty"],
    brunoDir
  );
  assert.equal(
    merged.status,
    0,
    `merge --with failed:\n${merged.stdout}\n${merged.stderr}`
  );
  assert.ok(
    merged.stdout.includes("[CHANGED]"),
    `expected [CHANGED] in merge --pretty output:\n${merged.stdout}`
  );
  assert.equal(
    merged.stdout.includes(ANSI_ESCAPE),
    false,
    "merge --pretty must emit zero ANSI codes when piped"
  );

  const composedRaw = fs.readFileSync(brunoContractPath, "utf8");
  const composedSpecRaw = fs.readFileSync(brunoSpecPath, "utf8");
  assertNoSecretsLeaked(
    [
      { label: "composed contract.json", content: composedRaw },
      { label: "composed SPEC.md", content: composedSpecRaw },
      { label: "merge stdout", content: merged.stdout }
    ],
    ALL_SECRETS
  );

  const composed = JSON.parse(composedRaw) as ContractV02;
  assert.equal(composed.target.sources.length, 2, "expected 2 composed sources (bruno + insomnia)");
  assert.deepEqual(
    composed.target.sources.map((s) => s.kind),
    ["bruno", "insomnia"]
  );
  assert.equal(composed.target.sources[1]?.id, "insomnia-src-1");
  assert.equal(composed.invariants.length, 3, "expected 3 composed invariants");

  console.log(
    `3. merge --with -> exit ${merged.status} (${composed.invariants.length} invariants, ${composed.target.sources.length} sources: bruno + insomnia)`
  );

  // 4. Audit composed contract with lint --pretty -> exit 0 ([PASS], zero secret leaks)
  const linted = await runVibecode(["lint", "--pretty"], brunoDir);
  assert.equal(
    linted.status,
    0,
    `lint --pretty failed:\n${linted.stdout}\n${linted.stderr}`
  );
  assert.ok(
    linted.stdout.includes("[PASS]"),
    `expected [PASS] in lint --pretty output:\n${linted.stdout}`
  );
  assert.ok(
    linted.stdout.includes("0 errors") && linted.stdout.includes("0 warnings"),
    `expected 0 errors and 0 warnings in lint --pretty output:\n${linted.stdout}`
  );
  assert.equal(
    linted.stdout.includes(ANSI_ESCAPE),
    false,
    "lint --pretty must emit zero ANSI codes when piped"
  );
  assertNoSecretsLeaked([{ label: "lint stdout", content: linted.stdout }], ALL_SECRETS);

  console.log(
    `4. lint --pretty -> exit ${linted.status} ([PASS], ${composed.invariants.length} invariants, 0 errors, 0 warnings)`
  );

  // 5. Export standalone node:test suite and verify pass (exit 0) + mutated fail (exit 1)
  let mutated = false;
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/v1/catalog") {
      if (reqUrl.searchParams.get("category") !== "books") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_category" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (mutated) {
        res.end(JSON.stringify({ ok: false, service: "legacy-catalog", items: [] }));
        return;
      }
      res.end(
        JSON.stringify({
          ok: true,
          service: "catalog",
          category: "books",
          items: [{ id: "bk-1", title: "Differential Verification" }]
        })
      );
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "healthy" }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/v1/orders") {
      if (mutated) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "orders_unavailable" }));
        return;
      }
      if (
        reqUrl.searchParams.get("status") !== "open" ||
        reqUrl.searchParams.get("tenant") !== "acme"
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_order_filter" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          tenant: "acme",
          orders: [{ id: "ord-101", status: "open" }]
        })
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  const api = await listen(server);
  try {
    const exportedTestPath = path.join(workDir, "exported.test.mjs");
    const exported = await runVibecode(
      [
        "export-tests",
        "--format",
        "node-test",
        "--out",
        exportedTestPath,
        "--target",
        api.url
      ],
      brunoDir
    );
    assert.equal(
      exported.status,
      0,
      `export-tests failed:\n${exported.stdout}\n${exported.stderr}`
    );
    assert.equal(exported.json?.ok, true);
    assert.equal(exported.json?.format, "node-test");
    assert.equal(exported.json?.exportedCount, 3);
    assert.equal(exported.json?.skippedCount, 0);
    assert.equal(fs.existsSync(exportedTestPath), true, "expected exported.test.mjs");

    const exportedRaw = fs.readFileSync(exportedTestPath, "utf8");
    assertNoSecretsLeaked([{ label: "exported.test.mjs", content: exportedRaw }], ALL_SECRETS);

    // Passing run against healthy local server
    mutated = false;
    const passRun = await runStandaloneNodeTest(exportedTestPath, workDir);
    assert.equal(
      passRun.status,
      0,
      `expected exported node --test to pass (exit 0), got ${passRun.status}\n${passRun.stdout}\n${passRun.stderr}`
    );

    // Failing run against mutated server response
    mutated = true;
    const failRun = await runStandaloneNodeTest(exportedTestPath, workDir);
    assert.equal(
      failRun.status,
      1,
      `expected exported node --test to fail on mutated response (exit 1), got ${failRun.status}\n${failRun.stdout}\n${failRun.stderr}`
    );

    console.log(
      `5. export-tests + standalone node --test pass/fail -> ok (exported ${exported.json?.exportedCount} tests, pass=exit ${passRun.status}, mutated=exit ${failRun.status})`
    );
  } finally {
    await closeServer(api.server);
  }
} finally {
  removeDirSafe(workDir);
}
