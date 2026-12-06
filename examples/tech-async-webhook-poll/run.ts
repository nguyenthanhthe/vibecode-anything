#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface CliJson {
  ok?: boolean;
  command?: string;
  mode?: string;
  changed?: boolean;
  breaking?: boolean;
  gate?: {
    passed?: boolean;
    status?: string;
    exitCode?: number;
  };
  hard?: {
    passed?: number;
    total?: number;
    parity?: number;
  };
  results?: Array<{
    id?: string;
    status?: string;
    metrics?: {
      stepSummaries?: Array<{
        id?: string;
        attempts?: number;
        passed?: boolean;
      }>;
    };
  }>;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

function runVibecode(
  args: string[],
  cwd: string,
  vaultDir: string,
  extraEnv?: Record<string, string>
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...(extraEnv ?? {}) };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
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
        json = stdout.trim() ? (JSON.parse(stdout) as CliJson) : null;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function runNodeTestAsync(
  testFile: string,
  cwd: string,
  extraEnv: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--test", testFile], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function startMcpStdio(cwd: string, vaultDir: string) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, VIBECODE_MCP_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)!.resolve(msg);
        pending.delete(msg.id);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 60_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n"
    );
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    child.kill();
    if (child.exitCode === null) {
      await once(child, "close").catch(() => {});
    }
  }

  return { request, notify, close };
}

function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function startDemoServer(stripeSecret: string, githubSecret: string) {
  let seq = 0;
  const jobs = new Map<string, { polls: number; deleted: boolean }>();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const bodyBuf = await readReqBody(req);
    const bodyText = bodyBuf.toString("utf8");

    if (req.method === "POST" && url.pathname === "/jobs") {
      const parsed = bodyText ? (JSON.parse(bodyText) as { callbackUrl?: string }) : {};
      const jobId = `job-${++seq}`;
      jobs.set(jobId, { polls: 0, deleted: false });
      if (parsed.callbackUrl) {
        const cbUrl = parsed.callbackUrl;
        setTimeout(() => {
          const payload = JSON.stringify({ eventId: `evt_${jobId}`, jobId, event: "job.completed" });
          const ts = Math.floor(Date.now() / 1000);
          const v1 = crypto.createHmac("sha256", stripeSecret).update(`${ts}.${payload}`, "utf8").digest("hex");
          void fetch(cbUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "stripe-signature": `t=${ts},v1=${v1}`
            },
            body: payload
          }).catch(() => undefined);
        }, 30);
      }
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ jobId, status: "queued" }));
      return;
    }

    const jobMatch = /^\/jobs\/([^/]+)$/.exec(url.pathname);
    if (jobMatch && req.method === "GET") {
      const job = jobs.get(jobMatch[1]);
      if (!job) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      job.polls += 1;
      const done = job.polls >= 3;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jobId: jobMatch[1], status: done ? "completed" : "processing", attempt: job.polls }));
      return;
    }

    if (jobMatch && req.method === "DELETE") {
      const job = jobs.get(jobMatch[1]);
      if (job) job.deleted = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ deleted: true, jobId: jobMatch[1] }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/webhooks/inbound") {
      const sig = String(req.headers["x-hub-signature-256"] ?? "");
      const expected = "sha256=" + crypto.createHmac("sha256", githubSecret).update(bodyBuf).digest("hex");
      if (sig !== expected) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_signature" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    jobs,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-c8-"));
const wfDir = path.join(tempRoot, "workflow");
const mockDir = path.join(tempRoot, "mock");
const fsDiffDir = path.join(tempRoot, "fs-diff");
const mcpDir = path.join(tempRoot, "mcp");
const vaultDir = path.join(tempRoot, "vault");
for (const d of [wfDir, mockDir, fsDiffDir, mcpDir, vaultDir]) {
  fs.mkdirSync(d, { recursive: true });
}

const STRIPE_SECRET = "whsec_demo_cycle8_stripe";
const GITHUB_SECRET = "ghsec_demo_cycle8_github";
const srv = await startDemoServer(STRIPE_SECRET, GITHUB_SECRET);
let mockChild: ReturnType<typeof spawn> | null = null;

try {
  // 1. ingest --domain api --flow (without --source) -> .vibecode/contract.json + SPEC.md
  const flowPath = path.join(wfDir, "async-flow.json");
  fs.writeFileSync(
    flowPath,
    JSON.stringify(
      {
        id: "async-webhook-poll",
        description: "Async job poll + Stripe callback HMAC + GitHub hmacSign + finally cleanup",
        callbackServer: true,
        steps: [
          {
            id: "create",
            method: "POST",
            path: "/jobs",
            body: { task: "export", callbackUrl: "{{callback.url}}" },
            extract: { jobId: "$.jobId" },
            expected: { status: 202, jsonPaths: [{ path: "$.status", equals: "queued" }] }
          },
          {
            id: "poll_job",
            method: "GET",
            path: "/jobs/{{steps.create.extracted.jobId}}",
            poll: {
              intervalMs: 20,
              maxAttempts: 6,
              maxDurationMs: 3000,
              untilStatus: 200,
              untilJsonPath: [{ path: "$.status", equals: "completed" }]
            },
            expected: { status: 200 }
          },
          {
            id: "wait_webhook",
            callback: {
              method: "POST",
              path: "/stripe-hook",
              timeoutMs: 3000,
              hmac: { header: "Stripe-Signature", secretVar: "WEBHOOK_SECRET", format: "stripe", toleranceSec: 60 }
            },
            extract: { webhookEventId: "$.eventId" },
            expected: { status: 200, jsonPaths: [{ path: "$.event", equals: "job.completed" }] }
          },
          {
            id: "sign_outbound",
            method: "POST",
            path: "/webhooks/inbound",
            body: {
              jobId: "{{steps.create.extracted.jobId}}",
              webhookEventId: "{{steps.wait_webhook.extracted.webhookEventId}}"
            },
            hmacSign: { header: "X-Hub-Signature-256", secretVar: "GITHUB_SECRET", format: "github" },
            expected: { status: 200, jsonPaths: [{ path: "$.accepted", equals: true }] }
          }
        ],
        finallySteps: [
          {
            id: "cleanup",
            method: "DELETE",
            path: "/jobs/{{steps.create.extracted.jobId}}",
            expected: { status: 200, jsonPaths: [{ path: "$.deleted", equals: true }] }
          }
        ]
      },
      null,
      2
    ),
    "utf8"
  );

  const ingRes = await runVibecode(["ingest", "--domain", "api", "--flow", flowPath, "--force"], wfDir, vaultDir);
  assert.equal(ingRes.status, 0, `ingest failed:\n${ingRes.stdout}\n${ingRes.stderr}`);
  assert.equal(fs.existsSync(path.join(wfDir, ".vibecode", "contract.json")), true);
  assert.equal(fs.existsSync(path.join(wfDir, ".vibecode", "SPEC.md")), true);
  const specText = fs.readFileSync(path.join(wfDir, ".vibecode", "SPEC.md"), "utf8");
  assert.match(specText, /\[poll\]/);
  assert.match(specText, /\[callback\]/);
  assert.match(specText, /\[hmacSign\]/);
  console.log("1. ingest --domain api --flow (without --source) -> ok (contract.json + SPEC.md)");

  // 2. verify --var WEBHOOK_SECRET=... --var GITHUB_SECRET=... --strict
  const verRes = await runVibecode(
    [
      "verify",
      "--target",
      srv.baseUrl,
      "--var",
      `WEBHOOK_SECRET=${STRIPE_SECRET}`,
      "--var",
      `GITHUB_SECRET=${GITHUB_SECRET}`,
      "--strict"
    ],
    wfDir,
    vaultDir
  );
  assert.equal(verRes.status, 0, `verify failed:\n${verRes.stdout}\n${verRes.stderr}`);
  assert.equal(verRes.json?.gate?.passed, true);
  assert.equal(verRes.json?.hard?.parity, 1);
  assert.doesNotMatch(verRes.stdout, new RegExp(STRIPE_SECRET));
  assert.doesNotMatch(verRes.stdout, new RegExp(GITHUB_SECRET));
  const pollSummary = verRes.json?.results?.[0]?.metrics?.stepSummaries?.find((s) => s.id === "poll_job");
  assert.equal(pollSummary?.attempts, 3);
  assert.equal(srv.jobs.get("job-1")?.deleted, true);
  console.log(
    `2. verify --var WEBHOOK_SECRET=... --strict -> exit 0 (pollAttempts=${pollSummary?.attempts}, callbackHmac=stripe, hmacSign=github, finallyCleanup=true)`
  );

  // 3. mock serving http_workflow poll-ready route + export-tests --format node-test executed live
  const mockFlowPath = path.join(mockDir, "poll-ready.json");
  fs.writeFileSync(
    mockFlowPath,
    JSON.stringify({
      id: "poll-ready-mock",
      steps: [
        {
          id: "poll_status",
          method: "GET",
          path: "/api/status",
          poll: {
            intervalMs: 10,
            maxAttempts: 2,
            untilStatus: 200,
            untilJsonPath: [{ path: "$.status", equals: "completed" }],
            untilBodyContains: "completed"
          },
          expected: { status: 200 }
        }
      ]
    }),
    "utf8"
  );
  const mockIngest = await runVibecode(["ingest", "--domain", "api", "--flow", mockFlowPath, "--force"], mockDir, vaultDir);
  assert.equal(mockIngest.status, 0, mockIngest.stderr);

  mockChild = spawn(process.execPath, [CLI, "mock", "--port", "0"], {
    cwd: mockDir,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  const mockUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`mock startup timeout: ${buf}`)), 15_000);
    mockChild!.stdout?.setEncoding("utf8");
    mockChild!.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      try {
        const parsed = JSON.parse(buf) as { url?: string };
        if (parsed.url) {
          clearTimeout(timer);
          resolve(parsed.url);
        }
      } catch {
        // wait for complete JSON
      }
    });
    mockChild!.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const mockResp = await fetch(`${mockUrl}/api/status`);
  assert.equal(mockResp.status, 200);
  const mockBody = (await mockResp.json()) as { status?: string };
  assert.equal(mockBody.status, "completed");

  const exportedFile = path.join(wfDir, "async-workflow.test.mjs");
  const expRes = await runVibecode(
    ["export-tests", "--format", "node-test", "--out", exportedFile, "--target", srv.baseUrl],
    wfDir,
    vaultDir
  );
  assert.equal(expRes.status, 0, `export-tests failed:\n${expRes.stdout}\n${expRes.stderr}`);
  const exportedRun = await runNodeTestAsync(exportedFile, wfDir, {
    WEBHOOK_SECRET: STRIPE_SECRET,
    GITHUB_SECRET
  });
  assert.equal(exportedRun.status, 0, `exported node --test failed:\n${exportedRun.stdout}\n${exportedRun.stderr}`);
  console.log("3. mock (poll-ready route) + export-tests (node --test live) -> exit 0 (parity=1)");

  // 4. verify --fs-diff + diff --with structural contract diff
  const refScript = path.join(fsDiffDir, "ref-cli.mjs");
  const dirtyScript = path.join(fsDiffDir, "dirty-cli.mjs");
  const cleanScript = path.join(fsDiffDir, "clean-cli.mjs");
  fs.writeFileSync(refScript, 'console.log(JSON.stringify({ ok: true }));\n', "utf8");
  fs.writeFileSync(
    dirtyScript,
    'import fs from "node:fs";\nfs.writeFileSync("leak.tmp", "x", "utf8");\nconsole.log(JSON.stringify({ ok: true }));\n',
    "utf8"
  );
  fs.writeFileSync(cleanScript, 'console.log(JSON.stringify({ ok: true }));\n', "utf8");

  const cliIng = await runVibecode(
    ["ingest", "--domain", "cli", "--source", `node ${refScript}`, "--no-default-probes", "--probe", " ", "--force"],
    fsDiffDir,
    vaultDir
  );
  assert.equal(cliIng.status, 0, cliIng.stderr);

  const fsFail = await runVibecode(["verify", "--target", `node ${dirtyScript}`, "--fs-diff"], fsDiffDir, vaultDir);
  assert.equal(fsFail.status, 1, `Expected --fs-diff to catch leak.tmp:\n${fsFail.stdout}`);
  const fsPass = await runVibecode(["verify", "--target", `node ${cleanScript}`, "--fs-diff"], fsDiffDir, vaultDir);
  assert.equal(fsPass.status, 0, `Expected clean --fs-diff pass:\n${fsPass.stdout}`);

  const baseContract = JSON.parse(fs.readFileSync(path.join(fsDiffDir, ".vibecode", "contract.json"), "utf8")) as {
    invariants: Array<Record<string, unknown>>;
    [k: string]: unknown;
  };
  const nonBreakingPath = path.join(fsDiffDir, "non-breaking.contract.json");
  const breakingPath = path.join(fsDiffDir, "breaking.contract.json");
  fs.writeFileSync(
    nonBreakingPath,
    JSON.stringify(
      {
        ...baseContract,
        invariants: [
          ...baseContract.invariants,
          {
            id: "inv-cli-extra",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Extra check",
            tags: ["cli"],
            sourceId: "src-1",
            input: { args: ["--extra"] },
            expected: { exitCode: 0, stdoutContains: ["ok"] },
            tolerance: {}
          }
        ]
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(breakingPath, JSON.stringify({ ...baseContract, invariants: [] }, null, 2), "utf8");

  const diffNonBreak = await runVibecode(["diff", "--with", nonBreakingPath], fsDiffDir, vaultDir);
  assert.equal(diffNonBreak.status, 0, diffNonBreak.stderr);
  assert.equal(diffNonBreak.json?.breaking, false);
  const diffBreak = await runVibecode(["diff", "--with", breakingPath], fsDiffDir, vaultDir);
  assert.equal(diffBreak.status, 1, diffBreak.stderr);
  assert.equal(diffBreak.json?.breaking, true);
  console.log("4. verify --fs-diff (dirty=exit 1, clean=exit 0) + diff --with (non-breaking=exit 0, breaking=exit 1) -> ok");

  // 5. Stdio MCP: vibecode_ingest (flow array) + vibecode_verify (targets without target + fsDiff: true)
  const mcp = startMcpStdio(mcpDir, vaultDir);
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tech-async-webhook-poll", version: "1.0.0" }
    });
    mcp.notify("notifications/initialized");

    const mcpIngest = await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "api",
        force: true,
        flow: [
          {
            id: "mcp-poll-flow",
            steps: [
              {
                id: "create",
                method: "POST",
                path: "/jobs",
                body: { task: "mcp" },
                extract: { jobId: "$.jobId" },
                expected: { status: 202 }
              },
              {
                id: "poll",
                method: "GET",
                path: "/jobs/{{steps.create.extracted.jobId}}",
                poll: { intervalMs: 15, maxAttempts: 5, untilJsonPath: [{ path: "$.status", equals: "completed" }] },
                expected: { status: 200 }
              }
            ]
          }
        ]
      }
    });
    assert.equal(mcpIngest.error, undefined, JSON.stringify(mcpIngest));
    const ingestOk = (mcpIngest.result as { structuredContent?: { ok?: boolean } })?.structuredContent?.ok;
    assert.equal(ingestOk, true);

    const mcpVerify = await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: {
        targets: { api: srv.baseUrl },
        fsDiff: true,
        strict: true
      }
    });
    assert.equal(mcpVerify.error, undefined, JSON.stringify(mcpVerify));
    const verifyGate = (mcpVerify.result as { structuredContent?: { gate?: { passed?: boolean } } })?.structuredContent?.gate;
    assert.equal(verifyGate?.passed, true);
    console.log("5. mcp stdio vibecode_ingest (flow array) + vibecode_verify (targets + fsDiff) -> ok (gate.passed=true)");
  } finally {
    await mcp.close();
  }
} finally {
  if (mockChild) {
    mockChild.kill();
    if (mockChild.exitCode === null) {
      await once(mockChild, "close").catch(() => {});
    }
  }
  await srv.close();
  removeDirSafe(tempRoot);
}
