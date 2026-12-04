import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { importPostmanCollection, isPostmanCollectionDoc } from "../dist/ingestors/bridges.js";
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("isPostmanCollectionDoc recognizes Postman v2.0/v2.1 and rejects OpenAPI, HAR, rea, and empty objects", () => {
  // Positive cases
  assert.equal(
    isPostmanCollectionDoc({
      info: {
        name: "V2.1 API",
        schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
      },
      item: []
    }),
    true
  );
  assert.equal(
    isPostmanCollectionDoc({
      info: {
        name: "V2.0 API",
        schema: "https://schema.getpostman.com/json/collection/v2.0.0/collection.json"
      },
      item: []
    }),
    true
  );
  assert.equal(
    isPostmanCollectionDoc({
      info: {
        _postman_id: "123e4567-e89b-12d3-a456-426614174000",
        name: "By Postman ID"
      },
      item: []
    }),
    true
  );
  assert.equal(
    isPostmanCollectionDoc({
      info: { name: "Heuristic Collection" },
      item: [
        {
          name: "Folder",
          item: [{ name: "Health", request: { method: "GET", url: "https://api.example.com/health" } }]
        }
      ]
    }),
    true
  );

  // Negative cases
  assert.equal(
    isPostmanCollectionDoc({
      openapi: "3.0.3",
      info: { title: "Petstore", version: "1.0.0" },
      paths: { "/pets": { get: { responses: { "200": { description: "ok" } } } } }
    }),
    false
  );
  assert.equal(
    isPostmanCollectionDoc({
      swagger: "2.0",
      info: { title: "Legacy", name: "Legacy" },
      paths: {},
      item: [{ name: "x", request: { method: "GET", url: "https://example.com" } }]
    }),
    false
  );
  assert.equal(
    isPostmanCollectionDoc({
      log: { version: "1.2", entries: [] }
    }),
    false
  );
  assert.equal(
    isPostmanCollectionDoc({
      routes: [{ path: "/" }],
      endpoints: [{ method: "GET", path: "/health" }]
    }),
    false
  );
  assert.equal(
    isPostmanCollectionDoc({
      contract: { invariants: [] },
      info: { name: "Not Postman" },
      item: [{ request: "https://example.com" }]
    }),
    false
  );
  assert.equal(isPostmanCollectionDoc({}), false);
  assert.equal(isPostmanCollectionDoc(null), false);
  assert.equal(isPostmanCollectionDoc([]), false);
  assert.equal(isPostmanCollectionDoc("postman"), false);
  assert.equal(isPostmanCollectionDoc({ info: { name: "Empty without schema" }, item: [] }), false);
  assert.equal(isPostmanCollectionDoc({ info: { name: "Non-Postman items" }, item: [{ unrelated: true }] }), false);
});

test("importPostmanCollection walks nested folders, interpolates safe vars, blocks secrets, skips disabled entries, and parses URL strings & objects", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-postman-vars-"));
  try {
    const secrets = [
      "sk-live-secret-111",
      "tok-secret-222",
      "pw-secret-333",
      "typed-secret-444",
      "raw-tok-555",
      "raw-key-666",
      "raw-cookie-777",
      "raw-access-888",
      "raw-jwt-999",
      "raw-pw-000",
      "raw-sess-000",
      "raw-auth-000",
      "raw-sec-000",
      "bearer-auth-block-secret"
    ];

    const collection = {
      info: {
        name: "Acme Store API",
        schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
      },
      auth: {
        type: "bearer",
        bearer: [{ key: "token", value: secrets[13], type: "string" }]
      },
      variable: [
        { key: "baseUrl", value: "https://api.example.com" },
        { key: "version", value: "2" },
        { key: "apiPrefix", value: "api/v2" },
        { key: "tenant", value: "acme" },
        { key: "indirectSecret", value: "Bearer {{authToken}}" },
        { key: "disabledVar", value: "should-not-apply", disabled: true },
        { key: "api_key", value: secrets[0] },
        { key: "authToken", value: secrets[1] },
        { key: "dbPassword", value: secrets[2] },
        { key: "customFlag", value: secrets[3], type: "secret" }
      ],
      item: [
        {
          name: "Catalog",
          item: [
            {
              name: "V2 Items",
              item: [
                {
                  name: "List Items",
                  request: {
                    method: "GET",
                    header: [
                      { key: "X-Tenant", value: "{{tenant}}" },
                      { key: "X-Disabled", value: "ignore-me", disabled: true },
                      { key: "Authorization", value: "Bearer {{authToken}}" },
                      { key: "X-Api-Key", value: secrets[5] },
                      { key: "Cookie", value: `session=${secrets[6]}` },
                      { key: "X-Custom-Secret", value: "{{customFlag}}" },
                      { key: "X-Indirect", value: "prefix-{{api_key}}" },
                      { key: "X-Indirect-Wrapper", value: "{{indirectSecret}}" }
                    ],
                    url: {
                      raw: "https://api.example.com/v{{version}}/items/:category?limit=10&debug=1&api_key={{api_key}}&token=raw-tok-555",
                      protocol: "https",
                      host: ["api", "example", "com"],
                      path: ["v{{version}}", "items", ":category"],
                      query: [
                        { key: "limit", value: "10" },
                        { key: "tenant", value: "{{tenant}}" },
                        { key: "debug", value: "1", disabled: true },
                        { key: "api_key", value: "{{api_key}}" },
                        { key: "token", value: secrets[4] },
                        { key: "k", value: "{{authToken}}" }
                      ],
                      variable: [{ key: "category", value: "books" }]
                    }
                  }
                }
              ]
            }
          ]
        },
        {
          name: "Health Check",
          request: {
            method: "GET",
            url: "{{baseUrl}}/v{{version}}/health?mode=full&access_token=raw-access-888&jwt=raw-jwt-999&password=raw-pw-000&session_id=raw-sess-000&auth=raw-auth-000&secret=raw-sec-000"
          }
        },
        {
          name: "Fallback Path Params",
          request: {
            method: "GET",
            url: {
              host: ["{{unresolvedOrigin}}"],
              path: ["{{apiPrefix}}", "status", ":id", "{{api_key}}"]
            }
          }
        }
      ]
    };

    const filePath = path.join(tmpDir, "acme.postman_collection.json");
    fs.writeFileSync(filePath, JSON.stringify(collection), "utf8");

    const result = await importPostmanCollection("acme.postman_collection.json", {
      cwd: tmpDir,
      baseUrl: "http://127.0.0.1:4567"
    });

    assert.equal(result.domain, "api");
    assert.equal(result.sources[0]?.kind, "postman");
    assert.equal(result.sources[0]?.ref, "acme.postman_collection.json");
    assert.equal(result.sources[0]?.meta?.collectionName, "Acme Store API");
    assert.equal(result.invariants.length, 3);

    // Ensure zero secret leakage anywhere in the output
    const serialized = JSON.stringify(result);
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `Secret leaked into import result: ${secret}`);
    }

    const listInv = result.invariants[0];
    assert.equal(listInv.domain, "api");
    assert.equal(listInv.type, "http");
    assert.equal(listInv.severity, "hard");
    assert.ok(listInv.description.includes("Catalog / V2 Items / List Items"));
    assert.ok(listInv.tags.includes("postman"));
    assert.ok(listInv.tags.includes("catalog"));
    assert.ok(listInv.tags.includes("v2-items"));
    assert.equal(listInv.input.method, "GET");
    assert.equal(listInv.input.path, "/v2/items/books");
    assert.deepEqual(listInv.input.query, { limit: "10", tenant: "acme" });
    assert.deepEqual(listInv.input.headers, { "X-Tenant": "acme" });

    const healthInv = result.invariants[1];
    assert.equal(healthInv.input.path, "/v2/health");
    assert.deepEqual(healthInv.input.query, { mode: "full" });

    const fallbackInv = result.invariants[2];
    assert.equal(fallbackInv.input.path, "/api/v2/status/sample/sample");

    const contract = makeDefaultContract({ name: "acme", domain: "api", source: "acme.postman_collection.json" });
    contract.target.sources = result.sources;
    contract.invariants = result.invariants;
    assert.equal(validateContract(contract).ok, true);
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("importPostmanCollection synthesizes jsonSchema + jsonSubset + content-type from saved responses and filters mutating methods safely", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-postman-resp-"));
  try {
    const collection = {
      info: {
        name: "Tasks API",
        schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
      },
      item: [
        {
          name: "Get Task",
          request: { method: "GET", url: "https://api.example.com/tasks/1" },
          response: [
            {
              name: "Not Found",
              status: "Not Found",
              code: 404,
              header: [{ key: "Content-Type", value: "application/json" }],
              body: JSON.stringify({ error: "not found" })
            },
            {
              name: "Success",
              status: "OK",
              code: 200,
              header: [
                { key: "Content-Type", value: "application/json; charset=utf-8" },
                { key: "Set-Cookie", value: "sid=should-not-copy" }
              ],
              body: JSON.stringify({ id: 1, title: "Write tests", done: false })
            }
          ]
        },
        {
          name: "List Tasks Array",
          request: { method: "GET", url: "https://api.example.com/tasks" },
          response: [
            {
              name: "OK Array",
              code: 200,
              header: [{ key: "Content-Type", value: "application/json" }],
              body: JSON.stringify([{ id: 1, title: "Write tests" }])
            }
          ]
        },
        {
          name: "Head Health",
          request: { method: "HEAD", url: "https://api.example.com/health" }
        },
        {
          name: "Options CORS",
          request: { method: "OPTIONS", url: "https://api.example.com/tasks" }
        },
        {
          name: "Create Task",
          request: {
            method: "POST",
            url: "https://api.example.com/tasks",
            body: {
              mode: "raw",
              raw: JSON.stringify({ title: "New Task" }),
              options: { raw: { language: "json" } }
            }
          },
          response: [
            {
              name: "Created",
              code: 201,
              header: [{ key: "Content-Type", value: "application/json" }],
              body: JSON.stringify({ id: 2, title: "New Task" })
            }
          ]
        },
        {
          name: "Update Task",
          request: { method: "PUT", url: "https://api.example.com/tasks/1" }
        },
        {
          name: "Patch Task",
          request: { method: "PATCH", url: "https://api.example.com/tasks/1" }
        },
        {
          name: "Delete Task",
          request: { method: "DELETE", url: "https://api.example.com/tasks/1" }
        }
      ]
    };

    const filePath = path.join(tmpDir, "tasks.postman_collection.json");
    fs.writeFileSync(filePath, JSON.stringify(collection), "utf8");

    // Default read-only filtering
    const readOnly = await importPostmanCollection(filePath, { cwd: tmpDir });
    assert.equal(readOnly.invariants.length, 4);
    assert.deepEqual(
      readOnly.invariants.map((i) => i.input.method),
      ["GET", "GET", "HEAD", "OPTIONS"]
    );
    const mutatingWarnings = readOnly.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING");
    assert.equal(mutatingWarnings.length, 1);
    assert.ok(mutatingWarnings[0].message.includes("4"));

    // Verify saved JSON response synthesis on Get Task (picked 200 over 404)
    const getTask = readOnly.invariants[0];
    assert.equal(getTask.expected.status, 200);
    assert.deepEqual(getTask.expected.jsonSubset, { id: 1, title: "Write tests", done: false });
    assert.equal(getTask.expected.jsonSchema?.type, "object");
    assert.deepEqual(getTask.expected.jsonSchema?.required, ["id", "title", "done"]);
    assert.deepEqual(getTask.expected.headers, { "content-type": "application/json" });

    // Array response synthesizes schema without jsonSubset
    const listTasks = readOnly.invariants[1];
    assert.equal(listTasks.expected.status, 200);
    assert.equal(listTasks.expected.jsonSchema?.type, "array");
    assert.equal(listTasks.expected.jsonSubset, undefined);
    assert.deepEqual(listTasks.expected.headers, { "content-type": "application/json" });

    // Missing response defaults to status 200
    const headHealth = readOnly.invariants[2];
    assert.equal(headHealth.expected.status, 200);
    assert.equal(headHealth.expected.jsonSchema, undefined);

    // includeMutating: true includes POST/PUT/PATCH/DELETE with no skip warning
    const allMethods = await importPostmanCollection(filePath, { cwd: tmpDir, includeMutating: true });
    assert.equal(allMethods.invariants.length, 8);
    assert.equal(allMethods.warnings.length, 0);
    const createTask = allMethods.invariants.find((i) => i.input.method === "POST");
    assert.ok(createTask);
    assert.deepEqual(createTask.input.body, { title: "New Task" });
    assert.equal(createTask.input.headers?.["content-type"], "application/json");
    assert.equal(createTask.expected.status, 201);
    assert.deepEqual(createTask.expected.jsonSubset, { id: 2, title: "New Task" });
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("importPostmanCollection enforces depth <= 16, invariant cap <= 50, and throws proper VibecodeError codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-postman-limits-"));
  try {
    // Missing file -> TARGET_MISSING
    await assert.rejects(
      () => importPostmanCollection("does-not-exist.postman_collection.json", { cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Malformed JSON -> BRIDGE_FORMAT_ERROR
    const badJsonPath = path.join(tmpDir, "malformed.postman_collection.json");
    fs.writeFileSync(badJsonPath, "{ not valid json", "utf8");
    await assert.rejects(
      () => importPostmanCollection(badJsonPath, { cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Valid JSON, non-Postman doc -> BRIDGE_FORMAT_ERROR
    const openApiPath = path.join(tmpDir, "openapi.json");
    fs.writeFileSync(openApiPath, JSON.stringify({ openapi: "3.0.0", info: { title: "X" }, paths: {} }), "utf8");
    await assert.rejects(
      () => importPostmanCollection(openApiPath, { cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // Cap at 50 invariants
    const manyItems = Array.from({ length: 60 }, (_, idx) => ({
      name: `Item ${idx + 1}`,
      request: { method: "GET", url: `https://api.example.com/items/${idx + 1}` }
    }));
    const bigPath = path.join(tmpDir, "big.postman_collection.json");
    fs.writeFileSync(
      bigPath,
      JSON.stringify({
        info: { name: "Big", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
        item: manyItems
      }),
      "utf8"
    );
    const bigRes = await importPostmanCollection(bigPath, { cwd: tmpDir });
    assert.equal(bigRes.invariants.length, 50);
    assert.ok(bigRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("50")));

    // Deep nesting > 16
    let deepest: Record<string, unknown> = {
      name: "Leaf Too Deep",
      request: { method: "GET", url: "https://api.example.com/too-deep" }
    };
    for (let level = 20; level >= 1; level--) {
      deepest = {
        name: `Level ${level}`,
        item: [
          { name: `At ${level}`, request: { method: "GET", url: `https://api.example.com/level/${level}` } },
          deepest
        ]
      };
    }
    const deepPath = path.join(tmpDir, "deep.postman_collection.json");
    fs.writeFileSync(
      deepPath,
      JSON.stringify({
        info: { name: "Deep", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
        item: [deepest]
      }),
      "utf8"
    );
    const deepRes = await importPostmanCollection(deepPath, { cwd: tmpDir });
    assert.equal(deepRes.invariants.some((i) => i.input.path === "/too-deep"), false);
    assert.ok(deepRes.invariants.some((i) => i.input.path === "/level/16"));
    assert.ok(deepRes.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("depth")));
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("importPostmanCollection invariants verify live against loopback HTTP server via verifyContract()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-postman-live-"));
  const goodServer = await startServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v2/items" && url.searchParams.get("limit") === "5") {
      if (req.headers["x-tenant"] !== "acme") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing tenant" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, items: [{ id: 1, name: "Widget" }], extraField: "allowed" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v2/users/42") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ id: 42, role: "member" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v2/items") {
      let raw = "";
      req.on("data", (chunk) => { raw += String(chunk); });
      req.on("end", () => {
        try {
          const body = JSON.parse(raw) as { title?: string };
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: 99, title: body.title || "" }));
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "bad json" }));
        }
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  const brokenServer = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, items: [] }));
  });

  try {
    const collection = {
      info: {
        name: "Live Verification Collection",
        schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
      },
      variable: [
        { key: "version", value: "2" },
        { key: "tenant", value: "acme" },
        { key: "api_key", value: "never-leak-this" }
      ],
      item: [
        {
          name: "Items",
          item: [
            {
              name: "List Items",
              request: {
                method: "GET",
                header: [
                  { key: "X-Tenant", value: "{{tenant}}" },
                  { key: "Authorization", value: "Bearer {{api_key}}" }
                ],
                url: {
                  raw: `${goodServer.baseUrl}/v{{version}}/items?limit=5&api_key={{api_key}}`,
                  protocol: "http",
                  host: ["127", "0", "0", "1"],
                  path: ["v{{version}}", "items"],
                  query: [
                    { key: "limit", value: "5" },
                    { key: "api_key", value: "{{api_key}}" }
                  ]
                }
              },
              response: [
                {
                  name: "OK",
                  code: 200,
                  header: [{ key: "Content-Type", value: "application/json; charset=utf-8" }],
                  body: JSON.stringify({ ok: true, items: [{ id: 1, name: "Widget" }] })
                }
              ]
            },
            {
              name: "Create Item",
              request: {
                method: "POST",
                url: `${goodServer.baseUrl}/v{{version}}/items`,
                body: {
                  mode: "raw",
                  raw: JSON.stringify({ title: "Created Item" }),
                  options: { raw: { language: "json" } }
                }
              },
              response: [
                {
                  name: "Created",
                  code: 201,
                  header: [{ key: "Content-Type", value: "application/json" }],
                  body: JSON.stringify({ id: 99, title: "Created Item" })
                }
              ]
            }
          ]
        },
        {
          name: "Get User",
          request: {
            method: "GET",
            url: {
              protocol: "http",
              host: ["127", "0", "0", "1"],
              path: ["v{{version}}", "users", ":id"],
              variable: [{ key: "id", value: "42" }]
            }
          },
          response: [
            {
              name: "OK",
              code: 200,
              header: [{ key: "Content-Type", value: "application/json" }],
              body: JSON.stringify({ id: 42, role: "member" })
            }
          ]
        }
      ]
    };

    const collectionFile = path.join(tmpDir, "live.postman_collection.json");
    fs.writeFileSync(collectionFile, JSON.stringify(collection), "utf8");

    const imported = await importPostmanCollection(collectionFile, {
      cwd: tmpDir,
      includeMutating: true
    });
    assert.equal(imported.invariants.length, 3);
    assert.equal(JSON.stringify(imported).includes("never-leak-this"), false);

    const contract = makeDefaultContract({
      name: "postman-live-test",
      domain: "api",
      source: collectionFile
    });
    contract.target.sources = imported.sources;
    contract.invariants = imported.invariants;
    assert.equal(validateContract(contract).ok, true);

    const passReport = await verifyContract(contract, {
      target: goodServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(passReport.gate.status, "pass", JSON.stringify(passReport.results));
    assert.equal(passReport.passed, 3);
    assert.equal(passReport.total, 3);

    const failReport = await verifyContract(contract, {
      target: brokenServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(failReport.gate.status, "fail");
    assert.ok(failReport.hard.failed >= 1);
  } finally {
    await stopServer(goodServer.server);
    await stopServer(brokenServer.server);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
