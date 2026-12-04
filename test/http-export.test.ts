import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportHttpCollection,
  writeHttpCollection,
  type HttpExportFormat
} from "../dist/core/http-export.js";
import { isHttpFileText, parseHttpFile, ingestHttpFile } from "../dist/ingestors/http-file.js";
import { isCurlCommandText, parseCurlCommands, ingestCurl } from "../dist/ingestors/curl.js";
import { isPostmanCollectionDoc, importPostmanCollection } from "../dist/ingestors/bridges.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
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

test("http-file export roundtrips cleanly through isHttpFileText, parseHttpFile, and ingestHttpFile", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-list-items",
      description: "List catalog items",
      input: {
        method: "GET",
        path: "/v1/items?category=books",
        query: { limit: 25, active: true },
        headers: { Accept: "application/json", "X-Client-Version": "2.1" }
      },
      expected: { status: 200, jsonSubset: { ok: true } }
    }),
    makeHttpInvariant({
      id: "inv-create-item",
      description: "Create a catalog item",
      input: {
        method: "POST",
        path: "/v1/items",
        headers: { "X-Request-Id": "req-42" },
        body: { title: "Widget", price: 19.99, tags: ["featured", "new"] }
      },
      expected: { status: 201 }
    }),
    makeHttpInvariant({
      id: "inv-delete-item",
      description: "Delete a catalog item",
      input: {
        method: "DELETE",
        path: "/v1/items/99"
      },
      expected: { status: 204 }
    })
  ]);

  const exported = exportHttpCollection(contract, { format: "http-file" });
  assert.equal(exported.format, "http-file");
  assert.equal(exported.suggestedFilename, "vibecode-requests.http");
  assert.equal(exported.exportedCount, 3);
  assert.equal(exported.skippedCount, 0);
  assert.deepEqual(exported.skippedIds, []);
  assert.equal(exported.excludedHoldoutCount, 0);
  assert.ok(exported.content.includes("@baseUrl = https://api.example.com"));
  assert.ok(exported.content.includes("Content-Type: application/json"));

  assert.equal(isHttpFileText(exported.content), true);

  const parsed = parseHttpFile(exported.content);
  assert.equal(parsed.requests.length, 3);
  assert.equal(parsed.requests[0].method, "GET");
  assert.equal(parsed.requests[0].path, "/v1/items");
  assert.deepEqual(parsed.requests[0].query, { category: "books", limit: "25", active: "true" });
  assert.equal(parsed.requests[0].headers["X-Client-Version"], "2.1");

  assert.equal(parsed.requests[1].method, "POST");
  assert.equal(parsed.requests[1].path, "/v1/items");
  assert.equal(parsed.requests[1].headers["Content-Type"], "application/json");
  assert.deepEqual(parsed.requests[1].body, { title: "Widget", price: 19.99, tags: ["featured", "new"] });

  assert.equal(parsed.requests[2].method, "DELETE");
  assert.equal(parsed.requests[2].path, "/v1/items/99");

  const ingested = await ingestHttpFile({
    source: exported.content,
    includeMutating: true,
    offline: true
  });
  assert.equal(ingested.invariants.length, 3);
  assert.equal(ingested.invariants[0].input.method, "GET");
  assert.equal(ingested.invariants[0].input.path, "/v1/items");
  assert.deepEqual(ingested.invariants[0].input.query, { category: "books", limit: "25", active: "true" });
  assert.equal(ingested.invariants[1].input.method, "POST");
  assert.deepEqual(ingested.invariants[1].input.body, { title: "Widget", price: 19.99, tags: ["featured", "new"] });
  assert.equal(ingested.invariants[2].input.method, "DELETE");
  assert.equal(ingested.invariants[2].input.path, "/v1/items/99");

  // Default fallback baseUrl when source is non-HTTP
  const nonHttpSourceContract = makeContract(
    [makeHttpInvariant({ id: "inv-ping", input: { method: "GET", path: "/ping" } })],
    "local-cli-binary"
  );
  const fallbackExport = exportHttpCollection(nonHttpSourceContract);
  assert.ok(fallbackExport.content.includes("@baseUrl = http://127.0.0.1:8080"));
  assert.equal(isHttpFileText(fallbackExport.content), true);
  assert.equal(parseHttpFile(fallbackExport.content).requests.length, 1);
});

test("curl export roundtrips cleanly through isCurlCommandText, parseCurlCommands, and ingestCurl", async () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-search",
      description: "Search widgets",
      input: {
        method: "GET",
        path: "/search",
        query: { q: "red widget", page: 2 },
        headers: { Accept: "application/json" }
      }
    }),
    makeHttpInvariant({
      id: "inv-patch-widget",
      description: "Update widget status",
      input: {
        method: "PATCH",
        path: "/widgets/42",
        headers: { "X-Trace-Id": "trace-abc" },
        body: { status: "archived", count: 3 }
      }
    })
  ]);

  const exported = exportHttpCollection(contract, {
    format: "curl",
    baseUrl: "https://staging.example.com/api/"
  });
  assert.equal(exported.format, "curl");
  assert.equal(exported.suggestedFilename, "vibecode-requests.curl");
  assert.equal(exported.exportedCount, 2);
  assert.equal(exported.skippedCount, 0);
  assert.equal(exported.excludedHoldoutCount, 0);

  assert.equal(isCurlCommandText(exported.content), true);

  const parsed = parseCurlCommands(exported.content);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].method, "GET");
  assert.equal(parsed[0].pathname, "/api/search");
  assert.deepEqual(parsed[0].query, { q: "red widget", page: "2" });
  assert.equal(parsed[0].headers.Accept, "application/json");

  assert.equal(parsed[1].method, "PATCH");
  assert.equal(parsed[1].pathname, "/api/widgets/42");
  assert.equal(parsed[1].headers["X-Trace-Id"], "trace-abc");
  assert.equal(parsed[1].headers["Content-Type"], "application/json");
  assert.deepEqual(parsed[1].body, { status: "archived", count: 3 });

  const ingested = await ingestCurl({
    source: exported.content,
    includeMutating: true,
    offline: true
  });
  assert.equal(ingested.invariants.length, 2);
  assert.equal(ingested.invariants[0].input.method, "GET");
  assert.equal(ingested.invariants[0].input.path, "/api/search");
  assert.deepEqual(ingested.invariants[0].input.query, { q: "red widget", page: "2" });
  assert.equal(ingested.invariants[1].input.method, "PATCH");
  assert.equal(ingested.invariants[1].input.path, "/api/widgets/42");
  assert.deepEqual(ingested.invariants[1].input.body, { status: "archived", count: 3 });
});

test("postman export produces valid v2.1.0 collection and roundtrips via isPostmanCollectionDoc and importPostmanCollection", async () => {
  await withTempDir("vibecode-http-exp-pm-", async (dir) => {
    const contract = makeContract([
      makeHttpInvariant({
        id: "inv-get-user",
        description: "Fetch user profile",
        input: {
          method: "GET",
          path: "/users/7",
          query: { fields: "id,name" },
          headers: { Accept: "application/json" }
        },
        expected: {
          status: 200,
          jsonSubset: { id: 7, name: "Ada Lovelace", active: true }
        }
      }),
      makeHttpInvariant({
        id: "inv-create-user",
        description: "Create user",
        input: {
          method: "POST",
          path: "/users",
          body: { name: "Grace Hopper", role: "engineer" }
        },
        expected: {
          status: 201,
          jsonSubset: { id: 8, name: "Grace Hopper" }
        }
      }),
      makeHttpInvariant({
        id: "inv-health-text",
        description: "Plain text health",
        input: {
          method: "GET",
          path: "/healthz"
        },
        expected: {
          status: 200,
          bodyExact: "ok"
        }
      })
    ]);

    const exported = exportHttpCollection(contract, {
      format: "postman",
      title: "Users API Collection",
      baseUrl: "https://users.example.com"
    });
    assert.equal(exported.format, "postman");
    assert.equal(exported.suggestedFilename, "vibecode-postman.collection.json");
    assert.equal(exported.exportedCount, 3);

    const parsedDoc = JSON.parse(exported.content) as Record<string, unknown>;
    assert.equal(isPostmanCollectionDoc(parsedDoc), true);

    const info = parsedDoc.info as Record<string, unknown>;
    assert.equal(info.name, "Users API Collection");
    assert.equal(info.schema, "https://schema.getpostman.com/json/collection/v2.1.0/collection.json");

    const filePath = path.join(dir, exported.suggestedFilename);
    fs.writeFileSync(filePath, exported.content, "utf8");

    const imported = await importPostmanCollection(filePath, { includeMutating: true });
    assert.equal(imported.invariants.length, 3);

    assert.equal(imported.invariants[0].input.method, "GET");
    assert.equal(imported.invariants[0].input.path, "/users/7");
    assert.deepEqual(imported.invariants[0].input.query, { fields: "id,name" });
    assert.equal(imported.invariants[0].expected.status, 200);
    assert.deepEqual(imported.invariants[0].expected.jsonSubset, {
      id: 7,
      name: "Ada Lovelace",
      active: true
    });
    assert.ok(imported.invariants[0].expected.jsonSchema);

    assert.equal(imported.invariants[1].input.method, "POST");
    assert.equal(imported.invariants[1].input.path, "/users");
    assert.deepEqual(imported.invariants[1].input.body, { name: "Grace Hopper", role: "engineer" });
    assert.equal(imported.invariants[1].expected.status, 201);
    assert.deepEqual(imported.invariants[1].expected.jsonSubset, { id: 8, name: "Grace Hopper" });

    assert.equal(imported.invariants[2].input.method, "GET");
    assert.equal(imported.invariants[2].input.path, "/healthz");
    assert.equal(imported.invariants[2].expected.status, 200);
  });
});

test("holdout invariants never leak across http-file, curl, or postman exports", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-visible-ok",
      description: "Public status endpoint",
      input: { method: "GET", path: "/public/status" }
    }),
    makeHttpInvariant({
      id: "inv-secret-holdout-999",
      holdout: true,
      holdoutHint: "HOLDOUT_HINT_MARKER",
      description: "SECRET_HOLDOUT_DESCRIPTION",
      input: {
        method: "POST",
        path: "/internal/holdout-endpoint",
        query: { holdoutFlag: "SECRET_QUERY_MARKER" },
        headers: { "X-Holdout": "SECRET_HEADER_MARKER" },
        body: { secretField: "SECRET_BODY_MARKER" }
      },
      expected: {
        status: 200,
        jsonSubset: { marker: "SECRET_EXPECTED_MARKER" }
      }
    }),
    {
      id: "inv-holdout-cli-888",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      description: "HOLDOUT_CLI_SECRET",
      tags: ["holdout"],
      input: { args: ["--secret-holdout"] },
      expected: { exitCode: 0 },
      tolerance: {}
    }
  ]);

  const forbiddenMarkers = [
    "inv-secret-holdout-999",
    "inv-holdout-cli-888",
    "HOLDOUT_HINT_MARKER",
    "SECRET_HOLDOUT_DESCRIPTION",
    "holdout-endpoint",
    "SECRET_QUERY_MARKER",
    "SECRET_HEADER_MARKER",
    "SECRET_BODY_MARKER",
    "SECRET_EXPECTED_MARKER",
    "HOLDOUT_CLI_SECRET"
  ];

  const formats: HttpExportFormat[] = ["http-file", "curl", "postman"];
  for (const format of formats) {
    const res = exportHttpCollection(contract, { format });
    assert.equal(res.exportedCount, 1, `${format} should export 1 visible invariant`);
    assert.equal(res.excludedHoldoutCount, 2, `${format} should count 2 holdouts`);
    assert.equal(res.skippedCount, 0, `${format} holdouts must not be in skippedCount`);
    assert.deepEqual(res.skippedIds, [], `${format} holdouts must not be in skippedIds`);

    for (const marker of forbiddenMarkers) {
      assert.ok(!res.content.includes(marker), `${format} leaked holdout marker: ${marker}`);
    }
  }
});

test("redacts sensitive headers, URL userinfo, sensitive query params, vault paths, JSON & stringified JSON secrets, and prototype pollution keys", () => {
  const pollutedBody = JSON.parse(
    '{"username":"alice","password":"pw-obj-secret","nested":{"apiKey":"sk_obj_999","refreshToken":"rt_obj_888","privateKey":"pem_obj_777"},"embedded":"{\\"accessToken\\":\\"at_nested_666\\",\\"ok\\":true}","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"evil":2}}'
  ) as Record<string, unknown>;

  const stringifiedBody =
    '{"account":"bob","passwd":"pw-str-secret","secret":"str-sec-111","token":"tok-str-222","authorization":"Bearer str-bearer-333","cookie":"sid=str-cookie-444","vaultRef":"/home/dev/.vibecode-vault/holdouts.json","__proto__":{"pollutedStr":true}}';

  const pollutedExpected = JSON.parse(
    '{"id":1,"token":"resp-tok-secret","__proto__":{"respPolluted":true}}'
  ) as Record<string, unknown>;

  const contract = makeContract(
    [
      makeHttpInvariant({
        id: "inv-auth-json",
        description: "Login via https://user1:pass1@auth.example.com/.vibecode-vault/keys.json with Bearer inline-tok-xyz",
        input: {
          method: "POST",
          path: "https://admin:hunter2@api.example.com/v1/login?api_key=sk_inline_111&token=tok_inline_222&safe=yes",
          query: {
            password: "qp_password_333",
            access_token: "qp_access_444",
            page: "1"
          },
          headers: {
            Authorization: "Bearer super-secret-jwt",
            Cookie: "session=cookie-secret-val",
            "X-API-Key": "xapi-secret-val",
            "X-Auth-Token": "xauth-secret-val",
            "X-Access-Token": "xaccess-secret-val",
            "X-Session-Token": "xsession-secret-val",
            "X-Secret": "xsecret-val",
            "Proxy-Authorization": "Basic cHJveHk6c2VjcmV0",
            "X-Custom-Bearer": "Bearer nonstandard-bearer-val",
            "X-Custom-Basic": "Basic dXNlcjpwYXNz",
            "X-Custom-Token": "Token nonstandard-token-val",
            "X-Custom-Digest": "Digest username=admin",
            "X-Custom-ApiKey": "ApiKey nonstandard-apikey-val",
            "X-Safe-Header": "ok-header-val"
          },
          body: pollutedBody
        },
        expected: {
          status: 200,
          jsonSubset: pollutedExpected
        }
      }),
      makeHttpInvariant({
        id: "inv-stringified-body",
        description: "Stringified JSON payload",
        input: {
          method: "PUT",
          path: "/v1/accounts/1",
          body: stringifiedBody
        },
        expected: { status: 200 }
      })
    ],
    "https://srcuser:srcpass@api.example.com/root?secret=src_secret"
  );

  const leakedSecrets = [
    "srcuser",
    "srcpass",
    "src_secret",
    "user1",
    "pass1",
    "hunter2",
    "inline-tok-xyz",
    "sk_inline_111",
    "tok_inline_222",
    "qp_password_333",
    "qp_access_444",
    "super-secret-jwt",
    "cookie-secret-val",
    "xapi-secret-val",
    "xauth-secret-val",
    "xaccess-secret-val",
    "xsession-secret-val",
    "xsecret-val",
    "cHJveHk6c2VjcmV0",
    "nonstandard-bearer-val",
    "dXNlcjpwYXNz",
    "nonstandard-token-val",
    "username=admin",
    "nonstandard-apikey-val",
    "pw-obj-secret",
    "sk_obj_999",
    "rt_obj_888",
    "pem_obj_777",
    "at_nested_666",
    "pw-str-secret",
    "str-sec-111",
    "tok-str-222",
    "str-bearer-333",
    "str-cookie-444",
    "resp-tok-secret",
    ".vibecode-vault",
    "__proto__",
    "pollutedStr",
    "respPolluted"
  ];

  const formats: HttpExportFormat[] = ["http-file", "curl", "postman"];
  for (const format of formats) {
    const res = exportHttpCollection(contract, {
      format,
      baseUrl: "https://optuser:optpass@clean.example.com?token=opt_tok"
    });

    assert.equal(res.exportedCount, 2);
    assert.ok(!res.content.includes("optuser"), `${format} leaked baseUrl user`);
    assert.ok(!res.content.includes("optpass"), `${format} leaked baseUrl pass`);
    assert.ok(!res.content.includes("opt_tok"), `${format} leaked baseUrl query token`);
    assert.ok(res.content.includes("https://clean.example.com"), `${format} should keep clean baseUrl`);
    assert.ok(res.content.includes("X-Safe-Header"), `${format} should keep safe header`);
    assert.ok(res.content.includes("safe=yes") || res.content.includes('"key": "safe"'), `${format} should keep safe query`);
    assert.ok(res.content.includes("alice"), `${format} should keep non-secret body fields`);
    assert.ok(res.content.includes("bob"), `${format} should keep non-secret stringified body fields`);
    assert.ok(res.content.includes("[REDACTED]"), `${format} should emit redaction marker for secret fields`);

    for (const secret of leakedSecrets) {
      assert.ok(!res.content.includes(secret), `${format} leaked secret: ${secret}`);
    }
  }

  // Verify Object.prototype was not polluted
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(({} as Record<string, unknown>).pollutedStr, undefined);
  assert.equal(({} as Record<string, unknown>).respPolluted, undefined);
});

test("defends against CRLF/NUL header injection (.http), POSIX shell breakout (curl), and JSON injection (postman)", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-inject",
      description: "Inject test\r\n### Fake Block\nGET http://evil.example/pwn",
      input: {
        method: "POST\r\n",
        path: "/v1/items\r\nX-Path-Injected: 1\0",
        query: {
          q: "hello'; $(id); `whoami` && rm -rf / | sh"
        },
        headers: {
          "X-Good": "val1\r\nX-Injected-Header: evil\0end",
          "X-Bad\r\nX-Name-Injected: 1": "ignored",
          "X-Shell": "a'b $(touch /tmp/pwn) `id` \"quoted\"; echo pwn"
        },
        body: {
          cmd: "'; $(id); `uname -a`; \"}\n{\"injected\":true}",
          note: "line1\r\nline2\0null"
        }
      },
      expected: {
        status: 200,
        jsonSubset: { ok: "a\"b\\c\n\0" }
      }
    }),
    makeHttpInvariant({
      id: "inv-plain-body-sep",
      description: "Plain body with separator attempt",
      input: {
        method: "POST",
        path: "/v1/raw",
        body: "first line\n### Injected Request\nDELETE http://evil.example/all"
      },
      expected: { status: 200 }
    })
  ]);

  // 1. .http CRLF/NUL/separator injection immunity
  const httpRes = exportHttpCollection(contract, { format: "http-file" });
  assert.ok(!httpRes.content.includes("\r"), ".http must not contain CR");
  assert.ok(!httpRes.content.includes("\0"), ".http must not contain NUL");
  const parsedHttp = parseHttpFile(httpRes.content);
  assert.equal(parsedHttp.requests.length, 2, ".http injection must not create extra request blocks");
  assert.equal(parsedHttp.requests[0].method, "POST");
  assert.equal(parsedHttp.requests[0].headers["X-Injected-Header"], undefined);
  assert.equal(parsedHttp.requests[0].headers["X-Name-Injected"], undefined);
  assert.ok(parsedHttp.requests[0].headers["X-Good"]);

  // 2. cURL POSIX shell breakout immunity
  const curlRes = exportHttpCollection(contract, { format: "curl" });
  assert.ok(!curlRes.content.includes("\0"), "curl must not contain NUL");
  // Single quotes inside values must be escaped via '\'' and never leave $(id) or ; unquoted
  assert.ok(curlRes.content.includes("'\\''"), "curl must POSIX-escape embedded single quotes");
  const parsedCurl = parseCurlCommands(curlRes.content);
  assert.equal(parsedCurl.length, 2, "curl shell metacharacters must not split into extra commands");
  assert.equal(parsedCurl[0].query.q, "hello'; $(id); `whoami` && rm -rf / | sh");
  assert.equal(parsedCurl[0].headers["X-Shell"], "a'b $(touch /tmp/pwn) `id` \"quoted\"; echo pwn");
  assert.deepEqual(parsedCurl[0].body, {
    cmd: "'; $(id); `uname -a`; \"}\n{\"injected\":true}",
    note: "line1\r\nline2null"
  });

  // 3. Postman JSON injection immunity
  const postmanRes = exportHttpCollection(contract, { format: "postman" });
  assert.ok(!postmanRes.content.includes("\0"), "postman JSON must not contain raw NUL");
  const parsedPostman = JSON.parse(postmanRes.content) as { item: Array<Record<string, unknown>> };
  assert.equal(isPostmanCollectionDoc(parsedPostman), true);
  assert.equal(parsedPostman.item.length, 2);
});

test("skips non-http invariants into skippedIds/skippedCount and honors includeSkippedComments toggle", () => {
  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-http-1",
      description: "Valid HTTP endpoint",
      input: { method: "GET", path: "/items" }
    }),
    {
      id: "inv-cli-1",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI version check",
      tags: ["cli"],
      input: { args: ["--version"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-web-1",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Web home route",
      tags: ["web"],
      input: { path: "/" },
      expected: { status: 200 },
      tolerance: {}
    },
    makeHttpInvariant({
      id: "inv-http-bad-method",
      description: "Unsupported HTTP method",
      input: { method: "TRACE", path: "/debug" }
    })
  ]);

  // Default: includeSkippedComments = true
  const httpWithComments = exportHttpCollection(contract, { format: "http-file" });
  assert.equal(httpWithComments.exportedCount, 1);
  assert.equal(httpWithComments.skippedCount, 3);
  assert.deepEqual(httpWithComments.skippedIds, ["inv-cli-1", "inv-web-1", "inv-http-bad-method"]);
  assert.ok(httpWithComments.content.includes("# Skipped non-HTTP invariants (3):"));
  assert.ok(httpWithComments.content.includes("inv-cli-1"));
  assert.ok(httpWithComments.content.includes("inv-web-1"));

  // Toggle off: includeSkippedComments = false
  const httpNoComments = exportHttpCollection(contract, {
    format: "http-file",
    includeSkippedComments: false
  });
  assert.equal(httpNoComments.exportedCount, 1);
  assert.equal(httpNoComments.skippedCount, 3);
  assert.ok(!httpNoComments.content.includes("inv-cli-1"));
  assert.ok(!httpNoComments.content.includes("inv-web-1"));
  assert.equal(isHttpFileText(httpNoComments.content), true);

  const curlNoComments = exportHttpCollection(contract, {
    format: "curl",
    includeSkippedComments: false
  });
  assert.ok(!curlNoComments.content.includes("#"));
  assert.equal(isCurlCommandText(curlNoComments.content), true);
  assert.equal(parseCurlCommands(curlNoComments.content).length, 1);

  const postmanWithComments = exportHttpCollection(contract, {
    format: "postman",
    includeSkippedComments: true
  });
  const pmWithDoc = JSON.parse(postmanWithComments.content) as { info: Record<string, unknown> };
  assert.ok(typeof pmWithDoc.info.description === "string" && pmWithDoc.info.description.includes("inv-cli-1"));

  const postmanNoComments = exportHttpCollection(contract, {
    format: "postman",
    includeSkippedComments: false
  });
  const pmNoDoc = JSON.parse(postmanNoComments.content) as { info: Record<string, unknown> };
  assert.equal(pmNoDoc.info.description, undefined);
});

test("writeHttpCollection writes atomically and validates errors (UNSUPPORTED_FORMAT, CONTRACT_INVALID)", async () => {
  await withTempDir("vibecode-http-exp-write-", (dir) => {
    const contract = makeContract([
      makeHttpInvariant({
        id: "inv-status",
        description: "Status check",
        input: { method: "GET", path: "/status" },
        expected: { status: 200, jsonSubset: { status: "ok" } }
      })
    ]);

    const outPath = path.join(dir, "nested", "dir", "requests.http");
    const written = writeHttpCollection(contract, {
      format: "http-file",
      outPath
    });

    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(written.exportedCount, 1);
    assert.equal(fs.readFileSync(written.outPath, "utf8"), written.content);

    // Ensure no leftover temporary files in output directory
    const filesInDir = fs.readdirSync(path.dirname(written.outPath));
    assert.deepEqual(filesInDir, ["requests.http"]);

    // Unsupported format throws UNSUPPORTED_FORMAT
    assert.throws(
      () => exportHttpCollection(contract, { format: "insomnia" as HttpExportFormat }),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );

    // Invalid contract throws CONTRACT_INVALID
    assert.throws(
      () => exportHttpCollection(null as unknown as ContractV02),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => exportHttpCollection({ target: {} } as unknown as ContractV02),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    // Invalid outPath throws CONTRACT_INVALID
    assert.throws(
      () => writeHttpCollection(contract, { outPath: "   " }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => writeHttpCollection(contract, { outPath: path.join(dir, "bad\0name.http") }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  });
});

test("handles edge cases: non-mutating body omission, root path, circular JSON bodies, and empty HTTP collections", () => {
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;

  const contract = makeContract([
    makeHttpInvariant({
      id: "inv-get-root-with-body",
      description: "GET root should ignore body",
      input: {
        method: "GET",
        path: "/",
        body: { shouldNotAppear: true }
      },
      expected: { status: 200 }
    }),
    makeHttpInvariant({
      id: "inv-post-circular",
      description: "POST circular payload",
      input: {
        method: "POST",
        path: "/circular",
        body: circular
      },
      expected: { status: 202 }
    })
  ]);

  const httpRes = exportHttpCollection(contract, { format: "http-file" });
  assert.equal(httpRes.exportedCount, 2);
  assert.ok(!httpRes.content.includes("shouldNotAppear"));
  assert.ok(httpRes.content.includes("[CIRCULAR]"));
  assert.equal(isHttpFileText(httpRes.content), true);
  assert.equal(parseHttpFile(httpRes.content).requests.length, 2);
  assert.equal(parseHttpFile(httpRes.content).requests[0].path, "/");

  const curlRes = exportHttpCollection(contract, { format: "curl" });
  assert.ok(!curlRes.content.includes("shouldNotAppear"));
  assert.equal(parseCurlCommands(curlRes.content).length, 2);

  const pmRes = exportHttpCollection(contract, { format: "postman" });
  const pmDoc = JSON.parse(pmRes.content) as { item: Array<{ request: Record<string, unknown> }> };
  assert.equal(isPostmanCollectionDoc(pmDoc), true);
  assert.equal(pmDoc.item[0].request.body, undefined);
  assert.ok(pmDoc.item[1].request.body);

  // Empty visible HTTP contract (only non-http + holdout)
  const emptyHttpContract = makeContract([
    makeHttpInvariant({ id: "inv-h", holdout: true, input: { method: "GET", path: "/secret" } })
  ]);
  const emptyPm = exportHttpCollection(emptyHttpContract, { format: "postman" });
  assert.equal(emptyPm.exportedCount, 0);
  assert.equal(emptyPm.excludedHoldoutCount, 1);
  assert.equal(isPostmanCollectionDoc(JSON.parse(emptyPm.content)), true);
});

