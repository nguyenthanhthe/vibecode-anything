import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { RequestListener, Server } from "node:http";
import type { ContractV02, Domain, Invariant } from "../dist/core/types.js";

import { parseYaml } from "../dist/core/yaml.js";
import { VibecodeError } from "../dist/core/errors.js";
import { detectDomain, ingest } from "../dist/ingestors/index.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import { verifyContract } from "../dist/oracles/index.js";
import { validateContract } from "../dist/core/schema.js";

function startServer(handler: RequestListener) {
  const server = http.createServer(handler);
  return new Promise<{ server: Server; baseUrl: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server: Server) {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

function mkTmp(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeContract(invariants: Invariant[], domain: Domain = "api"): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    target: { name: "yaml-openapi-test", domains: [domain], sources: [{ id: "src-1", kind: "openapi", ref: "openapi.yaml" }] },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants
  } as ContractV02;
}

function assertYamlInvalid(input: string, label: string) {
  assert.throws(
    () => parseYaml(input),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
    `Expected CONTRACT_INVALID for ${label}`
  );
}

test("parseYaml: document markers, comments, nested mappings, quoted keys, and sequences", () => {
  const yaml = [
    "\uFEFF%YAML 1.2",
    "# leading comment",
    "---",
    "openapi: 3.0.3 # inline comment",
    "info:",
    "  title: 'Pet''s #1 API' # comment after single-quoted string",
    '  note: "Line1\\nLine2\\t\\"quoted\\" \\\\ \\u0041 # not a comment" # real comment',
    "servers:",
    "- url: https://api.example.com/v1",
    "  description: Production server at https://api.example.com/v1#top",
    "paths:",
    '  "/users/{id}":',
    "    get:",
    "      parameters:",
    "        - name: id",
    "          in: path",
    "          required: true",
    "          schema:",
    "            type: integer",
    "            example: 42",
    "        - name: filter",
    "          in: query",
    "          schema: { type: string, enum: [active, archived] }",
    "      responses:",
    '        "200":',
    "          description: OK",
    "          content:",
    '            "application/json":',
    "              schema:",
    '                $ref: "#/components/schemas/User"',
    "...",
    "# trailing comment after document end"
  ].join("\r\n");

  const doc = parseYaml(yaml) as Record<string, unknown>;
  assert.equal(doc.openapi, "3.0.3");
  const info = doc.info as Record<string, unknown>;
  assert.equal(info.title, "Pet's #1 API");
  assert.equal(info.note, 'Line1\nLine2\t"quoted" \\ A # not a comment');

  const servers = doc.servers as Array<Record<string, unknown>>;
  assert.equal(servers.length, 1);
  assert.equal(servers[0].url, "https://api.example.com/v1");
  assert.equal(servers[0].description, "Production server at https://api.example.com/v1#top");

  const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;
  const getOp = paths["/users/{id}"].get;
  const params = getOp.parameters as Array<Record<string, unknown>>;
  assert.equal(params.length, 2);
  assert.deepEqual(params[0], {
    name: "id",
    in: "path",
    required: true,
    schema: { type: "integer", example: 42 }
  });
  assert.deepEqual(params[1], {
    name: "filter",
    in: "query",
    schema: { type: "string", enum: ["active", "archived"] }
  });

  const responses = getOp.responses as Record<string, Record<string, unknown>>;
  const content = responses["200"].content as Record<string, Record<string, unknown>>;
  assert.deepEqual(content["application/json"].schema, { $ref: "#/components/schemas/User" });
});

test("parseYaml: scalars (booleans, null, numbers, quoted strings, ISO dates, URLs, flow collections)", () => {
  const yaml = [
    "boolTrue: true",
    "boolFalse: false",
    "quotedBool: \"true\"",
    "singleQuotedBool: 'false'",
    "nullWord: null",
    "nullTilde: ~",
    "nullEmpty:",
    "quotedNull: \"null\"",
    "intPos: 42",
    "intNeg: -7",
    "intHex: 0x1a",
    "intOct: 0o17",
    "floatVal: 3.14",
    "floatSci: 1.5e-2",
    "quotedInt: \"123\"",
    "semver: 3.0.3",
    "isoDate: 2026-12-04",
    "isoTimestamp: 2026-12-04T04:25:12Z",
    "urlVal: https://api.example.com:8443/v2/items",
    "flowArr: [a, b, 1, true, \"123\", null, ~]",
    "flowObj: { type: string, required: [id, name], nested: { ok: true, empty: } }",
    "multilineFlow: [",
    "  first, # comment in flow",
    "  { key: \"val,with:punct\", list: [1, 2,] }",
    "]",
    "emptyMap: {}",
    "emptyList: []",
    "nestedList:",
    "  - - x",
    "    - y",
    "  - - z"
  ].join("\n");

  const doc = parseYaml(yaml) as Record<string, unknown>;
  assert.strictEqual(doc.boolTrue, true);
  assert.strictEqual(doc.boolFalse, false);
  assert.strictEqual(doc.quotedBool, "true");
  assert.strictEqual(doc.singleQuotedBool, "false");
  assert.strictEqual(doc.nullWord, null);
  assert.strictEqual(doc.nullTilde, null);
  assert.strictEqual(doc.nullEmpty, null);
  assert.strictEqual(doc.quotedNull, "null");
  assert.strictEqual(doc.intPos, 42);
  assert.strictEqual(doc.intNeg, -7);
  assert.strictEqual(doc.intHex, 26);
  assert.strictEqual(doc.intOct, 15);
  assert.strictEqual(doc.floatVal, 3.14);
  assert.strictEqual(doc.floatSci, 0.015);
  assert.strictEqual(doc.quotedInt, "123");
  assert.strictEqual(doc.semver, "3.0.3");
  assert.strictEqual(doc.isoDate, "2026-12-04");
  assert.strictEqual(doc.isoTimestamp, "2026-12-04T04:25:12Z");
  assert.strictEqual(doc.urlVal, "https://api.example.com:8443/v2/items");
  assert.deepEqual(doc.flowArr, ["a", "b", 1, true, "123", null, null]);
  assert.deepEqual(doc.flowObj, { type: "string", required: ["id", "name"], nested: { ok: true, empty: null } });
  assert.deepEqual(doc.multilineFlow, ["first", { key: "val,with:punct", list: [1, 2] }]);
  assert.deepEqual(doc.emptyMap, {});
  assert.deepEqual(doc.emptyList, []);
  assert.deepEqual(doc.nestedList, [["x", "y"], ["z"]]);
});

test("parseYaml: multiline literal (|, |-, |+) and folded (>, >-, >+) block scalars", () => {
  const yaml = [
    "litClip: | # keep single trailing newline",
    "  line 1",
    "  # literal hash preserved",
    "  line 2",
    "litStrip: |-",
    "  alpha",
    "  beta",
    "litKeep: |+",
    "  keep1",
    "  keep2",
    "",
    "foldClip: >",
    "  hello",
    "  world",
    "",
    "  second",
    "  para",
    "foldStrip: >-",
    "  one",
    "  two",
    "    indented",
    "  three",
    "foldKeep: >+",
    "  tail",
    "",
    "",
    "explicitIndent: |2",
    "    indented",
    "  normal",
    "seqBlock:",
    "  - |-",
    "    seq line 1",
    "    seq line 2",
    "  - -42"
  ].join("\n");

  const doc = parseYaml(yaml) as Record<string, unknown>;
  assert.equal(doc.litClip, "line 1\n# literal hash preserved\nline 2\n");
  assert.equal(doc.litStrip, "alpha\nbeta");
  assert.equal(doc.litKeep, "keep1\nkeep2\n\n");
  assert.equal(doc.foldClip, "hello world\nsecond para\n");
  assert.equal(doc.foldStrip, "one two\n  indented\nthree");
  assert.equal(doc.foldKeep, "tail\n\n\n");
  assert.equal(doc.explicitIndent, "  indented\nnormal\n");
  assert.deepEqual(doc.seqBlock, ["seq line 1\nseq line 2", -42]);
});

test("parseYaml: empty documents, root flow/scalars, and prototype pollution safety", () => {
  assert.equal(parseYaml(""), null);
  assert.equal(parseYaml("# only comment\n\n"), null);
  assert.equal(parseYaml("---\n...\n"), null);
  assert.deepEqual(parseYaml("--- [1, 2, 3]\n"), [1, 2, 3]);
  assert.deepEqual(parseYaml('{"openapi": "3.0.0", "paths": {}}'), { openapi: "3.0.0", paths: {} });

  const safe = parseYaml("__proto__:\n  polluted: true\nnormal: 1\n") as Record<string, unknown>;
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(safe.normal, 1);
  assert.deepEqual(Object.getOwnPropertyDescriptor(safe, "__proto__")?.value, { polluted: true });
});

test("parseYaml: rejects tabs, excessive nesting, oversized input, and malformed YAML with CONTRACT_INVALID", () => {
  // Tabs in indentation
  assertYamlInvalid("a:\n\tb: 1\n", "leading tab");
  assertYamlInvalid("a:\n  \t- item\n", "mixed space+tab");

  // Excessive nesting (> 32) in block mappings and flow arrays
  const deepBlock = Array.from({ length: 35 }, (_, i) => `${"  ".repeat(i)}k${i}:`).join("\n") + "\n" + "  ".repeat(35) + "leaf\n";
  assertYamlInvalid(deepBlock, "deep block nesting");
  assertYamlInvalid("[".repeat(35) + "1" + "]".repeat(35), "deep flow array nesting");
  assertYamlInvalid("{a: ".repeat(35) + "1" + "}".repeat(35), "deep flow object nesting");

  // Oversized input (> 4 MB)
  const huge = "a: " + "x".repeat(4 * 1024 * 1024 + 16);
  assertYamlInvalid(huge, "oversized input > 4 MB");

  // Malformed syntax
  assertYamlInvalid('a: "unterminated', "unterminated double quote");
  assertYamlInvalid("a: 'unterminated", "unterminated single quote");
  assertYamlInvalid('a: "\\z"', "invalid escape sequence");
  assertYamlInvalid('a: "ok" trailing', "trailing garbage after quoted string");
  assertYamlInvalid("a: [1, 2", "unterminated flow array");
  assertYamlInvalid("a: { b: 1", "unterminated flow object");
  assertYamlInvalid("a: [1, 2}", "mismatched flow delimiter");
  assertYamlInvalid("a: [1, 2] extra", "trailing garbage after flow array");
  assertYamlInvalid("a: [1,, 2]", "double comma in flow array");
  assertYamlInvalid("a: b: c", "unquoted colon-space in plain value");
  assertYamlInvalid("a:\n    b: 1\n  c: 2\n", "misaligned dedent");
  assertYamlInvalid("a: 1\n  b: 2\n", "unexpected extra indent after scalar");
  assertYamlInvalid("a: |invalid\n  text\n", "invalid block scalar header");
  assertYamlInvalid("- a\nb: 1\n", "mixed root sequence and mapping");
});

test("E2E: OpenAPI 3.0 .yaml auto-detects as api, ingests $ref + allOf + params + POST, and verifies live passing vs mutant server", async () => {
  const tmp = mkTmp("vibecode-openapi-yaml-");

  const goodServer = await startServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/users/42") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: 42,
          name: "Ada",
          role: "admin",
          filterEcho: u.searchParams.get("filter")
        })
      );
      return;
    }
    if (req.method === "POST" && u.pathname === "/users") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 99, name: parsed.name ?? "Anon", role: "member" }));
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  // Mutant server violates JSON schema (id is string instead of integer; missing required 'role' from allOf)
  const mutantServer = await startServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/users/42") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "forty-two", name: "Ada", filterEcho: u.searchParams.get("filter") }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/users") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "99", name: "Grace" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  try {
    const openapiYaml = [
      "---",
      "# Realistic OpenAPI 3.0.3 YAML specification",
      "openapi: 3.0.3",
      "info:",
      "  title: User Directory API",
      "  version: '1.0.0'",
      "  description: >-",
      "    Manages user accounts with",
      "    strict schema contracts.",
      "servers:",
      `  - url: ${goodServer.baseUrl}`,
      "    description: Local test server",
      "components:",
      "  schemas:",
      "    BaseEntity:",
      "      type: object",
      "      required: [id, name]",
      "      properties:",
      "        id:",
      "          type: integer",
      "          example: 42",
      "        name:",
      "          type: string",
      "          example: Ada",
      "    User:",
      "      allOf:",
      '        - $ref: "#/components/schemas/BaseEntity"',
      "        - type: object",
      "          required: [role]",
      "          properties:",
      "            role:",
      "              type: string",
      "              enum: [admin, member]",
      "            filterEcho:",
      "              type: string",
      "paths:",
      '  "/users/{id}":',
      "    get:",
      "      summary: Fetch a user by ID",
      "      parameters:",
      "        - name: id",
      "          in: path",
      "          required: true",
      "          schema:",
      "            type: integer",
      "            example: 42",
      "        - name: filter",
      "          in: query",
      "          required: false",
      "          schema:",
      "            type: string",
      "            example: active",
      "      responses:",
      '        "200":',
      "          description: User found",
      "          content:",
      '            "application/json":',
      "              schema:",
      '                $ref: "#/components/schemas/User"',
      "  /users:",
      "    post:",
      "      summary: Create a user",
      "      requestBody:",
      "        required: true",
      "        content:",
      '          "application/json":',
      "            schema:",
      "              type: object",
      "              required: [name]",
      "              properties:",
      "                name: { type: string, example: Grace }",
      "      responses:",
      '        "201":',
      "          description: User created",
      "          content:",
      '            "application/json":',
      "              schema:",
      '                $ref: "#/components/schemas/User"',
      "..."
    ].join("\n");

    const yamlFile = path.join(tmp, "openapi.yaml");
    fs.writeFileSync(yamlFile, openapiYaml, "utf8");

    // 1. Auto-detect domain as "api"
    assert.equal(detectDomain(yamlFile), "api");

    // 2. Full ingest() via top-level dispatcher (with includeMutating: true)
    const ingested = await ingest({ source: yamlFile, cwd: tmp, includeMutating: true });
    assert.equal(ingested.domain, "api");
    assert.equal(ingested.sources[0].kind, "openapi");
    const visibleInvs = ingested.invariants.filter((i) => !i.holdout);
    assert.equal(visibleInvs.length, 2);
    assert.ok(ingested.invariants.some((i) => i.holdout && i.expected.status === 404), "synthesizes live 404 holdout");

    const getInv = ingested.invariants.find((i) => i.input.method === "GET");
    const postInv = ingested.invariants.find((i) => i.input.method === "POST");
    assert.ok(getInv, "GET /users/42 invariant generated");
    assert.ok(postInv, "POST /users invariant generated");

    assert.equal(getInv.input.path, "/users/42");
    assert.deepEqual(getInv.input.query, { filter: "active" });
    assert.equal(getInv.expected.status, 200);
    assert.deepEqual(getInv.expected.jsonSchema?.required?.slice().sort(), ["id", "name", "role"]);
    assert.equal(getInv.expected.jsonSchema?.properties?.id.type, "integer");
    assert.equal(getInv.expected.jsonSchema?.properties?.role.type, "string");

    assert.equal(postInv.input.path, "/users");
    assert.equal(postInv.expected.status, 201);
    assert.deepEqual(postInv.input.body, { name: "Grace" });

    // 3. Validate generated contract
    const contract = makeContract(ingested.invariants);
    const validation = validateContract(contract);
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));

    // 4. Verify contract against passing target server
    const passReport = await verifyContract(contract, { target: goodServer.baseUrl, cwd: tmp });
    assert.equal(passReport.gate.passed, true, JSON.stringify(passReport.results));
    assert.equal(passReport.hard.passed, ingested.invariants.length, JSON.stringify(passReport.results));
    assert.equal(passReport.hard.failed, 0);

    // 5. Verify contract against mutant server -> must fail JSON schema checks
    const failReport = await verifyContract(contract, { target: mutantServer.baseUrl, cwd: tmp });
    assert.equal(failReport.gate.passed, false, JSON.stringify(failReport.results));
    assert.equal(failReport.hard.failed, 2, JSON.stringify(failReport.results));
    for (const r of failReport.results.filter((x) => x.id === getInv.id || x.id === postInv.id)) {
      assert.equal(r.status, "fail");
      assert.ok(
        r.failures?.some((f) => /jsonSchema/i.test(f)),
        `Expected jsonSchema failure in ${JSON.stringify(r.failures)}`
      );
    }

    // 6. Verify .yml extension works identically in offline spec-only mode
    const ymlFile = path.join(tmp, "openapi.yml");
    fs.writeFileSync(ymlFile, openapiYaml, "utf8");
    assert.equal(detectDomain(ymlFile), "api");
    const offlineYml = await ingestApi({ source: ymlFile, cwd: tmp, offline: true, includeMutating: true });
    assert.equal(offlineYml.sources[0].kind, "openapi");
    assert.equal(offlineYml.invariants.length, 2);
    assert.ok(offlineYml.warnings.some((w) => /Offline spec-only mode/i.test(w.message)));

    // 7. Swagger 2.0 .yaml offline ingestion
    const swaggerYaml = [
      'swagger: "2.0"',
      "host: api.example.test",
      "basePath: /v2",
      "schemes: [https]",
      "definitions:",
      "  Ping:",
      "    type: object",
      "    required: [ok]",
      "    properties:",
      "      ok: { type: boolean }",
      "paths:",
      "  /ping:",
      "    get:",
      "      produces: [application/json]",
      "      responses:",
      '        "200":',
      "          description: ok",
      '          schema: { $ref: "#/definitions/Ping" }'
    ].join("\n");
    const swaggerFile = path.join(tmp, "swagger.yaml");
    fs.writeFileSync(swaggerFile, swaggerYaml, "utf8");
    assert.equal(detectDomain(swaggerFile), "api");
    const swaggerRes = await ingestApi({ source: swaggerFile, cwd: tmp, offline: true });
    assert.equal(swaggerRes.sources[0].kind, "openapi");
    assert.equal(swaggerRes.invariants.length, 1);
    assert.equal(swaggerRes.invariants[0].input.path, "/v2/ping");
    assert.equal(swaggerRes.invariants[0].expected.jsonSchema?.properties?.ok.type, "boolean");

    // 8. Malformed .yaml emits BRIDGE_FORMAT_WARNING cleanly instead of crashing
    const badYaml = path.join(tmp, "bad.yaml");
    fs.writeFileSync(badYaml, "openapi: 3.0.0\n\tpaths:\n    /x: {}\n", "utf8");
    const badRes = await ingestApi({ source: badYaml, cwd: tmp, offline: true, baseUrl: goodServer.baseUrl });
    assert.ok(badRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING"));
  } finally {
    await stopServer(goodServer.server);
    await stopServer(mutantServer.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
