import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  buildHarFromRecorded,
  formatPrettyRecordProxy,
  normalizeRoutePrefixes,
  readContract,
  readHoldouts,
  startRecordingProxy,
  verifyContract,
  type RecordProxySummary
} from "../dist/index.js";
import { VibecodeError } from "../dist/core/errors.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

function makeTempWorkspace(prefix: string): { cwd: string; vaultDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cwd = path.join(root, "work");
  const vaultDir = path.join(root, "vault");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  return {
    cwd,
    vaultDir,
    cleanup: () => {
      if (prevVault === undefined) {
        delete process.env.VIBECODE_VAULT_DIR;
      } else {
        process.env.VIBECODE_VAULT_DIR = prevVault;
      }
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
          throw err;
        }
      }
    }
  };
}

interface CapturedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface UpstreamServerHandle {
  origin: string;
  baseUrl: string;
  requests: CapturedUpstreamRequest[];
  close: () => Promise<void>;
}

async function startTestUpstream(basePath = "/v1"): Promise<UpstreamServerHandle> {
  const requests: CapturedUpstreamRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const rawUrl = req.url ?? "/";
      requests.push({
        method: (req.method ?? "GET").toUpperCase(),
        url: rawUrl,
        headers: req.headers,
        body: bodyStr
      });

      const parsed = new URL(rawUrl, "http://127.0.0.1");
      const pathname = parsed.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && pathname === `${basePath}/users`) {
        res.setHeader("set-cookie", ["sid=secret-cookie-1; HttpOnly", "theme=dark; Path=/"]);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "x-trace-id": "trace-users-1"
        });
        res.end(
          JSON.stringify({
            ok: true,
            page: parsed.searchParams.get("page") ?? "1",
            users: [
              { id: 1, name: "Ada" },
              { id: 2, name: "Grace" }
            ]
          })
        );
        return;
      }

      if (method === "POST" && pathname === `${basePath}/users`) {
        let payload: Record<string, unknown> = {};
        try {
          payload = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
        } catch {
          payload = {};
        }
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ id: 3, created: true, name: payload.name ?? "Linus" }));
        return;
      }

      if (method === "PUT" && pathname === `${basePath}/users/1`) {
        let payload: Record<string, unknown> = {};
        try {
          payload = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
        } catch {
          payload = {};
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ id: 1, updated: true, role: payload.role ?? "admin" }));
        return;
      }

      if (method === "DELETE" && pathname === `${basePath}/users/1`) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ id: 1, deleted: true }));
        return;
      }

      if (method === "GET" && pathname === `${basePath}/compressed`) {
        const gz = zlib.gzipSync(
          Buffer.from(JSON.stringify({ compressed: true, codec: "gzip", count: 2 }), "utf8")
        );
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-encoding": "gzip",
          "content-length": String(gz.length)
        });
        res.end(gz);
        return;
      }

      if (method === "GET" && pathname === `${basePath}/health`) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "healthy" }));
        return;
      }

      if (method === "GET" && pathname === `${basePath}/assets/app.js`) {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
        res.end("console.log('static asset');");
        return;
      }

      if (method === "GET" && pathname === `${basePath}/assets/logo.png`) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        return;
      }

      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found", pathname }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    baseUrl: `${origin}${basePath}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
  };
}

function sendHttpRequest(
  urlStr: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
  text: string;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            text: rawBody.toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

test("recording proxy forwards GET/POST/PUT/DELETE, multi-value set-cookie, gzip, writes HAR + contract + SPEC.md + holdouts, and verifies 100% parity", async () => {
  const ws = makeTempWorkspace("vibecode-rec-full-");
  const upstream = await startTestUpstream("/v1");
  try {
    const proxy = await startRecordingProxy({
      upstream: `${upstream.baseUrl}?token=leak-upstream-token#frag`,
      port: 0,
      cwd: ws.cwd,
      name: "users-service",
      maxRequests: 5,
      redactHeaders: ["X-Custom-Secret"],
      vars: { RUNTIME_SECRET: "super-secret-var-value" }
    });

    assert.equal(proxy.upstream, upstream.baseUrl);
    assert.ok(proxy.port > 0);

    // 1. GET with auth header, custom redact header, sensitive query param, and multi-value set-cookie response
    const r1 = await sendHttpRequest(`${proxy.url}/users?page=2&token=secret-q-token`, {
      method: "GET",
      headers: {
        authorization: "Bearer top-secret-jwt-123",
        cookie: "session=raw-cookie-val",
        "x-api-key": "ak_live_999",
        "x-custom-secret": "custom-secret-val"
      }
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers["x-trace-id"], "trace-users-1");
    assert.deepEqual(r1.headers["set-cookie"], [
      "sid=secret-cookie-1; HttpOnly",
      "theme=dark; Path=/"
    ]);
    const r1Json = JSON.parse(r1.text) as { ok: boolean; page: string; users: unknown[] };
    assert.equal(r1Json.ok, true);
    assert.equal(r1Json.page, "2");
    assert.equal(r1Json.users.length, 2);

    // Confirm upstream received the real headers untouched
    assert.equal(upstream.requests[0]?.headers.authorization, "Bearer top-secret-jwt-123");
    assert.equal(upstream.requests[0]?.headers["x-custom-secret"], "custom-secret-val");
    assert.equal(upstream.requests[0]?.url, "/v1/users?page=2&token=secret-q-token");

    // 2. POST JSON
    const r2 = await sendHttpRequest(`${proxy.url}/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Margaret", note: "super-secret-var-value" })
    });
    assert.equal(r2.status, 201);
    assert.deepEqual(JSON.parse(r2.text), { id: 3, created: true, name: "Margaret" });

    // 3. PUT JSON
    const r3 = await sendHttpRequest(`${proxy.url}/users/1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "owner" })
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(JSON.parse(r3.text), { id: 1, updated: true, role: "owner" });

    // 4. DELETE JSON
    const r4 = await sendHttpRequest(`${proxy.url}/users/1`, { method: "DELETE" });
    assert.equal(r4.status, 200);
    assert.deepEqual(JSON.parse(r4.text), { id: 1, deleted: true });

    // 5. Gzipped response (server ignores accept-encoding: identity)
    const r5 = await sendHttpRequest(`${proxy.url}/compressed`, { method: "GET" });
    assert.equal(r5.status, 200);
    assert.equal(r5.headers["content-encoding"], "gzip");
    const r5Unzipped = JSON.parse(zlib.gunzipSync(r5.rawBody).toString("utf8")) as {
      compressed: boolean;
      codec: string;
      count: number;
    };
    assert.deepEqual(r5Unzipped, { compressed: true, codec: "gzip", count: 2 });

    // Wait for maxRequests auto-stop
    const summary: RecordProxySummary = await proxy.finished;
    assert.equal(summary.ok, true);
    assert.equal(summary.stoppedReason, "max_requests");
    assert.equal(summary.proxiedCount, 5);
    assert.equal(summary.recordedCount, 5);
    assert.equal(summary.harWritten, true);
    assert.ok(summary.uniqueRoutes >= 4);
    assert.ok(summary.invariantsCount >= 5);
    assert.ok(summary.holdoutsCount >= 1, "expected at least 1 vault holdout for 5 recorded endpoints");

    // Idempotent close() returns the exact same summary
    const closedAgain = await proxy.close();
    assert.deepEqual(closedAgain.stoppedReason, "max_requests");
    assert.equal(closedAgain.recordedCount, 5);

    // Check compressed response was decompressed in RecordedExchange
    const compressedEx = summary.exchanges.find((e) => e.pathname === "/v1/compressed");
    assert.ok(compressedEx, "expected /v1/compressed exchange");
    assert.equal(compressedEx.responseBodyEncoding, "utf8");
    assert.deepEqual(JSON.parse(compressedEx.responseBody), {
      compressed: true,
      codec: "gzip",
      count: 2
    });

    // Check RecordedExchange redaction
    const firstEx = summary.exchanges[0]!;
    assert.equal(firstEx.pathname, "/v1/users");
    assert.equal(firstEx.requestHeaders.authorization, "[REDACTED]");
    assert.equal(firstEx.requestHeaders.cookie, "[REDACTED]");
    assert.equal(firstEx.requestHeaders["x-api-key"], "[REDACTED]");
    assert.equal(firstEx.requestHeaders["x-custom-secret"], "[REDACTED]");
    assert.equal(firstEx.responseHeaders["set-cookie"], "[REDACTED]");
    assert.equal(firstEx.query.token, "[REDACTED]");
    assert.equal(firstEx.query.page, "2");

    // Verify W3C HAR 1.2 structure + stripped secrets + preserved base path /v1/...
    const harPath = path.join(ws.cwd, ".vibecode", "recorded.har");
    assert.equal(fs.existsSync(harPath), true);
    const harRaw = fs.readFileSync(harPath, "utf8");
    for (const secret of [
      "top-secret-jwt-123",
      "raw-cookie-val",
      "ak_live_999",
      "custom-secret-val",
      "secret-cookie-1",
      "secret-q-token",
      "leak-upstream-token",
      "super-secret-var-value"
    ]) {
      assert.equal(harRaw.includes(secret), false, `HAR leaked secret: ${secret}`);
    }

    const harDoc = JSON.parse(harRaw) as {
      log: {
        version: string;
        creator: { name: string; version: string };
        pages: Array<{ id: string; title: string }>;
        entries: Array<{
          request: {
            method: string;
            url: string;
            headers: Array<{ name: string; value: string }>;
            queryString: Array<{ name: string; value: string }>;
          };
          response: {
            status: number;
            headers: Array<{ name: string; value: string }>;
            content: { text: string };
          };
        }>;
      };
    };
    assert.equal(harDoc.log.version, "1.2");
    assert.equal(harDoc.log.creator.name, "vibecode-anything");
    assert.equal(harDoc.log.pages.length, 1);
    assert.equal(harDoc.log.entries.length, 5);
    assert.equal(harDoc.log.entries[0]?.request.url, `${upstream.origin}/v1/users?page=2`);
    assert.equal(
      harDoc.log.entries[0]?.request.headers.some((h) => h.value === "[REDACTED]"),
      false,
      "HAR must strip redacted request headers instead of emitting [REDACTED]"
    );
    assert.equal(
      harDoc.log.entries[0]?.response.headers.some((h) => h.name.toLowerCase() === "set-cookie"),
      false,
      "HAR must strip set-cookie response headers"
    );

    // Check auto-ingested contract.json, SPEC.md, and vault holdouts
    const contractPath = path.join(ws.cwd, ".vibecode", "contract.json");
    const specPath = path.join(ws.cwd, ".vibecode", "SPEC.md");
    assert.equal(fs.existsSync(contractPath), true);
    assert.equal(fs.existsSync(specPath), true);

    const contract = readContract(ws.cwd);
    assert.deepEqual(contract.target.domains, ["api"]);
    assert.equal(contract.invariants.length, summary.invariantsCount - summary.holdoutsCount);
    const holdouts = readHoldouts(ws.cwd);
    assert.equal(holdouts.length, summary.holdoutsCount);

    const contractRaw = fs.readFileSync(contractPath, "utf8");
    const specRaw = fs.readFileSync(specPath, "utf8");
    for (const secret of [
      "top-secret-jwt-123",
      "ak_live_999",
      "custom-secret-val",
      "secret-q-token",
      "super-secret-var-value"
    ]) {
      assert.equal(contractRaw.includes(secret), false, `contract.json leaked secret: ${secret}`);
      assert.equal(specRaw.includes(secret), false, `SPEC.md leaked secret: ${secret}`);
    }

    // Check formatPrettyRecordProxy output (plain + color)
    const prettyPlain = formatPrettyRecordProxy(summary, { color: false });
    assert.equal(ANSI_RE.test(prettyPlain), false);
    assert.match(prettyPlain, /\[RECORD PROXY\] OK \(max_requests\)/);
    assert.match(prettyPlain, /5 recorded \(5 proxied\)/);
    assert.match(prettyPlain, /Captured Routes:/);
    assert.match(prettyPlain, /\/v1\/users/);
    assert.match(prettyPlain, /Contract:/);
    assert.match(prettyPlain, /SPEC\.md:/);

    const prettyColor = formatPrettyRecordProxy(summary, { color: true });
    assert.equal(ANSI_RE.test(prettyColor), true);

    // Roundtrip verifyContract against live upstream server at 100% parity
    const report = await verifyContract(contract, {
      target: upstream.origin,
      cwd: ws.cwd,
      strict: true
    });
    assert.equal(report.gate.passed, true, `Expected 100% verify parity, got: ${JSON.stringify(report.results)}`);
    assert.equal(report.hard.parity, 1);
    assert.equal(report.hard.passed, summary.invariantsCount);
  } finally {
    await upstream.close();
    ws.cleanup();
  }
});

test("route prefix filtering (including trailing-slash normalization) proxies all requests while recording only matching routes", async () => {
  const ws = makeTempWorkspace("vibecode-rec-route-");
  const upstream = await startTestUpstream("");
  try {
    assert.deepEqual(normalizeRoutePrefixes(["api/", "/api/", "/v1/users/"]), ["/api", "/v1/users"]);
    assert.deepEqual(normalizeRoutePrefixes(["/"]), ["/"]);
    assert.throws(() => normalizeRoutePrefixes(["/bad?x=1"]), VibecodeError);
    assert.throws(() => normalizeRoutePrefixes(["/bad#frag"]), VibecodeError);
    assert.throws(() => normalizeRoutePrefixes(["/bad\\path"]), VibecodeError);

    const proxy = await startRecordingProxy({
      upstream: upstream.origin,
      port: 0,
      cwd: ws.cwd,
      routePrefixes: ["users/"],
      maxRequests: 1
    });

    // Unmatched route still proxies cleanly and does not trigger maxRequests
    const unmatched = await sendHttpRequest(`${proxy.url}/health`);
    assert.equal(unmatched.status, 200);
    assert.deepEqual(JSON.parse(unmatched.text), { status: "healthy" });
    assert.equal(proxy.getProxiedCount(), 1);
    assert.equal(proxy.getExchanges().length, 0);

    // Matched route records and triggers max_requests = 1
    const matched = await sendHttpRequest(`${proxy.url}/users?page=3`);
    assert.equal(matched.status, 200);
    const summary = await proxy.finished;
    assert.equal(summary.stoppedReason, "max_requests");
    assert.equal(summary.proxiedCount, 2);
    assert.equal(summary.recordedCount, 1);
    assert.equal(summary.exchanges[0]?.pathname, "/users");
  } finally {
    await upstream.close();
    ws.cleanup();
  }
});

test("maxMinutes auto-stop, idempotent close(), --no-spec, --dry-run, and --strict 0-requests / static-asset-only behavior", async () => {
  const ws = makeTempWorkspace("vibecode-rec-modes-");
  const upstream = await startTestUpstream("/v1");
  try {
    // 1. --dry-run binds no socket and writes no files
    const dryHandle = await startRecordingProxy({
      upstream: upstream.baseUrl,
      port: 0,
      cwd: ws.cwd,
      dryRun: true
    });
    const drySummary = await dryHandle.finished;
    assert.equal(drySummary.ok, true);
    assert.equal(drySummary.dryRun, true);
    assert.equal(drySummary.stoppedReason, "dry_run");
    assert.equal(drySummary.harWritten, false);
    assert.equal(fs.existsSync(path.join(ws.cwd, ".vibecode")), false);
    assert.deepEqual(await dryHandle.close(), drySummary);

    // 2. --strict with 0 requests (via maxMinutes auto-stop) returns ok: false and writes no contract
    const maxMinProxy = await startRecordingProxy({
      upstream: upstream.baseUrl,
      port: 0,
      cwd: ws.cwd,
      maxMinutes: 0.0005, // ~30ms
      strict: true
    });
    const minSummary = await maxMinProxy.finished;
    assert.equal(minSummary.stoppedReason, "max_minutes");
    assert.equal(minSummary.recordedCount, 0);
    assert.equal(minSummary.ok, false);
    assert.equal(minSummary.harWritten, true);
    assert.equal(fs.existsSync(path.join(ws.cwd, ".vibecode", "contract.json")), false);

    // 3. Static-asset-only capture under --strict produces ADAPTER_DEGRADED + ok: false and no dummy contract
    const staticProxy = await startRecordingProxy({
      upstream: upstream.baseUrl,
      port: 0,
      cwd: ws.cwd,
      strict: true
    });
    const jsRes = await sendHttpRequest(`${staticProxy.url}/assets/app.js`);
    assert.equal(jsRes.status, 200);
    const pngRes = await sendHttpRequest(`${staticProxy.url}/assets/logo.png`);
    assert.equal(pngRes.status, 200);
    const [staticSummary, staticSummaryAgain] = await Promise.all([
      staticProxy.close("closed"),
      staticProxy.close("signal")
    ]);
    assert.equal(staticSummary.stoppedReason, "closed");
    assert.equal(staticSummaryAgain.stoppedReason, "closed");
    assert.equal(staticSummary.recordedCount, 2);
    assert.equal(staticSummary.invariantsCount, 0);
    assert.equal(staticSummary.ok, false);
    assert.ok(
      staticSummary.warnings.some((w) => w.includes("ADAPTER_DEGRADED")),
      `Expected ADAPTER_DEGRADED warning, got: ${JSON.stringify(staticSummary.warnings)}`
    );
    assert.equal(fs.existsSync(path.join(ws.cwd, ".vibecode", "contract.json")), false);

    // 4. --no-spec writes contract.json without writing SPEC.md
    const noSpecProxy = await startRecordingProxy({
      upstream: upstream.baseUrl,
      port: 0,
      cwd: ws.cwd,
      noSpec: true,
      maxRequests: 1
    });
    const okRes = await sendHttpRequest(`${noSpecProxy.url}/health`);
    assert.equal(okRes.status, 200);
    const noSpecSummary = await noSpecProxy.finished;
    assert.equal(noSpecSummary.ok, true);
    assert.equal(noSpecSummary.invariantsCount, 1);
    assert.equal(noSpecSummary.specPath, undefined);
    assert.equal(fs.existsSync(path.join(ws.cwd, ".vibecode", "contract.json")), true);
    assert.equal(fs.existsSync(path.join(ws.cwd, ".vibecode", "SPEC.md")), false);

    // 5. buildHarFromRecorded standalone helper preserves base path and omits redacted headers
    const standaloneHar = buildHarFromRecorded(noSpecSummary.exchanges, {
      upstream: upstream.baseUrl,
      title: "standalone-har",
      pretty: true
    });
    assert.equal(standaloneHar.entryCount, 1);
    assert.match(standaloneHar.content, /"version": "1\.2"/);
    assert.match(standaloneHar.content, /\/v1\/health/);
  } finally {
    await upstream.close();
    ws.cleanup();
  }
});
