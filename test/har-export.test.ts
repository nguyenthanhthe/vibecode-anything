import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import {
  exportHarArchive,
  formatPrettyHarExport,
  writeHarArchive
} from "../dist/core/har-export.js";
import { startContractMockServer } from "../dist/core/mock-server.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { readContract, readHoldouts, writeContract } from "../dist/core/store.js";
import { ingest } from "../dist/ingestors/index.js";
import { verifyContract } from "../dist/oracles/index.js";
import type { ContractV02, Invariant, JsonSchema } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

interface HarHeader {
  name: string;
  value: string;
}

interface HarEntryLike {
  pageref?: string;
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    cookies: unknown[];
    headers: HarHeader[];
    queryString: HarHeader[];
    postData?: { mimeType: string; text: string };
    headersSize: number;
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    cookies: unknown[];
    headers: HarHeader[];
    content: {
      size: number;
      mimeType: string;
      text: string;
    };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, unknown>;
  timings: Record<string, number>;
  comment?: string;
}

interface HarDocLike {
  log: {
    version: string;
    creator: { name: string; version: string };
    pages?: Array<{ id: string; title: string; startedDateTime: string }>;
    entries: HarEntryLike[];
    comment?: string;
  };
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

async function withIsolatedVault<T>(vaultDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prev;
    }
  }
}

function makeContract(invariants: Invariant[], source = "https://api.example.com", name = "har-suite"): ContractV02 {
  const base = makeDefaultContract({ name, domain: "api", source });
  return {
    ...base,
    target: {
      name,
      domains: ["api", "web"],
      sources: [{ id: "src-1", kind: "api", ref: source, meta: {} }]
    },
    invariants
  };
}

function makeHttpInvariant(overrides: Partial<Invariant> & { id: string }): Invariant {
  return {
    domain: "api",
    type: "http",
    severity: "hard",
    description: `HTTP ${overrides.id}`,
    tags: ["api", "http"],
    sourceId: "src-1",
    input: { method: "GET", path: "/health" },
    expected: { status: 200 },
    tolerance: {},
    ...overrides
  };
}

test("exports valid W3C HAR 1.2 structure for http + web_route invariants with UTF-8 byte sizing and POST postData", () => {
  const utf8Greeting = "Xin chào café 🚀 日本語";
  const postPayload = { title: "Café Widget 🚀", qty: 3 };
  const postPayloadJson = JSON.stringify(postPayload);

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-get-utf8",
      description: "Returns multibyte UTF-8 JSON",
      input: {
        method: "GET",
        path: "/v1/greetings?lang=vi",
        query: { format: "full" },
        headers: { Accept: "application/json", "X-Client-Version": "1.2" }
      },
      expected: {
        status: 200,
        headers: { "x-service": "greeter" },
        jsonSubset: { message: utf8Greeting, ok: true }
      }
    }),
    makeHttpInvariant({
      id: "inv-post-item",
      description: "Creates item with JSON postData",
      input: {
        method: "POST",
        path: "/v1/items",
        body: postPayload
      },
      expected: {
        status: [201, 200],
        jsonSubset: { created: true, title: "Café Widget 🚀" }
      }
    }),
    makeHttpInvariant({
      id: "inv-delete-item",
      description: "Deletes item with 204 No Content",
      input: { method: "DELETE", path: "/v1/items/42" },
      expected: { status: 204 }
    }),
    {
      id: "inv-web-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Renders dashboard HTML",
      tags: ["web", "route"],
      sourceId: "src-1",
      input: { path: "/dashboard" },
      expected: {
        status: 200,
        titleContains: "Operations Dashboard",
        landmarks: [
          { tag: "header", required: true, textContains: "Top Bar" },
          { tag: "h1", required: true, textContains: "Overview" },
          { tag: "main", required: true, textContains: "Live status" }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-cli-skip",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Non-HTTP CLI invariant",
      tags: ["cli"],
      sourceId: "src-1",
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const result = exportHarArchive(contract, { title: "Demo Archive" });
  const repeat = exportHarArchive(contract, { title: "Demo Archive" });

  // Deterministic byte-for-byte export
  assert.equal(result.content, repeat.content);
  assert.equal(result.exportedCount, 4);
  assert.equal(result.skippedCount, 1);
  assert.deepEqual(result.warnings, []);

  const parsed = JSON.parse(result.content) as HarDocLike;
  assert.equal(parsed.log.version, "1.2");
  assert.deepEqual(parsed.log.creator, { name: "vibecode-anything", version: "0.4.0" });
  assert.equal(parsed.log.pages?.[0]?.title, "Demo Archive");
  assert.equal(parsed.log.entries.length, 4);
  assert.ok(parsed.log.comment?.includes("inv-cli-skip"));

  // Entry 0: UTF-8 JSON GET
  const e0 = parsed.log.entries[0];
  assert.equal(e0.request.method, "GET");
  assert.equal(e0.request.url, "https://api.example.com/v1/greetings?lang=vi&format=full");
  assert.equal(e0.request.httpVersion, "HTTP/1.1");
  assert.deepEqual(e0.request.queryString, [
    { name: "lang", value: "vi" },
    { name: "format", value: "full" }
  ]);
  assert.equal(e0.request.postData, undefined);
  assert.equal(e0.request.bodySize, 0);
  assert.equal(e0.response.status, 200);
  assert.equal(e0.response.statusText, "OK");
  assert.equal(e0.response.httpVersion, "HTTP/1.1");
  assert.equal(e0.response.redirectURL, "");
  assert.equal(e0.response.headersSize, -1);
  assert.match(e0.response.content.mimeType, /application\/json/i);
  const expectedE0Bytes = Buffer.byteLength(e0.response.content.text, "utf8");
  assert.ok(expectedE0Bytes > e0.response.content.text.length, "Expected multibyte UTF-8 byte length > char length");
  assert.equal(e0.response.content.size, expectedE0Bytes);
  assert.equal(e0.response.bodySize, expectedE0Bytes);
  assert.deepEqual(e0.cache, {});
  assert.equal(typeof e0.time, "number");
  assert.match(e0.startedDateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  // Entry 1: POST with UTF-8 JSON postData
  const e1 = parsed.log.entries[1];
  assert.equal(e1.request.method, "POST");
  assert.equal(e1.response.status, 201);
  assert.equal(e1.response.statusText, "Created");
  assert.ok(e1.request.postData);
  assert.equal(e1.request.postData.mimeType, "application/json");
  assert.equal(e1.request.postData.text, postPayloadJson);
  assert.equal(e1.request.bodySize, Buffer.byteLength(postPayloadJson, "utf8"));
  assert.ok(e1.request.headers.some((h) => h.name.toLowerCase() === "content-type" && h.value === "application/json"));

  // Entry 2: DELETE 204
  const e2 = parsed.log.entries[2];
  assert.equal(e2.request.method, "DELETE");
  assert.equal(e2.response.status, 204);
  assert.equal(e2.response.statusText, "No Content");
  assert.equal(e2.response.content.text, "");
  assert.equal(e2.response.content.size, 0);
  assert.equal(e2.response.bodySize, 0);

  // Entry 3: web_route HTML
  const e3 = parsed.log.entries[3];
  assert.equal(e3.request.method, "GET");
  assert.equal(e3.request.url, "https://api.example.com/dashboard");
  assert.match(e3.response.content.mimeType, /text\/html/i);
  assert.match(e3.response.content.text, /<title>Operations Dashboard<\/title>/);
  assert.equal(e3.response.content.size, Buffer.byteLength(e3.response.content.text, "utf8"));

  // includeWebRoutes: false + includeSkippedComments: false + pretty: false
  const apiOnly = exportHarArchive(contract, {
    includeWebRoutes: false,
    includeSkippedComments: false,
    pretty: false
  });
  assert.equal(apiOnly.exportedCount, 3);
  assert.equal(apiOnly.skippedCount, 2);
  assert.ok(!apiOnly.content.trim().includes("\n"), "Expected compact single-line JSON when pretty: false");
  const apiOnlyParsed = JSON.parse(apiOnly.content) as HarDocLike;
  assert.equal(apiOnlyParsed.log.comment, undefined);
  assert.equal(apiOnlyParsed.log.entries.length, 3);
});

test("security & hardening: holdout invisibility, secret header/query/URL/body/schema/vault sanitization, and prototype/cycle/depth guards", () => {
  const visibleInv = makeHttpInvariant({
    id: "inv-secure-check",
    description: "Check C:\\Users\\Admin\\.vibecode-vault\\abc\\holdouts.json with Bearer topsecret999",
    input: {
      method: "POST",
      path: "https://alice:hunter2@evil.example.com/v1/profile?tab=general&token=tok_leak&api_key=key_leak&clientSecret=cs_leak#secret-fragment",
      query: {
        page: 1,
        access_token: "at_leak",
        jwt: "eyJhbGciOiJIUzI1NiJ9.leak.sig"
      },
      headers: {
        Accept: "application/json",
        "X-Author": "jane",
        Authorization: "Bearer super-secret-auth",
        "Proxy-Authorization": "Basic dXNlcjpwYXNz",
        Cookie: "session=secret-cookie",
        "Set-Cookie": "sid=resp-cookie",
        "X-API-Key": "sk-live-secret-key",
        "X-Auth-Token": "auth-tok-secret",
        "X-CSRF-Token": "csrf-secret",
        "X-XSRF-Token": "xsrf-secret",
        "X-Custom-Bearer": "bearer-custom-secret",
        "X-Service-Secret": "svc-secret",
        "X-Leak-Value": "Bearer leaked-in-custom-header"
      },
      body: {
        username: "alice",
        password: "my-real-password",
        accessToken: "ghp_real_req_token",
        credentials: { raw: "nested-secret" },
        refUrl: "https://bob:pw123@internal.local/docs?token=qtok#private",
        vaultRef: "~/.vibecode-vault/deadbeef/holdouts.json"
      }
    },
    expected: {
      status: 200,
      headers: {
        "x-service": "profile-api",
        Authorization: "Bearer resp-auth-secret",
        "Proxy-Authorization": "Basic cmVzcDpwYXNz",
        Cookie: "resp-cookie=1",
        "Set-Cookie": "sid=secret-set-cookie; HttpOnly",
        "X-API-Key": "resp-api-key",
        "X-Auth-Token": "resp-auth-tok",
        "X-CSRF-Token": "resp-csrf",
        "X-XSRF-Token": "resp-xsrf",
        "X-Webhook-Secret": "whsec_leak",
        "X-Token-Header": "tok_hdr_leak"
      },
      jsonSchema: {
        type: "object",
        required: ["username", "apiKey", "clientSecret", "note"],
        properties: {
          username: { type: "string", const: "alice" },
          apiKey: { type: "string", const: "sk_live_SCHEMA_LEAK" },
          clientSecret: { type: "string", example: "cs_SCHEMA_EXAMPLE_LEAK" },
          note: { type: "string", default: "See ~/.vibecode-vault/abc/holdouts.json" }
        }
      }
    }
  });

  const holdoutInv = makeHttpInvariant({
    id: "inv-holdout-secret",
    holdout: true,
    holdoutHint: "Holdout probe #1",
    description: "HOLD_OUT_CANARY_DESCRIPTION",
    input: { method: "GET", path: "/v1/holdout-canary-route" },
    expected: { status: 200, jsonSubset: { secretCanary: "HOLDOUT_CANARY_VALUE" } }
  });

  const withoutHoldout = exportHarArchive(makeContract([visibleInv]), {
    baseUrl: "https://root:basepass@api.example.com/base?secret=baseq#basehash"
  });
  const withHoldout = exportHarArchive(makeContract([visibleInv, holdoutInv]), {
    baseUrl: "https://root:basepass@api.example.com/base?secret=baseq#basehash"
  });

  // Strict holdout invisibility: identical output with or without holdout invariant
  assert.equal(withHoldout.content, withoutHoldout.content);
  assert.equal(withHoldout.exportedCount, 1);
  assert.equal(withHoldout.skippedCount, 0);
  assert.deepEqual(withHoldout.warnings, []);

  // Zero secret/holdout substrings anywhere in the exported HAR text
  const forbiddenStrings = [
    "inv-holdout-secret",
    "holdout-canary-route",
    "HOLDOUT_CANARY_VALUE",
    "HOLD_OUT_CANARY_DESCRIPTION",
    "Holdout probe",
    "super-secret-auth",
    "dXNlcjpwYXNz",
    "secret-cookie",
    "resp-cookie",
    "sk-live-secret-key",
    "auth-tok-secret",
    "csrf-secret",
    "xsrf-secret",
    "bearer-custom-secret",
    "svc-secret",
    "leaked-in-custom-header",
    "resp-auth-secret",
    "secret-set-cookie",
    "resp-api-key",
    "resp-auth-tok",
    "resp-csrf",
    "resp-xsrf",
    "whsec_leak",
    "tok_hdr_leak",
    "tok_leak",
    "key_leak",
    "cs_leak",
    "at_leak",
    "eyJhbGciOiJIUzI1NiJ9",
    "alice:hunter2",
    "hunter2",
    "secret-fragment",
    "root:basepass",
    "basepass",
    "baseq",
    "basehash",
    "my-real-password",
    "ghp_real_req_token",
    "nested-secret",
    "bob:pw123",
    "pw123",
    "qtok",
    "sk_live_SCHEMA_LEAK",
    "cs_SCHEMA_EXAMPLE_LEAK",
    ".vibecode-vault",
    "topsecret999"
  ];
  for (const needle of forbiddenStrings) {
    assert.ok(!withHoldout.content.includes(needle), `Leaked forbidden string in HAR export: ${needle}`);
  }

  const doc = JSON.parse(withHoldout.content) as HarDocLike;
  const entry = doc.log.entries[0];
  assert.equal(entry.request.url, "https://api.example.com/base/v1/profile?tab=general&page=1");
  assert.deepEqual(entry.request.queryString, [
    { name: "tab", value: "general" },
    { name: "page", value: "1" }
  ]);

  // Safe headers preserved on request & response
  assert.ok(entry.request.headers.some((h) => h.name === "Accept" && h.value === "application/json"));
  assert.ok(entry.request.headers.some((h) => h.name === "X-Author" && h.value === "jane"));
  assert.ok(entry.response.headers.some((h) => h.name.toLowerCase() === "x-service" && h.value === "profile-api"));

  // Request & response JSON bodies redacted sensitive fields cleanly
  const reqBody = JSON.parse(entry.request.postData!.text) as Record<string, unknown>;
  assert.equal(reqBody.username, "alice");
  assert.equal(reqBody.password, "[REDACTED]");
  assert.equal(reqBody.accessToken, "[REDACTED]");
  assert.equal(reqBody.credentials, "[REDACTED]");
  assert.equal(reqBody.refUrl, "https://internal.local/docs");
  assert.equal(reqBody.vaultRef, "[REDACTED_VAULT_PATH]");

  const respBody = JSON.parse(entry.response.content.text) as Record<string, unknown>;
  assert.equal(respBody.username, "alice");
  assert.equal(respBody.apiKey, "[REDACTED]");
  assert.equal(respBody.clientSecret, "[REDACTED]");
  assert.ok(String(respBody.note).includes("[REDACTED_VAULT_PATH]"));

  // Safe query value & form-urlencoded secret redaction
  const formContract = makeContract([
    makeHttpInvariant({
      id: "inv-form-post",
      input: {
        method: "POST",
        path: "/v1/login",
        query: { q: "my token parser" },
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "user=alice&password=form-secret-pw&token=form-tok-999"
      },
      expected: { status: 200, jsonSubset: { ok: true } }
    })
  ]);
  const formExport = exportHarArchive(formContract);
  assert.ok(!formExport.content.includes("form-secret-pw"));
  assert.ok(!formExport.content.includes("form-tok-999"));
  const formDoc = JSON.parse(formExport.content) as HarDocLike;
  assert.deepEqual(formDoc.log.entries[0].request.queryString, [{ name: "q", value: "my token parser" }]);
  assert.equal(formDoc.log.entries[0].request.postData?.mimeType, "application/x-www-form-urlencoded");
  assert.ok(formDoc.log.entries[0].request.postData?.text.includes("user=alice"));
  assert.ok(formDoc.log.entries[0].request.postData?.text.includes("password=%5BREDACTED%5D"));

  // Prototype pollution, circular reference, and overly deep schema guards
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":"ok"}') as Record<string, unknown>;
  const circularBody: Record<string, unknown> = { name: "loop" };
  circularBody.self = circularBody;

  const circularSchema: JsonSchema = { type: "object", properties: {} };
  circularSchema.properties!.self = circularSchema;

  let deepSchema: JsonSchema = { type: "string" };
  for (let i = 0; i < 40; i++) {
    deepSchema = { type: "object", required: ["child"], properties: { child: deepSchema } };
  }

  const hardenedContract = makeContract([
    makeHttpInvariant({
      id: "inv-proto-cycle",
      input: { method: "POST", path: "/v1/edge", body: circularBody },
      expected: { status: 200, jsonSubset: protoPayload, jsonSchema: circularSchema }
    }),
    makeHttpInvariant({
      id: "inv-deep-schema",
      input: { method: "GET", path: "/v1/deep" },
      expected: { status: 200, jsonSchema: deepSchema }
    })
  ]);

  const hardened = exportHarArchive(hardenedContract);
  assert.equal(hardened.exportedCount, 2);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.ok(hardened.warnings.some((w) => /circular/i.test(w)));
  assert.ok(hardened.warnings.some((w) => /deep/i.test(w)));
  const hardenedDoc = JSON.parse(hardened.content) as HarDocLike;
  assert.equal(hardenedDoc.log.entries.length, 2);
  const edgeResp = JSON.parse(hardenedDoc.log.entries[0].response.content.text) as Record<string, unknown>;
  assert.equal(edgeResp.safe, "ok");
  assert.equal(Object.prototype.hasOwnProperty.call(edgeResp, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(edgeResp, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(edgeResp, "prototype"), false);
});

test("writeHarArchive writes atomically, rejects NUL/invalid inputs, and formatPrettyHarExport renders cleanly", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-ping",
      input: { method: "GET", path: "/ping" },
      expected: { status: 200, jsonSubset: { pong: true } }
    })
  ]);

  assert.throws(
    () => exportHarArchive(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writeHarArchive(contract, ""),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writeHarArchive(contract, "out\0bad.har"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  await withTempDir("vibecode-har-write-", async (dir) => {
    const outPath = path.join(dir, "nested", "archive.har");
    const result = writeHarArchive(contract, outPath, { baseUrl: "javascript:alert(1)" });
    assert.ok(fs.existsSync(outPath));
    assert.equal(fs.readFileSync(outPath, "utf8"), result.content);
    assert.ok(result.warnings.some((w) => /baseUrl/i.test(w)));

    // Verify no temp files left behind
    const files = fs.readdirSync(path.dirname(outPath));
    assert.deepEqual(files, ["archive.har"]);

    // Plain formatter has zero ANSI and sanitizes vault paths
    const plain = formatPrettyHarExport(result, "~/.vibecode-vault/abc/archive.har", false);
    assert.equal(ANSI_RE.test(plain), false);
    assert.ok(plain.includes("[HAR EXPORT] W3C HAR 1.2"));
    assert.ok(plain.includes("[REDACTED_VAULT_PATH]"));
    assert.ok(!plain.includes(".vibecode-vault"));
    assert.ok(plain.includes("1 entry"));
    assert.ok(plain.includes("GET"));

    // Color formatter includes ANSI escapes
    const colored = formatPrettyHarExport(result, outPath, true);
    assert.equal(ANSI_RE.test(colored), true);
  });
});

test("lossless roundtrip proof: exported .har ingests via ingest() and passes verifyContract 100% against live mock server", async () => {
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
    makeHttpInvariant({
      id: "inv-health",
      description: "GET /v1/health returns ok JSON",
      input: { method: "GET", path: "/v1/health" },
      expected: {
        status: 200,
        headers: { "x-service": "har-roundtrip" },
        jsonSubset: { status: "ok", healthy: true }
      }
    }),
    makeHttpInvariant({
      id: "inv-items-active",
      description: "GET /v1/items?status=active returns active list",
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
      }
    }),
    makeHttpInvariant({
      id: "inv-items-create",
      description: "POST /v1/items returns strict Draft 2020-12 payload",
      input: {
        method: "POST",
        path: "/v1/items",
        body: { title: "Demo item", count: 2 }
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
      }
    }),
    makeHttpInvariant({
      id: "inv-json-paths-only",
      description: "GET /v1/service-info verifies jsonPaths-only contract",
      input: { method: "GET", path: "/v1/service-info" },
      expected: {
        status: 200,
        jsonPaths: [
          { path: "$.service", equals: "billing" },
          { path: "$.version", matches: "^v[0-9]+$" }
        ]
      }
    }),
    makeHttpInvariant({
      id: "inv-plain-text",
      description: "GET /v1/plain returns exact plain text",
      input: { method: "GET", path: "/v1/plain" },
      expected: {
        status: 200,
        bodyExact: "plain-text-ok"
      }
    }),
    makeHttpInvariant({
      id: "inv-delete-item",
      description: "DELETE /v1/items/99 returns 204",
      input: { method: "DELETE", path: "/v1/items/99" },
      expected: { status: 204 }
    }),
    {
      id: "inv-web-dashboard",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "GET /dashboard renders HTML landmarks",
      tags: ["web", "route"],
      sourceId: "src-1",
      input: { path: "/dashboard" },
      expected: {
        status: 200,
        titleContains: "Operations Dashboard",
        landmarks: [
          { tag: "header", required: true, textContains: "Top Bar" },
          { tag: "h1", required: true, textContains: "Operations Overview" },
          { tag: "main", required: true, textContains: "Live Metrics" }
        ]
      },
      tolerance: {}
    }
  ]);

  await withTempDir("vibecode-har-roundtrip-", async (tmpDir) => {
    const vaultDir = path.join(tmpDir, "vault");
    const mockServer = await startContractMockServer(contract, { host: "127.0.0.1", port: 0 });

    try {
      await withIsolatedVault(vaultDir, async () => {
        const harPath = path.join(tmpDir, "exported.har");
        const exported = writeHarArchive(contract, harPath, { baseUrl: mockServer.url });
        assert.equal(exported.exportedCount, 7);
        assert.equal(exported.skippedCount, 0);

        const ingested = await ingest({
          source: harPath,
          domain: "api",
          cwd: tmpDir,
          baseUrl: mockServer.url
        });

        assert.equal(ingested.invariants.length, 7);
        const holdoutCount = ingested.invariants.filter((inv) => inv.holdout === true).length;
        assert.ok(holdoutCount >= 1, "Expected HAR ingest 80/20 holdout partition");

        // Confirm synthesized HTTP assertions survived HAR roundtrip
        const roundtripHealth = ingested.invariants.find((i) => i.input.path === "/v1/health");
        assert.ok(roundtripHealth);
        assert.equal(roundtripHealth.expected.status, 200);
        assert.deepEqual(roundtripHealth.expected.jsonSubset, { status: "ok", healthy: true });
        assert.ok(roundtripHealth.expected.jsonSchema);

        const roundtripItems = ingested.invariants.find((i) => i.input.path === "/v1/items" && i.input.method === "GET");
        assert.ok(roundtripItems);
        assert.deepEqual(roundtripItems.input.query, { status: "active" });
        assert.equal((roundtripItems.expected.jsonSubset as Record<string, unknown>).filter, "active");

        const roundtripPost = ingested.invariants.find((i) => i.input.path === "/v1/items" && i.input.method === "POST");
        assert.ok(roundtripPost);
        assert.equal(roundtripPost.expected.status, 201);
        assert.deepEqual(roundtripPost.input.body, { title: "Demo item", count: 2 });
        assert.ok(roundtripPost.expected.jsonSchema);

        const roundtripPathsOnly = ingested.invariants.find((i) => i.input.path === "/v1/service-info");
        assert.ok(roundtripPathsOnly);
        assert.equal((roundtripPathsOnly.expected.jsonSubset as Record<string, unknown>).service, "billing");
        assert.match(String((roundtripPathsOnly.expected.jsonSubset as Record<string, unknown>).version), /^v[0-9]+$/);

        const roundtripWeb = ingested.invariants.find((i) => i.type === "web_route");
        assert.ok(roundtripWeb);
        assert.equal(roundtripWeb.expected.titleContains, "Operations Dashboard");

        // Build full ContractV02, persist with isolated temp vault, and verify 100% pass (visible + holdouts)
        const base = makeDefaultContract({
          name: "har-roundtrip-contract",
          domain: ingested.domain,
          source: mockServer.url
        });
        const roundtripped: ContractV02 = {
          ...base,
          target: {
            name: "har-roundtrip-contract",
            domains: [...new Set(ingested.invariants.map((inv) => inv.domain))],
            sources: ingested.sources
          },
          artifacts: ingested.artifacts,
          invariants: ingested.invariants
        };

        writeContract(roundtripped, tmpDir, { force: true });
        const storedVisible = readContract(tmpDir);
        const storedHoldouts = readHoldouts(tmpDir);
        assert.equal(storedVisible.invariants.length + storedHoldouts.length, 7);
        assert.equal(storedHoldouts.length, holdoutCount);

        const report = await verifyContract(
          storedVisible,
          { target: mockServer.url, cwd: tmpDir },
          { playwright: null }
        );

        assert.equal(
          report.gate.passed,
          true,
          `Expected 100% HAR roundtrip pass, got failures: ${JSON.stringify(report.results)}`
        );
        assert.equal(report.hard.parity, 1);
        assert.equal(report.hard.passed, 7);
        assert.equal(report.hard.failed, 0);
        assert.equal(report.antiCheat?.status, "clean");
      });
    } finally {
      await mockServer.close();
    }
  });
});
