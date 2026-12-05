import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { HttpResponseObservation, Invariant, OracleInvariantOutcome } from "../dist/core/types.js";
import { VibecodeError } from "../dist/core/errors.js";
import {
  CookieJar,
  interpolateWorkflowValue,
  verifyHttpWorkflow,
  verifyInvariant,
  type HttpWorkflowInput,
  type WorkflowStepSummary
} from "../dist/oracles/http-workflow.js";

const SECRET_COOKIE = "sess_secret_999";
const SECRET_TOKEN = "tok_secret_abc";

interface OrderRecord {
  id: string;
  item: string;
  qty: number;
  status: string;
  meta?: { buyer: string };
}

interface StatefulApiHarness {
  server: http.Server;
  baseUrl: string;
  orders: Map<string, OrderRecord>;
  deletedIds: string[];
  requestLog: Array<{ method: string; path: string }>;
  close(): Promise<void>;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(payload);
}

async function startStatefulApiServer(options: {
  patchMode?: "ok" | "fail-500" | "schema-drift" | "echo-secrets-fail";
} = {}): Promise<StatefulApiHarness> {
  const orders = new Map<string, OrderRecord>();
  const deletedIds: string[] = [];
  const requestLog: Array<{ method: string; path: string }> = [];

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    requestLog.push({ method, path: pathname });

    if (method === "POST" && pathname === "/login") {
      const body = await readJsonBody(req);
      if (body.username !== "alice" || body.password !== "pass_secret_123") {
        sendJson(res, 401, { error: "invalid_credentials" });
        return;
      }
      sendJson(
        res,
        200,
        { token: SECRET_TOKEN, user: { id: "u-1", roles: ["buyer", "member"] } },
        {
          "Set-Cookie": [`sid=${SECRET_COOKIE}; Path=/; HttpOnly`, "theme=dark; Path=/"],
          "X-Auth-Trace": "trace-login-1"
        }
      );
      return;
    }

    const cookieHeader = String(req.headers.cookie || "");
    const authHeader = String(req.headers.authorization || "");
    const hasCookie = cookieHeader.split(";").some((p) => p.trim() === `sid=${SECRET_COOKIE}`);
    const hasBearer = authHeader === `Bearer ${SECRET_TOKEN}`;
    if (!hasCookie || !hasBearer) {
      sendJson(res, 401, { error: "unauthorized", hasCookie, hasBearer });
      return;
    }

    if (method === "POST" && pathname === "/orders") {
      const body = await readJsonBody(req);
      const order: OrderRecord = {
        id: "ord-42",
        item: String(body.item || "widget"),
        qty: typeof body.qty === "number" ? body.qty : 1,
        status: "open",
        meta: { buyer: String(body.buyer || "u-1") }
      };
      orders.set(order.id, order);
      sendJson(res, 201, order, { "X-Order-Id": order.id });
      return;
    }

    const orderMatch = /^\/orders\/([^/]+)$/.exec(pathname);
    if (orderMatch) {
      const id = decodeURIComponent(orderMatch[1]);
      if (method === "GET") {
        const found = orders.get(id);
        if (!found) {
          sendJson(res, 404, { error: "not_found", id });
          return;
        }
        sendJson(res, 200, found);
        return;
      }
      if (method === "PATCH") {
        const found = orders.get(id);
        if (!found) {
          sendJson(res, 404, { error: "not_found", id });
          return;
        }
        if (options.patchMode === "fail-500") {
          sendJson(res, 500, { error: "inventory_locked", id });
          return;
        }
        if (options.patchMode === "schema-drift") {
          sendJson(res, 200, { id: found.id, status: 999, qty: "not-a-number" });
          return;
        }
        if (options.patchMode === "echo-secrets-fail") {
          sendJson(res, 422, {
            error: `bad request with ${SECRET_TOKEN} and ${SECRET_COOKIE}`,
            token: SECRET_TOKEN,
            cookieEcho: `sid=${SECRET_COOKIE}`
          });
          return;
        }
        const body = await readJsonBody(req);
        const updated: OrderRecord = {
          ...found,
          status: typeof body.status === "string" ? body.status : found.status,
          qty: typeof body.qty === "number" ? body.qty : found.qty
        };
        orders.set(id, updated);
        sendJson(res, 200, updated);
        return;
      }
      if (method === "DELETE") {
        const existed = orders.delete(id);
        if (!existed) {
          sendJson(res, 404, { error: "not_found", id });
          return;
        }
        deletedIds.push(id);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    sendJson(res, 404, { error: "route_not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    orders,
    deletedIds,
    requestLog,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeWorkflowInvariant(input: HttpWorkflowInput, id = "wf-orders"): Invariant {
  return {
    id,
    domain: "api",
    type: "http_workflow" as Invariant["type"],
    severity: "hard",
    description: "Stateful HTTP workflow invariant",
    tags: ["workflow"],
    input: input as unknown as Invariant["input"],
    expected: {},
    tolerance: {}
  };
}

function assertZeroSecretLeakage(outcome: OracleInvariantOutcome, extras: string[] = []): void {
  const serialized = JSON.stringify(outcome);
  for (const secret of [SECRET_COOKIE, SECRET_TOKEN, "pass_secret_123", ...extras]) {
    assert.equal(serialized.includes(secret), false, `Secret "${secret}" leaked in outcome: ${serialized}`);
  }
}

test("http_workflow: full stateful CRUD + Cookie + Bearer auth lifecycle passes with zero secret leakage", async () => {
  const api = await startStatefulApiServer();
  try {
    const inv = makeWorkflowInvariant({
      vars: { loginPass: "pass_secret_123", desiredQty: "3" },
      steps: [
        {
          id: "login",
          method: "POST",
          path: "/login",
          body: { username: "alice", password: "{{vars.loginPass}}" },
          extract: {
            token: "$.token",
            buyerId: "$.user.id",
            authTrace: "header:x-auth-trace",
            loginStatus: "status"
          },
          expected: {
            status: 200,
            headers: { "x-auth-trace": "trace-login-1" },
            jsonPaths: [{ path: "$.user.roles[0]", equals: "buyer" }]
          }
        },
        {
          id: "create-order",
          method: "POST",
          path: "/orders",
          headers: {
            Authorization: "Bearer {{vars.token}}",
            "X-Trace": "{{steps.login.headers.X-Auth-Trace}}"
          },
          body: {
            item: "sprocket",
            qty: 2,
            buyer: "{{steps.login.body.user.id}}"
          },
          extract: { orderId: "$.id" },
          expected: {
            status: 201,
            headers: { "x-order-id": "ord-42" },
            jsonSubset: { id: "ord-42", status: "open", qty: 2, meta: { buyer: "u-1" } }
          }
        },
        {
          id: "get-order",
          method: "GET",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: {
            status: 200,
            jsonSubset: { id: "{{steps.create-order.extracted.orderId}}", status: "open" },
            jsonSchema: {
              type: "object",
              required: ["id", "item", "qty", "status"],
              properties: {
                id: { type: "string" },
                item: { type: "string" },
                qty: { type: "integer" },
                status: { type: "string" }
              }
            }
          }
        },
        {
          id: "patch-order",
          method: "PATCH",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { status: "confirmed", qty: 5 },
          expected: {
            status: 200,
            jsonPaths: [
              { path: "$.status", equals: "confirmed" },
              { path: "$.qty", equals: 5 }
            ]
          }
        },
        {
          id: "delete-order",
          method: "DELETE",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: { status: 204 }
        },
        {
          id: "verify-deleted",
          method: "GET",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: {
            status: 404,
            jsonSubset: { error: "not_found", id: "{{vars.orderId}}" }
          }
        }
      ]
    });

    const outcome = await verifyHttpWorkflow(inv, { target: api.baseUrl });
    assert.equal(outcome.status, "pass", JSON.stringify(outcome.failures));
    assert.equal(outcome.score, 1);
    assert.deepEqual(outcome.failures, []);
    assert.equal(outcome.metrics?.totalSteps, 6);
    assert.equal(outcome.metrics?.passedMainSteps, 6);
    assert.equal(outcome.metrics?.finallyStepsExecuted, 0);
    assert.match(String(outcome.metrics?.candidateOutputHash || ""), /^[0-9a-f]{64}$/);
    assert.deepEqual(api.deletedIds, ["ord-42"]);
    assert.equal(api.orders.size, 0);
    assertZeroSecretLeakage(outcome);
  } finally {
    await api.close();
  }
});

test("http_workflow: guaranteed finallySteps cleanup executes even when mid-workflow PATCH fails", async () => {
  const api = await startStatefulApiServer({ patchMode: "fail-500" });
  try {
    const inv = makeWorkflowInvariant({
      steps: [
        {
          id: "login",
          method: "POST",
          path: "/login",
          body: { username: "alice", password: "pass_secret_123" },
          extract: { token: "$.token" },
          expected: { status: 200 }
        },
        {
          id: "create-order",
          method: "POST",
          path: "/orders",
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { item: "cleanup-target", qty: 1 },
          extract: { orderId: "$.id" },
          expected: { status: 201 }
        },
        {
          id: "patch-order",
          method: "PATCH",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { status: "confirmed" },
          expected: { status: 200 }
        },
        {
          id: "never-reached",
          method: "GET",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: { status: 200 }
        }
      ],
      finallySteps: [
        {
          id: "cleanup-delete",
          method: "DELETE",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: { status: 204 }
        }
      ]
    });

    const outcome = await verifyHttpWorkflow(inv, { target: api.baseUrl });
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.score, 0);
    assert.ok(outcome.failures?.some((f) => f.includes("step patch-order failed:")));
    assert.equal(
      outcome.failures?.some((f) => f.includes("(STATE_ORDER_BROKEN)")),
      false,
      "http_workflow failure strings must not repeat redundant (STATE_ORDER_BROKEN) inline"
    );
    assert.equal(outcome.diff?.code, "STATE_ORDER_BROKEN");
    assert.equal(outcome.diff?.failedStepId, "patch-order");
    assert.equal(outcome.metrics?.executedMainSteps, 3);
    assert.equal(outcome.metrics?.passedMainSteps, 2);
    assert.equal(outcome.metrics?.finallyStepsExecuted, 1);
    assert.equal(outcome.metrics?.finallyStepsPassed, 1);

    const summaries = outcome.metrics?.stepSummaries as WorkflowStepSummary[];
    assert.deepEqual(
      summaries.map((s) => ({ id: s.id, phase: s.phase, passed: s.passed })),
      [
        { id: "login", phase: "main", passed: true },
        { id: "create-order", phase: "main", passed: true },
        { id: "patch-order", phase: "main", passed: false },
        { id: "cleanup-delete", phase: "finally", passed: true }
      ]
    );
    // Verify server state was actually cleaned up by finallySteps!
    assert.deepEqual(api.deletedIds, ["ord-42"]);
    assert.equal(api.orders.has("ord-42"), false);
    assertZeroSecretLeakage(outcome);
  } finally {
    await api.close();
  }
});

test("CookieJar: RFC 6265 path scoping, Max-Age=0 deletion, expiry, Secure flag, domain match, and cap eviction", () => {
  const jar = new CookieJar(3);
  const t0 = Date.parse("2026-06-01T12:00:00Z");

  // Path scoping + Secure + HttpOnly
  jar.storeFromHeaders(
    "https://api.example.com/v1/login",
    [
      "root=r1; Path=/",
      "scoped=s1; Path=/v1/orders; HttpOnly",
      "sec=topsecret; Path=/; Secure"
    ],
    t0
  );

  // Path prefix match vs non-boundary match (/v1/orders2 must NOT match /v1/orders)
  assert.equal(jar.getCookieHeader("https://api.example.com/v1/orders/42", t0), "scoped=s1; root=r1; sec=topsecret");
  assert.equal(jar.getCookieHeader("https://api.example.com/v1/orders2", t0), "root=r1; sec=topsecret");
  // Secure cookie withheld on plain http://
  assert.equal(jar.getCookieHeader("http://api.example.com/v1/orders/42", t0), "scoped=s1; root=r1");

  // Max-Age=0 deletes existing cookie
  jar.storeFromHeaders("https://api.example.com/v1/logout", ["scoped=; Path=/v1/orders; Max-Age=0"], t0);
  assert.equal(jar.getCookieHeader("https://api.example.com/v1/orders/42", t0), "root=r1; sec=topsecret");

  // Past Expires ignored / deletes existing; future Max-Age expires as time advances
  jar.storeFromHeaders(
    "https://api.example.com/",
    [
      "root=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      "short=live; Path=/; Max-Age=10; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
    ],
    t0
  );
  assert.equal(jar.getCookieHeader("https://api.example.com/", t0 + 5_000), "sec=topsecret; short=live");
  assert.equal(jar.getCookieHeader("https://api.example.com/", t0 + 10_000), "sec=topsecret");

  // Domain scoping & cross-domain rejection
  jar.clear();
  jar.storeFromHeaders(
    "https://api.example.com/a",
    [
      "dom=ok; Domain=.example.com; Path=/",
      "evil=no; Domain=other.com; Path=/",
      "bad name=no; Path=/",
      "ctrl=val\r\ninject; Path=/"
    ],
    t0
  );
  assert.equal(jar.getCookieHeader("https://sub.example.com/x", t0), "dom=ok");
  assert.equal(jar.getCookieHeader("https://notexample.com/x", t0), undefined);
  assert.equal(jar.getCookieHeader("https://other.com/x", t0), undefined);

  // Max cookie cap enforcement (maxCookies = 3)
  jar.clear();
  jar.storeFromHeaders("http://127.0.0.1/", ["c1=1; Path=/", "c2=2; Path=/", "c3=3; Path=/", "c4=4; Path=/"], t0);
  assert.equal(jar.getCookieHeader("http://127.0.0.1/", t0), "c2=2; c3=3; c4=4");
});

test("interpolateWorkflowValue: nested paths, type preservation, unresolved reporting, and prototype pollution guards", () => {
  const scope = {
    steps: new Map([
      [
        "login",
        {
          status: 201,
          headers: { "x-request-id": "req-77" },
          body: {
            token: "tok-1",
            count: 42,
            active: true,
            items: [{ id: "item-0", meta: { "order-key": "ok-9" } }]
          },
          text: "{}",
          extracted: { myId: "ext-1" }
        }
      ]
    ]),
    vars: new Map<string, unknown>([
      ["orderId", "ord-99"],
      ["retries", 3]
    ])
  };

  // Single expression preserves primitives; composite stringifies cleanly
  const ok = interpolateWorkflowValue(
    {
      path: "/orders/{{vars.orderId}}/items/{{steps.login.body.items[0].id}}",
      reqId: "{{steps.login.headers.X-Request-Id}}",
      statusNum: "{{steps.login.status}}",
      countNum: "{{steps.login.body.count}}",
      flagBool: "{{steps.login.body.active}}",
      bracketKey: '{{steps.login.body.items[0].meta["order-key"]}}',
      extractedRef: "{{steps.login.extracted.myId}}",
      composite: "status={{steps.login.status}}&retries={{vars.retries}}"
    },
    scope
  );
  assert.deepEqual(ok.unresolved, []);
  assert.deepEqual(ok.value, {
    path: "/orders/ord-99/items/item-0",
    reqId: "req-77",
    statusNum: 201,
    countNum: 42,
    flagBool: true,
    bracketKey: "ok-9",
    extractedRef: "ext-1",
    composite: "status=201&retries=3"
  });

  // Unresolved + prototype-pollution attempts
  const bad = interpolateWorkflowValue(
    {
      missing: "{{steps.missing.body.id}}",
      proto1: "{{steps.login.body.__proto__}}",
      proto2: '{{steps.login.body["__proto__"]}}',
      ctor: "{{steps.login.body.constructor.prototype}}",
      inherited: "{{steps.login.body.toString}}",
      varProto: "{{vars.__proto__}}"
    },
    scope
  );
  assert.deepEqual(bad.unresolved, [
    "steps.missing.body.id",
    "steps.login.body.__proto__",
    'steps.login.body["__proto__"]',
    "steps.login.body.constructor.prototype",
    "steps.login.body.toString",
    "vars.__proto__"
  ]);

  // Input object with own __proto__ key does not pollute prototype
  const malicious = JSON.parse('{"__proto__":{"polluted":true},"safe":"{{vars.orderId}}"}') as unknown;
  const sanitized = interpolateWorkflowValue(malicious, scope);
  assert.deepEqual(sanitized.unresolved, []);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(sanitized.value, { safe: "ord-99" });

  // Bounded depth guard (>32 levels)
  let deep: Record<string, unknown> = { leaf: "{{vars.orderId}}" };
  for (let i = 0; i < 36; i++) deep = { next: deep };
  const deepRes = interpolateWorkflowValue(deep, scope);
  assert.ok(deepRes.unresolved.includes("<max-depth-exceeded>"));
});

test("http_workflow: failure modes (schema drift, unresolved var, prototype lookup) and strict zero secret leakage", async () => {
  // 1. Schema drift in step 3
  const driftApi = await startStatefulApiServer({ patchMode: "schema-drift" });
  try {
    const inv = makeWorkflowInvariant({
      steps: [
        {
          id: "login",
          method: "POST",
          path: "/login",
          body: { username: "alice", password: "pass_secret_123" },
          extract: { token: "$.token" },
          expected: { status: 200 }
        },
        {
          id: "create-order",
          method: "POST",
          path: "/orders",
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { item: "bolt", qty: 1 },
          extract: { orderId: "$.id" },
          expected: { status: 201 }
        },
        {
          id: "patch-order",
          method: "PATCH",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { status: "shipped" },
          expected: {
            status: 200,
            jsonSchema: {
              type: "object",
              required: ["id", "status", "qty"],
              properties: {
                id: { type: "string" },
                status: { type: "string" },
                qty: { type: "integer" }
              }
            }
          }
        }
      ],
      finallySteps: [
        {
          id: "cleanup",
          method: "DELETE",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: { status: 204 }
        }
      ]
    });
    const outcome = await verifyHttpWorkflow(inv, { target: driftApi.baseUrl });
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.diff?.failedStepId, "patch-order");
    assert.ok(outcome.failures?.some((f) => f.includes("jsonSchema $.status")));
    assert.ok(outcome.failures?.some((f) => f.includes("jsonSchema $.qty")));
    assert.deepEqual(driftApi.deletedIds, ["ord-42"]);
    assertZeroSecretLeakage(outcome);
  } finally {
    await driftApi.close();
  }

  // 2. Unresolved placeholder & prototype pollution lookup fail BEFORE sending request
  const guardApi = await startStatefulApiServer();
  try {
    const unresolvedInv = makeWorkflowInvariant({
      steps: [
        {
          id: "login",
          method: "POST",
          path: "/login",
          body: { username: "alice", password: "pass_secret_123" },
          expected: { status: 200 }
        },
        {
          id: "bad-ref",
          method: "GET",
          path: "/orders/{{steps.missing.body.id}}"
        }
      ]
    });
    const res1 = await verifyHttpWorkflow(unresolvedInv, { target: guardApi.baseUrl });
    assert.equal(res1.status, "fail");
    assert.ok(res1.failures?.some((f) => f.includes("steps.missing.body.id")));
    assert.equal(guardApi.requestLog.length, 1); // bad-ref never sent!
    assertZeroSecretLeakage(res1);

    const protoInv = makeWorkflowInvariant({
      steps: [
        {
          id: "login",
          method: "POST",
          path: "/login",
          body: { username: "alice", password: "pass_secret_123" },
          expected: { status: 200 }
        },
        {
          id: "proto-ref",
          method: "GET",
          path: "/orders/{{steps.login.body.__proto__}}"
        }
      ]
    });
    const res2 = await verifyHttpWorkflow(protoInv, { target: guardApi.baseUrl });
    assert.equal(res2.status, "fail");
    assert.ok(res2.failures?.some((f) => f.includes("blocked prototype key") && f.includes("__proto__")));
    assert.equal(guardApi.requestLog.length, 2); // only second login ran; proto-ref never sent!
    assertZeroSecretLeakage(res2);
  } finally {
    await guardApi.close();
  }

  // 3. Adversarial secret-echo failure: server echoes token + cookie in 422 JSON & query param carries token
  const leakApi = await startStatefulApiServer({ patchMode: "echo-secrets-fail" });
  try {
    const leakInv = makeWorkflowInvariant({
      steps: [
        {
          id: "login",
          method: "POST",
          path: "/login",
          body: { username: "alice", password: "pass_secret_123" },
          extract: { token: "$.token" },
          expected: { status: 200 }
        },
        {
          id: "create-order",
          method: "POST",
          path: "/orders",
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { item: "secret-test", qty: 1 },
          extract: { orderId: "$.id" },
          expected: { status: 201 }
        },
        {
          id: "leaky-patch",
          method: "PATCH",
          path: "/orders/{{vars.orderId}}",
          query: { token: "{{vars.token}}", tag: "debug" },
          headers: { Authorization: "Bearer {{vars.token}}" },
          body: { status: "shipped" },
          expected: {
            status: 200,
            jsonSubset: { token: "expected_different_tok", error: "none" },
            jsonPaths: [{ path: "$.cookieEcho", equals: "clean" }]
          }
        }
      ],
      finallySteps: [
        {
          id: "cleanup",
          method: "DELETE",
          path: "/orders/{{vars.orderId}}",
          headers: { Authorization: "Bearer {{vars.token}}" },
          expected: { status: 204 }
        }
      ]
    });
    const outcome = await verifyHttpWorkflow(leakInv, { target: leakApi.baseUrl });
    assert.equal(outcome.status, "fail");
    const summaries = outcome.metrics?.stepSummaries as WorkflowStepSummary[];
    const patchSummary = summaries.find((s) => s.id === "leaky-patch");
    assert.ok(patchSummary?.url.includes("token=[REDACTED]"));
    assertZeroSecretLeakage(outcome);
  } finally {
    await leakApi.close();
  }
});

test("http_workflow: works with mocked deps.fetchWithTimeout, comma-joined Set-Cookie Expires, and input validation", async () => {
  await assert.rejects(
    () => verifyHttpWorkflow(makeWorkflowInvariant({ steps: [{ id: "s1", path: "/" }] }), { target: "" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
  );

  const emptyOutcome = await verifyHttpWorkflow(makeWorkflowInvariant({ steps: [] }), { target: "http://127.0.0.1:9999" });
  assert.equal(emptyOutcome.status, "fail");

  const seenCookies: string[] = [];
  const mockFetch = async (
    url: string,
    opts?: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number }
  ): Promise<HttpResponseObservation> => {
    if (url.endsWith("/init")) {
      return {
        status: 200,
        headers: { "Set-Cookie": "a=first_val_123; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/, b=second_val_456; Path=/" },
        text: JSON.stringify({ ok: true }),
        json: { ok: true }
      };
    }
    seenCookies.push(opts?.headers?.Cookie || opts?.headers?.cookie || "");
    return { status: 200, headers: {}, text: JSON.stringify({ ok: true }), json: { ok: true } };
  };

  const outcome = await verifyHttpWorkflow(
    makeWorkflowInvariant({
      steps: [
        { id: "init", path: "/init", expected: { status: 200 } },
        { id: "next", path: "/next", expected: { status: 200, jsonSubset: { ok: true } } }
      ]
    }),
    { target: "http://127.0.0.1:9999" },
    { fetchWithTimeout: mockFetch }
  );
  assert.equal(outcome.status, "pass");
  assert.equal(seenCookies[0], "a=first_val_123; b=second_val_456");
  assertZeroSecretLeakage(outcome, ["first_val_123", "second_val_456"]);
});

test("http_workflow: cookieJar=false, bodyExact/bodyContains/regex jsonPaths, finallyStep failure, and verifyInvariant alias", async () => {
  assert.equal(verifyInvariant, verifyHttpWorkflow);

  const receivedCookies: string[] = [];
  const mockFetch = async (
    url: string,
    opts?: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number }
  ): Promise<HttpResponseObservation> => {
    receivedCookies.push(opts?.headers?.Cookie || opts?.headers?.cookie || "");
    if (url.endsWith("/step1")) {
      return {
        status: 200,
        headers: { "set-cookie": "sid=no_persist_123; Path=/" },
        text: '{"code":"ORD-2026","ok":true}',
        json: { code: "ORD-2026", ok: true }
      };
    }
    if (url.endsWith("/cleanup-fail")) {
      return { status: 500, headers: {}, text: '{"error":"cleanup_boom"}', json: { error: "cleanup_boom" } };
    }
    return { status: 200, headers: {}, text: '{"done":true}', json: { done: true } };
  };

  const outcome = await verifyInvariant(
    makeWorkflowInvariant({
      cookieJar: false,
      steps: [
        {
          id: "s1",
          path: "/step1",
          expected: {
            status: [200, 201],
            bodyExact: '{"code":"ORD-2026","ok":true}',
            bodyContains: ["ORD-2026", '"ok":true'],
            jsonPaths: [{ path: "$.code", matches: "^ORD-\\d{4}$" }],
            maxLatencyMs: 5000
          }
        },
        {
          id: "s2",
          path: "/step2",
          expected: { status: 200 }
        }
      ],
      finallySteps: [
        {
          id: "cleanup",
          method: "DELETE",
          path: "/cleanup-fail",
          expected: { status: 204 }
        }
      ]
    }),
    { target: "http://127.0.0.1:9999" },
    { fetchWithTimeout: mockFetch }
  );

  // cookieJar: false means step 2 never received the cookie from step 1
  assert.deepEqual(receivedCookies, ["", "", ""]);
  // Main steps passed, but finallyStep failed -> overall fail
  assert.equal(outcome.status, "fail");
  assert.equal(outcome.metrics?.passedMainSteps, 2);
  assert.equal(outcome.metrics?.finallyStepsExecuted, 1);
  assert.equal(outcome.metrics?.finallyStepsPassed, 0);
  assert.ok(outcome.failures?.some((f) => f.includes("finally step cleanup failed")));
  assertZeroSecretLeakage(outcome, ["no_persist_123"]);
});

test("http_workflow blocks cross-origin and protocol-relative step.path SSRF redirects without invoking fetch", async () => {
  let calls = 0;
  const mockFetch = async (): Promise<HttpResponseObservation> => {
    calls++;
    return { status: 200, headers: {}, text: "{}", json: {} };
  };

  for (const hostilePath of ["https://evil.test/steal", "//169.254.169.254/latest/meta-data/", "\\\\evil.test\\share"]) {
    const out = await verifyInvariant(
      makeWorkflowInvariant({ steps: [{ id: "ssrf", path: hostilePath }] }),
      { target: "http://127.0.0.1:9999" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `must reject ${hostilePath}`);
    assert.match((out.failures ?? []).join("\n"), /invalid URL/i);
  }
  assert.equal(calls, 0);
});


