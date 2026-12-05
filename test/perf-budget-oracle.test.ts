import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { VibecodeError } from "../dist/core/errors.js";
import type {
  Domain,
  HttpResponseObservation,
  Invariant,
  OracleContext,
  OracleInvariantOutcome
} from "../dist/core/types.js";
import {
  DEFAULT_PERF_RUNS,
  DEFAULT_PERF_TIMEOUT_MS,
  DEFAULT_PERF_WARMUP,
  MAX_PERF_BODY_BYTES,
  MAX_PERF_RUNS,
  MAX_PERF_TIMEOUT_MS,
  MAX_PERF_WARMUP,
  computeLatencyPercentiles,
  evaluatePerfBudget,
  verifyInvariant,
  verifyPerfBudget,
  type PerfBudgetSpec,
  type PerfSample
} from "../dist/oracles/perf-budget.js";

function makePerfInvariant(
  input: Record<string, unknown>,
  expected: Record<string, unknown> = {},
  options: { id?: string; domain?: Domain } = {}
): Invariant {
  return {
    id: options.id ?? "inv-perf-budget",
    domain: options.domain ?? "api",
    type: "perf_budget" as Invariant["type"],
    severity: "hard",
    description: "performance budget invariant",
    tags: ["perf"],
    input,
    expected,
    tolerance: {}
  };
}

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string, port: number) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl, port);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

function assertNoSecretsLeaked(
  outcome: OracleInvariantOutcome,
  secrets: readonly string[],
  label: string
): void {
  const serialized = JSON.stringify(outcome);
  for (const secret of secrets) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${label}: secret "${secret}" leaked in outcome:\n${serialized}`
    );
  }
}

function assertPrototypeClean(label: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `polluted (${label})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${label})`);
}

// ---------------------------------------------------------------------------
// 1. Constants & exports
// ---------------------------------------------------------------------------

test("perf-budget exports expected constants and verifyInvariant alias", () => {
  assert.equal(DEFAULT_PERF_RUNS, 5);
  assert.equal(MAX_PERF_RUNS, 30);
  assert.equal(DEFAULT_PERF_WARMUP, 1);
  assert.equal(MAX_PERF_WARMUP, 5);
  assert.equal(DEFAULT_PERF_TIMEOUT_MS, 10_000);
  assert.equal(MAX_PERF_TIMEOUT_MS, 60_000);
  assert.equal(MAX_PERF_BODY_BYTES, 10 * 1024 * 1024);
  assert.equal(verifyInvariant, verifyPerfBudget);
});

// ---------------------------------------------------------------------------
// 2. computeLatencyPercentiles
// ---------------------------------------------------------------------------

test("computeLatencyPercentiles handles empty and invalid inputs cleanly", () => {
  assert.deepEqual(computeLatencyPercentiles([]), {
    count: 0,
    minMs: 0,
    meanMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0
  });

  assert.deepEqual(computeLatencyPercentiles([Number.NaN, -5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]), {
    count: 0,
    minMs: 0,
    meanMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0
  });

  assert.deepEqual(computeLatencyPercentiles([0, 0, 0]), {
    count: 3,
    minMs: 0,
    meanMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0
  });
});

test("computeLatencyPercentiles computes exact nearest-rank percentiles and rounds to 2 decimals", () => {
  const unsorted = [50, 10, 40, 20, 30];
  const res5 = computeLatencyPercentiles(unsorted);
  assert.deepEqual(unsorted, [50, 10, 40, 20, 30], "must not mutate caller array");
  assert.deepEqual(res5, {
    count: 5,
    minMs: 10,
    meanMs: 30,
    p50Ms: 30,
    p95Ms: 50,
    p99Ms: 50,
    maxMs: 50
  });

  const twenty = Array.from({ length: 20 }, (_, i) => 20 - i);
  const res20 = computeLatencyPercentiles(twenty);
  assert.deepEqual(res20, {
    count: 20,
    minMs: 1,
    meanMs: 10.5,
    p50Ms: 10,
    p95Ms: 19,
    p99Ms: 20,
    maxMs: 20
  });

  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  const res100 = computeLatencyPercentiles(hundred);
  assert.deepEqual(res100, {
    count: 100,
    minMs: 1,
    meanMs: 50.5,
    p50Ms: 50,
    p95Ms: 95,
    p99Ms: 99,
    maxMs: 100
  });

  const mixed = [1.236, Number.NaN, -2, 2.344, 3.456];
  const resMixed = computeLatencyPercentiles(mixed);
  assert.deepEqual(resMixed, {
    count: 3,
    minMs: 1.24,
    meanMs: 2.35,
    p50Ms: 2.34,
    p95Ms: 3.46,
    p99Ms: 3.46,
    maxMs: 3.46
  });
});

// ---------------------------------------------------------------------------
// 3. evaluatePerfBudget
// ---------------------------------------------------------------------------

test("evaluatePerfBudget fails closed on empty samples", () => {
  const ev = evaluatePerfBudget([], { maxP95Ms: 100 });
  assert.equal(ev.passed, false);
  assert.equal(ev.sampleCount, 0);
  assert.equal(ev.errorCount, 0);
  assert.equal(ev.errorRate, 0);
  assert.ok(ev.failures.length > 0);
});

test("evaluatePerfBudget checks latency, payload bytes, errorRate, status, and exitCode", () => {
  const samples: PerfSample[] = [
    { run: 1, durationMs: 10, bytes: 100, ok: true, status: 200 },
    { run: 2, durationMs: 20, bytes: 200, ok: true, status: 200 },
    { run: 3, durationMs: 30, bytes: 300, ok: true, status: 200 },
    { run: 4, durationMs: 40, bytes: 400, ok: true, status: 200 },
    { run: 5, durationMs: 50, bytes: 500, ok: true, status: 200 }
  ];

  const passEv = evaluatePerfBudget(samples, {
    maxP50Ms: 30,
    maxP95Ms: 50,
    maxP99Ms: 50,
    maxMeanMs: 30,
    maxDurationMs: 50,
    minBytes: 100,
    maxBytes: 500,
    maxErrorRate: 0,
    status: 200
  });
  assert.equal(passEv.passed, true);
  assert.deepEqual(passEv.failures, []);
  assert.deepEqual(passEv.bytes, { minBytes: 100, meanBytes: 300, maxBytes: 500 });
  assert.equal(passEv.sampleCount, 5);
  assert.equal(passEv.errorCount, 0);
  assert.equal(passEv.errorRate, 0);

  const failEv = evaluatePerfBudget(samples, {
    maxP50Ms: 25,
    maxP95Ms: 45,
    maxP99Ms: 45,
    maxMeanMs: 25,
    maxDurationMs: 45,
    minBytes: 150,
    maxBytes: 450
  });
  assert.equal(failEv.passed, false);
  assert.equal(failEv.failures.length, 7);
  assert.ok(failEv.failures.some((f) => f.includes("p50")));
  assert.ok(failEv.failures.some((f) => f.includes("p95")));
  assert.ok(failEv.failures.some((f) => f.includes("p99")));
  assert.ok(failEv.failures.some((f) => f.includes("mean")));
  assert.ok(failEv.failures.some((f) => f.includes("maxDuration")));
  assert.ok(failEv.failures.some((f) => f.includes("maxBytes")));
  assert.ok(failEv.failures.some((f) => f.includes("minBytes")));

  // Error rate budget: 1 of 5 failed = 0.2
  const withOneErr: PerfSample[] = [
    ...samples.slice(0, 4),
    { run: 5, durationMs: 50, bytes: 0, ok: false, status: 500, error: "500" }
  ];
  assert.equal(evaluatePerfBudget(withOneErr, {}).passed, false);
  assert.equal(evaluatePerfBudget(withOneErr, { maxErrorRate: 0.2 }).passed, true);
  assert.equal(evaluatePerfBudget(withOneErr, { maxErrorRate: 0.19 }).passed, false);

  // Direct status / exitCode mismatches even when sample.ok is true
  const statusMismatch = evaluatePerfBudget(
    [{ run: 1, durationMs: 5, bytes: 10, ok: true, status: 404 }],
    { status: [200, 201] }
  );
  assert.equal(statusMismatch.passed, false);
  assert.equal(statusMismatch.errorCount, 1);

  const exitMismatch = evaluatePerfBudget(
    [{ run: 1, durationMs: 5, bytes: 10, ok: true, exitCode: 2 }],
    { exitCode: 0 }
  );
  assert.equal(exitMismatch.passed, false);
  assert.equal(exitMismatch.errorCount, 1);
});

test("evaluatePerfBudget fails closed on non-finite thresholds, contradictory byte ranges, and all-invalid metrics", () => {
  const sample: PerfSample[] = [{ run: 1, durationMs: 10, bytes: 50, ok: true }];
  assert.equal(evaluatePerfBudget(sample, { maxP95Ms: Number.NaN }).passed, false);
  assert.equal(evaluatePerfBudget(sample, { maxBytes: -1 }).passed, false);
  assert.equal(evaluatePerfBudget(sample, { maxErrorRate: 1.5 }).passed, false);
  assert.equal(evaluatePerfBudget(sample, { maxErrorRate: -0.1 }).passed, false);
  assert.equal(evaluatePerfBudget(sample, { minBytes: 100, maxBytes: 50 }).passed, false);

  const invalidMetrics: PerfSample[] = [{ run: 1, durationMs: Number.NaN, bytes: Number.NaN, ok: true }];
  const ev = evaluatePerfBudget(invalidMetrics, { maxP95Ms: 100, maxBytes: 100 } as PerfBudgetSpec);
  assert.equal(ev.passed, false);
  assert.equal(ev.failures.length, 2);
});

// ---------------------------------------------------------------------------
// 4. HTTP mode end-to-end tests
// ---------------------------------------------------------------------------

test("verifyPerfBudget HTTP mode passes fast endpoint and excludes warmup runs from latency stats", async () => {
  let hitCount = 0;
  await withHttpServer(async (_req, res) => {
    hitCount++;
    // Make warmup run #1 deliberately slow (65ms) while measured runs are fast (~0ms)
    if (hitCount === 1) {
      await new Promise((r) => setTimeout(r, 65));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, msg: "fast" }));
  }, async (baseUrl) => {
    const inv = makePerfInvariant(
      { path: "/health", runs: 4, warmupRuns: 1 },
      { maxP95Ms: 500, maxDurationMs: 500, minBytes: 10, maxBytes: 128 }
    );
    const outcome = await verifyPerfBudget(inv, { target: baseUrl });
    assert.equal(outcome.status, "pass", JSON.stringify(outcome));
    assert.equal(outcome.score, 1);
    assert.deepEqual(outcome.failures, []);
    assert.equal(outcome.diff, undefined);
    assert.equal(hitCount, 5, "1 warmup + 4 measured runs");

    const m = outcome.metrics as Record<string, unknown>;
    assert.equal(m.kind, "http");
    assert.equal(m.runs, 4);
    assert.equal(m.warmupRuns, 1);
    assert.equal(m.errorCount, 0);
    assert.equal(m.errorRate, 0);
    const latency = m.latency as { count: number; maxMs: number; p95Ms: number };
    assert.equal(latency.count, 4);
    assert.ok(latency.maxMs < 55, `warmup latency must be excluded from stats (got maxMs=${latency.maxMs})`);
  });
});

test("verifyPerfBudget HTTP mode catches slow endpoint with PERFORMANCE_REGRESSION diff", async () => {
  await withHttpServer(async (_req, res) => {
    await new Promise((r) => setTimeout(r, 45));
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("slow-ok");
  }, async (baseUrl) => {
    const inv = makePerfInvariant(
      { path: "/slow", runs: 3, warmupRuns: 0 },
      { maxP95Ms: 20, maxMeanMs: 20 }
    );
    const outcome = await verifyPerfBudget(inv, { target: baseUrl });
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.score, 0);
    assert.ok((outcome.failures?.length ?? 0) >= 2);
    assert.equal(outcome.diff?.code, "PERFORMANCE_REGRESSION");
    assert.ok(outcome.diff?.actual && typeof outcome.diff.actual === "object");
    assert.ok(outcome.diff?.budget && typeof outcome.diff.budget === "object");
    const budget = outcome.diff?.budget as Record<string, unknown>;
    assert.equal(budget.maxP95Ms, 20);
    assert.equal(budget.maxMeanMs, 20);
  });
});

test("verifyPerfBudget HTTP mode counts exact UTF-8 bytes and catches payload bloat and underflow", async () => {
  // 10 rocket emojis = 20 UTF-16 code units, but 40 exact UTF-8 bytes!
  const emojiPayload = "🚀".repeat(10);
  await withHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(emojiPayload);
  }, async (baseUrl) => {
    const overMax = await verifyPerfBudget(
      makePerfInvariant({ path: "/utf8", runs: 2, warmupRuns: 0 }, { maxBytes: 30 }),
      { target: baseUrl }
    );
    assert.equal(overMax.status, "fail");
    assert.equal(overMax.diff?.code, "PERFORMANCE_REGRESSION");
    const bytes = (overMax.metrics as Record<string, unknown>).bytes as { minBytes: number; meanBytes: number; maxBytes: number };
    assert.deepEqual(bytes, { minBytes: 40, meanBytes: 40, maxBytes: 40 });

    const exactFit = await verifyPerfBudget(
      makePerfInvariant({ path: "/utf8", runs: 2, warmupRuns: 0 }, { minBytes: 40, maxBytes: 40 }),
      { target: baseUrl }
    );
    assert.equal(exactFit.status, "pass");

    const underMin = await verifyPerfBudget(
      makePerfInvariant({ path: "/utf8", runs: 2, warmupRuns: 0 }, { minBytes: 50 }),
      { target: baseUrl }
    );
    assert.equal(underMin.status, "fail");
    assert.equal(underMin.diff?.code, "PERFORMANCE_REGRESSION");
  });
});

test("verifyPerfBudget HTTP mode aborts streaming responses exceeding MAX_PERF_BODY_BYTES cap", async () => {
  const chunk = Buffer.alloc(256 * 1024, 0x61); // 256 KiB
  let chunksWritten = 0;
  await withHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    // Stream up to 12 MiB (48 * 256 KiB); client should cancel shortly after 10 MiB.
    let sent = 0;
    const pump = (): void => {
      while (sent < 48 && !res.destroyed) {
        sent++;
        chunksWritten++;
        if (!res.write(chunk)) {
          res.once("drain", pump);
          return;
        }
      }
      if (!res.destroyed) res.end();
    };
    pump();
  }, async (baseUrl) => {
    const inv = makePerfInvariant({ path: "/huge", runs: 1, warmupRuns: 0 }, {});
    const outcome = await verifyPerfBudget(inv, { target: baseUrl });
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.diff?.code, "PERFORMANCE_REGRESSION");
    const m = outcome.metrics as Record<string, unknown>;
    assert.equal(m.errorCount, 1);
    const bytes = m.bytes as { maxBytes: number };
    assert.equal(bytes.maxBytes, MAX_PERF_BODY_BYTES + 1);
    const sampleErrors = outcome.diff?.sampleErrors as string[];
    assert.ok(sampleErrors.some((e) => e.includes("MAX_PERF_BODY_BYTES")));
    assert.ok(chunksWritten > 0);
  });
});

test("verifyPerfBudget HTTP mode supports POST JSON body, query, merged filtered headers, vars, and status", async () => {
  let received: {
    method?: string;
    url?: string;
    headers?: http.IncomingHttpHeaders;
    body?: string;
  } = {};

  await withHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    received = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8")
    };
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ created: true }));
  }, async (baseUrl) => {
    const inv = makePerfInvariant(
      {
        method: "post",
        path: "/tenants/{{vars.tenant}}/items",
        query: { region: "{{vars.region}}", limit: 10 },
        headers: {
          "X-Api-Key": "{{vars.apiKey}}",
          "X-Custom": "from-input",
          "X-Stripped": "[REDACTED]"
        },
        vars: { tenant: "default-tenant", region: "us-east" },
        body: { owner: "{{vars.tenant}}", nested: { key: "{{vars.apiKey}}" } },
        runs: 2,
        warmupRuns: 0
      },
      { status: 201, maxP95Ms: 500, maxBytes: 128 }
    );
    const ctx: OracleContext = {
      target: baseUrl,
      vars: { tenant: "acme", apiKey: "val_runtime_secret_9876" },
      headers: { "x-custom": "from-ctx" }
    };
    const outcome = await verifyPerfBudget(inv, ctx);
    assert.equal(outcome.status, "pass", JSON.stringify(outcome));
    assert.equal(received.method, "POST");
    assert.equal(received.url, "/tenants/acme/items?region=us-east&limit=10");
    assert.equal(received.headers?.["x-api-key"], "val_runtime_secret_9876");
    assert.equal(received.headers?.["x-custom"], "from-ctx");
    assert.equal(received.headers?.["x-stripped"], undefined, "[REDACTED] placeholder must be filtered");
    assert.equal(received.headers?.["content-type"], "application/json");
    assert.deepEqual(JSON.parse(received.body || "{}"), {
      owner: "acme",
      nested: { key: "val_runtime_secret_9876" }
    });
    assertNoSecretsLeaked(outcome, ["val_runtime_secret_9876"], "POST with vars");
  });
});

test("verifyPerfBudget HTTP mode handles request timeouts cleanly without leaked timers", async () => {
  await withHttpServer((_req, res) => {
    const t = setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200);
        res.end("too-late");
      }
    }, 2000);
    t.unref();
    res.on("close", () => clearTimeout(t));
  }, async (baseUrl) => {
    const inv = makePerfInvariant(
      { path: "/stall", runs: 1, warmupRuns: 0, timeoutMs: 120 },
      { maxErrorRate: 0 }
    );
    const outcome = await verifyPerfBudget(inv, { target: baseUrl });
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.diff?.code, "PERFORMANCE_REGRESSION");
    const m = outcome.metrics as Record<string, unknown>;
    assert.equal(m.errorCount, 1);
    assert.equal(m.errorRate, 1);
    const sampleErrors = outcome.diff?.sampleErrors as string[];
    assert.ok(sampleErrors.some((e) => e.includes("timed out")));
  });
});

test("verifyPerfBudget clamps runs, warmupRuns, and timeoutMs and supports deps.fetchWithTimeout", async () => {
  let calls = 0;
  let observedTimeout = 0;
  const mockFetch = async (
    _url: string,
    opts?: { timeoutMs?: number }
  ): Promise<HttpResponseObservation> => {
    calls++;
    observedTimeout = opts?.timeoutMs ?? 0;
    return { status: 200, headers: {}, text: "ok", json: null };
  };

  // Excessively large runs/warmup/timeout must be clamped
  const resMax = await verifyPerfBudget(
    makePerfInvariant({ path: "/", runs: 9999, warmupRuns: 99, timeoutMs: 999_999 }, { maxBytes: 16 }),
    { target: "http://127.0.0.1:8080" },
    { fetchWithTimeout: mockFetch }
  );
  assert.equal(resMax.status, "pass");
  assert.equal(calls, MAX_PERF_RUNS + MAX_PERF_WARMUP);
  assert.equal(observedTimeout, MAX_PERF_TIMEOUT_MS);
  assert.equal((resMax.metrics as Record<string, unknown>).runs, MAX_PERF_RUNS);
  assert.equal((resMax.metrics as Record<string, unknown>).warmupRuns, MAX_PERF_WARMUP);

  // Zero/negative runs and tiny timeout must clamp to safe minimums
  calls = 0;
  const resMin = await verifyPerfBudget(
    makePerfInvariant({ path: "/", runs: 0, warmupRuns: -3, timeoutMs: 1 }, { maxBytes: 16 }),
    { target: "http://127.0.0.1:8080" },
    { fetchWithTimeout: mockFetch }
  );
  assert.equal(resMin.status, "pass");
  assert.equal(calls, 1);
  assert.equal(observedTimeout, 100);
  assert.equal((resMin.metrics as Record<string, unknown>).runs, 1);
  assert.equal((resMin.metrics as Record<string, unknown>).warmupRuns, 0);
});

// ---------------------------------------------------------------------------
// 5. CLI mode end-to-end tests
// ---------------------------------------------------------------------------

test("verifyPerfBudget CLI mode auto-infers command kind, measures stdout+stderr bytes, and cleans temp sandbox", async () => {
  const workspaceTmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-cli-ws-"));
  try {
    // Auto-inferred via args present & path absent (even when domain is "api")
    const inv = makePerfInvariant(
      {
        args: [
          "-e",
          "const fs=require('node:fs'); fs.writeFileSync('scratch.txt','temp'); process.stdout.write('hello'); process.stderr.write('🚀');"
        ],
        runs: 2,
        warmupRuns: 1
      },
      { maxP95Ms: 5000, minBytes: 9, maxBytes: 9 }
    );
    const outcome = await verifyPerfBudget(inv, {
      target: process.execPath,
      cwd: workspaceTmp
    });
    assert.equal(outcome.status, "pass", JSON.stringify(outcome));
    const m = outcome.metrics as Record<string, unknown>;
    assert.equal(m.kind, "command");
    assert.equal(m.runs, 2);
    assert.equal(m.warmupRuns, 1);
    assert.equal(m.errorCount, 0);
    // "hello" (5 bytes) + "🚀" (4 UTF-8 bytes) = 9 bytes
    assert.deepEqual(m.bytes, { minBytes: 9, meanBytes: 9, maxBytes: 9 });
    // Verify workspace cwd was NOT polluted by scratch.txt
    assert.equal(fs.existsSync(path.join(workspaceTmp, "scratch.txt")), false);
  } finally {
    fs.rmSync(workspaceTmp, { recursive: true, force: true });
  }
});

test("verifyPerfBudget CLI mode catches slow startup, payload bloat, non-zero exitCode, and timeout", async () => {
  // Slow CLI fails maxP95Ms
  const slowOutcome = await verifyPerfBudget(
    makePerfInvariant(
      {
        args: ["-e", "setTimeout(() => process.stdout.write('done'), 60)"],
        runs: 2,
        warmupRuns: 0
      },
      { maxP95Ms: 20 },
      { domain: "cli" }
    ),
    { target: `"${process.execPath}"` }
  );
  assert.equal(slowOutcome.status, "fail");
  assert.equal(slowOutcome.diff?.code, "PERFORMANCE_REGRESSION");
  assert.equal((slowOutcome.metrics as Record<string, unknown>).errorCount, 0);
  assert.ok(slowOutcome.failures?.some((f) => f.includes("p95 latency")), JSON.stringify(slowOutcome));

  // Payload bloat fails maxBytes
  const bloatOutcome = await verifyPerfBudget(
    makePerfInvariant(
      {
        args: ["-e", "process.stdout.write('x'.repeat(200))"],
        runs: 2,
        warmupRuns: 0
      },
      { maxBytes: 64 },
      { domain: "cli" }
    ),
    { target: process.execPath }
  );
  assert.equal(bloatOutcome.status, "fail");
  assert.equal(bloatOutcome.diff?.code, "PERFORMANCE_REGRESSION");
  assert.equal((bloatOutcome.metrics as Record<string, unknown>).errorCount, 0);
  assert.ok(bloatOutcome.failures?.some((f) => f.includes("payload maxBytes 200 > maxBytes 64")), JSON.stringify(bloatOutcome));

  // Non-zero exit code fails default [0], passes explicit exitCode: 2
  const exitFail = await verifyPerfBudget(
    makePerfInvariant(
      { args: ["-e", "process.exit(2)"], runs: 1, warmupRuns: 0 },
      {},
      { domain: "cli" }
    ),
    { target: process.execPath }
  );
  assert.equal(exitFail.status, "fail");
  assert.equal((exitFail.metrics as Record<string, unknown>).errorCount, 1);
  assert.ok(
    (exitFail.diff?.sampleErrors as string[])?.some((e) => e.includes("exitCode expected [0], got 2")),
    JSON.stringify(exitFail)
  );

  const exitPass = await verifyPerfBudget(
    makePerfInvariant(
      { args: ["-e", "process.exit(2)"], runs: 1, warmupRuns: 0 },
      { exitCode: [0, 2] },
      { domain: "cli" }
    ),
    { target: process.execPath }
  );
  assert.equal(exitPass.status, "pass", JSON.stringify(exitPass));

  // Timeout kills stalled CLI process
  const timeoutOutcome = await verifyPerfBudget(
    makePerfInvariant(
      {
        args: ["-e", "setTimeout(() => {}, 10000)"],
        runs: 1,
        warmupRuns: 0,
        timeoutMs: 150
      },
      {},
      { domain: "cli" }
    ),
    { target: process.execPath }
  );
  assert.equal(timeoutOutcome.status, "fail");
  const sampleErrors = timeoutOutcome.diff?.sampleErrors as string[];
  assert.ok(sampleErrors.some((e) => e.includes("timed out")), JSON.stringify(timeoutOutcome));
});

// ---------------------------------------------------------------------------
// 6. Security: TARGET_MISSING, protocol checks, prototype safety, redaction
// ---------------------------------------------------------------------------

test("verifyPerfBudget throws TARGET_MISSING when ctx.target is empty in both HTTP and CLI modes", async () => {
  await assert.rejects(
    () => verifyPerfBudget(makePerfInvariant({ path: "/" }), { target: "" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );
  await assert.rejects(
    () => verifyPerfBudget(makePerfInvariant({ args: ["-v"] }, {}, { domain: "cli" }), { target: "   " }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );
});

test("verifyPerfBudget rejects non-http(s) URL protocols cleanly without making requests", async () => {
  let fetchCalled = false;
  const mockFetch = async (): Promise<HttpResponseObservation> => {
    fetchCalled = true;
    return { status: 200, headers: {}, text: "ok", json: null };
  };

  const badTargets = [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/plain;base64,SGVsbG8=",
    "ftp://example.com/file"
  ];
  for (const target of badTargets) {
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }),
      { target },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `expected reject for target ${target}`);
    assert.equal(out.score, 0);
    assert.ok(out.failures?.some((f) => /protocol|invalid HTTP URL/i.test(f)), JSON.stringify(out));
  }

  const badPaths = [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "ftp://example.com/x"
  ];
  for (const p of badPaths) {
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: p, runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `expected reject for path ${p}`);
    assert.equal(out.score, 0);
    assert.ok(out.failures?.some((f) => /protocol|invalid HTTP URL/i.test(f)), JSON.stringify(out));
  }

  assert.equal(fetchCalled, false, "blocked protocols must never trigger fetch");
});

test("verifyPerfBudget blocks prototype keys in vars templates and input maps", async () => {
  for (const expr of ["{{vars.__proto__}}", "{{vars.constructor}}", "{{vars.prototype}}", "{{vars.__proto__.polluted}}"]) {
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: `/items/${expr}`, runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080" }
    );
    assert.equal(out.status, "fail");
    assert.ok(out.failures?.some((f) => f.includes("blocked prototype key")), JSON.stringify(out));
  }

  const hostileInput = JSON.parse(
    '{"path":"/ok","runs":1,"warmupRuns":0,"vars":{"__proto__":{"polluted":"yes"},"ok":"1"},"headers":{"__proto__":"bad","X-Ok":"1"},"query":{"__proto__":"bad","a":"1"},"body":{"__proto__":{"polluted":"yes"},"safe":"{{vars.ok}}"}}'
  ) as Record<string, unknown>;
  const out = await verifyPerfBudget(
    makePerfInvariant(hostileInput),
    { target: "http://127.0.0.1:8080" },
    {
      fetchWithTimeout: async () => ({ status: 200, headers: {}, text: "ok", json: null })
    }
  );
  assert.equal(out.status, "pass", JSON.stringify(out));
  assertPrototypeClean("perf-budget hostile JSON input");
});

test("verifyPerfBudget rejects invalid HTTP methods and CRLF header injection cleanly", async () => {
  const badMethod = await verifyPerfBudget(
    makePerfInvariant({ method: "GET\r\nX-Inject: 1", path: "/", runs: 1, warmupRuns: 0 }),
    { target: "http://127.0.0.1:8080" }
  );
  assert.equal(badMethod.status, "fail");
  assert.ok(badMethod.failures?.some((f) => f.includes("invalid HTTP method")));

  const badHeader = await verifyPerfBudget(
    makePerfInvariant({ path: "/", headers: { "X-Test": "ok\r\nInjected: yes" }, runs: 1, warmupRuns: 0 }),
    { target: "http://127.0.0.1:8080" }
  );
  assert.equal(badHeader.status, "fail");
  assert.ok(badHeader.failures?.some((f) => f.includes("control characters")));

  const badKind = await verifyPerfBudget(
    makePerfInvariant({ kind: "grpc", path: "/" }),
    { target: "http://127.0.0.1:8080" }
  );
  assert.equal(badKind.status, "fail");
  assert.ok(badKind.failures?.some((f) => f.includes("invalid perf_budget input.kind")));
});

test("verifyPerfBudget redacts runtime vars, URL creds, auth headers, and vault paths from all outputs", async () => {
  const vaultDir = path.join(os.tmpdir(), "perf-secret-vault-9942");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;

  const runtimeSecret = "runtime_secret_value_7744";
  const urlPass = "url_pass_secret_3311";
  const queryTok = "query_tok_secret_5522";
  const hdrSecret = "header_bearer_secret_6633";

  try {
    // Scenario A: fetch throws an error echoing every secret + vault path
    const errOutcome = await verifyPerfBudget(
      makePerfInvariant(
        {
          path: "/search/{{vars.sec}}?token={{vars.qtok}}",
          headers: { Authorization: `Bearer ${hdrSecret}` },
          runs: 1,
          warmupRuns: 0
        },
        { maxP95Ms: 100 }
      ),
      {
        target: `http://admin:${urlPass}@127.0.0.1:19999`,
        vars: { sec: runtimeSecret, qtok: queryTok },
        headers: { "X-Auth-Token": hdrSecret }
      },
      {
        fetchWithTimeout: async (url) => {
          throw new Error(
            `boom url=${url} auth=Bearer ${hdrSecret} vault=${vaultDir}/holdouts.json encoded=${encodeURIComponent(runtimeSecret)}`
          );
        }
      }
    );
    assert.equal(errOutcome.status, "fail");
    assertNoSecretsLeaked(
      errOutcome,
      [runtimeSecret, encodeURIComponent(runtimeSecret), urlPass, queryTok, hdrSecret, vaultDir],
      "fetch error redaction"
    );

    // Scenario B: passing run still scrubs URL creds, runtime vars, and query tokens from metrics.url
    const passOutcome = await verifyPerfBudget(
      makePerfInvariant(
        {
          path: "/items/{{vars.sec}}",
          query: { access_token: "{{vars.qtok}}" },
          runs: 1,
          warmupRuns: 0
        },
        { maxP95Ms: 500 }
      ),
      {
        target: `http://admin:${urlPass}@127.0.0.1:19999`,
        vars: { sec: runtimeSecret, qtok: queryTok },
        headers: { Authorization: `Bearer ${hdrSecret}` }
      },
      {
        fetchWithTimeout: async () => ({ status: 200, headers: {}, text: "ok", json: null })
      }
    );
    assert.equal(passOutcome.status, "pass");
    assertNoSecretsLeaked(
      passOutcome,
      [runtimeSecret, urlPass, queryTok, hdrSecret, vaultDir],
      "passing metrics redaction"
    );
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
  }
});

test("verifyPerfBudget HTTP mode handles 204 No Content, explicit non-2xx status, and partial errorRate budgets", async () => {
  let reqNum = 0;
  await withHttpServer((req, res) => {
    if (req.url === "/no-content") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/not-found") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("missing");
      return;
    }
    reqNum++;
    if (reqNum === 2) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("transient-err");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  }, async (baseUrl) => {
    const noContent = await verifyPerfBudget(
      makePerfInvariant({ path: "/no-content", runs: 2, warmupRuns: 0 }, { maxBytes: 0 }),
      { target: baseUrl }
    );
    assert.equal(noContent.status, "pass", JSON.stringify(noContent));
    assert.deepEqual((noContent.metrics as Record<string, unknown>).bytes, {
      minBytes: 0,
      meanBytes: 0,
      maxBytes: 0
    });

    const explicit404 = await verifyPerfBudget(
      makePerfInvariant({ path: "/not-found", runs: 2, warmupRuns: 0 }, { status: 404, minBytes: 7, maxBytes: 7 }),
      { target: baseUrl }
    );
    assert.equal(explicit404.status, "pass", JSON.stringify(explicit404));

    // 1 of 4 fails -> errorRate = 0.25 -> passes maxErrorRate: 0.25
    reqNum = 0;
    const partialPass = await verifyPerfBudget(
      makePerfInvariant({ path: "/flaky", runs: 4, warmupRuns: 0 }, { maxErrorRate: 0.25 }),
      { target: baseUrl }
    );
    assert.equal(partialPass.status, "pass", JSON.stringify(partialPass));
    assert.equal((partialPass.metrics as Record<string, unknown>).errorCount, 1);
    assert.equal((partialPass.metrics as Record<string, unknown>).errorRate, 0.25);

    // Same 1 of 4 fails -> fails default maxErrorRate: 0
    reqNum = 0;
    const partialFail = await verifyPerfBudget(
      makePerfInvariant({ path: "/flaky", runs: 4, warmupRuns: 0 }, {}),
      { target: baseUrl }
    );
    assert.equal(partialFail.status, "fail");
    assert.equal(partialFail.diff?.code, "PERFORMANCE_REGRESSION");
    assert.equal((partialFail.metrics as Record<string, unknown>).errorCount, 1);
  });
});

test("verifyPerfBudget CLI mode interpolates vars in args/env/stdin, resolves relative script, and redacts secrets", async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-cli-vars-"));
  const scriptPath = path.join(wsDir, "echo-cli.cjs");
  fs.writeFileSync(
    scriptPath,
    [
      "const chunks = [];",
      "process.stdin.on('data', (c) => chunks.push(c));",
      "process.stdin.on('end', () => {",
      "  const stdinText = Buffer.concat(chunks).toString('utf8');",
      "  const ok = process.argv[2] === 'arg_val_4411' && process.env.MY_SECRET === 'env_val_5522' && stdinText === 'in_val_6633';",
      "  process.stdout.write(ok ? 'MATCH' : 'MISMATCH');",
      "  process.exit(ok ? 0 : 3);",
      "});"
    ].join("\n"),
    "utf8"
  );

  try {
    const vars = {
      argSec: "arg_val_4411",
      envSec: "env_val_5522",
      inSec: "in_val_6633"
    };
    const passOut = await verifyPerfBudget(
      makePerfInvariant(
        {
          args: ["{{vars.argSec}}"],
          env: { MY_SECRET: "{{vars.envSec}}" },
          stdin: "{{vars.inSec}}",
          runs: 2,
          warmupRuns: 0
        },
        { minBytes: 5, maxBytes: 5, maxP95Ms: 5000 },
        { domain: "cli" }
      ),
      {
        target: `"${process.execPath}" ./echo-cli.cjs`,
        cwd: wsDir,
        vars
      }
    );
    assert.equal(passOut.status, "pass", JSON.stringify(passOut));
    assertNoSecretsLeaked(passOut, Object.values(vars), "CLI vars pass");

    // Unresolved var in CLI args fails cleanly without spawning or leaking secrets
    const unresolvedOut = await verifyPerfBudget(
      makePerfInvariant(
        { args: ["{{vars.argSec}}", "{{vars.missingVar}}"], runs: 1, warmupRuns: 0 },
        {},
        { domain: "cli" }
      ),
      { target: process.execPath, vars }
    );
    assert.equal(unresolvedOut.status, "fail");
    assert.ok(unresolvedOut.failures?.some((f) => f.includes("unresolved template expression")));
    assertNoSecretsLeaked(unresolvedOut, Object.values(vars), "CLI unresolved var");
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("perf_budget P0 regression: bare Node subprocess does not exit early before HTTP timeout fires", async () => {
  const modUrl = pathToFileURL(path.resolve(process.cwd(), "dist", "oracles", "perf-budget.js")).href;
  const script = `
    import { verifyPerfBudget } from ${JSON.stringify(modUrl)};
    globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("aborted by timeout");
        err.name = "AbortError";
        reject(err);
      });
    });
    const startedAt = Date.now();
    const out = await verifyPerfBudget(
      {
        id: "inv-timer-ref",
        domain: "api",
        type: "perf_budget",
        severity: "hard",
        description: "timeout test",
        tags: [],
        input: { path: "/slow", runs: 1, warmupRuns: 0, timeoutMs: 120 },
        expected: { maxDurationMs: 5000 },
        tolerance: {}
      },
      { target: "http://127.0.0.1:8080" }
    );
    console.log(JSON.stringify({ status: out.status, failures: out.failures, diff: out.diff, elapsedMs: Date.now() - startedAt }));
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 10_000
  });
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length > 0, `subprocess exited early before timeout resolved: stdout=${JSON.stringify(res.stdout)}`);
  const parsed = JSON.parse(lines[lines.length - 1]) as {
    status: string;
    failures: string[];
    diff?: { sampleErrors?: string[] };
    elapsedMs: number;
  };
  assert.equal(parsed.status, "fail");
  assert.ok(parsed.elapsedMs >= 90, `expected timeout wait >= 90ms, got ${parsed.elapsedMs}ms`);
  assert.ok(
    (parsed.diff?.sampleErrors ?? []).some((f) => /timed out after 120ms/i.test(f)),
    JSON.stringify(parsed)
  );
});

test("perf_budget emits deterministic O(1)-memory candidateOutputHash for non-empty HTTP and CLI outputs", async () => {
  await withHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.url === "/a" ? "ALPHA_PAYLOAD" : "BETA_PAYLOAD");
  }, async (baseUrl) => {
    const outA1 = await verifyPerfBudget(
      makePerfInvariant({ path: "/a", runs: 2, warmupRuns: 0 }, { maxP95Ms: 5000 }),
      { target: baseUrl }
    );
    const outA2 = await verifyPerfBudget(
      makePerfInvariant({ path: "/a", runs: 2, warmupRuns: 0 }, { maxP95Ms: 5000 }),
      { target: baseUrl }
    );
    const outB = await verifyPerfBudget(
      makePerfInvariant({ path: "/b", runs: 2, warmupRuns: 0 }, { maxP95Ms: 5000 }),
      { target: baseUrl }
    );
    assert.equal(outA1.status, "pass");
    assert.equal(typeof outA1.metrics?.candidateOutputHash, "string");
    assert.equal(outA1.metrics?.candidateOutputHash, outA2.metrics?.candidateOutputHash);
    assert.notEqual(outA1.metrics?.candidateOutputHash, outB.metrics?.candidateOutputHash);
  });

  const cliOut = await verifyPerfBudget(
    makePerfInvariant({ args: ["-e", "process.stdout.write('CLI_HASH_BODY')"], runs: 1, warmupRuns: 0 }, { maxP95Ms: 5000 }, { domain: "cli" }),
    { target: process.execPath }
  );
  assert.equal(cliOut.status, "pass");
  assert.equal(typeof cliOut.metrics?.candidateOutputHash, "string");
  assert.equal((cliOut.metrics?.candidateOutputHash as string).length, 64);
});

