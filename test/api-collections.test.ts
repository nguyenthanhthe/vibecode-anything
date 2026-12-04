import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import {
  importInsomniaExport,
  ingestBrunoCollection,
  isBrunoCollectionDir,
  isBrunoFileText,
  isInsomniaExportDoc,
  parseBrunoFile
} from "../dist/ingestors/api-collections.js";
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

function readJsonBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

test("isInsomniaExportDoc identifies Insomnia v4+ exports and rejects non-Insomnia or prototype-polluted docs", () => {
  assert.equal(
    isInsomniaExportDoc({
      _type: "export",
      __export_format: 4,
      resources: [
        { _id: "wrk_1", _type: "workspace", name: "API" },
        { _id: "req_1", _type: "request", method: "GET", url: "https://api.example.com/health" }
      ]
    }),
    true
  );

  assert.equal(
    isInsomniaExportDoc({
      _type: "export",
      __export_format: 5,
      resources: [{ _id: "env_1", _type: "environment", data: { baseUrl: "https://example.com" } }]
    }),
    true
  );

  // Prototype-polluting payload via JSON.parse must not crash or mutate Object.prototype
  const polluted = JSON.parse(
    '{"__proto__":{"insomniaPolluted":true},"_type":"export","__export_format":4,"resources":[{"_type":"request","url":"https://example.com"}]}'
  ) as unknown;
  assert.equal(isInsomniaExportDoc(polluted), true);
  assert.equal(({} as Record<string, unknown>).insomniaPolluted, undefined);

  // Null-prototype object works cleanly
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    _type: "export",
    __export_format: 4,
    resources: [{ _type: "base_environment", data: {} }]
  });
  assert.equal(isInsomniaExportDoc(nullProto), true);

  // Negative cases
  assert.equal(isInsomniaExportDoc(null), false);
  assert.equal(isInsomniaExportDoc([]), false);
  assert.equal(isInsomniaExportDoc("export"), false);
  assert.equal(isInsomniaExportDoc({ _type: "export", __export_format: 3, resources: [{ _type: "request" }] }), false);
  assert.equal(isInsomniaExportDoc({ _type: "export", __export_format: 4, resources: [] }), false);
  assert.equal(isInsomniaExportDoc({ _type: "export", __export_format: 4, resources: [{ _type: "other" }] }), false);
  assert.equal(
    isInsomniaExportDoc({ openapi: "3.0.3", paths: {}, _type: "export", __export_format: 4, resources: [{ _type: "request" }] }),
    false
  );
  assert.equal(
    isInsomniaExportDoc({ info: { name: "Postman" }, item: [], _type: "export", __export_format: 4, resources: [{ _type: "request" }] }),
    false
  );
  assert.equal(
    isInsomniaExportDoc({ log: { entries: [] }, _type: "export", __export_format: 4, resources: [{ _type: "request" }] }),
    false
  );
});

test("isBrunoFileText and isBrunoCollectionDir detect Bruno inputs and reject other formats", () => {
  const validBru = [
    "\uFEFF// Bruno sample",
    "meta {",
    "  name: Health Check",
    "  type: http",
    "  seq: 1",
    "}",
    "",
    "get {",
    "  url: {{baseUrl}}/health",
    "  body: none",
    "}"
  ].join("\r\n");

  assert.equal(isBrunoFileText(validBru), true);
  assert.equal(isBrunoFileText(""), false);
  assert.equal(isBrunoFileText('{"meta":{"name":"x"},"get":{"url":"https://example.com"}}'), false);
  assert.equal(isBrunoFileText("curl https://api.example.com/health"), false);
  assert.equal(isBrunoFileText("type Query {\n  health: String\n}\n"), false);
  assert.equal(isBrunoFileText("schema {\n  query: Query\n}\n"), false);
  assert.equal(isBrunoFileText("openapi: 3.0.3\npaths:\n  /health:\n    get: {}\n"), false);
  assert.equal(isBrunoFileText("<!DOCTYPE html><html><body>meta { } get { url: / }</body></html>"), false);
  assert.equal(isBrunoFileText("meta {\n  name: Missing method\n}\n"), false);
  assert.equal(isBrunoFileText("get {\n  url: https://example.com\n}\n"), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bruno-detect-"));
  try {
    const dirWithJson = path.join(tmpDir, "with-bruno-json");
    const dirWithBru = path.join(tmpDir, "with-bru-only");
    const dirEmpty = path.join(tmpDir, "empty");
    const dirNodeModulesOnly = path.join(tmpDir, "nm-only");

    fs.mkdirSync(dirWithJson, { recursive: true });
    fs.writeFileSync(path.join(dirWithJson, "bruno.json"), JSON.stringify({ version: "1", name: "Demo", type: "collection" }));

    fs.mkdirSync(dirWithBru, { recursive: true });
    fs.writeFileSync(path.join(dirWithBru, "health.bru"), validBru);

    fs.mkdirSync(dirEmpty, { recursive: true });

    fs.mkdirSync(path.join(dirNodeModulesOnly, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(dirNodeModulesOnly, "node_modules", "ignored.bru"), validBru);

    assert.equal(isBrunoCollectionDir(dirWithJson), true);
    assert.equal(isBrunoCollectionDir(dirWithBru), true);
    assert.equal(isBrunoCollectionDir(dirEmpty), false);
    assert.equal(isBrunoCollectionDir(dirNodeModulesOnly), false);
    assert.equal(isBrunoCollectionDir(path.join(tmpDir, "does-not-exist")), false);
    assert.equal(isBrunoCollectionDir(path.join(dirWithBru, "health.bru")), false);
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("parseBrunoFile parses nested blocks, comments, ~disabled entries, assertions, GraphQL, and enforces 2MB cap", () => {
  const bruText = [
    "\uFEFF// Leading comment",
    "meta {",
    "  name: Create User // inline comment",
    "  type: http",
    "  seq: 2",
    "}",
    "",
    "post {",
    "  url: http://127.0.0.1:4000/v1/users?tenant=acme&token=SECRET_URL_QP",
    "  body: json",
    "  auth: bearer",
    "}",
    "",
    "params:query {",
    "  role: admin",
    "  ~disabled: true",
    "  api_key: SECRET_QP_LEAK",
    "}",
    "",
    "headers {",
    "  Accept: application/json",
    "  X-Tenant: acme // keep header value",
    "  ~X-Disabled: nope",
    "  Authorization: Bearer SECRET_BEARER_HEADER",
    "}",
    "",
    "auth:bearer {",
    "  token: SECRET_AUTH_BLOCK_TOKEN",
    "}",
    "",
    "vars:pre-request {",
    "  region: us-east",
    "  ~oldRegion: eu-west",
    "  apiToken: SECRET_PREREQ_TOKEN",
    "}",
    "",
    "body:json {",
    "  {",
    '    "name": "Alice",',
    '    "nested": {',
    '      "url": "https://example.com//not-a-comment",',
    '      "note": "brace } inside string"',
    "    }",
    "  }",
    "}",
    "",
    "assert {",
    "  res.status: eq 201",
    "  res.body.ok: eq true",
    "  ~res.status: eq 500",
    "}"
  ].join("\r\n");

  const parsed = parseBrunoFile(bruText);
  assert.deepEqual(parsed.meta, { name: "Create User", type: "http", seq: 2 });
  assert.equal(parsed.method, "POST");
  assert.equal(parsed.url, "http://127.0.0.1:4000/v1/users?tenant=acme");
  assert.equal(parsed.headers["Accept"], "application/json");
  assert.equal(parsed.headers["X-Tenant"], "acme");
  assert.equal(parsed.headers["X-Disabled"], undefined);
  assert.equal(parsed.headers["Authorization"], undefined);
  assert.equal(parsed.query["tenant"], "acme");
  assert.equal(parsed.query["role"], "admin");
  assert.equal(parsed.query["disabled"], undefined);
  assert.equal(parsed.query["api_key"], undefined);
  assert.equal(parsed.bodyType, "json");
  assert.deepEqual(parsed.body, {
    name: "Alice",
    nested: {
      url: "https://example.com//not-a-comment",
      note: "brace } inside string"
    }
  });
  assert.deepEqual(parsed.vars, { region: "us-east" });
  assert.equal(parsed.hasAuth, true);
  assert.deepEqual(parsed.assertions, [
    { expr: "res.status", op: "eq", value: 201 },
    { expr: "res.body.ok", op: "eq", value: true }
  ]);

  const serialized = JSON.stringify(parsed);
  assert.equal(serialized.includes("SECRET_URL_QP"), false);
  assert.equal(serialized.includes("SECRET_QP_LEAK"), false);
  assert.equal(serialized.includes("SECRET_BEARER_HEADER"), false);
  assert.equal(serialized.includes("SECRET_AUTH_BLOCK_TOKEN"), false);
  assert.equal(serialized.includes("SECRET_PREREQ_TOKEN"), false);

  // GraphQL .bru with body:graphql + body:graphql:vars
  const gqlParsed = parseBrunoFile(
    [
      "meta {",
      "  name: Get Profile",
      "  type: graphql",
      "}",
      "post {",
      "  url: https://api.example.com/graphql",
      "  body: graphql",
      "}",
      "body:graphql {",
      "  query GetProfile($id: ID!) {",
      "    user(id: $id) {",
      "      name",
      "    }",
      "  }",
      "}",
      "body:graphql:vars {",
      '  { "id": "u-1" }',
      "}"
    ].join("\n")
  );
  assert.equal(gqlParsed.bodyType, "graphql");
  assert.ok(typeof gqlParsed.body === "string" && gqlParsed.body.includes("query GetProfile"));
  assert.deepEqual(gqlParsed.graphqlVariables, { id: "u-1" });
  assert.equal(gqlParsed.hasAuth, false);

  // Plain text body block with indented text
  const textParsed = parseBrunoFile(
    [
      "meta {",
      "  name: Raw Note",
      "}",
      "post {",
      "  url: https://api.example.com/notes",
      "  body: text",
      "}",
      "body:text {",
      "  Hello // keep literal text",
      "  Line 2",
      "}"
    ].join("\n")
  );
  assert.equal(textParsed.bodyType, "text");
  assert.equal(textParsed.body, "Hello // keep literal text\nLine 2");

  // Oversized > 2 MB throws VibecodeError("CONTRACT_INVALID")
  const oversized = `meta {\n  name: Big\n}\nget {\n  url: https://example.com\n}\nbody:text {\n${"a".repeat(2 * 1024 * 1024 + 64)}\n}\n`;
  assert.throws(
    () => parseBrunoFile(oversized),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("importInsomniaExport handles JSON & YAML, folders, {{ _.baseUrl }} vars, mutating toggle, and live verifyContract roundtrip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-insomnia-e2e-"));
  let refServer: http.Server | null = null;
  let brokenServer: http.Server | null = null;

  try {
    const ref = await startServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "insomnia-demo" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/users" && url.searchParams.get("tenant") === "acme") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [{ id: 1, name: "Alice" }], tenant: "acme" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/users") {
        const raw = await readJsonBody(req);
        const parsed = JSON.parse(raw) as { name?: string };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ created: true, name: parsed.name }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    refServer = ref.server;

    const broken = await startServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, broken: true }));
    });
    brokenServer = broken.server;

    const insomniaJson = {
      _type: "export",
      __export_format: 4,
      resources: [
        { _id: "wrk_1", _type: "workspace", parentId: null, name: "Acme Insomnia" },
        {
          _id: "env_base",
          _type: "environment",
          parentId: "wrk_1",
          name: "Base Environment",
          data: { baseUrl: ref.baseUrl, tenant: "acme" }
        },
        { _id: "fld_core", _type: "request_group", parentId: "wrk_1", name: "Core" },
        { _id: "fld_users", _type: "request_group", parentId: "fld_core", name: "Users" },
        {
          _id: "req_users",
          _type: "request",
          parentId: "fld_users",
          name: "List Users",
          method: "GET",
          metaSortKey: 2,
          url: "{{ _.baseUrl }}/v1/users",
          parameters: [
            { name: "tenant", value: "{{ tenant }}" },
            { name: "skipMe", value: "x", disabled: true }
          ],
          headers: [{ name: "Accept", value: "application/json" }]
        },
        {
          _id: "req_health",
          _type: "request",
          parentId: "fld_core",
          name: "Health",
          method: "GET",
          metaSortKey: 1,
          url: "{{ _.baseUrl }}/v1/health"
        },
        {
          _id: "req_create",
          _type: "request",
          parentId: "fld_users",
          name: "Create User",
          method: "POST",
          metaSortKey: 3,
          url: "{{ _.baseUrl }}/v1/users",
          body: { mimeType: "application/json", text: '{"name":"Bob"}' }
        }
      ]
    };

    const jsonPath = path.join(tmpDir, "insomnia-v4.json");
    fs.writeFileSync(jsonPath, `\uFEFF${JSON.stringify(insomniaJson, null, 2)}`, "utf8");

    // 1. Default live ingest skips POST and orders deterministically by metaSortKey
    const liveSafe = await importInsomniaExport(jsonPath);
    assert.equal(liveSafe.domain, "api");
    assert.equal(liveSafe.invariants.length, 2);
    assert.equal(liveSafe.invariants[0].input.path, "/v1/health");
    assert.equal(liveSafe.invariants[1].input.path, "/v1/users");
    assert.deepEqual(liveSafe.invariants[1].input.query, { tenant: "acme" });
    assert.ok(liveSafe.invariants[1].description.includes("Core / Users"));
    assert.ok(liveSafe.invariants[1].tags.includes("users"));
    assert.equal(liveSafe.invariants[0].expected.status, 200);
    assert.deepEqual(liveSafe.invariants[0].expected.jsonSubset, { ok: true, service: "insomnia-demo" });
    assert.ok(
      liveSafe.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("Skipped 1 mutating"))
    );

    // Roundtrip verifyContract: passes against reference server, fails against broken mutant
    const contract = makeDefaultContract({
      name: "insomnia-roundtrip",
      domain: "api",
      source: "insomnia"
    });
    contract.target.sources = liveSafe.sources;
    contract.invariants = liveSafe.invariants;
    assert.equal(validateContract(contract).ok, true);

    const passReport = await verifyContract(contract, { target: ref.baseUrl });
    assert.equal(passReport.gate.passed, true);
    assert.equal(passReport.hard.passed, 2);

    const failReport = await verifyContract(contract, { target: broken.baseUrl });
    assert.equal(failReport.gate.passed, false);
    assert.equal(failReport.hard.failed, 2);

    // 2. includeMutating: true includes POST and probes 201 response
    const liveAll = await importInsomniaExport(jsonPath, { includeMutating: true });
    assert.equal(liveAll.invariants.length, 3);
    assert.equal(liveAll.invariants[2].input.method, "POST");
    assert.equal(liveAll.invariants[2].expected.status, 201);
    assert.deepEqual(liveAll.invariants[2].expected.jsonSubset, { created: true, name: "Bob" });

    // 3. YAML export (file & inline) in offline mode
    const insomniaYaml = [
      "_type: export",
      "__export_format: 4",
      "resources:",
      "  - _id: wrk_yaml",
      "    _type: workspace",
      "    name: YAML Demo",
      "  - _id: env_yaml",
      "    _type: base_environment",
      "    data:",
      "      baseUrl: https://yaml.example.com",
      "  - _id: fld_yaml",
      "    _type: request_group",
      "    name: Catalog",
      "  - _id: req_yaml_1",
      "    _type: request",
      "    parentId: fld_yaml",
      "    name: Get Items",
      "    method: GET",
      "    url: '{{ _.baseUrl }}/items'"
    ].join("\n");

    const yamlPath = path.join(tmpDir, "insomnia-v4.yaml");
    fs.writeFileSync(yamlPath, insomniaYaml, "utf8");

    const yamlFileRes = await importInsomniaExport(yamlPath, { offline: true });
    assert.equal(yamlFileRes.invariants.length, 1);
    assert.equal(yamlFileRes.invariants[0].input.path, "/items");
    assert.equal(yamlFileRes.invariants[0].expected.status, 200);
    assert.equal(yamlFileRes.sources[0].meta.baseUrl, "https://yaml.example.com");
    assert.ok(yamlFileRes.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    const yamlInlineRes = await importInsomniaExport(insomniaYaml, { offline: true });
    assert.equal(yamlInlineRes.invariants.length, 1);
    assert.equal(yamlInlineRes.sources[0].ref, "https://yaml.example.com");
  } finally {
    if (refServer) await stopServer(refServer);
    if (brokenServer) await stopServer(brokenServer);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("ingestBrunoCollection handles single .bru, GraphQL .bru, multi-file collection dir + environments, and live verifyContract roundtrip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-bruno-e2e-"));
  let refServer: http.Server | null = null;
  let brokenServer: http.Server | null = null;

  try {
    const ref = await startServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "healthy", env: url.searchParams.get("env") }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/graphql") {
        const raw = await readJsonBody(req);
        const body = JSON.parse(raw) as { query?: string; variables?: { limit?: number } };
        if (body.query?.includes("books") && body.variables?.limit === 2) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { books: [{ id: 1, title: "Dune" }, { id: 2, title: "Neuromancer" }] } }));
          return;
        }
      }
      if (req.method === "POST" && url.pathname === "/api/items") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: 99 }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    refServer = ref.server;

    const broken = await startServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "down" }));
    });
    brokenServer = broken.server;

    // 1. Multi-file Bruno collection directory
    const colDir = path.join(tmpDir, "my-bruno-collection");
    fs.mkdirSync(path.join(colDir, "environments"), { recursive: true });
    fs.mkdirSync(path.join(colDir, "health"), { recursive: true });
    fs.mkdirSync(path.join(colDir, "graphql"), { recursive: true });
    fs.mkdirSync(path.join(colDir, "node_modules", "bad-pkg"), { recursive: true });

    fs.writeFileSync(
      path.join(colDir, "bruno.json"),
      JSON.stringify({ version: "1", name: "Bruno Live Suite", type: "collection" })
    );
    fs.writeFileSync(
      path.join(colDir, "environments", "local.bru"),
      [
        "vars {",
        `  baseUrl: ${ref.baseUrl}`,
        "  stage: local",
        "  hiddenKey: SECRET_ENV_VAR_VALUE",
        "}",
        "",
        "vars:secret [",
        "  hiddenKey",
        "]"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(colDir, "health", "status.bru"),
      [
        "meta {",
        "  name: API Status",
        "  type: http",
        "  seq: 1",
        "}",
        "get {",
        "  url: {{baseUrl}}/api/status",
        "}",
        "params:query {",
        "  env: {{stage}}",
        "  ~ignored: 1",
        "}",
        "assert {",
        "  res.status: eq 200",
        "}"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(colDir, "graphql", "list-books.bru"),
      [
        "meta {",
        "  name: List Books",
        "  type: graphql",
        "  seq: 1",
        "}",
        "post {",
        "  url: {{baseUrl}}/graphql",
        "  body: graphql",
        "}",
        "body:graphql {",
        "  query ListBooks($limit: Int) {",
        "    books(limit: $limit) {",
        "      id",
        "      title",
        "    }",
        "  }",
        "}",
        "body:graphql:vars {",
        '  { "limit": 2 }',
        "}",
        "assert {",
        "  res.status: eq 200",
        "}"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(colDir, "create-item.bru"),
      [
        "meta {",
        "  name: Create Item",
        "  type: http",
        "  seq: 2",
        "}",
        "post {",
        "  url: {{baseUrl}}/api/items",
        "  body: json",
        "}",
        "body:json {",
        '  { "title": "Widget" }',
        "}",
        "assert {",
        "  res.status: eq 201",
        "}"
      ].join("\n")
    );
    // Ignored file inside node_modules
    fs.writeFileSync(
      path.join(colDir, "node_modules", "bad-pkg", "evil.bru"),
      "meta {\n  name: Evil\n}\nget {\n  url: http://127.0.0.1:1/evil\n}\n"
    );

    const colResult = await ingestBrunoCollection(colDir);
    assert.equal(colResult.domain, "api");
    assert.equal(colResult.sources[0].meta.collectionName, "Bruno Live Suite");
    assert.equal(colResult.sources[0].meta.baseUrl, ref.baseUrl);
    // REST GET + read-only GraphQL query emitted; mutating REST POST skipped
    assert.equal(colResult.invariants.length, 2);
    assert.equal(JSON.stringify(colResult).includes("SECRET_ENV_VAR_VALUE"), false);
    assert.equal(JSON.stringify(colResult).includes("Evil"), false);
    assert.ok(colResult.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("Skipped 1 mutating")));

    const gqlInv = colResult.invariants.find((inv) => inv.tags.includes("graphql"));
    assert.ok(gqlInv, "expected GraphQL invariant to be emitted");
    assert.equal(gqlInv.input.method, "POST");
    assert.equal(gqlInv.input.path, "/graphql");
    assert.deepEqual((gqlInv.input.body as Record<string, unknown>).variables, { limit: 2 });

    // Roundtrip verifyContract against reference server & broken mutant
    const contract = makeDefaultContract({
      name: "bruno-roundtrip",
      domain: "api",
      source: "bruno"
    });
    contract.target.sources = colResult.sources;
    contract.invariants = colResult.invariants;
    assert.equal(validateContract(contract).ok, true);

    const passReport = await verifyContract(contract, { target: ref.baseUrl });
    assert.equal(passReport.gate.passed, true);
    assert.equal(passReport.hard.passed, 2);

    const failReport = await verifyContract(contract, { target: broken.baseUrl });
    assert.equal(failReport.gate.passed, false);
    assert.equal(failReport.hard.failed, 2);

    // 2. Single inline .bru file with custom assert status (offline)
    const inlineBru = [
      "meta {",
      "  name: Create Offline",
      "  type: http",
      "}",
      "post {",
      "  url: https://offline.example.com/api/items",
      "  body: json",
      "}",
      "body:json {",
      '  { "name": "Demo" }',
      "}",
      "assert {",
      "  res.status: eq 201",
      "  res.body.ok: eq true",
      "}"
    ].join("\n");

    const singleRes = await ingestBrunoCollection(inlineBru, { offline: true, includeMutating: true });
    assert.equal(singleRes.invariants.length, 1);
    assert.equal(singleRes.invariants[0].expected.status, 201);
    assert.deepEqual(singleRes.invariants[0].expected.jsonPaths, [{ path: "$.ok", equals: true }]);
  } finally {
    if (refServer) await stopServer(refServer);
    if (brokenServer) await stopServer(brokenServer);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("Adversarial security & robustness: zero secret leaks, UTF-8 BOM, prototype pollution isolation, and 100-request DoS cap", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-collections-adv-"));
  try {
    const secrets = [
      "SECRET_INSOMNIA_AUTH_HDR",
      "SECRET_INSOMNIA_XAPIKEY",
      "SECRET_INSOMNIA_COOKIE",
      "SECRET_INSOMNIA_PROXY_AUTH",
      "SECRET_INSOMNIA_XAUTH_TOK",
      "SECRET_INSOMNIA_CUSTOM_SECRET_HDR",
      "SECRET_INSOMNIA_AUTH_OBJ",
      "SECRET_INSOMNIA_ENV_TOKEN",
      "SECRET_INSOMNIA_ENV_PASS",
      "SECRET_INSOMNIA_URL_USER",
      "SECRET_INSOMNIA_URL_PASS",
      "SECRET_INSOMNIA_QP_TOKEN",
      "SECRET_INSOMNIA_OPT_HDR",
      "SECRET_BRUNO_BEARER",
      "SECRET_BRUNO_BASIC_USER",
      "SECRET_BRUNO_BASIC_PASS",
      "SECRET_BRUNO_APIKEY_VAL",
      "SECRET_BRUNO_HDR_AUTH",
      "SECRET_BRUNO_HDR_PASS",
      "SECRET_BRUNO_VAR_SECRET",
      "SECRET_BRUNO_URL_USER",
      "SECRET_BRUNO_URL_PASS",
      "SECRET_BRUNO_QP_KEY"
    ];

    // 1. Insomnia adversarial export with secrets + prototype pollution + 100 requests + UTF-8 BOM
    const hundredRequests = Array.from({ length: 100 }, (_, i) => ({
      _id: `req_${i}`,
      _type: "request",
      name: `Endpoint ${i}`,
      method: "GET",
      metaSortKey: i,
      url:
        i === 0
          ? `http://${secrets[9]}:${secrets[10]}@127.0.0.1:1/v1/secret-check?access_token=${secrets[11]}&safe=1`
          : `http://127.0.0.1:1/v1/item/${i}`,
      authentication: { type: "bearer", token: secrets[6] },
      headers: [
        { name: "Authorization", value: `Bearer ${secrets[0]}` },
        { name: "X-API-Key", value: secrets[1] },
        { name: "Cookie", value: `sid=${secrets[2]}` },
        { name: "Proxy-Authorization", value: `Basic ${secrets[3]}` },
        { name: "X-Auth-Token", value: secrets[4] },
        { name: "X-Secret-Header", value: secrets[5] },
        { name: "X-Env-Leak", value: "{{ _.apiToken }}" },
        { name: "__proto__", value: "pollute" },
        { name: "Accept", value: "application/json" }
      ],
      parameters: [
        { name: "password", value: secrets[8] },
        { name: "constructor", value: "pollute" }
      ]
    }));

    const advInsomniaRaw = `\uFEFF${JSON.stringify({
      __proto__: { pollutedInsomniaRoot: true },
      _type: "export",
      __export_format: 4,
      resources: [
        {
          _id: "env_1",
          _type: "environment",
          data: {
            __proto__: { pollutedInsomniaEnv: true },
            constructor: "bad",
            prototype: "bad",
            apiToken: secrets[7],
            dbPassword: secrets[8],
            safeVar: "visible"
          }
        },
        ...hundredRequests
      ]
    })}`;

    // Inject a failing fetchJson that echoes URL to test error diagnostic scrubbing too
    const insomniaRes = await importInsomniaExport(
      advInsomniaRaw,
      {
        headers: { Authorization: `Bearer ${secrets[12]}` }
      },
      {
        fetchJson: async (url) => {
          throw new Error(`ECONNREFUSED ${url} token=${secrets[0]} opt=${secrets[12]}`);
        }
      }
    );

    assert.equal(insomniaRes.invariants.length, 50, "Insomnia 100-request export must cap at 50");
    assert.ok(insomniaRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("maximum of 50")));
    assert.equal(({} as Record<string, unknown>).pollutedInsomniaRoot, undefined);
    assert.equal(({} as Record<string, unknown>).pollutedInsomniaEnv, undefined);

    const insomniaDump = JSON.stringify(insomniaRes);
    for (const s of secrets) {
      assert.equal(insomniaDump.includes(s), false, `Insomnia output leaked secret: ${s}`);
    }

    // 2. Bruno adversarial directory with secrets + prototype pollution + 100 .bru files + UTF-8 BOM
    const brunoAdvDir = path.join(tmpDir, "bruno-adv");
    fs.mkdirSync(path.join(brunoAdvDir, "environments"), { recursive: true });
    fs.writeFileSync(
      path.join(brunoAdvDir, "bruno.json"),
      JSON.stringify({ version: "1", name: "Adv Bruno", type: "collection" })
    );
    fs.writeFileSync(
      path.join(brunoAdvDir, "environments", "adv.bru"),
      [
        "\uFEFFvars {",
        "  baseUrl: https://adv.example.com",
        "  __proto__: bad",
        `  customSecret: ${secrets[19]}`,
        "}",
        "vars:secret [",
        "  customSecret",
        "]"
      ].join("\r\n")
    );

    for (let i = 0; i < 100; i += 1) {
      const bruContent =
        i === 0
          ? [
              "\uFEFFmeta {",
              "  name: Secret Request",
              "  seq: 1",
              "}",
              "get {",
              `  url: http://${secrets[20]}:${secrets[21]}@adv.example.com/v1/secret?api_key=${secrets[22]}&ok=1`,
              "  auth: bearer",
              "}",
              "headers {",
              `  Authorization: Bearer ${secrets[17]}`,
              `  X-User-Password: ${secrets[18]}`,
              "  X-Custom-Secret-Ref: {{customSecret}}",
              "  __proto__: bad",
              "  Accept: application/json",
              "}",
              "auth:bearer {",
              `  token: ${secrets[13]}`,
              "}",
              "auth:basic {",
              `  username: ${secrets[14]}`,
              `  password: ${secrets[15]}`,
              "}",
              "auth:apikey {",
              "  key: X-API-Key",
              `  value: ${secrets[16]}`,
              "}"
            ].join("\r\n")
          : `meta {\n  name: Req ${i}\n  seq: ${i + 1}\n}\nget {\n  url: {{baseUrl}}/v1/r/${i}\n}\n`;
      fs.writeFileSync(path.join(brunoAdvDir, `req-${String(i).padStart(3, "0")}.bru`), bruContent);
    }

    const brunoRes = await ingestBrunoCollection(brunoAdvDir, { offline: true });
    assert.equal(brunoRes.invariants.length, 50, "Bruno 100-request dir must cap at 50");
    assert.ok(brunoRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("maximum of 50")));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    const brunoDump = JSON.stringify(brunoRes);
    for (const s of secrets) {
      assert.equal(brunoDump.includes(s), false, `Bruno output leaked secret: ${s}`);
    }
    assert.equal(brunoRes.invariants[0].input.headers?.["Accept"], "application/json");
    assert.equal(brunoRes.invariants[0].input.headers?.["X-Custom-Secret-Ref"], undefined);
    assert.deepEqual(brunoRes.invariants[0].input.query, { ok: "1" });
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("Text/HTML live probes emit bodyContains, GraphQL mutations obey includeMutating, and invalid inputs throw VibecodeError", async () => {
  const { server, baseUrl } = await startServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/status.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Service Ready</h1>\n");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  try {
    const insomniaHtml = JSON.stringify({
      _type: "export",
      __export_format: 4,
      resources: [
        { _id: "req_html", _type: "request", name: "Status Page", method: "GET", url: `${baseUrl}/status.html` }
      ]
    });
    const htmlRes = await importInsomniaExport(insomniaHtml);
    assert.equal(htmlRes.invariants.length, 1);
    assert.equal(htmlRes.invariants[0].expected.status, 200);
    assert.deepEqual(htmlRes.invariants[0].expected.bodyContains, ["<h1>Service Ready</h1>"]);

    const gqlMutationBru = [
      "meta {",
      "  name: Delete Book",
      "  type: graphql",
      "}",
      "post {",
      "  url: https://api.example.com/graphql",
      "  body: graphql",
      "}",
      "body:graphql {",
      "  mutation DeleteBook($id: ID!) {",
      "    deleteBook(id: $id) { ok }",
      "  }",
      "}"
    ].join("\n");

    const skippedMut = await ingestBrunoCollection(gqlMutationBru, { offline: true });
    assert.equal(skippedMut.invariants.length, 0);
    assert.ok(skippedMut.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING"));

    const includedMut = await ingestBrunoCollection(gqlMutationBru, { offline: true, includeMutating: true });
    assert.equal(includedMut.invariants.length, 1);
    assert.equal(includedMut.invariants[0].input.method, "POST");

    await assert.rejects(
      () => importInsomniaExport("non-existent-insomnia.json"),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );
    await assert.rejects(
      () => importInsomniaExport('{"openapi":"3.0.0","paths":{}}'),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
    await assert.rejects(
      () => ingestBrunoCollection("non-existent-request.bru"),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );
    await assert.rejects(
      () => ingestBrunoCollection("not a bruno file at all"),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
  } finally {
    await stopServer(server);
  }
});
