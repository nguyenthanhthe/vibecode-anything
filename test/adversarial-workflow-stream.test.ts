import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CookieJar,
  interpolateWorkflowValue,
  verifyHttpWorkflow,
  type HttpWorkflowInput
} from "../dist/oracles/http-workflow.js";
import {
  decodeWsFrames,
  parseNdjsonText,
  parseSseText,
  verifyHttpStream,
  verifyWsProtocol
} from "../dist/oracles/stream.js";
import type { HttpResponseObservation, Invariant, OracleInvariantOutcome } from "../dist/core/types.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function makeInvariant(
  type: string,
  input: Record<string, unknown>,
  expected: Record<string, unknown> = {},
  id = `adv-${type}`
): Invariant {
  return {
    id,
    domain: "api",
    type: type as Invariant["type"],
    severity: "hard",
    description: `adversarial ${type}`,
    tags: ["adversarial", "security"],
    input,
    expected,
    tolerance: {}
  };
}

function makeWorkflowInvariant(input: HttpWorkflowInput, id = "adv-workflow"): Invariant {
  return makeInvariant("http_workflow", input as unknown as Record<string, unknown>, {}, id);
}

function assertPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted set (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned set (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

function assertNoSecretsLeaked(outcome: OracleInvariantOutcome, secrets: readonly string[], label: string): void {
  const serialized = JSON.stringify(outcome);
  for (const s of secrets) {
    assert.equal(
      serialized.includes(s),
      false,
      `${label}: secret "${s}" leaked in outcome:\n${serialized}`
    );
  }
}

function encodeWsServerFrame(opcode: number, payload: Buffer | string, fin = true, masked = false): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  const len = data.length;
  let hdr: Buffer;
  if (len < 126) {
    hdr = Buffer.from([b0, maskBit | len]);
  } else if (len <= 0xffff) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = maskBit | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = maskBit | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([hdr, data]);
  const maskKey = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) out[i] = data[i] ^ maskKey[i & 3];
  return Buffer.concat([hdr, maskKey, out]);
}

function computeWsAccept(key: string): string {
  return crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
}

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(handler);
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function withRawTcpServer(
  onConnection: (socket: net.Socket) => void,
  fn: (port: number) => Promise<void>
): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => sockets.delete(sock));
    onConnection(sock);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    await fn(addr.port);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function parseRawHttpHandshakeKey(buf: Buffer): string | null {
  const text = buf.toString("latin1");
  const m = /^sec-websocket-key:\s*([^\r\n]+)/im.exec(text);
  return m ? m[1].trim() : null;
}

function withWsRawHandler(
  onHandshake: (socket: net.Socket, reqHead: Buffer, key: string) => void
): (socket: net.Socket) => void {
  return (socket: net.Socket): void => {
    let acc: Buffer = Buffer.alloc(0);
    let handled = false;
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      acc = Buffer.concat([acc, chunk]);
      const idx = acc.indexOf("\r\n\r\n");
      if (idx === -1) return;
      handled = true;
      const key = parseRawHttpHandshakeKey(acc.subarray(0, idx)) ?? "";
      onHandshake(socket, acc.subarray(0, idx + 4), key);
    });
  };
}

// ============================================================================
// 1. Cookie Jar & HTTP Workflow Adversarial Attacks
// ============================================================================

test("red-team http_workflow: cookie domain suffix spoofing, cross-domain, bare TLD, malformed dots, and IP isolation", () => {
  const jar = new CookieJar();
  const now = Date.parse("2026-06-01T00:00:00Z");

  // Legitimate domain cookie on example.com
  jar.storeFromHeaders("https://example.com/login", ["legit=1; Domain=example.com; Path=/"], now);
  assert.equal(jar.getCookieHeader("https://example.com/", now), "legit=1");
  assert.equal(jar.getCookieHeader("https://sub.example.com/", now), "legit=1");
  // Domain suffix spoofing: MUST NOT leak to evil-example.com or notexample.com
  assert.equal(jar.getCookieHeader("https://evil-example.com/", now), undefined);
  assert.equal(jar.getCookieHeader("https://notexample.com/", now), undefined);

  // Hostile servers trying to plant cookies for foreign/parent/TLD/malformed domains
  jar.storeFromHeaders(
    "https://evil-example.com/",
    ["spoof1=x; Domain=example.com; Path=/"],
    now
  );
  jar.storeFromHeaders(
    "https://sub.example.com/",
    [
      "foreign=x; Domain=other.com; Path=/",
      "tld=x; Domain=com; Path=/",
      "dbl=x; Domain=..example.com; Path=/",
      "trail=x; Domain=example.com.; Path=/",
      "evilhost=x; Domain=evil-example.com; Path=/"
    ],
    now
  );
  assert.equal(jar.getCookieHeader("https://example.com/", now), "legit=1");
  assert.equal(jar.getCookieHeader("https://other.com/", now), undefined);
  assert.equal(jar.getCookieHeader("https://bank.com/", now), undefined);
  assert.equal(jar.getCookieHeader("https://evil-example.com/", now), undefined);

  // IPv4 Domain=127.0.0.1 must stay host-only and NEVER leak to evil.127.0.0.1
  jar.clear();
  jar.storeFromHeaders("http://127.0.0.1/api", ["ipcookie=ok; Domain=127.0.0.1; Path=/"], now);
  assert.equal(jar.getCookieHeader("http://127.0.0.1/api", now), "ipcookie=ok");
  assert.equal(jar.getCookieHeader("http://evil.127.0.0.1/api", now), undefined);
});

test("red-team http_workflow: cookie path boundary spoofing (/api vs /apiv2)", () => {
  const jar = new CookieJar();
  const now = Date.parse("2026-06-01T00:00:00Z");

  jar.storeFromHeaders(
    "https://example.com/api/login",
    [
      "api_tok=v1; Path=/api",
      "slash_tok=v2; Path=/api/"
    ],
    now
  );

  // Exact match and child path match
  assert.equal(jar.getCookieHeader("https://example.com/api", now), "api_tok=v1");
  assert.equal(jar.getCookieHeader("https://example.com/api/", now), "slash_tok=v2; api_tok=v1");
  assert.equal(jar.getCookieHeader("https://example.com/api/orders", now), "slash_tok=v2; api_tok=v1");
  assert.equal(jar.getCookieHeader("https://example.com/api?q=1", now), "api_tok=v1");

  // Sibling prefix spoof MUST NOT match
  assert.equal(jar.getCookieHeader("https://example.com/apiv2", now), undefined);
  assert.equal(jar.getCookieHeader("https://example.com/apiv2/orders", now), undefined);
  assert.equal(jar.getCookieHeader("https://example.com/api-v2", now), undefined);
  assert.equal(jar.getCookieHeader("https://example.com/api_v2", now), undefined);
  assert.equal(jar.getCookieHeader("https://example.com/", now), undefined);
});

test("red-team http_workflow: cookie CRLF/control/semicolon injection, >4KB cap, >128 flood, and O(N) comma flood", () => {
  const jar = new CookieJar(); // default maxCookies = 128
  const now = Date.parse("2026-06-01T00:00:00Z");

  // CRLF and control characters in name, trailing value, middle of value, and attributes MUST ALL be rejected
  jar.storeFromHeaders(
    "https://example.com/",
    [
      "trail_crlf=abc\r\n",
      "\r\nlead_crlf=abc",
      "before_semi=abc\r\n; Path=/",
      "mid_crlf=ab\r\nc; Path=/",
      "attr_crlf=abc; Path=/\r\nX-Injected: 1",
      "dom_crlf=abc; Domain=example.com\r\n",
      "nul_val=a\x00b; Path=/",
      "bel_val=a\x07b; Path=/",
      "bad name=1; Path=/",
      "bad;name=1; Path=/",
      `oversized_4097=${"A".repeat(4097)}; Path=/`,
      `oversized_16k=${"B".repeat(16384)}; Path=/`,
      "semi_inject=realval; injected=evil; Path=/",
      `max_valid=${"C".repeat(4096)}; Path=/`
    ],
    now
  );

  const header = jar.getCookieHeader("https://example.com/", now) ?? "";
  assert.ok(header.includes("semi_inject=realval"), "valid part before semicolon preserved");
  assert.ok(!header.includes("injected=evil"), "semicolon attribute must not become a cookie");
  assert.ok(header.includes(`max_valid=${"C".repeat(4096)}`), "4096-byte cookie value allowed");
  for (const rejected of [
    "trail_crlf", "lead_crlf", "before_semi", "mid_crlf", "attr_crlf", "dom_crlf",
    "nul_val", "bel_val", "bad name", "oversized_4097", "oversized_16k"
  ]) {
    assert.equal(header.includes(rejected), false, `malicious cookie "${rejected}" must be rejected`);
  }

  // >128 cookies memory flood -> bounded strictly to 128 cookies
  jar.clear();
  const flood: string[] = [];
  for (let i = 0; i < 400; i++) flood.push(`c${i}=val_${i}; Path=/`);
  jar.storeFromHeaders("https://example.com/", flood, now);
  const floodHeader = jar.getCookieHeader("https://example.com/", now) ?? "";
  const count = floodHeader ? floodHeader.split("; ").length : 0;
  assert.equal(count, 128, `expected jar to evict down to 128 cookies, got ${count}`);
  assert.ok(!floodHeader.includes("c0=val_0"), "oldest flooded cookie should be evicted");
  assert.ok(floodHeader.includes("c399=val_399"), "newest flooded cookie should be retained");

  // O(N) comma flood ReDoS/quadratic guard (150k commas must finish < 100ms)
  jar.clear();
  const t0 = performance.now();
  jar.storeFromHeaders("https://example.com/", [",".repeat(150_000)], now);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `comma flood took ${elapsed.toFixed(1)}ms (expected < 100ms)`);
});

test("red-team http_workflow: Comma-in-Expires Set-Cookie parses cleanly directly and over real HTTP", async () => {
  // 1. Direct CookieJar test with exact Expires date from spec
  const jar = new CookieJar();
  const beforeExpiry = Date.parse("2026-06-01T00:00:00Z");
  const afterExpiry = Date.parse("2026-10-22T00:00:00Z");

  jar.storeFromHeaders(
    "https://example.com/",
    ["a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT, b=2; Path=/"],
    beforeExpiry
  );
  assert.equal(jar.getCookieHeader("https://example.com/", beforeExpiry), "a=1; b=2");
  // After Oct 21 2026, a=1 MUST expire cleanly while b=2 stays
  assert.equal(jar.getCookieHeader("https://example.com/", afterExpiry), "b=2");

  // 2. Real HTTP server sending a single combined Set-Cookie header containing Expires with comma
  let observedCookie = "";
  await withHttpServer(
    (req, res) => {
      if (req.url === "/set") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "a=1; Expires=Wed, 21 Oct 2099 07:28:00 GMT, b=2; Path=/"
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      observedCookie = String(req.headers.cookie || "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cookie: observedCookie }));
    },
    async (baseUrl) => {
      const outcome = await verifyHttpWorkflow(
        makeWorkflowInvariant({
          steps: [
            { id: "set", path: "/set", expected: { status: 200 } },
            { id: "check", path: "/check", expected: { status: 200 } }
          ]
        }),
        { target: baseUrl }
      );
      assert.equal(outcome.status, "pass", JSON.stringify(outcome.failures));
      assert.equal(observedCookie, "a=1; b=2");
    }
  );
});

test("red-team http_workflow: prototype pollution, inherited lookup, circular/deep bodies, second-order template injection, and template ReDoS", async () => {
  // 1. Prototype pollution, circular body, >64 depth body, and ReDoS in interpolateWorkflowValue
  const scope = {
    steps: new Map([
      [
        "login",
        {
          status: 200,
          headers: { "x-ok": "1" },
          body: { user: "alice", secret: "TOP_SECRET_VAL" },
          text: '{"user":"alice"}',
          extracted: { tainted: "{{vars.secret}}" }
        }
      ]
    ]),
    vars: new Map<string, unknown>([
      ["secret", "TOP_SECRET_VAL"],
      ["tainted", "{{vars.secret}}"],
      ["obj", { safe: "ok" }]
    ])
  };

  const protoRes = interpolateWorkflowValue(
    {
      a: "{{steps.login.body.__proto__.polluted}}",
      b: "{{vars.constructor}}",
      c: "{{steps.toString.status}}",
      d: "{{vars.obj.toString}}",
      e: '{{steps.login.body["__proto__"].polluted}}'
    },
    scope
  );
  assert.equal(protoRes.unresolved.length, 5);
  assertPrototypeClean("interpolateWorkflowValue");

  // Second-order template injection: captured "{{vars.secret}}" MUST NOT be re-interpolated
  const secondOrder = interpolateWorkflowValue(
    {
      direct: "{{vars.tainted}}",
      inline: "val={{vars.tainted}}",
      fromExtracted: "{{steps.login.extracted.tainted}}"
    },
    scope
  );
  assert.deepEqual(secondOrder.unresolved, []);
  assert.deepEqual(secondOrder.value, {
    direct: "{{vars.secret}}",
    inline: "val={{vars.secret}}",
    fromExtracted: "{{vars.secret}}"
  });

  // Circular object MUST NOT throw or hang
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;
  const circRes = interpolateWorkflowValue(circular, scope);
  assert.ok(circRes.unresolved.includes("<circular-reference>"));
  assert.doesNotThrow(() => JSON.stringify(circRes.value));

  // >64 depth nested body MUST trigger <max-depth-exceeded> cleanly
  let deep: Record<string, unknown> = { leaf: "ok" };
  for (let i = 0; i < 70; i++) deep = { nested: deep };
  const deepRes = interpolateWorkflowValue(deep, scope);
  assert.ok(deepRes.unresolved.includes("<max-depth-exceeded>"));

  // Template ReDoS check: 150KB unclosed template with spaces must complete < 100ms
  const redosStart = performance.now();
  const redosRes = interpolateWorkflowValue(`{{${" ".repeat(150_000)}x`, scope);
  const redosMs = performance.now() - redosStart;
  assert.ok(redosMs < 100, `template ReDoS took ${redosMs.toFixed(1)}ms (expected < 100ms)`);
  assert.deepEqual(redosRes.unresolved, []);

  // 2. End-to-end workflow: extract prototype keys, inherited $.toString, second-order injection over HTTP, circular/deep body rejection
  const capturedEchoes: Array<{ url: string; header: string; body: string }> = [];
  await withHttpServer(
    async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/seed") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ payload: "{{vars.secret}}", id: "ok-1" }));
        return;
      }
      capturedEchoes.push({
        url: req.url || "",
        header: String(req.headers["x-note"] || ""),
        body: bodyStr
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ received: bodyStr }));
    },
    async (baseUrl) => {
      // Second-order template injection across steps
      const secondOrderOut = await verifyHttpWorkflow(
        makeWorkflowInvariant({
          vars: { secret: "SUPER_SECRET_999" },
          steps: [
            {
              id: "seed",
              path: "/seed",
              extract: { tainted: "$.payload" },
              expected: { status: 200 }
            },
            {
              id: "use",
              method: "POST",
              path: "/echo",
              query: { q: "{{vars.tainted}}" },
              headers: { "X-Note": "{{vars.tainted}}" },
              body: { raw: "{{vars.tainted}}", wrapped: "msg={{vars.tainted}}" },
              expected: { status: 200 }
            }
          ]
        }),
        { target: baseUrl }
      );
      assert.equal(secondOrderOut.status, "pass", JSON.stringify(secondOrderOut.failures));
      assert.equal(capturedEchoes.length, 1);
      assert.equal(capturedEchoes[0].header, "{{vars.secret}}");
      assert.ok(!capturedEchoes[0].url.includes("SUPER_SECRET_999"));
      assert.ok(!capturedEchoes[0].body.includes("SUPER_SECRET_999"));
      assert.ok(capturedEchoes[0].body.includes("{{vars.secret}}"));

      // Extract targeting __proto__ / constructor / prototype / whitespace-padded __proto__ / $.toString
      const badExtract = JSON.parse(
        '{"__proto__":"$.id","constructor":"$.id","prototype":"$.id"," __proto__ ":"$.id","inherited":"$.toString"}'
      ) as Record<string, string>;
      const extractOut = await verifyHttpWorkflow(
        makeWorkflowInvariant({
          steps: [
            {
              id: "seed",
              path: "/seed",
              extract: badExtract,
              expected: {
                status: 200,
                jsonPaths: [
                  { path: "$.__proto__.polluted", equals: true },
                  { path: "$.toString", matches: ".*" }
                ]
              }
            }
          ]
        }),
        { target: baseUrl }
      );
      assert.equal(extractOut.status, "fail");
      assert.ok(extractOut.failures?.some((f) => f.includes('extract "__proto__": forbidden variable name')));
      assert.ok(extractOut.failures?.some((f) => f.includes('extract "constructor": forbidden variable name')));
      assert.ok(extractOut.failures?.some((f) => f.includes('extract "prototype": forbidden variable name')));
      assert.ok(extractOut.failures?.some((f) => f.includes("inherited")));
      assert.ok(extractOut.failures?.some((f) => f.includes("blocked prototype key")));
      assert.ok(extractOut.failures?.some((f) => f.includes("$.toString: not found")));
      assertPrototypeClean("extract+jsonPaths");

      // step.id = "__proto__" rejected cleanly
      const protoStepId = await verifyHttpWorkflow(
        makeWorkflowInvariant({ steps: [{ id: "__proto__", path: "/seed" }] }),
        { target: baseUrl }
      );
      assert.equal(protoStepId.status, "fail");

      // Circular & >64 depth body fail cleanly BEFORE sending request
      const beforeCount = capturedEchoes.length;
      const circOut = await verifyHttpWorkflow(
        makeWorkflowInvariant({ steps: [{ id: "circ", method: "POST", path: "/echo", body: circular }] }),
        { target: baseUrl }
      );
      assert.equal(circOut.status, "fail");
      assert.equal(capturedEchoes.length, beforeCount);

      const deepOut = await verifyHttpWorkflow(
        makeWorkflowInvariant({ steps: [{ id: "deep", method: "POST", path: "/echo", body: deep }] }),
        { target: baseUrl }
      );
      assert.equal(deepOut.status, "fail");
      assert.equal(capturedEchoes.length, beforeCount);
    }
  );
});

test("red-team http_workflow: zero leakage of Bearer, Stripe sk_live, JWT, Cookie, Set-Cookie, user:pass@, ?api_key=, and VIBECODE_VAULT_DIR across failures/diff/metrics/stepSummaries/finallySteps", async () => {
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  const fakeVault = path.join(os.tmpdir(), "vb-redteam-vault-998877");
  process.env.VIBECODE_VAULT_DIR = fakeVault;

  const BEARER_RAW = "bearer_raw_tok_alpha_991";
  const STRIPE_KEY = ["sk", "live", "redteamSecretStripeKey12345"].join("_");
  const JWT_TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsInJvbGUiOiJzdXBlciJ9.sigRedTeam987654";
  const COOKIE_VAL = "cookie_sess_secret_7733";
  const SET_COOKIE_VAL = "setcookie_fresh_secret_8844";
  const API_KEY_VAL = "api_key_query_secret_5522";
  const URL_PASS = "UrlPassSecret4411";
  const BODY_PASS = "BodyPassSecret3300";
  const CUSTOM_HDR_SECRET = "CustomHdrSecret2299";

  const allSecrets = [
    BEARER_RAW,
    STRIPE_KEY,
    JWT_TOKEN,
    COOKIE_VAL,
    SET_COOKIE_VAL,
    API_KEY_VAL,
    URL_PASS,
    BODY_PASS,
    CUSTOM_HDR_SECRET,
    fakeVault,
    "vb-redteam-vault-998877"
  ];

  try {
    const mockFetch = async (url: string): Promise<HttpResponseObservation> => {
      if (url.includes("/login")) {
        return {
          status: 200,
          headers: {
            "set-cookie": `sid=${SET_COOKIE_VAL}; Path=/; HttpOnly`,
            "x-custom-secret": CUSTOM_HDR_SECRET
          },
          text: JSON.stringify({
            val: `Bearer ${BEARER_RAW}`,
            stripe: STRIPE_KEY,
            jwt: JWT_TOKEN
          }),
          json: {
            val: `Bearer ${BEARER_RAW}`,
            stripe: STRIPE_KEY,
            jwt: JWT_TOKEN
          }
        };
      }
      if (url.includes("/fail-step")) {
        return {
          status: 500,
          headers: {
            "x-custom-secret": CUSTOM_HDR_SECRET,
            "set-cookie": `sid=${SET_COOKIE_VAL}; Path=/`
          },
          text: JSON.stringify({
            error: `leaked ${BEARER_RAW} ${STRIPE_KEY} ${JWT_TOKEN} ${COOKIE_VAL} ${SET_COOKIE_VAL} ${API_KEY_VAL} ${URL_PASS} ${BODY_PASS} ${CUSTOM_HDR_SECRET} ${fakeVault}`,
            secretField: BODY_PASS,
            vaultPath: `${fakeVault}/holdouts.json`
          }),
          json: {
            error: `leaked ${BEARER_RAW} ${STRIPE_KEY} ${JWT_TOKEN} ${COOKIE_VAL} ${SET_COOKIE_VAL} ${API_KEY_VAL} ${URL_PASS} ${BODY_PASS} ${CUSTOM_HDR_SECRET} ${fakeVault}`,
            secretField: BODY_PASS,
            vaultPath: `${fakeVault}/holdouts.json`
          }
        };
      }
      // finallyStep failure echoing secrets and vault dir
      throw new Error(
        `cleanup failed at ${fakeVault}: Bearer ${BEARER_RAW} ${STRIPE_KEY} ${JWT_TOKEN} sid=${SET_COOKIE_VAL} api_key=${API_KEY_VAL} http://u:${URL_PASS}@127.0.0.1`
      );
    };

    const outcome = await verifyHttpWorkflow(
      makeWorkflowInvariant({
        steps: [
          {
            id: "login",
            method: "POST",
            path: `/login?api_key=${API_KEY_VAL}`,
            headers: { Cookie: `old=${COOKIE_VAL}` },
            body: { username: "alice", password: BODY_PASS },
            // Deliberately extract under NON-sensitive variable names!
            extract: {
              myVal: "$.val",
              myStripe: "$.stripe",
              myJwt: "$.jwt"
            },
            expected: { status: 200 }
          },
          {
            id: "fail-step",
            method: "POST",
            path: `/fail-step?api_key=${API_KEY_VAL}`,
            headers: {
              Authorization: "{{vars.myVal}}",
              "X-Custom-Secret": CUSTOM_HDR_SECRET
            },
            expected: {
              status: 200,
              headers: { "x-custom-secret": "expected_other" },
              bodyContains: [BEARER_RAW, STRIPE_KEY],
              jsonSubset: { error: "clean", secretField: "other_secret" },
              jsonPaths: [{ path: "$.vaultPath", equals: "clean" }]
            }
          }
        ],
        finallySteps: [
          {
            id: "cleanup",
            method: "DELETE",
            path: `/cleanup?api_key=${API_KEY_VAL}`,
            headers: { Authorization: `Bearer ${BEARER_RAW}` },
            expected: { status: 204 }
          }
        ]
      }),
      { target: `http://admin:${URL_PASS}@127.0.0.1:9999` },
      { fetchWithTimeout: mockFetch }
    );

    assert.equal(outcome.status, "fail");
    assert.ok(outcome.failures && outcome.failures.length > 0);
    assert.ok(outcome.failures.some((f) => f.includes("finally step cleanup failed")));
    assertNoSecretsLeaked(outcome, allSecrets, "http_workflow full-leakage test");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
  }
});

test("red-team http_workflow: HTTP header CRLF, control-char, method, path, and protocol injection rejected before fetch", async () => {
  let fetchCalls = 0;
  const mockFetch = async (): Promise<HttpResponseObservation> => {
    fetchCalls++;
    return { status: 200, headers: {}, text: '{"hdr":"ok\\r\\nX-Injected: 1"}', json: { hdr: "ok\r\nX-Injected: 1" } };
  };

  const cases: Array<{ name: string; input: HttpWorkflowInput; ctxHeaders?: Record<string, string> }> = [
    { name: "CRLF in step header value", input: { steps: [{ id: "s1", path: "/ok", headers: { "X-Test": "a\r\nX-Evil: 1" } }] } },
    { name: "NUL in step header value", input: { steps: [{ id: "s1", path: "/ok", headers: { "X-Test": "a\x00b" } }] } },
    { name: "BEL control char in step header value", input: { steps: [{ id: "s1", path: "/ok", headers: { "X-Test": "a\x07b" } }] } },
    { name: "trailing CRLF in step header name", input: { steps: [{ id: "s1", path: "/ok", headers: { "X-Test\r\n": "ok" } }] } },
    { name: "colon in step header name", input: { steps: [{ id: "s1", path: "/ok", headers: { "X-Bad: Name": "ok" } }] } },
    { name: "space in step header name", input: { steps: [{ id: "s1", path: "/ok", headers: { "X Bad": "ok" } }] } },
    { name: "CRLF in ctx.headers", input: { steps: [{ id: "s1", path: "/ok" }] }, ctxHeaders: { "X-Ctx": "a\r\nEvil: 1" } },
    { name: "CRLF in method", input: { steps: [{ id: "s1", method: "GET\r\nX-Evil: 1", path: "/ok" }] } },
    { name: "CRLF in path", input: { steps: [{ id: "s1", path: "/ok\r\nX-Evil: 1" }] } },
    { name: "file:// protocol smuggling", input: { steps: [{ id: "s1", path: "file:///etc/passwd" }] } }
  ];

  for (const c of cases) {
    fetchCalls = 0;
    const out = await verifyHttpWorkflow(
      makeWorkflowInvariant(c.input),
      { target: "http://127.0.0.1:9999", ...(c.ctxHeaders ? { headers: c.ctxHeaders } : {}) },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `${c.name} must fail`);
    assert.equal(fetchCalls, 0, `${c.name} must be rejected before calling fetch`);
  }

  // Second-order CRLF header injection via extracted response value
  fetchCalls = 0;
  const secondOrderCrlf = await verifyHttpWorkflow(
    makeWorkflowInvariant({
      steps: [
        { id: "s1", path: "/seed", extract: { hdr: "$.hdr" }, expected: { status: 200 } },
        { id: "s2", path: "/next", headers: { "X-Trace": "{{vars.hdr}}" }, expected: { status: 200 } }
      ]
    }),
    { target: "http://127.0.0.1:9999" },
    { fetchWithTimeout: mockFetch }
  );
  assert.equal(secondOrderCrlf.status, "fail");
  assert.equal(fetchCalls, 1, "step 2 with interpolated CRLF header must NOT be fetched");
});

// ============================================================================
// 2. SSE & NDJSON Streaming Adversarial Attacks
// ============================================================================

test("red-team http_stream: runaway infinite bytes, runaway infinite events, and infinite malformed NDJSON abort cleanly", async () => {
  let bytesServerClosed = false;
  let eventsServerClosed = false;
  let malformedServerClosed = false;

  await withHttpServer(
    (req, res) => {
      if (req.url === "/infinite-bytes") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = Buffer.from(`data: ${"A".repeat(8192)}\n\n`);
        let active = true;
        res.on("close", () => { active = false; bytesServerClosed = true; });
        const pump = (): void => {
          if (!active || res.destroyed || res.writableEnded) return;
          const ok = res.write(chunk);
          if (ok) setImmediate(pump);
          else res.once("drain", pump);
        };
        pump();
        return;
      }
      if (req.url === "/infinite-events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        let n = 0;
        let active = true;
        res.on("close", () => { active = false; eventsServerClosed = true; });
        const pump = (): void => {
          if (!active || res.destroyed || res.writableEnded) return;
          let batch = "";
          for (let i = 0; i < 20; i++) batch += `event: tick\ndata: {"n":${n++}}\n\n`;
          const ok = res.write(batch);
          if (ok) setTimeout(pump, 2);
          else res.once("drain", pump);
        };
        pump();
        return;
      }
      if (req.url === "/infinite-malformed") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        let active = true;
        res.on("close", () => { active = false; malformedServerClosed = true; });
        const pump = (): void => {
          if (!active || res.destroyed || res.writableEnded) return;
          const ok = res.write("{bad_json}\n".repeat(50));
          if (ok) setImmediate(pump);
          else res.once("drain", pump);
        };
        pump();
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      // 1. Runaway infinite bytes (> maxBytes)
      const bytesRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/infinite-bytes", format: "sse", maxBytes: 16 * 1024, timeoutMs: 3000 }, {}),
        { target: baseUrl }
      );
      assert.equal(bytesRes.status, "fail");
      assert.ok(bytesRes.failures?.some((f) => f.includes("maxBytes")));

      // 2. Infinite events exceeding expected.maxEvents (aborts immediately at maxEvents + 1 without timing out!)
      const expEventsRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/infinite-events", format: "sse", timeoutMs: 3000 }, { maxEvents: 5 }),
        { target: baseUrl }
      );
      assert.equal(expEventsRes.status, "fail");
      assert.ok(expEventsRes.failures?.some((f) => f.includes("maxEvents 5")));
      assert.equal(expEventsRes.metrics?.eventCount, 6);

      // 3. Unbounded runaway events (neither input.maxEvents nor expected.maxEvents) -> fails deterministically at default safety cap
      const safetyCapRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/infinite-events", format: "sse", timeoutMs: 3000 }, {}),
        { target: baseUrl }
      );
      assert.equal(safetyCapRes.status, "fail");
      assert.ok(safetyCapRes.failures?.some((f) => f.includes("exceeded maxEvents limit")));

      // 4. Infinite malformed NDJSON lines -> bounded errors, zero OOM
      const malRes = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/infinite-malformed", format: "ndjson", timeoutMs: 3000 }, { forbidMalformedEvents: true }),
        { target: baseUrl }
      );
      assert.equal(malRes.status, "fail");
      assert.ok(malRes.failures?.some((f) => f.includes("malformed ndjson line")));

      // Give close events a brief tick to settle
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(bytesServerClosed, true, "server connection should close after maxBytes abort");
      assert.equal(eventsServerClosed, true, "server connection should close after maxEvents abort");
      assert.equal(malformedServerClosed, true, "server connection should close after malformed NDJSON abort");
    }
  );
});

test("red-team http_stream: Slowloris (no headers & stalled mid-chunk) aborts cleanly on timeoutMs with zero lingering handles", async () => {
  await withHttpServer(
    (req, res) => {
      if (req.url === "/slowloris-mid") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"partial":');
        // Never ends
        return;
      }
      // /slowloris-headers: intentionally never calls writeHead or end
    },
    async (baseUrl) => {
      const t0 = Date.now();
      const hdrTimeout = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/slowloris-headers", format: "sse", timeoutMs: 80 }, {}),
        { target: baseUrl }
      );
      assert.equal(hdrTimeout.status, "fail");
      assert.ok(hdrTimeout.failures?.some((f) => f.includes("timed out")));
      assert.ok(Date.now() - t0 < 1000, "Slowloris header timeout should abort promptly");

      const t1 = Date.now();
      const midTimeout = await verifyHttpStream(
        makeInvariant("http_stream", { path: "/slowloris-mid", format: "sse", timeoutMs: 80 }, {}),
        { target: baseUrl }
      );
      assert.equal(midTimeout.status, "fail");
      assert.ok(midTimeout.failures?.some((f) => f.includes("timed out")));
      assert.ok(Date.now() - t1 < 1000, "Slowloris mid-chunk timeout should abort promptly");
    }
  );
});

test("red-team http_stream: 250KB ReDoS & pathological SSE/NDJSON lines parse in < 100ms", () => {
  const cases: Array<{ label: string; run: () => void }> = [
    {
      label: "250KB SSE colons",
      run: () => {
        const evs = parseSseText(`${":".repeat(250_000)}\n\n`);
        assert.equal(evs.length, 0);
      }
    },
    {
      label: "250KB SSE carriage returns",
      run: () => {
        const evs = parseSseText("\r".repeat(250_000));
        assert.equal(evs.length, 0);
      }
    },
    {
      label: "250KB SSE repeated data: prefix",
      run: () => {
        const payload = "data:".repeat(50_000);
        const evs = parseSseText(`data:${payload}\n\n`);
        assert.equal(evs.length, 1);
        assert.equal(evs[0].data.length, payload.length);
      }
    },
    {
      label: "250KB NDJSON valid line",
      run: () => {
        const big = "x".repeat(250_000);
        const res = parseNdjsonText(`{"payload":"${big}"}\n`);
        assert.equal(res.items.length, 1);
        assert.equal(res.errors.length, 0);
      }
    },
    {
      label: "250KB NDJSON malformed line",
      run: () => {
        const res = parseNdjsonText(`${"{".repeat(250_000)}\n`);
        assert.equal(res.items.length, 0);
        assert.equal(res.errors.length, 1);
      }
    }
  ];

  for (const c of cases) {
    const start = performance.now();
    c.run();
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 100, `${c.label} took ${elapsed.toFixed(1)}ms (expected < 100ms)`);
  }
});

test("red-team http_stream: split 4-byte UTF-8 emoji across TCP chunks decodes cleanly in SSE and NDJSON (no U+FFFD)", async () => {
  const emojiBytes = Buffer.from("🚀", "utf8"); // 4 bytes: F0 9F 9A 80
  assert.equal(emojiBytes.length, 4);
  const firstHalf = emojiBytes.subarray(0, 2);
  const secondHalf = emojiBytes.subarray(2, 4);

  await withHttpServer(
    (req, res) => {
      res.socket?.setNoDelay(true);
      if (req.url === "/sse-utf8") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(Buffer.concat([Buffer.from('event: msg\ndata: {"emoji":"', "utf8"), firstHalf]));
        setTimeout(() => {
          res.write(Buffer.concat([secondHalf, Buffer.from('"}\n\n', "utf8")]));
          res.end();
        }, 20);
        return;
      }
      if (req.url === "/ndjson-utf8") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
        res.write(Buffer.concat([Buffer.from('{"emoji":"', "utf8"), firstHalf]));
        setTimeout(() => {
          res.write(Buffer.concat([secondHalf, Buffer.from('"}\n', "utf8")]));
          res.end();
        }, 20);
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const sseRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/sse-utf8", format: "sse", timeoutMs: 2000 },
          {
            orderedEvents: [
              {
                event: "msg",
                dataContains: "🚀",
                jsonPaths: [{ path: "$.emoji", equals: "🚀" }]
              }
            ]
          }
        ),
        { target: baseUrl }
      );
      assert.equal(sseRes.status, "pass", JSON.stringify(sseRes.failures));

      const ndRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/ndjson-utf8", format: "ndjson", timeoutMs: 2000 },
          {
            orderedEvents: [
              {
                dataContains: "🚀",
                jsonPaths: [{ path: "$.emoji", equals: "🚀" }]
              }
            ]
          }
        ),
        { target: baseUrl }
      );
      assert.equal(ndRes.status, "pass", JSON.stringify(ndRes.failures));
    }
  );
});

test("red-team http_stream: malformed regex, prototype jsonPaths, CRLF headers, and secret redaction fail gracefully", async () => {
  await withHttpServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('event: msg\ndata: {"name":"alice","echo":"bare_stream_secret_7711"}\n\n');
    },
    async (baseUrl) => {
      // Invalid regex + prototype jsonPaths must fail gracefully, never throw
      const badRegexRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/ev", format: "sse", query: { token: "bare_stream_secret_7711" } },
          {
            orderedEvents: [
              {
                event: "msg",
                dataExact: "different",
                jsonPaths: [
                  { path: "$.name", matches: "[unclosed(" },
                  { path: "$.__proto__.polluted", equals: true },
                  { path: "$.toString", matches: ".*" }
                ]
              }
            ]
          }
        ),
        { target: baseUrl }
      );
      assert.equal(badRegexRes.status, "fail");
      assert.ok(badRegexRes.failures?.some((f) => f.includes("invalid regex")));
      assert.ok(badRegexRes.failures?.some((f) => f.includes("blocked prototype key")));
      assert.ok(badRegexRes.failures?.some((f) => f.includes("$.toString: not found")));
      assertNoSecretsLeaked(badRegexRes, ["bare_stream_secret_7711"], "http_stream bare query secret echo");
      assertPrototypeClean("http_stream jsonPaths");

      // Header CRLF injection rejected before fetch
      const crlfRes = await verifyHttpStream(
        makeInvariant(
          "http_stream",
          { path: "/ev", headers: { "X-Test": "ok\r\nX-Evil: 1" } },
          {}
        ),
        { target: baseUrl }
      );
      assert.equal(crlfRes.status, "fail");
      assert.ok(crlfRes.failures?.some((f) => f.includes("Invalid HTTP header")));
    }
  );
});

// ============================================================================
// 3. Pure-Node RFC 6455 WebSocket Protocol Adversarial Attacks
// ============================================================================

test("red-team ws_protocol: handshake forgery (wrong accept, duplicate accept, HTTP 200, HTTP/1.0, missing Upgrade/Connection, >64 KiB header with & without CRLFCRLF)", async () => {
  const cases: Array<{
    name: string;
    buildResponse: (key: string) => Buffer;
    expectPattern: RegExp;
  }> = [
    {
      name: "wrong Sec-WebSocket-Accept",
      buildResponse: () => Buffer.from(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: WRONG==\r\n\r\n"
      ),
      expectPattern: /Sec-WebSocket-Accept mismatch/
    },
    {
      name: "duplicate Sec-WebSocket-Accept",
      buildResponse: (key) => {
        const ok = computeWsAccept(key);
        return Buffer.from(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${ok}\r\nSec-WebSocket-Accept: ${ok}\r\n\r\n`
        );
      },
      expectPattern: /Sec-WebSocket-Accept mismatch/
    },
    {
      name: "HTTP 200 instead of 101",
      buildResponse: (key) => Buffer.from(
        `HTTP/1.1 200 OK\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      ),
      expectPattern: /expected HTTP\/1\.1 101, got 200/
    },
    {
      name: "HTTP/1.0 101 rejected",
      buildResponse: (key) => Buffer.from(
        `HTTP/1.0 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      ),
      expectPattern: /expected HTTP\/1\.1 101/
    },
    {
      name: "missing Upgrade: websocket",
      buildResponse: (key) => Buffer.from(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      ),
      expectPattern: /missing Upgrade\/Connection/
    },
    {
      name: "missing Connection: Upgrade",
      buildResponse: (key) => Buffer.from(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      ),
      expectPattern: /missing Upgrade\/Connection/
    },
    {
      name: "oversized handshake (>64 KiB) WITH terminating CRLFCRLF",
      buildResponse: (key) => Buffer.from(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\nX-Pad: ${"A".repeat(70 * 1024)}\r\n\r\n`
      ),
      expectPattern: /exceed 64 KiB/
    },
    {
      name: "oversized handshake (>64 KiB) WITHOUT terminating CRLFCRLF",
      buildResponse: () => Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nX-Pad: ${"B".repeat(70 * 1024)}`),
      expectPattern: /exceed 64 KiB/
    }
  ];

  for (const c of cases) {
    let serverSawClose = false;
    await withRawTcpServer(
      withWsRawHandler((sock, _head, key) => {
        sock.on("close", () => { serverSawClose = true; });
        sock.write(c.buildResponse(key));
      }),
      async (port) => {
        const res = await verifyWsProtocol(
          makeInvariant("ws_protocol", { path: "/ws", timeoutMs: 1500, steps: [] }, {}),
          { target: `ws://127.0.0.1:${port}` }
        );
        assert.equal(res.status, "fail", `${c.name} must fail`);
        assert.ok(
          res.failures?.some((f) => c.expectPattern.test(f)),
          `${c.name}: expected ${c.expectPattern}, got ${JSON.stringify(res.failures)}`
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(serverSawClose, true, `${c.name}: client must destroy socket`);
      }
    );
  }
});

test("red-team ws_protocol: header CRLF, invalid header names, control chars, and reserved-header CRLF rejected before TCP connect", async () => {
  let connections = 0;
  await withRawTcpServer(
    (sock) => { connections++; sock.destroy(); },
    async (port) => {
      const target = `ws://127.0.0.1:${port}`;
      const attacks: Array<{ name: string; input: Record<string, unknown>; ctxHeaders?: Record<string, string> }> = [
        { name: "CRLF in input header value", input: { path: "/ws", headers: { "X-Custom": "ok\r\nX-Evil: 1" } } },
        { name: "trailing CRLF in input header name", input: { path: "/ws", headers: { "X-Custom\r\n": "ok" } } },
        { name: "colon in header name", input: { path: "/ws", headers: { "X-Foo: bar": "baz" } } },
        { name: "space in header name", input: { path: "/ws", headers: { "X Bad Name": "val" } } },
        { name: "control char BEL in value", input: { path: "/ws", headers: { "X-Ctrl": "a\x07b" } } },
        { name: "CRLF in reserved Host header", input: { path: "/ws", headers: { Host: "evil\r\nX-Inject: 1" } } },
        { name: "CRLF in ctx.headers Authorization", input: { path: "/ws" }, ctxHeaders: { Authorization: "Bearer ws_inj_secret_444\r\nX-Evil: 1" } },
        { name: "CRLF in path", input: { path: "/ws\r\nX-Evil: 1" } }
      ];

      for (const a of attacks) {
        connections = 0;
        const res = await verifyWsProtocol(
          makeInvariant("ws_protocol", { steps: [], ...a.input }, {}),
          { target, ...(a.ctxHeaders ? { headers: a.ctxHeaders } : {}) }
        );
        assert.equal(res.status, "fail", `${a.name} must fail`);
        assert.equal(connections, 0, `${a.name} must reject BEFORE opening TCP socket`);
        assertNoSecretsLeaked(res, ["ws_inj_secret_444"], a.name);
      }
    }
  );
});

test("red-team ws_protocol: 64-bit payload overflow (2^50 & MSB=1), oversized fragmented flood, and zero-byte fragment flood", async () => {
  // 1. Direct decodeWsFrames 64-bit length overflow (no allocation!)
  const frame2Pow50 = Buffer.alloc(10);
  frame2Pow50[0] = 0x81; // FIN=1, TEXT
  frame2Pow50[1] = 127;  // 64-bit length
  frame2Pow50.writeBigUInt64BE(1n << 50n, 2);
  assert.throws(() => decodeWsFrames(frame2Pow50, 1024 * 1024), /exceeds maxMessageBytes/);

  const frameMsbSet = Buffer.alloc(10);
  frameMsbSet[0] = 0x82; // FIN=1, BIN
  frameMsbSet[1] = 127;
  frameMsbSet.writeBigUInt64BE(0xffffffffffffffffn, 2);
  assert.throws(() => decodeWsFrames(frameMsbSet, 1024 * 1024), /exceeds maxMessageBytes/);

  // Non-finite maxMessageBytes handled safely without BigInt RangeError
  assert.throws(() => decodeWsFrames(frame2Pow50, Number.POSITIVE_INFINITY), /exceeds maxMessageBytes/);

  // 2. Live server sending crafted 2^50 payloadLen header (10 bytes only, NO giant payload!) -> immediate abort & destroy
  await withRawTcpServer(
    withWsRawHandler((sock, _head, key) => {
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      );
      sock.write(frame2Pow50);
    }),
    async (port) => {
      const res = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws", maxMessageBytes: 1024, timeoutMs: 1500, steps: [{ action: "expect", timeoutMs: 500 }] }, {}),
        { target: `ws://127.0.0.1:${port}` }
      );
      assert.equal(res.status, "fail");
      assert.ok(res.failures?.some((f) => f.includes("exceeds maxMessageBytes")));
    }
  );

  // 3. Live server sending fragmented message whose accumulated chunks exceed maxMessageBytes
  await withRawTcpServer(
    withWsRawHandler((sock, _head, key) => {
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      );
      sock.write(encodeWsServerFrame(0x1, "A".repeat(30), false));
      sock.write(encodeWsServerFrame(0x0, "B".repeat(30), false));
      sock.write(encodeWsServerFrame(0x0, "C".repeat(30), false)); // 90 > 64 -> aborts BEFORE FIN=1!
    }),
    async (port) => {
      const res = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws", maxMessageBytes: 64, timeoutMs: 1500, steps: [{ action: "expect", timeoutMs: 500 }] }, {}),
        { target: `ws://127.0.0.1:${port}` }
      );
      assert.equal(res.status, "fail");
      assert.ok(res.failures?.some((f) => f.includes("fragmented message exceeds maxMessageBytes")));
    }
  );

  // 4. Live server flooding >4096 zero-byte continuation frames -> aborts cleanly
  await withRawTcpServer(
    withWsRawHandler((sock, _head, key) => {
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      );
      const chunks: Buffer[] = [encodeWsServerFrame(0x1, "x", false)];
      const emptyCont = encodeWsServerFrame(0x0, "", false);
      for (let i = 0; i < 4200; i++) chunks.push(emptyCont);
      sock.write(Buffer.concat(chunks));
    }),
    async (port) => {
      const res = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws", maxMessageBytes: 1024, timeoutMs: 1500, steps: [{ action: "expect", timeoutMs: 500 }] }, {}),
        { target: `ws://127.0.0.1:${port}` }
      );
      assert.equal(res.status, "fail");
      assert.ok(res.failures?.some((f) => f.includes("max fragment count")));
    }
  );
});

test("red-team ws_protocol: abrupt TCP RST / EOF mid-handshake, mid-frame, and unclosed fragmentation", async () => {
  // 1. Abrupt EOF / RST mid-handshake
  await withRawTcpServer(
    withWsRawHandler((sock) => {
      sock.write("HTTP/1.1 101 Switching Proto");
      sock.destroy();
    }),
    async (port) => {
      const res = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws", timeoutMs: 1500, steps: [] }, {}),
        { target: `ws://127.0.0.1:${port}` }
      );
      assert.equal(res.status, "fail");
      assert.ok(res.failures?.some((f) => /stream truncated|closed before handshake|ECONNRESET|socket/i.test(f)));
    }
  );

  // 2. Abrupt EOF mid-frame (header promises 32 bytes, only sends 2 bytes, then closes!)
  await withRawTcpServer(
    withWsRawHandler((sock, _head, key) => {
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      );
      sock.write(Buffer.from([0x81, 0x20, 0x41, 0x42]));
      sock.end();
    }),
    async (port) => {
      const res = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws", timeoutMs: 1500, steps: [{ action: "expect", timeoutMs: 500 }] }, {}),
        { target: `ws://127.0.0.1:${port}` }
      );
      assert.equal(res.status, "fail");
      assert.ok(
        res.failures?.some((f) => f.includes("stream truncated") && f.includes("mid-frame")),
        `expected mid-frame truncation diagnostic, got ${JSON.stringify(res.failures)}`
      );
    }
  );

  // 3. Unclosed fragmented message followed by CLOSE(1000) -> MUST fail even when client has no expect step!
  await withRawTcpServer(
    withWsRawHandler((sock, _head, key) => {
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
      );
      sock.write(encodeWsServerFrame(0x1, "unfinished-part-1", false));
      sock.write(encodeWsServerFrame(0x8, Buffer.from([0x03, 0xe8]), true));
      sock.end();
    }),
    async (port) => {
      const res = await verifyWsProtocol(
        makeInvariant("ws_protocol", { path: "/ws", timeoutMs: 1500, steps: [{ action: "close", code: 1000 }] }, {}),
        { target: `ws://127.0.0.1:${port}` }
      );
      assert.equal(res.status, "fail");
      assert.ok(
        res.failures?.some((f) => f.includes("unclosed fragmented message")),
        `expected unclosed fragmented message failure, got ${JSON.stringify(res.failures)}`
      );
    }
  );
});

test("red-team ws_protocol: RFC 6455 reserved opcodes, unexpected continuation, invalid control frames, and masked server frame", async () => {
  // Unit assertions on decodeWsFrames
  assert.throws(() => decodeWsFrames(Buffer.from([0x83, 0x00])), /reserved opcode 0x3/);
  assert.throws(() => decodeWsFrames(Buffer.from([0x8b, 0x00])), /reserved opcode 0xb/);
  assert.throws(() => decodeWsFrames(Buffer.from([0x09, 0x00])), /invalid control frame/); // fragmented PING
  assert.throws(() => decodeWsFrames(Buffer.from([0x08, 0x00])), /invalid control frame/); // fragmented CLOSE
  assert.throws(() => decodeWsFrames(encodeWsServerFrame(0x9, "P".repeat(126), true)), /invalid control frame/); // >125B PING
  assert.throws(() => decodeWsFrames(encodeWsServerFrame(0x8, "C".repeat(126), true)), /invalid control frame/); // >125B CLOSE

  const wireAttacks: Array<{ name: string; frame: Buffer; expectPattern: RegExp }> = [
    { name: "reserved opcode 0x3", frame: encodeWsServerFrame(0x3, "bad", true), expectPattern: /reserved opcode 0x3/ },
    { name: "unexpected continuation 0x0", frame: encodeWsServerFrame(0x0, "orphan", true), expectPattern: /unexpected continuation/ },
    { name: "fragmented PING (FIN=0)", frame: encodeWsServerFrame(0x9, "hi", false), expectPattern: /invalid control frame/ },
    { name: "oversized CLOSE (>125 bytes)", frame: encodeWsServerFrame(0x8, "X".repeat(126), true), expectPattern: /invalid control frame/ },
    { name: "1-byte CLOSE payload", frame: encodeWsServerFrame(0x8, Buffer.from([0x03]), true), expectPattern: /1-byte close/ },
    { name: "masked server-to-client frame", frame: encodeWsServerFrame(0x1, "hi", true, true), expectPattern: /masked frame/ }
  ];

  for (const atk of wireAttacks) {
    await withRawTcpServer(
      withWsRawHandler((sock, _head, key) => {
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
        );
        sock.write(atk.frame);
      }),
      async (port) => {
        const res = await verifyWsProtocol(
          makeInvariant("ws_protocol", { path: "/ws", timeoutMs: 1500, steps: [{ action: "expect", timeoutMs: 400 }] }, {}),
          { target: `ws://127.0.0.1:${port}` }
        );
        assert.equal(res.status, "fail", `${atk.name} must fail`);
        assert.ok(
          res.failures?.some((f) => atk.expectPattern.test(f)),
          `${atk.name}: expected ${atk.expectPattern}, got ${JSON.stringify(res.failures)}`
        );
      }
    );
  }
});

test("red-team ws_protocol: cross-platform secret redaction (ws://user:pass@...?token=sekret, Bearer, custom secrets, VIBECODE_VAULT_DIR)", async () => {
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  const fakeVault = path.join(os.tmpdir(), "vb-ws-vault-554433");
  process.env.VIBECODE_VAULT_DIR = fakeVault;

  const WS_PASS = "WsPassSecret7711";
  const WS_QUERY_TOK = "sekret_ws_tok_8822";
  const WS_BEARER = "ws_bearer_bare_9933";
  const WS_CUSTOM_SEC = "ws_custom_hdr_6644";
  const WS_STRIPE = ["sk", "live", "wsStripeSecret123456"].join("_");
  const WS_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ3cyJ9.wsSig12345678";

  const secrets = [
    WS_PASS,
    WS_QUERY_TOK,
    WS_BEARER,
    WS_CUSTOM_SEC,
    WS_STRIPE,
    WS_JWT,
    fakeVault,
    "vb-ws-vault-554433"
  ];

  try {
    await withRawTcpServer(
      withWsRawHandler((sock, _head, key) => {
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${computeWsAccept(key)}\r\n\r\n`
        );
        // Server echoes ALL raw secrets under an innocent non-sensitive key "note"
        const leakyMsg = JSON.stringify({
          note: `echo ${WS_PASS} ${WS_QUERY_TOK} ${WS_BEARER} ${WS_CUSTOM_SEC} ${WS_STRIPE} ${WS_JWT} ${fakeVault}`,
          authToken: WS_BEARER
        });
        sock.write(encodeWsServerFrame(0x1, leakyMsg, true));
        sock.write(encodeWsServerFrame(0x8, Buffer.from([0x03, 0xe8]), true));
        sock.end();
      }),
      async (port) => {
        const res = await verifyWsProtocol(
          makeInvariant(
            "ws_protocol",
            {
              path: `/chat?token=${WS_QUERY_TOK}`,
              headers: {
                Authorization: `Bearer ${WS_BEARER}`,
                "X-Custom-Secret": WS_CUSTOM_SEC
              },
              timeoutMs: 1500,
              steps: [
                {
                  action: "expect",
                  textExact: `expected_mismatch_${WS_QUERY_TOK}`,
                  jsonSubset: { note: "clean", authToken: "other" },
                  jsonPaths: [
                    { path: "$.note", equals: "clean" },
                    { path: "$.authToken", equals: "other" },
                    { path: "$.__proto__.polluted", equals: true },
                    { path: "$.note", matches: "[invalid(" }
                  ]
                }
              ]
            },
            { closeCode: 1001 }
          ),
          { target: `ws://user:${WS_PASS}@127.0.0.1:${port}` }
        );

        assert.equal(res.status, "fail");
        assert.ok(res.failures && res.failures.length > 0);
        assertNoSecretsLeaked(res, secrets, "ws_protocol full cross-platform secret redaction");
        assertPrototypeClean("ws_protocol jsonPaths");
      }
    );
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
  }
});
