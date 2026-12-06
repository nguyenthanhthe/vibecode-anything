import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildSpecMarkdown,
  compileMockRoutes,
  diagnoseReport,
  exportContractTests,
  ingest,
  lintContract,
  makeDefaultContract,
  readContract,
  startContractMockServer,
  validateContract,
  verifyContract,
  verifyHttpWorkflow,
  writeContract,
  writeSpecFile
} from "../dist/index.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import type {
  ContractV02,
  HttpWorkflowCallbackSpec,
  HttpWorkflowHmacSpec,
  HttpWorkflowPollSpec,
  Invariant,
  OracleContext
} from "../dist/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
    } catch {
      // ignore transient Windows cleanup lock
    }
  }
}

async function withVaultEnv<T>(vaultDir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prev;
    }
  }
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

async function startHttpServer(
  handler: http.RequestListener
): Promise<{ url: string; port: number; server: http.Server; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind test HTTP server");
  }
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      if (!server.listening) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1500);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port, server, close };
}

function runCliSync(
  args: string[],
  cwd: string,
  vaultDir: string,
  extraEnv: Record<string, string> = {}
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...extraEnv },
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

function makeWorkflowInvariant(
  id: string,
  input: Record<string, unknown>,
  holdout = false
): Invariant {
  return {
    id,
    domain: "api",
    type: "http_workflow",
    severity: "hard",
    description: `Adversarial workflow ${id}`,
    tags: ["api", "http_workflow"],
    sourceId: "src-1",
    ...(holdout ? { holdout: true } : {}),
    input: input as Invariant["input"],
    expected: {},
    tolerance: {}
  };
}

function makeContractWithInvariants(name: string, invariants: Invariant[]): ContractV02 {
  const contract = makeDefaultContract({ name, domain: "api", source: "http://127.0.0.1:1" });
  contract.invariants = invariants;
  return contract;
}

function rawHttpRequest(
  targetUrl: string,
  options: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "POST",
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

// =============================================================================
// 1. poll + callback Mutual Exclusion & Schema/Runtime Guards
// =============================================================================

test("adversarial 1a: validateContract, ingestApi, and verifyHttpWorkflow reject poll+callback mutual exclusion with zero HTTP traffic", async () => {
  const dualStep = {
    id: "dual",
    method: "POST",
    path: "/dual",
    poll: { intervalMs: 20, maxAttempts: 3, untilStatus: 200 } satisfies HttpWorkflowPollSpec,
    callback: { method: "POST", path: "/hook", timeoutMs: 500 } satisfies HttpWorkflowCallbackSpec
  };

  // Schema validation on both steps and finallySteps
  const contractMain = makeContractWithInvariants("dual-main", [
    makeWorkflowInvariant("wf-dual-main", { steps: [dualStep] })
  ]);
  const valMain = validateContract(contractMain);
  assert.equal(valMain.ok, false);
  assert.ok(valMain.errors.some((e) => e.path.includes("steps[0].poll") && e.message.includes("both poll and callback")));

  const contractFinally = makeContractWithInvariants("dual-finally", [
    makeWorkflowInvariant("wf-dual-fin", {
      steps: [{ id: "ok", method: "GET", path: "/ok" }],
      finallySteps: [dualStep]
    })
  ]);
  const valFin = validateContract(contractFinally);
  assert.equal(valFin.ok, false);
  assert.ok(valFin.errors.some((e) => e.path.includes("finallySteps[0].poll") && e.message.includes("both poll and callback")));

  // ingestApi rejection
  await assert.rejects(
    () =>
      ingestApi({
        flow: { steps: [dualStep] } as unknown as NonNullable<Parameters<typeof ingestApi>[0]>["flow"],
        offline: true
      }),
    (err: unknown) => (err as { code?: string })?.code === "CONTRACT_INVALID"
  );

  // Runtime guard: 0 HTTP requests sent and CONFIG_INVALID preserved
  let requestCount = 0;
  const srv = await startHttpServer((_req, res) => {
    requestCount++;
    res.writeHead(200);
    res.end("ok");
  });
  try {
    const outcome = await verifyHttpWorkflow(contractMain.invariants[0], { target: srv.url });
    assert.equal(outcome.status, "fail");
    assert.equal(requestCount, 0, "must send 0 HTTP requests on poll+callback mutual exclusion");
    assert.equal((outcome.diff as Record<string, unknown>)?.code, "CONFIG_INVALID");
    assert.equal(outcome.diagnostic?.code, "CONFIG_INVALID");
  } finally {
    await srv.close();
  }
});

test("adversarial 1b: invalid untilJsonPath regex and prototype-pollution paths fail fast on attempt 1 without sleeping", async () => {
  let requests = 0;
  const srv = await startHttpServer((_req, res) => {
    requests++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "pending" }));
  });

  try {
    // 1) Invalid regex in untilJsonPath
    const invBadRegex = makeWorkflowInvariant("wf-bad-regex", {
      steps: [
        {
          id: "poll-regex",
          method: "GET",
          path: "/job",
          poll: {
            intervalMs: 250,
            maxAttempts: 10,
            maxDurationMs: 5000,
            untilJsonPath: [{ path: "$.status", matches: "[unclosed(" }]
          }
        }
      ]
    });
    const t0 = Date.now();
    const resRegex = await verifyHttpWorkflow(invBadRegex, { target: srv.url });
    const dtRegex = Date.now() - t0;
    assert.equal(resRegex.status, "fail");
    assert.equal(requests, 0, "invalid untilJsonPath regex must fail before issuing poll HTTP requests");
    assert.ok(dtRegex < 200, `expected fail-fast without sleeping, took ${dtRegex}ms`);
    assert.equal((resRegex.diff as Record<string, unknown>)?.code, "CONFIG_INVALID");
    assert.equal(resRegex.diagnostic?.code, "CONFIG_INVALID");

    // 2) __proto__ / constructor / prototype in untilJsonPath
    for (const badPath of ["$.__proto__.polluted", "$.a.constructor.prototype", "$.prototype.pwned"]) {
      const invProto = makeWorkflowInvariant("wf-proto-poll", {
        steps: [
          {
            id: "poll-proto",
            method: "GET",
            path: "/job",
            poll: {
              intervalMs: 250,
              maxAttempts: 8,
              maxDurationMs: 5000,
              untilJsonPath: [{ path: badPath, equals: "ready" }]
            }
          }
        ]
      });
      const valProto = validateContract(makeContractWithInvariants("proto", [invProto]));
      assert.equal(valProto.ok, false, `validateContract must reject ${badPath}`);

      const resProto = await verifyHttpWorkflow(invProto, { target: srv.url });
      assert.equal(resProto.status, "fail");
      assert.equal(requests, 0, `prototype path ${badPath} must fail before HTTP requests`);
      assert.equal((resProto.diff as Record<string, unknown>)?.code, "CONFIG_INVALID");
      assert.equal(resProto.diagnostic?.code, "CONFIG_INVALID");
    }
    assertObjectPrototypeClean("after poll untilJsonPath proto tests");
  } finally {
    await srv.close();
  }
});

test("adversarial 1c: poll clamps bounds, preserves POLL_TIMEOUT diff.code & diagnostic, and does not pollute scope on exhaustion", async () => {
  let attemptSeen = 0;
  const observedFinallyBody: unknown[] = [];

  const srv = await startHttpServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/poll-never") {
      attemptSeen++;
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: "running", leakedToken: "poll-attempt-secret-val" }));
      return;
    }
    if (reqUrl.pathname === "/cleanup") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        observedFinallyBody.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cleaned: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // Sub-test A: maxAttempts < 1 clamps to 1; intervalMs < 10 clamps to 10; maxDurationMs < 50 clamps to 50
    const invMinClamp = makeWorkflowInvariant("wf-poll-min-clamp", {
      steps: [
        {
          id: "wait-job",
          method: "GET",
          path: "/poll-never",
          extract: { jobState: "$.state" },
          poll: {
            intervalMs: 1,
            maxAttempts: 0.1, // clamps to 1
            maxDurationMs: 5, // clamps to 50
            untilStatus: 200,
            untilJsonPath: [{ path: "$.state", equals: "done" }]
          }
        }
      ],
      finallySteps: [
        {
          id: "cleanup",
          method: "POST",
          path: "/cleanup",
          body: { prevState: "{{vars.jobState}}", prevBody: "{{steps.wait-job.body.state}}" }
        }
      ]
    });

    const outMin = await verifyHttpWorkflow(invMinClamp, { target: srv.url });
    assert.equal(outMin.status, "fail");
    assert.equal(attemptSeen, 1, "maxAttempts: 0.1 must clamp to 1");
    assert.equal((outMin.diff as Record<string, unknown>)?.code, "POLL_TIMEOUT");
    assert.equal((outMin.diff as Record<string, unknown>)?.failedStepId, "wait-job");
    assert.equal(outMin.diagnostic?.code, "POLL_TIMEOUT");
    assert.match(outMin.diagnostic?.message || "", /POLL_TIMEOUT/);

    const metrics = outMin.metrics as Record<string, unknown>;
    const summaries = metrics.stepSummaries as Array<Record<string, unknown>>;
    assert.equal(summaries[0].attempts, 1);
    assert.equal(typeof summaries[0].elapsedMs, "number");
    // Finally step must fail due to unresolved {{vars.jobState}} / {{steps.wait-job.body.state}} rather than seeing non-matching poll data
    assert.equal(observedFinallyBody.length, 0, "cleanup step must not receive polluted scope from exhausted poll");
    assert.equal(summaries[1].passed, false);
    assert.ok(
      (summaries[1].failures as string[]).some((f) => f.includes("unresolved template expression")),
      "scope.vars and scope.steps must remain unpolluted after POLL_TIMEOUT"
    );

    // Sub-test B: maxDurationMs clamped to >= 50ms stops a high maxAttempts loop
    attemptSeen = 0;
    const invDurClamp = makeWorkflowInvariant("wf-poll-dur-clamp", {
      steps: [
        {
          id: "wait-dur",
          method: "GET",
          path: "/poll-never",
          poll: {
            intervalMs: 15,
            maxAttempts: 100,
            maxDurationMs: 1, // clamps to 50ms
            untilStatus: 200
          }
        }
      ]
    });
    const outDur = await verifyHttpWorkflow(invDurClamp, { target: srv.url });
    assert.equal(outDur.status, "fail");
    assert.equal((outDur.diff as Record<string, unknown>)?.code, "POLL_TIMEOUT");
    assert.ok(attemptSeen >= 1 && attemptSeen < 20, `expected bounded duration stop, got ${attemptSeen} attempts`);
  } finally {
    await srv.close();
  }
});

// =============================================================================
// 2. Loopback Webhook/Callback Server Security & Resource Hardening
// =============================================================================

test("adversarial 2a: callback server enforces 127.0.0.1 non-guessable nonce, 404 without disclosure, 413 (>1 MiB), 429 (>64 queue), and duplicate route isolation", async () => {
  const observedUrls: { baseUrl?: string; url1?: string; url2?: string; step1Url?: string; step2Url?: string } = {};
  const capturedProbes: Array<{ name: string; status: number; body: string }> = [];

  const targetSrv = await startHttpServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, string>;
      if (reqUrl.pathname === "/trigger-1") {
        observedUrls.baseUrl = payload.baseUrl;
        observedUrls.url1 = payload.cursorUrl;
        observedUrls.step1Url = payload.step1Url;
        observedUrls.step2Url = payload.step2Url;

        const cbParsed = new URL(payload.step1Url);
        // Probe unknown route & wrong method & traversal -> 404 without disclosing nonce or registered routes
        const rWrongMethod = await rawHttpRequest(payload.step1Url, { method: "GET" });
        const rUnknownPath = await rawHttpRequest(`http://${cbParsed.host}/_cb/guessednonce/0-cb1/hook`, { method: "POST", body: "{}" });
        const rTraversal = await rawHttpRequest(`http://${cbParsed.host}/_cb/bad/../hook`, { method: "POST", body: "{}" });
        capturedProbes.push(
          { name: "wrongMethod", status: rWrongMethod.status, body: rWrongMethod.body },
          { name: "unknownPath", status: rUnknownPath.status, body: rUnknownPath.body },
          { name: "traversal", status: rTraversal.status, body: rTraversal.body }
        );

        // Probe >1 MiB with Content-Length -> 413
        const over1MiB = Buffer.alloc(1024 * 1024 + 1, 0x61);
        const rOversizeCl = await rawHttpRequest(payload.step1Url, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream", "Content-Length": String(over1MiB.length) },
          body: over1MiB
        });
        capturedProbes.push({ name: "oversizeContentLength", status: rOversizeCl.status, body: rOversizeCl.body });

        // Probe >1 MiB WITHOUT Content-Length (Transfer-Encoding: chunked) -> 413
        try {
          const rOversizeChunked = await rawHttpRequest(payload.step1Url, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream", "Transfer-Encoding": "chunked" },
            body: over1MiB
          });
          capturedProbes.push({ name: "oversizeChunked", status: rOversizeChunked.status, body: rOversizeChunked.body });
        } catch (err: unknown) {
          // If socket is destroyed mid-upload on chunked >1MiB, record connection reset so we know whether 413 was delivered
          capturedProbes.push({ name: "oversizeChunkedError", status: -1, body: String(err) });
        }

        // Probe queue flood: buffer 64 requests on step2Url (before step2 is awaited), 65th must return 429
        for (let i = 0; i < 64; i++) {
          const rOk = await rawHttpRequest(payload.step2Url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ seq: i })
          });
          if (rOk.status !== 200) {
            capturedProbes.push({ name: `queueUnexpectedFail_${i}`, status: rOk.status, body: rOk.body });
          }
        }
        const r65 = await rawHttpRequest(payload.step2Url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ seq: 64 })
        });
        capturedProbes.push({ name: "queueOverflow65", status: r65.status, body: r65.body });

        // Now deliver exact valid payload for step1 (<= 1 MiB)
        const rValid1 = await rawHttpRequest(payload.step1Url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event: "first", pad: "x".repeat(1024) })
        });
        capturedProbes.push({ name: "valid1", status: rValid1.status, body: rValid1.body });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ triggered: 1 }));
        return;
      }

      if (reqUrl.pathname === "/trigger-2") {
        observedUrls.url2 = payload.cursorUrl;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ triggered: 2 }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  try {
    // Two callback steps sharing the exact same (method, callback.path) = ("POST", "/hook")
    const inv = makeWorkflowInvariant("wf-cb-hardening", {
      steps: [
        {
          id: "trig1",
          method: "POST",
          path: "/trigger-1",
          body: {
            baseUrl: "{{callback.baseUrl}}",
            cursorUrl: "{{callback.url}}",
            step1Url: "{{callback.cb1.url}}",
            step2Url: "{{callback.cb2.url}}"
          },
          expected: { status: 200 }
        },
        {
          id: "cb1",
          callback: { method: "POST", path: "/hook", timeoutMs: 2000 },
          expected: { jsonPaths: [{ path: "$.event", equals: "first" }] }
        },
        {
          id: "trig2",
          method: "POST",
          path: "/trigger-2",
          body: { cursorUrl: "{{callback.url}}" },
          expected: { status: 200 }
        },
        {
          id: "cb2",
          callback: { method: "POST", path: "/hook", timeoutMs: 2000 },
          // Should shift FIFO item #0 (seq: 0)
          expected: { jsonPaths: [{ path: "$.seq", equals: 0 }] }
        }
      ]
    });

    const outcome = await verifyHttpWorkflow(inv, { target: targetSrv.url });
    assert.equal(outcome.status, "pass", `expected pass, got failures: ${JSON.stringify(outcome.failures)}`);

    // Verify 127.0.0.1 + 24-hex-char nonce + distinct routes
    assert.ok(observedUrls.baseUrl && /^http:\/\/127\.0\.0\.1:\d+\/_cb\/[0-9a-f]{24}$/.test(observedUrls.baseUrl));
    assert.equal(observedUrls.url1, observedUrls.step1Url);
    assert.equal(observedUrls.url2, observedUrls.step2Url);
    assert.notEqual(observedUrls.step1Url, observedUrls.step2Url, "duplicate (method, path) callback steps must have distinct URLs");

    const nonce = observedUrls.baseUrl!.split("/_cb/")[1];
    const byName = new Map(capturedProbes.map((p) => [p.name, p]));

    for (const name of ["wrongMethod", "unknownPath", "traversal"]) {
      const p = byName.get(name)!;
      assert.equal(p.status, 404, `${name} must return 404`);
      assert.equal(p.body, '{"error":"not_found"}');
      assert.equal(p.body.includes(nonce), false, `${name} 404 body must not leak nonce`);
    }

    const cl413 = byName.get("oversizeContentLength")!;
    assert.equal(cl413.status, 413, "Content-Length > 1 MiB must return 413");
    assert.equal(cl413.body, '{"error":"payload_too_large"}');

    const chunked413 = byName.get("oversizeChunked");
    assert.ok(chunked413, `Chunked > 1 MiB must cleanly deliver HTTP 413 (got ${JSON.stringify(byName.get("oversizeChunkedError"))})`);
    assert.equal(chunked413.status, 413);
    assert.equal(chunked413.body, '{"error":"payload_too_large"}');

    const q65 = byName.get("queueOverflow65")!;
    assert.equal(q65.status, 429, "65th buffered callback on same route must return 429");
    assert.equal(q65.body, '{"error":"too_many_requests"}');

    assert.equal(byName.get("valid1")?.status, 200);
  } finally {
    await targetSrv.close();
  }
});

test("adversarial 2b: guaranteed callback server teardown on CALLBACK_TIMEOUT, failed step, and throwing finallySteps (no open handles)", async () => {
  // 1) CALLBACK_TIMEOUT + failing finallyStep
  const invTimeout = makeWorkflowInvariant("wf-cb-teardown", {
    steps: [
      {
        id: "trig",
        method: "POST",
        path: "/capture-url",
        body: { url: "{{callback.url}}" }
      },
      {
        id: "wait-never",
        callback: { method: "POST", path: "/never", timeoutMs: 80 }
      }
    ],
    finallySteps: [
      {
        id: "fin-fail",
        method: "GET",
        path: "/fail-cleanup",
        expected: { status: 200 }
      }
    ]
  });

  let capturedCallbackUrl = "";
  const srv = await startHttpServer((req, res) => {
    if (req.url === "/capture-url") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { url: string };
        capturedCallbackUrl = body.url;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      });
      return;
    }
    res.writeHead(500);
    res.end("boom");
  });

  try {
    const out = await verifyHttpWorkflow(invTimeout, { target: srv.url });
    assert.equal(out.status, "fail");
    assert.equal((out.diff as Record<string, unknown>)?.code, "CALLBACK_TIMEOUT");
    assert.equal(out.diagnostic?.code, "CALLBACK_TIMEOUT");
    assert.ok(capturedCallbackUrl.startsWith("http://127.0.0.1:"));

    // Verify the ephemeral callback port is closed (ECONNREFUSED)
    const parsedCb = new URL(capturedCallbackUrl);
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const sock = net.createConnection({ host: "127.0.0.1", port: Number(parsedCb.port) });
          sock.once("connect", () => {
            sock.destroy();
            resolve();
          });
          sock.once("error", reject);
        }),
      (err: NodeJS.ErrnoException) => err.code === "ECONNREFUSED" || err.code === "ECONNRESET"
    );
  } finally {
    await srv.close();
  }

  // 2) Child process exit check: verifyHttpWorkflow with throwing finallySteps (deps.fetchWithTimeout throws) exits immediately with zero hanging handles
  const childScript = `
    import { verifyHttpWorkflow } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const inv = {
      id: "wf-child",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "teardown check",
      tags: ["api"],
      sourceId: "s",
      input: {
        steps: [
          { id: "cb", callback: { method: "POST", path: "/hook", timeoutMs: 60 } }
        ],
        finallySteps: [
          { id: "fin", method: "GET", path: "/boom" }
        ]
      },
      expected: {},
      tolerance: {}
    };
    const res = await verifyHttpWorkflow(inv, { target: "http://127.0.0.1:1" }, {
      fetchWithTimeout: async () => { throw new Error("finally explosion"); }
    });
    if (res.status !== "fail" || res.diagnostic?.code !== "CALLBACK_TIMEOUT") {
      process.exit(3);
    }
    console.log("CLEAN_EXIT_OK");
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(child.status, 0, `expected clean exit 0 without hanging handles; stderr=${child.stderr}`);
  assert.match(child.stdout, /CLEAN_EXIT_OK/);
});

// =============================================================================
// 3. HMAC Signing (step.hmacSign) & Verification (callback.hmac) Attacks
// =============================================================================

test("adversarial 3a: timingSafeEqual length mismatch safety + stripe timestamp tolerance, uppercase/lowercase hex, rotation, and malformed headers", async () => {
  const secret = "whsec_adversarial_stripe_test_key_999";

  async function sendSignedCase(sigHeaderValue: string): Promise<{ status: string; code?: string; failure?: string }> {
    const srv = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const { cbUrl } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { cbUrl: string };
        void rawHttpRequest(cbUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": sigHeaderValue
          },
          body: '{"id":"evt_1"}'
        }).catch(() => {});
        res.writeHead(200);
        res.end("{}");
      });
    });

    try {
      const inv = makeWorkflowInvariant("wf-stripe-hmac", {
        steps: [
          { id: "kick", method: "POST", path: "/kick", body: { cbUrl: "{{callback.url}}" } },
          {
            id: "hook",
            callback: {
              method: "POST",
              path: "/stripe",
              timeoutMs: 1000,
              hmac: {
                header: "Stripe-Signature",
                secretVar: "STRIPE_SECRET",
                format: "stripe",
                algorithm: "sha256",
                toleranceSec: 30
              } satisfies HttpWorkflowHmacSpec
            }
          }
        ]
      });
    const out = await verifyHttpWorkflow(inv, { target: srv.url, vars: { STRIPE_SECRET: secret } });
    return {
      status: out.status,
      code: (out.diff as Record<string, unknown>)?.code as string | undefined,
      failure: (out.failures ?? [])[0]
    };
    } finally {
      await srv.close();
    }
  }

  const bodyBytes = Buffer.from('{"id":"evt_1"}', "utf8");
  const nowSec = Math.floor(Date.now() / 1000);
  const signAt = (ts: number) =>
    crypto.createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), bodyBytes])).digest("hex");

  // 1) Short / empty / malformed headers must never throw RangeError
  for (const bad of ["", "short", "t=abc,v1=dead", "v1=deadbeef", `t=${nowSec}`]) {
    const r = await sendSignedCase(bad);
    assert.equal(r.status, "fail");
    assert.equal(r.code, "HMAC_VERIFICATION_FAILED");
    assert.doesNotMatch(r.failure || "", /RangeError/i);
  }

  // 2) Expired timestamp beyond toleranceSec (30s)
  const expiredTs = nowSec - 120;
  const rExpired = await sendSignedCase(`t=${expiredTs},v1=${signAt(expiredTs)}`);
  assert.equal(rExpired.status, "fail");
  assert.equal(rExpired.code, "HMAC_VERIFICATION_FAILED");
  assert.match(rExpired.failure || "", /outside tolerance/i);

  // 3) Future timestamp beyond toleranceSec (30s)
  const futureTs = nowSec + 120;
  const rFuture = await sendSignedCase(`t=${futureTs},v1=${signAt(futureTs)}`);
  assert.equal(rFuture.status, "fail");
  assert.equal(rFuture.code, "HMAC_VERIFICATION_FAILED");
  assert.match(rFuture.failure || "", /outside tolerance/i);

  // 4) Uppercase hex normalization + multi-v1 key rotation passes
  const validHexUpper = signAt(nowSec).toUpperCase();
  const rUpperRot = await sendSignedCase(`t=${nowSec},v1=000000,v1=${validHexUpper}`);
  assert.equal(rUpperRot.status, "pass");

  // 5) toleranceSec: 0 strictness rejects |now - t| >= 2
  const srvStrict = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const { cbUrl } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { cbUrl: string };
      const oldTs = Math.floor(Date.now() / 1000) - 2;
      const sig = signAt(oldTs);
      void rawHttpRequest(cbUrl, {
        method: "POST",
        headers: { "Stripe-Signature": `t=${oldTs},v1=${sig}` },
        body: '{"id":"evt_1"}'
      }).catch(() => {});
      res.writeHead(200);
      res.end("{}");
    });
  });
  try {
    const invZero = makeWorkflowInvariant("wf-stripe-tol0", {
      steps: [
        { id: "kick", method: "POST", path: "/kick", body: { cbUrl: "{{callback.url}}" } },
        {
          id: "hook",
          callback: {
            method: "POST",
            path: "/stripe0",
            timeoutMs: 1000,
            hmac: {
              header: "Stripe-Signature",
              secretVar: "STRIPE_SECRET",
              format: "stripe",
              toleranceSec: 0
            }
          }
        }
      ]
    });
    const outZero = await verifyHttpWorkflow(invZero, { target: srvStrict.url, vars: { STRIPE_SECRET: secret } });
    assert.equal(outZero.status, "fail");
    assert.equal((outZero.diff as Record<string, unknown>)?.code, "HMAC_VERIFICATION_FAILED");
    assert.match((outZero.failures ?? [])[0] || "", /outside tolerance/i);
  } finally {
    await srvStrict.close();
  }
});

test("adversarial 3b: github HMAC rejects invalid prefix and raw-byte tampering; hmacSign deletes case-insensitive duplicate headers and re-signs on each poll attempt", async () => {
  const secret = "gh_secret_raw_bytes_key";

  // 1) GitHub format: invalid prefix & tampered whitespace / key reordering
  const runGhCallback = async (rawBodyStr: string, headerVal: string) => {
    const srv = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const { cbUrl } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { cbUrl: string };
        void rawHttpRequest(cbUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Hub-Signature-256": headerVal },
          body: rawBodyStr
        }).catch(() => {});
        res.writeHead(200);
        res.end("{}");
      });
    });
    try {
      const inv = makeWorkflowInvariant("wf-gh-hmac", {
        steps: [
          { id: "kick", method: "POST", path: "/kick", body: { cbUrl: "{{callback.url}}" } },
          {
            id: "hook",
            callback: {
              method: "POST",
              path: "/gh",
              timeoutMs: 1000,
              hmac: { header: "X-Hub-Signature-256", secretVar: "GH_SEC", format: "github" }
            }
          }
        ]
      });
      return await verifyHttpWorkflow(inv, { target: srv.url, vars: { GH_SEC: secret } });
    } finally {
      await srv.close();
    }
  };

  const canonicalBody = '{"a":1,"b":2}';
  const canonicalSig = crypto.createHmac("sha256", secret).update(canonicalBody, "utf8").digest("hex");

  // Missing sha256= prefix
  const resNoPrefix = await runGhCallback(canonicalBody, canonicalSig);
  assert.equal(resNoPrefix.status, "fail");
  assert.equal((resNoPrefix.diff as Record<string, unknown>)?.code, "HMAC_VERIFICATION_FAILED");

  // Tampered raw bytes (reordered JSON keys / extra whitespace signed against canonicalBody)
  const resReordered = await runGhCallback('{"b":2,"a":1}', `sha256=${canonicalSig}`);
  assert.equal(resReordered.status, "fail");
  assert.equal((resReordered.diff as Record<string, unknown>)?.code, "HMAC_VERIFICATION_FAILED");

  const resWhitespace = await runGhCallback('{ "a": 1, "b": 2 }', `sha256=${canonicalSig}`);
  assert.equal(resWhitespace.status, "fail");
  assert.equal((resWhitespace.diff as Record<string, unknown>)?.code, "HMAC_VERIFICATION_FAILED");

  // Exact match passes
  const resExact = await runGhCallback(canonicalBody, `sha256=${canonicalSig}`);
  assert.equal(resExact.status, "pass");

  // 2) Case-insensitive duplicate header deletion on hmacSign + poll re-signing on each attempt
  const seenRequests: Array<{ headers: Record<string, string>; rawHeaders: string[]; body: string }> = [];
  let attemptCount = 0;
  let clockSec = 1_700_000_000;
  const realDateNow = Date.now;

  // Capture raw headers via node:http server to prove zero duplicate signature headers on the wire
  const signSrv = await startHttpServer((req, res) => {
    attemptCount++;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers[k] = v;
      }
      seenRequests.push({ headers, rawHeaders: [...req.rawHeaders], body });
      // Advance fake clock by 2 seconds after attempt 1 so attempt 2 must recompute timestamp & signature
      clockSec += 2;
      res.writeHead(attemptCount >= 2 ? 200 : 202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ready: attemptCount >= 2 }));
    });
  });

  try {
    Date.now = () => clockSec * 1000;
    const invSignPoll = makeWorkflowInvariant("wf-sign-poll", {
      steps: [
        {
          id: "signed-poll",
          method: "POST",
          path: "/poll-signed",
          headers: {
            "x-hub-signature-256": "stale-lowercase",
            "X-HUB-SIGNATURE-256": "stale-uppercase",
            "x-timestamp": "111"
          },
          body: { event: "ping" },
          hmacSign: {
            header: "X-Hub-Signature-256",
            secretVar: "SIGN_SEC",
            format: "github",
            timestampHeader: "X-Timestamp"
          },
          poll: {
            intervalMs: 10,
            maxAttempts: 3,
            untilStatus: 200
          }
        }
      ]
    });

    const out = await verifyHttpWorkflow(invSignPoll, {
      target: signSrv.url,
      headers: { "X-Hub-Signature-256": "ctx-stale-header" },
      vars: { SIGN_SEC: secret }
    });
    Date.now = realDateNow;

    assert.equal(out.status, "pass", `expected pass, got ${JSON.stringify(out.failures)}`);
    assert.equal(seenRequests.length, 2);

    const expectedBodySig = `sha256=${crypto.createHmac("sha256", secret).update(seenRequests[0].body, "utf8").digest("hex")}`;
    for (const r of seenRequests) {
      const sigHeaderNames = r.rawHeaders.filter((_, i) => i % 2 === 0).filter((h) => h.toLowerCase() === "x-hub-signature-256");
      const tsHeaderNames = r.rawHeaders.filter((_, i) => i % 2 === 0).filter((h) => h.toLowerCase() === "x-timestamp");
      assert.equal(sigHeaderNames.length, 1, `must not send duplicate X-Hub-Signature-256 headers: ${JSON.stringify(r.rawHeaders)}`);
      assert.equal(tsHeaderNames.length, 1, `must not send duplicate X-Timestamp headers: ${JSON.stringify(r.rawHeaders)}`);
      assert.equal(r.headers["x-hub-signature-256"], expectedBodySig);
    }
    assert.notEqual(
      seenRequests[0].headers["x-timestamp"],
      seenRequests[1].headers["x-timestamp"],
      "poll + hmacSign must recompute fresh timestamp per attempt"
    );
  } finally {
    Date.now = realDateNow;
    await signSrv.close();
  }

  // Also test Stripe poll + hmacSign recomputes t=<ts>,v1=<sig> on each attempt
  let stripeAttempt = 0;
  const stripeHeaders: string[] = [];
  let stripeClock = 1_700_001_000;
  const stripeSrv = await startHttpServer((req, res) => {
    stripeAttempt++;
    stripeHeaders.push(String(req.headers["stripe-signature"] || ""));
    stripeClock += 3;
    res.writeHead(stripeAttempt >= 2 ? 200 : 202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: stripeAttempt >= 2 }));
  });
  try {
    Date.now = () => stripeClock * 1000;
    const invStripePoll = makeWorkflowInvariant("wf-stripe-poll", {
      steps: [
        {
          id: "stripe-poll",
          method: "POST",
          path: "/stripe-poll",
          body: { ok: true },
          hmacSign: { header: "Stripe-Signature", secretVar: "S", format: "stripe" },
          poll: { intervalMs: 10, maxAttempts: 3, untilStatus: 200 }
        }
      ]
    });
    const out = await verifyHttpWorkflow(invStripePoll, { target: stripeSrv.url, vars: { S: secret } });
    Date.now = realDateNow;
    assert.equal(out.status, "pass");
    assert.equal(stripeHeaders.length, 2);
    assert.notEqual(stripeHeaders[0], stripeHeaders[1], "stripe poll must re-sign with fresh timestamp on retry");
  } finally {
    Date.now = realDateNow;
    await stripeSrv.close();
  }
});

test("adversarial 3c: CRLF header injection and prototype-pollution keys in hmac.header, secretVar, timestampHeader, extract, and vars", async () => {
  // Build objects using JSON.parse so __proto__ is an actual own enumerable property
  const protoHeaderSpec = JSON.parse('{"header":"__proto__","secretVar":"S"}');
  const crlfHeaderSpec = { header: "X-Sig\r\nEvil: injected", secretVar: "S" };
  const crlfTsSpec = { header: "X-Sig", secretVar: "S", timestampHeader: "X-Ts\nBad: 1" };
  const protoSecretVarSpec = { header: "X-Sig", secretVar: "constructor" };
  const protoVars = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":"bad","S":"my-secret"}');
  const protoExtract = JSON.parse('{"__proto__":"$.a","constructor":"$.a","prototype":"$.a"}');

  for (const badHmac of [protoHeaderSpec, crlfHeaderSpec, crlfTsSpec, protoSecretVarSpec]) {
    const c = makeContractWithInvariants("bad-hmac", [
      makeWorkflowInvariant("wf-bad-hmac", {
        steps: [{ id: "s1", method: "POST", path: "/p", hmacSign: badHmac }]
      })
    ]);
    const val = validateContract(c);
    assert.equal(val.ok, false, `validateContract must reject bad hmacSign: ${JSON.stringify(badHmac)}`);
  }

  let httpCalled = 0;
  const srv = await startHttpServer((_req, res) => {
    httpCalled++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ a: 1 }));
  });
  try {
    const invBadSign = makeWorkflowInvariant("wf-crlf-sign", {
      vars: protoVars,
      steps: [
        {
          id: "s1",
          method: "POST",
          path: "/p",
          body: { x: 1 },
          hmacSign: crlfHeaderSpec
        }
      ]
    });
    const out1 = await verifyHttpWorkflow(invBadSign, { target: srv.url });
    assert.equal(out1.status, "fail");
    assert.equal(httpCalled, 0, "CRLF hmacSign.header must fail before HTTP call");
    assert.equal((out1.diff as Record<string, unknown>)?.code, "CONFIG_INVALID");

    const invBadTs = makeWorkflowInvariant("wf-crlf-ts", {
      steps: [
        {
          id: "s1",
          method: "POST",
          path: "/p",
          body: { x: 1 },
          hmacSign: crlfTsSpec
        }
      ]
    });
    const out2 = await verifyHttpWorkflow(invBadTs, { target: srv.url, vars: { S: "my-secret" } });
    assert.equal(out2.status, "fail");
    assert.equal(httpCalled, 0, "CRLF hmacSign.timestampHeader must fail before HTTP call");

    const invBadExtract = makeWorkflowInvariant("wf-proto-extract", {
      vars: protoVars,
      steps: [
        {
          id: "s1",
          method: "GET",
          path: "/ok",
          extract: protoExtract
        }
      ]
    });
    const out3 = await verifyHttpWorkflow(invBadExtract, { target: srv.url });
    assert.equal(out3.status, "fail");
    assert.ok((out3.failures ?? []).some((f) => f.includes("forbidden variable name")));
    assertObjectPrototypeClean("after CRLF & proto attacks");
  } finally {
    await srv.close();
  }
});

// =============================================================================
// 4. Zero Secret & Vault Leakage Across All Surfaces
// =============================================================================

test("adversarial 4: zero HMAC secret leakage across WorkflowStepSummary, diff, diagnostic, SPEC.md, lint, diagnose, mock, and export-tests", async () => {
  const LITERAL_SECRET = "sk_live_ADV_LITERAL_HMAC_9876543210";
  const RUNTIME_SECRET = "whsec_ADV_RUNTIME_VAR_SECRET_554433";
  const FINALLY_SECRET = "sk_test_ADV_FINALLY_SECRET_11223344";

  // A) Verify oracle runtime never leaks secret in failures, diff, diagnostic, stepSummaries
  const srv = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const { cbUrl } = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { cbUrl?: string };
      if (cbUrl) {
        void rawHttpRequest(cbUrl, {
          method: "POST",
          headers: { "X-Hub-Signature-256": `sha256=${"0".repeat(64)}` },
          body: '{"bad":true}'
        }).catch(() => {});
      }
      res.writeHead(200);
      res.end("{}");
    });
  });

  try {
    const invFail = makeWorkflowInvariant("wf-secret-redaction", {
      steps: [
        {
          id: "send",
          method: "POST",
          path: "/send",
          headers: { "X-Debug": `secret=${RUNTIME_SECRET}` },
          body: { cbUrl: "{{callback.url}}", leaked: RUNTIME_SECRET },
          hmacSign: { header: "X-Out-Sig", secretVar: "ADV_HMAC_SECRET", format: "raw" }
        },
        {
          id: "recv",
          callback: {
            method: "POST",
            path: "/hook",
            timeoutMs: 1000,
            hmac: { header: "X-Hub-Signature-256", secretVar: "ADV_HMAC_SECRET", format: "github" }
          }
        }
      ]
    });
    const out = await verifyHttpWorkflow(invFail, {
      target: srv.url,
      vars: { ADV_HMAC_SECRET: RUNTIME_SECRET }
    });
    assert.equal(out.status, "fail");
    assert.equal((out.diff as Record<string, unknown>)?.code, "HMAC_VERIFICATION_FAILED");
    assert.equal(out.diagnostic?.code, "HMAC_VERIFICATION_FAILED");
    const serializedOut = JSON.stringify(out);
    assert.equal(serializedOut.includes(RUNTIME_SECRET), false, "oracle outcome must never leak runtime secret");
  } finally {
    await srv.close();
  }

  // B) SPEC.md, lintContract, diagnoseReport, compileMockRoutes, exportContractTests
  await withTempDir("vc-c8-adv-secrets-", async (dir) => {
    const contractWithSecrets = makeContractWithInvariants("secrets-audit", [
      makeWorkflowInvariant("wf-secrets", {
        callbackServer: true,
        vars: { TOKEN_VAR: "{{vars.TOKEN_VAR}}" },
        steps: [
          {
            id: "poll-step",
            method: "POST",
            path: "/jobs",
            body: { action: "start" },
            hmacSign: { header: "X-Sign", secret: LITERAL_SECRET, format: "raw" },
            poll: { intervalMs: 20, maxAttempts: 2, untilStatus: 200, untilJsonPath: [{ path: "$.done", equals: true }] }
          },
          {
            id: "cb-step",
            callback: {
              method: "POST",
              path: "/cb",
              hmac: { header: "X-Hub-Signature-256", secretVar: "ADV_HMAC_SECRET", format: "github" }
            }
          }
        ],
        finallySteps: [
          {
            id: "fin-cb",
            callback: {
              method: "POST",
              path: "/fin-cb",
              hmac: { header: "X-Fin-Sig", secret: FINALLY_SECRET, format: "raw" }
            }
          }
        ]
      })
    ]);

    // 1) SPEC.md redaction across steps & finallySteps while preserving secretVar
    const specMd = buildSpecMarkdown(contractWithSecrets);
    assert.equal(specMd.includes(LITERAL_SECRET), false, "SPEC.md must redact steps[].hmacSign.secret");
    assert.equal(specMd.includes(FINALLY_SECRET), false, "SPEC.md must redact finallySteps[].callback.hmac.secret");
    assert.match(specMd, /"secretVar": "ADV_HMAC_SECRET"/);
    assert.match(specMd, /\[poll\]/);
    assert.match(specMd, /\[callback\]/);
    assert.match(specMd, /\[hmacSign\]/);

    const specPath = writeSpecFile(dir, { contract: contractWithSecrets });
    const writtenSpec = fs.readFileSync(specPath, "utf8");
    assert.equal(writtenSpec.includes(LITERAL_SECRET), false);
    assert.equal(writtenSpec.includes(FINALLY_SECRET), false);

    // 2) lintContract emits SECRET_EXPOSED deduplicated (once per path) across steps & finallySteps
    const lintRes = lintContract(contractWithSecrets);
    const secretIssues = lintRes.issues.filter((i) => i.code === "SECRET_EXPOSED");
    const stepPaths = secretIssues.filter((i) => i.path === "$.invariants[0].input.steps[0].hmacSign.secret");
    const finPaths = secretIssues.filter((i) => i.path === "$.invariants[0].input.finallySteps[0].callback.hmac.secret");
    assert.equal(stepPaths.length, 1, `expected deduplicated SECRET_EXPOSED on steps[0].hmacSign.secret, got ${stepPaths.length}`);
    assert.equal(finPaths.length, 1, `expected deduplicated SECRET_EXPOSED on finallySteps[0].callback.hmac.secret, got ${finPaths.length}`);

    // 3) diagnoseReport classifies HMAC_VERIFICATION_FAILED -> AUTH_FAILURE, POLL_TIMEOUT/CALLBACK_TIMEOUT -> STREAM_TRUNCATED, zero secret leakage
    const diagReport = await diagnoseReport(
      {
        version: "0.2",
        createdAt: new Date().toISOString(),
        target: "http://127.0.0.1:1",
        summary: { total: 3, passed: 0, failed: 3, hardFailed: 3, softFailed: 0, score: 0 },
        results: [
          {
            id: "inv-hmac",
            domain: "api",
            type: "http_workflow",
            severity: "hard",
            holdout: false,
            status: "fail",
            score: 0,
            failures: [`step recv failed: HMAC_VERIFICATION_FAILED: mismatch (${RUNTIME_SECRET})`],
            diff: { code: "HMAC_VERIFICATION_FAILED" },
            diagnostic: { code: "HMAC_VERIFICATION_FAILED", message: "HMAC_VERIFICATION_FAILED: stripe timestamp outside tolerance" },
            metrics: {}
          },
          {
            id: "inv-poll",
            domain: "api",
            type: "http_workflow",
            severity: "hard",
            holdout: false,
            status: "fail",
            score: 0,
            failures: ["step p failed: POLL_TIMEOUT: poll exhausted after 3 attempt(s) (120ms)"],
            diff: { code: "POLL_TIMEOUT" },
            diagnostic: { code: "POLL_TIMEOUT", message: "POLL_TIMEOUT: poll exhausted after 3 attempt(s)" },
            metrics: {}
          },
          {
            id: "inv-cb",
            domain: "api",
            type: "http_workflow",
            severity: "hard",
            holdout: false,
            status: "fail",
            score: 0,
            failures: ["step c failed: CALLBACK_TIMEOUT: callback step \"c\" timed out after 500ms waiting for POST /hook"],
            diff: { code: "CALLBACK_TIMEOUT" },
            diagnostic: { code: "CALLBACK_TIMEOUT", message: "CALLBACK_TIMEOUT" },
            metrics: {}
          }
        ]
      } as unknown as Parameters<typeof diagnoseReport>[0],
      { contract: contractWithSecrets }
    );
    const byDiagId = new Map(diagReport.items.map((item) => [item.invariantId, item]));
    assert.equal(byDiagId.get("inv-hmac")?.category, "AUTH_FAILURE");
    assert.equal(byDiagId.get("inv-poll")?.category, "STREAM_TRUNCATED");
    assert.equal(byDiagId.get("inv-cb")?.category, "STREAM_TRUNCATED");
    assert.equal(JSON.stringify(diagReport).includes(LITERAL_SECRET), false);
    assert.equal(JSON.stringify(diagReport).includes(FINALLY_SECRET), false);

    // 4) compileMockRoutes & live mock server: compiles poll-ready route, skips callbacks, leaks zero secrets
    const compiled = compileMockRoutes(contractWithSecrets);
    assert.equal(compiled.routes.length, 1);
    assert.equal(compiled.routes[0].path, "/jobs");
    assert.equal(compiled.routes[0].status, 200);
    assert.equal(JSON.stringify(compiled).includes(LITERAL_SECRET), false);
    assert.equal(JSON.stringify(compiled).includes(FINALLY_SECRET), false);

    const mockHandle = await startContractMockServer(contractWithSecrets, { port: 0 });
    try {
      const mockRes = await rawHttpRequest(`${mockHandle.url}/jobs`, { method: "POST", body: "{}" });
      assert.equal(mockRes.status, 200);
      const parsedBody = JSON.parse(mockRes.body) as Record<string, unknown>;
      assert.equal(parsedBody.done, true, "mock must synthesize terminal poll condition");
      assert.equal(mockRes.body.includes(LITERAL_SECRET), false);
    } finally {
      await mockHandle.close();
    }

    // 5) exportContractTests (node-test & vitest): zero literal secrets emitted, resolves via process.env / VIBECODE_VAR_*
    for (const format of ["node-test", "vitest"] as const) {
      const exported = exportContractTests(contractWithSecrets, { format });
      const code = exported.code;
      assert.equal(code.includes(LITERAL_SECRET), false, `${format} export leaked LITERAL_SECRET`);
      assert.equal(code.includes(FINALLY_SECRET), false, `${format} export leaked FINALLY_SECRET`);
      assert.equal(code.includes(RUNTIME_SECRET), false, `${format} export leaked RUNTIME_SECRET`);
      assert.match(code, /process\.env/);
      assert.match(code, /VIBECODE_VAR_/);
      assert.match(code, /closeAllConnections/);
    }
  });
});

// =============================================================================
// 5. diff --with, verify --fs-diff, & ingest --flow Security & Edge Cases
// =============================================================================

test("adversarial 5a: diff --with mutual exclusion, works without last-report.json, rejects symlink & vault & proto, strips holdouts, scrubs secrets, exit codes", async () => {
  await withTempDir("vc-c8-adv-diff-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });

    const baseInv = makeWorkflowInvariant("inv-visible-1", {
      steps: [{ id: "s1", method: "GET", path: "/v1" }]
    });
    const holdoutBefore = makeWorkflowInvariant("inv-holdout-secret", {
      steps: [{ id: "h1", method: "GET", path: "/secret-holdout-before" }]
    }, true);

    const baseContract = makeContractWithInvariants("diff-base", [baseInv, holdoutBefore]);
    writeContract(baseContract, dir);
    // Deliberately NO .vibecode/last-report.json exists!

    const afterSame = makeContractWithInvariants("diff-after-same", [
      baseInv,
      makeWorkflowInvariant("inv-holdout-new", { steps: [{ id: "h2", method: "GET", path: "/secret-holdout-after" }] }, true)
    ]);
    const afterSamePath = path.join(dir, "after-same.json");
    fs.writeFileSync(afterSamePath, JSON.stringify(afterSame, null, 2), "utf8");

    // 1) Works without .vibecode/last-report.json AND strips holdout:true invariants
    const resHoldoutStripped = runCliSync(["diff", "--with", afterSamePath], dir, vaultDir);
    assert.equal(resHoldoutStripped.status, 0, `expected exit 0 when only holdout invariants differ; stderr=${resHoldoutStripped.stderr}`);
    const parsedSame = JSON.parse(resHoldoutStripped.stdout) as Record<string, unknown>;
    assert.equal(parsedSame.changed, false);
    assert.equal(parsedSame.breaking, false);
    assert.equal(resHoldoutStripped.stdout.includes("inv-holdout-secret"), false);
    assert.equal(resHoldoutStripped.stdout.includes("inv-holdout-new"), false);

    // 2) Mutual exclusion: --with + --invariant / --id -> exit 2
    const resMutInv = runCliSync(["diff", "--with", afterSamePath, "--invariant", "inv-visible-1"], dir, vaultDir);
    assert.equal(resMutInv.status, 2);
    const resMutId = runCliSync(["diff", "--with", afterSamePath, "--id", "inv-visible-1"], dir, vaultDir);
    assert.equal(resMutId.status, 2);

    // 3) Rejects __proto__ inside --with JSON
    const protoFile = path.join(dir, "proto.json");
    fs.writeFileSync(protoFile, '{"version":"0.2","name":"x","target":{"domains":["api"],"source":"http://127.0.0.1:1"},"invariants":[],"__proto__":{"polluted":true}}', "utf8");
    const resProto = runCliSync(["diff", "--with", protoFile], dir, vaultDir);
    assert.equal(resProto.status, 2);
    assertObjectPrototypeClean("after diff --with proto");

    // 4) Rejects vault-inside --with path
    const vaultInsidePath = path.join(vaultDir, "holdout-contract.json");
    fs.writeFileSync(vaultInsidePath, JSON.stringify(afterSame), "utf8");
    const resVault = runCliSync(["diff", "--with", vaultInsidePath], dir, vaultDir);
    assert.equal(resVault.status, 2);

    // 5) Rejects symlinked --with and --baseline files and symlinked/junction parent directories (noFollow: true)
    const linkTarget = path.join(dir, "real-target.json");
    fs.writeFileSync(linkTarget, JSON.stringify(afterSame), "utf8");
    const symPath = path.join(dir, "symlink-contract.json");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(linkTarget, symPath, "file");
      symlinkCreated = true;
    } catch {
      // On unprivileged Windows without Developer Mode, file symlinks may return EPERM; junction test below still runs.
    }
    if (symlinkCreated) {
      const resSymWith = runCliSync(["diff", "--with", symPath], dir, vaultDir);
      assert.equal(resSymWith.status, 2, "symlinked --with file must be rejected");
      assert.match(`${resSymWith.stdout}\n${resSymWith.stderr}`, /CONTRACT_INVALID/);
      const resSymBase = runCliSync(["diff", "--baseline", symPath, "--with", afterSamePath], dir, vaultDir);
      assert.equal(resSymBase.status, 2, "symlinked --baseline file must be rejected");
      assert.match(`${resSymBase.stdout}\n${resSymBase.stderr}`, /CONTRACT_INVALID/);
    }

    // Always test symlinked/junction parent directory traversal (works unprivileged on Windows via "junction")
    await withTempDir("vc-c8-ext-dir-", (extDir) => {
      const extContractPath = path.join(extDir, "ext.json");
      fs.writeFileSync(extContractPath, JSON.stringify(afterSame), "utf8");
      const junctionDir = path.join(dir, "ext-link-dir");
      fs.symlinkSync(extDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
      const viaJunction = path.join(junctionDir, "ext.json");

      const resJuncWith = runCliSync(["diff", "--baseline", afterSamePath, "--with", viaJunction], dir, vaultDir);
      assert.equal(resJuncWith.status, 2, `junction/dir-symlink --with must be rejected; stdout=${resJuncWith.stdout} stderr=${resJuncWith.stderr}`);
      assert.match(`${resJuncWith.stdout}\n${resJuncWith.stderr}`, /CONTRACT_INVALID/);

      const resJuncBase = runCliSync(["diff", "--baseline", viaJunction, "--with", afterSamePath], dir, vaultDir);
      assert.equal(resJuncBase.status, 2, `junction/dir-symlink --baseline must be rejected; stdout=${resJuncBase.stdout} stderr=${resJuncBase.stderr}`);
      assert.match(`${resJuncBase.stdout}\n${resJuncBase.stderr}`, /CONTRACT_INVALID/);
    });

    // 6) Non-breaking addition: exit 0 normally, exit 1 under --strict; breaking removal -> exit 1; runtime secret scrubbed
    const SECRET_NAME = "MY_SUPER_SECRET_VALUE_4242";
    const addedContract = makeContractWithInvariants("diff-added", [
      baseInv,
      makeWorkflowInvariant(`inv-added-${SECRET_NAME}`, { steps: [{ id: "s2", method: "GET", path: "/v2" }] })
    ]);
    const addedPath = path.join(dir, "added.json");
    fs.writeFileSync(addedPath, JSON.stringify(addedContract), "utf8");

    const resNonBreaking = runCliSync(["diff", "--with", addedPath, "--var", `TOK=${SECRET_NAME}`], dir, vaultDir);
    assert.equal(resNonBreaking.status, 0);
    assert.equal(resNonBreaking.stdout.includes(SECRET_NAME), false, "diff --with must scrub runtime --var secrets from output");

    const resStrict = runCliSync(["diff", "--with", addedPath, "--strict"], dir, vaultDir);
    assert.equal(resStrict.status, 1, "--strict must exit 1 on non-breaking contract change");

    const removedContract = makeContractWithInvariants("diff-removed", []);
    const removedPath = path.join(dir, "removed.json");
    fs.writeFileSync(removedPath, JSON.stringify(removedContract), "utf8");
    const resBreaking = runCliSync(["diff", "--with", removedPath], dir, vaultDir);
    assert.equal(resBreaking.status, 1, "breaking drift (removed invariant) must exit 1");
  });
});

test("adversarial 5b: verify --fs-diff bypasses stale non-fsDiff replay cache and catches unexpected filesystem side effects", async () => {
  await withTempDir("vc-c8-adv-fsdiff-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });

    // Target script creates an unexpected file 'side-effect.txt' in cwd and prints OK
    const targetScript = path.join(dir, "mutating-cli.mjs");
    fs.writeFileSync(
      targetScript,
      'import fs from "node:fs"; fs.writeFileSync("side-effect.txt", "unexpected"); console.log("OK");\n',
      "utf8"
    );

    const quotedTarget = `"${process.execPath}" "${targetScript}"`;
    const cliContract = makeDefaultContract({
      name: "fsdiff-cache-test",
      domain: "cli",
      source: quotedTarget
    });
    cliContract.invariants = [
      {
        id: "inv-cli-side-effect",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "must not mutate filesystem unexpectedly",
        tags: ["cli"],
        sourceId: "src-1",
        input: { args: [] },
        expected: { exitCode: 0, stdoutContains: ["OK"] },
        tolerance: {}
      }
    ];
    writeContract(cliContract, dir);

    await withVaultEnv(vaultDir, async () => {
      // Step 1: verify with useCache=true and fsDiff=false -> passes and writes replay cache
      const passReport = await verifyContract(cliContract, {
        targetArgv: [process.execPath, targetScript],
        cwd: dir,
        useCache: true,
        strict: true
      });
      assert.equal(passReport.gate.passed, true, `non-fsDiff cached run should pass: ${JSON.stringify(passReport.results[0]?.failures)}`);

      // Step 2: verify with useCache=true AND fsDiff=true -> MUST bypass stale replay cache and catch side-effect.txt!
      const failReport = await verifyContract(cliContract, {
        targetArgv: [process.execPath, targetScript],
        cwd: dir,
        useCache: true,
        fsDiff: true,
        strict: true
      });
      assert.equal(failReport.gate.passed, false, "verify with fsDiff=true must bypass stale replay cache and fail on side-effect.txt");
      assert.ok(
        (failReport.results[0].failures ?? []).some((f) => f.includes("side-effect.txt")),
        `expected side-effect.txt in failures, got ${JSON.stringify(failReport.results[0].failures)}`
      );
    });

    // Step 3: CLI `verify --fs-diff --cache` end-to-end
    const cliRes = runCliSync(["verify", "--target", quotedTarget, "--cache", "--fs-diff"], dir, vaultDir);
    assert.equal(cliRes.status, 1, `CLI verify --fs-diff --cache must exit 1; stdout=${cliRes.stdout}`);
    assert.match(cliRes.stdout, /side-effect\.txt/);
  });
});

test("adversarial 5c: ingest --flow rejects empty arrays, non-objects, and __proto__ payloads; strips literal hmac.secret while preserving vars & secretVar", async () => {
  await withTempDir("vc-c8-adv-ingest-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });

    const writeFlowAndRun = (fileName: string, rawJson: string, extraArgs: string[] = []) => {
      const p = path.join(dir, fileName);
      fs.writeFileSync(p, rawJson, "utf8");
      return runCliSync(["ingest", "--flow", p, ...extraArgs], dir, vaultDir);
    };

    // 1) Rejects empty array, non-objects, and __proto__ payloads
    assert.equal(writeFlowAndRun("empty.json", "[]").status, 2);
    assert.equal(writeFlowAndRun("str.json", '"not-an-object"').status, 2);
    assert.equal(writeFlowAndRun("arr-bad.json", '["bad-element"]').status, 2);
    assert.equal(
      writeFlowAndRun(
        "proto.json",
        '{"id":"wf-p","steps":[{"id":"s1","method":"GET","path":"/ok"}],"__proto__":{"polluted":true}}'
      ).status,
      2
    );
    assertObjectPrototypeClean("after CLI ingest --flow proto");

    // Direct SDK ingest rejection on empty array & __proto__
    await assert.rejects(
      () => ingest({ domain: "api", flow: [] as unknown as NonNullable<Parameters<typeof ingest>[0]>["flow"], offline: true }),
      (e: unknown) => (e as { code?: string })?.code === "CONTRACT_INVALID"
    );
    await assert.rejects(
      () => ingestApi({ flow: JSON.parse('{"steps":[{"id":"s","path":"/a"}],"__proto__":{"pwned":1}}'), offline: true }),
      (e: unknown) => (e as { code?: string })?.code === "CONTRACT_INVALID"
    );
    assertObjectPrototypeClean("after SDK ingestApi proto");

    // 2) Valid flow WITHOUT --source: strips literal hmac.secret, preserves {{vars.*}} and secretVar, skips /health probe
    const LITERAL = "sk_live_INGEST_FLOW_SECRET_7777";
    const flowPayload = [
      {
        id: "wf-ingest-safe",
        callbackServer: true,
        vars: {
          API_TOKEN: "tok_raw_literal_secret_9999",
          TEMPLATE_VAR: "{{vars.RUNTIME_KEY}}"
        },
        steps: [
          {
            id: "step-literal",
            method: "POST",
            path: "/pay",
            hmacSign: { header: "X-Sig", secret: LITERAL, format: "raw" }
          },
          {
            id: "step-template",
            method: "POST",
            path: "/pay2",
            hmacSign: { header: "X-Sig2", secret: "{{vars.SIGNING_KEY}}", format: "github" }
          },
          {
            id: "step-cb",
            callback: {
              method: "POST",
              path: "/hook",
              hmac: { header: "X-Cb-Sig", secretVar: "CB_VAR_NAME", format: "stripe" }
            }
          }
        ]
      }
    ];
    const okRes = writeFlowAndRun("valid-flow.json", JSON.stringify(flowPayload, null, 2), ["--no-default-probes", "--force"]);
    assert.equal(okRes.status, 0, `ingest --flow without --source should succeed; stderr=${okRes.stderr}`);
    assert.equal(okRes.stdout.includes(LITERAL), false, "ingest stdout must not contain literal hmac.secret");

    const saved = readContract(dir);
    assert.equal(saved.invariants.length, 1);
    const input = saved.invariants[0].input as unknown as {
      vars: Record<string, string>;
      steps: Array<{ hmacSign?: { secret?: string }; callback?: { hmac?: { secretVar?: string } } }>;
    };
    assert.equal(input.vars.API_TOKEN, "[REDACTED]");
    assert.equal(input.vars.TEMPLATE_VAR, "{{vars.RUNTIME_KEY}}");
    assert.equal(input.steps[0].hmacSign?.secret, "[REDACTED]");
    assert.equal(input.steps[1].hmacSign?.secret, "{{vars.SIGNING_KEY}}");
    assert.equal(input.steps[2].callback?.hmac?.secretVar, "CB_VAR_NAME");
  });
});

// =============================================================================
// 6. Gate 2 Challenger Regression Tests (test-exporter http_workflow bugs)
// =============================================================================

function runNodeAsync(
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 8000
): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const cleanEnv = { ...env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    timer.unref?.();
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

test("adversarial 6a: exportContractTests must not leak input.vars referenced by hmacSign.secretVar, callback.hmac.secretVar, or {{vars.*}} in hmac.secret", () => {
  const signKeyVal = "leaked-hmac-signing-key-value-98765";
  const cbKeyVal = "leaked-callback-hmac-key-value-54321";
  const tplKeyVal = "leaked-template-hmac-key-value-11223";

  const contract = makeContractWithInvariants("exporter-secretvar-leak", [
    makeWorkflowInvariant("wf-secretvar-leak", {
      vars: {
        MY_SIGNING_KEY: signKeyVal,
        CB_SIGNING_KEY: cbKeyVal,
        ROT_KEY: tplKeyVal,
        PUBLIC_TAG: "safe-public-tag"
      },
      steps: [
        {
          id: "send",
          method: "POST",
          path: "/hook",
          body: { tag: "{{vars.PUBLIC_TAG}}" },
          hmacSign: { header: "X-Sig", secretVar: "MY_SIGNING_KEY" }
        },
        {
          id: "send2",
          method: "POST",
          path: "/hook2",
          body: { ok: true },
          hmacSign: { header: "X-Sig2", secret: "{{vars.ROT_KEY}}" }
        },
        {
          id: "cb",
          callback: {
            method: "POST",
            path: "/cb",
            hmac: { header: "X-Cb-Sig", secretVar: "CB_SIGNING_KEY" }
          }
        }
      ]
    })
  ]);

  for (const format of ["node-test", "vitest"] as const) {
    const exported = exportContractTests(contract, { format });
    assert.equal(exported.code.includes(signKeyVal), false, `${format} leaked MY_SIGNING_KEY value`);
    assert.equal(exported.code.includes(cbKeyVal), false, `${format} leaked CB_SIGNING_KEY value`);
    assert.equal(exported.code.includes(tplKeyVal), false, `${format} leaked ROT_KEY value`);
    assert.equal(exported.code.includes("safe-public-tag"), true, `${format} should retain non-secret vars`);
  }
});

test("adversarial 6b: exportContractTests callback.path with query string matches callback requests without 404/CALLBACK_TIMEOUT", async () => {
  const inv = makeWorkflowInvariant("wf-cb-query-export", {
    steps: [
      {
        id: "trigger",
        method: "POST",
        path: "/trigger",
        body: { cbUrl: "{{callback.cb.url}}" },
        expected: { status: 200 }
      },
      {
        id: "cb",
        callback: { method: "POST", path: "/hook?source=stripe", timeoutMs: 1200 },
        expected: { jsonPaths: [{ path: "$.ok", equals: true }] }
      }
    ]
  });
  const contract = makeContractWithInvariants("exporter-cb-query", [inv]);

  const srv = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { cbUrl: string };
      void rawHttpRequest(parsed.cbUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok: true })
      })
        .then((cbRes) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ cbStatus: cbRes.status }));
        })
        .catch(() => {
          res.writeHead(500);
          res.end();
        });
    });
  });

  try {
    const rtOut = await verifyHttpWorkflow(inv, { target: srv.url });
    assert.equal(rtOut.status, "pass", `Runtime should pass; failures=${JSON.stringify(rtOut.failures)}`);

    await withTempDir("vc-c8-adv-cbq-", async (dir) => {
      const nt = exportContractTests(contract, { format: "node-test", target: srv.url });
      const testFile = path.join(dir, "cbq.test.mjs");
      fs.writeFileSync(testFile, nt.code, "utf8");
      const run = await runNodeAsync(["--test", testFile], { ...process.env, VIBECODE_TARGET: srv.url }, 8000);
      assert.equal(run.signal, null, `node --test timed out: ${run.signal}`);
      assert.equal(run.status, 0, `exported node-test failed:\n${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, /pass 1/i);
    });
  } finally {
    await srv.close();
  }
});

test("adversarial 6c: exportContractTests preserves Authorization Bearer {{vars.*}} template headers in generated tests", async () => {
  const tokenVal = "tok-runtime-bearer-value-4242";
  const inv = makeWorkflowInvariant("wf-bearer-template-export", {
    vars: {
      BEARER_TOKEN: tokenVal
    },
    steps: [
      {
        id: "auth_step",
        method: "GET",
        path: "/me",
        headers: {
          Authorization: "Bearer {{vars.BEARER_TOKEN}}"
        },
        expected: { status: 200 }
      }
    ]
  });
  const contract = makeContractWithInvariants("exporter-bearer-tpl", [inv]);

  const srv = await startHttpServer((req, res) => {
    if (req.url === "/me" && req.headers.authorization === `Bearer ${tokenVal}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });

  try {
    const rtOut = await verifyHttpWorkflow(inv, { target: srv.url, vars: { BEARER_TOKEN: tokenVal } });
    assert.equal(rtOut.status, "pass");

    await withTempDir("vc-c8-adv-bearer-", async (dir) => {
      const nt = exportContractTests(contract, { format: "node-test", target: srv.url });
      assert.equal(nt.code.includes(tokenVal), false, "exported test must not hardcode bearer secret");
      const testFile = path.join(dir, "bearer.test.mjs");
      fs.writeFileSync(testFile, nt.code, "utf8");
      const run = await runNodeAsync(
        ["--test", testFile],
        { ...process.env, VIBECODE_TARGET: srv.url, BEARER_TOKEN: tokenVal },
        8000
      );
      assert.equal(run.signal, null);
      assert.equal(run.status, 0, `exported node-test failed to send Bearer {{vars.BEARER_TOKEN}}:\n${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, /pass 1/i);
    });
  } finally {
    await srv.close();
  }
});
