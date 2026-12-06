import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderJunitXml, renderSarifReport } from "../dist/core/ci-formats.js";
import { loadProjectConfig } from "../dist/core/config.js";
import { VibecodeError } from "../dist/core/errors.js";
import { buildHtmlReport, escapeHtml, writeHtmlReport } from "../dist/core/html-report.js";
import { safeFetchBounded, safeFetchResponse } from "../dist/core/http-client.js";
import {
  createPinnedDnsLookup,
  isBlockedMetadataHostname,
  isBlockedMetadataOrLinkLocalIp,
  isLoopbackIp,
  validateHttpUrlNoSsrf
} from "../dist/core/net-security.js";
import {
  buildHarFromRecorded,
  resolveSafeRecordOutPath,
  startRecordingProxy,
  type RecordedExchange
} from "../dist/core/record-proxy.js";
import { validateServeCommand } from "../dist/core/serve.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { redactSensitiveText } from "../dist/core/security.js";
import {
  readContract,
  readHoldouts,
  readLastReport,
  readRawContract,
  writeContract,
  writeLastReport,
  writeTextFileAtomically
} from "../dist/core/store.js";
import type { ContractV02, Invariant, InvariantType, OracleContext, ParityReport } from "../dist/core/types.js";
import { startWatch } from "../dist/core/watch.js";
import { createMcpServer } from "../dist/mcp/server.js";
import { verifyInvariant as verifyStreamInvariant } from "../dist/oracles/stream.js";
import { verifyInvariant as verifyUiStatesInvariant } from "../dist/oracles/ui-states.js";
import { verifyInvariant as verifyWebInvariant } from "../dist/oracles/web.js";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // ignore transient Windows cleanup lock
    }
  }
}

async function withVaultEnv<T>(vaultDir: string, fn: () => Promise<T> | T): Promise<T> {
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

function tryCreateFileSymlink(targetPath: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(targetPath, linkPath, "file");
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      return false;
    }
    throw err;
  }
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

async function startHttpServer(
  handler: http.RequestListener
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      })
  };
}

function runCli(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`CLI timed out (${args.join(" ")}): stderr=${stderr}`));
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

function makeInvariant(
  partial: Partial<Invariant> & { id: string; domain: Invariant["domain"]; type: InvariantType }
): Invariant {
  return {
    severity: "hard",
    description: partial.id,
    tags: [],
    input: {},
    expected: {},
    tolerance: {},
    ...partial
  };
}

function makeMinimalContract(invariants: Invariant[] = []): ContractV02 {
  const base = makeDefaultContract({
    name: "redteam-target",
    domain: "cli",
    source: "redteam"
  });
  return {
    ...base,
    invariants
  };
}

function makeMinimalReport(results: ParityReport["results"] = []): ParityReport {
  return {
    schemaVersion: "0.2.0",
    timestamp: "2026-12-06T08:00:00.000Z",
    passed: results.filter((r) => r.status === "pass").length,
    total: results.length,
    parity: 1,
    compositeScore: 1,
    hard: { passed: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, parity: 1 },
    soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1, parity: 1 },
    gate: { passed: results.every((r) => r.status === "pass"), status: "pass", exitCode: 0, reasons: [] },
    nextAction: "none",
    results
  };
}

function makeOracleCtx(target: string, cwd: string): OracleContext {
  const contract = makeMinimalContract();
  return {
    target,
    cwd,
    contract,
    artifactsDir: path.join(cwd, ".vibecode", "artifacts"),
    cacheDir: path.join(cwd, ".vibecode", "cache"),
    strict: true,
    revealHoldouts: false
  };
}

// ============================================================================
// 1. Redirect-Follow & IP/NAT64/Octal/Decimal SSRF
// ============================================================================

test("redteam 1a: net-security IPv6 zone IDs, NAT64, IPv4-mapped, and non-canonical IPv4 checks", () => {
  assert.equal(isLoopbackIp("[::1%eth0]"), false);
  assert.equal(isLoopbackIp("::1%lo0"), false);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isLoopbackIp("127.0.0.1"), true);
  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);

  assert.equal(isBlockedMetadataOrLinkLocalIp("[fe80::1%eth0]"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("fe80::1%eth0"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("[64:ff9b::169.254.169.254]"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("[64:ff9b:1::a9fe:a9fe]"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("[::ffff:169.254.169.254]"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("[::ffff:0:169.254.169.254]"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("[fd00:ec2::254]"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("169.254.169.254"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("100.100.100.200"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("2852039166"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("0251.0376.0251.0376"), true);
  assert.equal(isBlockedMetadataOrLinkLocalIp("0xa9fea9fe"), true);

  assert.equal(isBlockedMetadataHostname("metadata.google.internal"), true);
  assert.equal(isBlockedMetadataHostname("sub.metadata.google.internal"), true);
  assert.equal(isBlockedMetadataHostname("metadata"), true);
  assert.equal(isBlockedMetadataHostname("instance-data"), true);

  const directBlocked = [
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/",
    "http://[64:ff9b::169.254.169.254]/",
    "http://[fe80::1]/",
    "http://metadata.google.internal/",
    "http://2852039166/",
    "http://0251.0376.0251.0376/",
    "http://[fd00:ec2::254]/"
  ];
  for (const url of directBlocked) {
    assert.throws(
      () => validateHttpUrlNoSsrf(url),
      (err: unknown) => err instanceof VibecodeError,
      `validateHttpUrlNoSsrf must reject ${url}`
    );
  }
});

test("redteam 1b: 301/302/303/307/308 redirects to metadata/NAT64/octal/decimal SSRF reject cleanly before hop", async () => {
  const redirectLocations = [
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/",
    "http://[64:ff9b::169.254.169.254]/",
    "http://[fe80::1%eth0]/",
    "http://[fe80::1%25eth0]/",
    "http://metadata.google.internal/",
    "http://2852039166/",
    "http://0251.0376.0251.0376/"
  ];
  const statuses = [301, 302, 303, 307, 308];

  let nextLocation = redirectLocations[0];
  let nextStatus = 302;
  const srv = await startHttpServer((_req, res) => {
    res.writeHead(nextStatus, { Location: nextLocation });
    res.end("redirecting");
  });

  try {
    for (const status of statuses) {
      nextStatus = status;
      for (const loc of redirectLocations) {
        nextLocation = loc;
        for (const allowCrossOrigin of [false, true]) {
          await assert.rejects(
            () => safeFetchBounded(`${srv.url}/redir`, { allowCrossOrigin, timeoutMs: 2000 }),
            (err: unknown) => err instanceof VibecodeError,
            `safeFetchBounded must reject ${status} -> ${loc} (allowCrossOrigin=${allowCrossOrigin})`
          );
          await assert.rejects(
            () => safeFetchResponse(`${srv.url}/redir`, { allowCrossOrigin, timeoutMs: 2000 }),
            (err: unknown) => err instanceof VibecodeError,
            `safeFetchResponse must reject ${status} -> ${loc} (allowCrossOrigin=${allowCrossOrigin})`
          );
        }
      }
    }

    // Also verify oracles/web.ts rejects redirect-to-metadata without mocked deps.fetchRoute
    await withTempDir("vc-c3-web-ssrf-", async (dir) => {
      nextStatus = 302;
      nextLocation = "http://169.254.169.254/latest/meta-data/";
      const inv = makeInvariant({
        id: "web-redir-ssrf",
        domain: "web",
        type: "web_route",
        severity: "hard",
        input: { path: "/redir" },
        expected: { status: 200 }
      });
      const outcome = await verifyWebInvariant(inv, makeOracleCtx(srv.url, dir));
      assert.equal(outcome.status, "fail");
      assert.ok((outcome.failures ?? []).some((f) => /request failed|redirect|different origin|metadata/i.test(f)));
    });
  } finally {
    await srv.close();
  }
});

test("redteam 1c: cross-origin redirect policy, sensitive header stripping, and 303/302 POST->GET downgrade", async () => {
  let targetHits = 0;
  let capturedHeaders: http.IncomingHttpHeaders = {};
  let capturedMethod = "";
  let capturedBody = "";

  const originB = await startHttpServer((req, res) => {
    targetHits += 1;
    capturedHeaders = req.headers;
    capturedMethod = req.method ?? "";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      capturedBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  let sameOriginLandingMethod = "";
  let sameOriginLandingHeaders: http.IncomingHttpHeaders = {};
  let sameOriginLandingBody = "";

  const originA = await startHttpServer((req, res) => {
    if (req.url === "/to-b-302") {
      res.writeHead(302, { Location: `${originB.url}/landing` });
      res.end();
      return;
    }
    if (req.url === "/same-303") {
      res.writeHead(303, { Location: "/same-landing" });
      res.end();
      return;
    }
    if (req.url === "/same-302") {
      res.writeHead(302, { Location: "/same-landing" });
      res.end();
      return;
    }
    if (req.url === "/same-landing") {
      sameOriginLandingMethod = req.method ?? "";
      sameOriginLandingHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        sameOriginLandingBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("landed");
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // 1. Cross-origin rejected by default (allowCrossOrigin: false) without touching originB
    await assert.rejects(
      () => safeFetchBounded(`${originA.url}/to-b-302`, { timeoutMs: 2000 }),
      (err: unknown) => err instanceof VibecodeError
    );
    assert.equal(targetHits, 0, "originB must NOT be contacted when allowCrossOrigin is false");

    // 2. Cross-origin with allowCrossOrigin: true strips sensitive headers
    const crossRes = await safeFetchBounded(`${originA.url}/to-b-302`, {
      allowCrossOrigin: true,
      headers: {
        Authorization: "Bearer supersecret",
        Cookie: "session=secret",
        "Proxy-Authorization": "Basic abc",
        "X-Api-Key": "key_secret",
        "X-Custom": "keep-me"
      },
      timeoutMs: 2000
    });
    assert.equal(crossRes.status, 200);
    assert.equal(targetHits, 1);
    assert.equal(capturedHeaders["authorization"], undefined);
    assert.equal(capturedHeaders["cookie"], undefined);
    assert.equal(capturedHeaders["proxy-authorization"], undefined);
    assert.equal(capturedHeaders["x-api-key"], undefined);
    assert.equal(capturedHeaders["x-custom"], "keep-me");
    assert.equal(capturedMethod, "GET");
    assert.equal(capturedBody, "");

    // 3. 303 and POST -> 302 downgrade to GET and drop body + content-type
    for (const endpoint of ["/same-303", "/same-302"]) {
      sameOriginLandingMethod = "";
      sameOriginLandingHeaders = {};
      sameOriginLandingBody = "not-empty";
      const res = await safeFetchBounded(`${originA.url}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Trace": "1" },
        body: JSON.stringify({ secret: "payload" }),
        timeoutMs: 2000
      });
      assert.equal(res.status, 200);
      assert.equal(sameOriginLandingMethod, "GET", `${endpoint} must downgrade POST to GET`);
      assert.equal(sameOriginLandingHeaders["content-type"], undefined, `${endpoint} must drop content-type`);
      assert.equal(sameOriginLandingHeaders["content-length"], undefined, `${endpoint} must drop content-length`);
      assert.equal(sameOriginLandingHeaders["x-trace"], "1");
      assert.equal(sameOriginLandingBody, "", `${endpoint} must drop request body`);
    }
  } finally {
    await originA.close();
    await originB.close();
  }
});

// ============================================================================
// 2. WebSocket SSRF & Pinned DNS Lookup
// ============================================================================

test("redteam 2: ws_protocol blocks metadata/link-local SSRF without hanging and createPinnedDnsLookup blocks metadata IPs", async () => {
  await withTempDir("vc-c3-ws-ssrf-", async (dir) => {
    const wsTargets = [
      "ws://169.254.169.254/ws",
      "ws://metadata.google.internal/ws",
      "ws://[fe80::1]/ws",
      "ws://[64:ff9b::169.254.169.254]/ws",
      "ws://2852039166/ws"
    ];

    for (const wsUrl of wsTargets) {
      const t0 = Date.now();
      const inv = makeInvariant({
        id: "ws-ssrf",
        domain: "api",
        type: "ws_protocol",
        severity: "hard",
        input: { timeoutMs: 2000, steps: [{ action: "send", text: "hi" }] },
        expected: {}
      });
      const outcome = await verifyStreamInvariant(inv, makeOracleCtx(wsUrl, dir));
      const elapsed = Date.now() - t0;
      assert.equal(outcome.status, "fail", `ws_protocol must fail for ${wsUrl}`);
      assert.ok(elapsed < 1500, `ws_protocol SSRF rejection took too long (${elapsed}ms) for ${wsUrl}`);
    }
  });

  // Verify pinned DNS lookup directly rejects metadata & link-local IPs
  const blockMetaLookup = createPinnedDnsLookup({ mode: "block-metadata" });
  for (const blockedHost of ["169.254.169.254", "fe80::1", "64:ff9b::169.254.169.254", "::ffff:169.254.169.254"]) {
    await new Promise<void>((resolve) => {
      blockMetaLookup(blockedHost, {}, (err) => {
        assert.ok(err, `createPinnedDnsLookup(block-metadata) must reject ${blockedHost}`);
        assert.equal((err as NodeJS.ErrnoException).code, "ERR_SSRF_BLOCKED");
        resolve();
      });
    });
  }

  const loopbackLookup = createPinnedDnsLookup({ mode: "loopback-only" });
  await new Promise<void>((resolve) => {
    loopbackLookup("10.0.0.1", {}, (err) => {
      assert.ok(err);
      assert.equal((err as NodeJS.ErrnoException).code, "ERR_SSRF_BLOCKED");
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    loopbackLookup("127.0.0.1", {}, (err, address) => {
      if (err) {
        reject(err);
        return;
      }
      assert.equal(address, "127.0.0.1");
      resolve();
    });
  });
});

// ============================================================================
// 3. Unbounded HTTP Body OOM Protection
// ============================================================================

test("redteam 3: streaming > maxBodyBytes rejects on throw and truncates cleanly on truncate (http-client & ui-states)", async () => {
  const srv = await startHttpServer((req, res) => {
    if (req.url === "/16k") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      const chunk = Buffer.alloc(1024, 0x41);
      for (let i = 0; i < 16; i++) {
        res.write(chunk);
      }
      res.end();
      return;
    }
    if (req.url === "/huge-html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.write('<!doctype html><html><body><button id="ok">Save</button><div id="pad">');
      const pad = "x".repeat(64 * 1024);
      for (let i = 0; i < 12; i++) {
        res.write(pad);
      }
      res.end("</div></body></html>");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await assert.rejects(
      () => safeFetchBounded(`${srv.url}/16k`, { maxBodyBytes: 1024, onOverflow: "throw", timeoutMs: 3000 }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const truncatedRes = await safeFetchBounded(`${srv.url}/16k`, {
      maxBodyBytes: 1024,
      onOverflow: "truncate",
      timeoutMs: 3000
    });
    assert.equal(truncatedRes.truncated, true);
    assert.ok(truncatedRes.text.length <= 1024, `expected truncated text.length <= 1024, got ${truncatedRes.text.length}`);
    assert.ok(Buffer.byteLength(truncatedRes.text, "utf8") <= 1024);

    // ui-states.ts truncates > 512 KiB HTML cleanly and still evaluates early DOM elements
    await withTempDir("vc-c3-uistates-oom-", async (dir) => {
      const inv = makeInvariant({
        id: "ui-states-oom",
        domain: "web",
        type: "web_ui_states",
        severity: "hard",
        input: {
          path: "/huge-html",
          backend: "static",
          checks: [{ kind: "empty_state", id: "has-btn", selector: "#ok", expectTextContains: "Save" }]
        },
        expected: {}
      });
      const outcome = await verifyUiStatesInvariant(inv, makeOracleCtx(srv.url, dir));
      assert.equal(outcome.status, "pass");
    });
  } finally {
    await srv.close();
  }
});

// ============================================================================
// 4. Symlink / TOCTOU / Path Containment
// ============================================================================

test("redteam 4a: store & config reject symlinked state files and junction directory vault escapes", async () => {
  await withTempDir("vc-c3-symlink-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    const ws = path.join(dir, "workspace");
    const externalDir = path.join(dir, "external");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(path.join(ws, ".vibecode"), { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    await withVaultEnv(vaultDir, () => {
      // Directory junction escaping .vibecode into vaultDir
      const junctionWs = path.join(dir, "ws-junction");
      fs.mkdirSync(junctionWs, { recursive: true });
      const junctionVibecode = path.join(junctionWs, ".vibecode");
      const targetConfigInVault = path.join(vaultDir, "config.json");
      fs.writeFileSync(targetConfigInVault, JSON.stringify({ domain: "cli" }), "utf8");
      fs.symlinkSync(vaultDir, junctionVibecode, "junction");

      assert.throws(
        () => loadProjectConfig(junctionWs),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      assert.throws(
        () => writeTextFileAtomically(path.join(junctionVibecode, "contract.json"), "{}"),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );

      // writeContract with holdouts writes into VIBECODE_VAULT_DIR (allowVaultTarget: true)
      const contractWithHoldout = makeMinimalContract([
        makeInvariant({
          id: "holdout-1",
          domain: "cli",
          type: "command",
          severity: "hard",
          holdout: true,
          input: { args: ["--version"] },
          expected: { exitCode: 0 }
        })
      ]);
      const contractOut = writeContract(contractWithHoldout, ws, { force: true });
      assert.equal(fs.existsSync(contractOut), true);
      const loadedHoldouts = readHoldouts(ws);
      assert.equal(loadedHoldouts.length, 1);
      assert.equal(loadedHoldouts[0]?.id, "holdout-1");

      // File symlinks (skip only that sub-check if unprivileged Windows refuses file symlinks with EPERM)
      const extFile = path.join(externalDir, "secret.json");
      fs.writeFileSync(extFile, JSON.stringify(makeMinimalContract()), "utf8");
      const symContract = path.join(ws, ".vibecode", "sym-contract.json");
      if (tryCreateFileSymlink(extFile, symContract)) {
        assert.throws(
          () => writeTextFileAtomically(symContract, "{}"),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );

        const symWs = path.join(dir, "ws-filesym");
        fs.mkdirSync(path.join(symWs, ".vibecode"), { recursive: true });
        fs.symlinkSync(extFile, path.join(symWs, ".vibecode", "contract.json"), "file");
        fs.symlinkSync(extFile, path.join(symWs, ".vibecode", "last-report.json"), "file");
        fs.symlinkSync(extFile, path.join(symWs, ".vibecode", "config.json"), "file");
        fs.symlinkSync(extFile, path.join(symWs, ".vibecode", "holdouts.json"), "file");

        assert.throws(
          () => readContract(symWs),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );
        assert.throws(
          () => readRawContract(symWs),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );
        assert.throws(
          () => readLastReport(symWs),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );
        assert.throws(
          () => readHoldouts(symWs),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
        );
        assert.throws(
          () => loadProjectConfig(symWs),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
      }
    });
  });
});

test("redteam 4b: html-report readPngDataUri rejects vault/symlink/traversal PNGs and allows os.tmpdir() candidatePath", async () => {
  await withTempDir("vc-c3-html-png-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    const ws = path.join(dir, "workspace");
    const outsideDir = path.join(dir, "outside");
    const tmpCandDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-c3-candpng-"));
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(path.join(ws, ".vibecode", "artifacts"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    try {
      const vaultPng = path.join(vaultDir, "secret.png");
      fs.writeFileSync(vaultPng, VALID_1X1_PNG);
      const outsidePng = path.join(outsideDir, "outside.png");
      fs.writeFileSync(outsidePng, VALID_1X1_PNG);
      const tmpCandPng = path.join(tmpCandDir, "candidate.png");
      fs.writeFileSync(tmpCandPng, VALID_1X1_PNG);

      // Junction inside workspace pointing to vaultDir
      const junctionArtifacts = path.join(ws, ".vibecode", "artifacts", "vault-link");
      fs.symlinkSync(vaultDir, junctionArtifacts, "junction");

      await withVaultEnv(vaultDir, () => {
        const contract = makeMinimalContract([
          makeInvariant({ id: "vis-vault", domain: "image", type: "image_perceptual", severity: "soft" }),
          makeInvariant({ id: "vis-junc", domain: "image", type: "image_perceptual", severity: "soft" }),
          makeInvariant({ id: "vis-trav", domain: "image", type: "image_perceptual", severity: "soft" }),
          makeInvariant({ id: "vis-tmp", domain: "image", type: "image_perceptual", severity: "soft" })
        ]);
        const report = makeMinimalReport([
          {
            id: "vis-vault",
            type: "image_perceptual",
            severity: "soft",
            status: "pass",
            score: 1,
            durationMs: 1,
            failures: [],
            metrics: { candidatePath: vaultPng }
          },
          {
            id: "vis-junc",
            type: "image_perceptual",
            severity: "soft",
            status: "pass",
            score: 1,
            durationMs: 1,
            failures: [],
            metrics: { candidatePath: path.join(".vibecode", "artifacts", "vault-link", "secret.png") }
          },
          {
            id: "vis-trav",
            type: "image_perceptual",
            severity: "soft",
            status: "pass",
            score: 1,
            durationMs: 1,
            failures: [],
            metrics: { candidatePath: path.join("..", "outside", "outside.png") }
          },
          {
            id: "vis-tmp",
            type: "image_perceptual",
            severity: "soft",
            status: "pass",
            score: 1,
            durationMs: 1,
            failures: [],
            metrics: { candidatePath: tmpCandPng }
          }
        ]);

        const html = buildHtmlReport({ contract, report, workspaceDir: ws });
        const expectedDataUri = `data:image/png;base64,${VALID_1X1_PNG.toString("base64")}`;
        const matches = html.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/g) ?? [];
        // ONLY vis-tmp should embed the PNG!
        assert.equal(matches.length, 1, `Expected only 1 embedded PNG (os.tmpdir candidatePath), got ${matches.length}`);
        assert.equal(matches[0], expectedDataUri);

        // Optional file-symlink check if OS permits
        const fileSymlinkPng = path.join(ws, ".vibecode", "artifacts", "sym.png");
        if (tryCreateFileSymlink(outsidePng, fileSymlinkPng)) {
          const symContract = makeMinimalContract([
            makeInvariant({ id: "vis-sym", domain: "image", type: "image_perceptual", severity: "soft" })
          ]);
          const symReport = makeMinimalReport([
            {
              id: "vis-sym",
              type: "image_perceptual",
              severity: "soft",
              status: "pass",
              score: 1,
              durationMs: 1,
              failures: [],
              metrics: { candidatePath: path.join(".vibecode", "artifacts", "sym.png") }
            }
          ]);
          const symHtml = buildHtmlReport({ contract: symContract, report: symReport, workspaceDir: ws });
          assert.equal(symHtml.includes("data:image/png;base64,"), false);
        }
      });
    } finally {
      fs.rmSync(tmpCandDir, { recursive: true, force: true });
    }
  });
});

test("redteam 4c: CLI report --out refuses to overwrite protected .vibecode state files & record-proxy rejects regular-file ancestor", async () => {
  await withTempDir("vc-c3-report-out-", async (dir) => {
    const contract = makeMinimalContract();
    writeContract(contract, dir, { force: true });
    const report = makeMinimalReport();
    writeLastReport(report, dir);
    const configPath = path.join(dir, ".vibecode", "config.json");
    fs.writeFileSync(configPath, '{"domain":"cli"}\n', "utf8");
    const specPath = path.join(dir, ".vibecode", "SPEC.md");
    fs.writeFileSync(specPath, "# Protected Spec\n", "utf8");

    const contractBefore = fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8");
    const lastReportBefore = fs.readFileSync(path.join(dir, ".vibecode", "last-report.json"), "utf8");

    const protectedTargets = [
      ".vibecode/contract.json",
      ".vibecode/holdouts.json",
      ".vibecode/config.json",
      ".vibecode/last-report.json",
      ".vibecode/SPEC.md"
    ];

    for (const outTarget of protectedTargets) {
      for (const flag of ["--out", "--markdown", "--sarif", "--junit", "--badge"]) {
        const res = await runCli(["report", flag, outTarget], { cwd: dir });
        assert.equal(res.exitCode, 2, `Expected exitCode 2 for report ${flag} ${outTarget}, stderr=${res.stderr}`);
      }
    }

    assert.equal(fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8"), contractBefore);
    assert.equal(fs.readFileSync(path.join(dir, ".vibecode", "last-report.json"), "utf8"), lastReportBefore);
    assert.equal(fs.readFileSync(configPath, "utf8"), '{"domain":"cli"}\n');
    assert.equal(fs.readFileSync(specPath, "utf8"), "# Protected Spec\n");

    // record-proxy resolveSafeRecordOutPath with regular file as ancestor segment
    const fileAsDir = path.join(dir, "not-a-dir");
    fs.writeFileSync(fileAsDir, "regular file", "utf8");
    assert.throws(
      () => resolveSafeRecordOutPath(path.join("not-a-dir", "nested", "trace.har"), dir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  });
});

// ============================================================================
// 5. Prototype Pollution & Header/CLI/Config/MCP Injection
// ============================================================================

test("redteam 5a: CLI rejects --env __proto__=1, --header __proto__, CRLF headers, and --__proto__ without pollution", async () => {
  await withTempDir("vc-c3-cli-proto-", async (dir) => {
    const cases: string[][] = [
      ["verify", "--target", "node -e 1", "--env", "__proto__=1"],
      ["verify", "--target", "node -e 1", "--header", "__proto__: x"],
      ["verify", "--target", "node -e 1", "--header", "X-Bad: a\r\nb"],
      ["verify", "--target", "node -e 1", "--header", "X-Bad: a\nb"]
    ];
    for (const args of cases) {
      const res = await runCli(args, { cwd: dir });
      assert.equal(res.exitCode, 2, `Expected exitCode 2 for CLI args ${JSON.stringify(args)}, got ${res.exitCode}, stderr=${res.stderr}`);
    }

    // --__proto__=polluted must not crash or pollute
    const protoArgRes = await runCli(["--version", "--__proto__=polluted"], { cwd: dir });
    assert.equal(protoArgRes.exitCode, 0);
    assertObjectPrototypeClean("CLI --__proto__");
  });
});

test("redteam 5b: config.ts rejects __proto__/constructor in probes and control chars without pollution", async () => {
  await withTempDir("vc-c3-cfg-proto-", async (dir) => {
    const cfgDir = path.join(dir, ".vibecode");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "config.json");

    const badConfigs = [
      '{"probes":[{"args":["--help"],"__proto__":{"polluted":true}}]}',
      '{"probes":[{"args":["--help"],"constructor":{"prototype":{"polluted":true}}}]}',
      '{"probes":[{"args":["--help"],"env":{"__proto__":"1"}}]}',
      '{"probes":[{"args":["--help"],"env":{"BAD\\u0007":"1"}}]}',
      '{"headers":{"X-Bad":"a\\r\\nb"}}',
      '{"env":{"BAD":"val\\u0000"}}',
      '{"domain":"cli\\u0000"}',
      '{"device":"emu\\u001b[31m"}',
      '{"baseUrl":"http://127.0.0.1:8080\\n"}'
    ];

    for (const rawJson of badConfigs) {
      fs.writeFileSync(cfgPath, rawJson, "utf8");
      assert.throws(
        () => loadProjectConfig(dir),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for ${rawJson}`
      );
      assertObjectPrototypeClean(`loadProjectConfig ${rawJson}`);
    }
  });
});

test("redteam 5c: mcp/server.ts rejects __proto__ in prompts/get & tools/call and blocks SSRF target in vibecode_verify", async () => {
  await withTempDir("vc-c3-mcp-sec-", async (dir) => {
    writeContract(
      makeMinimalContract([
        makeInvariant({
          id: "api-health",
          domain: "api",
          type: "http",
          severity: "hard",
          input: { method: "GET", path: "/health" },
          expected: { status: 200 }
        })
      ]),
      dir,
      { force: true }
    );
    const server = createMcpServer({ cwd: dir });

    // 1. prompts/get with __proto__ in arguments
    const promptMsg = JSON.parse(
      '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"vibecode_loop","arguments":{"__proto__":{"polluted":true}}}}'
    ) as Record<string, unknown>;
    const promptResp = (await server.handleMessage(promptMsg)) as { error?: { code: number; message: string } };
    assert.ok(promptResp.error, "prompts/get with __proto__ arguments must return JSON-RPC error");
    assertObjectPrototypeClean("MCP prompts/get");

    // 2. tools/call with __proto__ in vibecode_verify and vibecode_diagnose arguments
    for (const toolName of ["vibecode_verify", "vibecode_diagnose"]) {
      const toolMsg = JSON.parse(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: toolName, arguments: {} }
        }).replace('"arguments":{}', '"arguments":{"__proto__":{"polluted":true}}')
      ) as Record<string, unknown>;
      const toolResp = (await server.handleMessage(toolMsg)) as {
        result?: { isError?: boolean };
        error?: { code: number; message: string };
      };
      assert.ok(
        toolResp.error || toolResp.result?.isError === true,
        `${toolName} with __proto__ argument must fail cleanly`
      );
      assertObjectPrototypeClean(`MCP ${toolName}`);
    }

    // 3. vibecode_verify with metadata SSRF target
    const ssrfResp = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "vibecode_verify",
        arguments: { target: "http://169.254.169.254/latest/meta-data/" }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message: string } };
    assert.ok(ssrfResp.error || ssrfResp.result?.isError === true, "vibecode_verify must reject metadata SSRF target");

    // 4. Real stdio JSON-RPC (`node dist/cli.js mcp`) rejects __proto__ & SSRF cleanly over wire
    const stdioPayloads = [
      '{"jsonrpc":"2.0","id":10,"method":"prompts/get","params":{"name":"vibecode_loop","arguments":{"__proto__":{"polluted":true}}}}',
      '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"vibecode_verify","arguments":{"target":"http://169.254.169.254/latest/meta-data/","__proto__":{"polluted":true}}}}',
      '{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"vibecode_verify","arguments":{"target":"http://169.254.169.254/latest/meta-data/"}}}'
    ].join("\n") + "\n";

    const stdioOut = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
        cwd: dir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        stdout += d;
      });
      child.stderr.on("data", (d: string) => {
        stderr += d;
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`stdio MCP timed out: stdout=${stdout} stderr=${stderr}`));
      }, 15_000);
      timer.unref?.();
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr });
      });
      child.stdin.write(stdioPayloads);
      child.stdin.end();
    });
    assert.equal(stdioOut.exitCode, 0, `stdio MCP exited ${stdioOut.exitCode}: ${stdioOut.stderr}`);
    const lines = stdioOut.stdout.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(lines.length, 3, `Expected 3 JSON-RPC responses, got ${lines.length}: ${stdioOut.stdout}`);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { error?: unknown; result?: { isError?: boolean } };
      assert.ok(parsed.error || parsed.result?.isError === true, `Expected error response for ${line}`);
    }
  });
});

// ============================================================================
// 6. XML/HTML Escaping & Secret Scrubbing
// ============================================================================

test("redteam 6a: SARIF & JUnit XML strip lone UTF-16 surrogates, U+FFFE/U+FFFF, and C0 controls", () => {
  const dirty = "bad\u0000\u0007\u000b\u000c\u001f\u007f\uD800\uDC00\uFFFE\uFFFFtext-ok-\uD83D\uDE00";
  const report = makeMinimalReport([
    {
      id: `inv-${dirty}`,
      type: "cli_exit",
      severity: "hard",
      status: "fail",
      score: 0,
      durationMs: 5,
      failures: [dirty],
      reason: dirty
    }
  ]);

  const sarifRaw = renderSarifReport(report, { contractName: dirty, target: dirty });
  const xml = renderJunitXml(report, { suiteName: dirty, target: dirty });

  for (const out of [sarifRaw, xml]) {
    assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/.test(out), false, "disallowed XML control/BOM chars must be stripped");
    assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out), false, "lone UTF-16 surrogates must be stripped");
    assert.ok(out.includes("text-ok-\uD83D\uDE00"), "valid astral surrogate pair must be preserved");
  }

  // Note: \uD800 followed immediately by \uDC00 forms a valid surrogate pair in UTF-16; test truly lone surrogates too:
  const loneOnly = "pre-\uD800-mid-\uDC00-post";
  const loneReport = makeMinimalReport([
    {
      id: "lone-surrogate",
      type: "cli_exit",
      severity: "hard",
      status: "fail",
      score: 0,
      durationMs: 1,
      failures: [loneOnly]
    }
  ]);
  const loneXml = renderJunitXml(loneReport);
  assert.ok(loneXml.includes("pre--mid--post"));
  assert.equal(/[\ud800-\udfff]/.test(loneXml), false);
});

test("redteam 6b: html-report escapes XSS URI/attribute payloads and redacts diff views", async () => {
  const xssUri = 'data:image/png;base64,AAA" onerror="alert(1)';
  const escaped = escapeHtml(xssUri);
  assert.equal(escaped.includes('"'), false);
  assert.ok(escaped.includes("&quot;"));

  await withTempDir("vc-c3-html-xss-", async (dir) => {
    const tmpCandDir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-c3-xssimg-"));
    const candPng = path.join(tmpCandDir, "cand.png");
    fs.writeFileSync(candPng, VALID_1X1_PNG);
    try {
      const contract = makeMinimalContract([
        makeInvariant({
          id: 'id-" onerror="alert(1)',
          description: '<script>alert("xss")</script>',
          domain: "cli",
          type: "command",
          severity: "hard"
        })
      ]);
      const diffObj = JSON.parse(
        '{"apiKey":"sk-secret1234567890abcdef","token":"Bearer supersecrettok123","__proto__":{"polluted":true},"nested":{"note":"hello"}}'
      ) as Record<string, unknown>;
      const report = makeMinimalReport([
        {
          id: 'id-" onerror="alert(1)',
          type: "cli_exit",
          severity: "hard",
          status: "fail",
          score: 0,
          durationMs: 1,
          failures: ['fail " onerror="alert(1)'],
          metrics: { candidatePath: candPng },
          diff: diffObj
        }
      ]);
      const outPath = writeHtmlReport(dir, { contract, report, workspaceDir: dir });
      const html = fs.readFileSync(outPath, "utf8");
      assert.ok(html.includes('src="data:image/png;base64,'));
      assert.equal(html.includes('" onerror="alert(1)'), false);
      assert.equal(html.includes("<script>alert("), false);
      assert.equal(html.includes("sk-secret1234567890abcdef"), false);
      assert.equal(html.includes("supersecrettok123"), false);
      assertObjectPrototypeClean("html-report extractDiffViews");
    } finally {
      fs.rmSync(tmpCandDir, { recursive: true, force: true });
    }
  });
});

test("redteam 6c: record-proxy scrubs statusMessage and header/query keys, and destroys proxy agent on close", async () => {
  await withTempDir("vc-c3-rec-scrub-", async (dir) => {
    const secretVal = "my_top_secret_var_987";
    const bearerTok = "bearer_tok_secret_654321";

    const upstream = await startHttpServer((_req, res) => {
      res.writeHead(200, `OK ${secretVal} Bearer ${bearerTok}`, {
        "Content-Type": "application/json",
        [`X-Secret-${secretVal}`]: "hdr-val"
      });
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const proxy = await startRecordingProxy({
        upstream: upstream.url,
        cwd: dir,
        vars: { API_SECRET: secretVal },
        outPath: ".vibecode/trace.har"
      });

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          `${proxy.url}/items?q_${secretVal}=hello`,
          {
            method: "GET",
            headers: { [`X-Req-${secretVal}`]: "safe" }
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve());
          }
        );
        req.on("error", reject);
        req.end();
      });

      const summary = await proxy.close();
      assert.equal(summary.exchanges.length, 1);
      const ex = summary.exchanges[0];
      assert.equal(ex.statusText.includes(secretVal), false, "exchange.statusText must scrub --var secret");
      assert.equal(ex.statusText.includes(bearerTok), false, "exchange.statusText must scrub Bearer token");

      const harRaw = fs.readFileSync(summary.outPath, "utf8");
      assert.equal(harRaw.includes(secretVal), false, "HAR output must not contain --var secret in statusText/headers/query");
      assert.equal(harRaw.includes(bearerTok), false, "HAR output must not contain Bearer token");

      // Direct unit check on buildHarFromRecorded as well
      const syntheticExchange: RecordedExchange = {
        id: "ex-1",
        startedDateTime: "2026-12-06T08:00:00.000Z",
        durationMs: 1,
        method: "GET",
        url: `${upstream.url}/x`,
        pathname: "/x",
        query: { [`key_${secretVal}`]: "val" },
        requestHeaders: { [`x-hdr-${secretVal}`]: "v" },
        requestBodySize: 0,
        status: 200,
        statusText: `OK ${secretVal} Bearer ${bearerTok}`,
        responseHeaders: { [`x-resp-${secretVal}`]: "v" },
        responseBody: "{}",
        responseBodyEncoding: "utf8",
        responseBodySize: 2,
        mimeType: "application/json"
      };
      const harBuilt = buildHarFromRecorded([syntheticExchange], {
        upstream: upstream.url,
        vars: { API_SECRET: secretVal }
      });
      assert.equal(harBuilt.content.includes(secretVal), false);
      assert.equal(harBuilt.content.includes(bearerTok), false);
    } finally {
      await upstream.close();
    }
  });
});

test("redteam 6d: CLI fail() scrubs URL userinfo, Bearer tokens, vault paths, and --var secrets", async () => {
  await withTempDir("vc-c3-cli-fail-", async (dir) => {
    const vaultDir = path.join(dir, "custom-vault-dir");
    fs.mkdirSync(vaultDir, { recursive: true });
    const varSecret = "super_var_secret_4242";
    const bearerSecret = "tok_bearer_fail_999888";
    const userPassUrl = "http://alice:supersecret_pass@127.0.0.1:9999/cfg.json";
    const badCfgArg = `${vaultDir}/holdouts.json_${userPassUrl}_Bearer_${bearerSecret}_${varSecret}`;

    const res = await runCli(
      ["verify", "--config", badCfgArg, "--var", `MY_VAR=${varSecret}`],
      { cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } }
    );
    assert.equal(res.exitCode, 2);
    assert.equal(res.stderr.includes("supersecret_pass"), false, "fail() must scrub URL userinfo password");
    assert.equal(res.stderr.includes(bearerSecret), false, "fail() must scrub Bearer token");
    assert.equal(res.stderr.includes(varSecret), false, "fail() must scrub --var secret");
    assert.equal(res.stderr.includes("custom-vault-dir"), false, "fail() must scrub vault path");
  });
});

// ============================================================================
// 7. Watch & Serve Cross-Platform Regression
// ============================================================================

test("redteam 7: watch.ts rejects invalid debounceMs & serve.ts resolves win32 .cmd shims on POSIX-style PATH", async () => {
  await withTempDir("vc-c3-watch-serve-", async (dir) => {
    writeContract(makeMinimalContract(), dir, { force: true });

    for (const badDebounce of [-1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await assert.rejects(
        () =>
          startWatch(
            {
              target: "node -e 1",
              cwd: dir,
              debounceMs: badDebounce
            },
            {
              fsWatch: () => ({ close() {} })
            }
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
        `startWatch must reject debounceMs=${String(badDebounce)}`
      );
    }

    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const shimPath = path.join(binDir, "mydev.cmd");
    fs.writeFileSync(shimPath, "@echo off\r\necho ok\r\n", "utf8");
    const posixStyleBinDir = binDir.replace(/\\/g, "/");

    const resolved = validateServeCommand("mydev --port 3000", {
      platform: "win32",
      env: { PATH: posixStyleBinDir, PATHEXT: ".CMD;.BAT;.EXE" }
    });
    assert.equal(
      path.resolve(resolved[0]).toLowerCase(),
      path.resolve(shimPath).toLowerCase()
    );
    assert.deepEqual(resolved.slice(1), ["--port", "3000"]);
  });
});

// ============================================================================
// 8. Gate 2 Regression Locks (MCP ingest, config controls, security, report)
// ============================================================================

test("redteam 8a: mcp/server.ts vibecode_ingest blocks metadata SSRF and unsafe probe inputs", async () => {
  await withTempDir("vc-c3-mcp-ingest-", async (dir) => {
    const server = createMcpServer({ cwd: dir });

    const ingestCases: Array<{ label: string; rawArgsJson: string }> = [
      {
        label: "api ws metadata SSRF",
        rawArgsJson: JSON.stringify({ domain: "api", source: "ws://169.254.169.254/ws" })
      },
      {
        label: "api http metadata SSRF with parens",
        rawArgsJson: JSON.stringify({ domain: "api", source: "http://169.254.169.254/foo(bar)" })
      },
      {
        label: "curl inline metadata SSRF",
        rawArgsJson: JSON.stringify({ domain: "curl", source: "curl http://169.254.169.254/latest/meta-data" })
      },
      {
        label: "probes NUL byte in CliProbeSpec.args",
        rawArgsJson: JSON.stringify({ domain: "cli", source: "node -e 1", probes: [{ args: ["ok\u0000bad"] }] })
      },
      {
        label: "probes __proto__ pollution attempt",
        rawArgsJson: '{"domain":"cli","source":"node -e 1","probes":[{"args":["--help"],"__proto__":{"polluted":true}}]}'
      }
    ];

    for (const tc of ingestCases) {
      const msg = JSON.parse(
        `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"vibecode_ingest","arguments":${tc.rawArgsJson}}}`
      ) as Record<string, unknown>;
      const resp = (await server.handleMessage(msg)) as {
        result?: { isError?: boolean };
        error?: { code: number; message: string };
      };
      assert.ok(
        resp.error || resp.result?.isError === true,
        `vibecode_ingest must reject ${tc.label}`
      );
      assertObjectPrototypeClean(`vibecode_ingest ${tc.label}`);
    }
  });
});

test("redteam 8b: config.ts loadProjectConfig rejects probe control chars, invalid header names, and unsafe name", async () => {
  await withTempDir("vc-c3-cfg-controls-", async (dir) => {
    const cfgDir = path.join(dir, ".vibecode");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "config.json");

    const badConfigs = [
      '{"probes":["--help\\u0000bad"]}',
      '{"probes":[["--flag","val\\u0007"]]}',
      '{"probes":[{"args":["ok\\u0000bad"]}]}',
      '{"probes":[{"name":"probe\\r\\nname","args":["--help"]}]}',
      '{"probes":[{"args":["--help"],"stdin":"bad\\u0000stdin"}]}',
      '{"headers":{"Bad Header: X":"val"}}',
      '{"name":"my\\u0000app\\r\\n"}'
    ];

    for (const rawJson of badConfigs) {
      fs.writeFileSync(cfgPath, rawJson, "utf8");
      assert.throws(
        () => loadProjectConfig(dir),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for ${rawJson}`
      );
    }
  });
});

test("redteam 8c: security.ts redactSensitiveText scrubs passphrase and xsrf_token query secrets", () => {
  const input = "https://a.test/cb?passphrase=psec1234&xsrf_token=xsec1234";
  const redacted = redactSensitiveText(input);
  assert.equal(redacted.includes("psec1234"), false, "passphrase value must be redacted");
  assert.equal(redacted.includes("xsec1234"), false, "xsrf_token value must be redacted");
  assert.ok(redacted.includes("passphrase=[REDACTED]"), `Expected passphrase=[REDACTED] in ${redacted}`);
  assert.ok(redacted.includes("xsrf_token=[REDACTED]"), `Expected xsrf_token=[REDACTED] in ${redacted}`);
});

test("redteam 8d: CLI report --out rejects trailing-dot Windows protected state path (.vibecode/contract.json.)", async () => {
  await withTempDir("vc-c3-report-trailing-dot-", async (dir) => {
    writeContract(makeMinimalContract(), dir, { force: true });
    writeLastReport(makeMinimalReport(), dir);
    const contractBefore = fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8");

    const res = await runCli(["report", "--out", ".vibecode/contract.json."], { cwd: dir });
    assert.equal(res.exitCode, 2, `Expected exitCode 2 for .vibecode/contract.json., stderr=${res.stderr}`);
    assert.equal(fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8"), contractBefore);
    if (process.platform !== "win32") {
      assert.equal(fs.existsSync(path.join(dir, ".vibecode", "contract.json.")), false);
    }
  });
});
