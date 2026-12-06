import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { VibecodeError } from "../dist/core/errors.js";
import { scoreReport } from "../dist/core/parity.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type {
  Domain,
  HttpResponseObservation,
  Invariant,
  InvariantResult,
  OracleContext,
  OracleInvariantOutcome,
  ParityReport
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
  verifyPerfBudget,
  type PerfBudgetSpec,
  type PerfSample
} from "../dist/oracles/perf-budget.js";
import {
  MAX_TRENDS_FILE_BYTES,
  MAX_TREND_ENTRIES,
  analyzeTrends,
  appendTrendEntry,
  buildTrendEntry,
  formatPrettyTrends,
  readTrendEntries,
  renderSparkline,
  type TrendEntry,
  type TrendInvariantSample,
  type TrendReport
} from "../dist/diagnostics/trends.js";

// ---------------------------------------------------------------------------
// Shared adversarial helpers (zero literal secret prefixes in source!)
// ---------------------------------------------------------------------------

function makeDynamicSecrets() {
  const stripe = ["sk", "live", "RedTeamCycle10Stripe987654"].join("_");
  const github = ["ghp", "RedTeamCycle10Github987654"].join("_");
  const aws = ["AK", "IA", "IOSFODNN7REDT10A"].join("");
  const jwt = [
    ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
    ["eyJ", "zdWIiOiJyZWR0ZWFtIn0"].join(""),
    "RedTeamSig10987654"
  ].join(".");
  return { stripe, github, aws, jwt };
}

function makeAllTrapProxy<T extends object>(target: T): T {
  const handler = new Proxy<ProxyHandler<T>>(
    {},
    {
      get(_h, trap) {
        return () => {
          throw new Error(`hostile proxy trap: ${String(trap)}`);
        };
      }
    }
  );
  return new Proxy(target, handler);
}

function makePerfInvariant(
  input: unknown,
  expected: unknown = {},
  options: { id?: string; domain?: Domain } = {}
): Invariant {
  return {
    id: options.id ?? "adv-perf-budget",
    domain: options.domain ?? "api",
    type: "perf_budget" as Invariant["type"],
    severity: "hard",
    description: "adversarial perf budget invariant",
    tags: ["adversarial", "perf"],
    input: input as Record<string, unknown>,
    expected: expected as Record<string, unknown>,
    tolerance: {}
  };
}

function assertPrototypeClean(label: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  const probe = {} as Record<string, unknown>;
  assert.equal("polluted" in probe, false, `polluted in {} (${label})`);
  assert.equal("pwned" in probe, false, `pwned in {} (${label})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${label})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${label})`);
  assert.equal(typeof probe.constructor, "function", `constructor intact (${label})`);
}

function assertNoLeaksOrEscapes(payload: unknown, forbidden: readonly string[], label: string): void {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const needle of forbidden) {
    assert.equal(
      serialized.includes(needle),
      false,
      `${label}: leaked forbidden value "${needle}" in:\n${serialized.slice(0, 800)}`
    );
  }
  // Ensure no raw terminal escape / C1 / Trojan Source bidi controls survive.
  assert.equal(
    // eslint-disable-next-line no-control-regex
    /[\x1b\x9b\x90\x9d\x9e\x9f\u202e\u2066-\u2069]/.test(serialized),
    false,
    `${label}: terminal/bidi control leaked in:\n${serialized.slice(0, 800)}`
  );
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

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch {
      // ignore transient Windows cleanup locks
    }
  }
}

function withVaultEnv<T>(vaultDir: string, fn: () => T): T {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prev;
  }
}

function tryDirSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function tryFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

function makeParityReport(results: InvariantResult[], timestamp = "2026-06-01T00:00:00.000Z"): ParityReport {
  const contract = makeDefaultContract({ name: "adv-trends", domain: "cli", source: "node ref.mjs" });
  const scored = scoreReport(contract, results);
  scored.timestamp = timestamp;
  return scored;
}

function makeTrendEntry(overrides: Partial<TrendEntry> = {}): TrendEntry {
  return {
    timestamp: overrides.timestamp ?? "2026-06-01T00:00:00.000Z",
    ...(overrides.gitSha ? { gitSha: overrides.gitSha } : {}),
    gateStatus: overrides.gateStatus ?? "pass",
    compositeScore: overrides.compositeScore ?? 1,
    hardPassed: overrides.hardPassed ?? 2,
    hardTotal: overrides.hardTotal ?? 2,
    hardParity: overrides.hardParity ?? 1,
    softPassed: overrides.softPassed ?? 0,
    softTotal: overrides.softTotal ?? 0,
    totalDurationMs: overrides.totalDurationMs ?? 50,
    holdoutCount: overrides.holdoutCount ?? 0,
    ...(overrides.mode ? { mode: overrides.mode } : {}),
    ...(typeof overrides.affected === "boolean" ? { affected: overrides.affected } : {}),
    visibleInvariants: overrides.visibleInvariants ?? [
      { id: "inv-a", status: "pass", durationMs: 25 },
      { id: "inv-b", status: "pass", durationMs: 25 }
    ]
  };
}

// ============================================================================
// PART 1: src/oracles/perf-budget.ts ADVERSARIAL RED-TEAM TESTS
// ============================================================================

test("red-team perf_budget: blocks SSRF, non-HTTP schemes, malformed URLs, and cross-origin path overrides", async () => {
  let fetchCalls = 0;
  const mockFetch = async (): Promise<HttpResponseObservation> => {
    fetchCalls++;
    return { status: 200, headers: {}, text: "ok", json: null };
  };

  const hostileTargets = [
    "file:///etc/passwd",
    "file://localhost/etc/passwd",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "ftp://evil.example/secret",
    "ftps://evil.example/secret",
    "gopher://127.0.0.1:70/_x",
    "ws://127.0.0.1:8080/ws",
    "dict://127.0.0.1:11211/stat",
    "http://",
    "http:///etc/passwd",
    "http://:8080/p",
    "http://[::1]:badport/p",
    "http://good.test\\@evil.test/p",
    "//evil.test/steal",
    "\\\\evil.test\\steal",
    "http://127.0.0.1:8080/\r\nX-Injected: 1",
    "http://127.0.0.1:8080/\x00null"
  ];

  for (const target of hostileTargets) {
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: "/ok", runs: 1, warmupRuns: 0 }),
      { target },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `target should fail closed: ${JSON.stringify(target)}`);
    assert.equal(out.score, 0);
    assert.ok((out.failures?.length ?? 0) > 0);
  }

  const hostilePaths = [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "ftp://evil.test/x",
    "//169.254.169.254/latest/meta-data/",
    "\\\\169.254.169.254\\latest",
    "http://169.254.169.254/latest/meta-data/",
    "https://evil.test/steal",
    "/ok\r\nEvil: 1",
    "/ok\x9b31m",
    "/ok\u202e"
  ];

  for (const p of hostilePaths) {
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: p, runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `path should fail closed: ${JSON.stringify(p)}`);
    assert.equal(out.score, 0);
  }

  assert.equal(fetchCalls, 0, "blocked URLs/SSRF attempts must never invoke fetch");
});

test("red-team perf_budget: blocks CRLF header smuggling, trimmed __proto__ headers, and invalid HTTP methods", async () => {
  let fetchCalls = 0;
  const mockFetch = async (): Promise<HttpResponseObservation> => {
    fetchCalls++;
    return { status: 200, headers: {}, text: "ok", json: null };
  };

  // Invalid HTTP methods (including trailing/leading CRLF trim bypasses, spaces, control chars, non-strings)
  const badMethods: unknown[] = [
    "GET\r\nPOST",
    "GET\r\n",
    "\r\nGET",
    "GET\n",
    "GET POST",
    "GET\tPOST",
    "GET\x00",
    "GET\x1b[31m",
    "GET\x9b31m",
    "GET\u202e",
    "",
    "   ",
    123,
    {}
  ];

  for (const method of badMethods) {
    const out = await verifyPerfBudget(
      makePerfInvariant({ method, path: "/", runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `method must be rejected: ${JSON.stringify(method)}`);
    assert.ok(out.failures?.some((f) => /invalid HTTP method/i.test(f)), JSON.stringify(out));
  }

  // CRLF header smuggling & whitespace/prototype header key attacks (in input.headers and ctx.headers)
  const badHeaderMaps: Array<Record<string, unknown>> = [
    { "X-Test": "ok\r\nEvil: 1" },
    { "X-Test": "ok\rEvil: 1" },
    { "X-Test": "ok\nEvil: 1" },
    { "X-Test": "ok\x00bad" },
    { "X-Test": "ok\x9b31m" },
    { "X-Test": "ok\u202e" },
    { "X-Test\r\n": "ok" },
    { "\r\nX-Test": "ok" },
    { "X-Bad\r\nInject: 1": "[REDACTED]" },
    { "X Test": "ok" },
    { " __proto__ ": "evil" },
    { " constructor ": "evil" },
    { "X-Obj": Object.create(null) }
  ];

  for (const hdrs of badHeaderMaps) {
    const outInput = await verifyPerfBudget(
      makePerfInvariant({ path: "/", headers: hdrs, runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(outInput.status, "fail", `input.headers must reject: ${JSON.stringify(Object.keys(hdrs))}`);

    const outCtx = await verifyPerfBudget(
      makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080", headers: hdrs as Record<string, string> },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(outCtx.status, "fail", `ctx.headers must reject: ${JSON.stringify(Object.keys(hdrs))}`);
  }

  assert.equal(fetchCalls, 0, "invalid methods/headers must never invoke fetch");
  assertPrototypeClean("header smuggling and __proto__ headers");
});

test("red-team perf_budget: resists prototype pollution, hostile Proxy getters, and throwing objects without crashing or failing open", async () => {
  let fetchCalls = 0;
  const mockFetch = async (): Promise<HttpResponseObservation> => {
    fetchCalls++;
    return { status: 200, headers: {}, text: "ok", json: null };
  };

  // 1. Own __proto__ / constructor / prototype keys across every map
  const protoInput = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"polluted":true},"path":"/ok","runs":1,"warmupRuns":0,"vars":{"__proto__":{"polluted":true},"constructor":"bad","safe":"v1"},"headers":{"__proto__":"bad","constructor":"bad","prototype":"bad","X-Safe":"1"},"query":{"__proto__":"bad","constructor":"bad","a":"1"},"body":{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"ok":"{{vars.safe}}"}}'
  ) as Record<string, unknown>;
  const protoExpected = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"maxBytes":1024}'
  ) as Record<string, unknown>;
  const protoCtxVars = JSON.parse('{"__proto__":{"polluted":true},"safe":"v2"}') as Record<string, string>;

  const protoOutcome = await verifyPerfBudget(
    makePerfInvariant(protoInput, protoExpected),
    { target: "http://127.0.0.1:8080", vars: protoCtxVars },
    { fetchWithTimeout: mockFetch }
  );
  assert.equal(protoOutcome.status, "pass", JSON.stringify(protoOutcome));
  assertPrototypeClean("perf_budget JSON proto maps");

  // 2. Template prototype traversal blocked in HTTP & CLI modes
  for (const expr of [
    "{{vars.__proto__}}",
    "{{vars.constructor}}",
    "{{vars.prototype}}",
    "{{vars.__proto__.polluted}}",
    "{{vars.a.constructor.b}}"
  ]) {
    const httpOut = await verifyPerfBudget(
      makePerfInvariant({ path: `/p/${expr}`, runs: 1, warmupRuns: 0 }),
      { target: "http://127.0.0.1:8080" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(httpOut.status, "fail");
    assert.ok(httpOut.failures?.some((f) => f.includes("blocked prototype key")));

    const cliOut = await verifyPerfBudget(
      makePerfInvariant({ args: [expr], runs: 1, warmupRuns: 0 }, {}, { domain: "cli" }),
      { target: process.execPath }
    );
    assert.equal(cliOut.status, "fail");
    assert.ok(cliOut.failures?.some((f) => f.includes("blocked prototype key")));
  }

  // 3. Hostile throwing Proxies & throwing getters (enumerable AND non-enumerable!) MUST fail closed without uncaught throw
  fetchCalls = 0;
  let getterInvocations = 0;
  const throwingEnumGetter = Object.defineProperty({}, "maxP95Ms", {
    enumerable: true,
    get() {
      getterInvocations++;
      throw new Error("hostile enumerable getter");
    }
  });
  const throwingNonEnumGetter = Object.defineProperty({}, "maxP95Ms", {
    enumerable: false,
    get() {
      getterInvocations++;
      throw new Error("hostile non-enumerable getter");
    }
  });
  const revoked = Proxy.revocable({ path: "/ok", runs: 1 }, {});
  revoked.revoke();

  const hostileCases: Array<{ label: string; inv: Invariant; ctx: OracleContext }> = [
    {
      label: "all-trap Proxy invariant",
      inv: makeAllTrapProxy({} as Invariant),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "all-trap Proxy input",
      inv: makePerfInvariant(makeAllTrapProxy({})),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "revoked Proxy input",
      inv: makePerfInvariant(revoked.proxy),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "throwing getter on input",
      inv: makePerfInvariant(
        Object.defineProperty({ path: "/" }, "runs", {
          enumerable: true,
          get() {
            getterInvocations++;
            throw new Error("input getter boom");
          }
        })
      ),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "all-trap Proxy expected (must fail closed, never fail open!)",
      inv: makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }, makeAllTrapProxy({ maxP95Ms: 1 })),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "enumerable throwing getter expected (must fail closed!)",
      inv: makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }, throwingEnumGetter),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "non-enumerable throwing getter expected (must fail closed!)",
      inv: makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }, throwingNonEnumGetter),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "all-trap Proxy ctx.vars",
      inv: makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }),
      ctx: { target: "http://127.0.0.1:8080", vars: makeAllTrapProxy({}) }
    },
    {
      label: "throwing getter ctx.vars",
      inv: makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }),
      ctx: {
        target: "http://127.0.0.1:8080",
        vars: Object.defineProperty({}, "secret", {
          enumerable: true,
          get() {
            getterInvocations++;
            throw new Error("ctx.vars getter boom");
          }
        }) as Record<string, string>
      }
    },
    {
      label: "all-trap Proxy input.headers",
      inv: makePerfInvariant({ path: "/", headers: makeAllTrapProxy({}), runs: 1, warmupRuns: 0 }),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "all-trap Proxy input.query",
      inv: makePerfInvariant({ path: "/", query: makeAllTrapProxy({}), runs: 1, warmupRuns: 0 }),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "all-trap Proxy input.body",
      inv: makePerfInvariant({ path: "/", body: { nested: makeAllTrapProxy({}) }, runs: 1, warmupRuns: 0 }),
      ctx: { target: "http://127.0.0.1:8080" }
    },
    {
      label: "all-trap Proxy ctx",
      inv: makePerfInvariant({ path: "/", runs: 1, warmupRuns: 0 }),
      ctx: makeAllTrapProxy({} as OracleContext)
    }
  ];

  for (const hc of hostileCases) {
    const out = await verifyPerfBudget(hc.inv, hc.ctx, { fetchWithTimeout: mockFetch });
    assert.equal(out.status, "fail", `${hc.label}: must fail closed`);
    assert.equal(out.score, 0, `${hc.label}: score must be 0`);
    assert.ok((out.failures?.length ?? 0) > 0, `${hc.label}: must report failure`);
  }
  assert.equal(getterInvocations, 0, "hostile accessor getters must never be invoked");
  assert.equal(fetchCalls, 0, "hostile Proxy inputs must never trigger fetch");

  // 4. Direct evaluatePerfBudget / computeLatencyPercentiles with hostile Proxies never throw
  const proxyEval1 = evaluatePerfBudget(makeAllTrapProxy([] as PerfSample[]), { maxP95Ms: 10 });
  assert.equal(proxyEval1.passed, false);
  const proxyEval2 = evaluatePerfBudget(
    [{ run: 1, durationMs: 5, bytes: 10, ok: true }],
    makeAllTrapProxy({} as PerfBudgetSpec)
  );
  assert.equal(proxyEval2.passed, false);
  assert.equal(computeLatencyPercentiles(makeAllTrapProxy([] as number[])).count, 0);
  assertPrototypeClean("hostile Proxies");
});

test("red-team perf_budget: DoS parameter clamping, HTTP stream > MAX_PERF_BODY_BYTES abort, and stalled body timeout", async () => {
  // 1. Parameter clamping on hostile extreme / NaN / Infinity / negative values
  const clampCases: Array<{
    input: Record<string, unknown>;
    expRuns: number;
    expWarmup: number;
    expTimeout: number;
  }> = [
    { input: { runs: 999999, warmupRuns: 99999, timeoutMs: 999_999_999 }, expRuns: MAX_PERF_RUNS, expWarmup: MAX_PERF_WARMUP, expTimeout: MAX_PERF_TIMEOUT_MS },
    { input: { runs: Number.NaN, warmupRuns: Number.NaN, timeoutMs: Number.NaN }, expRuns: DEFAULT_PERF_RUNS, expWarmup: DEFAULT_PERF_WARMUP, expTimeout: DEFAULT_PERF_TIMEOUT_MS },
    { input: { runs: -5, warmupRuns: -10, timeoutMs: -1 }, expRuns: 1, expWarmup: 0, expTimeout: 100 },
    { input: { runs: Number.POSITIVE_INFINITY, warmupRuns: Number.NEGATIVE_INFINITY, timeoutMs: Number.POSITIVE_INFINITY }, expRuns: DEFAULT_PERF_RUNS, expWarmup: DEFAULT_PERF_WARMUP, expTimeout: DEFAULT_PERF_TIMEOUT_MS }
  ];

  for (const c of clampCases) {
    let calls = 0;
    let seenTimeout = 0;
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: "/", ...c.input }, { maxBytes: 16 }),
      { target: "http://127.0.0.1:8080" },
      {
        fetchWithTimeout: async (_url, opts) => {
          calls++;
          seenTimeout = opts?.timeoutMs ?? 0;
          return { status: 200, headers: {}, text: "ok", json: null };
        }
      }
    );
    assert.equal(out.status, "pass");
    assert.equal(calls, c.expRuns + c.expWarmup);
    assert.equal(seenTimeout, c.expTimeout);
    const m = out.metrics as Record<string, unknown>;
    assert.equal(m.runs, c.expRuns);
    assert.equal(m.warmupRuns, c.expWarmup);
  }

  // 2. Streaming HTTP response exceeding MAX_PERF_BODY_BYTES aborts socket cleanly without OOM/hang
  const bigChunk = Buffer.alloc(512 * 1024, 0x78); // 512 KiB
  let serverClosed = false;
  let chunksSent = 0;
  await withHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.on("close", () => {
      serverClosed = true;
    });
    const pump = (): void => {
      // Attempt to stream 40 MiB (80 * 512 KiB); client MUST abort right past 10 MiB!
      while (chunksSent < 80 && !res.destroyed) {
        chunksSent++;
        if (!res.write(bigChunk)) {
          res.once("drain", pump);
          return;
        }
      }
      if (!res.destroyed) res.end();
    };
    pump();
  }, async (baseUrl) => {
    const t0 = performance.now();
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: "/flood", runs: 1, warmupRuns: 0, timeoutMs: 5000 }),
      { target: baseUrl }
    );
    const elapsed = performance.now() - t0;
    assert.equal(out.status, "fail");
    assert.equal(out.diff?.code, "PERFORMANCE_REGRESSION");
    const m = out.metrics as Record<string, unknown>;
    assert.equal((m.bytes as { maxBytes: number }).maxBytes, MAX_PERF_BODY_BYTES + 1);
    assert.ok((out.diff?.sampleErrors as string[])?.some((e) => e.includes("MAX_PERF_BODY_BYTES")));
    assert.ok(elapsed < 4000, `oversized stream should abort swiftly (took ${elapsed.toFixed(1)}ms)`);
    // Allow TCP RST/FIN loopback delivery tick so server observes socket teardown cleanly.
    for (let i = 0; i < 30 && !serverClosed; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(serverClosed, true, "server socket must observe clean abort/close");
    assert.ok(chunksSent < 80, `server must stop pumping before 40 MiB (sent ${chunksSent} chunks)`);
  });

  // 3. Headers sent immediately, then body stalls forever -> timeout aborts reader cleanly
  await withHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.write("partial-");
    // Deliberately never call res.end()
  }, async (baseUrl) => {
    const t0 = performance.now();
    const out = await verifyPerfBudget(
      makePerfInvariant({ path: "/stalled-body", runs: 1, warmupRuns: 0, timeoutMs: 120 }),
      { target: baseUrl }
    );
    const elapsed = performance.now() - t0;
    assert.equal(out.status, "fail");
    assert.ok((out.diff?.sampleErrors as string[])?.some((e) => e.includes("timed out")));
    assert.ok(elapsed < 2000, `stalled body must time out cleanly (took ${elapsed.toFixed(1)}ms)`);
  });
});

test("red-team perf_budget: CLI hang kill, >10 MiB stdout DoS cap (O(1) streaming), vault cwd refusal, and zero leaked temp dirs", async () => {
  // Isolate os.tmpdir() into a private directory so parallel test processes never cause false positives.
  const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), "adv-perf-iso-tmp-"));
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const prevTmpdir = process.env.TMPDIR;
  process.env.TEMP = isolatedTmp;
  process.env.TMP = isolatedTmp;
  process.env.TMPDIR = isolatedTmp;

  try {
    // 1. CLI hanging past timeoutMs must terminate cleanly and leave ZERO leaked temp dirs
    const tHang = performance.now();
    const hangOut = await verifyPerfBudget(
      makePerfInvariant(
        {
          args: ["-e", "setInterval(() => {}, 1000)"],
          runs: 1,
          warmupRuns: 0,
          timeoutMs: 150
        },
        {},
        { domain: "cli" }
      ),
      { target: process.execPath }
    );
    const hangElapsed = performance.now() - tHang;
    assert.equal(hangOut.status, "fail");
    assert.ok((hangOut.diff?.sampleErrors as string[])?.some((e) => e.includes("timed out")));
    assert.ok(hangElapsed < 5000, `CLI timeout must kill child promptly (took ${hangElapsed.toFixed(1)}ms)`);
    assert.deepEqual(fs.readdirSync(isolatedTmp), [], "zero leaked temp sandbox dirs after hang");

    // 2. CLI emitting > MAX_PERF_BODY_BYTES (14 MiB on stdout, 0 on stderr) MUST be detected & killed!
    //    (Previously, runSandboxedCommand silently truncated stdout at 10 MiB -> rawBytes === 10 MiB -> FALSE PASS!)
    const floodOut = await verifyPerfBudget(
      makePerfInvariant(
        {
          args: [
            "-e",
            "const c = Buffer.alloc(262144, 0x61); let i = 0; function w(){ while(i < 56){ i++; if(!process.stdout.write(c)){ process.stdout.once('drain', w); return; } } } w();"
          ],
          runs: 1,
          warmupRuns: 0,
          timeoutMs: 5000
        },
        {},
        { domain: "cli" }
      ),
      { target: process.execPath }
    );
    assert.equal(floodOut.status, "fail", JSON.stringify(floodOut));
    assert.equal(floodOut.diff?.code, "PERFORMANCE_REGRESSION");
    const fm = floodOut.metrics as Record<string, unknown>;
    assert.equal(fm.errorCount, 1);
    assert.equal((fm.bytes as { maxBytes: number }).maxBytes, MAX_PERF_BODY_BYTES + 1);
    assert.ok(
      (floodOut.diff?.sampleErrors as string[])?.some((e) => e.includes("MAX_PERF_BODY_BYTES")),
      JSON.stringify(floodOut)
    );
    assert.deepEqual(fs.readdirSync(isolatedTmp), [], "zero leaked temp sandbox dirs after output flood");
  } finally {
    if (prevTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = prevTemp;
    if (prevTmp === undefined) delete process.env.TMP;
    else process.env.TMP = prevTmp;
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
    fs.rmSync(isolatedTmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  }

  // 3. CLI input.cwd inside VIBECODE_VAULT_DIR or containing control chars is rejected cleanly
  const vaultCwdDir = fs.mkdtempSync(path.join(os.tmpdir(), "adv-perf-vault-cwd-"));
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultCwdDir;
  try {
    const vaultCwdOut = await verifyPerfBudget(
      makePerfInvariant({ args: ["-e", "process.stdout.write('x')"], cwd: vaultCwdDir, runs: 1, warmupRuns: 0 }, {}, { domain: "cli" }),
      { target: process.execPath }
    );
    assert.equal(vaultCwdOut.status, "fail");
    assert.ok(vaultCwdOut.failures?.some((f) => f.includes("vault")));

    const nulCwdOut = await verifyPerfBudget(
      makePerfInvariant({ args: ["-v"], cwd: "bad\0cwd", runs: 1, warmupRuns: 0 }, {}, { domain: "cli" }),
      { target: process.execPath }
    );
    assert.equal(nulCwdOut.status, "fail");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(vaultCwdDir, { recursive: true, force: true });
  }
});

test("red-team perf_budget: zero leakage of ANSI-split vars, URLSearchParams %7E/+ vault paths, URL creds, and synthetic provider tokens", async () => {
  const sec = makeDynamicSecrets();
  // Create a vault directory name with both space and tilde (~) to exercise URLSearchParams `%7E` + `+` encoding!
  const parentTmp = fs.mkdtempSync(path.join(os.tmpdir(), "adv-perf-vault-parent-"));
  const vaultDir = path.join(parentTmp, "my vault~1");
  fs.mkdirSync(vaultDir, { recursive: true });
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;

  const runtimeVarVal = "rt_secret~val with space 9182";
  const urlPass = "url~secret pass 7364";
  const hdrTok = "hdr_secret~tok 5519";
  const qTok = "q_secret~tok space 4428";
  const formEncodedVault = new URLSearchParams([["v", path.join(vaultDir, "holdouts.json")]]).toString().slice(2);
  const formEncodedVar = new URLSearchParams([["k", runtimeVarVal]]).toString().slice(2);
  const formEncodedQTok = new URLSearchParams([["t", qTok]]).toString().slice(2);

  try {
    // 1. HTTP error message reflects ANSI-split runtime var, URL-encoded var, URLSearchParams %7E/+ vault path,
    //    synthetic Stripe/GitHub/AWS tokens, URL password, header secret, and terminal/bidi escapes!
    const ansiSplitVar = `${runtimeVarVal.slice(0, 8)}\x1b[31m${runtimeVarVal.slice(8)}`;
    const ansiSplitStripe = `${sec.stripe.slice(0, 10)}\x1b[33m${sec.stripe.slice(10)}`;
    const httpErrOut = await verifyPerfBudget(
      makePerfInvariant(
        {
          path: "/api/{{vars.rt}}?token={{vars.qt}}",
          headers: {
            Authorization: `Bearer ${hdrTok}`,
            "X-Query-Mirror": qTok
          },
          runs: 1,
          warmupRuns: 0
        },
        { maxP95Ms: 50 }
      ),
      {
        target: `https://svc:${encodeURIComponent(urlPass)}@127.0.0.1:19999`,
        vars: { rt: runtimeVarVal, qt: qTok, overlapA: "abcdXYZ99", overlapB: "XYZ99efgh" }
      },
      {
        fetchWithTimeout: async (url) => {
          throw new Error(
            [
              `url=${url}`,
              `ansiVar=${ansiSplitVar}`,
              `encVar=${encodeURIComponent(runtimeVarVal)}`,
              `formVar=${formEncodedVar}`,
              `formQ=${formEncodedQTok}`,
              `vaultForm=${formEncodedVault}`,
              `vaultRaw=${vaultDir}/holdouts.json`,
              `stripe=${ansiSplitStripe}`,
              `github=${sec.github}`,
              `aws=${sec.aws}`,
              `jwt=${sec.jwt}`,
              `hdr=${hdrTok}`,
              `pass=${urlPass}`,
              `overlap=[abcdXYZ99efgh]`,
              `esc=\x1b]8;;https://evil.test\x07\x1bPignored\x1b\\\x9b31m\u202e`
            ].join(" ")
          );
        }
      }
    );

    assert.equal(httpErrOut.status, "fail");
    assertNoLeaksOrEscapes(
      httpErrOut,
      [
        runtimeVarVal,
        encodeURIComponent(runtimeVarVal),
        formEncodedVar,
        qTok,
        formEncodedQTok,
        urlPass,
        encodeURIComponent(urlPass),
        hdrTok,
        vaultDir,
        "my vault~1",
        formEncodedVault,
        "holdouts.json",
        sec.stripe,
        sec.github,
        sec.aws,
        sec.jwt,
        "abcdXYZ99",
        "XYZ99efgh"
      ],
      "HTTP error reflection"
    );

    // 2. Malformed URL with embedded credentials (including spaces in password) leaks ZERO creds
    const malformedCredOut = await verifyPerfBudget(
      makePerfInvariant({
        path: "https://svc:malformed secret pass 8811@bad host/p",
        runs: 1,
        warmupRuns: 0
      }),
      { target: "http://127.0.0.1:8080" }
    );
    assert.equal(malformedCredOut.status, "fail");
    assertNoLeaksOrEscapes(malformedCredOut, ["malformed secret pass 8811"], "malformed URL creds");

    // 3. Real native fetch against embedded credentials URL fails cleanly with ZERO cred leakage
    const nativeCredOut = await verifyPerfBudget(
      makePerfInvariant({ path: "/p", runs: 1, warmupRuns: 0, timeoutMs: 300 }),
      { target: `http://admin:${encodeURIComponent("native_cred_secret_9012")}@127.0.0.1:19999` }
    );
    assert.equal(nativeCredOut.status, "fail");
    assertNoLeaksOrEscapes(nativeCredOut, ["native_cred_secret_9012"], "native fetch URL creds");

    // 4. CLI printing secrets + ANSI escapes + vault path to stdout/stderr AND CLI spawn error echoing secrets
    const cliEmitOut = await verifyPerfBudget(
      makePerfInvariant(
        {
          args: [
            "-e",
            `process.stdout.write(${JSON.stringify(`${sec.stripe} ${runtimeVarVal} ${vaultDir} \x1b[31m\u202e`)}); process.stderr.write(${JSON.stringify(`${sec.github} ${sec.aws} ${formEncodedVault}`)}); process.exit(1);`
          ],
          runs: 1,
          warmupRuns: 0
        },
        {},
        { domain: "cli" }
      ),
      { target: process.execPath, vars: { rt: runtimeVarVal } }
    );
    assert.equal(cliEmitOut.status, "fail");
    assertNoLeaksOrEscapes(
      cliEmitOut,
      [sec.stripe, sec.github, sec.aws, runtimeVarVal, vaultDir, formEncodedVault],
      "CLI stdout/stderr secret emission"
    );

    const cliSpawnErrOut = await verifyPerfBudget(
      makePerfInvariant({ args: ["--ok"], runs: 1, warmupRuns: 0 }, {}, { domain: "cli" }),
      {
        target: path.join(vaultDir, `missing_${sec.stripe}_${runtimeVarVal}`),
        vars: { rt: runtimeVarVal }
      }
    );
    assert.equal(cliSpawnErrOut.status, "fail");
    assertNoLeaksOrEscapes(
      cliSpawnErrOut,
      [sec.stripe, runtimeVarVal, vaultDir, "my vault~1"],
      "CLI spawn ENOENT secret/vault path"
    );
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(parentTmp, { recursive: true, force: true });
  }
});

test("red-team perf_budget: percentile math edge cases, extreme finite values, sparse array DoS, and 50,000-sample O(N log N) speed", () => {
  // 1. NaN, +/-Infinity, negative durations, -0, and extreme Number.MAX_VALUE / 1e307 values
  const mixed = computeLatencyPercentiles([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -100,
    -0.0001,
    -0,
    12.345
  ]);
  assert.equal(mixed.count, 2);
  assert.equal(Object.is(mixed.minMs, 0), true, "-0 must normalize to +0");
  assert.equal(mixed.maxMs, 12.35);

  const extreme = computeLatencyPercentiles([Number.MAX_VALUE, Number.MAX_VALUE, 1e307]);
  assert.equal(extreme.count, 3);
  assert.equal(Number.isFinite(extreme.minMs), true);
  assert.equal(Number.isFinite(extreme.meanMs), true);
  assert.equal(Number.isFinite(extreme.p50Ms), true);
  assert.equal(Number.isFinite(extreme.p95Ms), true);
  assert.equal(Number.isFinite(extreme.p99Ms), true);
  assert.equal(Number.isFinite(extreme.maxMs), true);

  // 2. Sparse array with length = 4_294_967_295 must NOT hang!
  const sparse: number[] = [];
  sparse.length = 4_294_967_295;
  sparse[0] = 10;
  const tSparse = performance.now();
  const sparseRes = computeLatencyPercentiles(sparse);
  const sparseElapsed = performance.now() - tSparse;
  assert.equal(sparseRes.count, 1);
  assert.equal(sparseRes.p50Ms, 10);
  assert.ok(sparseElapsed < 1500, `sparse array scan must be bounded (took ${sparseElapsed.toFixed(1)}ms)`);

  // 3. Unsorted 50,000-sample array: exact nearest-rank math + <100ms after V8 JIT warmup
  const N = 50_000;
  const unsorted = new Array<number>(N);
  // Deterministic permutation covering [1..50_000] via coprime step
  for (let i = 0; i < N; i++) {
    unsorted[i] = ((i * 7919) % N) + 1;
  }

  // Warm up V8 JIT first
  computeLatencyPercentiles(unsorted.slice(0, 5000));
  computeLatencyPercentiles(unsorted);

  const t0 = performance.now();
  const res = computeLatencyPercentiles(unsorted);
  const elapsed = performance.now() - t0;

  assert.equal(res.count, N);
  assert.equal(res.minMs, 1);
  assert.equal(res.meanMs, 25_000.5);
  assert.equal(res.p50Ms, 25_000);
  assert.equal(res.p95Ms, 47_500);
  assert.equal(res.p99Ms, 49_500);
  assert.equal(res.maxMs, 50_000);
  assert.ok(elapsed < 100, `50,000-sample computeLatencyPercentiles took ${elapsed.toFixed(2)}ms (limit <100ms)`);
});

// ============================================================================
// PART 2: src/diagnostics/trends.ts ADVERSARIAL RED-TEAM TESTS
// ============================================================================

test("red-team trends: refuses symlink escapes, vault links, 2-hop dangling escapes, circular ELOOP symlinks, .tmp clobber, oversized files, and directory spoofing", () => {
  const sampleReport = makeParityReport([
    { id: "inv-safe", type: "command", severity: "hard", status: "pass", score: 1, durationMs: 10 }
  ]);

  // 1. `.vibecode` symlinked outside cwd
  withTempDir("adv-trends-dir-ws-", (wsDir) => {
    withTempDir("adv-trends-dir-out-", (outsideDir) => {
      if (tryDirSymlink(outsideDir, path.join(wsDir, ".vibecode"))) {
        assert.throws(
          () => readTrendEntries(wsDir),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
        assert.throws(
          () => appendTrendEntry(wsDir, sampleReport),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
        assert.equal(fs.existsSync(path.join(outsideDir, "trends.ndjson")), false);
      }
    });
  });

  // 2. `.vibecode/trends.ndjson` symlinked into VIBECODE_VAULT_DIR or outside cwd
  withTempDir("adv-trends-file-ws-", (wsDir) => {
    withTempDir("adv-trends-file-vault-", (vaultDir) => {
      withVaultEnv(vaultDir, () => {
        fs.mkdirSync(path.join(wsDir, ".vibecode"), { recursive: true });
        const vaultFile = path.join(vaultDir, "holdouts.json");
        fs.writeFileSync(vaultFile, '{"secret":"vault-data"}\n', "utf8");
        const linkPath = path.join(wsDir, ".vibecode", "trends.ndjson");
        if (tryFileSymlink(vaultFile, linkPath)) {
          assert.throws(
            () => readTrendEntries(wsDir),
            (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
          );
          assert.throws(
            () => appendTrendEntry(wsDir, sampleReport),
            (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
          );
          assert.equal(fs.readFileSync(vaultFile, "utf8"), '{"secret":"vault-data"}\n');
        }
      });
    });
  });

  // 3. 2-hop dangling symlink escape (`wsDir/dangling-jump -> outsideDir/missing`, `.vibecode -> dangling-jump/sub`)
  withTempDir("adv-trends-2hop-ws-", (wsDir) => {
    withTempDir("adv-trends-2hop-out-", (outsideDir) => {
      const danglingJump = path.join(wsDir, "dangling-jump");
      const missingOut = path.join(outsideDir, "nonexistent-dir");
      if (tryDirSymlink(missingOut, danglingJump) && tryDirSymlink(path.join(danglingJump, "sub"), path.join(wsDir, ".vibecode"))) {
        assert.throws(
          () => readTrendEntries(wsDir),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
        assert.throws(
          () => appendTrendEntry(wsDir, sampleReport),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
        assert.equal(fs.existsSync(missingOut), false);
      }
    });
  });

  // 4. Pre-existing `.vibecode/trends.ndjson.tmp` symlink pointing outside cwd (symlink-clobber attack!)
  withTempDir("adv-trends-tmpclobber-ws-", (wsDir) => {
    withTempDir("adv-trends-tmpclobber-out-", (outsideDir) => {
      const vibecodeDir = path.join(wsDir, ".vibecode");
      fs.mkdirSync(vibecodeDir, { recursive: true });
      const victimFile = path.join(outsideDir, "victim.txt");
      fs.writeFileSync(victimFile, "DO_NOT_CLOBBER", "utf8");
      const tmpSymlink = path.join(vibecodeDir, "trends.ndjson.tmp");
      const linked = tryFileSymlink(victimFile, tmpSymlink) || tryDirSymlink(outsideDir, tmpSymlink);
      assert.equal(linked, true, "must plant .tmp symlink/junction for clobber test");

      const res = appendTrendEntry(wsDir, sampleReport, { gitSha: "safe-atomic" });
      assert.equal(res.totalEntries, 1);
      // Critical invariant: outside victim file is 100% untouched!
      assert.equal(fs.readFileSync(victimFile, "utf8"), "DO_NOT_CLOBBER");
      assert.equal(readTrendEntries(wsDir).length, 1);
    });
  });

  // 5. Circular symlink (ELOOP) — 2-cycle junction `.vibecode <-> loopB` (works on Windows & POSIX!)
  withTempDir("adv-trends-eloop-ws-", (wsDir) => {
    const linkA = path.join(wsDir, ".vibecode");
    const linkB = path.join(wsDir, "loopB");
    if (tryDirSymlink(linkB, linkA) && tryDirSymlink(linkA, linkB)) {
      try {
        assert.throws(
          () => readTrendEntries(wsDir),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
        assert.throws(
          () => appendTrendEntry(wsDir, sampleReport),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
      } finally {
        try { fs.unlinkSync(linkA); } catch { /* ignore */ }
        try { fs.unlinkSync(linkB); } catch { /* ignore */ }
      }
    }
  });

  // 5b. Circular file symlink at `.vibecode/trends.ndjson` (when OS permits file symlinks)
  withTempDir("adv-trends-eloop-file-", (wsDir) => {
    const vibecodeDir = path.join(wsDir, ".vibecode");
    fs.mkdirSync(vibecodeDir, { recursive: true });
    const fA = path.join(vibecodeDir, "trends.ndjson");
    const fB = path.join(vibecodeDir, "loop.ndjson");
    if (tryFileSymlink(fB, fA) && tryFileSymlink(fA, fB)) {
      try {
        assert.throws(
          () => readTrendEntries(wsDir),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
        assert.throws(
          () => appendTrendEntry(wsDir, sampleReport),
          (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
        );
      } finally {
        try { fs.unlinkSync(fA); } catch { /* ignore */ }
        try { fs.unlinkSync(fB); } catch { /* ignore */ }
      }
    }
  });

  // 6. 100,000-line file > 4 MiB refused immediately without OOM
  withTempDir("adv-trends-100k-", (wsDir) => {
    const vibecodeDir = path.join(wsDir, ".vibecode");
    fs.mkdirSync(vibecodeDir, { recursive: true });
    const trendsPath = path.join(vibecodeDir, "trends.ndjson");
    const line = `${JSON.stringify(makeTrendEntry({ visibleInvariants: [] }))}\n`;
    // Write 100,000 lines (> 10 MiB >> 4 MiB)
    const block = line.repeat(1000);
    const fd = fs.openSync(trendsPath, "w");
    try {
      for (let i = 0; i < 100; i++) fs.writeSync(fd, block);
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(fs.statSync(trendsPath).size > MAX_TRENDS_FILE_BYTES);

    const t0 = performance.now();
    assert.throws(
      () => readTrendEntries(wsDir),
      (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
    );
    assert.throws(
      () => appendTrendEntry(wsDir, sampleReport),
      (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
    );
    assert.ok(performance.now() - t0 < 1500, "oversized file check must reject in O(1) via stat");
  });

  // 7. Directory masquerading as trends.ndjson & regular file masquerading as .vibecode
  withTempDir("adv-trends-spoof-dir-", (wsDir) => {
    fs.mkdirSync(path.join(wsDir, ".vibecode", "trends.ndjson"), { recursive: true });
    assert.throws(
      () => readTrendEntries(wsDir),
      (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
    );
    assert.throws(
      () => appendTrendEntry(wsDir, sampleReport),
      (e: unknown) => e instanceof VibecodeError && e.code === "CONFIG_INVALID"
    );
  });
});

test("red-team trends: survives malformed NDJSON (NUL bytes, truncated UTF-8, proto pollution, deep nesting, non-objects) and hostile Proxies/sparse arrays", () => {
  withTempDir("adv-trends-malformed-", (wsDir) => {
    const vibecodeDir = path.join(wsDir, ".vibecode");
    fs.mkdirSync(vibecodeDir, { recursive: true });
    const trendsPath = path.join(vibecodeDir, "trends.ndjson");

    const deepJson = `${'{"a":'.repeat(5000)}1${"}".repeat(5000)}`;
    const protoLine =
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"timestamp":"2026-06-01T00:00:01Z","gitSha":"ok-proto","gateStatus":"pass","compositeScore":0.85,"hardPassed":1,"hardTotal":1,"hardParity":1,"softPassed":0,"softTotal":0,"totalDurationMs":15,"holdoutCount":0,"visibleInvariants":[{"__proto__":{"polluted":true},"id":"inv-clean","status":"pass","durationMs":15}]}';
    const nulEscapedLine =
      '{"timestamp":"2026-06-01T00:00:02Z\\u0000evil","gitSha":"ok-nul\\u0000x","gateStatus":"pass","compositeScore":0.9,"hardPassed":1,"hardTotal":1,"hardParity":1,"softPassed":0,"softTotal":0,"totalDurationMs":10,"holdoutCount":0,"visibleInvariants":[{"id":"inv\\u0000one","status":"pass","durationMs":10}]}';

    const rawBuf = Buffer.concat([
      Buffer.from(`${protoLine}\n`, "utf8"),
      Buffer.from([0x00, 0x00, 0x0a]), // raw NUL line
      Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0xc3, 0x0a]), // truncated invalid UTF-8 + broken JSON
      Buffer.from('{"timestamp":"cut-mid-line\n', "utf8"),
      Buffer.from(`${deepJson}\n`, "utf8"),
      Buffer.from("null\n123\ntrue\n[]\n\"str\"\n{}\n", "utf8"),
      Buffer.from(`${nulEscapedLine}\n`, "utf8")
    ]);
    fs.writeFileSync(trendsPath, rawBuf);

    const entries = readTrendEntries(wsDir);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].gitSha, "ok-proto");
    assert.equal(entries[1].gitSha, "ok-nulx");
    assert.equal(entries[1].visibleInvariants[0].id, "invone");
    assert.equal(entries[1].timestamp.includes("\0"), false);
    assertPrototypeClean("trends NDJSON __proto__ payload");
  });

  // Hostile throwing Proxies & revoked Proxies passed to buildTrendEntry, analyzeTrends, formatPrettyTrends, renderSparkline
  const revokedObj = Proxy.revocable({}, {});
  revokedObj.revoke();
  const revokedArr = Proxy.revocable([] as TrendEntry[], {});
  revokedArr.revoke();

  assert.doesNotThrow(() => buildTrendEntry(makeAllTrapProxy({} as ParityReport), makeAllTrapProxy({})));
  assert.doesNotThrow(() => buildTrendEntry(revokedObj.proxy as unknown as ParityReport));
  assert.doesNotThrow(() => analyzeTrends(makeAllTrapProxy([] as TrendEntry[]), makeAllTrapProxy({})));
  assert.doesNotThrow(() => analyzeTrends(revokedArr.proxy as unknown as TrendEntry[]));
  assert.doesNotThrow(() => analyzeTrends([makeAllTrapProxy({} as TrendEntry), revokedObj.proxy as unknown as TrendEntry]));
  assert.doesNotThrow(() => formatPrettyTrends(makeAllTrapProxy({} as TrendReport), makeAllTrapProxy({})));
  assert.doesNotThrow(() => formatPrettyTrends(revokedObj.proxy as unknown as TrendReport));
  assert.equal(renderSparkline(makeAllTrapProxy([] as number[])), "");
  assert.equal(renderSparkline(revokedArr.proxy as unknown as number[]), "");

  // Flipping TOCTOU getter on TrendReport passed to formatPrettyTrends
  let deltaReads = 0;
  const toctouReport = {
    ...analyzeTrends([makeTrendEntry()]),
    get scoreDeltaLast() {
      deltaReads++;
      return deltaReads === 1 ? 0.25 : (undefined as unknown as number);
    }
  };
  const prettyToctou = formatPrettyTrends(toctouReport as TrendReport);
  assert.match(prettyToctou, /\+25\.0%/);
  assert.equal(deltaReads, 1, "formatPrettyTrends must read scoreDeltaLast at most once");

  // Sparse 4-billion-length array DoS protection across renderSparkline / buildTrendEntry / analyzeTrends
  const hugeSparse: unknown[] = [];
  hugeSparse.length = 4_294_967_295;
  const t0 = performance.now();
  assert.equal(renderSparkline(hugeSparse as number[]), "");
  assert.equal(buildTrendEntry({ results: hugeSparse } as unknown as ParityReport).visibleInvariants.length, 0);
  assert.equal(analyzeTrends(hugeSparse as TrendEntry[]).runCount, 0);
  assert.ok(performance.now() - t0 < 200, "sparse 4B arrays must never hang trends functions");
  assertPrototypeClean("trends hostile proxies");
});

test("red-team trends: strict holdout opacity and full ANSI/OSC/DCS/C1/bidi + secret + vault scrubbing everywhere", () => {
  const sec = makeDynamicSecrets();
  const holdoutCanary1 = `holdout-canary-alpha-${sec.stripe}`;
  const holdoutCanary2 = "holdout-canary-beta-99887766";
  const holdoutCanary3 = "holdout-canary-gamma-55443322";

  withTempDir("adv-trends-opacity-ws-", (wsDir) => {
    withTempDir("adv-trends-opacity-vault-", (vaultDir) => {
      withVaultEnv(vaultDir, () => {
        const formVault = new URLSearchParams([["p", path.join(vaultDir, "holdouts.json")]]).toString().slice(2);
        const makeRun = (dur: number, visStatus: "pass" | "fail", idx: number): ParityReport =>
          makeParityReport(
            [
              {
                id: `\x1b[31mvis\x1b]8;;https://evil.test\x07\x1bPdcs\x1b\\\x9b31m\u202e-inv-${sec.stripe}-${formVault}`,
                type: "command",
                severity: "hard",
                status: visStatus,
                score: visStatus === "pass" ? 1 : 0,
                durationMs: dur
              },
              {
                id: holdoutCanary1,
                type: "command",
                severity: "hard",
                status: "fail",
                score: 0,
                failures: ["Holdout failed"],
                metrics: { redacted: true },
                durationMs: dur * 10
              },
              {
                id: holdoutCanary2,
                type: "command",
                severity: "hard",
                status: idx % 2 === 0 ? "fail" : "pass",
                score: idx % 2 === 0 ? 0 : 1,
                metrics: { holdout: true },
                durationMs: dur * 12
              },
              {
                id: holdoutCanary3,
                type: "command",
                severity: "hard",
                status: "fail",
                score: 0,
                holdoutHint: "hidden probe",
                durationMs: dur * 15
              } as InvariantResult
            ],
            `2026-06-01T00:00:0${idx}Z`
          );

        for (let i = 0; i < 4; i++) {
          appendTrendEntry(wsDir, makeRun(i < 2 ? 20 : 150, i % 2 === 0 ? "fail" : "pass", i), {
            gitSha: `sha\x1b[32m\x1b]0;title\x07\u202e-${sec.github}`,
            mode: `verify\x9b31m\x1bPdcs\x1b\\-${sec.aws}-${vaultDir}/holdouts.json`
          });
        }

        const forbidden = [
          holdoutCanary1,
          holdoutCanary2,
          holdoutCanary3,
          sec.stripe,
          sec.github,
          sec.aws,
          vaultDir,
          formVault,
          "holdouts.json"
        ];

        // 1. On-disk trends.ndjson
        const rawDisk = fs.readFileSync(path.join(wsDir, ".vibecode", "trends.ndjson"), "utf8");
        assertNoLeaksOrEscapes(rawDisk, forbidden, "trends.ndjson on disk");

        // 2. Read entries
        const entries = readTrendEntries(wsDir);
        assert.equal(entries.length, 4);
        for (const e of entries) {
          assert.equal(e.holdoutCount, 3);
          assert.equal(e.visibleInvariants.length, 1);
          assertNoLeaksOrEscapes(e, forbidden, "read TrendEntry");
        }

        // 3. Analyzed report (hotspots, slowestInvariants, summaryBrief)
        const analyzed = analyzeTrends(entries);
        assert.equal(analyzed.latencyDrift.regressed, true);
        assert.equal(analyzed.hotspots.length, 1);
        assertNoLeaksOrEscapes(analyzed, forbidden, "analyzed TrendReport");

        // 4. Pretty terminal output (both default no-color AND handcrafted holdout items passed directly)
        const pretty = formatPrettyTrends(analyzed);
        assertNoLeaksOrEscapes(pretty, forbidden, "formatPrettyTrends");

        const handcraftedWithHoldouts: TrendReport = {
          ...analyzed,
          latencyDrift: {
            ...analyzed.latencyDrift,
            slowestInvariants: [
              {
                id: holdoutCanary2,
                baselineMedianMs: 10,
                recentMedianMs: 500,
                ratio: 50,
                metrics: { redacted: true }
              } as unknown as TrendReport["latencyDrift"]["slowestInvariants"][number],
              ...analyzed.latencyDrift.slowestInvariants
            ]
          },
          hotspots: [
            {
              id: holdoutCanary1,
              runs: 4,
              failures: 4,
              failRate: 1,
              flips: 0,
              lastStatus: "fail",
              avgDurationMs: 99,
              redacted: true
            } as unknown as TrendReport["hotspots"][number],
            ...analyzed.hotspots
          ]
        };
        const prettyHandcrafted = formatPrettyTrends(handcraftedWithHoldouts, { color: false });
        assertNoLeaksOrEscapes(prettyHandcrafted, forbidden, "handcrafted holdout formatPrettyTrends");
        assert.match(prettyHandcrafted, /Hotspots \(1\):/, "filtered holdout hotspot must not inflate count");
      });
    });
  });
});

test("red-team trends: scale & ReDoS — 200 entries x 100 invariants (20,000 samples) + formatPrettyTrends runs in O(N) (<150ms)", () => {
  const entries: TrendEntry[] = [];
  for (let r = 0; r < MAX_TREND_ENTRIES; r++) {
    const samples: TrendInvariantSample[] = new Array(100);
    for (let k = 0; k < 100; k++) {
      const isFlaky = k % 17 === 0;
      const isSlow = k % 23 === 0;
      samples[k] = {
        id: `service-api-endpoint-invariant-${String(k).padStart(3, "0")}`,
        status: isFlaky && r % 2 === 1 ? "fail" : "pass",
        durationMs: isSlow && r >= 100 ? 120 + (r % 10) : 10 + (k % 7)
      };
    }
    entries.push(
      makeTrendEntry({
        timestamp: `2026-06-01T00:${String(Math.floor(r / 60)).padStart(2, "0")}:${String(r % 60).padStart(2, "0")}Z`,
        gitSha: `sha-${r}`,
        gateStatus: r % 5 === 0 ? "fail" : "pass",
        compositeScore: 0.7 + (r / MAX_TREND_ENTRIES) * 0.25,
        totalDurationMs: r >= 100 ? 600 : 250,
        visibleInvariants: samples
      })
    );
  }

  // Warm up V8 JIT first
  const warmReport = analyzeTrends(entries, { window: MAX_TREND_ENTRIES });
  formatPrettyTrends(warmReport);

  const t0 = performance.now();
  const report = analyzeTrends(entries, { window: MAX_TREND_ENTRIES });
  const pretty = formatPrettyTrends(report);
  const elapsed = performance.now() - t0;

  assert.equal(report.runCount, 200);
  assert.equal(report.windowSize, 200);
  assert.equal(report.latencyDrift.regressed, true);
  assert.ok(report.hotspots.length > 0);
  assert.ok(pretty.includes("[TRENDS]"));
  assert.ok(elapsed < 150, `200x100 analyzeTrends + formatPrettyTrends took ${elapsed.toFixed(2)}ms (limit <150ms)`);

  // ReDoS stress on hostile repetitive strings (quotes, colons, % sequences, Bearer/Cookie prefixes)
  const redosEntries: TrendEntry[] = Array.from({ length: 10 }, (_, i) =>
    makeTrendEntry({
      timestamp: `2026-06-01T00:00:0${i}Z`,
      gitSha: `${"a=".repeat(2000)}`,
      mode: `${"Bearer ".repeat(500)}${"%20".repeat(500)}`,
      visibleInvariants: [
        {
          id: `${'"cookie":'.repeat(500)}${"%25".repeat(500)}`,
          status: i % 2 === 0 ? "fail" : "pass",
          durationMs: 20 + i
        }
      ]
    })
  );
  analyzeTrends(redosEntries); // warmup
  const tRedos = performance.now();
  const redosReport = analyzeTrends(redosEntries);
  formatPrettyTrends(redosReport);
  const redosElapsed = performance.now() - tRedos;
  assert.ok(redosElapsed < 150, `ReDoS stress took ${redosElapsed.toFixed(2)}ms (limit <150ms)`);
});
