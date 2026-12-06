import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  auditContractStrength,
  compileMockRoutes,
  createContractMockServer,
  diagnoseReport,
  exportContractTests,
  ingest,
  makeDefaultContract,
  readContract,
  verifyContract,
  verifyHttpWorkflow,
  writeContract
} from "../dist/index.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import type {
  ContractV02,
  HttpWorkflowCallbackSpec,
  HttpWorkflowHmacSpec,
  HttpWorkflowInput,
  HttpWorkflowPollSpec,
  Invariant,
  OracleContext
} from "../dist/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") throw err;
  }
}

async function closeServerSafe(server: http.Server | null | undefined): Promise<void> {
  if (!server) return;
  try {
    server.closeAllConnections?.();
  } catch {
    // ignore
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1500);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function runCli(args: string[], cwd: string, vaultDir: string, extraEnv?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...(extraEnv ?? {}) },
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true
  });
}

function runCliAsync(
  args: string[],
  cwd: string,
  vaultDir: string,
  extraEnv?: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...(extraEnv ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

interface McpClient {
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

function startMcpStdio(cwd: string, vaultDir: string): McpClient {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === "number") {
        const resolver = pending.get(msg.id);
        if (resolver) {
          pending.delete(msg.id);
          resolver(msg);
        }
      }
    }
  });

  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP timeout for ${method}`));
        }, 30000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async close() {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve();
        }, 2000);
        child.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
}

function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function startAsyncWebhookTestServer(opts: {
  stripeSecret: string;
  githubSecret: string;
  pollReadyAfter?: number;
  badCallbackHmac?: boolean;
}) {
  const jobs = new Map<string, { polls: number; callbackUrl?: string; deleted: boolean }>();
  const inboundWebhooks: Array<{ sig: string; body: string; verified: boolean }> = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const bodyBuf = await readReqBody(req);
    const bodyText = bodyBuf.toString("utf8");

    if (req.method === "POST" && url.pathname === "/jobs") {
      const parsed = bodyText ? (JSON.parse(bodyText) as { callbackUrl?: string; task?: string }) : {};
      const jobId = `job-${++seq}`;
      jobs.set(jobId, { polls: 0, callbackUrl: parsed.callbackUrl, deleted: false });

      if (parsed.callbackUrl) {
        const targetUrl = parsed.callbackUrl;
        setTimeout(() => {
          const payload = JSON.stringify({ eventId: `evt_${jobId}`, jobId, event: "job.completed" });
          const ts = Math.floor(Date.now() / 1000);
          const signedPayload = `${ts}.${payload}`;
          const secret = opts.badCallbackHmac ? "wrong-secret" : opts.stripeSecret;
          const v1 = crypto.createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
          void fetch(targetUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "stripe-signature": `t=${ts},v1=${v1}`
            },
            body: payload
          }).catch(() => undefined);
        }, 35);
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
      const readyAt = opts.pollReadyAfter ?? 3;
      const completed = job.polls >= readyAt;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jobId: jobMatch[1],
          status: completed ? "completed" : "processing",
          attempt: job.polls,
          result: completed ? "done" : null
        })
      );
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
      const expected = "sha256=" + crypto.createHmac("sha256", opts.githubSecret).update(bodyBuf).digest("hex");
      const verified = sig === expected;
      inboundWebhooks.push({ sig, body: bodyText, verified });
      if (!verified) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_signature" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, event: "webhook.verified" }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/webhooks/stripe-inbound") {
      const sigHeader = String(req.headers["stripe-signature"] ?? "");
      const parts = new Map(sigHeader.split(",").map((p) => p.split("=") as [string, string]));
      const ts = parts.get("t") ?? "";
      const v1 = parts.get("v1") ?? "";
      const expected = crypto
        .createHmac("sha256", opts.stripeSecret)
        .update(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), bodyBuf]))
        .digest("hex");
      const verified = Boolean(ts) && v1 === expected;
      inboundWebhooks.push({ sig: sigHeader, body: bodyText, verified });
      if (!verified) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_stripe_signature" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, format: "stripe" }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unknown_route" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}`, jobs, inboundWebhooks };
}

test("Cycle 8 E2E: http_workflow async polling, loopback callback HMAC, hmacSign, and finallySteps", async () => {
  const stripeSecret = "whsec_cycle8_stripe_integration";
  const githubSecret = "ghsec_cycle8_github_integration";
  const srv = await startAsyncWebhookTestServer({ stripeSecret, githubSecret, pollReadyAfter: 3 });

  try {
    const pollSpec: HttpWorkflowPollSpec = {
      intervalMs: 20,
      maxAttempts: 6,
      maxDurationMs: 3000,
      untilStatus: 200,
      untilJsonPath: [{ path: "$.status", equals: "completed" }],
      untilBodyContains: "done"
    };
    const callbackHmac: HttpWorkflowHmacSpec = {
      header: "Stripe-Signature",
      secretVar: "STRIPE_SECRET",
      format: "stripe",
      toleranceSec: 60
    };
    const callbackSpec: HttpWorkflowCallbackSpec = {
      method: "POST",
      path: "/stripe-hook",
      timeoutMs: 3000,
      hmac: callbackHmac
    };
    const outboundHmac: HttpWorkflowHmacSpec = {
      header: "X-Hub-Signature-256",
      secretVar: "GITHUB_SECRET",
      format: "github",
      algorithm: "sha256"
    };

    const outboundStripeHmac: HttpWorkflowHmacSpec = {
      header: "Stripe-Signature",
      secretVar: "STRIPE_SECRET",
      format: "stripe",
      algorithm: "sha256"
    };

    const inv: Invariant = {
      id: "inv-wf-async-webhook-poll",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Async job poll + Stripe callback HMAC + GitHub/Stripe hmacSign + finally cleanup",
      tags: ["api", "http_workflow"],
      sourceId: "src-1",
      input: {
        callbackServer: true,
        steps: [
          {
            id: "create",
            method: "POST",
            path: "/jobs",
            body: { task: "render", callbackUrl: "{{callback.url}}" },
            extract: { jobId: "$.jobId" },
            expected: { status: 202, jsonPaths: [{ path: "$.status", equals: "queued" }] }
          },
          {
            id: "wait_poll",
            method: "GET",
            path: "/jobs/{{steps.create.extracted.jobId}}",
            poll: pollSpec,
            extract: { jobResult: "$.result" },
            expected: { status: 200, jsonPaths: [{ path: "$.status", equals: "completed" }] }
          },
          {
            id: "wait_cb",
            callback: callbackSpec,
            extract: { webhookEventId: "$.eventId" },
            expected: { status: 200, jsonPaths: [{ path: "$.event", equals: "job.completed" }] }
          },
          {
            id: "send_signed",
            method: "POST",
            path: "/webhooks/inbound",
            body: {
              jobId: "{{steps.create.extracted.jobId}}",
              webhookEventId: "{{steps.wait_cb.extracted.webhookEventId}}"
            },
            hmacSign: outboundHmac,
            expected: { status: 200, jsonPaths: [{ path: "$.accepted", equals: true }] }
          },
          {
            id: "send_stripe_signed",
            method: "POST",
            path: "/webhooks/stripe-inbound",
            body: {
              jobId: "{{steps.create.extracted.jobId}}",
              webhookEventId: "{{steps.wait_cb.extracted.webhookEventId}}"
            },
            hmacSign: outboundStripeHmac,
            expected: { status: 200, jsonPaths: [{ path: "$.format", equals: "stripe" }] }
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
      expected: {},
      tolerance: {}
    };

    const ctx: OracleContext = {
      target: srv.baseUrl,
      vars: { STRIPE_SECRET: stripeSecret, GITHUB_SECRET: githubSecret }
    };
    const outcome = await verifyHttpWorkflow(inv, ctx);
    assert.equal(outcome.status, "pass", `Workflow failed: ${JSON.stringify(outcome.failures)}`);
    assert.equal(outcome.score, 1);

    const summaries = outcome.metrics?.stepSummaries as Array<{
      id: string;
      attempts?: number;
      elapsedMs?: number;
      passed: boolean;
      phase: string;
    }>;
    assert.equal(summaries.length, 6);
    const pollSummary = summaries.find((s) => s.id === "wait_poll");
    assert.ok(pollSummary);
    assert.equal(pollSummary.attempts, 3);
    assert.equal(typeof pollSummary.elapsedMs, "number");
    assert.ok((pollSummary.elapsedMs ?? 0) >= 0);

    const cbSummary = summaries.find((s) => s.id === "wait_cb");
    assert.ok(cbSummary);
    assert.equal(cbSummary.passed, true);

    const jobRecord = srv.jobs.get("job-1");
    assert.equal(jobRecord?.deleted, true);
    assert.equal(srv.inboundWebhooks.length, 2);
    assert.equal(srv.inboundWebhooks[0].verified, true);
    assert.equal(srv.inboundWebhooks[1].verified, true);
  } finally {
    await closeServerSafe(srv.server);
  }
});

test("Cycle 8 E2E: POLL_TIMEOUT, CALLBACK_TIMEOUT, HMAC auth failure diagnose & mutation-audit rules", async () => {
  const stripeSecret = "whsec_diag_test";
  const srv = await startAsyncWebhookTestServer({
    stripeSecret,
    githubSecret: "gh_diag",
    pollReadyAfter: 99,
    badCallbackHmac: true
  });

  try {
    const pollTimeoutInv: Invariant = {
      id: "inv-poll-timeout",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Poll timeout check",
      tags: ["api"],
      sourceId: "src-1",
      input: {
        steps: [
          {
            id: "create",
            method: "POST",
            path: "/jobs",
            body: { task: "slow" },
            extract: { jobId: "$.jobId" },
            expected: { status: 202 }
          },
          {
            id: "poll_never",
            method: "GET",
            path: "/jobs/{{steps.create.extracted.jobId}}",
            poll: { intervalMs: 15, maxAttempts: 2, untilJsonPath: [{ path: "$.status", equals: "completed" }] }
          }
        ]
      },
      expected: {},
      tolerance: {}
    };

    const hmacFailInv: Invariant = {
      id: "inv-cb-hmac-fail",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Callback HMAC fail check",
      tags: ["api"],
      sourceId: "src-1",
      input: {
        steps: [
          {
            id: "create",
            method: "POST",
            path: "/jobs",
            body: { callbackUrl: "{{callback.url}}" },
            expected: { status: 202 }
          },
          {
            id: "cb",
            callback: {
              method: "POST",
              path: "/hook",
              timeoutMs: 1500,
              hmac: { header: "Stripe-Signature", secretVar: "STRIPE_SECRET", format: "stripe" }
            }
          }
        ]
      },
      expected: {},
      tolerance: {}
    };

    const cbTimeoutInv: Invariant = {
      id: "inv-cb-timeout",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "Callback timeout check",
      tags: ["api"],
      sourceId: "src-1",
      input: {
        steps: [
          {
            id: "cb_wait",
            callback: { method: "POST", path: "/never", timeoutMs: 80 }
          }
        ]
      },
      expected: {},
      tolerance: {}
    };

    const contract = makeDefaultContract({ domain: "api", name: "c8-diag", source: "flow" });
    contract.invariants = [pollTimeoutInv, hmacFailInv, cbTimeoutInv];

    // Verify with targets map and OMITTED target ([REQ-M2T-012])!
    const report = await verifyContract(contract, {
      targets: { api: srv.baseUrl },
      vars: { STRIPE_SECRET: stripeSecret }
    });

    assert.equal(report.gate.passed, false);
    const rPoll = report.results.find((r) => r.id === "inv-poll-timeout");
    const rHmac = report.results.find((r) => r.id === "inv-cb-hmac-fail");
    const rCbTimeout = report.results.find((r) => r.id === "inv-cb-timeout");
    assert.equal(rPoll?.diagnostic?.code, "POLL_TIMEOUT");
    assert.equal(rHmac?.diagnostic?.code, "HMAC_VERIFICATION_FAILED");
    assert.equal(rCbTimeout?.diagnostic?.code, "CALLBACK_TIMEOUT");

    const diag = await diagnoseReport(report, { contract });
    const dPoll = diag.items.find((i) => i.invariantId === "inv-poll-timeout");
    const dHmac = diag.items.find((i) => i.invariantId === "inv-cb-hmac-fail");
    const dCbTimeout = diag.items.find((i) => i.invariantId === "inv-cb-timeout");
    assert.equal(dPoll?.category, "STREAM_TRUNCATED");
    assert.equal(dHmac?.category, "AUTH_FAILURE");
    assert.equal(dCbTimeout?.category, "STREAM_TRUNCATED");

    // Mutation audit flags WORKFLOW_POLL_STATUS_ONLY and WORKFLOW_CALLBACK_UNAUTHENTICATED
    const audit = auditContractStrength(contract);
    const riskCodes = new Set(audit.invariants.flatMap((i) => i.risks.map((r) => r.code)));
    assert.ok(riskCodes.has("WORKFLOW_CALLBACK_UNAUTHENTICATED"));

    const statusOnlyPollContract = makeDefaultContract({ domain: "api", name: "c8-weak-poll", source: "flow" });
    statusOnlyPollContract.invariants = [
      {
        id: "inv-weak-poll",
        domain: "api",
        type: "http_workflow",
        severity: "hard",
        description: "Weak poll",
        tags: ["api"],
        sourceId: "src-1",
        input: {
          steps: [
            { id: "poll_only", method: "GET", path: "/jobs/1", poll: { untilStatus: 200 } }
          ]
        },
        expected: {},
        tolerance: {}
      }
    ];
    const weakAudit = auditContractStrength(statusOnlyPollContract);
    assert.ok(weakAudit.invariants[0].risks.some((r) => r.code === "WORKFLOW_POLL_STATUS_ONLY"));
  } finally {
    await closeServerSafe(srv.server);
  }
});

test("Cycle 8 E2E: ingestApi with single & array flow, omitted source, force: true, mock-server, and export-tests", async () => {
  const tmpDir = makeTmpDir("vibecode-c8-e2e-");
  const stripeSecret = "whsec_c8_export_secret";
  const githubSecret = "ghsec_c8_export_secret";
  const srv = await startAsyncWebhookTestServer({ stripeSecret, githubSecret, pollReadyAfter: 2 });

  try {
    const flowSingle: HttpWorkflowInput = {
      steps: [
        {
          id: "create",
          method: "POST",
          path: "/jobs",
          body: { task: "build", callbackUrl: "{{callback.url}}" },
          extract: { jobId: "$.jobId" },
          expected: { status: 202 }
        },
        {
          id: "poll_job",
          method: "GET",
          path: "/jobs/{{steps.create.extracted.jobId}}",
          poll: { intervalMs: 15, maxAttempts: 5, untilJsonPath: [{ path: "$.status", equals: "completed" }] },
          expected: { status: 200, jsonPaths: [{ path: "$.result", equals: "done" }] }
        },
        {
          id: "hook",
          callback: {
            method: "POST",
            path: "/cb",
            timeoutMs: 3000,
            hmac: { header: "Stripe-Signature", secretVar: "STRIPE_SECRET", format: "stripe" }
          },
          expected: { status: 200, jsonPaths: [{ path: "$.event", equals: "job.completed" }] }
        },
        {
          id: "outbound",
          method: "POST",
          path: "/webhooks/inbound",
          body: { jobId: "{{steps.create.extracted.jobId}}" },
          hmacSign: { header: "X-Hub-Signature-256", secretVar: "GITHUB_SECRET", format: "github" },
          expected: { status: 200, jsonPaths: [{ path: "$.accepted", equals: true }] }
        }
      ],
      finallySteps: [
        {
          id: "cleanup",
          method: "DELETE",
          path: "/jobs/{{steps.create.extracted.jobId}}",
          expected: { status: 200 }
        }
      ],
      callbackServer: true
    };

    // Single flow without source (direct ingestApi + top-level ingest with force: true)
    const directRes = await ingestApi({
      cwd: tmpDir,
      flow: flowSingle
    });
    assert.equal(directRes.invariants.length, 1);
    assert.equal(directRes.invariants[0].type, "http_workflow");

    const res1 = await ingest({
      cwd: tmpDir,
      domain: "api",
      flow: flowSingle
    });
    assert.equal(res1.invariants.length, 1);
    assert.equal(res1.invariants[0].type, "http_workflow");

    // Array flow with force: true without source ([REQ-M2T-011])
    const flowArray: HttpWorkflowInput[] = [
      flowSingle,
      {
        steps: [
          {
            id: "poll_static",
            method: "GET",
            path: "/api/jobs/ready",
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
      }
    ];
    const res2 = await ingest({
      cwd: tmpDir,
      domain: "api",
      flow: flowArray,
      force: true
    });
    assert.equal(res2.invariants.length, 2);

    const contract2 = makeDefaultContract({ domain: res2.domain, name: "c8-flow-array", source: "flow" });
    contract2.target.sources = res2.sources;
    contract2.invariants = res2.invariants;
    writeContract(contract2, tmpDir, { force: true });

    // Mock server compiles & serves http_workflow poll-ready routes
    const compiled = compileMockRoutes(contract2);
    assert.ok(compiled.routes.some((r) => r.method === "GET" && r.path === "/api/jobs/ready"));
    const mockSrv = await createContractMockServer(contract2);
    await new Promise<void>((resolve) => mockSrv.server.listen(0, "127.0.0.1", resolve));
    try {
      const mockPort = (mockSrv.server.address() as AddressInfo).port;
      const mockResp = await fetch(`http://127.0.0.1:${mockPort}/api/jobs/ready`);
      assert.equal(mockResp.status, 200);
      const mockJson = (await mockResp.json()) as { status?: string };
      assert.equal(mockJson.status, "completed");
    } finally {
      await closeServerSafe(mockSrv.server);
    }

    // export-tests: node-test live execution + vitest strict erasable TypeScript check + pytest/shell clean skip
    const nodeTestExport = exportContractTests(contract2, { format: "node-test", target: srv.baseUrl });
    assert.equal(nodeTestExport.exportedCount, 2);
    assert.doesNotMatch(nodeTestExport.code, new RegExp(stripeSecret));
    const exportedMjs = path.join(tmpDir, "workflow.test.mjs");
    fs.writeFileSync(exportedMjs, nodeTestExport.code, "utf8");

    // Create single-flow contract for running against srv.baseUrl (since /api/jobs/ready isn't on srv)
    const singleContract = readContract(tmpDir);
    singleContract.invariants = [contract2.invariants[0]];
    const singleNodeExport = exportContractTests(singleContract, { format: "node-test", target: srv.baseUrl });
    const singleMjs = path.join(tmpDir, "single-workflow.test.mjs");
    fs.writeFileSync(singleMjs, singleNodeExport.code, "utf8");

    const childEnv: NodeJS.ProcessEnv = { ...process.env, STRIPE_SECRET: stripeSecret, GITHUB_SECRET: githubSecret };
    delete childEnv.NODE_TEST_CONTEXT;
    const liveTestRun = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--test", singleMjs], {
        cwd: tmpDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        stdout += d;
      });
      child.stderr.on("data", (d: string) => {
        stderr += d;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(liveTestRun.status, 0, `Exported node-test failed:\n${liveTestRun.stdout}\n${liveTestRun.stderr}`);

    // Vitest export compiles cleanly under tsc --noEmit --strict --erasableSyntaxOnly
    const vitestExport = exportContractTests(contract2, { format: "vitest", target: srv.baseUrl });
    assert.equal(vitestExport.exportedCount, 2);
    const vitestDir = path.join(tmpDir, "vitest-check");
    fs.mkdirSync(path.join(vitestDir, "node_modules", "vitest"), { recursive: true });
    fs.writeFileSync(
      path.join(vitestDir, "node_modules", "vitest", "index.d.ts"),
      [
        "export declare function describe(name: string, fn: () => void): void;",
        "export declare function it(name: string, fn: () => Promise<void> | void, timeoutMs?: number): void;",
        "export declare function test(name: string, fn: () => Promise<void> | void, timeoutMs?: number): void;",
        "export declare const expect: unknown;"
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(vitestDir, "node_modules", "vitest", "package.json"),
      JSON.stringify({ name: "vitest", version: "1.0.0", types: "index.d.ts" }),
      "utf8"
    );
    const vitestFile = path.join(vitestDir, "workflow.test.ts");
    fs.writeFileSync(vitestFile, vitestExport.code, "utf8");
    const vitestTsconfig = path.join(vitestDir, "tsconfig.json");
    fs.writeFileSync(
      vitestTsconfig,
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          erasableSyntaxOnly: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          typeRoots: [path.join(REPO_ROOT, "node_modules", "@types")],
          types: ["node"]
        },
        include: ["workflow.test.ts"]
      }),
      "utf8"
    );
    const tscRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", vitestTsconfig],
      { cwd: vitestDir, encoding: "utf8", timeout: 30000, windowsHide: true }
    );
    assert.equal(tscRes.status, 0, `Vitest tsc check failed:\n${tscRes.stdout}\n${tscRes.stderr}`);

    // pytest & shell cleanly skip http_workflow without crashing
    const pytestExport = exportContractTests(singleContract, { format: "pytest", target: srv.baseUrl });
    assert.equal(pytestExport.exportedCount, 0);
    assert.deepEqual(pytestExport.skippedIds, [singleContract.invariants[0].id]);

    const shellExport = exportContractTests(singleContract, { format: "shell", target: srv.baseUrl });
    assert.equal(shellExport.exportedCount, 0);
    assert.deepEqual(shellExport.skippedIds, [singleContract.invariants[0].id]);
  } finally {
    await closeServerSafe(srv.server);
    removeDirSafe(tmpDir);
  }
});

test("Cycle 8 E2E: CLI verify --fs-diff, diff --with, ingest --domain api --flow (omitted source), and stdio MCP", async () => {
  const workDir = makeTmpDir("vibecode-c8-cli-");
  const vaultDir = makeTmpDir("vibecode-c8-vault-");
  const stripeSecret = "whsec_cli_mcp_c8";
  const srv = await startAsyncWebhookTestServer({ stripeSecret, githubSecret: "gh_cli", pollReadyAfter: 2 });

  try {
    // 1. CLI diff --with <contract.json> and --baseline <left> --with <right> (works even without .vibecode/last-report.json)
    const leftContract = makeDefaultContract({ domain: "cli", name: "left", source: "node app.js" });
    leftContract.invariants = [
      {
        id: "inv-cli-1",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "Prints ok",
        tags: ["cli"],
        sourceId: "src-1",
        input: { args: ["--ok"] },
        expected: { exitCode: 0, stdoutContains: ["ok"] },
        tolerance: {}
      }
    ];
    const rightNonBreaking: ContractV02 = {
      ...leftContract,
      invariants: [
        ...leftContract.invariants,
        {
          id: "inv-cli-2",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Prints version",
          tags: ["cli"],
          sourceId: "src-1",
          input: { args: ["--version"] },
          expected: { exitCode: 0, stdoutContains: ["1.0"] },
          tolerance: {}
        }
      ]
    };
    const rightBreaking: ContractV02 = { ...leftContract, invariants: [] };

    const leftPath = path.join(workDir, "left.contract.json");
    const nonBreakingPath = path.join(workDir, "right-ok.contract.json");
    const breakingPath = path.join(workDir, "right-break.contract.json");
    fs.writeFileSync(leftPath, JSON.stringify(leftContract, null, 2), "utf8");
    fs.writeFileSync(nonBreakingPath, JSON.stringify(rightNonBreaking, null, 2), "utf8");
    fs.writeFileSync(breakingPath, JSON.stringify(rightBreaking, null, 2), "utf8");

    const diffOk = runCli(["diff", "--baseline", leftPath, "--with", nonBreakingPath, "--pretty"], workDir, vaultDir);
    assert.equal(diffOk.status, 0, diffOk.stderr);
    assert.match(diffOk.stdout, /inv-cli-2/);

    const diffBreak = runCli(["diff", "--baseline", leftPath, "--with", breakingPath], workDir, vaultDir);
    assert.equal(diffBreak.status, 1, diffBreak.stderr);
    const diffBreakJson = JSON.parse(diffBreak.stdout) as { ok?: boolean; breaking?: boolean; mode?: string };
    assert.equal(diffBreakJson.ok, false);
    assert.equal(diffBreakJson.breaking, true);
    assert.equal(diffBreakJson.mode, "contract");

    // 2. CLI verify --fs-diff catches uncontracted filesystem side-effect
    const dirtyCliPath = path.join(workDir, "dirty-cli.mjs");
    fs.writeFileSync(
      dirtyCliPath,
      'import fs from "node:fs";\nfs.writeFileSync("uncontracted.txt", "surprise\\n", "utf8");\nconsole.log("ok");\n',
      "utf8"
    );
    const cleanCliPath = path.join(workDir, "clean-cli.mjs");
    fs.writeFileSync(cleanCliPath, 'console.log("ok");\n', "utf8");

    writeContract(leftContract, workDir, { force: true });
    const diffWs = runCli(["diff", "--with", nonBreakingPath], workDir, vaultDir);
    assert.equal(diffWs.status, 0, diffWs.stderr);

    const fsDiffFail = runCli(["verify", "--target", `node ${dirtyCliPath}`, "--fs-diff"], workDir, vaultDir);
    assert.equal(fsDiffFail.status, 1, `Expected --fs-diff fail:\n${fsDiffFail.stdout}\n${fsDiffFail.stderr}`);
    assert.match(fsDiffFail.stdout, /uncontracted\.txt/);

    const fsDiffPass = runCli(["verify", "--target", `node ${cleanCliPath}`, "--fs-diff"], workDir, vaultDir);
    assert.equal(fsDiffPass.status, 0, `Expected --fs-diff pass:\n${fsDiffPass.stdout}\n${fsDiffPass.stderr}`);

    // 3. CLI ingest --domain api --flow without --source
    const flowFile = path.join(workDir, "flow.json");
    fs.writeFileSync(
      flowFile,
      JSON.stringify({
        id: "cli-flow",
        steps: [
          {
            id: "create",
            method: "POST",
            path: "/jobs",
            body: { task: "cli" },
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
      }),
      "utf8"
    );
    const ingestRes = runCli(["ingest", "--domain", "api", "--flow", flowFile, "--force"], workDir, vaultDir);
    assert.equal(ingestRes.status, 0, `ingest --flow failed:\n${ingestRes.stdout}\n${ingestRes.stderr}`);
    const ingestedVerify = await runCliAsync(["verify", "--target", srv.baseUrl, "--strict"], workDir, vaultDir);
    assert.equal(ingestedVerify.status, 0, `verify failed:\n${ingestedVerify.stdout}\n${ingestedVerify.stderr}`);

    // 4. Stdio MCP: vibecode_ingest (flow array without source) + vibecode_verify (targets without target + fsDiff: true)
    const mcp = startMcpStdio(workDir, vaultDir);
    try {
      const initRes = await mcp.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "c8-test", version: "1.0.0" }
      });
      assert.ok(initRes.result);

      const mcpIngest = await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: {
          domain: "api",
          force: true,
          flow: [
            {
              id: "mcp-async",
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
      const ingestStructured = (mcpIngest.result as { structuredContent?: { ok?: boolean } })?.structuredContent;
      assert.equal(ingestStructured?.ok, true);

      const mcpVerify = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          targets: { api: srv.baseUrl },
          fsDiff: true,
          strict: true
        }
      });
      assert.equal(mcpVerify.error, undefined, JSON.stringify(mcpVerify));
      const verifyStructured = (mcpVerify.result as { structuredContent?: { gate?: { passed?: boolean } } })
        ?.structuredContent;
      assert.equal(verifyStructured?.gate?.passed, true);
    } finally {
      await mcp.close();
    }
  } finally {
    await closeServerSafe(srv.server);
    removeDirSafe(workDir);
    removeDirSafe(vaultDir);
  }
});
