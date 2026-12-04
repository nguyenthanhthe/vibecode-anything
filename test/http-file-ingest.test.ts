import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import { ingestHttpFile, isHttpFileText, parseHttpFile } from "../dist/ingestors/http-file.js";
import { verifyContract } from "../dist/oracles/index.js";

const RM_OPTS = { recursive: true, force: true, maxRetries: 15, retryDelay: 200 } as const;

function startServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("isHttpFileText detects .http/.rest inputs and rejects JSON, HTML, YAML, GraphQL SDL, curl, and CLI commands", () => {
  // Positive cases
  assert.equal(isHttpFileText("GET https://api.example.com/health"), true);
  assert.equal(isHttpFileText("GET https://api.example.com/health HTTP/1.1"), true);
  assert.equal(isHttpFileText("POST /v1/items HTTP/1.1\nHost: api.example.com\n\n{\"ok\":true}"), true);
  assert.equal(isHttpFileText("GET /\nHost: localhost:3000"), true);
  assert.equal(isHttpFileText("OPTIONS https://api.example.com/v1/items"), true);
  assert.equal(isHttpFileText("HEAD https://api.example.com/ready HTTP/2"), true);
  assert.equal(isHttpFileText("DELETE https://api.example.com/v1/items/1"), true);
  assert.equal(isHttpFileText("PUT https://api.example.com/v1/items/1"), true);
  assert.equal(isHttpFileText("PATCH https://api.example.com/v1/items/1"), true);
  assert.equal(
    isHttpFileText(
      "\uFEFF@baseUrl = https://api.example.com\r\n// leading comment\r\n# another comment\r\n### List items\r\nGET {{baseUrl}}/v1/items HTTP/1.1\r\n"
    ),
    true
  );
  assert.equal(
    isHttpFileText("### Relative template\nGET {{baseUrl}}/v1/users HTTP/1.1\n"),
    true
  );

  // Negative cases
  assert.equal(isHttpFileText(""), false);
  assert.equal(isHttpFileText("   \n\t  "), false);
  assert.equal(isHttpFileText('{"method":"GET","url":"https://api.example.com/health"}'), false);
  assert.equal(isHttpFileText('[{"GET": "/v1/users"}]'), false);
  assert.equal(isHttpFileText("<!DOCTYPE html><html><body>GET /v1/users</body></html>"), false);
  assert.equal(isHttpFileText("<div>GET https://api.example.com/health</div>"), false);
  assert.equal(
    isHttpFileText("type Query {\n  users: [User!]!\n}\ntype User {\n  id: ID!\n}\n"),
    false
  );
  assert.equal(
    isHttpFileText("schema {\n  query: Query\n}\n"),
    false
  );
  assert.equal(
    isHttpFileText("openapi: 3.0.3\ninfo:\n  title: Demo\npaths:\n  /users:\n    get:\n      summary: GET /users\n"),
    false
  );
  assert.equal(isHttpFileText("curl https://api.example.com/health"), false);
  assert.equal(isHttpFileText("curl -X GET -H 'Accept: application/json' https://api.example.com/health"), false);
  assert.equal(isHttpFileText("#!/usr/bin/env bash\nGET https://api.example.com/health\n"), false);
  assert.equal(isHttpFileText("node ./server.js --port 3000"), false);
  assert.equal(isHttpFileText("npm run test"), false);
  assert.equal(isHttpFileText("GET not-a-valid-url"), false);
  assert.equal(isHttpFileText("@baseUrl = https://api.example.com\n### No request here\n# comment only\n"), false);
});

test("parseHttpFile parses ### blocks, comments, @vars, builtins, Host/baseUrl relative paths, and JSON/text bodies", () => {
  const httpDoc = [
    "@host = https://api.example.com",
    "@apiRoot = {{host}}/v1",
    "@tenant = acme",
    "",
    "### List Users",
    "# comment before request",
    "// double-slash comment",
    "GET {{apiRoot}}/users HTTP/1.1",
    "    ?limit=10",
    "    &tenant={{tenant}}",
    "# commented header: ignored",
    "Accept: application/json",
    "X-Request-Id: {{$guid}}",
    "X-Timestamp: {{$timestamp}}",
    "",
    "### Create User",
    "POST /v1/users HTTP/1.1",
    "Host: api.example.com:8443",
    "Content-Type: application/json",
    "",
    "{",
    '  "name": "Alice",',
    '  "tenant": "{{tenant}}",',
    '  "traceId": "{{$guid}}"',
    "}",
    "",
    "### Localhost Host Header",
    "GET /health HTTP/1.1",
    "Host: localhost:3000",
    "",
    "### Loopback IP Host Header",
    "GET /ready",
    "Host: 127.0.0.1:8080",
    "",
    "### Relative Via baseUrl Option",
    "// @name customNamed",
    "POST /notes?mode=raw",
    "Content-Type: text/plain",
    "",
    "not valid { json body",
    "",
    "### Malformed JSON Graceful Fallback",
    "PUT /v1/broken",
    "Content-Type: application/json",
    "",
    "{ invalid json"
  ].join("\r\n");

  const parsed = parseHttpFile(httpDoc, { baseUrl: "http://127.0.0.1:9000/api" });
  assert.equal(parsed.redactedSecrets, false);
  assert.equal(parsed.requests.length, 6);

  // 1. Absolute with chained @var, multi-line query, and deterministic builtins
  const r0 = parsed.requests[0];
  assert.equal(r0.name, "List Users");
  assert.equal(r0.method, "GET");
  assert.equal(r0.origin, "https://api.example.com");
  assert.equal(r0.path, "/v1/users");
  assert.deepEqual(r0.query, { limit: "10", tenant: "acme" });
  assert.equal(r0.url, "https://api.example.com/v1/users?limit=10&tenant=acme");
  assert.equal(r0.headers["Accept"], "application/json");
  assert.equal(r0.headers["X-Request-Id"], "00000000-0000-4000-8000-000000000000");
  assert.equal(r0.headers["X-Timestamp"], "1700000000");
  assert.equal(r0.body, undefined);

  // 2. Relative path with non-local Host header -> defaults to https:// + JSON body parsed
  const r1 = parsed.requests[1];
  assert.equal(r1.name, "Create User");
  assert.equal(r1.method, "POST");
  assert.equal(r1.origin, "https://api.example.com:8443");
  assert.equal(r1.path, "/v1/users");
  assert.equal(r1.url, "https://api.example.com:8443/v1/users");
  assert.deepEqual(r1.body, {
    name: "Alice",
    tenant: "acme",
    traceId: "00000000-0000-4000-8000-000000000000"
  });

  // 3 & 4. localhost & 127.0.0.1 Host headers -> default to http://
  assert.equal(parsed.requests[2].origin, "http://localhost:3000");
  assert.equal(parsed.requests[2].url, "http://localhost:3000/health");
  assert.equal(parsed.requests[3].origin, "http://127.0.0.1:8080");
  assert.equal(parsed.requests[3].url, "http://127.0.0.1:8080/ready");

  // 5. Relative resolved against options.baseUrl (preserving /api prefix) + plain text body
  const r4 = parsed.requests[4];
  assert.equal(r4.name, "customNamed");
  assert.equal(r4.origin, "http://127.0.0.1:9000");
  assert.equal(r4.path, "/api/notes");
  assert.deepEqual(r4.query, { mode: "raw" });
  assert.equal(r4.body, "not valid { json body");

  // 6. Invalid JSON falls back to raw string gracefully without throwing
  assert.equal(parsed.requests[5].body, "{ invalid json");
});

test("Strict secret hygiene prevents @vars, auth headers, URL userinfo, and sensitive query params from leaking anywhere", async () => {
  const secrets = [
    "SECRET_VAR_TOKEN_001",
    "SECRET_VAR_PASS_002",
    "SECRET_VAR_APIKEY_003",
    "SECRET_VAR_JWT_004",
    "SECRET_VAR_COOKIE_005",
    "SECRET_HDR_PROXY_006",
    "SECRET_HDR_SET_COOKIE_007",
    "SECRET_HDR_XAUTH_008",
    "SECRET_HDR_CSRF_009",
    "SECRET_URL_USER_010",
    "SECRET_URL_PASS_011",
    "SECRET_Q_TOKEN_012",
    "SECRET_Q_APIKEY_013",
    "SECRET_OPT_HEADER_014"
  ];

  const httpDoc = [
    "@baseUrl = https://api.example.com",
    `@apiToken = ${secrets[0]}`,
    `@userPassword = ${secrets[1]}`,
    `@my_api_key = ${secrets[2]}`,
    `@jwtValue = ${secrets[3]}`,
    `@sessionCookie = ${secrets[4]}`,
    "@taintedBearer = Bearer {{apiToken}}",
    "",
    "### Sensitive GET",
    `GET https://${secrets[9]}:${secrets[10]}@api.example.com/v1/keys/{{apiToken}}/account?view=summary&token=${secrets[11]}&api_key=${secrets[12]}&ref={{my_api_key}} HTTP/1.1`,
    "Authorization: {{taintedBearer}}",
    `Proxy-Authorization: Basic ${secrets[5]}`,
    "Cookie: sid={{sessionCookie}}",
    `Set-Cookie: sid=${secrets[6]}`,
    "X-API-Key: {{my_api_key}}",
    `X-Auth-Token: ${secrets[7]}`,
    `X-Csrf-Token: ${secrets[8]}`,
    "X-Custom-Leaky: token-{{jwtValue}}",
    "X-Tenant: acme",
    "",
    "### Sensitive POST",
    "POST {{baseUrl}}/v1/login HTTP/1.1",
    "Content-Type: application/json",
    "X-Tenant: acme",
    "",
    "{",
    '  "username": "alice",',
    '  "password": "{{userPassword}}",',
    '  "token": "{{apiToken}}"',
    "}"
  ].join("\n");

  const parsed = parseHttpFile(httpDoc);
  assert.equal(parsed.redactedSecrets, true);
  assert.equal(parsed.requests.length, 2);
  assert.equal(parsed.requests[0].redactedSecrets, true);
  assert.equal(parsed.requests[0].path, "/v1/keys/REDACTED/account");
  assert.deepEqual(parsed.requests[0].query, { view: "summary" });
  assert.deepEqual(parsed.requests[0].headers, { "X-Tenant": "acme" });
  assert.equal(parsed.requests[1].redactedSecrets, true);
  assert.deepEqual(parsed.requests[1].body, {
    username: "alice",
    password: "[REDACTED]",
    token: "[REDACTED]"
  });

  // Ensure even a failed live probe error message cannot leak secrets
  const ingested = await ingestHttpFile(
    {
      source: httpDoc,
      includeMutating: true,
      headers: {
        Authorization: `Bearer ${secrets[13]}`,
        "X-Trace-Mode": "safe"
      }
    },
    {
      fetchJson: async (url) => {
        throw new Error(`connect failed for ${url} with ${secrets[0]} and ${secrets[13]}`);
      }
    }
  );

  assert.equal(ingested.domain, "api");
  assert.equal(ingested.sources[0]?.kind, "http-file");
  assert.equal(ingested.sources[0]?.meta.redactedSecrets, true);
  assert.equal(ingested.invariants.length, 2);
  assert.deepEqual(ingested.invariants[0].input.headers, {
    "X-Tenant": "acme",
    "X-Trace-Mode": "safe"
  });
  assert.deepEqual(ingested.invariants[0].input.query, { view: "summary" });

  const contract = makeDefaultContract({ name: "http-file-secret-test", domain: "api", source: "http-file" });
  contract.target.sources = ingested.sources;
  contract.invariants = ingested.invariants;
  assert.equal(validateContract(contract).ok, true);

  const serializedContract = JSON.stringify(contract);
  const serializedInvariants = JSON.stringify(ingested.invariants);
  const serializedSources = JSON.stringify(ingested.sources);
  const serializedWarnings = JSON.stringify(ingested.warnings);
  const specMd = buildSpecMarkdown(contract);

  for (const secret of secrets) {
    assert.equal(serializedContract.includes(secret), false, `Secret leaked in contract: ${secret}`);
    assert.equal(serializedInvariants.includes(secret), false, `Secret leaked in invariants: ${secret}`);
    assert.equal(serializedSources.includes(secret), false, `Secret leaked in sources: ${secret}`);
    assert.equal(serializedWarnings.includes(secret), false, `Secret leaked in warnings: ${secret}`);
    assert.equal(specMd.includes(secret), false, `Secret leaked in SPEC.md: ${secret}`);
  }
});

test("ingestHttpFile enforces read-only default, includeMutating, 50-invariant cap, 5MB limit, and structured error codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-http-file-filter-"));
  try {
    const doc = [
      "### Get Items",
      "GET https://api.example.com/items",
      "",
      "### Head Health",
      "HEAD https://api.example.com/health",
      "",
      "### Options Items",
      "OPTIONS https://api.example.com/items",
      "",
      "### Create Item",
      "POST https://api.example.com/items",
      "Content-Type: application/json",
      "",
      '{"name":"x"}',
      "",
      "### Replace Item",
      "PUT https://api.example.com/items/1",
      "",
      '{"name":"y"}',
      "",
      "### Patch Item",
      "PATCH https://api.example.com/items/1",
      "",
      '{"name":"z"}',
      "",
      "### Delete Item",
      "DELETE https://api.example.com/items/1"
    ].join("\n");

    const httpFile = path.join(tmpDir, "api.http");
    fs.writeFileSync(httpFile, doc, "utf8");

    const restFile = path.join(tmpDir, "api.rest");
    fs.writeFileSync(restFile, "GET https://api.example.com/ping\n", "utf8");

    // Default read-only mode on .http file (offline)
    const readOnly = await ingestHttpFile({ source: "api.http", cwd: tmpDir, offline: true });
    assert.equal(readOnly.domain, "api");
    assert.equal(readOnly.sources[0]?.kind, "http-file");
    assert.equal(readOnly.sources[0]?.ref, "api.http");
    assert.deepEqual(
      readOnly.invariants.map((i) => i.input.method),
      ["GET", "HEAD", "OPTIONS"]
    );
    assert.deepEqual(readOnly.invariants[0].tags, ["api", "http-file", "get"]);
    assert.deepEqual(readOnly.invariants[1].tags, ["api", "http-file", "head"]);
    assert.deepEqual(readOnly.invariants[2].tags, ["api", "http-file", "options"]);
    assert.ok(readOnly.invariants.every((i) => i.expected.status === 200));

    const mutatingWarnings = readOnly.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING");
    assert.equal(mutatingWarnings.length, 1);
    assert.ok(mutatingWarnings[0].message.includes("4"));
    assert.ok(readOnly.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    // .rest extension file works identically
    const restResult = await ingestHttpFile({ source: "api.rest", cwd: tmpDir, offline: true });
    assert.equal(restResult.invariants.length, 1);
    assert.equal(restResult.invariants[0].input.path, "/ping");

    // includeMutating: true keeps all 7 requests without mutating warning
    const withMutating = await ingestHttpFile({
      source: "api.http",
      cwd: tmpDir,
      offline: true,
      includeMutating: true
    });
    assert.equal(withMutating.invariants.length, 7);
    assert.equal(withMutating.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING").length, 0);

    // Probe failure falls back to status 200 with ADAPTER_DEGRADED warning
    const failedProbe = await ingestHttpFile(
      { source: "GET https://api.example.com/down" },
      {
        fetchJson: async () => {
          throw new Error("ECONNREFUSED");
        }
      }
    );
    assert.equal(failedProbe.invariants.length, 1);
    assert.equal(failedProbe.invariants[0].expected.status, 200);
    assert.ok(failedProbe.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    // Cap at 50 invariants
    const manyRequests = Array.from(
      { length: 60 },
      (_, i) => `### Item ${i + 1}\nGET https://api.example.com/items/${i + 1}`
    ).join("\n\n");
    const capped = await ingestHttpFile({ source: manyRequests, offline: true });
    assert.equal(capped.invariants.length, 50);
    assert.ok(capped.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("50")));

    // Missing source -> TARGET_MISSING
    await assert.rejects(
      () => ingestHttpFile({}),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Non-existent .http file -> TARGET_MISSING
    await assert.rejects(
      () => ingestHttpFile({ source: "missing.http", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Invalid inline text -> BRIDGE_FORMAT_ERROR
    await assert.rejects(
      () => ingestHttpFile({ source: "not a valid http request" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // File with zero valid requests -> BRIDGE_FORMAT_ERROR
    const emptyFile = path.join(tmpDir, "empty.http");
    fs.writeFileSync(emptyFile, "# comments only\n@foo = bar\n", "utf8");
    await assert.rejects(
      () => ingestHttpFile({ source: emptyFile, cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Oversized (>5MB) file -> BRIDGE_FORMAT_ERROR
    const hugeFile = path.join(tmpDir, "huge.http");
    fs.writeFileSync(hugeFile, "GET https://api.example.com/x\n" + "#".repeat(5 * 1024 * 1024 + 128), "utf8");
    await assert.rejects(
      () => ingestHttpFile({ source: hugeFile, cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("ingestHttpFile probes live loopback server with ephemeral @apiToken and passes/fails verifyContract round-trip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-http-file-live-"));
  const ephemeralToken = "EPHEMERAL_HTTP_FILE_TOKEN_987";
  const observedAuthHeaders: string[] = [];
  const observedQueryTokens: string[] = [];

  const goodServer = await startServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (typeof req.headers["authorization"] === "string") {
      observedAuthHeaders.push(req.headers["authorization"]);
    }
    const qTok = url.searchParams.get("token");
    if (qTok) {
      observedQueryTokens.push(qTok);
    }

    if (req.method === "GET" && url.pathname === "/v1/items" && url.searchParams.get("limit") === "5") {
      if (req.headers["x-tenant"] !== "acme") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing tenant" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: 2, items: [{ id: 1, name: "Widget" }] }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/health-text") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("service-healthy-ok\n");
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/items") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { name?: string };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 42, name: parsed.name || "" }));
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  const brokenServer = await startServer((_req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "broken" }));
  });

  try {
    const httpDoc = [
      `@baseUrl = ${goodServer.baseUrl}`,
      `@apiToken = ${ephemeralToken}`,
      "",
      "### List Items",
      "GET {{baseUrl}}/v1/items?limit=5&token={{apiToken}} HTTP/1.1",
      "Authorization: Bearer {{apiToken}}",
      "X-Tenant: acme",
      "",
      "### Plain Text Health",
      "GET {{baseUrl}}/v1/health-text HTTP/1.1",
      "",
      "### Create Item",
      "POST {{baseUrl}}/v1/items HTTP/1.1",
      "Content-Type: application/json",
      "Authorization: Bearer {{apiToken}}",
      "",
      '{"name": "Gadget"}'
    ].join("\n");

    const ingested = await ingestHttpFile({
      source: httpDoc,
      includeMutating: true
    });

    assert.equal(ingested.invariants.length, 3);
    assert.equal(ingested.warnings.length, 0);

    // Ephemeral @apiToken WAS forwarded during live probe (in Authorization header AND query)
    assert.ok(observedAuthHeaders.includes(`Bearer ${ephemeralToken}`));
    assert.ok(observedQueryTokens.includes(ephemeralToken));

    // Synthesized expectations from live JSON (200 + 201) and plain-text responses
    assert.equal(ingested.invariants[0].expected.status, 200);
    assert.equal(ingested.invariants[0].expected.jsonSchema?.type, "object");
    assert.deepEqual(ingested.invariants[0].expected.jsonSubset, {
      ok: true,
      count: 2,
      items: [{ id: 1, name: "Widget" }]
    });
    assert.deepEqual(ingested.invariants[0].tags, ["api", "http-file", "get"]);

    assert.equal(ingested.invariants[1].expected.status, 200);
    assert.deepEqual(ingested.invariants[1].expected.bodyContains, ["service-healthy-ok"]);

    assert.equal(ingested.invariants[2].expected.status, 201);
    assert.deepEqual(ingested.invariants[2].expected.jsonSubset, { id: 42, name: "Gadget" });
    assert.deepEqual(ingested.invariants[2].tags, ["api", "http-file", "post"]);

    // Build validated contract and confirm ZERO secret leakage
    const contract = makeDefaultContract({ name: "http-file-live", domain: "api", source: "http-file" });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;
    assert.equal(validateContract(contract).ok, true);

    const specMd = buildSpecMarkdown(contract);
    assert.equal(JSON.stringify(contract).includes(ephemeralToken), false);
    assert.equal(specMd.includes(ephemeralToken), false);

    // verifyContract fails on broken server
    const failReport = await verifyContract(contract, {
      target: brokenServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(failReport.gate.status, "fail");
    assert.equal(failReport.hard.failed, 3);

    // verifyContract passes on matching/fixed server
    const passReport = await verifyContract(contract, {
      target: goodServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(passReport.gate.status, "pass", JSON.stringify(passReport.results));
    assert.equal(passReport.passed, 3);
    assert.equal(passReport.total, 3);
  } finally {
    await stopServer(goodServer.server);
    await stopServer(brokenServer.server);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("ingestHttpFile supports auth-gated live probing via @apiToken & URL userinfo, baseUrl override, array JSON, and 204 responses", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-http-file-auth-"));
  const bearerSecret = "AUTH_GATE_BEARER_555";
  const basicUser = "probeuser";
  const basicPass = "PROB_BASIC_PASS_666";
  const expectedBasic = `Basic ${Buffer.from(`${basicUser}:${basicPass}`, "utf8").toString("base64")}`;

  const authServer = await startServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/protected-list") {
      if (req.headers["authorization"] !== `Bearer ${bearerSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 1, label: "alpha" }, { id: 2, label: "beta" }]));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/basic-check") {
      if (req.headers["authorization"] !== expectedBasic) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing basic auth" }));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const httpDoc = [
      `@apiToken = ${bearerSecret}`,
      "",
      "### Protected Array Endpoint",
      "GET /v1/protected-list HTTP/1.1",
      "Host: prod.example.com",
      "Authorization: Bearer {{apiToken}}",
      "",
      "### Basic Auth 204 Endpoint",
      `GET https://${basicUser}:${basicPass}@prod.example.com/v1/basic-check HTTP/1.1`
    ].join("\n");

    const ingested = await ingestHttpFile({
      source: httpDoc,
      baseUrl: authServer.baseUrl
    });

    assert.equal(ingested.invariants.length, 2);
    assert.equal(ingested.warnings.length, 0);

    // Protected endpoint returned 200 array JSON (not 401!) because @apiToken was forwarded ephemerally
    assert.equal(ingested.invariants[0].expected.status, 200);
    assert.equal(ingested.invariants[0].expected.jsonSchema?.type, "array");
    assert.equal(ingested.invariants[0].expected.jsonSubset, undefined);
    // Stale `Host: prod.example.com` is omitted from persisted invariant headers
    assert.equal(ingested.invariants[0].input.headers?.["Host"], undefined);

    // Basic auth from URL userinfo returned 204 No Content cleanly
    assert.equal(ingested.invariants[1].expected.status, 204);
    assert.equal(ingested.invariants[1].expected.bodyContains, undefined);

    const contract = makeDefaultContract({ name: "http-file-auth-gate", domain: "api", source: "http-file" });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;
    assert.equal(validateContract(contract).ok, true);

    const serialized = JSON.stringify(contract) + buildSpecMarkdown(contract);
    assert.equal(serialized.includes(bearerSecret), false);
    assert.equal(serialized.includes(basicPass), false);
    assert.equal(serialized.includes(expectedBasic), false);

    // verifyContract with runtime auth header passes the protected invariant
    const protectedContract = { ...contract, invariants: [ingested.invariants[0]] };
    const passAuth = await verifyContract(protectedContract, {
      target: authServer.baseUrl,
      cwd: tmpDir,
      strict: true,
      headers: { Authorization: `Bearer ${bearerSecret}` }
    });
    assert.equal(passAuth.gate.status, "pass", JSON.stringify(passAuth.results));

    // verifyContract without auth header fails with 401 vs 200
    const failNoAuth = await verifyContract(protectedContract, {
      target: authServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(failNoAuth.gate.status, "fail");
  } finally {
    await stopServer(authServer.server);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
