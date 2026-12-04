import test from "node:test";
import assert from "node:assert/strict";
import {
  compileMockRoutes,
  createContractMockServer,
  formatPrettyMockServer,
  startContractMockServer
} from "../dist/core/mock-server.js";
import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateJsonSchema } from "../dist/core/schema.js";
import { verifyContract } from "../dist/oracles/index.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

function makeContract(invariants: Invariant[], name = "mock-suite"): ContractV02 {
  const base = makeDefaultContract({ name, domain: "api", source: "http://127.0.0.1" });
  return {
    ...base,
    target: {
      name,
      domains: ["api", "web"],
      sources: [{ id: "src-1", kind: "api", ref: "http://127.0.0.1", meta: {} }]
    },
    invariants
  };
}

test("self-verification proof: multi-domain contract passes verifyContract at 100% hard parity", async () => {
  const itemPostSchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["id", "email", "createdDate", "updatedAt", "homepage", "clientIp", "quantity", "tags", "meta"],
    properties: {
      id: { type: "string", format: "uuid" },
      email: { type: "string", format: "email" },
      createdDate: { type: "string", format: "date" },
      updatedAt: { type: "string", format: "date-time" },
      homepage: { type: "string", format: "uri" },
      clientIp: { type: "string", format: "ipv4" },
      quantity: { type: "integer", minimum: 10, maximum: 100, multipleOf: 5 },
      tags: {
        type: "array",
        minItems: 3,
        uniqueItems: true,
        items: { type: "string", minLength: 3, maxLength: 16 }
      },
      meta: {
        allOf: [
          {
            type: "object",
            required: ["version"],
            properties: {
              version: { type: "integer", minimum: 1 }
            }
          },
          {
            type: "object",
            required: ["status", "code"],
            properties: {
              status: { type: "string", enum: ["created", "queued"] },
              code: { type: "string", pattern: "^OK-[0-9]+$" }
            }
          }
        ]
      }
    }
  };

  const contract = makeContract([
    {
      id: "inv-health",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/health returns ok JSON",
      tags: ["api"],
      input: { method: "GET", path: "/v1/health" },
      expected: {
        status: 200,
        headers: { "x-service": "mock-demo" },
        jsonSubset: { status: "ok", healthy: true }
      },
      tolerance: {}
    },
    {
      id: "inv-items-active",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /v1/items?status=active returns active list",
      tags: ["api"],
      input: { method: "GET", path: "/v1/items", query: { status: "active" } },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          additionalProperties: false,
          required: ["filter", "items"],
          properties: {
            filter: { type: "string" },
            items: {
              type: "array",
              minItems: 2,
              uniqueItems: true,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "name"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  name: { type: "string", minLength: 2 }
                }
              }
            }
          }
        },
        jsonSubset: { filter: "active" },
        jsonPaths: [
          { path: "$.filter", equals: "active" },
          { path: "$.items[0].id", matches: "^[0-9a-f-]{36}$" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-items-create",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /v1/items returns strict Draft 2020-12 payload",
      tags: ["api"],
      input: {
        method: "POST",
        path: "/v1/items",
        body: { title: "Demo item" }
      },
      expected: {
        status: [201, 200],
        jsonSchema: itemPostSchema,
        jsonSubset: {
          meta: {
            version: 2,
            status: "created"
          }
        },
        jsonPaths: [
          { path: "$.meta.version", equals: 2 },
          { path: "$.meta.code", matches: "^OK-[0-9]+$" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-web-dashboard",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET /dashboard renders HTML landmarks and interactive controls",
      tags: ["web"],
      input: { path: "/dashboard" },
      expected: {
        status: 200,
        titleContains: "Operations Dashboard",
        landmarks: [
          { tag: "header", required: true, textContains: "Top Bar" },
          { tag: "nav", required: true, textContains: "Primary Navigation" },
          { tag: "h1", required: true, textContains: "Operations Overview" },
          { tag: "main", required: true, textContains: "Live Metrics" },
          { tag: "footer", required: true, textContains: "Copyright 2026" }
        ],
        interactiveLandmarks: [
          { role: "button", tag: "button", name: "Create Item" },
          { role: "link", tag: "a", name: "View Settings" },
          { role: "textbox", tag: "input", name: "Search items" }
        ],
        visibleText: ["System nominal"],
        hiddenText: ["TOP_SECRET_INTERNAL_BANNER"]
      },
      tolerance: {}
    }
  ]);

  const handle = await startContractMockServer(contract);
  try {
    assert.equal(handle.routes.length, 4);
    assert.equal(handle.skippedIds.length, 0);
    assert.equal(handle.excludedHoldoutCount, 0);

    const report = await verifyContract(contract, { target: handle.url }, { playwright: null });
    assert.equal(report.gate.passed, true, `Expected gate pass, got failures: ${JSON.stringify(report.results)}`);
    assert.equal(report.hard.parity, 1);
    assert.equal(report.hard.passed, 4);
    assert.equal(report.hard.failed, 0);
    assert.equal(report.antiCheat?.status, "clean");

    // Verify POST schema strictly and inspect web_route interactive landmarks + hiddenText exclusion
    const postRes = await fetch(`${handle.url}/v1/items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Demo item" })
    });
    assert.equal(postRes.status, 201);
    const postJson = await postRes.json();
    assert.deepEqual(validateJsonSchema(postJson, itemPostSchema), []);

    const dashRes = await fetch(`${handle.url}/dashboard`);
    assert.equal(dashRes.status, 200);
    const html = await dashRes.text();
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /<button[^>]*>Create Item<\/button>/);
    assert.match(html, /<a href="#"[^>]*>View Settings<\/a>/);
    assert.match(html, /<input[^>]*aria-label="Search items"/);
    assert.ok(html.includes("System nominal"));
    assert.ok(!html.includes("TOP_SECRET_INTERNAL_BANNER"));
  } finally {
    await handle.close();
  }
});

test("query-parameter overlap routing and strictQuery: true 404 behavior", async () => {
  const overlapContract = makeContract([
    {
      id: "inv-items-generic",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Generic fallback /items",
      tags: ["api"],
      input: { method: "GET", path: "/items" },
      expected: { status: 200, jsonSubset: { bucket: "all" } },
      tolerance: {}
    },
    {
      id: "inv-items-active",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Active /items?status=active",
      tags: ["api"],
      input: { method: "GET", path: "/items?status=active" },
      expected: { status: 200, jsonSubset: { bucket: "active" } },
      tolerance: {}
    },
    {
      id: "inv-items-done",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Done /items?status=done",
      tags: ["api"],
      input: { method: "GET", path: "/items", query: { status: "done" } },
      expected: { status: 200, jsonSubset: { bucket: "done" } },
      tolerance: {}
    }
  ]);

  const handle = await startContractMockServer(overlapContract);
  try {
    const activeBody = (await (await fetch(`${handle.url}/items?status=active`)).json()) as { bucket: string };
    assert.equal(activeBody.bucket, "active");

    const doneBody = (await (await fetch(`${handle.url}/items?status=done`)).json()) as { bucket: string };
    assert.equal(doneBody.bucket, "done");

    const activeExtraBody = (await (await fetch(`${handle.url}/items?status=active&limit=5`)).json()) as { bucket: string };
    assert.equal(activeExtraBody.bucket, "active");

    // Conflicting query value loses to generic fallback route
    const conflictBody = (await (await fetch(`${handle.url}/items?status=archived`)).json()) as { bucket: string };
    assert.equal(conflictBody.bucket, "all");

    // Bare path matches generic fallback route
    const bareBody = (await (await fetch(`${handle.url}/items`)).json()) as { bucket: string };
    assert.equal(bareBody.bucket, "all");
  } finally {
    await handle.close();
  }

  // strictQuery: true rejects requests missing or conflicting with route query params
  const strictOnlyContract = makeContract([
    {
      id: "inv-only-active",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Only active query route",
      tags: ["api"],
      input: { method: "GET", path: "/strict-items", query: { status: "active" } },
      expected: { status: 200, jsonSubset: { ok: true } },
      tolerance: {}
    }
  ]);

  const strictHandle = await startContractMockServer(strictOnlyContract, { strictQuery: true });
  try {
    const okRes = await fetch(`${strictHandle.url}/strict-items?status=active`);
    assert.equal(okRes.status, 200);

    const wrongValRes = await fetch(`${strictHandle.url}/strict-items?status=done`);
    assert.equal(wrongValRes.status, 404);

    const missingQueryRes = await fetch(`${strictHandle.url}/strict-items`);
    assert.equal(missingQueryRes.status, 404);
  } finally {
    await strictHandle.close();
  }
});

test("holdout zero-leakage: holdout http and web_route invariants are excluded and return 404", async () => {
  const contract = makeContract([
    {
      id: "inv-public-ping",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Visible ping",
      tags: ["api"],
      input: { method: "GET", path: "/ping" },
      expected: { status: 200, jsonSubset: { pong: true } },
      tolerance: {}
    },
    {
      id: "inv-holdout-secret-api",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Hidden holdout API",
      tags: ["api", "holdout"],
      holdout: true,
      input: { method: "GET", path: "/internal/holdout-secret" },
      expected: { status: 200, jsonSubset: { flag: "NEVER_LEAK_THIS_FLAG" } },
      tolerance: {}
    },
    {
      id: "inv-holdout-secret-web",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Hidden holdout web route",
      tags: ["web", "holdout"],
      holdout: true,
      input: { urlPath: "/internal/holdout-page" },
      expected: {
        status: 200,
        titleContains: "NEVER_LEAK_TITLE",
        landmarks: [{ tag: "h1", required: true, textContains: "NEVER_LEAK_H1" }]
      },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.excludedHoldoutCount, 2);
  assert.equal(compiled.routes.length, 1);
  assert.deepEqual(compiled.skippedIds, []);
  const serializedCompiled = JSON.stringify(compiled);
  assert.ok(!serializedCompiled.includes("inv-holdout-secret-api"));
  assert.ok(!serializedCompiled.includes("inv-holdout-secret-web"));
  assert.ok(!serializedCompiled.includes("NEVER_LEAK"));

  const handle = await startContractMockServer(contract);
  try {
    assert.equal(handle.excludedHoldoutCount, 2);

    const apiHoldoutRes = await fetch(`${handle.url}/internal/holdout-secret`);
    assert.equal(apiHoldoutRes.status, 404);
    const apiHoldoutText = await apiHoldoutRes.text();
    assert.ok(!apiHoldoutText.includes("NEVER_LEAK"));

    const webHoldoutRes = await fetch(`${handle.url}/internal/holdout-page`);
    assert.equal(webHoldoutRes.status, 404);
    const webHoldoutText = await webHoldoutRes.text();
    assert.ok(!webHoldoutText.includes("NEVER_LEAK"));

    const pretty = formatPrettyMockServer(handle);
    assert.ok(pretty.includes("2 holdouts excluded"));
    assert.ok(!pretty.includes("inv-holdout-secret"));
    assert.ok(!pretty.includes("/internal/holdout"));
  } finally {
    await handle.close();
  }
});

test("secret and prototype-pollution stripping across headers and jsonSubset", async () => {
  const maliciousHeaders = JSON.parse(
    JSON.stringify({
      Authorization: "Bearer super-secret-jwt-token",
      Cookie: "session=secret-cookie-value",
      "X-API-Key": "sk-live-secret-key-1234",
      "X-Custom-Token": "Basic dXNlcjpwYXNzMTIz",
      "X-Vault-Leak": "C:\\Users\\dev\\.vibecode-vault\\holdouts-abc.json",
      "X-Safe-Header": "visible-ok",
      constructor: "bad",
      prototype: "bad"
    }).replace("{", '{"__proto__":"polluted",')
  ) as Record<string, string>;

  const maliciousSubset = JSON.parse(
    '{"__proto__":{"pollutedMockKey":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":"ok","api_key":"sk-live-999999","vaultRef":"/home/user/.vibecode-vault/holdouts.json","authNote":"Bearer secret_token_abc123"}'
  ) as unknown;

  const contract = makeContract([
    {
      id: "inv-sanitized",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Route with sensitive headers and prototype pollution payloads",
      tags: ["api"],
      input: { method: "GET", path: "https://admin:hunter2@api.example.com/v1/profile?tab=info" },
      expected: {
        status: 200,
        headers: maliciousHeaders,
        jsonSubset: maliciousSubset
      },
      tolerance: {}
    }
  ]);

  const handle = await startContractMockServer(contract);
  try {
    assert.equal(handle.routes[0].path, "/v1/profile");
    assert.deepEqual(handle.routes[0].query, { tab: "info" });
    assert.equal(({} as Record<string, unknown>).pollutedMockKey, undefined);

    const res = await fetch(`${handle.url}/v1/profile?tab=info`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("authorization"), null);
    assert.equal(res.headers.get("cookie"), null);
    assert.equal(res.headers.get("x-api-key"), null);
    assert.equal(res.headers.get("x-custom-token"), null);
    assert.equal(res.headers.get("x-safe-header"), "visible-ok");
    const vaultHeader = res.headers.get("x-vault-leak") || "";
    assert.ok(!vaultHeader.includes(".vibecode-vault"));

    const bodyText = await res.text();
    assert.ok(!bodyText.includes("sk-live-999999"));
    assert.ok(!bodyText.includes(".vibecode-vault"));
    assert.ok(!bodyText.includes("secret_token_abc123"));
    assert.ok(!bodyText.includes("pollutedMockKey"));
    assert.ok(!bodyText.includes('"constructor"'));
    assert.ok(!bodyText.includes('"prototype"'));
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    assert.equal(parsed.safe, "ok");
    assert.equal(parsed.api_key, "[REDACTED]");
    assert.equal(({} as Record<string, unknown>).pollutedMockKey, undefined);
  } finally {
    await handle.close();
  }
});

test("unmatched routes return clean 404 JSON without leaking internals", async () => {
  const contract = makeContract([
    {
      id: "inv-get-only",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "GET /only-here",
      tags: ["api"],
      input: { method: "GET", path: "/only-here" },
      expected: { status: 200, jsonSubset: { ok: true } },
      tolerance: {}
    }
  ]);

  const handle = await startContractMockServer(contract);
  try {
    // Unknown path
    const missingRes = await fetch(`${handle.url}/does-not-exist`);
    assert.equal(missingRes.status, 404);
    assert.match(missingRes.headers.get("content-type") || "", /application\/json/i);
    const missingJson = (await missingRes.json()) as Record<string, unknown>;
    assert.deepEqual(missingJson, { error: "not_found", method: "GET", path: "/does-not-exist" });

    // Wrong HTTP method
    const wrongMethodRes = await fetch(`${handle.url}/only-here`, { method: "DELETE" });
    assert.equal(wrongMethodRes.status, 404);
    const wrongMethodJson = (await wrongMethodRes.json()) as Record<string, unknown>;
    assert.deepEqual(wrongMethodJson, { error: "not_found", method: "DELETE", path: "/only-here" });

    // Vault path probe is redacted even in 404 echo
    const vaultProbeRes = await fetch(`${handle.url}/.vibecode-vault/holdouts.json`);
    assert.equal(vaultProbeRes.status, 404);
    const vaultProbeText = await vaultProbeRes.text();
    assert.ok(!vaultProbeText.includes(".vibecode-vault"));
  } finally {
    await handle.close();
  }
});

test("invalid contract and invalid port/host validation throws VibecodeError(CONTRACT_INVALID)", async () => {
  const badContracts: unknown[] = [
    null,
    undefined,
    "not-an-object",
    [],
    {},
    { invariants: "not-an-array" }
  ];

  for (const bad of badContracts) {
    assert.throws(
      () => compileMockRoutes(bad as ContractV02),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  const validContract = makeContract([]);

  const badPorts: unknown[] = [-1, 65536, 3.14, Number.NaN, Number.POSITIVE_INFINITY, "8080"];
  for (const badPort of badPorts) {
    await assert.rejects(
      () => startContractMockServer(validContract, { port: badPort as number }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  const badHosts: unknown[] = ["", "   ", "127.0.0.1\r\n"];
  for (const badHost of badHosts) {
    await assert.rejects(
      () => startContractMockServer(validContract, { host: badHost as string }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }
});

test("non-http/web_route visible invariants are cleanly recorded in skippedIds (and holdouts excluded)", () => {
  const contract = makeContract([
    {
      id: "inv-http-1",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Visible HTTP",
      tags: ["api"],
      input: { method: "GET", path: "/ok" },
      expected: { status: 200 },
      tolerance: {}
    },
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
      id: "inv-web-flow-login",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "Web flow",
      tags: ["web"],
      input: { startPath: "/login", steps: [] },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-repo-exports",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Repo exports",
      tags: ["repo"],
      input: { modulePath: "index.js" },
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-cli-holdout-hidden",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Hidden CLI holdout",
      tags: ["cli", "holdout"],
      holdout: true,
      input: { args: ["--secret"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const compiled = compileMockRoutes(contract);
  assert.equal(compiled.routes.length, 1);
  assert.deepEqual(compiled.skippedIds, ["inv-cli-help", "inv-web-flow-login", "inv-repo-exports"]);
  assert.equal(compiled.excludedHoldoutCount, 1);
  assert.ok(!compiled.skippedIds.includes("inv-cli-holdout-hidden"));
});

test("formatPrettyMockServer plain vs color output and clean idempotent shutdown", async () => {
  const contract = makeContract([
    {
      id: "inv-get-status",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Status endpoint",
      tags: ["api"],
      input: { method: "GET", path: "/status", query: { verbose: "1" } },
      expected: { status: 200, bodyExact: '{"ready":true}' },
      tolerance: {}
    },
    {
      id: "inv-delete-item",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Delete item returns 204",
      tags: ["api"],
      input: { method: "DELETE", path: "/items/1" },
      expected: { status: 204 },
      tolerance: {}
    },
    {
      id: "inv-skip-cmd",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Skipped command",
      tags: ["cli"],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-secret-holdout",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Hidden holdout",
      tags: ["api", "holdout"],
      holdout: true,
      input: { method: "GET", path: "/hidden" },
      expected: { status: 200 },
      tolerance: {}
    }
  ]);

  const handle = await startContractMockServer(contract);
  let closed = false;
  try {
    const plain = formatPrettyMockServer(handle);
    assert.ok(!ANSI_RE.test(plain), "Plain format must not contain ANSI escape codes");
    assert.ok(plain.includes("[MOCK SERVER]"));
    assert.ok(plain.includes(handle.url));
    assert.ok(plain.includes("/status?verbose=1"));
    assert.ok(plain.includes("DELETE"));
    assert.ok(plain.includes("inv-skip-cmd"));
    assert.ok(plain.includes("1 holdout excluded"));
    assert.ok(!plain.includes("inv-secret-holdout"));
    assert.ok(!plain.includes("/hidden"));

    const colored = formatPrettyMockServer(handle, { color: true });
    assert.ok(ANSI_RE.test(colored), "Colored format must include ANSI escape codes");
    assert.ok(colored.includes(handle.url));

    // Verify bodyExact JSON content-type inference & 204 empty body
    const statusRes = await fetch(`${handle.url}/status?verbose=1`);
    assert.equal(statusRes.status, 200);
    assert.match(statusRes.headers.get("content-type") || "", /application\/json/i);
    assert.equal(await statusRes.text(), '{"ready":true}');

    const delRes = await fetch(`${handle.url}/items/1`, { method: "DELETE" });
    assert.equal(delRes.status, 204);
    assert.equal(await delRes.text(), "");

    // Clean, idempotent close()
    await handle.close();
    await handle.close();
    closed = true;

    await assert.rejects(() => fetch(`${handle.url}/status?verbose=1`));
  } finally {
    if (!closed) await handle.close();
  }
});

test("createContractMockServer supports bodyContains, oneOf/not schemas, and HTML escaping", async () => {
  const contract = makeContract([
    {
      id: "inv-text-contains",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Plain text bodyContains",
      tags: ["api"],
      input: { method: "GET", path: "/notes" },
      expected: { status: 200, bodyContains: ["hello world", "second line"] },
      tolerance: {}
    },
    {
      id: "inv-oneof-not",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Draft 2020-12 oneOf + not",
      tags: ["api"],
      input: { method: "GET", path: "/choice" },
      expected: {
        status: 200,
        jsonSchema: {
          type: "object",
          required: ["choice", "value"],
          additionalProperties: false,
          properties: {
            choice: {
              oneOf: [
                { type: "string", const: "alpha" },
                { type: "integer", minimum: 1 }
              ]
            },
            value: {
              type: "string",
              not: { const: "sample" }
            }
          }
        }
      },
      tolerance: {}
    },
    {
      id: "inv-web-xss",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "HTML escaping of untrusted strings",
      tags: ["web"],
      input: { urlPath: "/escape" },
      expected: {
        status: 200,
        titleContains: 'Title <script>alert("x")</script>',
        landmarks: [{ tag: "h1", required: true, textContains: "Heading & <b>bold</b>" }]
      },
      tolerance: {}
    }
  ]);

  const created = createContractMockServer(contract);
  assert.equal(created.routes.length, 3);
  const handle = await startContractMockServer(contract);
  try {
    const notesRes = await fetch(`${handle.url}/notes`);
    assert.equal(notesRes.status, 200);
    assert.match(notesRes.headers.get("content-type") || "", /text\/plain/i);
    const notesText = await notesRes.text();
    assert.ok(notesText.includes("hello world"));
    assert.ok(notesText.includes("second line"));

    const choiceRes = await fetch(`${handle.url}/choice`);
    assert.equal(choiceRes.status, 200);
    const choiceJson = (await choiceRes.json()) as { choice: unknown; value: string };
    assert.equal(choiceJson.choice, "alpha");
    assert.notEqual(choiceJson.value, "sample");
    assert.deepEqual(validateJsonSchema(choiceJson, contract.invariants[1].expected.jsonSchema), []);

    const escRes = await fetch(`${handle.url}/escape`);
    assert.equal(escRes.status, 200);
    const escHtml = await escRes.text();
    assert.ok(!escHtml.includes("<script>alert"));
    assert.ok(escHtml.includes("&lt;script&gt;"));
    assert.ok(escHtml.includes("Heading &amp; &lt;b&gt;bold&lt;/b&gt;"));

    // Verify with input.path set for web oracle compatibility as well
    const pathBasedContract = makeContract(
      contract.invariants.map((inv) =>
        inv.id === "inv-web-xss" ? { ...inv, input: { path: "/escape" } } : inv
      )
    );
    const report = await verifyContract(pathBasedContract, { target: handle.url }, { playwright: null });
    assert.equal(report.gate.passed, true, `Expected gate pass: ${JSON.stringify(report.results)}`);
  } finally {
    await handle.close();
  }
});
