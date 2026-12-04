import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { parseYaml } from "../dist/core/yaml.js";
import { ingest } from "../dist/index.js";
import {
  exportOpenApiSpec,
  serializeYaml,
  writeOpenApiSpec,
  type OpenApiExportFormat
} from "../dist/core/openapi-export.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

async function startServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async (): Promise<void> => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { server, baseUrl, close };
}

function makeContract(invariants: Invariant[], source = "https://api.example.com"): ContractV02 {
  const base = makeDefaultContract({
    name: "sample-api",
    domain: "api",
    source
  });
  return {
    ...base,
    invariants
  };
}

test("serializeYaml roundtrips primitives, special strings, status keys, containers, and rejects cycles/depth", () => {
  // Root undefined -> null\n
  assert.equal(serializeYaml(undefined), "null\n");
  assert.equal(parseYaml(serializeYaml(null)), null);
  assert.equal(parseYaml(serializeYaml(true)), true);
  assert.equal(parseYaml(serializeYaml(false)), false);
  assert.equal(parseYaml(serializeYaml(42)), 42);
  assert.equal(parseYaml(serializeYaml(-0)), 0);
  assert.equal(parseYaml(serializeYaml(Number.NaN)), null);
  assert.equal(parseYaml(serializeYaml(Number.POSITIVE_INFINITY)), null);

  const complex = {
    emptyStr: "",
    spaced: "  leading and trailing  ",
    multiline: "first line\nsecond line\r\nthird\tline",
    controlChars: "null\0bell\x07end",
    indicators: [
      "- dash",
      "? question",
      ": colon",
      ", comma",
      "[brackets]",
      "{braces}",
      "#hash",
      "&anchor",
      "*alias",
      "!tag",
      "|pipe",
      ">fold",
      "'single'",
      "\"double\"",
      "%percent",
      "@at",
      "`tick`",
      "~tilde",
      "---",
      "..."
    ],
    reservedStrings: [
      "true",
      "False",
      "YES",
      "no",
      "on",
      "OFF",
      "null",
      "~",
      "0123",
      "1.5",
      "-42",
      "0x1f",
      "0o755",
      ".inf",
      "foo: bar",
      "trailing:",
      "mid # comment"
    ],
    responses: {
      "200": { description: "OK" },
      "201": { description: "Created" },
      "404": { description: "Not Found" },
      true: "boolean-looking key",
      null: "null-looking key"
    },
    emptyObj: {},
    emptyArr: [],
    nestedArr: [
      [1, 2],
      [3, 4]
    ],
    arrOfObjects: [
      { name: "limit", nested: { type: "integer" }, tags: ["a", "b"] },
      {}
    ],
    skippedUndefined: undefined
  };

  const yamlText = serializeYaml(complex);
  assert.ok(yamlText.endsWith("\n"));
  assert.ok(!yamlText.endsWith("\n\n"));

  // Status keys and boolean/null-looking keys must be quoted
  assert.match(yamlText, /"200":/);
  assert.match(yamlText, /"201":/);
  assert.match(yamlText, /"404":/);
  assert.match(yamlText, /"true":/);
  assert.match(yamlText, /"null":/);
  assert.ok(!yamlText.includes("skippedUndefined"));

  const parsed = parseYaml(yamlText) as Record<string, unknown>;
  const expected = { ...complex };
  delete (expected as Record<string, unknown>).skippedUndefined;
  assert.deepEqual(parsed, expected);

  // Prototype pollution keys are stripped
  const polluted = JSON.parse('{"safe":"ok","__proto__":{"pwn":true},"constructor":"bad","prototype":"bad"}');
  const cleanYaml = serializeYaml(polluted);
  assert.ok(!cleanYaml.includes("__proto__"));
  assert.ok(!cleanYaml.includes("constructor"));
  assert.ok(!cleanYaml.includes("prototype"));
  assert.deepEqual(parseYaml(cleanYaml), { safe: "ok" });

  // Circular reference throws CONTRACT_INVALID
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;
  assert.throws(
    () => serializeYaml(circular),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  // Exceeding maxDepth throws CONTRACT_INVALID
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 6; i++) {
    deep = { child: deep };
  }
  assert.throws(
    () => serializeYaml(deep, { maxDepth: 4 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("exportOpenApiSpec exports multi-endpoint contract to valid OpenAPI 3.0.3 YAML and JSON", () => {
  const contract = makeContract(
    [
      {
        id: "inv-list-items",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "List catalog items with pagination",
        tags: ["api", "catalog"],
        input: {
          method: "GET",
          path: "https://api.example.com/v1/items?sort=desc",
          query: { limit: 25, active: true },
          headers: {
            "X-Request-Id": "req-123",
            Accept: "application/json",
            "User-Agent": "vibecode-test",
            Host: "api.example.com",
            "Content-Length": "0",
            Connection: "keep-alive"
          }
        },
        expected: {
          status: 200,
          jsonSubset: {
            total: 2,
            items: [{ id: "item-1", price: 19.99, inStock: true }]
          }
        },
        tolerance: {}
      },
      {
        id: "inv-create-item",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Create a new catalog item",
        tags: ["api", "catalog"],
        input: {
          method: "POST",
          path: "/v1/items",
          headers: {
            "Content-Type": "application/json; charset=utf-8"
          },
          body: {
            title: "Widget",
            quantity: 3,
            active: true
          }
        },
        expected: {
          status: [201, 200],
          jsonSchema: {
            type: "object",
            required: ["id", "title"],
            properties: {
              id: { type: "string" },
              title: { type: "string" }
            }
          }
        },
        tolerance: {}
      },
      {
        id: "inv-get-item",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Get single item by ID",
        tags: ["catalog"],
        input: {
          method: "GET",
          path: "/v1/items/{id}"
        },
        expected: {
          status: 200,
          jsonPaths: [{ path: "$.id", equals: "item-1" }]
        },
        tolerance: {}
      }
    ],
    "https://api.example.com/root"
  );

  const yamlRes = exportOpenApiSpec(contract, {
    format: "yaml",
    title: "Catalog API",
    version: "2.1.0",
    description: "Catalog service specification"
  });

  assert.equal(yamlRes.format, "yaml");
  assert.equal(yamlRes.suggestedFilename, "openapi.yaml");
  assert.equal(yamlRes.endpointCount, 3);
  assert.equal(yamlRes.pathCount, 2);
  assert.equal(yamlRes.skippedCount, 0);
  assert.equal(yamlRes.excludedHoldoutCount, 0);

  const parsedYaml = parseYaml(yamlRes.content) as Record<string, unknown>;
  assert.deepEqual(parsedYaml, yamlRes.spec);
  assert.equal(parsedYaml.openapi, "3.0.3");
  assert.deepEqual(parsedYaml.info, {
    title: "Catalog API",
    version: "2.1.0",
    description: "Catalog service specification"
  });
  assert.deepEqual(parsedYaml.servers, [{ url: "https://api.example.com/root" }]);

  const paths = parsedYaml.paths as Record<string, Record<string, Record<string, unknown>>>;
  assert.ok("/v1/items" in paths);
  assert.ok("/v1/items/{id}" in paths);

  const getItems = paths["/v1/items"].get;
  const params = getItems.parameters as Array<Record<string, unknown>>;
  assert.deepEqual(
    params.map((p) => `${p.in}:${p.name}`),
    ["query:sort", "query:limit", "query:active", "header:X-Request-Id"]
  );
  assert.deepEqual(params[1].schema, { type: "integer" });
  assert.equal(params[1].example, 25);
  assert.deepEqual(params[2].schema, { type: "boolean" });
  assert.equal(params[2].example, true);

  // Synthesized schema from jsonSubset
  const getItemsResp = (getItems.responses as Record<string, Record<string, unknown>>)["200"];
  const getItemsSchema = (
    (getItemsResp.content as Record<string, Record<string, unknown>>)["application/json"]
  ).schema as Record<string, unknown>;
  assert.equal(getItemsSchema.type, "object");
  assert.deepEqual((getItemsSchema.properties as Record<string, unknown>).total, { type: "integer" });

  // POST requestBody & array statuses [201, 200]
  const postItems = paths["/v1/items"].post;
  const reqBody = postItems.requestBody as Record<string, unknown>;
  const reqJson = (reqBody.content as Record<string, Record<string, unknown>>)["application/json"];
  assert.deepEqual(reqJson.example, { title: "Widget", quantity: 3, active: true });
  assert.equal((reqJson.schema as Record<string, unknown>).type, "object");

  const postResps = postItems.responses as Record<string, Record<string, unknown>>;
  assert.ok("201" in postResps);
  assert.ok("200" in postResps);
  assert.deepEqual(
    ((postResps["201"].content as Record<string, Record<string, unknown>>)["application/json"]).schema,
    {
      type: "object",
      required: ["id", "title"],
      properties: {
        id: { type: "string" },
        title: { type: "string" }
      }
    }
  );

  // Path param + jsonPaths fallback object schema
  const getItem = paths["/v1/items/{id}"].get;
  assert.deepEqual(getItem.parameters, [
    { name: "id", in: "path", required: true, schema: { type: "string" } }
  ]);
  const getItemResp = (getItem.responses as Record<string, Record<string, unknown>>)["200"];
  assert.deepEqual(
    ((getItemResp.content as Record<string, Record<string, unknown>>)["application/json"]).schema,
    { type: "object" }
  );

  // JSON format check
  const jsonRes = exportOpenApiSpec(contract, { format: "json", title: "Catalog API", version: "2.1.0" });
  assert.equal(jsonRes.format, "json");
  assert.equal(jsonRes.suggestedFilename, "openapi.json");
  assert.deepEqual(JSON.parse(jsonRes.content), jsonRes.spec);
});

test("end-to-end roundtrip: export OpenAPI YAML -> parseYaml -> ingest(api) preserves paths, methods, statuses, schemas", async () => {
  await withTempDir("vc-openapi-e2e-", async (dir) => {
    const server = await startServer((req, res) => {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && parsed.pathname === "/api/tasks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: 2, filter: parsed.searchParams.get("status") || "all" }));
        return;
      }
      if (req.method === "POST" && parsed.pathname === "/api/tasks") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "t-1", created: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    try {
      const originalContract = makeContract(
        [
          {
            id: "inv-get-tasks",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "List tasks",
            tags: ["api", "tasks"],
            input: {
              method: "GET",
              path: "/api/tasks",
              query: { status: "open" }
            },
            expected: {
              status: 200,
              jsonSchema: {
                type: "object",
                required: ["ok", "count"],
                properties: {
                  ok: { type: "boolean" },
                  count: { type: "integer" }
                }
              }
            },
            tolerance: {}
          },
          {
            id: "inv-create-task",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "Create task",
            tags: ["api", "tasks"],
            input: {
              method: "POST",
              path: "/api/tasks",
              body: { title: "Ship OpenAPI exporter" }
            },
            expected: {
              status: 201,
              jsonSchema: {
                type: "object",
                required: ["id", "created"],
                properties: {
                  id: { type: "string" },
                  created: { type: "boolean" }
                }
              }
            },
            tolerance: {}
          }
        ],
        server.baseUrl
      );

      const outPath = path.join(dir, "openapi.yaml");
      const written = writeOpenApiSpec(originalContract, { outPath, format: "yaml" });
      const rawYaml = fs.readFileSync(written.outPath, "utf8");
      const parsedSpec = parseYaml(rawYaml) as Record<string, unknown>;
      assert.deepEqual(parsedSpec, written.spec);

      const ingested = await ingest({
        domain: "api",
        source: written.outPath,
        baseUrl: server.baseUrl,
        includeMutating: true
      });

      assert.equal(ingested.domain, "api");
      assert.equal(ingested.invariants.length, 2);

      const getInv = ingested.invariants.find((i) => i.input.method === "GET" && i.input.path === "/api/tasks");
      const postInv = ingested.invariants.find((i) => i.input.method === "POST" && i.input.path === "/api/tasks");
      assert.ok(getInv, "GET /api/tasks should roundtrip through ingest");
      assert.ok(postInv, "POST /api/tasks should roundtrip through ingest");

      assert.equal(getInv.expected.status, 200);
      assert.deepEqual(getInv.expected.jsonSchema, {
        type: "object",
        required: ["ok", "count"],
        properties: {
          ok: { type: "boolean" },
          count: { type: "integer" }
        }
      });

      assert.equal(postInv.expected.status, 201);
      assert.deepEqual(postInv.expected.jsonSchema, {
        type: "object",
        required: ["id", "created"],
        properties: {
          id: { type: "string" },
          created: { type: "boolean" }
        }
      });
    } finally {
      await server.close();
    }
  });
});

test("holdout zero-leakage: holdout HTTP invariants never appear in spec, content, or skippedIds", () => {
  const contract = makeContract([
    {
      id: "inv-public-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Public health check",
      tags: ["public"],
      input: { method: "GET", path: "/health" },
      expected: { status: 200, jsonSubset: { ok: true } },
      tolerance: {}
    },
    {
      id: "inv-holdout-secret-admin",
      domain: "api",
      type: "http",
      severity: "hard",
      holdout: true,
      holdoutHint: "Holdout probe #1",
      description: "SECRET_HOLDOUT_DESCRIPTION_DO_NOT_LEAK",
      tags: ["holdout", "secret-admin-tag"],
      input: {
        method: "POST",
        path: "/internal/holdout-vault-endpoint",
        query: { holdoutFlag: "classified" },
        body: { secretPayload: "classified-value" }
      },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-holdout-cmd",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "Holdout CLI check",
      tags: ["holdout"],
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  for (const format of ["yaml", "json"] as OpenApiExportFormat[]) {
    const res = exportOpenApiSpec(contract, { format });
    assert.equal(res.excludedHoldoutCount, 2);
    assert.equal(res.endpointCount, 1);
    assert.equal(res.pathCount, 1);
    assert.equal(res.skippedCount, 0);
    assert.deepEqual(res.skippedIds, []);

    const serialized = `${res.content}\n${JSON.stringify(res.spec)}`;
    assert.ok(!serialized.includes("inv-holdout-secret-admin"));
    assert.ok(!serialized.includes("inv-holdout-cmd"));
    assert.ok(!serialized.includes("SECRET_HOLDOUT_DESCRIPTION_DO_NOT_LEAK"));
    assert.ok(!serialized.includes("holdout-vault-endpoint"));
    assert.ok(!serialized.includes("secret-admin-tag"));
    assert.ok(!serialized.includes("classified-value"));
  }
});

test("secret redaction strips sensitive headers, URL userinfo, query secrets, vault paths, body secrets, and __proto__", () => {
  const pollutedBody = JSON.parse(
    JSON.stringify({
      username: "alice",
      password: "super-secret-password-999",
      secret: "top-secret-value",
      accessToken: "atk_live_1234567890",
      apiKey: "sk_live_body_key_999",
      nested: {
        privateKey: "-----BEGIN PRIVATE KEY-----",
        note: "See https://bob:hunter2@internal.example.com/doc and /srv/.vibecode-vault/holdouts.json with Bearer eyJhbGciOiJIUzI1NiJ9"
      }
    }).replace(
      '{"username":',
      '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","username":'
    )
  );

  const pollutedSchema = JSON.parse(
    '{"type":"object","__proto__":{"evil":1},"properties":{"id":{"type":"string","example":"u-1"},"apiKey":{"type":"string","example":"sk_live_schema_leak","default":"sk_default_leak"},"__proto__":{"type":"string"}}}'
  );

  const contract = makeContract(
    [
      {
        id: "inv-login",
        domain: "api",
        type: "http",
        severity: "hard",
        description:
          "Authenticate against https://admin:pw123@auth.example.com/login using Bearer live_secret_token_abc and C:\\repo\\.vibecode-vault\\keys.json",
        tags: ["auth"],
        input: {
          method: "POST",
          path: "https://svc:svcpass@auth.example.com/v1/login?api_key=sk_live_inline_secret&region=us-east",
          query: {
            access_token: "tok_structured_secret",
            limit: 10
          },
          headers: {
            Authorization: "Bearer super_secret_header_jwt",
            Cookie: "session=secret_cookie_val",
            "X-API-Key": "sk_live_header_secret",
            "X-Custom-Auth": "Basic dXNlcjpwYXNzMTIz",
            "X-Tenant": "acme-corp"
          },
          body: pollutedBody
        },
        expected: {
          status: 200,
          jsonSchema: pollutedSchema
        },
        tolerance: {}
      }
    ],
    "https://root:rootpass@auth.example.com/api?token=leak_me"
  );

  const res = exportOpenApiSpec(contract, {
    format: "yaml",
    serverUrl: "https://user:pass@public.example.com/v1?secret=drop_me"
  });

  const combined = `${res.content}\n${JSON.stringify(res.spec)}`;

  // No leaked secrets anywhere
  const forbiddenSecrets = [
    "super_secret_header_jwt",
    "secret_cookie_val",
    "sk_live_header_secret",
    "dXNlcjpwYXNzMTIz",
    "sk_live_inline_secret",
    "tok_structured_secret",
    "super-secret-password-999",
    "top-secret-value",
    "atk_live_1234567890",
    "sk_live_body_key_999",
    "BEGIN PRIVATE KEY",
    "hunter2",
    "pw123",
    "svcpass",
    "rootpass",
    "user:pass",
    "drop_me",
    "live_secret_token_abc",
    "eyJhbGciOiJIUzI1NiJ9",
    ".vibecode-vault",
    "sk_live_schema_leak",
    "sk_default_leak",
    "__proto__",
    "polluted"
  ];
  for (const secret of forbiddenSecrets) {
    assert.ok(!combined.includes(secret), `Secret or forbidden token leaked: ${secret}`);
  }

  // Server URL sanitized
  assert.deepEqual(res.spec.servers, [{ url: "https://public.example.com/v1" }]);

  const op = (res.spec.paths as Record<string, Record<string, Record<string, unknown>>>)["/v1/login"].post;
  const params = op.parameters as Array<Record<string, unknown>>;

  // Sensitive headers completely omitted; safe header retained
  const headerParams = params.filter((p) => p.in === "header");
  assert.deepEqual(headerParams, [
    { name: "X-Tenant", in: "header", required: false, schema: { type: "string" }, example: "acme-corp" }
  ]);

  // Sensitive query params kept as definitions WITHOUT example/default
  const apiKeyParam = params.find((p) => p.in === "query" && p.name === "api_key");
  const accessTokenParam = params.find((p) => p.in === "query" && p.name === "access_token");
  const regionParam = params.find((p) => p.in === "query" && p.name === "region");
  const limitParam = params.find((p) => p.in === "query" && p.name === "limit");
  assert.deepEqual(apiKeyParam, { name: "api_key", in: "query", required: false, schema: { type: "string" } });
  assert.deepEqual(accessTokenParam, { name: "access_token", in: "query", required: false, schema: { type: "string" } });
  assert.equal(regionParam?.example, "us-east");
  assert.equal(limitParam?.example, 10);

  // Request body example redacted, non-secret fields preserved
  const reqBody = op.requestBody as Record<string, unknown>;
  const bodyMedia = (reqBody.content as Record<string, Record<string, unknown>>)["application/json"];
  const bodyExample = bodyMedia.example as Record<string, unknown>;
  assert.equal(bodyExample.username, "alice");
  assert.equal(bodyExample.password, "[REDACTED]");
  assert.equal(bodyExample.secret, "[REDACTED]");
  assert.equal(bodyExample.accessToken, "[REDACTED]");
  assert.equal(bodyExample.apiKey, "[REDACTED]");
  assert.equal((bodyExample.nested as Record<string, unknown>).privateKey, "[REDACTED]");

  // Response schema kept safe properties and stripped secret examples
  const respSchema = (
    ((op.responses as Record<string, Record<string, unknown>>)["200"].content as Record<string, Record<string, unknown>>)[
      "application/json"
    ]
  ).schema as Record<string, unknown>;
  const respProps = respSchema.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(respProps.id, { type: "string", example: "u-1" });
  assert.deepEqual(respProps.apiKey, { type: "string" });
});

test("skips non-http invariants and unsupported HTTP methods into skippedIds", () => {
  const contract = makeContract([
    {
      id: "inv-cli-help",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI help",
      tags: ["cli"],
      input: { args: ["--help"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-web-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Home page",
      tags: ["web"],
      input: { path: "/" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-repo-main",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Repo exports",
      tags: ["repo"],
      input: { modulePath: "src/index.ts" },
      expected: { exports: [] },
      tolerance: {}
    },
    {
      id: "inv-http-trace",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Unsupported TRACE method",
      tags: ["api"],
      input: { method: "TRACE", path: "/debug" },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-http-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Health endpoint",
      tags: ["api"],
      input: { method: "GET", path: "/health" },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const res = exportOpenApiSpec(contract);
  assert.equal(res.endpointCount, 1);
  assert.equal(res.pathCount, 1);
  assert.equal(res.skippedCount, 4);
  assert.deepEqual(res.skippedIds, ["inv-cli-help", "inv-web-home", "inv-repo-main", "inv-http-trace"]);
});

test("merges operations when multiple invariants share the same path and HTTP method", () => {
  const contract = makeContract([
    {
      id: "inv-users-ok",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Fetch users list (success)",
      tags: ["users"],
      input: {
        method: "GET",
        path: "/users",
        query: { page: 1 }
      },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["users"],
          properties: { users: { type: "array", items: { type: "string" } } }
        }
      },
      tolerance: {}
    },
    {
      id: "inv-users-not-found",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Secondary summary that must not overwrite",
      tags: ["users", "errors"],
      input: {
        method: "GET",
        path: "/users?role=admin",
        query: { page: 2 },
        headers: { "X-Trace-Id": "trace-abc" }
      },
      expected: {
        status: [404, 200],
        jsonSchema: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" } }
        }
      },
      tolerance: {}
    }
  ]);

  const res = exportOpenApiSpec(contract);
  assert.equal(res.endpointCount, 1);
  assert.equal(res.pathCount, 1);

  const op = (res.spec.paths as Record<string, Record<string, Record<string, unknown>>>)["/users"].get;
  assert.equal(op.operationId, "invUsersOk");
  assert.equal(op.summary, "Fetch users list (success)");
  assert.deepEqual(op.tags, ["users", "errors"]);

  const params = op.parameters as Array<Record<string, unknown>>;
  assert.deepEqual(
    params.map((p) => `${p.in}:${p.name}`),
    ["query:page", "query:role", "header:X-Trace-Id"]
  );
  // First page param example preserved
  assert.equal(params[0].example, 1);

  const responses = op.responses as Record<string, Record<string, unknown>>;
  assert.ok("200" in responses);
  assert.ok("404" in responses);

  // Existing 200 schema was NOT overwritten
  const schema200 = (
    (responses["200"].content as Record<string, Record<string, unknown>>)["application/json"]
  ).schema as Record<string, unknown>;
  assert.deepEqual(schema200.required, ["users"]);

  // Additional 404 response schema was merged
  const schema404 = (
    (responses["404"].content as Record<string, Record<string, unknown>>)["application/json"]
  ).schema as Record<string, unknown>;
  assert.deepEqual(schema404.required, ["error"]);
});

test("writeOpenApiSpec writes atomically and validates contract/format/outPath errors", async () => {
  const contract = makeContract([
    {
      id: "inv-ping",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Ping",
      tags: ["api"],
      input: { method: "GET", path: "/ping" },
      expected: { status: 200, jsonSubset: { pong: true } },
      tolerance: {}
    }
  ]);

  await withTempDir("vc-openapi-write-", (dir) => {
    const nestedYaml = path.join(dir, "nested", "docs", "openapi.yaml");
    const yamlOut = writeOpenApiSpec(contract, { outPath: nestedYaml, format: "yaml" });
    assert.equal(yamlOut.outPath, path.resolve(nestedYaml));
    assert.equal(fs.readFileSync(yamlOut.outPath, "utf8"), yamlOut.content);

    const siblings = fs.readdirSync(path.dirname(yamlOut.outPath));
    assert.deepEqual(siblings, ["openapi.yaml"]);

    const nestedJson = path.join(dir, "nested", "docs", "openapi.json");
    const jsonOut = writeOpenApiSpec(contract, { outPath: nestedJson, format: "json" });
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonOut.outPath, "utf8")), jsonOut.spec);
  });

  // Unsupported format
  assert.throws(
    () => exportOpenApiSpec(contract, { format: "xml" as OpenApiExportFormat }),
    (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
  );

  // Invalid contract
  assert.throws(
    () => exportOpenApiSpec(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportOpenApiSpec({} as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  // Invalid outPath
  assert.throws(
    () => writeOpenApiSpec(contract, { outPath: "" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writeOpenApiSpec(contract, { outPath: "bad\0path.yaml" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("handles text/plain responses, 204 No Content, PATCH custom content-type, and non-HTTP source refs", () => {
  const contract = makeContract(
    [
      {
        id: "inv-text-status",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Plain text status",
        tags: [],
        input: {},
        expected: {
          status: 200,
          bodyContains: "OK"
        },
        tolerance: {}
      },
      {
        id: "inv-delete-item",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Delete item returns 204",
        tags: ["items"],
        input: {
          method: "DELETE",
          path: "items/42"
        },
        expected: {
          status: 204
        },
        tolerance: {}
      },
      {
        id: "inv-patch-item",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Patch item with merge-patch",
        tags: ["items"],
        input: {
          method: "PATCH",
          path: "/items/42",
          headers: {
            "Content-Type": "application/merge-patch+json; charset=utf-8"
          },
          body: { status: "archived" }
        },
        expected: {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" }
        },
        tolerance: {}
      }
    ],
    "./local-openapi.yaml"
  );

  const res = exportOpenApiSpec(contract, { format: "yaml" });
  assert.equal(res.endpointCount, 3);
  assert.equal(res.pathCount, 2);
  assert.equal("servers" in res.spec, false);

  const paths = res.spec.paths as Record<string, Record<string, Record<string, unknown>>>;
  // Default method GET and default path /
  const rootGet = paths["/"].get;
  assert.deepEqual(
    ((rootGet.responses as Record<string, Record<string, unknown>>)["200"].content as Record<string, unknown>)[
      "text/plain"
    ],
    { schema: { type: "string" } }
  );

  // Relative path normalized with leading / and 204 has no content
  const delOp = paths["/items/42"].delete;
  assert.deepEqual((delOp.responses as Record<string, Record<string, unknown>>)["204"], {
    description: "No Content"
  });

  // PATCH preserves custom media type and expected JSON content-type
  const patchOp = paths["/items/42"].patch;
  const patchReq = patchOp.requestBody as Record<string, unknown>;
  assert.ok("application/merge-patch+json" in (patchReq.content as Record<string, unknown>));
  const patchResp = (patchOp.responses as Record<string, Record<string, unknown>>)["200"];
  assert.deepEqual(
    (patchResp.content as Record<string, unknown>)["application/json"],
    { schema: { type: "object" } }
  );

  assert.deepEqual(parseYaml(res.content), res.spec);
});

test("serializeYaml supports custom indent, unicode strings, and validates indent/maxDepth options", () => {
  const doc = {
    title: "API v1 — café 🚀",
    items: [
      {
        id: "001",
        nested: { enabled: true, tags: ["alpha", "beta: gamma"] }
      }
    ]
  };
  const yaml4 = serializeYaml(doc, { indent: 4 });
  assert.deepEqual(parseYaml(yaml4), doc);
  assert.match(yaml4, /\n    - id: "001"\n/);

  assert.throws(
    () => serializeYaml({}, { indent: 0 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => serializeYaml({}, { maxDepth: 0 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("stringified JSON requestBody parses for schema synthesis and redacts secret fields", () => {
  const contract = makeContract([
    {
      id: "inv-raw-json-body",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Create token with stringified JSON body",
      tags: ["auth"],
      input: {
        method: "POST",
        path: "/v1/tokens",
        headers: { "Content-Type": "application/json" },
        body: '{"label":"ci-runner","clientSecret":"cs_live_secret_987","__proto__":{"polluted":true}}'
      },
      expected: { status: 201 },
      tolerance: {}
    }
  ]);

  const res = exportOpenApiSpec(contract, { format: "yaml" });
  assert.ok(!res.content.includes("cs_live_secret_987"));
  assert.ok(!res.content.includes("__proto__"));
  const op = (res.spec.paths as Record<string, Record<string, Record<string, unknown>>>)["/v1/tokens"].post;
  const media = ((op.requestBody as Record<string, unknown>).content as Record<string, Record<string, unknown>>)[
    "application/json"
  ];
  assert.deepEqual(media.example, { label: "ci-runner", clientSecret: "[REDACTED]" });
  assert.equal((media.schema as Record<string, unknown>).type, "object");
  assert.deepEqual(parseYaml(res.content), res.spec);
});


