import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  VibecodeError,
  auditContractStrength,
  buildSpecMarkdown,
  createMcpServer,
  decodeWsFrames,
  encodeWsClientFrame,
  exportContractTests,
  formatPrettyHarExport,
  formatPrettyLoadExport,
  ingestStream,
  makeDefaultContract,
  normalizeWcagLevel,
  parseNdjsonText,
  startContractMockServer,
  startRecordingProxy,
  verifyContract,
  verifyHttpStream,
  verifyHttpWorkflow,
  verifyWsProtocol,
  writeHarArchive,
  writeLoadSuite,
  writeSpecFile
} from "../dist/index.js";
import {
  computeInvariantCacheKey,
  computeTargetFingerprint,
  lookupCachedResult,
  storeCachedResult,
  type ReplayCacheStore
} from "../dist/core/cache.js";
import { encodeWsServerFrame } from "../dist/core/mock-server.js";
import { encodePng } from "../dist/core/png.js";
import { queryJsonPath } from "../dist/core/schema.js";
import { decodeWsTextUtf8, normalizeWireCloseCode, WS_GUID, WS_OP } from "../dist/oracles/stream.js";
import type { ContractV02, Invariant, InvariantResult, OracleContext } from "../dist/core/types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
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

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

async function startHttpServer(
  handler: http.RequestListener,
  onUpgrade?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void
): Promise<{ url: string; wsUrl: string; port: number; server: http.Server; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const upgradeSockets = new Set<net.Socket>();
  if (onUpgrade) {
    server.on("upgrade", (req, rawSocket, head) => {
      const socket = rawSocket as net.Socket;
      upgradeSockets.add(socket);
      socket.once("close", () => upgradeSockets.delete(socket));
      socket.on("error", () => {});
      onUpgrade(req, socket, head);
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind test HTTP server");
  }
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      for (const s of [...upgradeSockets]) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      upgradeSockets.clear();
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      if (!server.listening) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1500);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  return {
    url: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    port: addr.port,
    server,
    close
  };
}

function runNodeAsync(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs = 15000
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string | undefined> = { ...env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: cleanEnv as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try { child.kill(); } catch { /* ignore */ }
        resolve({ status: null, stdout, stderr: stderr + "\n[timed out]" });
      }
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr });
      }
    });
    child.on("error", (err) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({ status: 1, stdout, stderr: err.message });
      }
    });
  });
}

function runCliSync(
  args: string[],
  cwd: string,
  vaultDir: string,
  extraEnv: Record<string, string | undefined> = {}
): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

function makeMediumContrastPngBuffer(): Buffer {
  // #ffffff background (L=1.0) vs #707070 foreground (L~0.162) -> contrast ~4.95:1 (passes AA 4.5, fails AAA 7.0)
  const w = 64;
  const h = 64;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inBox = x >= 16 && x < 48 && y >= 20 && y < 44;
      const c = inBox ? 112 : 255;
      data[idx] = c;
      data[idx + 1] = c;
      data[idx + 2] = c;
      data[idx + 3] = 255;
    }
  }
  return encodePng({ width: w, height: h, data });
}

function makeWsAccept(req: http.IncomingMessage): string {
  const key = String(req.headers["sec-websocket-key"] || "");
  return crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
}

function writeWsUpgradeResponse(socket: net.Socket, accept: string): void {
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      ""
    ].join("\r\n")
  );
}

// ============================================================================
// 1. spec-writer.ts: http_workflow secret redaction & template preservation
// ============================================================================

test("redteam/spec-writer: redacts literal secrets across all http_workflow fields while preserving {{vars.*}}/{{steps.*}}/{{callback.*}} and blocking __proto__", async () => {
  await withTempDir("rt-c9-spec-", async (dir) => {
    const stepJson = JSON.parse(
      JSON.stringify({
        id: "step-1",
        method: "POST",
        path: "/api/orders?api_key=literal_query_secret_999&mode=live",
        __proto__: { polluted: true },
        constructor: { polluted: true },
        prototype: { polluted: true },
        hmacSign: {
          header: "X-Out-Sig",
          secret: "raw_literal_hmac_secret_abc",
          algorithm: "sha256"
        },
        body: {
          password: "raw_literal_body_password_xyz",
          token: "{{vars.RUNTIME_BODY_TOKEN}}",
          callbackUrl: "{{callback.url}}",
          nested: {
            __proto__: { polluted: true },
            client_secret: "raw_literal_nested_secret_123"
          }
        },
        poll: {
          intervalMs: 10,
          maxAttempts: 2,
          untilBodyContains: [
            "Bearer raw_literal_poll_jwt_token",
            "state={{vars.EXPECTED_POLL_STATE}}"
          ],
          untilJsonPath: [
            { path: "$.auth.token", equals: "raw_literal_poll_json_token" },
            { path: "$.secret_code", matches: "^raw_literal_poll_regex_[0-9]+$" },
            { path: "$.api_key", equals: "{{vars.POLL_API_KEY}}" }
          ]
        },
        callback: {
          method: "POST",
          path: "/cb/hook?token=raw_literal_cb_path_secret&cb={{vars.CB_ID}}",
          hmac: {
            header: "Stripe-Signature",
            format: "stripe",
            secret: "whsec_raw_literal_callback_secret_987654"
          },
          expected: {
            bodyExact: "token=raw_literal_cb_exact_secret",
            jsonPaths: [{ path: "$.secret", equals: "raw_literal_cb_jp_secret" }]
          }
        },
        expected: {
          status: 200,
          bodyExact: "secret=raw_literal_expected_exact_secret",
          bodyContains: [
            "Bearer raw_literal_expected_bearer_secret",
            "next={{steps.0.response.body.token}}"
          ],
          jsonSubset: {
            token: "raw_literal_expected_subset_token",
            apiKey: "{{vars.EXPECTED_API_KEY}}",
            callbackRef: "{{callback.url}}"
          },
          jsonPaths: [
            { path: "$.token", equals: "raw_literal_expected_jp_token" },
            { path: "$.client_secret", matches: "^sec_literal_[a-z]+$" },
            { path: "$.auth_token", equals: "{{steps.0.response.body.token}}" },
            { path: "$.session_secret", equals: "{{vars.WEBHOOK_SECRET}}" }
          ]
        }
      })
    );

    const templateStep = {
      id: "step-vars",
      method: "POST",
      path: "/api/verify",
      hmacSign: {
        header: "X-Sig",
        secret: "{{vars.WEBHOOK_SECRET}}"
      },
      callback: {
        method: "POST",
        path: "/hooks/{{vars.HOOK_SLUG}}?sig={{steps.0.response.body.token}}",
        hmac: {
          header: "X-Hook-Sig",
          secret: "{{vars.CALLBACK_SECRET}}"
        }
      },
      poll: {
        untilBodyContains: "{{callback.url}}",
        untilJsonPath: [{ path: "$.token", equals: "{{vars.POLL_VAR_TOKEN}}" }]
      },
      expected: {
        bodyExact: "{{steps.0.response.body.token}}",
        bodyContains: ["{{vars.WEBHOOK_SECRET}}", "{{callback.url}}"],
        jsonSubset: {
          token: "{{vars.WEBHOOK_SECRET}}",
          nested: { webhook_secret: "{{steps.0.response.body.token}}" }
        },
        jsonPaths: [{ path: "$.secret", equals: "{{vars.WEBHOOK_SECRET}}" }]
      }
    };

    const contract: ContractV02 = {
      ...makeDefaultContract({ name: "wf-redaction", domain: "api", source: "http://127.0.0.1:8080" }),
      invariants: [
        {
          id: "inv-wf-redact",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: "workflow redaction",
          tags: ["api"],
          sourceId: "src-1",
          input: {
            steps: [stepJson, templateStep],
            finallySteps: [
              {
                id: "fin-1",
                method: "POST",
                path: "/cleanup",
                hmacSign: { header: "X-Fin-Sig", secret: "raw_literal_finally_hmac_secret" },
                expected: { jsonPaths: [{ path: "$.token", equals: "raw_literal_finally_jp_secret" }] }
              }
            ]
          },
          expected: {},
          tolerance: {}
        }
      ]
    };

    const md = buildSpecMarkdown(contract);
    const specPath = writeSpecFile(dir, { contract });
    const written = fs.readFileSync(specPath, "utf8");
    assert.equal(md, written);
    assertObjectPrototypeClean("spec-writer http_workflow");

    const forbiddenLiterals = [
      "literal_query_secret_999",
      "raw_literal_hmac_secret_abc",
      "raw_literal_body_password_xyz",
      "raw_literal_nested_secret_123",
      "raw_literal_poll_jwt_token",
      "raw_literal_poll_json_token",
      "raw_literal_poll_regex_",
      "raw_literal_cb_path_secret",
      "whsec_raw_literal_callback_secret_987654",
      "raw_literal_cb_exact_secret",
      "raw_literal_cb_jp_secret",
      "raw_literal_expected_exact_secret",
      "raw_literal_expected_bearer_secret",
      "raw_literal_expected_subset_token",
      "raw_literal_expected_jp_token",
      "sec_literal_",
      "raw_literal_finally_hmac_secret",
      "raw_literal_finally_jp_secret"
    ];
    for (const secret of forbiddenLiterals) {
      assert.equal(written.includes(secret), false, `SPEC.md leaked literal secret: ${secret}`);
    }

    const preservedTemplates = [
      "{{vars.RUNTIME_BODY_TOKEN}}",
      "{{vars.EXPECTED_POLL_STATE}}",
      "{{vars.POLL_API_KEY}}",
      "{{vars.CB_ID}}",
      "{{steps.0.response.body.token}}",
      "{{vars.EXPECTED_API_KEY}}",
      "{{callback.url}}",
      "{{vars.WEBHOOK_SECRET}}",
      "{{vars.HOOK_SLUG}}",
      "{{vars.CALLBACK_SECRET}}",
      "{{vars.POLL_VAR_TOKEN}}"
    ];
    for (const tmpl of preservedTemplates) {
      assert.equal(written.includes(tmpl), true, `SPEC.md clobbered placeholder: ${tmpl}`);
    }

    assert.equal(written.includes('"__proto__"'), false, "SPEC.md should strip __proto__");
    assert.equal(written.includes('"constructor"'), false, "SPEC.md should strip constructor");
    assert.equal(written.includes('"prototype"'), false, "SPEC.md should strip prototype");
  });
});

// ============================================================================
// 2. stream.ts (oracle + ingestor) & mock-server.ts WS/SSE/NDJSON
// ============================================================================

test("redteam/stream: input.query {{vars.*}} interpolation works cleanly without prototype pollution and scrubs secrets", async () => {
  let seenQuery = "";
  const srv = await startHttpServer((req, res) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    seenQuery = parsed.search;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"ok":true,"mode":"stream"}\n\n');
  });
  try {
    const queryWithProto = JSON.parse('{"token":"{{vars.STREAM_KEY}}","__proto__":{"polluted":true},"tag":"ok"}');
    const inv: Invariant = {
      id: "inv-sse-query-vars",
      domain: "stream",
      type: "http_stream",
      severity: "hard",
      description: "sse query vars",
      tags: ["stream"],
      input: {
        method: "GET",
        path: "/events/{{vars.CHANNEL}}",
        query: queryWithProto,
        format: "sse"
      },
      expected: {
        status: 200,
        minEvents: 1,
        orderedEvents: [{ jsonSubset: { ok: true } }]
      },
      tolerance: {}
    };
    const res = await verifyHttpStream(inv, {
      target: srv.url,
      vars: { STREAM_KEY: "super_secret_query_val_99", CHANNEL: "ch-1" }
    });
    assert.equal(res.status, "pass");
    assert.equal(seenQuery.includes("token=super_secret_query_val_99"), true, `seenQuery=${seenQuery}`);
    assert.equal(JSON.stringify(res).includes("super_secret_query_val_99"), false, "secret leaked in outcome");
    assertObjectPrototypeClean("stream query vars");
  } finally {
    await srv.close();
  }
});

test("redteam/stream: ReDoS / oversized (>512) / invalid regex in jsonPaths.matches fails cleanly without hang or SyntaxError", async () => {
  const srv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end('{"val":"aaaaaaaaaaaaaaaaaaaaaaaaaaaa!"}\n');
  });
  try {
    const evilPatterns = [
      "(a+)+$",
      "a".repeat(513),
      "[unclosed-group"
    ];
    for (const pattern of evilPatterns) {
      const started = Date.now();
      const inv: Invariant = {
        id: "inv-regex-guard",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "regex guard",
        tags: ["stream"],
        input: { method: "GET", path: "/nd", format: "ndjson" },
        expected: {
          status: 200,
          orderedEvents: [{ jsonPaths: [{ path: "$.val", matches: pattern }] }]
        },
        tolerance: {}
      };
      const outcome = await verifyHttpStream(inv, { target: srv.url });
      const elapsed = Date.now() - started;
      assert.equal(outcome.status, "fail", `pattern ${pattern.slice(0, 20)} should fail cleanly`);
      assert.equal(elapsed < 2000, true, `ReDoS/regex took too long: ${elapsed}ms`);
      assert.ok((outcome.failures || []).some((f) => /invalid or unsafe regex/i.test(f)));
    }
  } finally {
    await srv.close();
  }
});

test("redteam/stream: malformed UTF-8 in WS_OP.TEXT (single & fragmented) fails with 1007/protocol error while WS_OP.BIN passes raw bytes", async () => {
  const badUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
  assert.throws(() => decodeWsTextUtf8(badUtf8));

  // 1) Server sends malformed UTF-8 in single TEXT frame -> verifyWsProtocol fails cleanly
  const badSingleSrv = await startHttpServer(
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    (req, socket) => {
      writeWsUpgradeResponse(socket, makeWsAccept(req));
      socket.write(encodeWsServerFrame(WS_OP.TEXT, badUtf8));
    }
  );
  try {
    const res = await verifyWsProtocol(
      {
        id: "inv-ws-bad-utf8-single",
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: "bad utf8 single",
        tags: ["stream"],
        input: { path: "/ws", timeoutMs: 2000, steps: [{ action: "expect" }] },
        expected: {},
        tolerance: {}
      },
      { target: badSingleSrv.wsUrl }
    );
    assert.equal(res.status, "fail");
    assert.ok((res.failures || []).some((f) => /invalid UTF-8/i.test(f)), `failures=${JSON.stringify(res.failures)}`);
  } finally {
    await badSingleSrv.close();
  }

  // 2) Server sends malformed UTF-8 across fragmented TEXT + CONT -> ingestStream rejects cleanly
  const badFragSrv = await startHttpServer(
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    (req, socket) => {
      writeWsUpgradeResponse(socket, makeWsAccept(req));
      socket.write(encodeWsServerFrame(WS_OP.TEXT, Buffer.from([0xc3]), false));
      socket.write(encodeWsServerFrame(WS_OP.CONT, Buffer.from([0x28]), true)); // 0xC3 0x28 invalid UTF-8
    }
  );
  try {
    await assert.rejects(
      () =>
        ingestStream({
          source: badFragSrv.wsUrl,
          domain: "stream",
          noDefaultProbes: true,
          probes: [JSON.stringify({ kind: "ws_protocol", path: "/ws", steps: [{ action: "expect" }] })]
        }),
      /invalid UTF-8/i
    );
  } finally {
    await badFragSrv.close();
  }

  // 3) Server sends raw binary bytes [0xff, 0xfe] in WS_OP.BIN -> verifyWsProtocol succeeds
  const binSrv = await startHttpServer(
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    (req, socket) => {
      writeWsUpgradeResponse(socket, makeWsAccept(req));
      socket.write(encodeWsServerFrame(WS_OP.BIN, badUtf8));
      const closePayload = Buffer.alloc(2);
      closePayload.writeUInt16BE(1000, 0);
      socket.write(encodeWsServerFrame(WS_OP.CLOSE, closePayload));
    }
  );
  try {
    const res = await verifyWsProtocol(
      {
        id: "inv-ws-bin-raw",
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: "raw binary passes",
        tags: ["stream"],
        input: { path: "/ws", timeoutMs: 2000, steps: [{ action: "expect" }] },
        expected: { closeCode: 1000 },
        tolerance: {}
      },
      { target: binSrv.wsUrl }
    );
    assert.equal(res.status, "pass", `failures=${JSON.stringify(res.failures)}`);
  } finally {
    await binSrv.close();
  }

  // 4) Mock server rejects client WS_OP.TEXT with malformed UTF-8 using close code 1007
  const mockContract: ContractV02 = {
    ...makeDefaultContract({ name: "ws-mock", domain: "stream", source: "ws://127.0.0.1" }),
    invariants: [
      {
        id: "inv-ws-mock",
        domain: "stream",
        type: "ws_protocol",
        severity: "hard",
        description: "ws mock",
        tags: ["stream"],
        input: {
          path: "/chat",
          steps: [{ action: "send", text: "hi" }, { action: "expect", textExact: "ok" }]
        },
        expected: { closeCode: 1000 },
        tolerance: {}
      }
    ]
  };
  const mock = await startContractMockServer(mockContract);
  try {
    const wsUrl = new URL(`${mock.url.replace(/^http/, "ws")}/chat`);
    const closeCodeFromMock = await new Promise<number>((resolve, reject) => {
      const sock = net.connect({ host: "127.0.0.1", port: Number(wsUrl.port) });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error("timed out waiting for 1007 close frame"));
      }, 3000);
      let hs = false;
      let buf: Buffer = Buffer.alloc(0);
      sock.once("connect", () => {
        const key = crypto.randomBytes(16).toString("base64");
        sock.write(
          `GET /chat HTTP/1.1\r\nHost: 127.0.0.1:${wsUrl.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!hs) {
          const idx = buf.indexOf("\r\n\r\n");
          if (idx === -1) return;
          hs = true;
          buf = buf.subarray(idx + 4);
          sock.write(encodeWsClientFrame(WS_OP.TEXT, badUtf8));
        }
        if (buf.length > 0) {
          const dec = decodeWsFrames(buf);
          buf = dec.remainder;
          for (const f of dec.frames) {
            if (f.opcode === WS_OP.CLOSE && f.payload.length >= 2) {
              clearTimeout(timer);
              sock.destroy();
              resolve(f.payload.readUInt16BE(0));
              return;
            }
          }
        }
      });
      sock.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(closeCodeFromMock, 1007);
  } finally {
    await mock.close();
  }
});

test("redteam/stream: invalid WS close codes normalize to 1000 on wire session.close and mock-server", async () => {
  for (const invalid of [0, 999, 1004, 1005, 1006, 1015, 2999, 5000, -1, 1000.5]) {
    assert.equal(normalizeWireCloseCode(invalid), 1000, `normalizeWireCloseCode(${invalid})`);
  }
  assert.equal(normalizeWireCloseCode(1000), 1000);
  assert.equal(normalizeWireCloseCode(4001), 4001);

  const observedWireCodes: number[] = [];
  const srv = await startHttpServer(
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    (req, socket) => {
      writeWsUpgradeResponse(socket, makeWsAccept(req));
      let raw: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        raw = Buffer.concat([raw, chunk]);
        const dec = decodeWsFrames(raw);
        raw = dec.remainder;
        for (const f of dec.frames) {
          if (f.opcode === WS_OP.CLOSE && f.payload.length >= 2) {
            const code = f.payload.readUInt16BE(0);
            observedWireCodes.push(code);
            const reply = Buffer.alloc(2);
            reply.writeUInt16BE(code, 0);
            socket.write(encodeWsServerFrame(WS_OP.CLOSE, reply));
            socket.end();
          }
        }
      });
    }
  );
  try {
    for (const badCode of [0, 999, 1004, 1005, 1006, 1015, 2999, 5000]) {
      const outcome = await verifyWsProtocol(
        {
          id: `inv-ws-close-${badCode}`,
          domain: "stream",
          type: "ws_protocol",
          severity: "hard",
          description: "close normalization",
          tags: ["stream"],
          input: { path: "/ws", timeoutMs: 2000, steps: [{ action: "close", code: badCode }] },
          expected: { closeCode: 1000 },
          tolerance: {}
        },
        { target: srv.wsUrl }
      );
      assert.equal(outcome.status, "pass", `code ${badCode} failures=${JSON.stringify(outcome.failures)}`);
    }
    assert.deepEqual(observedWireCodes, new Array(8).fill(1000));
  } finally {
    await srv.close();
  }
});

test("redteam/stream: whitespace-only SSE/NDJSON > 4096 bytes does not blow sniffBuf and NDJSON __proto__ does not pollute Object.prototype", async () => {
  // 1) 16 KiB leading whitespace followed by valid SSE event
  const paddedSse = " ".repeat(16_384) + 'data: {"ok":true}\n\n';
  const sseSrv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(paddedSse);
  });
  try {
    const res = await verifyHttpStream(
      {
        id: "inv-sse-ws-pad",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "leading whitespace sniff",
        tags: ["stream"],
        input: { method: "GET", path: "/pad", format: "auto", maxBytes: 1024 * 1024 },
        expected: { status: 200, minEvents: 1, orderedEvents: [{ jsonSubset: { ok: true } }] },
        tolerance: {}
      },
      { target: sseSrv.url }
    );
    assert.equal(res.status, "pass", `failures=${JSON.stringify(res.failures)}`);
  } finally {
    await sseSrv.close();
  }

  // 2) Pure whitespace-only stream > 4096 bytes fails cleanly on minEvents
  const wsOnlySrv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(" \t\r\n".repeat(4096));
  });
  try {
    const res = await verifyHttpStream(
      {
        id: "inv-ws-only",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "whitespace-only stream",
        tags: ["stream"],
        input: { method: "GET", path: "/empty", format: "auto" },
        expected: { status: 200, minEvents: 1 },
        tolerance: {}
      },
      { target: wsOnlySrv.url }
    );
    assert.equal(res.status, "fail");
    assert.ok((res.failures || []).some((f) => /minEvents/i.test(f)));
  } finally {
    await wsOnlySrv.close();
  }

  // 3) NDJSON __proto__ payload
  const parsed = parseNdjsonText('{"__proto__":{"polluted":true},"ok":true}\n');
  assert.equal(parsed.items.length, 1);
  assertObjectPrototypeClean("parseNdjsonText __proto__");

  const ndSrv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end('{"__proto__":{"polluted":true},"ok":true}\n');
  });
  try {
    const res = await verifyHttpStream(
      {
        id: "inv-ndjson-proto",
        domain: "stream",
        type: "http_stream",
        severity: "hard",
        description: "ndjson proto safety",
        tags: ["stream"],
        input: { method: "GET", path: "/nd", format: "ndjson" },
        expected: { status: 200, orderedEvents: [{ jsonSubset: { ok: true } }] },
        tolerance: {}
      },
      { target: ndSrv.url }
    );
    assert.equal(res.status, "pass");
    assertObjectPrototypeClean("verifyHttpStream __proto__");
  } finally {
    await ndSrv.close();
  }
});

test("redteam/stream: SSRF, non-http/ws schemes, non-canonical IPv4, and unsafe redirects are blocked on stream targets", async () => {
  const redirSrv = await startHttpServer((req, res) => {
    const target = req.url === "/to-meta"
      ? "http://169.254.169.254/latest/meta-data/"
      : "file:///etc/passwd";
    res.writeHead(302, { Location: target });
    res.end();
  });
  try {
    for (const badTarget of [
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/",
      "http://2852039166/",
      "file:///etc/passwd"
    ]) {
      const res = await verifyHttpStream(
        {
          id: "inv-ssrf-http",
          domain: "stream",
          type: "http_stream",
          severity: "hard",
          description: "ssrf",
          tags: ["stream"],
          input: { method: "GET", path: "/" },
          expected: { status: 200 },
          tolerance: {}
        },
        { target: badTarget }
      );
      assert.equal(res.status, "fail", `target ${badTarget} must fail`);
    }

    for (const redirPath of ["/to-meta", "/to-file"]) {
      const res = await verifyHttpStream(
        {
          id: "inv-ssrf-redir",
          domain: "stream",
          type: "http_stream",
          severity: "hard",
          description: "ssrf redirect",
          tags: ["stream"],
          input: { method: "GET", path: redirPath },
          expected: { status: 200 },
          tolerance: {}
        },
        { target: redirSrv.url }
      );
      assert.equal(res.status, "fail", `redirect ${redirPath} must fail`);
    }

    for (const badWs of [
      "ws://169.254.169.254/ws",
      "ws://metadata.google.internal/ws",
      "javascript:alert(1)"
    ]) {
      const res = await verifyWsProtocol(
        {
          id: "inv-ssrf-ws",
          domain: "stream",
          type: "ws_protocol",
          severity: "hard",
          description: "ws ssrf",
          tags: ["stream"],
          input: { path: "/" },
          expected: {},
          tolerance: {}
        },
        { target: badWs }
      );
      assert.equal(res.status, "fail", `ws target ${badWs} must fail`);
    }
  } finally {
    await redirSrv.close();
  }
});

// ============================================================================
// 3. http-workflow.ts & test-exporter.ts
// ============================================================================

test("redteam/http-workflow & test-exporter: duplicate Stripe t= rejected in runtime AND exported test suite", async () => {
  const secret = "whsec_stripe_dup_test_secret_1234";
  const bodyObj = { event: "paid", amount: 42 };
  const rawBody = Buffer.from(JSON.stringify(bodyObj), "utf8");
  const nowSec = Math.floor(Date.now() / 1000);
  const validSig = crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${nowSec}.`, "utf8"), rawBody]))
    .digest("hex");
  const dupHeader = `t=100,t=${nowSec},v1=${validSig}`;

  let cbTargetUrl = "";
  const appSrv = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { callbackUrl?: string };
      cbTargetUrl = parsed.callbackUrl || "";
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end('{"accepted":true}');
      setTimeout(() => {
        if (!cbTargetUrl) return;
        const u = new URL(cbTargetUrl);
        const outReq = http.request({
          hostname: u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(rawBody.length),
            "Stripe-Signature": dupHeader
          }
        });
        outReq.on("error", () => {});
        outReq.end(rawBody);
      }, 20);
    });
  });

  try {
    const wfInv: Invariant = {
      id: "inv-stripe-dup",
      domain: "api",
      type: "http_workflow",
      severity: "hard",
      description: "stripe dup t",
      tags: ["api"],
      input: {
        callbackServer: true,
        steps: [
          {
            id: "trigger",
            method: "POST",
            path: "/trigger",
            body: { callbackUrl: "{{callback.url}}" },
            expected: { status: 202 }
          },
          {
            id: "hook",
            callback: {
              method: "POST",
              path: "/stripe-hook",
              timeoutMs: 3000,
              hmac: {
                header: "Stripe-Signature",
                format: "stripe",
                secret: "{{vars.STRIPE_SEC}}"
              }
            },
            expected: { status: 200 }
          }
        ]
      },
      expected: {},
      tolerance: {}
    };

    // 1) Runtime oracle rejects duplicate t=
    const runtimeOutcome = await verifyHttpWorkflow(wfInv, {
      target: appSrv.url,
      vars: { STRIPE_SEC: secret }
    });
    assert.equal(runtimeOutcome.status, "fail");
    assert.ok(
      (runtimeOutcome.failures || []).some((f) => f.includes("HMAC_VERIFICATION_FAILED")),
      `runtime failures=${JSON.stringify(runtimeOutcome.failures)}`
    );

    // 2) Exported node-test JS file ALSO rejects duplicate t= when executed
    await withTempDir("rt-c9-stripe-exp-", async (dir) => {
      const contract: ContractV02 = {
        ...makeDefaultContract({ name: "stripe-exp", domain: "api", source: appSrv.url }),
        invariants: [wfInv]
      };
      const exported = exportContractTests(contract, { format: "node-test" });
      const testFile = path.join(dir, "stripe-dup.test.mjs");
      fs.writeFileSync(testFile, exported.code, "utf8");
      const runRes = await runNodeAsync(
        ["--test", testFile],
        dir,
        { ...process.env, VIBECODE_API_TARGET: appSrv.url, STRIPE_SEC: secret }
      );
      assert.notEqual(runRes.status, 0, "exported test must fail on duplicate Stripe t=");
      assert.match(runRes.stdout + runRes.stderr, /HMAC_VERIFICATION_FAILED/);
    });
  } finally {
    await appSrv.close();
  }
});

test("redteam/test-exporter: rejects header/control-char/method injection, guards // URL & 429 headers, and handles unsafe jp.path/regex cleanly", async () => {
  const maliciousContract: ContractV02 = {
    ...makeDefaultContract({ name: "inj-export", domain: "api", source: "http://127.0.0.1:8080" }),
    invariants: [
      {
        id: "inv-wf-inj",
        domain: "api",
        type: "http_workflow",
        severity: "hard",
        description: "injection checks",
        tags: ["api"],
        input: {
          callbackServer: true,
          steps: [
            {
              id: "bad-method",
              method: "POST\r\nEvil: 1",
              path: "/bad-method"
            },
            {
              id: "bad-cb-method",
              path: "/bad-cb-method",
              callback: { method: "POST;process.exit(1)", path: "/cb" }
            },
            {
              id: "bad-hmac",
              method: "POST",
              path: "/good-step-bad-hmac",
              hmacSign: {
                header: "X-Sig\r\nInject: 1",
                timestampHeader: "X-Ts\nInject: 1",
                prefix: "sig=\r\n",
                secretVar: "SEC\nprocess.exit(1)"
              },
              expected: {
                status: 200,
                jsonPaths: [
                  { path: "$.__proto__.polluted", equals: true },
                  { path: "$.val", matches: "[invalid-regex" },
                  { path: "$.val", matches: "a".repeat(513) }
                ]
              }
            }
          ]
        },
        expected: {},
        tolerance: {}
      }
    ]
  };

  const exported = exportContractTests(maliciousContract, { format: "node-test" });
  assert.equal(exported.code.includes("Evil: 1"), false);
  assert.equal(exported.code.includes("process.exit(1)"), false);
  assert.equal(exported.code.includes("X-Sig\\r\\n"), false);
  assert.equal(exported.code.includes("X-Ts\\n"), false);

  // Verify generated code actually parses cleanly in Node and exercises 400 //evil, 429 JSON+Connection: close, and unsafe jsonPath/regex
  await withTempDir("rt-c9-exp-run-", async (dir) => {
    const appSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"val":"ok"}');
    });
    try {
      // Check bad jsonPath / invalid regex in generated evaluateWorkflowStepExpectations
      const testFile = path.join(dir, "inj-guard.test.mjs");
      fs.writeFileSync(testFile, exported.code, "utf8");
      const runRes = await runNodeAsync(
        ["--test", testFile],
        dir,
        { ...process.env, VIBECODE_API_TARGET: appSrv.url }
      );
      assert.notEqual(runRes.status, 0);
      assert.match(runRes.stdout + runRes.stderr, /unsafe jsonPath/);
    } finally {
      await appSrv.close();
    }
  });

  // Directly inspect and verify generated callback server behavior (//evil -> 400, 65th queued -> 429 JSON + Connection: close)
  const cbContract: ContractV02 = {
    ...makeDefaultContract({ name: "cb-hardening", domain: "api", source: "http://127.0.0.1:8080" }),
    invariants: [
      {
        id: "inv-cb-hard",
        domain: "api",
        type: "http_workflow",
        severity: "hard",
        description: "cb hardening",
        tags: ["api"],
        input: {
          callbackServer: true,
          steps: [
            {
              id: "init",
              method: "POST",
              path: "/init",
              body: { cb: "{{callback.hook.url}}", done: "{{callback.done.url}}" },
              expected: { status: 200 }
            },
            { id: "done", callback: { method: "POST", path: "/done", timeoutMs: 5000 }, expected: { status: 200 } },
            { id: "hook", callback: { method: "POST", path: "/hook", timeoutMs: 5000 }, expected: { status: 200 } }
          ]
        },
        expected: {},
        tolerance: {}
      }
    ]
  };
  const cbExported = exportContractTests(cbContract, { format: "node-test" });
  assert.match(cbExported.code, /rawReqUrl\.startsWith\("\/\/"\)/);
  assert.match(cbExported.code, /429,\s*\{\s*"Content-Type":\s*"application\/json",\s*"Connection":\s*"close"\s*\}/);

  // Live-execute the generated callback server by intercepting /init in our mock app server
  let doubleSlashStatus = 0;
  let overflowStatus = 0;
  let overflowCt = "";
  let overflowConn = "";
  const probeApp = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { cb?: string; done?: string };
      const hookUrl = body.cb || "";
      const doneUrl = body.done || "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      void (async () => {
        const u = new URL(hookUrl);
        // Probe //evil via raw socket so URL normalization doesn't strip //
        doubleSlashStatus = await new Promise<number>((resolve) => {
          const s = net.connect({ host: u.hostname, port: Number(u.port) }, () => {
            s.write(`POST //evil HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
          });
          let out = "";
          s.on("data", (d: Buffer) => { out += d.toString("latin1"); });
          s.on("end", () => {
            const m = /^HTTP\/1\.1\s+(\d{3})/.exec(out);
            resolve(m ? Number(m[1]) : 0);
          });
          s.on("error", () => resolve(0));
        });
        // Send 65 callbacks to /hook while `done` is still waiting (first 64 queue, 65th hits 429!)
        for (let i = 0; i < 65; i++) {
          const r = await fetch(hookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ seq: i })
          });
          if (i === 64) {
            overflowStatus = r.status;
            overflowCt = r.headers.get("content-type") || "";
            overflowConn = r.headers.get("connection") || "";
          }
        }
        // Now unblock `done` so `hook` consumes queued delivery #0 and completes cleanly
        await fetch(doneUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ done: true })
        });
      })();
    });
  });
  try {
    await withTempDir("rt-c9-cb-exec-", async (dir) => {
      const testFile = path.join(dir, "cb-exec.test.mjs");
      fs.writeFileSync(testFile, cbExported.code, "utf8");
      const runRes = await runNodeAsync(
        ["--test", testFile],
        dir,
        { ...process.env, VIBECODE_API_TARGET: probeApp.url }
      );
      assert.equal(runRes.status, 0, `stdout=${runRes.stdout}\nstderr=${runRes.stderr}`);
      assert.equal(doubleSlashStatus, 400);
      assert.equal(overflowStatus, 429);
      assert.match(overflowCt, /application\/json/i);
      assert.match(overflowConn, /close/i);
    });
  } finally {
    await probeApp.close();
  }
});

// ============================================================================
// 4. cli.ts, cache.ts, schema.ts, record-proxy.ts, mutation-audit.ts, mcp/server.ts, exporters
// ============================================================================

test("redteam/cli: multi-level intermediate symlink/junction outside cwd & tmpdir is blocked on diff --with and ingest --flow", async () => {
  await withTempDir("rt-c9-sym-ws-", async (wsDir) => {
    await withTempDir("rt-c9-sym-ext-", async (extDir) => {
      await withTempDir("rt-c9-sym-vault-", async (vaultDir) => {
        const realTargetDir = path.join(extDir, "real-target");
        const subDir = path.join(realTargetDir, "nested");
        fs.mkdirSync(subDir, { recursive: true });
        const validContract = makeDefaultContract({ name: "ext-c", domain: "cli", source: "node -v" });
        fs.writeFileSync(path.join(subDir, "contract.json"), JSON.stringify(validContract, null, 2), "utf8");
        fs.writeFileSync(path.join(subDir, "flow.json"), JSON.stringify({ steps: [{ id: "s1", path: "/ok" }] }), "utf8");

        const linkDir = path.join(extDir, "link-parent");
        const linkType = process.platform === "win32" ? "junction" : "dir";
        try {
          fs.symlinkSync(realTargetDir, linkDir, linkType);
        } catch (err: unknown) {
          // If Windows without symlink privilege and junction somehow fails, skip cleanly
          if ((err as NodeJS.ErrnoException)?.code === "EPERM") return;
          throw err;
        }

        // Write baseline contract inside workspace
        fs.mkdirSync(path.join(wsDir, ".vibecode"), { recursive: true });
        fs.writeFileSync(path.join(wsDir, ".vibecode", "contract.json"), JSON.stringify(validContract, null, 2), "utf8");

        const linkedContractPath = path.join(linkDir, "nested", "contract.json");
        const diffRes = runCliSync(["diff", "--with", linkedContractPath], wsDir, vaultDir);
        assert.equal(diffRes.status, 2, `diff stdout=${diffRes.stdout}\nstderr=${diffRes.stderr}`);
        assert.match(diffRes.stderr, /symbolic link|junction|CONTRACT_INVALID/i);

        const linkedFlowPath = path.join(linkDir, "nested", "flow.json");
        const ingestRes = runCliSync(["ingest", "--domain", "api", "--flow", linkedFlowPath], wsDir, vaultDir);
        assert.equal(ingestRes.status, 2, `ingest stdout=${ingestRes.stdout}\nstderr=${ingestRes.stderr}`);
        assert.match(ingestRes.stderr, /symbolic link|junction|CONTRACT_INVALID/i);
      });
    });
  });
});

test("redteam/cli: diff --with scrubs --var and VIBECODE_VAR_* secrets in both JSON and --pretty outputs", async () => {
  await withTempDir("rt-c9-diff-scrub-", async (dir) => {
    await withTempDir("rt-c9-diff-vault-", async (vaultDir) => {
      const cliVarSecret = "SECRET_CLI_VAR_ALPHA_9988";
      const envVarSecret = "SECRET_ENV_VAR_BETA_7766";
      const before = makeDefaultContract({ name: "c-before", domain: "cli", source: "node -v" });
      const after = makeDefaultContract({ name: "c-after", domain: "cli", source: "node -v" });
      after.invariants = [
        ...after.invariants,
        {
          id: "inv-added-secret",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: `runs with ${cliVarSecret} and ${envVarSecret}`,
          tags: ["cli"],
          input: { args: ["--flag", cliVarSecret, envVarSecret] },
          expected: { exitCode: 0, stdoutContains: [cliVarSecret, envVarSecret] },
          tolerance: {}
        }
      ];
      fs.mkdirSync(path.join(dir, ".vibecode"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".vibecode", "contract.json"), JSON.stringify(before, null, 2), "utf8");
      const afterPath = path.join(dir, "after.json");
      fs.writeFileSync(afterPath, JSON.stringify(after, null, 2), "utf8");

      const jsonRes = runCliSync(
        ["diff", "--with", afterPath, "--var", `MY_CLI_KEY=${cliVarSecret}`],
        dir,
        vaultDir,
        { VIBECODE_VAR_MY_ENV_KEY: envVarSecret }
      );
      assert.equal(jsonRes.status, 0, `stderr=${jsonRes.stderr}`);
      assert.equal(jsonRes.stdout.includes(cliVarSecret), false, "JSON diff leaked --var secret");
      assert.equal(jsonRes.stdout.includes(envVarSecret), false, "JSON diff leaked VIBECODE_VAR_* secret");

      const prettyRes = runCliSync(
        ["diff", "--with", afterPath, "--pretty", "--var", `MY_CLI_KEY=${cliVarSecret}`],
        dir,
        vaultDir,
        { VIBECODE_VAR_MY_ENV_KEY: envVarSecret }
      );
      assert.equal(prettyRes.status, 0, `stderr=${prettyRes.stderr}`);
      assert.equal(prettyRes.stdout.includes(cliVarSecret), false, "Pretty diff leaked --var secret");
      assert.equal(prettyRes.stdout.includes(envVarSecret), false, "Pretty diff leaked VIBECODE_VAR_* secret");
    });
  });
});

test("redteam/cache & image: ws(s):// targets bypass replay cache; wcagLevel aa vs aaa isolate cache keys and override exact mode", async () => {
  await withTempDir("rt-c9-cache-", async (dir) => {
    const inv: Invariant = {
      id: "inv-ws-cache",
      domain: "stream",
      type: "ws_protocol",
      severity: "hard",
      description: "ws",
      tags: ["stream"],
      input: { path: "/ws" },
      expected: {},
      tolerance: {}
    };
    const passRes: InvariantResult = {
      id: "inv-ws-cache",
      type: "ws_protocol",
      severity: "hard",
      status: "pass",
      score: 1,
      durationMs: 5
    };
    const store: ReplayCacheStore = { schemaVersion: "1", entries: {} };

    for (const liveUrl of ["ws://127.0.0.1:8080", "wss://example.com/ws", "http://127.0.0.1:8080"]) {
      assert.equal(computeTargetFingerprint(liveUrl, dir), null, `fingerprint for ${liveUrl}`);
      assert.equal(storeCachedResult(store, inv, { target: liveUrl, cwd: dir }, passRes), false);
      assert.equal(lookupCachedResult(store, inv, { target: liveUrl, cwd: dir }), null);
    }

    // wcagLevel AA vs AAA distinct fingerprints and cache keys
    fs.writeFileSync(path.join(dir, "app.txt"), "v1", "utf8");
    const fpDefault = computeTargetFingerprint("node -v", dir, {});
    const fpAA = computeTargetFingerprint("node -v", dir, { wcagLevel: "AA" });
    const fpAAA = computeTargetFingerprint("node -v", dir, { wcagLevel: "AAA" });
    assert.ok(fpDefault && fpAA && fpAAA);
    assert.notEqual(fpAA, fpAAA);
    assert.notEqual(fpDefault, fpAA);
    assert.notEqual(
      computeInvariantCacheKey(inv, fpAA, false),
      computeInvariantCacheKey(inv, fpAAA, false)
    );

    // Override mode: "exact" expected.wcagLevel in image_layout and image_perceptual
    const pngBuf = makeMediumContrastPngBuffer();
    const artifactsDir = path.join(dir, ".vibecode", "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });
    const refPath = path.join(artifactsDir, "ref.png");
    const candPath = path.join(dir, "cand.png");
    fs.writeFileSync(refPath, pngBuf);
    fs.writeFileSync(candPath, pngBuf);

    const imgLayoutInv: Invariant = {
      id: "inv-img-layout-wcag",
      domain: "image",
      type: "image_layout",
      severity: "soft",
      description: "layout wcag override",
      tags: ["image"],
      input: { referenceArtifact: "ref.png" },
      expected: { dimensions: { width: 64, height: 64 }, wcagLevel: "AA" },
      tolerance: {}
    };
    const imgPercInv: Invariant = {
      id: "inv-img-perc-wcag",
      domain: "image",
      type: "image_perceptual",
      severity: "soft",
      description: "perceptual wcag override",
      tags: ["image"],
      input: { referenceArtifact: "ref.png" },
      expected: { wcagLevel: "AA" },
      tolerance: {}
    };
    const imgContract: ContractV02 = {
      ...makeDefaultContract({ name: "img-wcag", domain: "image", source: "ref.png" }),
      artifacts: { root: ".vibecode/artifacts", files: { "ref.png": "ref.png" } },
      invariants: [imgLayoutInv, imgPercInv]
    };

    const reportAA = await verifyContract(imgContract, { target: candPath, cwd: dir, contract: imgContract, artifactsDir, mode: "exact", wcagLevel: "AA" });
    assert.equal(reportAA.results[0].status, "pass", `AA layout failures=${JSON.stringify(reportAA.results[0].failures)}`);
    assert.equal(reportAA.results[1].status, "pass", `AA perc failures=${JSON.stringify(reportAA.results[1].failures)}`);

    const reportAAA = await verifyContract(imgContract, { target: candPath, cwd: dir, contract: imgContract, artifactsDir, mode: "exact", wcagLevel: "AAA" });
    assert.equal(reportAAA.results[0].status, "fail", "AAA override must fail medium contrast in exact mode layout");
    assert.equal(reportAAA.results[1].status, "fail", "AAA override must fail medium contrast in exact mode perceptual");
  });
});

test("redteam/cli & mcp: --wcag-level invalid values exit 2 CONFIG_INVALID across verify/run/watch/compare and MCP", async () => {
  await withTempDir("rt-c9-wcag-cli-", async (dir) => {
    await withTempDir("rt-c9-wcag-vault-", async (vaultDir) => {
      const c = makeDefaultContract({ name: "wcag-cli", domain: "cli", source: "node -v" });
      fs.mkdirSync(path.join(dir, ".vibecode"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".vibecode", "contract.json"), JSON.stringify(c, null, 2), "utf8");

      const cmds = [
        ["verify", "--target", "node -v"],
        ["run", "--target", "node -v", "--dry-run"],
        ["watch", "--target", "node -v"],
        ["compare", "--ref", "node -v", "--target", "node -v"]
      ];
      const badFlagCombos = [
        ["--wcag-level"],
        ["--wcag-level", "bogus"],
        ["--wcag-level="],
        ["--wcag-level", "aa", "--wcag-level", "aaa"]
      ];

      for (const cmd of cmds) {
        for (const badFlags of badFlagCombos) {
          const res = runCliSync([...cmd, ...badFlags], dir, vaultDir);
          assert.equal(res.status, 2, `cmd=${cmd.join(" ")} flags=${badFlags.join(" ")} stdout=${res.stdout} stderr=${res.stderr}`);
          assert.match(res.stderr, /CONFIG_INVALID/);
        }
      }

      // Case-insensitive valid values normalize properly
      assert.equal(normalizeWcagLevel("aa"), "AA");
      assert.equal(normalizeWcagLevel("AAA"), "AAA");
      assert.throws(() => normalizeWcagLevel("bogus"), /Invalid WCAG level/);

      // MCP vibecode_verify and vibecode_compare reject invalid wcagLevel with CONFIG_INVALID
      const srv = createMcpServer({ cwd: dir });
      for (const toolName of ["vibecode_verify", "vibecode_compare"] as const) {
        for (const badVal of ["bogus", "", 123, true]) {
          const msg = (await srv.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: toolName,
              arguments: toolName === "vibecode_verify"
                ? { target: "node -v", wcagLevel: badVal }
                : { ref: "node -v", target: "node -v", wcagLevel: badVal }
            }
          })) as { result?: { structuredContent?: { error?: { code?: string } } } } | null;
          const structured = msg?.result?.structuredContent;
          assert.equal(structured?.error?.code, "CONFIG_INVALID", `${toolName} wcagLevel=${String(badVal)}`);
        }
      }
    });
  });
});

test("redteam/schema: queryJsonPath returns blocked: true for prototype paths even on null or primitives", () => {
  for (const target of [null, undefined, 42, "hello", true, { a: 1 }, {}]) {
    for (const expr of [
      "$.__proto__",
      "$.missing.__proto__",
      "$['constructor']",
      "$.a.prototype",
      "$.missing.constructor.prototype"
    ]) {
      const res = queryJsonPath(target, expr);
      assert.equal(res.found, false, `expr=${expr}`);
      assert.equal(res.value, undefined, `expr=${expr}`);
      assert.equal(res.blocked, true, `expected blocked:true for target=${String(target)} expr=${expr}`);
    }
  }
});

test("redteam/exporters: [REQ-M2T-013] writeLoadSuite & writeHarArchive populate outPath and reject invalid paths with CONTRACT_INVALID", async () => {
  await withTempDir("rt-c9-exp-out-", async (dir) => {
    await withTempDir("rt-c9-exp-vault-", async (vaultDir) => {
      await withVaultEnv(vaultDir, async () => {
        const c = makeDefaultContract({ name: "exp-out", domain: "api", source: "http://127.0.0.1:8080" });
        c.invariants = [
          {
            id: "inv-get",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "get health",
            tags: ["api"],
            input: { method: "GET", path: "/health" },
            expected: { status: 200 },
            tolerance: {}
          }
        ];

        const loadOut = path.join(dir, "suite.k6.js");
        const loadRes = writeLoadSuite(c, loadOut, { format: "k6" });
        assert.equal(loadRes.outPath, path.resolve(loadOut));
        assert.match(formatPrettyLoadExport(loadRes), /suite\.k6\.js/);

        const harOut = path.join(dir, "archive.har");
        const harRes = writeHarArchive(c, harOut);
        assert.equal(harRes.outPath, path.resolve(harOut));
        assert.match(formatPrettyHarExport(harRes), /archive\.har/);

        const subDir = path.join(dir, "a-directory");
        fs.mkdirSync(subDir);
        const vaultTarget = path.join(vaultDir, "leak.txt");

        for (const badPath of ["", "   ", "bad\0name.txt", subDir, vaultTarget]) {
          assert.throws(
            () => writeLoadSuite(c, badPath),
            (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
            `writeLoadSuite badPath=${badPath}`
          );
          assert.throws(
            () => writeHarArchive(c, badPath),
            (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID",
            `writeHarArchive badPath=${badPath}`
          );
        }
      });
    });
  });
});

test("redteam/mcp: vibecode_ingest & vibecode_lock reject __proto__, vault paths, and SSRF URLs in flow/routes/holdoutRoutes", async () => {
  await withTempDir("rt-c9-mcp-sec-", async (dir) => {
    await withTempDir("rt-c9-mcp-vault-", async (vaultDir) => {
      await withVaultEnv(vaultDir, async () => {
        const srv = createMcpServer({ cwd: dir });
        const call = async (name: string, args: Record<string, unknown>) => {
          const msg = (await srv.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args }
          })) as { result?: { structuredContent?: { ok?: boolean; error?: { code?: string; message?: string } } } } | null;
          return msg?.result?.structuredContent;
        };

        const protoFlow = JSON.parse('{"steps":[{"id":"s1","path":"/ok","__proto__":{"polluted":true}}]}');
        const rProto = await call("vibecode_ingest", { domain: "api", flow: protoFlow });
        assert.equal(rProto?.ok, false);
        assert.equal(rProto?.error?.code, "CONTRACT_INVALID");

        const rVaultRoute = await call("vibecode_ingest", {
          domain: "api",
          flow: { steps: [{ id: "s1", path: "/ok" }] },
          routes: [path.join(vaultDir, "holdouts.json")]
        });
        assert.equal(rVaultRoute?.ok, false);
        assert.equal(rVaultRoute?.error?.code, "CONTRACT_INVALID");

        const rSsrfRoute = await call("vibecode_ingest", {
          domain: "api",
          flow: { steps: [{ id: "s1", path: "/ok" }] },
          routes: ["http://169.254.169.254/latest/meta-data/"]
        });
        assert.equal(rSsrfRoute?.ok, false);
        assert.equal(rSsrfRoute?.error?.code, "CONTRACT_INVALID");

        const rSsrfFlow = await call("vibecode_ingest", {
          domain: "api",
          flow: { steps: [{ id: "s1", url: "http://169.254.169.254/latest/meta-data/" }] }
        });
        assert.equal(rSsrfFlow?.ok, false);
        assert.equal(rSsrfFlow?.error?.code, "CONTRACT_INVALID");

        // Probe SSRF in holdoutRoutes and flow.finallySteps on ingest & lock
        const rSsrfHoldoutIngest = await call("vibecode_ingest", {
          domain: "api",
          flow: { steps: [{ id: "s1", path: "/ok" }] },
          holdoutRoutes: ["http://169.254.169.254/latest/meta-data/"]
        });
        assert.equal(rSsrfHoldoutIngest?.ok, false, "vibecode_ingest must reject SSRF URL in holdoutRoutes");
        assert.equal(rSsrfHoldoutIngest?.error?.code, "CONTRACT_INVALID");

        const rSsrfFinallyIngest = await call("vibecode_ingest", {
          domain: "api",
          force: true,
          flow: {
            steps: [{ id: "s1", path: "/ok" }],
            finallySteps: [{ id: "f1", path: "http://169.254.169.254/latest/meta-data/" }]
          }
        });
        assert.equal(rSsrfFinallyIngest?.ok, false, "vibecode_ingest must reject SSRF URL in flow.finallySteps");
        assert.equal(rSsrfFinallyIngest?.error?.code, "CONTRACT_INVALID");

        const rVaultHoldoutLock = await call("vibecode_lock", {
          domain: "web",
          source: "http://127.0.0.1:8080",
          holdoutRoutes: ["~/.vibecode-vault/abc/holdouts.json"]
        });
        assert.equal(rVaultHoldoutLock?.ok, false);
        assert.equal(rVaultHoldoutLock?.error?.code, "CONTRACT_INVALID");

        const rSsrfHoldoutLock = await call("vibecode_lock", {
          domain: "web",
          source: "http://127.0.0.1:8080",
          holdoutRoutes: ["http://169.254.169.254/latest/meta-data/"]
        });
        assert.equal(rSsrfHoldoutLock?.ok, false, "vibecode_lock must reject SSRF URL in holdoutRoutes");
        assert.equal(rSsrfHoldoutLock?.error?.code, "CONTRACT_INVALID");

        assertObjectPrototypeClean("mcp ingest/lock");
      });
    });
  });
});

test("redteam/record-proxy: abrupt upstream stream TCP close without end flushes partial exchange cleanly", async () => {
  await withTempDir("rt-c9-proxy-", async (dir) => {
    // Raw TCP upstream that sends SSE headers + 1 chunk, then destroys socket (no 0\r\n\r\n chunked end)
    const tcpServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
        );
        const chunk = 'data: {"partial":true}\n\n';
        socket.write(`${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n`);
        setTimeout(() => {
          socket.destroy();
        }, 25);
      });
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", () => resolve()));
    const upstreamAddr = tcpServer.address() as AddressInfo;

    const outHar = path.join(dir, "recorded.har");
    const proxy = await startRecordingProxy({
      upstream: `http://127.0.0.1:${upstreamAddr.port}`,
      outPath: outHar,
      cwd: dir
    });
    try {
      const clientRes = await new Promise<string>((resolve) => {
        const req = http.get(`${proxy.url}/stream`, (res) => {
          let buf = "";
          res.on("data", (d: Buffer) => { buf += d.toString("utf8"); });
          res.on("end", () => resolve(buf));
          res.on("close", () => resolve(buf));
          res.on("error", () => resolve(buf));
        });
        req.on("error", () => resolve(""));
      });
      assert.match(clientRes, /partial/);
      // Give proxy a tick to process upstreamRes close
      await new Promise((r) => setTimeout(r, 80));
      const summary = await proxy.close("closed");
      assert.equal(summary.recordedCount, 1);
      const har = JSON.parse(fs.readFileSync(outHar, "utf8")) as {
        log: { entries: Array<{ response: { content: { text: string } }; comment?: string }> };
      };
      assert.equal(har.log.entries.length, 1);
      assert.match(har.log.entries[0].response.content.text, /"partial":true/);
    } finally {
      await proxy.close("closed").catch(() => {});
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  });
});

test("redteam/mutation-audit: handles android_app and android_visual cleanly without generic unknown fallback", () => {
  const contract: ContractV02 = {
    ...makeDefaultContract({ name: "android-audit", domain: "android", source: "com.example.app" }),
    invariants: [
      {
        id: "inv-and-app-weak",
        domain: "android",
        type: "android_app",
        severity: "hard",
        description: "weak android app",
        tags: ["android"],
        input: { packageName: "com.example.app" },
        expected: {},
        tolerance: {}
      },
      {
        id: "inv-and-app-strong",
        domain: "android",
        type: "android_app",
        severity: "hard",
        description: "strong android app",
        tags: ["android"],
        input: { packageName: "com.example.app" },
        expected: {
          packageInstalled: true,
          noFatalCrash: true,
          uiTexts: ["Welcome Dashboard"]
        },
        tolerance: {}
      },
      {
        id: "inv-and-vis-weak",
        domain: "android",
        type: "android_visual",
        severity: "soft",
        description: "weak android visual",
        tags: ["android"],
        input: { packageName: "com.example.app" },
        expected: {},
        tolerance: { minSSIM: 0.5 }
      },
      {
        id: "inv-and-vis-strong",
        domain: "android",
        type: "android_visual",
        severity: "soft",
        description: "strong android visual",
        tags: ["android"],
        input: { packageName: "com.example.app" },
        expected: { nonBlank: true, dimensions: { width: 1080, height: 1920 }, wcagLevel: "AA" },
        tolerance: { minSSIM: 0.9 }
      }
    ]
  };

  const report = auditContractStrength(contract);
  assert.equal(report.invariants.length, 4);
  const weakApp = report.invariants.find((i) => i.id === "inv-and-app-weak")!;
  const strongApp = report.invariants.find((i) => i.id === "inv-and-app-strong")!;
  const weakVis = report.invariants.find((i) => i.id === "inv-and-vis-weak")!;
  const strongVis = report.invariants.find((i) => i.id === "inv-and-vis-strong")!;

  assert.equal(weakApp.risks.some((r) => r.code === "NO_ASSERTIONS"), true);
  assert.equal(weakVis.risks.some((r) => r.code === "VISUAL_PERMISSIVE_THRESHOLD"), true);
  assert.equal(strongApp.score > weakApp.score, true);
  assert.equal(strongVis.score > weakVis.score, true);
  assert.equal(strongApp.risks.some((r) => r.code === "UNKNOWN_TYPE"), false);
  assert.equal(strongVis.risks.some((r) => r.code === "UNKNOWN_TYPE"), false);
});
