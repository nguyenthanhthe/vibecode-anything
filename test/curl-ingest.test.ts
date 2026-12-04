import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import { buildSpecMarkdown } from "../dist/core/spec-writer.js";
import { ingestCurl, isCurlCommandText, parseCurlCommands } from "../dist/ingestors/curl.js";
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

test("isCurlCommandText detects raw curl, curl.exe, and multi-line scripts while rejecting non-curl inputs", () => {
  // Positive cases
  assert.equal(isCurlCommandText("curl https://api.example.com/health"), true);
  assert.equal(isCurlCommandText("CURL -I https://api.example.com/health"), true);
  assert.equal(isCurlCommandText("curl.exe -s https://api.example.com/v1/items"), true);
  assert.equal(isCurlCommandText("CURL.EXE --url https://api.example.com/v1/items"), true);
  assert.equal(
    isCurlCommandText("#!/usr/bin/env bash\n# fetch status\nset -e\ncurl -sL 'https://api.example.com/status'\n"),
    true
  );

  // Negative cases
  assert.equal(isCurlCommandText(""), false);
  assert.equal(isCurlCommandText("   \n  "), false);
  assert.equal(isCurlCommandText(null), false);
  assert.equal(isCurlCommandText(undefined), false);
  assert.equal(isCurlCommandText(123), false);
  assert.equal(isCurlCommandText({}), false);
  assert.equal(isCurlCommandText("curl"), false);
  assert.equal(isCurlCommandText("curl --help"), false);
  assert.equal(isCurlCommandText("# curl https://api.example.com/commented-out"), false);
  assert.equal(isCurlCommandText("https://api.example.com/health"), false);
  assert.equal(isCurlCommandText("node ./server.js"), false);
  assert.equal(isCurlCommandText("requests.curl"), false);
});

test("parseCurlCommands handles Chrome DevTools POSIX & Windows cmd Copy-as-cURL, quotes, and multi-command scripts", () => {
  const chromePosix = [
    "#!/usr/bin/env bash",
    "# Chrome Copy as cURL (bash)",
    "curl 'https://api.example.com/v1/items?limit=10&sort=asc' \\",
    "  -H 'accept: application/json' \\",
    "  -H \"x-escaped: hello \\\"world\\\"\\\\ok\" \\",
    "  -H $'x-ansi: line1\\nline2\\t\\'quoted\\'\\\\end' \\",
    "  -A 'CustomAgent/1.0' \\",
    "  --data-raw '{\"title\":\"it'\\''s fine\"}' \\",
    "  --compressed | jq '.items'"
  ].join("\n");

  const posixParsed = parseCurlCommands(chromePosix);
  assert.equal(posixParsed.length, 1);
  assert.equal(posixParsed[0].method, "POST");
  assert.equal(posixParsed[0].origin, "https://api.example.com");
  assert.equal(posixParsed[0].pathname, "/v1/items");
  assert.deepEqual(posixParsed[0].query, { limit: "10", sort: "asc" });
  assert.equal(posixParsed[0].headers["accept"], "application/json");
  assert.equal(posixParsed[0].headers["x-escaped"], 'hello "world"\\ok');
  assert.equal(posixParsed[0].headers["x-ansi"], "line1\nline2\t'quoted'\\end");
  assert.equal(posixParsed[0].headers["User-Agent"], "CustomAgent/1.0");
  assert.deepEqual(posixParsed[0].body, { title: "it's fine" });
  assert.equal(posixParsed[0].redactedSecrets, false);

  // Windows cmd `^` continuations (both standard quotes and Chrome caret-escaped quotes)
  const cmdScript = [
    'curl "https://api.example.com/v1/search?q=books" ^',
    '  -H "Accept: application/json" ^',
    "  --compressed",
    "",
    'curl.exe ^"https://api.example.com/v1/notes?a=1^&b=2^" ^',
    '  -H ^"accept: application/json^" ^',
    '  --data-raw ^"^{^\\^"name^\\^":^\\^"widget^\\^"^}^"'
  ].join("\r\n");

  const cmdParsed = parseCurlCommands(cmdScript);
  assert.equal(cmdParsed.length, 2);
  assert.equal(cmdParsed[0].method, "GET");
  assert.equal(cmdParsed[0].pathname, "/v1/search");
  assert.deepEqual(cmdParsed[0].query, { q: "books" });
  assert.equal(cmdParsed[0].headers["Accept"], "application/json");

  assert.equal(cmdParsed[1].method, "POST");
  assert.equal(cmdParsed[1].pathname, "/v1/notes");
  assert.deepEqual(cmdParsed[1].query, { a: "1", b: "2" });
  assert.deepEqual(cmdParsed[1].body, { name: "widget" });

  // Multi-command with `;`, `&&`, unquoted backslash escapes, and skipped invalid URL
  const multi = [
    "curl -sSkL https://api.example.com/one\\ two; curl not-a-url && curl --url https://api.example.com/two"
  ].join("\n");
  const multiParsed = parseCurlCommands(multi);
  assert.equal(multiParsed.length, 2);
  assert.equal(multiParsed[0].pathname, "/one%20two");
  assert.equal(multiParsed[1].pathname, "/two");
});

test("parseCurlCommands handles --json, -d POST default, repeated -d, -G -d GET query params, -X, and -I HEAD", () => {
  const script = [
    // --json sets POST + JSON body + default content-type: application/json
    "curl --json '{\"name\":\"alice\",\"active\":true}' https://api.example.com/users",
    // repeated -d coalesces with `&` and defaults to POST
    "curl -d 'a=1' -d 'b=2' https://api.example.com/form",
    // -G forces GET and moves -d / --data-urlencode params to query string
    "curl -G -d 'page=2' --data-urlencode 'q=hello world' 'https://api.example.com/search?lang=en'",
    // -X overrides default method
    "curl -X PUT -d '{\"name\":\"bob\"}' https://api.example.com/users/1",
    // -I / --head sets HEAD
    "curl -sI https://api.example.com/health",
    "curl --head --silent --show-error --location --insecure --fail https://api.example.com/ready"
  ].join("\n");

  const parsed = parseCurlCommands(script);
  assert.equal(parsed.length, 6);

  // 1. --json
  assert.equal(parsed[0].method, "POST");
  assert.deepEqual(parsed[0].body, { name: "alice", active: true });
  assert.equal(parsed[0].headers["content-type"], "application/json");

  // 2. repeated -d
  assert.equal(parsed[1].method, "POST");
  assert.equal(parsed[1].body, "a=1&b=2");

  // 3. -G -d
  assert.equal(parsed[2].method, "GET");
  assert.equal(parsed[2].body, undefined);
  assert.deepEqual(parsed[2].query, { lang: "en", page: "2", q: "hello world" });

  // 4. -X PUT
  assert.equal(parsed[3].method, "PUT");
  assert.deepEqual(parsed[3].body, { name: "bob" });

  // 5 & 6. -I and --head
  assert.equal(parsed[4].method, "HEAD");
  assert.equal(parsed[4].pathname, "/health");
  assert.equal(parsed[5].method, "HEAD");
  assert.equal(parsed[5].pathname, "/ready");
});

test("Strict secret hygiene strips all auth headers, -u, -b, URL userinfo, and sensitive query params from invariants and SPEC.md", async () => {
  const secrets = [
    "SECRET_BEARER_001",
    "SECRET_PROXY_002",
    "SECRET_COOKIE_HDR_003",
    "SECRET_SET_COOKIE_004",
    "SECRET_API_KEY_HDR_005",
    "SECRET_AUTH_TOK_HDR_006",
    "SECRET_CSRF_007",
    "SECRET_BASIC_USER_008",
    "SECRET_BASIC_PASS_009",
    "SECRET_COOKIE_FLAG_010",
    "SECRET_URL_USER_011",
    "SECRET_URL_PASS_012",
    "SECRET_Q_TOKEN_013",
    "SECRET_Q_ACCESS_014",
    "SECRET_Q_APIKEY1_015",
    "SECRET_Q_APIKEY2_016",
    "SECRET_Q_JWT_017",
    "SECRET_Q_SECRET_018",
    "SECRET_Q_PASSWORD_019",
    "SECRET_Q_PASSWD_020",
    "SECRET_Q_SESSION_021",
    "SECRET_Q_AUTH_022",
    "SECRET_RUNTIME_OPT_023"
  ];

  const inlineCurl = [
    `curl 'https://${secrets[10]}:${secrets[11]}@api.example.com/v1/account?view=summary&token=${secrets[12]}&access_token=${secrets[13]}&api_key=${secrets[14]}&apikey=${secrets[15]}&jwt=${secrets[16]}&secret=${secrets[17]}&password=${secrets[18]}&passwd=${secrets[19]}&session_id=${secrets[20]}&auth=${secrets[21]}' \\`,
    `  -H 'Authorization: Bearer ${secrets[0]}' \\`,
    `  -H 'Proxy-Authorization: Basic ${secrets[1]}' \\`,
    `  -H 'Cookie: sid=${secrets[2]}' \\`,
    `  -H 'Set-Cookie: sid=${secrets[3]}' \\`,
    `  -H 'X-Api-Key: ${secrets[4]}' \\`,
    `  -H 'X-Auth-Token: ${secrets[5]}' \\`,
    `  -H 'X-Csrf-Token: ${secrets[6]}' \\`,
    "  -H 'X-Tenant: acme' \\",
    `  -u '${secrets[7]}:${secrets[8]}' \\`,
    `  -b 'session=${secrets[9]}'`
  ].join("\n");

  const parsed = parseCurlCommands(inlineCurl);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].redactedSecrets, true);
  assert.equal(parsed[0].url, "https://api.example.com/v1/account?view=summary");
  assert.deepEqual(parsed[0].query, { view: "summary" });
  assert.deepEqual(parsed[0].headers, { "X-Tenant": "acme" });

  // Also verify `-G -d` strips sensitive query parameters moved from `-d`
  const getWithSecretData = parseCurlCommands(
    "curl -G -d 'limit=5' -d 'token=GET_DATA_SECRET' -d 'api_key=GET_DATA_KEY' https://api.example.com/search"
  );
  assert.equal(getWithSecretData.length, 1);
  assert.equal(getWithSecretData[0].method, "GET");
  assert.equal(getWithSecretData[0].redactedSecrets, true);
  assert.deepEqual(getWithSecretData[0].query, { limit: "5" });
  assert.equal(getWithSecretData[0].url, "https://api.example.com/search?limit=5");

  const result = await ingestCurl({
    source: inlineCurl,
    offline: true,
    headers: {
      Authorization: `Bearer ${secrets[22]}`,
      "X-Trace-Mode": "safe"
    }
  });

  assert.equal(result.domain, "api");
  assert.equal(result.sources[0]?.kind, "curl");
  assert.equal(result.invariants.length, 1);
  assert.deepEqual(result.invariants[0].input.headers, {
    "X-Tenant": "acme",
    "X-Trace-Mode": "safe"
  });
  assert.deepEqual(result.invariants[0].input.query, { view: "summary" });

  const contract = makeDefaultContract({ name: "curl-secret-test", domain: "api", source: "curl" });
  contract.target.sources = result.sources;
  contract.invariants = result.invariants;
  assert.equal(validateContract(contract).ok, true);

  const serializedContract = JSON.stringify(contract);
  const serializedInvariants = JSON.stringify(contract.invariants);
  const specMd = buildSpecMarkdown(contract);

  for (const secret of secrets) {
    assert.equal(serializedContract.includes(secret), false, `Secret leaked in contract JSON: ${secret}`);
    assert.equal(serializedInvariants.includes(secret), false, `Secret leaked in invariants JSON: ${secret}`);
    assert.equal(specMd.includes(secret), false, `Secret leaked in SPEC.md: ${secret}`);
  }
});

test("ingestCurl enforces default read-only filtering, includeMutating, 50-invariant cap, offline/error fallbacks, and error codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-curl-filter-"));
  try {
    const script = [
      "curl https://api.example.com/items",
      "curl -I https://api.example.com/health",
      "curl -X OPTIONS https://api.example.com/items",
      "curl -X POST -d '{\"name\":\"x\"}' https://api.example.com/items",
      "curl -X PUT -d '{\"name\":\"y\"}' https://api.example.com/items/1",
      "curl -X PATCH -d '{\"name\":\"z\"}' https://api.example.com/items/1",
      "curl -X DELETE https://api.example.com/items/1"
    ].join("\n");

    const curlFile = path.join(tmpDir, "requests.curl");
    fs.writeFileSync(curlFile, script, "utf8");

    // Default read-only filter from .curl file (offline)
    const readOnly = await ingestCurl({ source: "requests.curl", cwd: tmpDir, offline: true });
    assert.equal(readOnly.domain, "api");
    assert.equal(readOnly.sources[0]?.kind, "curl");
    assert.equal(readOnly.sources[0]?.ref, "requests.curl");
    assert.deepEqual(
      readOnly.invariants.map((i) => i.input.method),
      ["GET", "HEAD", "OPTIONS"]
    );
    assert.ok(readOnly.invariants.every((i) => i.expected.status === 200));
    const mutatingWarnings = readOnly.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING");
    assert.equal(mutatingWarnings.length, 1);
    assert.ok(mutatingWarnings[0].message.includes("4"));
    assert.ok(readOnly.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    // includeMutating: true keeps all 7 requests without BRIDGE_FORMAT_WARNING
    const withMutating = await ingestCurl({
      source: "requests.curl",
      cwd: tmpDir,
      offline: true,
      includeMutating: true
    });
    assert.equal(withMutating.invariants.length, 7);
    assert.equal(withMutating.warnings.filter((w) => w.code === "BRIDGE_FORMAT_WARNING").length, 0);

    // Probe failure falls back cleanly to status 200 with EXEC_ERROR warning
    const failedProbe = await ingestCurl(
      { source: "curl https://api.example.com/down" },
      {
        fetchJson: async () => {
          throw new Error("ECONNREFUSED");
        }
      }
    );
    assert.equal(failedProbe.invariants.length, 1);
    assert.equal(failedProbe.invariants[0].expected.status, 200);
    assert.ok(failedProbe.warnings.some((w) => w.code === "EXEC_ERROR"));

    // Cap at 50 invariants
    const manyCommands = Array.from({ length: 60 }, (_, i) => `curl https://api.example.com/items/${i + 1}`).join("\n");
    const capped = await ingestCurl({ source: manyCommands, offline: true });
    assert.equal(capped.invariants.length, 50);
    assert.ok(capped.warnings.some((w) => w.code === "BRIDGE_FORMAT_WARNING" && w.message.includes("50")));

    // Missing source -> TARGET_MISSING
    await assert.rejects(
      () => ingestCurl({}),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // Malformed inline text -> BRIDGE_FORMAT_ERROR
    await assert.rejects(
      () => ingestCurl({ source: "echo hello world" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );

    // File with no valid curl commands -> BRIDGE_FORMAT_ERROR
    const badFile = path.join(tmpDir, "empty.curl");
    fs.writeFileSync(badFile, "# only comments\ncurl not-a-valid-url\n", "utf8");
    await assert.rejects(
      () => ingestCurl({ source: badFile, cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
    );
  } finally {
    fs.rmSync(tmpDir, RM_OPTS);
  }
});

test("ingestCurl probes live loopback HTTP server with ephemeral runtime auth headers and passes verifyContract round-trip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-curl-live-"));
  const runtimeSecret = "LIVE_EPHEMERAL_TOKEN_999";
  const observedAuthHeaders: string[] = [];

  const goodServer = await startServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (typeof req.headers["authorization"] === "string") {
      observedAuthHeaders.push(req.headers["authorization"]);
    }

    if (req.method === "GET" && url.pathname === "/v1/items" && url.searchParams.get("limit") === "5") {
      if (req.headers["x-tenant"] !== "acme") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing tenant" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: 2, items: [{ id: 1, name: "Widget" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/items") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { name?: string };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 42, name: parsed.name || "" }));
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  const driftedServer = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, count: 0, items: [] }));
  });

  try {
    const curlScript = [
      `curl '${goodServer.baseUrl}/v1/items?limit=5&api_key=STRIP_ME_QUERY' \\`,
      "  -H 'X-Tenant: acme' \\",
      `  -H 'Authorization: Bearer ${runtimeSecret}'`,
      "",
      `curl --json '{"name":"Gadget"}' '${goodServer.baseUrl}/v1/items'`
    ].join("\n");

    const overrideSecret = "OVERRIDE_EPHEMERAL_TOKEN_777";
    const ingested = await ingestCurl({
      source: curlScript,
      includeMutating: true,
      headers: {
        Authorization: `Bearer ${overrideSecret}`,
        "X-Probe-Tag": "v1"
      }
    });

    assert.equal(ingested.invariants.length, 2);
    assert.equal(ingested.warnings.length, 0);

    // Merged runtime Authorization header (options.headers overriding original) WAS sent at probe time...
    assert.ok(observedAuthHeaders.includes(`Bearer ${overrideSecret}`));

    // ...and NEITHER original nor override secret is persisted in invariants, sources, or SPEC.md!
    const contract = makeDefaultContract({ name: "curl-live", domain: "api", source: "curl" });
    contract.target.sources = ingested.sources;
    contract.invariants = ingested.invariants;
    assert.equal(validateContract(contract).ok, true);

    const specMd = buildSpecMarkdown(contract);
    assert.equal(JSON.stringify(contract).includes(runtimeSecret), false);
    assert.equal(JSON.stringify(contract).includes(overrideSecret), false);
    assert.equal(JSON.stringify(contract).includes("STRIP_ME_QUERY"), false);
    assert.equal(specMd.includes(runtimeSecret), false);
    assert.equal(specMd.includes(overrideSecret), false);
    assert.equal(specMd.includes("STRIP_ME_QUERY"), false);
    assert.equal(ingested.invariants[0].input.headers?.["X-Probe-Tag"], "v1");

    // Captured observed status, jsonSchema, and jsonSubset
    assert.equal(ingested.invariants[0].expected.status, 200);
    assert.equal(ingested.invariants[0].expected.jsonSchema?.type, "object");
    assert.deepEqual(ingested.invariants[0].expected.jsonSubset, {
      ok: true,
      count: 2,
      items: [{ id: 1, name: "Widget" }]
    });
    assert.equal(ingested.invariants[1].expected.status, 201);
    assert.deepEqual(ingested.invariants[1].expected.jsonSubset, { id: 42, name: "Gadget" });

    // Round-trip verifyContract against matching server -> PASS
    const passReport = await verifyContract(contract, {
      target: goodServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(passReport.gate.status, "pass", JSON.stringify(passReport.results));
    assert.equal(passReport.passed, 2);
    assert.equal(passReport.total, 2);

    // Round-trip verifyContract against drifted server -> FAIL
    const failReport = await verifyContract(contract, {
      target: driftedServer.baseUrl,
      cwd: tmpDir,
      strict: true
    });
    assert.equal(failReport.gate.status, "fail");
    assert.ok(failReport.hard.failed >= 1);
  } finally {
    await stopServer(goodServer.server);
    await stopServer(driftedServer.server);
    fs.rmSync(tmpDir, RM_OPTS);
  }
});
