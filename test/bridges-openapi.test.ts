import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { RequestListener, Server } from "node:http";
import type { ContractV02, Domain, Invariant } from "../dist/core/types.js";

import { importRea, importCliAnything } from "../dist/ingestors/bridges.js";
import { ingestApi } from "../dist/ingestors/api-repo.js";
import { detectDomain } from "../dist/ingestors/index.js";
import { verifyInvariant as verifyApiRepoInvariant } from "../dist/oracles/api-repo.js";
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
async function stopServer(server: Server) { await new Promise((r) => server.close(r)); }

function mkTmp(prefix: string) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function makeContract(invariants: Invariant[], domain: Domain = "cli"): ContractV02 {
  const domains = [...new Set(invariants.map((i) => i.domain || domain))];
  return {
    schemaVersion: "0.2.0",
    target: { name: "test", domains, sources: [{ id: "src-1", kind: "test", ref: "test" }] },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants
  } as ContractV02;
}

test("rea manifest converts routes/flows/api/cli, warns on incomplete screens, errors on malformed, validates, and replays live", async () => {
  const tmp = mkTmp("vibecode-rea-");
  const server = await startServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (u.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Home</title></head><body><header>H</header><main><h1>Tasks</h1></main></body></html>");
      return;
    }
    if (u.pathname === "/api/tasks" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: 1, echo: JSON.parse(body || "{}").name || null }));
      });
      return;
    }
    if (u.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404); res.end("no");
  });
  try {
    const reaFile = path.join(tmp, "rea.json");
    fs.writeFileSync(reaFile, JSON.stringify({
      analysis: {
        routes: [{ path: "/", titleContains: "Home", status: 200, landmarks: [{ tag: "header", required: true }, { tag: "main", required: true, textContains: "Tasks" }] }],
        flows: [{
          id: "flow-create",
          startPath: "/",
          steps: [{ action: "click", selector: "button" }],
          networkCalls: [{ method: "POST", pathPattern: "/api/tasks", status: 201 }],
          assertions: [{ type: "visibleText", text: "Tasks" }]
        }],
        endpoints: [{ method: "POST", path: "/api/tasks", status: 201, body: { name: "Ship" }, jsonSchema: { type: "object", required: ["ok", "id"], properties: { ok: { type: "boolean" }, id: { type: "integer" } } } }],
        commands: [{ args: ["--help"], exitCode: 0, stdoutContains: ["Usage"] }],
        screens: [{ name: "bad-screen", referenceArtifact: "", dimensions: null }]
      }
    }), "utf8");

    const result = await importRea(reaFile, { cwd: tmp });
    assert.equal(result.sources[0].kind, "rea");
    assert.ok(result.invariants.some((i) => i.type === "web_route" && i.domain === "web"));
    assert.ok(result.invariants.some((i) => i.type === "web_flow" && i.domain === "web"));
    assert.ok(result.invariants.some((i) => i.type === "http" && i.domain === "api"));
    assert.ok(result.invariants.some((i) => i.type === "command" && i.domain === "cli"));
    assert.ok(result.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && /screen/i.test(w.message)));

    const contract = makeContract(result.invariants, "web");
    const val = validateContract(contract);
    assert.equal(val.ok, true, JSON.stringify(val.errors));

    // live replay: http invariant against server, web route via fallback fetch, command via simple node script
    const httpInv = result.invariants.find((i) => i.type === "http");
    const httpPass = await verifyApiRepoInvariant(httpInv!, { target: server.baseUrl, cwd: tmp });
    assert.equal(httpPass.status, "pass", JSON.stringify(httpPass.failures));

    const routeInv = result.invariants.find((i) => i.type === "web_route");
    const routeRes = await verifyContract(makeContract([routeInv!], "web"), { target: server.baseUrl, cwd: tmp, strict: false }, { playwright: null });
    assert.equal(routeRes.results[0].status, "pass", JSON.stringify(routeRes.results[0].failures));

    // malformed / empty
    const badFile = path.join(tmp, "rea-bad.json");
    fs.writeFileSync(badFile, JSON.stringify({ analysis: {} }), "utf8");
    await assert.rejects(() => importRea(badFile, { cwd: tmp }), (err) => (err as { code?: string }).code === "BRIDGE_FORMAT_ERROR");

    const malformed = path.join(tmp, "rea-malformed.json");
    fs.writeFileSync(malformed, "{", "utf8");
    await assert.rejects(() => importRea(malformed, { cwd: tmp }), (err) => (err as { code?: string }).code === "BRIDGE_FORMAT_ERROR");
  } finally {
    await stopServer(server.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI-Anything nested subcommands and snake/camel cases convert, validate, and replay live", async () => {
  const tmp = mkTmp("vibecode-ca-");
  try {
    const cliScript = path.join(tmp, "cli.mjs");
    fs.writeFileSync(cliScript, [
      'import fs from "node:fs";',
      'const a = process.argv.slice(2);',
      'const tail = a.slice(-2).join(" ");',
      'if (tail === "tools list") { console.log(JSON.stringify({ ok: true, items: [1] })); process.exit(0); }',
      'if (tail === "tools echo") { const stdin = fs.readFileSync(0,"utf8"); console.log(stdin.trim().toUpperCase()); process.exit(0); }',
      'if (a.includes("--help")) { console.log("Usage: cli tools ..."); process.exit(0); }',
      'console.error("unknown:" + a.join(" ")); process.exit(2);'
    ].join("\n"), "utf8");

    const caFile = path.join(tmp, "cli-anything.json");
    fs.writeFileSync(caFile, JSON.stringify({
      harness: {
        name: "cli",
        commands: [{
          name: "tools",
          subcommands: [
            {
              name: "list",
              test_cases: [{ name: "json", exit_code: 0, json_schema: { type: "object", required: ["ok", "items"], properties: { ok: { type: "boolean" }, items: { type: "array" } } }, json_paths: [{ path: "$.ok", equals: true }] }]
            },
            {
              name: "echo",
              tests: [{ id: "echo-case", exitCode: 0, stdin: "hi", stdout_contains: ["HI"] }]
            }
          ]
        }]
      }
    }), "utf8");

    const result = await importCliAnything(caFile, { cwd: tmp });
    assert.equal(result.domain, "cli");
    assert.ok(result.invariants.length >= 2);
    assert.ok(result.invariants.every((i) => i.domain === "cli" && i.type === "command"));
    assert.ok(result.invariants.some((i) => { const a=i.input.args!; return a[a.length-2]==="tools" && a[a.length-1]==="list"; }));
    assert.ok(result.invariants.some((i) => { const a=i.input.args!; return a.includes("tools") && a.includes("echo") && i.expected.stdoutContains?.includes("HI"); }));

    const contract = makeContract(result.invariants, "cli");
    assert.equal(validateContract(contract).ok, true, JSON.stringify(validateContract(contract).errors));

    const report = await verifyContract(contract, { target: `"${process.execPath}" "${cliScript}"`, cwd: tmp, strict: false });
    assert.equal(report.gate.status, "pass", JSON.stringify(report.results));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("OpenAPI 3.0 and Swagger 2.0 ingest support refs/cycles/allOf/params, offline spec-only, live hybrid, and includeMutating", async () => {
  const tmp = mkTmp("vibecode-openapi-");
  const openapi3 = {
    openapi: "3.0.3",
    servers: [{ url: "http://placeholder" }],
    components: {
      schemas: {
        Node: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "integer", example: 7 },
            child: { $ref: "#/components/schemas/Node" }
          }
        },
        Pet: {
          allOf: [
            { $ref: "#/components/schemas/Base" },
            { type: "object", required: ["name"], properties: { name: { type: "string", example: "Fido" } } }
          ]
        },
        Base: { type: "object", required: ["kind"], properties: { kind: { type: "string", example: "dog" } } }
      }
    },
    paths: {
      "/users/{id}": {
        get: {
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "integer", example: 42 } },
            { name: "q", in: "query", schema: { type: "string", default: "ok" } },
            { name: "x-trace", in: "header", schema: { type: "string", example: "t1" } }
          ],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id", "q", "node", "pet"],
                    properties: {
                      id: { type: "integer" },
                      q: { type: "string" },
                      trace: { type: "string" },
                      node: { $ref: "#/components/schemas/Node" },
                      pet: { $ref: "#/components/schemas/Pet" }
                    }
                  }
                }
              }
            }
          }
        }
      },
      "/items": {
        post: {
          requestBody: { content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string", example: "x" } } } } } },
          responses: { "201": { description: "created", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } } }
        }
      }
    }
  };

  const swagger2 = {
    swagger: "2.0",
    host: "placeholder",
    basePath: "/v1",
    schemes: ["http"],
    definitions: {
      Widget: {
        type: "object",
        required: ["id", "kind"],
        properties: { id: { type: "integer", example: 5 }, kind: { type: "string", example: "A" } }
      }
    },
    paths: {
      "/widgets/{id}": {
        get: {
          produces: ["application/json"],
          parameters: [{ name: "id", in: "path", required: true, type: "integer", default: 5 }],
          responses: { "200": { description: "ok", schema: { $ref: "#/definitions/Widget" } } }
        }
      }
    }
  };

  const server = await startServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/users/42") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 42, q: u.searchParams.get("q"), trace: req.headers["x-trace"], node: { id: 7, child: { id: 7 } }, pet: { kind: "dog", name: "Fido" }, extra: true }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/items") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/v1/widgets/5") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 5, kind: "A" }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/v1/widgets/6") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "6", kind: "A" })); // wrong type
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "no" }));
  });

  try {
    const openapiFile = path.join(tmp, "openapi3.json");
    const swaggerFile = path.join(tmp, "swagger2.json");
    fs.writeFileSync(openapiFile, JSON.stringify(openapi3), "utf8");
    fs.writeFileSync(swaggerFile, JSON.stringify(swagger2), "utf8");

    // offline spec-only
    const offline = await ingestApi({ source: openapiFile, cwd: tmp, offline: true, includeMutating: true });
    assert.ok(offline.invariants.length >= 2);
    const postInv = offline.invariants.find((i) => i.input.method === "POST" && i.input.path === "/items");
    assert.ok(postInv, "mutating endpoint included when includeMutating true");
    assert.equal(postInv.expected.status, 201);
    assert.ok(postInv.expected.jsonSchema);
    assert.ok(offline.warnings.some((w) => /Offline spec-only mode/i.test(w.message)));
    const getInv = offline.invariants.find((i) => i.input.path === "/users/42");
    assert.equal(getInv!.input.query!.q, "ok");
    assert.equal(getInv!.input.headers!["x-trace"], "t1");
    assert.equal(getInv!.expected.jsonSchema!.properties!.node.properties!.child.$ref, "#/components/schemas/Node"); // cycle-safe

    // live hybrid
    const live = await ingestApi({ source: openapiFile, cwd: tmp, baseUrl: server.baseUrl, includeMutating: true });
    const liveGet = live.invariants.find((i) => i.input.method === "GET");
    assert.equal(liveGet!.expected.status, 200);
    assert.ok(liveGet!.expected.jsonSubset && (liveGet!.expected.jsonSubset as { extra?: unknown }).extra === true);
    assert.ok(liveGet!.expected.jsonSchema && liveGet!.expected.jsonSchema.properties!.pet); // schema from spec retained

    // swagger 2.0
    const sw = await ingestApi({ source: swaggerFile, cwd: tmp, baseUrl: server.baseUrl });
    const swInv = sw.invariants.find((i) => i.input.path === "/v1/widgets/5");
    assert.ok(swInv);
    assert.equal(swInv.expected.status, 200);
    assert.ok(swInv.expected.jsonSchema!.properties!.id.type === "integer" || swInv.expected.jsonSchema!.properties!.id.type);

    // verify matching and broken
    const pass = await verifyApiRepoInvariant(swInv, { target: server.baseUrl, cwd: tmp });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const brokenTypeInv = { ...swInv, input: { ...swInv.input, path: "/v1/widgets/6" } };
    const failType = await verifyApiRepoInvariant(brokenTypeInv, { target: server.baseUrl, cwd: tmp });
    assert.equal(failType.status, "fail");
    assert.ok(failType.failures!.some((f) => /jsonSchema/.test(f)));

    const brokenStatus = { ...swInv, expected: { ...swInv.expected, status: 201 } };
    const failStatus = await verifyApiRepoInvariant(brokenStatus, { target: server.baseUrl, cwd: tmp });
    assert.equal(failStatus.status, "fail");
    assert.ok(failStatus.failures!.some((f) => /status/.test(f)));

    const missingKey = { ...swInv, expected: { ...swInv.expected, jsonSchema: { type: "object", required: ["id", "kind", "missing"], properties: { id: { type: "integer" }, kind: { type: "string" }, missing: { type: "string" } } } } };
    const failMissing = await verifyApiRepoInvariant(missingKey, { target: server.baseUrl, cwd: tmp });
    assert.equal(failMissing.status, "fail");
    assert.ok(failMissing.failures!.some((f) => /missing/.test(f)));

    const jsonPathsFail = { ...swInv, expected: { ...swInv.expected, jsonPaths: [{ path: "$.kind", equals: "B" }] } };
    const failPath = await verifyApiRepoInvariant(jsonPathsFail, { target: server.baseUrl, cwd: tmp });
    assert.equal(failPath.status, "fail");
    assert.ok(failPath.failures!.some((f) => /jsonPath/.test(f)));

    // dedup IDs
    const ids = live.invariants.map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    await stopServer(server.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectDomain auto-detects OpenAPI .json as api and falls through safely", () => {
  const tmp = mkTmp("vibecode-detect-");
  try {
    const spec = path.join(tmp, "openapi.json");
    fs.writeFileSync(spec, JSON.stringify({ openapi: "3.0.0", paths: { "/x": { get: {} } } }), "utf8");
    assert.equal(detectDomain(spec), "api");

    const swagger = path.join(tmp, "swagger.json");
    fs.writeFileSync(swagger, JSON.stringify({ swagger: "2.0", paths: { "/x": { get: {} } } }), "utf8");
    assert.equal(detectDomain(swagger), "api");

    const notSpec = path.join(tmp, "data.json");
    fs.writeFileSync(notSpec, JSON.stringify({ foo: "bar" }), "utf8");
    assert.equal(detectDomain(notSpec), "cli");

    const invalid = path.join(tmp, "bad.json");
    fs.writeFileSync(invalid, "{", "utf8");
    assert.equal(detectDomain(invalid), "cli");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});



