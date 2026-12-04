import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import {
  exportLoadSuite,
  formatPrettyLoadExport,
  writeLoadSuite
} from "../dist/core/load-export.js";
import { startContractMockServer } from "../dist/core/mock-server.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { parseYaml } from "../dist/core/yaml.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

async function withTempDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function makeContract(
  invariants: Invariant[],
  source = "https://api.example.com",
  name = "load-suite-test"
): ContractV02 {
  const base = makeDefaultContract({ name, domain: "api", source });
  return {
    ...base,
    target: {
      name,
      domains: ["api", "web"],
      sources: [{ id: "src-1", kind: "api", ref: source, meta: {} }]
    },
    invariants
  };
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `HTTP ${overrides.id}`,
    tags: ["api", "http"],
    sourceId: "src-1",
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

function makeWebRouteInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: `Web route ${overrides.id}`,
    tags: ["web"],
    sourceId: "src-1",
    input: { urlPath: "/dashboard" },
    expected: { status: 200, titleContains: "Dashboard", visibleText: ["Welcome"] },
    tolerance: {},
    ...overrides
  };
}

function assertJsSyntaxValid(code: string, dir: string, filename: string): string {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, code, "utf8");
  execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
  return filePath;
}

function runNodeScriptAsync(
  scriptPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 15000
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out after ${timeoutMs}ms running ${scriptPath}`));
    }, timeoutMs);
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
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

test("k6 export generates valid ESM script with strict vs relaxed thresholds, env vars, and zero hardcoded secrets", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "http-get-items",
      description: "Fetch paginated items",
      input: {
        method: "GET",
        path: "/api/items?page=2&token=secret-query-tok",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer super-secret-jwt-999",
          Cookie: "session_id=topsecretcookie",
          "X-Api-Key": "sk-live-secret-key-123"
        }
      },
      expected: {
        status: 200,
        headers: { "content-type": "application/json" },
        jsonSubset: { status: "ok" },
        jsonSchema: {
          type: "object",
          required: ["status", "items"],
          properties: {
            status: { type: "string" },
            items: { type: "array" }
          }
        },
        jsonPaths: [{ path: "$.status", equals: "ok" }],
        maxLatencyMs: 200
      }
    }),
    makeHttpInvariant({
      id: "http-post-item",
      description: "Create new item",
      input: {
        method: "POST",
        path: "/api/items",
        headers: { "X-Client": "bench-v1" },
        body: { name: "widget", password: "raw-password-secret" }
      },
      expected: {
        status: [200, 201],
        jsonSubset: { created: true }
      }
    })
  ]);

  const relaxed = exportLoadSuite(contract, {
    format: "k6",
    vus: 8,
    durationSec: 15,
    strict: false
  });
  const strict = exportLoadSuite(contract, {
    format: "k6",
    vus: 8,
    durationSec: 15,
    strict: true
  });

  assert.equal(relaxed.format, "k6");
  assert.equal(relaxed.fileExtension, ".js");
  assert.equal(relaxed.scenarioCount, 2);
  assert.equal(relaxed.skippedInvariants.length, 0);

  assert.match(relaxed.content, /import http from "k6\/http";/);
  assert.match(relaxed.content, /import \{ check, group \} from "k6";/);
  assert.match(relaxed.content, /__ENV\.API_BASE_URL/);
  assert.match(relaxed.content, /__ENV\.API_AUTH_HEADER/);
  assert.match(relaxed.content, /"vus": 8/);
  assert.match(relaxed.content, /"duration": "15s"/);
  assert.match(relaxed.content, /"rate<0\.05"/);
  assert.match(relaxed.content, /"p\(95\)<200"/);

  assert.match(strict.content, /"rate==0"/);
  assert.match(strict.content, /"rate==1"/);
  assert.match(strict.content, /"p\(95\)<200"/);
  assert.match(strict.content, /"p\(99\)<400"/);

  // Zero hardcoded secrets
  for (const leak of [
    "super-secret-jwt-999",
    "topsecretcookie",
    "sk-live-secret-key-123",
    "secret-query-tok",
    "raw-password-secret"
  ]) {
    assert.equal(relaxed.content.includes(leak), false, `k6 output leaked secret: ${leak}`);
    assert.equal(strict.content.includes(leak), false, `strict k6 output leaked secret: ${leak}`);
  }

  // Verify valid JS syntax via node --check (does not resolve k6/http imports)
  withTempDir("vibecode-load-k6-", (dir) => {
    assertJsSyntaxValid(relaxed.content, dir, "suite-relaxed.mjs");
    assertJsSyntaxValid(strict.content, dir, "suite-strict.mjs");
  });
});

test("artillery export parses losslessly with parseYaml() and preserves scenarios, headers, methods, and strict ensure thresholds", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "http-list-users",
      description: "List users with filter",
      input: {
        method: "GET",
        path: "/api/users",
        query: { role: "editor", api_key: "secret-qp-999" },
        headers: {
          Accept: "application/json",
          "X-Tenant": "acme",
          Authorization: "Bearer hidden-bearer-token"
        }
      },
      expected: {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "x-version": "2" },
        jsonSubset: { status: "ok", total: 3 },
        jsonSchema: { type: "object", required: ["status", "users"] },
        jsonPaths: [{ path: "$.meta.region", equals: "us-east" }]
      }
    }),
    makeHttpInvariant({
      id: "http-create-user",
      description: "Create user",
      input: {
        method: "POST",
        path: "/api/users",
        body: { email: "dev@example.com", role: "editor" }
      },
      expected: {
        status: 201,
        jsonSubset: { id: "u-1" }
      }
    })
  ]);

  const strictRes = exportLoadSuite(contract, {
    format: "artillery",
    vus: 12,
    durationSec: 45,
    strict: true
  });
  const relaxedRes = exportLoadSuite(contract, {
    format: "artillery",
    vus: 12,
    durationSec: 45,
    strict: false
  });

  assert.equal(strictRes.format, "artillery");
  assert.equal(strictRes.fileExtension, ".yml");
  assert.equal(strictRes.scenarioCount, 2);
  assert.equal(strictRes.content.includes("hidden-bearer-token"), false);
  assert.equal(strictRes.content.includes("secret-qp-999"), false);

  const parsedStrict = parseYaml(strictRes.content) as Record<string, unknown>;
  const parsedRelaxed = parseYaml(relaxedRes.content) as Record<string, unknown>;

  assert.ok(parsedStrict && typeof parsedStrict === "object");
  const config = parsedStrict.config as Record<string, unknown>;
  assert.equal(config.target, "{{$processEnvironment.API_BASE_URL}}");
  const phases = config.phases as Array<Record<string, unknown>>;
  assert.equal(phases.length, 1);
  assert.equal(phases[0].duration, 45);
  assert.equal(phases[0].arrivalRate, 12);

  // Strict has ensure thresholds, relaxed omits ensure
  const ensure = config.ensure as Record<string, unknown>;
  assert.ok(ensure && typeof ensure === "object");
  assert.equal(ensure.maxErrorRate, 0);
  assert.equal(typeof ensure.p95, "number");
  assert.ok(Array.isArray(ensure.thresholds));

  const relaxedConfig = parsedRelaxed.config as Record<string, unknown>;
  assert.equal(relaxedConfig.ensure, undefined);

  const scenarios = parsedStrict.scenarios as Array<Record<string, unknown>>;
  assert.equal(scenarios.length, 2);

  const firstFlow = scenarios[0].flow as Array<Record<string, unknown>>;
  const getStep = firstFlow[0].get as Record<string, unknown>;
  assert.equal(getStep.url, "/api/users?role=editor");
  const getHeaders = getStep.headers as Record<string, string>;
  assert.equal(getHeaders.Accept, "application/json");
  assert.equal(getHeaders["X-Tenant"], "acme");
  assert.equal("Authorization" in getHeaders, false);
  assert.ok(Array.isArray(getStep.capture));
  assert.ok(Array.isArray(getStep.expect));
  const expectEntries = getStep.expect as Array<Record<string, unknown>>;
  assert.ok(expectEntries.some((e) => e.statusCode === 200));
  assert.ok(expectEntries.some((e) => e.contentType === "application/json"));
  assert.ok(expectEntries.some((e) => e.hasProperty === "status"));
  assert.ok(expectEntries.some((e) => e.hasProperty === "users"));

  const secondFlow = scenarios[1].flow as Array<Record<string, unknown>>;
  const postStep = secondFlow[0].post as Record<string, unknown>;
  assert.equal(postStep.url, "/api/users");
  assert.deepEqual(postStep.json, { email: "dev@example.com", role: "editor" });
});

test("node-bench passes node --check and executes LIVE against startContractMockServer with exit 0 and latency/RPS metrics", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "http-health",
      description: "Health endpoint",
      input: { method: "GET", path: "/api/health" },
      expected: {
        status: 200,
        headers: { "content-type": "application/json" },
        jsonSubset: { status: "ok", service: "orders" },
        jsonSchema: {
          type: "object",
          required: ["status", "service"],
          properties: {
            status: { type: "string" },
            service: { type: "string" }
          }
        },
        jsonPaths: [{ path: "$.status", equals: "ok" }]
      }
    }),
    makeHttpInvariant({
      id: "http-create-order",
      description: "Create order",
      input: {
        method: "POST",
        path: "/api/orders",
        body: { sku: "ABC-1", qty: 2 }
      },
      expected: {
        status: 201,
        jsonSubset: { ok: true, id: "ord-1" }
      }
    }),
    makeWebRouteInvariant({
      id: "web-dashboard",
      input: { urlPath: "/dashboard" },
      expected: {
        status: 200,
        titleContains: "Orders Dashboard",
        visibleText: ["Active Orders"]
      }
    })
  ]);

  const mock = await startContractMockServer(contract);
  try {
    const exported = exportLoadSuite(contract, {
      format: "node-bench",
      vus: 2,
      iterations: 4,
      strict: true,
      includeWebRoutes: true
    });

    assert.equal(exported.format, "node-bench");
    assert.equal(exported.fileExtension, ".mjs");
    assert.equal(exported.scenarioCount, 3);
    assert.match(exported.content, /process\.env\.API_BASE_URL/);
    assert.match(exported.content, /process\.env\.API_AUTH_HEADER/);

    await withTempDirAsync("vibecode-load-bench-pass-", async (dir) => {
      const scriptPath = assertJsSyntaxValid(exported.content, dir, "bench.mjs");

      const run = await runNodeScriptAsync(scriptPath, {
        ...process.env,
        API_BASE_URL: mock.url,
        API_AUTH_HEADER: "Bearer live-runtime-token"
      });

      assert.equal(run.status, 0, `Expected exit 0, got ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
      const summary = JSON.parse(run.stdout) as {
        format: string;
        totalRequests: number;
        passedRequests: number;
        failedRequests: number;
        errorRate: number;
        rps: number;
        latencyMs: { min: number; p50: number; p95: number; p99: number; max: number; avg: number };
        thresholds: { passed: boolean };
        failures: string[];
      };

      assert.equal(summary.format, "node-bench");
      assert.equal(summary.totalRequests, 12);
      assert.equal(summary.passedRequests, 12);
      assert.equal(summary.failedRequests, 0);
      assert.equal(summary.errorRate, 0);
      assert.equal(summary.thresholds.passed, true);
      assert.equal(summary.failures.length, 0);
      assert.ok(summary.rps > 0);
      assert.ok(summary.latencyMs.min >= 0);
      assert.ok(summary.latencyMs.p50 >= summary.latencyMs.min);
      assert.ok(summary.latencyMs.p95 >= summary.latencyMs.p50);
      assert.ok(summary.latencyMs.p99 >= summary.latencyMs.p95);
      assert.ok(summary.latencyMs.max >= summary.latencyMs.p99);
    });
  } finally {
    await mock.close();
  }
});

test("node-bench exits 1 on drifted status (500), bad JSON, and JSON field drift", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "http-status-drift",
      input: { method: "GET", path: "/api/status-500" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: "http-bad-json",
      input: { method: "GET", path: "/api/bad-json" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: "http-json-drift",
      input: { method: "GET", path: "/api/drift" },
      expected: {
        status: 200,
        jsonSubset: { status: "healthy" },
        jsonSchema: { type: "object", required: ["status", "version"] }
      }
    })
  ]);

  const driftedServer = http.createServer((req, res) => {
    if (req.url === "/api/status-500") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
      return;
    }
    if (req.url === "/api/bad-json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not-valid-json");
      return;
    }
    if (req.url === "/api/drift") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "degraded" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => driftedServer.listen(0, "127.0.0.1", resolve));
  const addr = driftedServer.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const exported = exportLoadSuite(contract, {
      format: "node-bench",
      vus: 2,
      iterations: 2,
      strict: false
    });

    await withTempDirAsync("vibecode-load-bench-fail-", async (dir) => {
      const scriptPath = assertJsSyntaxValid(exported.content, dir, "bench-fail.mjs");
      const run = await runNodeScriptAsync(scriptPath, {
        ...process.env,
        API_BASE_URL: baseUrl
      });

      assert.equal(run.status, 1, `Expected exit 1 on drifted mock server, got ${run.status}`);
      const summary = JSON.parse(run.stdout) as {
        totalRequests: number;
        passedRequests: number;
        failedRequests: number;
        thresholds: { passed: boolean };
        failures: string[];
      };
      assert.equal(summary.totalRequests, 6);
      assert.equal(summary.passedRequests, 0);
      assert.equal(summary.failedRequests, 6);
      assert.equal(summary.thresholds.passed, false);
      const joinedFailures = summary.failures.join("\n");
      assert.match(joinedFailures, /expected status 200, got 500/);
      assert.match(joinedFailures, /invalid JSON response body/);
      assert.match(joinedFailures, /jsonSubset mismatch/);
      assert.match(joinedFailures, /jsonSchema mismatch/);
    });
  } finally {
    await new Promise<void>((resolve) => {
      driftedServer.close(() => resolve());
      driftedServer.closeAllConnections?.();
    });
  }
});

test("includeWebRoutes toggle and includeSkippedComments control scenario selection and skip reporting", () => {
  const contract = makeContract([
    makeHttpInvariant({ id: "http-ping", input: { method: "GET", path: "/ping" } }),
    makeWebRouteInvariant({ id: "web-home", input: { urlPath: "/home" } }),
    makeHttpInvariant({
      id: "http-trace",
      input: { method: "TRACE", path: "/trace" }
    }),
    {
      id: "cli-help",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI help",
      tags: ["cli"],
      input: { args: ["--help"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const withWeb = exportLoadSuite(contract, { format: "k6", includeWebRoutes: true });
  assert.equal(withWeb.scenarioCount, 2);
  assert.equal(withWeb.skippedInvariants.length, 2);
  assert.ok(withWeb.skippedInvariants.some((s) => s.id === "cli-help" && s.reason.includes("command")));
  assert.ok(withWeb.skippedInvariants.some((s) => s.id === "http-trace" && s.reason.includes("TRACE")));
  assert.match(withWeb.content, /Skipped invariants \(2\)/);

  const withoutWeb = exportLoadSuite(contract, {
    format: "artillery",
    includeWebRoutes: false,
    includeSkippedComments: false
  });
  assert.equal(withoutWeb.scenarioCount, 1);
  assert.equal(withoutWeb.skippedInvariants.length, 3);
  assert.ok(
    withoutWeb.skippedInvariants.some(
      (s) => s.id === "web-home" && s.reason.includes("includeWebRoutes=false")
    )
  );
  assert.equal(withoutWeb.content.includes("Skipped invariants"), false);
});

test("100% holdout invisibility across k6, artillery, and node-bench formats", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "visible-health",
      description: "Public health check",
      input: { method: "GET", path: "/health" },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: "holdout-secret-admin-42",
      holdout: true,
      description: "Hidden admin audit check",
      input: {
        method: "POST",
        path: "/internal/holdout-vault-999?secret_flag=holdout_val_xyz",
        headers: { "X-Custom-Holdout": "holdout-header-marker" },
        body: { sentinel: "HOLDOUT_BODY_SENTINEL" }
      },
      expected: { status: 200, jsonSubset: { secretFlag: "HOLDOUT_EXPECTED_SENTINEL" } }
    }),
    makeWebRouteInvariant({
      id: "holdout-web-panel-77",
      holdout: true,
      input: { urlPath: "/admin/holdout-ui-panel" },
      expected: { status: 200, titleContains: "HOLDOUT_TITLE_SENTINEL" }
    })
  ]);

  const forbiddenSentinels = [
    "holdout-secret-admin-42",
    "holdout-vault-999",
    "holdout_val_xyz",
    "holdout-header-marker",
    "HOLDOUT_BODY_SENTINEL",
    "HOLDOUT_EXPECTED_SENTINEL",
    "holdout-web-panel-77",
    "holdout-ui-panel",
    "HOLDOUT_TITLE_SENTINEL"
  ];

  for (const format of ["k6", "artillery", "node-bench"] as const) {
    const res = exportLoadSuite(contract, { format, includeWebRoutes: true, includeSkippedComments: true });
    assert.equal(res.scenarioCount, 1, `Expected 1 visible scenario for ${format}`);
    assert.equal(res.skippedInvariants.length, 0, `Holdouts must not appear in skippedInvariants for ${format}`);
    const pretty = formatPrettyLoadExport(res);
    const combined = `${res.content}\n${JSON.stringify(res.skippedInvariants)}\n${JSON.stringify(res.warnings)}\n${pretty}`;
    for (const sentinel of forbiddenSentinels) {
      assert.equal(
        combined.includes(sentinel),
        false,
        `Holdout sentinel "${sentinel}" leaked in ${format} export`
      );
    }
  }
});

test("Day-1 security hardening: URL/header/body sanitization, CRLF/control rejection, JS/YAML breakout, prototype pollution, and circular refs", () => {
  // Build circular & prototype-polluted payloads
  const circularBody: Record<string, unknown> = {
    note: "bearer lower_jwt_111 BASIC dXNlcjpwYXNz token tok_222 ApiKey key_333 Digest username=\"alice\", realm=\"api\", nonce=\"abc\", response=\"deadbeef\" api_key=sk_inline_444 password=hunter2",
    vaultRef: "/home/dev/.vibecode-vault/holdouts.json",
    breakout: "*/ console.log('pwn'); /* `${process.exit(9)}` \u2028\u2029\0 foo: bar\n---\nevil: true # yaml"
  };
  circularBody.self = circularBody;
  Object.defineProperty(circularBody, "__proto__", {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true
  });

  const circularSchema: Record<string, unknown> = {
    type: "object",
    required: ["ok", "__proto__", "constructor"],
    properties: {
      ok: { type: "boolean" }
    }
  };
  (circularSchema.properties as Record<string, unknown>).loop = circularSchema;

  const maliciousHeaders: Record<string, string> = {
    "  Authorization  ": "Bearer padded-auth-secret",
    "\tX-CSRF-Token\t": "csrf-secret-value",
    "X-XSRF-Token": "xsrf-secret-value",
    "Proxy-Authorization": "Basic cHJveHk6c2VjcmV0",
    "Cookie": "sid=cookie-secret",
    "X-Api-Key": "api-key-secret",
    "X-Crlf-Name\r\nInjected": "bad",
    "X-Crlf-Val": "safe\r\nX-Injected: evil",
    "X-Nul-Val": "safe\0evil",
    "X-Safe-Header": "clean-value"
  };
  Object.defineProperty(maliciousHeaders, "__proto__", {
    value: "polluted",
    enumerable: true,
    configurable: true,
    writable: true
  });

  const contract = makeContract([
    makeHttpInvariant({
      id: "sec-test-1",
      description: "Breakout */ `evil` \u2028\u2029\0 : # ---\nevil: true",
      input: {
        method: "POST",
        path: "https://user:urlpass@api.example.com/api/submit?ok=1&access_token=tok_url_secret#hashsecret",
        headers: maliciousHeaders,
        body: circularBody
      },
      expected: {
        status: 200,
        jsonSchema: circularSchema,
        jsonPaths: [
          { path: "$.__proto__.polluted", equals: true },
          { path: "$.ok", equals: true }
        ]
      }
    }),
    makeHttpInvariant({
      id: "sec-bad-scheme",
      input: {
        method: "GET",
        path: "javascript:alert(1)"
      },
      expected: { status: 200 }
    })
  ]);

  const forbiddenLeaks = [
    "padded-auth-secret",
    "csrf-secret-value",
    "xsrf-secret-value",
    "cHJveHk6c2VjcmV0",
    "cookie-secret",
    "api-key-secret",
    "X-Injected",
    "lower_jwt_111",
    "dXNlcjpwYXNz",
    "tok_222",
    "key_333",
    "deadbeef",
    "sk_inline_444",
    "hunter2",
    ".vibecode-vault",
    "urlpass",
    "tok_url_secret",
    "hashsecret",
    "javascript:alert"
  ];

  withTempDir("vibecode-load-sec-", (dir) => {
    for (const format of ["k6", "artillery", "node-bench"] as const) {
      const res = exportLoadSuite(contract, {
        format,
        title: "Suite */ \u2028\u2029\0 `backtick`\nevil: yes",
        baseUrl: "https://admin:basepass@target.example.com/v2?token=base_secret#frag"
      });

      assert.equal(res.scenarioCount, 2);
      assert.ok(res.warnings.some((w) => w.includes("circular reference")));
      assert.ok(res.warnings.some((w) => w.includes("control characters")));
      assert.ok(res.warnings.some((w) => w.includes("non-HTTP URL scheme")));

      assert.equal(res.content.includes("basepass"), false);
      assert.equal(res.content.includes("base_secret"), false);
      assert.equal(res.content.includes("\0"), false, `NUL char present in ${format}`);
      assert.equal(res.content.includes("\u2028"), false, `U+2028 present in ${format}`);
      assert.equal(res.content.includes("\u2029"), false, `U+2029 present in ${format}`);

      for (const leak of forbiddenLeaks) {
        assert.equal(res.content.includes(leak), false, `Security leak "${leak}" in ${format}`);
      }

      if (format === "artillery") {
        const parsed = parseYaml(res.content) as Record<string, unknown>;
        assert.equal("evil" in parsed, false, "YAML breakout injected top-level key");
        const scenarios = parsed.scenarios as Array<Record<string, unknown>>;
        const firstPost = (scenarios[0].flow as Array<Record<string, unknown>>)[0].post as Record<string, unknown>;
        assert.equal(firstPost.url, "/api/submit?ok=1");
        const headers = firstPost.headers as Record<string, string>;
        assert.equal(headers["X-Safe-Header"], "clean-value");
        assert.equal("Authorization" in headers, false);
        assert.equal("X-CSRF-Token" in headers, false);
        assert.equal("X-Crlf-Val" in headers, false);
      } else {
        assertJsSyntaxValid(res.content, dir, `sec-${format}.mjs`);
      }
    }

    // Unsafe baseUrl scheme falls back safely with warning
    const unsafeBase = exportLoadSuite(contract, {
      format: "k6",
      baseUrl: "file:///etc/passwd"
    });
    assert.ok(unsafeBase.warnings.some((w) => w.includes("baseUrl")));
    assert.equal(unsafeBase.content.includes("file:///etc/passwd"), false);
    assert.match(unsafeBase.content, /http:\/\/127\.0\.0\.1:8080/);
  });

  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("writeLoadSuite performs atomic writes, rejects invalid outPath/options, and formatPrettyLoadExport renders banner", () => {
  const contract = makeContract([
    makeHttpInvariant({ id: "http-ok", input: { method: "GET", path: "/ok" } })
  ]);

  withTempDir("vibecode-load-write-", (dir) => {
    const outPath = path.join(dir, "nested", "suite.mjs");
    const written = writeLoadSuite(contract, outPath, {
      format: "node-bench",
      vus: 3,
      iterations: 6
    });
    const expected = exportLoadSuite(contract, {
      format: "node-bench",
      vus: 3,
      iterations: 6
    });

    assert.equal(fs.existsSync(outPath), true);
    assert.equal(fs.readFileSync(outPath, "utf8"), expected.content);
    assert.equal(written.content, expected.content);

    // Ensure no leftover .tmp files in target directory
    const siblings = fs.readdirSync(path.dirname(outPath));
    assert.deepEqual(siblings, ["suite.mjs"]);

    const pretty = formatPrettyLoadExport(written, outPath);
    assert.equal(pretty.startsWith("[LOAD EXPORT]"), true);
    assert.match(pretty, /node-bench \(\.mjs\)/);
    assert.match(pretty, /1 scenario/);
    assert.match(pretty, /Output:/);
  });

  // Invalid outPath rejections
  for (const badPath of ["", "   ", "bad\0path.js"]) {
    assert.throws(
      () => writeLoadSuite(contract, badPath),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  // Invalid format & option rejections
  assert.throws(
    () => exportLoadSuite(contract, { format: "locust" as unknown as "k6" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );
  assert.throws(
    () => exportLoadSuite(contract, { vus: 0 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportLoadSuite(contract, { durationSec: -5 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportLoadSuite(contract, { iterations: 1.5 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportLoadSuite(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("node-bench forwards runtime API_AUTH_HEADER without hardcoding secrets and handles empty contracts cleanly", async () => {
  const seenAuthHeaders: string[] = [];
  const authServer = http.createServer((req, res) => {
    seenAuthHeaders.push(String(req.headers.authorization || ""));
    if (req.headers.authorization === "Bearer ephemeral-ci-token") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ authorized: true }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ authorized: false }));
  });

  await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", resolve));
  const addr = authServer.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const authContract = makeContract([
      makeHttpInvariant({
        id: "http-protected",
        input: {
          method: "GET",
          path: "/api/protected",
          headers: { Authorization: "Bearer stale-contract-secret-must-strip" }
        },
        expected: { status: 200, jsonSubset: { authorized: true } }
      })
    ]);

    const bench = exportLoadSuite(authContract, {
      format: "node-bench",
      vus: 1,
      iterations: 2
    });
    assert.equal(bench.content.includes("stale-contract-secret-must-strip"), false);

    await withTempDirAsync("vibecode-load-auth-", async (dir) => {
      const scriptPath = assertJsSyntaxValid(bench.content, dir, "auth-bench.mjs");
      const run = await runNodeScriptAsync(scriptPath, {
        ...process.env,
        API_BASE_URL: baseUrl,
        API_AUTH_HEADER: "Bearer ephemeral-ci-token"
      });
      assert.equal(run.status, 0, `Expected exit 0 with runtime API_AUTH_HEADER\n${run.stdout}\n${run.stderr}`);
      assert.equal(seenAuthHeaders.length, 2);
      assert.ok(seenAuthHeaders.every((h) => h === "Bearer ephemeral-ci-token"));
    });
  } finally {
    await new Promise<void>((resolve) => {
      authServer.close(() => resolve());
      authServer.closeAllConnections?.();
    });
  }

  // Empty contract handling across all 3 formats
  const emptyContract = makeContract([]);
  for (const format of ["k6", "artillery", "node-bench"] as const) {
    const res = exportLoadSuite(emptyContract, { format, vus: 1, iterations: 1 });
    assert.equal(res.scenarioCount, 0);
    assert.ok(res.warnings.some((w) => w.includes("No exportable")));
    if (format === "artillery") {
      const parsed = parseYaml(res.content) as Record<string, unknown>;
      assert.deepEqual(parsed.scenarios, []);
    } else {
      withTempDir(`vibecode-load-empty-${format}-`, (dir) => {
        assertJsSyntaxValid(res.content, dir, `empty-${format}.mjs`);
      });
    }
  }
});
