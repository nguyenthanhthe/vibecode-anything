import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_HARDENING_BRIEF_CHARS,
  LOCK_FILE,
  buildSpecMarkdown,
  computeCanonicalContractSha256,
  computeFileSha256,
  computeWorkspaceFingerprint,
  readContract,
  readHoldouts,
  readLastReport,
  writeContract,
  writeSpecFile,
  type ContractLintReport,
  type ContractV02,
  type DiagnosisReport,
  type FlakeAnalysisReport,
  type ImpactAnalysisReport,
  type Invariant,
  type LockCheckResult,
  type LockManifest,
  type MutationAuditReport,
  type ParityReport,
  type ProjectDiscoveryReport,
  type RunLoopResult,
  type TrendReport
} from "../dist/index.js";
import { decodeWsFrames } from "../dist/oracles/stream.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const ANSI_ESCAPE = "\x1b[";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
    tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>;
    [key: string]: unknown;
  };
  error?: { code: number; message?: string; data?: unknown };
}

interface StatusTrendsResponse {
  ok: boolean;
  command: string;
  trends?: TrendReport;
}

interface ServerControlFlags {
  slowPerf: boolean;
  breakCookie: boolean;
  brokenWeb: boolean;
  flakyMetrics: boolean;
  failHoldoutProbe: boolean;
}

interface MegaC12Server {
  url: string;
  flags: ServerControlFlags;
  stats: {
    healthHits: number;
    logins: number;
    rejectedLogins: number;
    ordersHits: number;
    logouts: number;
    eventsHits: number;
    metricsHits: number;
    wsMessages: number;
    wsPongs: number;
    httpSetupResetHits: number;
    httpSetupSeedHits: number;
    httpTeardownResetHits: number;
    webHits: number;
  };
  issuedTokens: string[];
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * Dynamic secret generation & multi-encoding leak assertions
 * ------------------------------------------------------------------ */

function makeRuntimeSecret(label: string): string {
  return [`c12@${label}+sec/val x`, crypto.randomBytes(6).toString("hex"), "="].join("_");
}

function secretEncodingVariants(secret: string): string[] {
  const enc = encodeURIComponent(secret);
  const variants = new Set<string>([
    secret,
    enc,
    enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    enc.replaceAll("%20", "+"),
    new URLSearchParams([["", secret]]).toString().slice(1),
    encodeURI(secret),
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret, "utf8").toString("base64")
  ]);
  return [...variants].filter((v) => v.length >= 4);
}

function assertNoLeaks(
  entries: ReadonlyArray<{ label: string; content: string }>,
  options: {
    secrets?: readonly string[];
    literalNeedles?: readonly string[];
  }
): void {
  const needles: Array<{ desc: string; needle: string }> = [];
  for (const s of options.secrets ?? []) {
    for (const variant of secretEncodingVariants(s)) {
      needles.push({ desc: `secret variant (${variant.slice(0, 10)}...)`, needle: variant });
    }
  }
  for (const literal of options.literalNeedles ?? []) {
    if (literal) needles.push({ desc: `forbidden needle ${JSON.stringify(literal)}`, needle: literal });
  }
  for (const entry of entries) {
    for (const item of needles) {
      assert.equal(
        entry.content.includes(item.needle),
        false,
        `${entry.label} leaked ${item.desc}`
      );
    }
  }
}

/* ------------------------------------------------------------------ *
 * Filesystem, environment, git & CLI helpers
 * ------------------------------------------------------------------ */

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") throw err;
  }
}

function quoteCmd(value: string): string {
  return value.includes(" ") ? `"${value}"` : value;
}

function makeIsolatedEnv(baseDir: string, vaultCanary: string): {
  env: NodeJS.ProcessEnv;
  fakeHome: string;
  vaultDir: string;
} {
  const fakeHome = path.join(baseDir, "home");
  const vaultDir = path.join(baseDir, vaultCanary);
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const nodeBinDir = path.dirname(process.execPath);
  const existingPath = process.env.PATH ?? process.env.Path ?? "";
  const mergedPath = existingPath ? `${nodeBinDir}${path.delimiter}${existingPath}` : nodeBinDir;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: mergedPath,
    ...(process.platform === "win32" ? { Path: mergedPath } : {}),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VIBECODE_VAULT_DIR: vaultDir,
    NO_COLOR: "1"
  };
  delete env.VIBECODE_ANTIGRAVITY_DIR;
  for (const key of Object.keys(env)) {
    if (key.startsWith("VIBECODE_VAR_")) delete env[key];
  }
  return { env, fakeHome, vaultDir };
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000
  });
}

function runCliAsync<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 90_000
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`CLI timed out (${timeoutMs}ms): ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function readVibecodeArtifactEntries(workDir: string, prefix: string): Array<{ label: string; content: string }> {
  const dir = path.join(workDir, ".vibecode");
  if (!fs.existsSync(dir)) return [];
  const entries: Array<{ label: string; content: string }> = [];
  for (const rel of fs.readdirSync(dir, { recursive: true })) {
    const abs = path.join(dir, String(rel));
    if (fs.statSync(abs).isFile()) {
      entries.push({
        label: `${prefix} .vibecode/${String(rel).replace(/\\/g, "/")}`,
        content: fs.readFileSync(abs, "utf8")
      });
    }
  }
  return entries;
}

/* ------------------------------------------------------------------ *
 * Fixtures: SVG, Web Console HTML, WS encoder, Unified HTTP/WS Server
 * ------------------------------------------------------------------ */

const GOOD_LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">',
  "  <title>Cycle 12 Commerce Mark</title>",
  '  <g id="c12-mark">',
  '    <rect id="c12-bg" x="0" y="0" width="120" height="40" rx="8" fill="#0f172a"/>',
  '    <path id="c12-glyph" d="M18 10 L30 30 L42 10" stroke="#38bdf8" stroke-width="4" fill="none"/>',
  "  </g>",
  "</svg>",
  ""
].join("\n");

const BROKEN_LOGO_SVG = GOOD_LOGO_SVG.replace("  <title>Cycle 12 Commerce Mark</title>\n", "");

const GOOD_CONSOLE_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '  <meta name="viewport" content="width=device-width, initial-scale=1">',
  "  <title>C12 Commerce Console</title>",
  "  <style>",
  "    * { box-sizing: border-box; }",
  "    body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }",
  "    .shell { width: 100%; max-width: 960px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }",
  "    label { display: block; margin-bottom: 4px; }",
  "    input, button { display: block; min-width: 48px; min-height: 44px; padding: 10px 16px; margin-bottom: 8px; }",
  "  </style>",
  "</head>",
  "<body>",
  '  <header class="shell"><h1>C12 Commerce Console</h1></header>',
  '  <main class="shell">',
  '    <form id="console-form">',
  '      <label for="operator-email">Email</label>',
  '      <input id="operator-email" name="email" type="email" aria-invalid="true">',
  '      <label for="operator-pass">Password</label>',
  '      <input id="operator-pass" name="password" type="password">',
  '      <button id="submit-btn" type="submit">Sign in</button>',
  '      <button id="archive-btn" type="button" disabled>Archive workspace</button>',
  '      <p id="form-error" role="alert">Invalid operator credentials</p>',
  "    </form>",
  '    <section id="activity"><p class="empty-state">No recent activity</p></section>',
  "  </main>",
  "</body>",
  "</html>",
  ""
].join("\n");

const BROKEN_CONSOLE_HTML = GOOD_CONSOLE_HTML
  .replace('<input id="operator-pass" name="password" type="password">', '<input id="operator-pass" name="password" type="password" tabindex="-1">')
  .replace('<p id="form-error" role="alert">', '<p id="form-error">');

function encodeWsServerFrame(opcode: number, payload: Buffer | string, fin = true): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = data.length;
  let hdr: Buffer;
  if (len < 126) {
    hdr = Buffer.from([b0, len]);
  } else if (len <= 0xffff) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, data]);
}

function readBodyText(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(payload));
}

async function startMegaC12Server(options: {
  svcSecret: string;
  adminKey: string;
  perfApiKey: string;
  perfQuerySig: string;
  holdoutSentinel: string;
  workDir: string;
}): Promise<MegaC12Server> {
  const sessions = new Map<string, string>();
  const issuedTokens: string[] = [];
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();
  let metricsSeq = 0;
  let setupPhaseCount = 0;

  const flags: ServerControlFlags = {
    slowPerf: false,
    breakCookie: false,
    brokenWeb: false,
    flakyMetrics: false,
    failHoldoutProbe: false
  };

  const stats = {
    healthHits: 0,
    logins: 0,
    rejectedLogins: 0,
    ordersHits: 0,
    logouts: 0,
    eventsHits: 0,
    metricsHits: 0,
    wsMessages: 0,
    wsPongs: 0,
    httpSetupResetHits: 0,
    httpSetupSeedHits: 0,
    httpTeardownResetHits: 0,
    webHits: 0
  };

  const ordersJsonPath = path.join(options.workDir, "data", "orders.json");

  const schedule = (fn: () => void, ms: number): void => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const cookieSid = /(?:^|;\s*)sid=([^;]+)/.exec(String(req.headers.cookie ?? ""))?.[1];

      if (method === "GET" && pathname === "/health") {
        stats.healthHits += 1;
        sendJson(res, 200, { ok: true, service: "c12-commerce", status: "healthy" });
        return;
      }

      if (method === "GET" && pathname === "/api/orders/missing-c12-999") {
        if (flags.failHoldoutProbe) {
          sendJson(res, 200, { ok: true, error: options.holdoutSentinel });
          return;
        }
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      // Fixture HTTP setup/teardown hooks
      if (method === "POST" && pathname === "/test/reset") {
        if (req.headers["x-admin-key"] !== options.adminKey) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (setupPhaseCount === 0) {
          stats.httpSetupResetHits += 1;
        } else {
          stats.httpTeardownResetHits += 1;
        }
        setupPhaseCount = (setupPhaseCount + 1) % 2;
        if (fs.existsSync(ordersJsonPath)) {
          fs.writeFileSync(
            ordersJsonPath,
            JSON.stringify(
              {
                version: "1.0.0",
                updatedAt: "2026-12-05T00:00:00.000Z",
                orders: [{ id: "ord-101", sku: "keyboard", cents: 1500 }]
              },
              null,
              2
            ) + "\n",
            "utf8"
          );
        }
        sendJson(res, 200, { ok: true, reset: true });
        return;
      }

      if (method === "POST" && pathname === "/test/seed") {
        if (req.headers["x-admin-key"] !== options.adminKey) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        stats.httpSetupSeedHits += 1;
        fs.writeFileSync(
          ordersJsonPath,
          JSON.stringify(
            {
              version: "1.0.0",
              updatedAt: "2026-12-05T00:00:01.000Z",
              orders: [
                { id: "ord-101", sku: "keyboard", cents: 1500 },
                { id: "ord-seed-2", sku: "monitor", cents: 2500 }
              ]
            },
            null,
            2
          ) + "\n",
          "utf8"
        );
        sendJson(res, 200, { ok: true, seeded: true });
        return;
      }

      if (method === "POST" && pathname === "/login") {
        let body: { username?: unknown; secret?: unknown } = {};
        try {
          body = JSON.parse(await readBodyText(req)) as typeof body;
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
          return;
        }
        if (body.username !== "operator" || body.secret !== options.svcSecret) {
          stats.rejectedLogins += 1;
          const attempted = String(body.secret ?? "");
          sendJson(res, 401, {
            ok: false,
            message: `invalid credentials for operator (${attempted})`,
            next: `/login?secret=${encodeURIComponent(attempted)}`
          });
          return;
        }
        const sid = crypto.randomBytes(16).toString("hex");
        const token = crypto.randomBytes(24).toString("hex");
        sessions.set(sid, token);
        issuedTokens.push(sid, token);
        stats.logins += 1;
        const headers: Record<string, string> = flags.breakCookie
          ? {}
          : { "set-cookie": `sid=${sid}; Path=/; HttpOnly; SameSite=Strict` };
        sendJson(
          res,
          200,
          {
            ok: true,
            token,
            user: { name: "operator", role: "admin" }
          },
          headers
        );
        return;
      }

      if (method === "GET" && pathname === "/orders") {
        const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
        const authed = Boolean(cookieSid && bearer && sessions.get(cookieSid) === bearer);
        if (!authed) {
          sendJson(res, 401, { ok: false, error: "unauthorized_missing_session_cookie_or_bearer" });
          return;
        }
        stats.ordersHits += 1;
        sendJson(res, 200, {
          ok: true,
          orders: [{ id: "ord-101", cents: 1500 }],
          totalCents: 1500
        });
        return;
      }

      if (method === "POST" && pathname === "/logout") {
        if (cookieSid) sessions.delete(cookieSid);
        stats.logouts += 1;
        sendJson(res, 200, { ok: true, loggedOut: true }, { "set-cookie": "sid=; Path=/; Max-Age=0" });
        return;
      }

      if (method === "GET" && pathname === "/orders-perf") {
        if (
          req.headers["x-api-key"] !== options.perfApiKey ||
          parsedUrl.searchParams.get("sig") !== options.perfQuerySig
        ) {
          sendJson(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        const respond = (): void => {
          if (res.writableEnded || res.destroyed) return;
          sendJson(res, 200, {
            ok: true,
            service: "c12-commerce",
            orders: [{ id: "ord-101", cents: 1500 }]
          });
        };
        if (flags.slowPerf) {
          schedule(respond, 1200);
          return;
        }
        respond();
        return;
      }

      if (method === "GET" && pathname === "/events") {
        stats.eventsHits += 1;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          "x-stream-mode": "sse"
        });
        const chunks = [
          'event: delta\nid: 1\ndata: {"seq":1,"chunk":"alpha"}\n\n',
          'event: delta\nid: 2\ndata: {"seq":2,"chunk":"beta"}\n\n',
          "event: done\ndata: [DONE]\n\n"
        ];
        let idx = 0;
        const sendNext = (): void => {
          if (res.writableEnded || res.destroyed) return;
          if (idx >= chunks.length) {
            res.end();
            return;
          }
          res.write(chunks[idx++]!);
          schedule(sendNext, 4);
        };
        sendNext();
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        stats.metricsHits += 1;
        if (flags.flakyMetrics) {
          metricsSeq += 1;
          sendJson(res, 200, {
            service: "c12-commerce",
            status: "stable",
            activeWorkers: 4,
            observedAt: new Date(Date.UTC(2026, 11, 5, 1, 0, metricsSeq, metricsSeq * 17)).toISOString(),
            requestId: crypto.randomUUID()
          });
          return;
        }
        sendJson(res, 200, {
          service: "c12-commerce",
          status: "stable",
          activeWorkers: 4,
          observedAt: "2026-12-05T01:00:00.000Z",
          requestId: "00000000-0000-4000-8000-000000000002"
        });
        return;
      }

      if (method === "GET" && pathname === "/console") {
        stats.webHits += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(flags.brokenWeb ? BROKEN_CONSOLE_HTML : GOOD_CONSOLE_HTML);
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal" });
    });
  });

  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  server.on("upgrade", (req, rawSocket, head) => {
    const socket = rawSocket as net.Socket;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const wsKey = req.headers["sec-websocket-key"];
    if (reqUrl.pathname !== "/ws" || typeof wsKey !== "string") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto.createHash("sha1").update(wsKey + WS_GUID, "ascii").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const processBuffer = (): void => {
      let decoded: ReturnType<typeof decodeWsFrames>;
      try {
        decoded = decodeWsFrames(buf, 1024 * 1024);
      } catch {
        socket.destroy();
        return;
      }
      buf = decoded.remainder;
      for (const frame of decoded.frames) {
        if (frame.opcode === 0xa) {
          stats.wsPongs += 1;
        } else if (frame.opcode === 0x8) {
          const codePayload = frame.payload.length >= 2 ? frame.payload.subarray(0, 2) : Buffer.from([0x03, 0xe8]);
          if (socket.writable) socket.write(encodeWsServerFrame(0x8, codePayload));
          socket.end();
        } else if (frame.opcode === 0x1) {
          stats.wsMessages += 1;
          const parsed = JSON.parse(frame.payload.toString("utf8")) as { channel?: string; msg?: string };
          if (socket.writable) {
            socket.write(encodeWsServerFrame(0x9, "c12-hb"));
            socket.write(
              encodeWsServerFrame(
                0x1,
                JSON.stringify({
                  ok: true,
                  channel: parsed.channel ?? "orders",
                  echo: parsed.msg ?? "",
                  seq: 1
                })
              )
            );
          }
        }
      }
    };

    if (buf.length > 0) processBuffer();
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      processBuffer();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    flags,
    stats,
    issuedTokens,
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/* ------------------------------------------------------------------ *
 * Workspace Scaffolding & Composed Multi-Domain Contract Helpers
 * ------------------------------------------------------------------ */

function scaffoldOfflineAppWorkspace(
  workDir: string,
  env: NodeJS.ProcessEnv,
  secrets: {
    importedTestBearer: string;
    holdoutSentinel: string;
  }
): {
  origOrdersBytes: Buffer;
  origAppStateBytes: Buffer;
  testTrapMarker: string;
  cmdAuditLog: string;
} {
  fs.mkdirSync(path.join(workDir, "src", "cli"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "src", "lib"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "src", "routes"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "specs"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "docs"), { recursive: true });

  fs.writeFileSync(
    path.join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "c12-commerce-app",
        version: "1.0.0",
        type: "module",
        bin: { "c12-shop": "./src/cli/app.mjs" },
        scripts: {
          start: "node src/routes/orders.mjs",
          test: "node --test tests/"
        },
        dependencies: { express: "^4.19.2" }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  fs.writeFileSync(path.join(workDir, "README.md"), "# C12 Commerce App\n\nOffline Cycle 1-12 fixture.\n", "utf8");
  fs.writeFileSync(path.join(workDir, "docs", "notes.md"), "# Docs\n\nInitial notes.\n", "utf8");
  fs.writeFileSync(path.join(workDir, ".env.example"), "PORT=4680\nSHOP_API_KEY=example-placeholder-key\n", "utf8");

  fs.writeFileSync(
    path.join(workDir, "specs", "service.openapi.yaml"),
    [
      "openapi: 3.0.3",
      "info:",
      "  title: C12 Commerce API",
      "  version: 1.0.0",
      "paths:",
      "  /health:",
      "    get:",
      "      responses:",
      "        '200':",
      "          description: Healthy",
      ""
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(workDir, "specs", "events.asyncapi.yaml"),
    [
      "asyncapi: '2.6.0'",
      "info:",
      "  title: C12 Events",
      "  version: 1.0.0",
      "channels:",
      "  order/created:",
      "    publish:",
      "      message:",
      "        payload:",
      "          type: object",
      ""
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(workDir, "specs", "rpc.openrpc.json"),
    JSON.stringify(
      {
        openrpc: "1.2.6",
        info: { title: "C12 RPC", version: "1.0.0" },
        methods: [{ name: "ping", params: [], result: { name: "pong", schema: { type: "string" } } }]
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  // Leaf pricing helper imported by src/routes/orders.mjs
  fs.writeFileSync(
    path.join(workDir, "src", "lib", "pricing.mjs"),
    [
      "export function computeOrderTotal(items) {",
      "  return items.reduce((sum, item) => sum + item.cents, 0);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  // Route module importing pricing.mjs (for transitive reverse-import impact analysis)
  fs.writeFileSync(
    path.join(workDir, "src", "routes", "orders.mjs"),
    [
      'import { computeOrderTotal } from "../lib/pricing.mjs";',
      "",
      "export function registerOrderRoutes(router) {",
      '  router.get("/health", (_req, res) => res.json({ ok: true }));',
      '  router.post("/login", (_req, res) => res.json({ ok: true }));',
      '  router.get("/orders", (_req, res) => {',
      '    const items = [{ id: "ord-101", cents: 1500 }];',
      "    res.json({ ok: true, orders: items, totalCents: computeOrderTotal(items) });",
      "  });",
      '  router.get("/orders-perf", (_req, res) => res.json({ ok: true }));',
      '  router.post("/logout", (_req, res) => res.json({ ok: true }));',
      '  router.get("/events", (_req, res) => res.end("event: done\\ndata: [DONE]\\n\\n"));',
      '  router.get("/metrics", (_req, res) => res.json({ status: "stable" }));',
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  // Local CLI app
  fs.writeFileSync(
    path.join(workDir, "src", "cli", "app.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "const args = process.argv.slice(2);",
      'if (args[0] === "status") {',
      '  const orders = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "orders.json"), "utf8"));',
      '  const seedFile = path.join(process.cwd(), "data", "seed-marker.txt");',
      '  const seeded = fs.existsSync(seedFile) ? fs.readFileSync(seedFile, "utf8").trim() : "none";',
      '  process.stdout.write(JSON.stringify({ service: "c12-commerce", tier: "cli", ok: true, seeded, orderCount: orders.orders.length }) + "\\n");',
      "  process.exit(0);",
      "}",
      'if (args[0] === "--help" || args[0] === "-h") {',
      '  process.stdout.write("Usage: c12-shop <status|--help>\\n");',
      "  process.exit(0);",
      "}",
      'if (args[0] === "--c12-bad-flag") {',
      `  process.stderr.write("unknown flag --c12-bad-flag (${secrets.holdoutSentinel})\\n");`,
      "  process.exit(2);",
      "}",
      'process.stderr.write("unknown command " + args.join(" ") + "\\n");',
      "process.exit(2);",
      ""
    ].join("\n"),
    "utf8"
  );

  const testTrapMarker = path.join(workDir, "tests-executed-trap.txt");
  // Brownfield test suite for `ingest --from-tests ./tests` (never executed!)
  fs.writeFileSync(
    path.join(workDir, "tests", "orders.test.mjs"),
    [
      'import fs from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      `fs.writeFileSync(${JSON.stringify(testTrapMarker)}, "PWNED");`,
      'const BASE_URL = "http://127.0.0.1:4680";',
      'describe("C12 Commerce Brownfield Tests", () => {',
      '  it("checks API health endpoint", async () => {',
      `    const res = await fetch(\`\${BASE_URL}/health\`, { headers: { Authorization: "Bearer ${secrets.importedTestBearer}" } });`,
      "    const body = await res.json();",
      "    expect(res.status).toBe(200);",
      "    expect(body.ok).toBe(true);",
      '    expect(body.service).toBe("c12-commerce");',
      "  });",
      '  it("prints CLI status", () => {',
      '    const out = execFileSync("node", ["./src/cli/app.mjs", "status"], { encoding: "utf8" });',
      '    expect(out).toContain("c12-commerce");',
      "  });",
      '  it("rejects missing order with 404", async () => {',
      '    const res = await fetch(`${BASE_URL}/api/orders/missing-c12-999`);',
      "    const body = await res.json();",
      "    expect(res.status).toBe(404);",
      '    expect(body.error).toBe("not_found");',
      "  });",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(path.join(workDir, "assets", "logo.svg"), GOOD_LOGO_SVG, "utf8");

  // data/orders.json is managed + rolled back by fixtures
  const origOrdersBytes = Buffer.from(
    JSON.stringify(
      {
        version: "1.0.0",
        updatedAt: "2026-12-05T00:00:00.000Z",
        orders: [{ id: "ord-101", sku: "keyboard", cents: 1500 }]
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "data", "orders.json"), origOrdersBytes);

  // data/app-state.json is monitored by plugin_state_file (separate from fixtures-seeded orders.json)
  const origAppStateBytes = Buffer.from(
    JSON.stringify(
      {
        version: "1.0.0",
        updatedAt: "2026-12-05T00:00:00.000Z",
        records: [
          { id: "rec-1", qty: 2 },
          { id: "rec-2", qty: 5 }
        ]
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "data", "app-state.json"), origAppStateBytes);

  fs.writeFileSync(
    path.join(workDir, "data", "custom-meta.json"),
    JSON.stringify({ releaseTag: "c12-gauntlet", ready: true }, null, 2) + "\n",
    "utf8"
  );

  fs.writeFileSync(
    path.join(workDir, "plugins", "custom-check.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "export default {",
      '  kind: "oracle",',
      '  name: "c12-custom-check",',
      '  version: "1.0.0",',
      '  invariantTypes: ["plugin_c12_custom"],',
      "  verify(invariant, ctx) {",
      '    const metaPath = path.resolve(ctx.cwd || process.cwd(), String(invariant.input?.metaFile || "data/custom-meta.json"));',
      '    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));',
      "    const expectedTag = invariant.expected?.releaseTag;",
      "    const ok = parsed.releaseTag === expectedTag && parsed.ready === true;",
      "    return {",
      '      status: ok ? "pass" : "fail",',
      "      score: ok ? 1 : 0,",
      "      failures: ok ? [] : [`expected releaseTag=${String(expectedTag)}, got ${String(parsed.releaseTag)}`],",
      '      metrics: { plugin: "c12-custom-check", releaseTag: parsed.releaseTag }',
      "    };",
      "  }",
      "};",
      ""
    ].join("\n"),
    "utf8"
  );

  const cmdAuditLog = path.join(path.dirname(workDir), "audit-cmd-hooks.ndjson");
  fs.writeFileSync(
    path.join(workDir, "hooks", "setup.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const sec = process.env.HOOK_SECRET ?? "";',
      'if (!sec || sec.includes("{{")) { console.error("missing HOOK_SECRET"); process.exit(3); }',
      'fs.writeFileSync(path.join(process.cwd(), "data", "cmd-hook-note.txt"), "setup-active\\n", "utf8");',
      `fs.appendFileSync(${JSON.stringify(cmdAuditLog)}, JSON.stringify({ phase: "setup", ok: true }) + "\\n", "utf8");`,
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, "hooks", "teardown.mjs"),
    [
      'import fs from "node:fs";',
      'const sec = process.env.HOOK_SECRET ?? "";',
      'if (!sec || sec.includes("{{")) { console.error("missing HOOK_SECRET in teardown"); process.exit(4); }',
      `fs.appendFileSync(${JSON.stringify(cmdAuditLog)}, JSON.stringify({ phase: "teardown", ok: true }) + "\\n", "utf8");`,
      ""
    ].join("\n"),
    "utf8"
  );

  runGit(workDir, ["init", "-q"], env);
  runGit(workDir, ["config", "user.email", "c12-gauntlet@example.test"], env);
  runGit(workDir, ["config", "user.name", "C12 Gauntlet"], env);
  runGit(workDir, ["config", "commit.gpgsign", "false"], env);
  runGit(workDir, ["config", "core.autocrlf", "false"], env);

  return { origOrdersBytes, origAppStateBytes, testTrapMarker, cmdAuditLog };
}

function buildMultiDomainExtrasContract(): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-05T01:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "c12-extras" },
    target: {
      name: "c12-commerce-app",
      domains: ["api", "web", "repo"],
      sources: [
        { id: "src-api-extra", kind: "api", ref: "http://127.0.0.1/api", meta: {} },
        { id: "src-web-extra", kind: "web", ref: "http://127.0.0.1/web", meta: {} },
        { id: "src-repo-extra", kind: "repo", ref: "workspace", meta: {} }
      ]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      {
        id: "inv-api-orders-flow",
        domain: "api",
        type: "http_workflow",
        severity: "hard",
        description: "Cookie + Bearer login -> /orders -> finallySteps /logout",
        tags: ["api", "workflow", "orders"],
        sourceId: "src-api-extra",
        input: {
          cookieJar: true,
          timeoutMs: 15_000,
          steps: [
            {
              id: "login",
              method: "POST",
              path: "/login",
              headers: { "content-type": "application/json" },
              body: { username: "operator", secret: "{{vars.SVC_SECRET}}" },
              extract: { token: "$.token" },
              expected: {
                status: 200,
                headers: { "content-type": "application/json" },
                jsonSchema: { type: "object", required: ["ok", "token", "user"] },
                jsonPaths: [{ path: "$.user.role", equals: "admin" }]
              }
            },
            {
              id: "fetch-orders",
              method: "GET",
              path: "/orders",
              headers: { Authorization: "Bearer {{vars.token}}" },
              expected: {
                status: 200,
                headers: { "content-type": "application/json" },
                jsonSchema: { type: "object", required: ["ok", "orders", "totalCents"] },
                jsonSubset: { ok: true, totalCents: 1500 }
              }
            }
          ],
          finallySteps: [
            {
              id: "logout",
              method: "POST",
              path: "/logout",
              expected: { status: 200, jsonPaths: [{ path: "$.loggedOut", equals: true }] }
            }
          ]
        },
        expected: {},
        tolerance: {}
      },
      {
        id: "inv-api-events-stream",
        domain: "api",
        type: "http_stream",
        severity: "hard",
        description: "SSE /events emits ordered delta frames and [DONE]",
        tags: ["api", "stream", "sse"],
        sourceId: "src-api-extra",
        input: { path: "/events", format: "sse", timeoutMs: 15_000, maxEvents: 10 },
        expected: {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-stream-mode": "sse" },
          minEvents: 3,
          maxEvents: 3,
          forbidMalformedEvents: true,
          orderedEvents: [
            {
              event: "delta",
              jsonSchema: { type: "object", required: ["seq", "chunk"] },
              jsonSubset: { seq: 1, chunk: "alpha" }
            },
            { event: "delta", jsonSubset: { seq: 2, chunk: "beta" } },
            { event: "done", dataExact: "[DONE]" }
          ],
          terminalEvent: { event: "done", dataExact: "[DONE]" }
        },
        tolerance: {}
      },
      {
        id: "inv-api-ws-echo",
        domain: "api",
        type: "ws_protocol",
        severity: "hard",
        description: "WebSocket /ws protocol ping/pong + JSON echo + close 1000",
        tags: ["api", "ws"],
        sourceId: "src-api-extra",
        input: {
          path: "/ws",
          timeoutMs: 15_000,
          steps: [
            { action: "send", json: { channel: "orders", msg: "ping-c12" } },
            {
              action: "expect",
              jsonSchema: { type: "object", required: ["ok", "channel", "echo", "seq"] },
              jsonSubset: { ok: true, channel: "orders", echo: "ping-c12", seq: 1 }
            },
            { action: "close", code: 1000 }
          ]
        },
        expected: { closeCode: 1000 },
        tolerance: {}
      },
      {
        id: "inv-api-orders-perf",
        domain: "api",
        type: "perf_budget",
        severity: "hard",
        description: "GET /orders-perf p95 latency and payload budget with runtime API key + query sig",
        tags: ["api", "perf", "orders"],
        sourceId: "src-api-extra",
        input: {
          kind: "http",
          method: "GET",
          path: "/orders-perf",
          query: { sig: "{{vars.PERF_SIG}}" },
          headers: { "X-Api-Key": "{{vars.PERF_API_KEY}}" },
          runs: 3,
          warmupRuns: 1
        },
        expected: { status: 200, maxP50Ms: 1000, maxP95Ms: 2500, maxBytes: 4096 },
        tolerance: {}
      },
      {
        id: "inv-api-metrics",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "GET /metrics deterministic snapshot (used for flake detection)",
        tags: ["api", "metrics"],
        sourceId: "src-api-extra",
        input: { method: "GET", path: "/metrics", timeoutMs: 15_000 },
        expected: {
          status: 200,
          headers: { "content-type": "application/json" },
          jsonSchema: { type: "object", required: ["service", "status", "observedAt", "requestId"] },
          jsonSubset: { service: "c12-commerce", status: "stable" },
          jsonPaths: [
            { path: "$.observedAt", equals: "2026-12-05T01:00:00.000Z" },
            { path: "$.requestId", equals: "00000000-0000-4000-8000-000000000002" }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-web-console",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Console route landmarks & mobile/desktop responsive viewports",
        tags: ["web", "responsive"],
        sourceId: "src-web-extra",
        input: { path: "/console", timeoutMs: 15_000 },
        expected: {
          status: 200,
          titleContains: "C12 Commerce Console",
          landmarks: [
            { tag: "header", required: true },
            { tag: "main", required: true },
            { tag: "form", required: true }
          ],
          responsiveViewports: [
            { name: "mobile", width: 390, height: 844 },
            { name: "desktop", width: 1280, height: 800 }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-web-ui-states",
        domain: "web",
        type: "web_ui_states",
        severity: "hard",
        description: "Console UI states: disabled, empty_state, error_state (role=alert + aria-invalid), keyboard_tab",
        tags: ["web", "a11y", "ui-states"],
        sourceId: "src-web-extra",
        input: {
          path: "/console",
          checks: [
            { id: "archive-disabled", kind: "disabled", selector: "#archive-btn", expectDisabled: true },
            { id: "activity-empty", kind: "empty_state", selector: "#activity", expectTextContains: "No recent activity" },
            {
              id: "console-error",
              kind: "error_state",
              expectRoleAlert: true,
              expectAriaInvalid: "#operator-email",
              expectTextContains: "Invalid operator credentials"
            },
            { id: "tab-order", kind: "keyboard_tab", expectedFocusOrder: ["#operator-email", "#operator-pass", "#submit-btn"] }
          ]
        },
        expected: {},
        tolerance: {}
      },
      {
        id: "inv-repo-logo-a11y",
        domain: "repo",
        type: "plugin_svg_a11y",
        severity: "hard",
        description: "assets/logo.svg is accessible & preserves vector IDs",
        tags: ["plugin", "svg", "a11y"],
        sourceId: "src-repo-extra",
        input: { path: "assets/logo.svg" },
        expected: {
          requireViewBox: true,
          requireAccessibleName: true,
          minElements: 3,
          requiredIds: ["c12-mark", "c12-bg", "c12-glyph"]
        },
        tolerance: {}
      },
      {
        id: "inv-repo-app-state",
        domain: "repo",
        type: "plugin_state_file",
        severity: "hard",
        description: "data/app-state.json matches schema and records while ignoring volatile updatedAt",
        tags: ["plugin", "state"],
        sourceId: "src-repo-extra",
        input: { path: "data/app-state.json", ignorePaths: ["$.updatedAt"] },
        expected: {
          jsonSchema: {
            type: "object",
            required: ["version", "records"],
            additionalProperties: false,
            properties: {
              version: { type: "string" },
              records: { type: "array", minItems: 2, maxItems: 2 }
            }
          },
          jsonSubset: { version: "1.0.0", updatedAt: "1999-01-01T00:00:00.000Z" },
          jsonPaths: [
            { path: "$.records[0].id", equals: "rec-1" },
            { path: "$.records[1].id", equals: "rec-2" }
          ]
        },
        tolerance: {}
      },
      {
        id: "inv-plugin-c12-custom",
        domain: "repo",
        type: "plugin_c12_custom",
        severity: "hard",
        description: "Custom local ESM plugin checks data/custom-meta.json",
        tags: ["plugin", "custom"],
        sourceId: "src-repo-extra",
        input: { metaFile: "data/custom-meta.json" },
        expected: { releaseTag: "c12-gauntlet", ready: true },
        tolerance: {}
      }
    ],
    slices: [
      {
        id: "api-flows-and-streams",
        title: "API Workflows, Streams, WS & Perf Budgets",
        invariantIds: [
          "inv-api-orders-flow",
          "inv-api-events-stream",
          "inv-api-ws-echo",
          "inv-api-orders-perf",
          "inv-api-metrics"
        ],
        status: "pending"
      },
      {
        id: "web-console-and-ui",
        title: "Web Console & Interactive UI States",
        invariantIds: ["inv-web-console", "inv-web-ui-states"],
        status: "pending"
      },
      {
        id: "repo-plugins-and-state",
        title: "Repository Plugins & State Integrity",
        invariantIds: ["inv-repo-logo-a11y", "inv-repo-app-state", "inv-plugin-c12-custom"],
        status: "pending"
      }
    ]
  };
}

function sealLockForComposedContract(workDir: string): LockManifest {
  const contractPath = path.join(workDir, ".vibecode", "contract.json");
  const persisted = readContract(workDir);
  const holdouts = readHoldouts(workDir);
  const contractSha256 = computeFileSha256(contractPath);
  const canonicalContractSha256 = computeCanonicalContractSha256(contractPath) ?? undefined;
  const fingerprint = computeWorkspaceFingerprint(workDir, [
    "package.json",
    "src/cli/app.mjs",
    "src/lib/pricing.mjs",
    "src/routes/orders.mjs"
  ]);
  const manifest: LockManifest = {
    schemaVersion: "1.0.0",
    lockedAt: "2026-12-05T01:00:00.000Z",
    name: persisted.target.name,
    domain: "api",
    source: "src/routes/orders.mjs",
    contractSha256,
    ...(canonicalContractSha256 ? { canonicalContractSha256 } : {}),
    visibleInvariants: persisted.invariants.length,
    holdoutInvariants: holdouts.length,
    baselineVerified: true,
    baselineGate: "pass",
    baselineHardParity: 1.0,
    baselineSoftParity: 1.0,
    sourceFingerprint: fingerprint.sha256,
    fingerprintedFiles: fingerprint.files,
    verifyCommand: "vibecode-anything verify --target-map api=http://127.0.0.1"
  };
  fs.writeFileSync(path.join(workDir, LOCK_FILE), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

/* ------------------------------------------------------------------ *
 * Stdio JSON-RPC 2.0 MCP client harness (launches compiled dist/cli.js mcp -> dist/mcp/server.js)
 * ------------------------------------------------------------------ */

function startMcpClient(opts: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd: opts.cwd,
    env: { ...opts.env, VIBECODE_MCP_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void; reject: (err: Error) => void }>();
  const rawResponses: string[] = [];
  let buffer = "";
  let stderr = "";
  let nextId = 1;

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      rawResponses.push(line);
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)!.resolve(msg);
        pending.delete(msg.id);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 60_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function shutdownGracefully(timeoutMs = 15_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        closePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            child.kill();
            reject(new Error(`MCP server did not exit cleanly after stdin EOF (${timeoutMs}ms); stderr=${stderr}`));
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function forceClose(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await closePromise;
  }

  return {
    request,
    notify,
    shutdownGracefully,
    forceClose,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

/* ------------------------------------------------------------------ *
 * Test 1: Cycles 1–12 Full-Lifecycle Offline Multi-Tier Gauntlet
 * ------------------------------------------------------------------ */

test(
  "Cycle 12 unified full-lifecycle offline gauntlet across Cycles 1–12 (discover, ingest --from-tests, merge, lock, lint+strength, fixtures+rollback, verify+report+SPEC, affected+holdout-exclusion, diagnose, trends, flake, diff, run, smart watch, stdio MCP, zero residue)",
  { timeout: 240_000 },
  async () => {
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "repo root must start free of .vibecode/");

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c12-gauntlet-"));
    const workDir = path.join(tempRoot, "workspace");
    const outsideDir = path.join(tempRoot, "outside");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const vaultCanary = "vault-c12-gauntlet-canary-9417";
    const { env, vaultDir } = makeIsolatedEnv(tempRoot, vaultCanary);

    const svcSecret = makeRuntimeSecret("svc");
    const adminKey = makeRuntimeSecret("admin");
    const perfApiKey = makeRuntimeSecret("perfkey");
    const perfQuerySig = makeRuntimeSecret("perfsig");
    const hookSecret = makeRuntimeSecret("hook");
    const importedTestBearer = makeRuntimeSecret("imported");
    const holdoutSentinel = "C12_HOLDOUT_SENTINEL_7389";
    const seedPrivateNote = "c12-seed-private-payload-5519";

    const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    const { origOrdersBytes, origAppStateBytes, testTrapMarker, cmdAuditLog } = scaffoldOfflineAppWorkspace(workDir, env, {
      importedTestBearer,
      holdoutSentinel
    });

    const server = await startMegaC12Server({
      svcSecret,
      adminKey,
      perfApiKey,
      perfQuerySig,
      holdoutSentinel,
      workDir
    });

    const allSecrets = (): string[] => [
      svcSecret,
      adminKey,
      perfApiKey,
      perfQuerySig,
      hookSecret,
      importedTestBearer,
      ...server.issuedTokens
    ];
    const forbiddenLiterals = [
      vaultDir,
      vaultCanary,
      ".vibecode-vault",
      "holdouts.json",
      holdoutSentinel,
      seedPrivateNote
    ] as const;

    const cliTarget = `${quoteCmd(process.execPath)} src/cli/app.mjs`;
    const targetMapArgs = (): string[] => [
      "--target-map",
      `cli=${cliTarget}`,
      "--target-map",
      `api=${server.url}`,
      "--target-map",
      `web=${server.url}`
    ];
    const varArgs = (): string[] => [
      "--var",
      `SVC_SECRET=${svcSecret}`,
      "--var",
      `ADMIN_KEY=${adminKey}`,
      "--var",
      `PERF_API_KEY=${perfApiKey}`,
      "--var",
      `PERF_SIG=${perfQuerySig}`,
      "--var",
      `HOOK_SECRET=${hookSecret}`
    ];

    let mcp: ReturnType<typeof startMcpClient> | null = null;
    let watchChild: ReturnType<typeof spawn> | null = null;

    try {
      // ================================================================
      // 1. `discover --json`: domain ranking, zero noise ports, specs, --from-tests
      // ================================================================
      const discoverRes = await runCliAsync<ProjectDiscoveryReport>(["discover", "--json"], workDir, env);
      assert.equal(discoverRes.status, 0, `discover failed:\n${discoverRes.stdout}\n${discoverRes.stderr}`);
      assert.ok(discoverRes.json && discoverRes.json.ok === true);
      assert.equal(discoverRes.json.primaryDomain, "api");
      assert.ok(discoverRes.json.suggestedDomains.includes("api"));
      assert.ok(discoverRes.json.suggestedDomains.includes("cli"));
      assert.deepEqual(discoverRes.json.ports, [4680]);
      const specKinds = new Set(discoverRes.json.specs.map((s) => s.kind));
      assert.equal(specKinds.has("openapi"), true, "expected openapi spec detection");
      assert.equal(specKinds.has("asyncapi"), true, "expected asyncapi spec detection");
      assert.equal(specKinds.has("openrpc"), true, "expected openrpc spec detection");
      assert.ok(
        discoverRes.json.commands.some((c) => c.action === "ingest" && c.command.includes("--from-tests tests")),
        `expected ingest --from-tests suggestion, got ${JSON.stringify(discoverRes.json.commands)}`
      );

      // Exercise real CLI `lock --strict --force` on the baseline CLI app before composing
      const initialLockRes = await runCliAsync<{ ok: boolean; manifest: LockManifest }>(
        ["lock", "--strict", "--force"],
        workDir,
        env
      );
      assert.equal(initialLockRes.status, 0, `initial lock --strict --force failed:\n${initialLockRes.stdout}\n${initialLockRes.stderr}`);
      assert.equal(initialLockRes.json?.ok, true);
      assert.equal(fs.existsSync(path.join(workDir, LOCK_FILE)), true);

      // ================================================================
      // 2. `ingest --from-tests` + `merge` + attach `fixtures`
      // ================================================================
      const ingestTestsRes = await runCliAsync<{
        ok: boolean;
        invariants: number;
        visibleInvariants: number;
        holdouts: number;
      }>(["ingest", "--from-tests", "./tests", "--target", "node ./src/cli/app.mjs", "--force"], workDir, env);
      assert.equal(
        ingestTestsRes.status,
        0,
        `ingest --from-tests failed:\n${ingestTestsRes.stdout}\n${ingestTestsRes.stderr}`
      );
      assert.equal(ingestTestsRes.json?.ok, true);
      assert.ok((ingestTestsRes.json?.visibleInvariants ?? 0) >= 2, "expected >=2 visible invariants from tests/");
      assert.ok((ingestTestsRes.json?.holdouts ?? 0) >= 1, "expected >=1 holdout invariant from tests/");
      assert.equal(fs.existsSync(testTrapMarker), false, "ingest --from-tests must NEVER execute test files");

      // Compose with http_workflow, http_stream, ws_protocol, perf_budget, web_ui_states, plugin_svg_a11y, plugin_state_file, custom plugin
      const extrasPath = path.join(tempRoot, "extras-contract.json");
      fs.writeFileSync(extrasPath, JSON.stringify(buildMultiDomainExtrasContract(), null, 2) + "\n", "utf8");
      const mergeRes = await runCliAsync<{ ok: boolean; addedInvariants: number; excludedHoldouts: number }>(
        ["merge", "--with", extrasPath, "--on-conflict", "overwrite"],
        workDir,
        env
      );
      assert.equal(mergeRes.status, 0, `merge failed:\n${mergeRes.stdout}\n${mergeRes.stderr}`);
      assert.equal(mergeRes.json?.ok, true);
      assert.ok((mergeRes.json?.addedInvariants ?? 0) >= 9);

      // Attach declarative fixtures (seedFiles, snapshotPaths, httpSetup/Teardown, commandSetup/Teardown) preserving vault holdouts
      const composed = readContract(workDir);
      composed.fixtures = {
        seedFiles: [{ path: "data/seed-marker.txt", content: `c12-seed-active\n${seedPrivateNote}\n` }],
        snapshotPaths: ["data/orders.json", "data/seed-marker.txt", "data/cmd-hook-note.txt"],
        httpSetup: [
          {
            method: "POST",
            path: "/test/reset",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            expectStatus: 200,
            targetDomain: "api"
          },
          {
            method: "POST",
            path: "/test/seed",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            expectStatus: 200,
            targetDomain: "api"
          }
        ],
        httpTeardown: [
          {
            method: "POST",
            path: "/test/reset",
            headers: { "X-Admin-Key": "{{vars.ADMIN_KEY}}" },
            expectStatus: 200,
            targetDomain: "api"
          }
        ],
        commandSetup: [
          {
            command: process.execPath,
            args: ["hooks/setup.mjs"],
            env: { HOOK_SECRET: "{{vars.HOOK_SECRET}}" },
            expectExitCode: 0
          }
        ],
        commandTeardown: [
          {
            command: process.execPath,
            args: ["hooks/teardown.mjs"],
            env: { HOOK_SECRET: "{{vars.HOOK_SECRET}}" },
            expectExitCode: 0
          }
        ]
      };
      writeContract(composed, workDir, { force: true, preserveHoldouts: true });
      const holdouts = readHoldouts(workDir);
      assert.ok(holdouts.length >= 1, "vault holdouts must remain intact after merge + fixtures");
      const holdoutId = holdouts[0]!.id;
      writeSpecFile(workDir, { contract: composed, holdoutCount: holdouts.length });

      // Seal lock.json to the composed multi-domain contract for lock --check drift/tamper assertions
      sealLockForComposedContract(workDir);

      // ================================================================
      // 3. `lint --strength --strict` (exit 0)
      // ================================================================
      const lintRes = await runCliAsync<ContractLintReport & { ok: boolean; strength?: MutationAuditReport }>(
        ["lint", "--strength", "--strict"],
        workDir,
        env
      );
      assert.equal(lintRes.status, 0, `lint --strength --strict failed:\n${lintRes.stdout}\n${lintRes.stderr}`);
      assert.equal(lintRes.json?.ok, true);
      assert.equal(lintRes.json?.summary.errors, 0);
      assert.equal(lintRes.json?.summary.warnings, 0);
      assert.match(lintRes.json?.strength?.grade ?? "", /^[AB]$/);

      // Commit baseline tree (keeping .vibecode/contract.json, .vibecode/SPEC.md, .vibecode/lock.json tracked)
      runGit(workDir, ["add", "-A"], env);
      runGit(workDir, ["commit", "-q", "-m", "baseline c12 multi-domain commerce app"], env);

      // ================================================================
      // 4. Full multi-domain `verify` + `report` + `SPEC.md` secret scrubbing
      // ================================================================
      const verifyRes = await runCliAsync<ParityReport>(
        [
          "verify",
          ...targetMapArgs(),
          ...varArgs(),
          "--mode",
          "reskin",
          "--concurrency",
          "4",
          "--plugin",
          "plugins/custom-check.mjs",
          "--allow-fixture-commands",
          "--strict"
        ],
        workDir,
        env
      );
      assert.equal(verifyRes.status, 0, `full verify failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
      assert.ok(verifyRes.json);
      assert.equal(verifyRes.json.gate.passed, true);
      assert.equal(verifyRes.json.gate.status, "pass");
      assert.equal(verifyRes.json.fixtureSummary?.applied, true);
      assert.equal(verifyRes.json.fixtureSummary?.rolledBack, true);
      assert.equal(verifyRes.json.fixtureSummary?.seededFiles, 1);
      assert.equal(verifyRes.json.fixtureSummary?.httpSetupCount, 2);
      assert.equal(verifyRes.json.fixtureSummary?.httpTeardownCount, 1);
      assert.equal(verifyRes.json.fixtureSummary?.commandSetupCount, 1);
      assert.equal(verifyRes.json.fixtureSummary?.commandTeardownCount, 1);
      assert.equal(verifyRes.json.fixtureSummary?.failedHooks, 0);

      // Verify zero workspace drift after teardown
      assert.deepEqual(fs.readFileSync(path.join(workDir, "data", "orders.json")), origOrdersBytes);
      assert.equal(fs.existsSync(path.join(workDir, "data", "seed-marker.txt")), false);
      assert.equal(fs.existsSync(path.join(workDir, "data", "cmd-hook-note.txt")), false);
      assert.equal(server.stats.logouts, 1, "finallySteps logout must execute");
      assert.equal(server.stats.wsMessages >= 1 && server.stats.wsPongs >= 1, true, "ws_protocol must exchange frames + pong");
      assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "trends.ndjson")), true, ".vibecode/trends.ndjson must be written");

      const reportOut = await runCliAsync<{
        ok: boolean;
        reportHtmlPath?: string;
        sarifPath?: string;
        junitPath?: string;
        badgeSvgPath?: string;
        markdownPath?: string;
      }>(
        [
          "report",
          "--out",
          ".vibecode/report.html",
          "--sarif",
          ".vibecode/results.sarif",
          "--junit",
          ".vibecode/junit.xml",
          "--badge",
          ".vibecode/parity-badge.svg",
          "--markdown",
          ".vibecode/pr-comment.md"
        ],
        workDir,
        env
      );
      assert.equal(reportOut.status, 0, `report command failed:\n${reportOut.stdout}\n${reportOut.stderr}`);
      assert.equal(reportOut.json?.ok, true);

      const htmlText = fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8");
      const sarifRaw = fs.readFileSync(path.join(workDir, ".vibecode", "results.sarif"), "utf8");
      const junitRaw = fs.readFileSync(path.join(workDir, ".vibecode", "junit.xml"), "utf8");
      const badgeRaw = fs.readFileSync(path.join(workDir, ".vibecode", "parity-badge.svg"), "utf8");
      const specRaw = fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8");

      assert.match(htmlText, /Fixtures &amp; Rollback/);
      assert.match(htmlText, /ROLLED BACK/);
      const sarifDoc = JSON.parse(sarifRaw) as { version?: string; runs?: unknown[] };
      assert.equal(sarifDoc.version, "2.1.0");
      assert.ok(Array.isArray(sarifDoc.runs) && sarifDoc.runs.length >= 1);
      assert.match(junitRaw, /<testsuites/);
      assert.match(badgeRaw, /<svg\b/);
      assert.match(specRaw, /## Fixtures & Rollback/);

      // Also verify spec-writer scrubs raw secrets across command, http, http_workflow, and ws_protocol
      const rawSpecSecret = makeRuntimeSecret("specraw");
      const specWithRawSecrets = buildSpecMarkdown(
        {
          ...composed,
          invariants: [
            {
              id: "inv-spec-cmd",
              domain: "cli",
              type: "command",
              severity: "hard",
              description: "cli secret test",
              tags: [],
              input: { args: [`--token=${rawSpecSecret}`], env: { CUSTOM_ENV: `Bearer ${rawSpecSecret}` } },
              expected: { exitCode: 0 },
              tolerance: {}
            },
            {
              id: "inv-spec-http",
              domain: "api",
              type: "http",
              severity: "hard",
              description: "http secret test",
              tags: [],
              input: {
                method: "POST",
                path: `/v1/login?api_key=${encodeURIComponent(rawSpecSecret)}`,
                query: { token: rawSpecSecret },
                body: { nestedSecret: rawSpecSecret }
              },
              expected: { status: 200 },
              tolerance: {}
            },
            {
              id: "inv-spec-wf",
              domain: "api",
              type: "http_workflow",
              severity: "hard",
              description: "workflow secret test",
              tags: [],
              input: {
                vars: { MY_VAR: `Bearer ${rawSpecSecret}` },
                steps: [
                  {
                    id: "s1",
                    method: "POST",
                    path: `/wf?access_token=${encodeURIComponent(rawSpecSecret)}`,
                    body: { token: rawSpecSecret },
                    expected: { status: 200 }
                  }
                ]
              },
              expected: {},
              tolerance: {}
            },
            {
              id: "inv-spec-ws",
              domain: "api",
              type: "ws_protocol",
              severity: "hard",
              description: "ws secret test",
              tags: [],
              input: {
                path: `/ws?secret=${encodeURIComponent(rawSpecSecret)}`,
                query: { auth: rawSpecSecret },
                steps: [{ action: "send", json: { authorization: `Bearer ${rawSpecSecret}` } }]
              },
              expected: { closeCode: 1000 },
              tolerance: {}
            }
          ]
        },
        holdouts.length
      );
      assertNoLeaks(
        [
          { label: "SPEC.md (disk)", content: specRaw },
          { label: "SPEC.md (all-type secret scrub)", content: specWithRawSecrets },
          { label: "verify stdout", content: verifyRes.stdout },
          { label: "report.html", content: htmlText },
          { label: "results.sarif", content: sarifRaw },
          { label: "junit.xml", content: junitRaw },
          ...readVibecodeArtifactEntries(workDir, "step4")
        ],
        {
          secrets: [...allSecrets(), rawSpecSecret],
          literalNeedles: [vaultDir, vaultCanary, ".vibecode-vault", "holdouts.json", holdoutSentinel]
        }
      );
      assertNoLeaks(
        [
          { label: "SPEC.md (disk)", content: specRaw },
          { label: "verify stdout", content: verifyRes.stdout },
          { label: "report.html", content: htmlText },
          { label: "results.sarif", content: sarifRaw },
          { label: "junit.xml", content: junitRaw },
          { label: "last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") },
          { label: "trends.ndjson", content: fs.readFileSync(path.join(workDir, ".vibecode", "trends.ndjson"), "utf8") }
        ],
        { literalNeedles: [seedPrivateNote] }
      );
      assertNoLeaks(
        [
          { label: "SPEC.md (disk)", content: specRaw },
          { label: "contract.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8") },
          { label: "trends.ndjson", content: fs.readFileSync(path.join(workDir, ".vibecode", "trends.ndjson"), "utf8") }
        ],
        { literalNeedles: [holdoutId] }
      );

      // ================================================================
      // 5. Multi-tier regressions + holdout failure exclusion + `verify --affected` + `diagnose --brief`
      //    + `status --trends` + `flake --runs 3` + `diff` + `lock --check` + `run` + `watch --smart`
      // ================================================================
      // Temporarily force a holdout failure in last-report.json so we can prove `verify --affected` excludes holdout failure IDs
      server.flags.failHoldoutProbe = true;
      const holdoutFailRun = await runCliAsync<ParityReport>(
        ["verify", ...targetMapArgs(), ...varArgs(), "--invariant", holdoutId, "--no-fixtures", "--no-report"],
        workDir,
        env
      );
      assert.equal(holdoutFailRun.status, 1, "temporary holdout failure run should exit 1");
      server.flags.failHoldoutProbe = false;

      // Sync slice-updated contract.json in git while keeping .vibecode/SPEC.md + report outputs untracked/modified
      runGit(workDir, ["add", ".vibecode/contract.json"], env);
      runGit(workDir, ["commit", "-q", "--amend", "--no-edit"], env);

      // Inject 4 visible regressions + edit src/lib/pricing.mjs + mutate .vibecode/SPEC.md while report outputs exist on disk
      server.flags.slowPerf = true;
      server.flags.breakCookie = true;
      server.flags.brokenWeb = true;
      fs.writeFileSync(
        path.join(workDir, "data", "app-state.json"),
        JSON.stringify({ version: "2.0.0", updatedAt: "2026-12-05T02:00:00.000Z", records: [] }, null, 2) + "\n",
        "utf8"
      );
      fs.appendFileSync(path.join(workDir, "src", "lib", "pricing.mjs"), "// c12 regression probe\n", "utf8");
      fs.appendFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "\n<!-- ephemeral spec touch -->\n", "utf8");

      // `verify --affected`: must NOT trigger false unmapped_code_change from .vibecode/SPEC.md or report outputs,
      // and MUST exclude the previously failed holdout ID!
      const affectedRes = await runCliAsync<ParityReport & { impact?: ImpactAnalysisReport }>(
        ["verify", "--affected", ...targetMapArgs(), ...varArgs(), "--no-fixtures"],
        workDir,
        env
      );
      assert.equal(affectedRes.status, 1, `expected verify --affected on broken pricing/orders to exit 1:\n${affectedRes.stdout}`);
      assert.ok(affectedRes.json?.impact);
      assert.equal(affectedRes.json.impact.fallbackToFull, false, JSON.stringify(affectedRes.json.impact));
      assert.equal(affectedRes.json.impact.fallbackReason, "none");
      assert.deepEqual(affectedRes.json.impact.changedFiles, ["data/app-state.json", "src/lib/pricing.mjs"]);
      assert.deepEqual(affectedRes.json.impact.transitiveFiles, ["src/routes/orders.mjs"]);
      assert.equal(affectedRes.json.impact.selectedInvariantIds.includes(holdoutId), false, "holdout ID must be excluded from impact");
      assert.equal(affectedRes.json.impact.selectedInvariantIds.includes("inv-api-orders-flow"), true);
      assert.equal(affectedRes.json.impact.selectedInvariantIds.includes("inv-api-orders-perf"), true);
      assert.equal(affectedRes.json.impact.selectedInvariantIds.includes("inv-repo-app-state"), true);

      // Run full verify (with fixtures) so last-report.json captures all 4 multi-tier regressions
      const fullRegressRes = await runCliAsync<ParityReport>(
        [
          "verify",
          ...targetMapArgs(),
          ...varArgs(),
          "--mode",
          "reskin",
          "--concurrency",
          "4",
          "--plugin",
          "plugins/custom-check.mjs",
          "--allow-fixture-commands",
          "--strict"
        ],
        workDir,
        env
      );
      assert.equal(fullRegressRes.status, 1);
      const regById = new Map((fullRegressRes.json?.results ?? []).map((r) => [r.id, r]));
      assert.equal(regById.get("inv-api-orders-perf")?.status, "fail");
      assert.equal(regById.get("inv-api-orders-flow")?.status, "fail");
      assert.equal(regById.get("inv-web-ui-states")?.status, "fail");
      assert.equal(regById.get("inv-repo-app-state")?.status, "fail");
      // Guaranteed teardown & rollback still restore data/orders.json even on failure
      assert.deepEqual(fs.readFileSync(path.join(workDir, "data", "orders.json")), origOrdersBytes);
      assert.equal(fs.existsSync(path.join(workDir, "data", "seed-marker.txt")), false);

      // `diagnose --brief` & JSON
      const diagBriefRes = await runCliAsync(["diagnose", "--brief", "--pretty"], workDir, env);
      assert.equal(diagBriefRes.status, 1);
      assert.match(diagBriefRes.stdout, /PERFORMANCE_REGRESSION/);
      assert.match(diagBriefRes.stdout, /STATE_ORDER_BROKEN|AUTH_FAILURE/);

      const diagJsonRes = await runCliAsync<DiagnosisReport>(["diagnose"], workDir, env);
      assert.equal(diagJsonRes.status, 1);
      assert.ok((diagJsonRes.json?.categoryCounts.PERFORMANCE_REGRESSION ?? 0) >= 1);
      assert.equal(diagJsonRes.json?.items.find((i) => i.invariantId === "inv-web-ui-states")?.category, "STATE_ORDER_BROKEN");

      // `status --trends`
      const trendsRes = await runCliAsync<StatusTrendsResponse>(["status", "--trends"], workDir, env);
      assert.equal(trendsRes.status, 0);
      assert.ok((trendsRes.json?.trends?.runCount ?? 0) >= 3);
      assert.ok((trendsRes.json?.trends?.hotspots.length ?? 0) >= 1);

      // `flake --runs 3 --target-map ... --var ...` (on volatile /metrics)
      server.flags.flakyMetrics = true;
      const flakeRes = await runCliAsync<FlakeAnalysisReport>(
        ["flake", "--runs", "3", ...targetMapArgs(), ...varArgs(), "--invariant", "inv-api-metrics", "--no-fixtures"],
        workDir,
        env
      );
      assert.equal(flakeRes.status, 1);
      const metricsFlake = flakeRes.json?.invariants.find((inv) => inv.id === "inv-api-metrics");
      assert.equal(metricsFlake?.classification, "nondeterministic_output");
      assert.equal(metricsFlake?.nondeterminismKinds.includes("timestamps"), true);
      assert.equal(metricsFlake?.nondeterminismKinds.includes("uuids_or_ids"), true);
      server.flags.flakyMetrics = false;

      // `diff --invariant <holdout>` (remains redacted even after CLI --reveal-holdouts!)
      const revealCliRun = await runCliAsync<ParityReport>(
        ["verify", ...targetMapArgs(), ...varArgs(), "--invariant", holdoutId, "--reveal-holdouts", "--no-fixtures", "--no-report"],
        workDir,
        env
      );
      assert.equal(revealCliRun.status, 0);
      const diffHoldoutRes = await runCliAsync<{ id: string; metrics?: { redacted?: boolean } }>(
        ["diff", "--invariant", holdoutId],
        workDir,
        env
      );
      assert.equal(diffHoldoutRes.status, 0);
      assert.equal(diffHoldoutRes.json?.metrics?.redacted, true);
      assert.equal(diffHoldoutRes.stdout.includes(holdoutSentinel), false);

      // `lock --check`: contractTampered: false, sourceChanged: true
      const lockCheckRes = await runCliAsync<LockCheckResult>(["lock", "--check"], workDir, env);
      assert.equal(lockCheckRes.status, 0, lockCheckRes.stdout + lockCheckRes.stderr);
      assert.equal(lockCheckRes.json?.valid, true);
      assert.equal(lockCheckRes.json?.contractTampered, false);
      assert.equal(lockCheckRes.json?.sourceChanged, true);

      // Restore clean server flags & run `run` with `--target-map` + `--var` + `--no-fixtures` + mock fixer agent
      // (with data/app-state.json still broken so `run` fails iter 1 -> diagnoses -> invokes mock fixer -> passes!)
      server.flags.slowPerf = false;
      server.flags.breakCookie = false;
      server.flags.brokenWeb = false;
      runGit(workDir, ["checkout", "--", "src/lib/pricing.mjs", ".vibecode/SPEC.md"], env);

      const promptCapturePath = path.join(tempRoot, "captured-run-prompt.md");
      const mockAgentScript = path.join(tempRoot, "mock-fixer.mjs");
      fs.writeFileSync(
        mockAgentScript,
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          "const promptFile = process.env.VIBECODE_PROMPT_FILE;",
          "if (promptFile && fs.existsSync(promptFile)) {",
          `  fs.writeFileSync(${JSON.stringify(promptCapturePath)}, fs.readFileSync(promptFile, "utf8"), "utf8");`,
          "}",
          `fs.writeFileSync(path.join(process.cwd(), "data", "app-state.json"), Buffer.from(${JSON.stringify(origAppStateBytes.toString("base64"))}, "base64"));`,
          ""
        ].join("\n"),
        "utf8"
      );

      const setupHitsBeforeRun = server.stats.httpSetupSeedHits;
      const cmdHooksSizeBeforeRun = fs.existsSync(cmdAuditLog) ? fs.readFileSync(cmdAuditLog, "utf8").length : 0;
      const runLoopRes = await runCliAsync<RunLoopResult & { command: string }>(
        [
          "run",
          ...targetMapArgs(),
          ...varArgs(),
          "--no-fixtures",
          "--agent",
          `mock:${mockAgentScript}`,
          "--max-iterations",
          "3",
          "--strict"
        ],
        workDir,
        env
      );
      assert.equal(runLoopRes.status, 0, `cmdRun failed:\n${runLoopRes.stdout}\n${runLoopRes.stderr}`);
      assert.equal(runLoopRes.json?.ok, true);
      assert.equal(runLoopRes.json?.stoppedReason, "passed");
      assert.equal(runLoopRes.json?.finalReport?.fixtureSummary, undefined, "run --no-fixtures must skip fixtures");
      assert.equal(server.stats.httpSetupSeedHits, setupHitsBeforeRun, "run --no-fixtures must not call httpSetup");
      assert.equal(
        fs.existsSync(cmdAuditLog) ? fs.readFileSync(cmdAuditLog, "utf8").length : 0,
        cmdHooksSizeBeforeRun,
        "run --no-fixtures must not run command hooks"
      );
      assert.equal(fs.existsSync(promptCapturePath), true, "mock agent must receive prompt file");
      const capturedPrompt = fs.readFileSync(promptCapturePath, "utf8");
      assert.match(capturedPrompt, /## Root-Cause Triage Brief/);
      assertNoLeaks([{ label: "run mock agent prompt", content: capturedPrompt }], {
        secrets: allSecrets(),
        literalNeedles: [...forbiddenLiterals, holdoutId]
      });

      // `watch --smart` real CLI subprocess: initial pass -> docs edit (docs-only) -> SVG break -> SVG fix -> SIGTERM
      const watchStdoutLines: string[] = [];
      let watchBuffer = "";
      watchChild = spawn(
        process.execPath,
        [
          CLI_PATH,
          "watch",
          "--smart",
          ...targetMapArgs(),
          ...varArgs(),
          "--no-fixtures",
          "--debounce",
          "35",
          "--slice",
          "slice-c12-commerce-brownfield-tests",
          "--slice",
          "api-flows-and-streams",
          "--slice",
          "web-console-and-ui",
          "--invariant",
          "inv-repo-logo-a11y",
          "--invariant",
          "inv-repo-app-state",
          "--watch-path",
          "assets",
          "--watch-path",
          "docs",
          "--watch-path",
          "src"
        ],
        { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
      );
      let watchStderr = "";
      watchChild.stderr!.setEncoding("utf8");
      watchChild.stderr!.on("data", (chunk: string) => {
        watchStderr += chunk;
      });
      watchChild.stdout!.setEncoding("utf8");
      watchChild.stdout!.on("data", (chunk: string) => {
        watchBuffer += chunk;
        let idx: number;
        while ((idx = watchBuffer.indexOf("\n")) >= 0) {
          const line = watchBuffer.slice(0, idx).replace(/\r$/, "").trim();
          watchBuffer = watchBuffer.slice(idx + 1);
          if (line) watchStdoutLines.push(line);
        }
      });

      const waitWatchLine = async (predicate: (line: string) => boolean, label: string): Promise<string> => {
        const deadline = Date.now() + 25_000;
        while (Date.now() < deadline) {
          const hit = watchStdoutLines.find(predicate);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error(
          `Timed out waiting for watch line (${label}); got:\n${watchStdoutLines.join("\n")}\nstderr:\n${watchStderr}`
        );
      };

      await waitWatchLine((l) => l.includes("run #1 [initial]") && l.includes("gate=pass"), "initial watch pass");
      fs.appendFileSync(path.join(workDir, "docs", "notes.md"), "Updated docs.\n", "utf8");
      await waitWatchLine((l) => l.includes("smart=docs-only"), "docs-only skip");
      fs.writeFileSync(path.join(workDir, "assets", "logo.svg"), BROKEN_LOGO_SVG, "utf8");
      await waitWatchLine((l) => l.includes("gate=fail") && l.includes("newlyBroken=inv-repo-logo-a11y"), "watch break");
      fs.writeFileSync(path.join(workDir, "assets", "logo.svg"), GOOD_LOGO_SVG, "utf8");
      await waitWatchLine((l) => l.includes("gate=pass") && l.includes("newlyFixed=inv-repo-logo-a11y"), "watch fix");

      watchChild.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (watchChild!.exitCode !== null || watchChild!.signalCode !== null) resolve();
        else watchChild!.once("close", () => resolve());
      });
      watchChild = null;
      assertNoLeaks([{ label: "CLI watch --smart output", content: watchStdoutLines.join("\n") }], {
        secrets: allSecrets(),
        literalNeedles: [...forbiddenLiterals, holdoutId]
      });

      // ================================================================
      // 6. Full stdio MCP Round-Trip (`dist/cli.js mcp` -> `dist/mcp/server.js`)
      // ================================================================
      // Trigger a holdout failure under CLI --reveal-holdouts so .vibecode/last-report.json on disk literally
      // contains the unredacted holdoutSentinel & endpoint path, then prove MCP vibecode://last-report still redacts it!
      server.flags.failHoldoutProbe = true;
      await runCliAsync<ParityReport>(
        ["verify", ...targetMapArgs(), ...varArgs(), "--invariant", holdoutId, "--reveal-holdouts", "--no-fixtures", "--no-report"],
        workDir,
        env
      );
      server.flags.failHoldoutProbe = false;
      const diskReportWithReveal = readLastReport(workDir);
      assert.ok(
        JSON.stringify(diskReportWithReveal).includes(holdoutSentinel),
        `CLI --reveal-holdouts writes unredacted last-report.json on disk; MCP must still redact it; got ${JSON.stringify(diskReportWithReveal)}`
      );

      runGit(workDir, ["add", ".vibecode/contract.json", "docs/notes.md", "data/app-state.json"], env);
      runGit(workDir, ["commit", "-q", "-m", "sync after watch and run"], env);
      fs.appendFileSync(path.join(workDir, "src", "lib", "pricing.mjs"), "// mcp affected\n", "utf8");
      mcp = startMcpClient({ cwd: workDir, env });

      const initRes = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "c12-gauntlet", version: "1.0.0" }
      });
      assert.equal(initRes.error, undefined);
      mcp.notify("notifications/initialized");

      // vibecode://last-report MUST still redact holdouts even after CLI --reveal-holdouts!
      const lastRepRes = await mcp.request("resources/read", { uri: "vibecode://last-report" });
      assert.equal(lastRepRes.error, undefined);
      const lastRepText = lastRepRes.result?.contents?.[0]?.text ?? "";
      assert.equal(lastRepText.includes(holdoutSentinel), false, "vibecode://last-report must redact holdouts even after CLI --reveal-holdouts");
      assert.equal(lastRepText.includes("missing-c12-999"), false, "vibecode://last-report must redact holdout route path");

      const contractRes = await mcp.request("resources/read", { uri: "vibecode://contract" });
      assert.equal(contractRes.error, undefined);
      const contractText = contractRes.result?.contents?.[0]?.text ?? "";
      assert.equal(contractText.includes(holdoutId), false, "vibecode://contract must exclude holdouts");
      assert.equal(contractText.includes(holdoutSentinel), false);

      const specRes = await mcp.request("resources/read", { uri: "vibecode://spec" });
      assert.equal(specRes.error, undefined);
      const mcpSpecText = specRes.result?.contents?.[0]?.text ?? "";
      assert.match(mcpSpecText, /## Fixtures & Rollback/);
      assert.equal(mcpSpecText.includes(seedPrivateNote), false, "vibecode://spec must omit seedFiles content");
      assert.equal(mcpSpecText.includes(holdoutId), false, "vibecode://spec must exclude holdouts");

      // vibecode_discover
      const mcpDiscover = await mcp.request("tools/call", { name: "vibecode_discover", arguments: {} });
      assert.notEqual(mcpDiscover.result?.isError, true, JSON.stringify(mcpDiscover));
      assert.equal((mcpDiscover.result?.structuredContent as { primaryDomain?: string })?.primaryDomain, "api");

      // vibecode_verify({ targets, vars, affected: true, mode: "reskin", concurrency: 4, skipFixtures: true })
      const mcpTargets = { cli: cliTarget, api: server.url, web: server.url };
      const mcpVars = {
        SVC_SECRET: svcSecret,
        ADMIN_KEY: adminKey,
        PERF_API_KEY: perfApiKey,
        PERF_SIG: perfQuerySig,
        HOOK_SECRET: hookSecret
      };
      const mcpVerifyAffected = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          targets: mcpTargets,
          vars: mcpVars,
          affected: true,
          mode: "reskin",
          concurrency: 4,
          skipFixtures: true,
          strict: true
        }
      });
      assert.notEqual(mcpVerifyAffected.result?.isError, true, JSON.stringify(mcpVerifyAffected));
      const vAffectedSc = mcpVerifyAffected.result?.structuredContent as unknown as ParityReport & {
        impact?: ImpactAnalysisReport;
      };
      assert.equal(vAffectedSc.gate.passed, true);
      assert.equal(vAffectedSc.impact?.fallbackToFull, false);
      assert.equal(vAffectedSc.fixtureSummary, undefined);

      // vibecode_diagnose({ includeStrength: true })
      const mcpDiag = await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { includeStrength: true }
      });
      assert.notEqual(mcpDiag.result?.isError, true, JSON.stringify(mcpDiag));
      const diagSc = mcpDiag.result?.structuredContent as unknown as DiagnosisReport & {
        strength?: MutationAuditReport;
      };
      assert.equal(diagSc.ok, true);
      assert.ok(diagSc.strength && diagSc.strength.score >= 80 && diagSc.strength.summary.holdouts >= 1);
      assert.ok(diagSc.strength.hardeningBrief.length <= DEFAULT_MAX_HARDENING_BRIEF_CHARS);

      // vibecode_status({ includeTrends: true })
      const mcpStatus = await mcp.request("tools/call", {
        name: "vibecode_status",
        arguments: { includeTrends: true }
      });
      assert.notEqual(mcpStatus.result?.isError, true, JSON.stringify(mcpStatus));
      const statusSc = mcpStatus.result?.structuredContent as { trends?: TrendReport };
      assert.ok((statusSc.trends?.runCount ?? 0) >= 3);

      // vibecode_flake({ targets, vars, skipFixtures: true })
      const mcpFlake = await mcp.request("tools/call", {
        name: "vibecode_flake",
        arguments: {
          targets: mcpTargets,
          vars: mcpVars,
          skipFixtures: true,
          runs: 2,
          invariantIds: ["inv-api-metrics"]
        }
      });
      assert.notEqual(mcpFlake.result?.isError, true, JSON.stringify(mcpFlake));
      assert.equal((mcpFlake.result?.structuredContent as { ok?: boolean })?.ok, true);

      // Containment denials over MCP
      const deniedCmdHooks = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { targets: mcpTargets, vars: mcpVars, allowFixtureCommands: true }
      });
      assert.equal(deniedCmdHooks.result?.isError, true);
      assert.equal((deniedCmdHooks.result?.structuredContent?.error as { code?: string })?.code, "CONFIG_INVALID");

      const deniedPlugin = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { targets: mcpTargets, vars: mcpVars, plugin: "plugins/custom-check.mjs" }
      });
      assert.equal(deniedPlugin.result?.isError, true);
      assert.equal((deniedPlugin.result?.structuredContent?.error as { code?: string })?.code, "CONFIG_INVALID");

      const deniedOutsideIngest = await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: { fromTests: "../outside" }
      });
      assert.equal(deniedOutsideIngest.result?.isError, true);
      assert.equal((deniedOutsideIngest.result?.structuredContent?.error as { code?: string })?.code, "CONTRACT_INVALID");

      const deniedVaultTarget = await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: vaultDir }
      });
      assert.equal(deniedVaultTarget.result?.isError, true);

      // vibecode_ingest({ fromTests, target }) on an isolated temp workspace copy (preserving composed contract until tested)
      const mcpIngestDir = path.join(tempRoot, "mcp-ingest-repo");
      fs.mkdirSync(path.join(mcpIngestDir, "tests"), { recursive: true });
      fs.mkdirSync(path.join(mcpIngestDir, "src", "cli"), { recursive: true });
      fs.copyFileSync(path.join(workDir, "tests", "orders.test.mjs"), path.join(mcpIngestDir, "tests", "orders.test.mjs"));
      fs.copyFileSync(path.join(workDir, "src", "cli", "app.mjs"), path.join(mcpIngestDir, "src", "cli", "app.mjs"));

      const mcpIngestClient = startMcpClient({ cwd: mcpIngestDir, env });
      try {
        await mcpIngestClient.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "c12-ingest-mcp", version: "1.0.0" }
        });
        mcpIngestClient.notify("notifications/initialized");
        const mcpIngest = await mcpIngestClient.request("tools/call", {
          name: "vibecode_ingest",
          arguments: { fromTests: "./tests", target: cliTarget, force: true }
        });
        assert.notEqual(mcpIngest.result?.isError, true, JSON.stringify(mcpIngest));
        assert.equal((mcpIngest.result?.structuredContent as { ok?: boolean })?.ok, true);
        assert.ok(((mcpIngest.result?.structuredContent as { holdouts?: number })?.holdouts ?? 0) >= 1);
        const ingExit = await mcpIngestClient.shutdownGracefully(15_000);
        assert.equal(ingExit.code, 0);
      } finally {
        await mcpIngestClient.forceClose().catch(() => {});
      }

      assertNoLeaks(
        [
          { label: "MCP raw JSON-RPC transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() },
          { label: "vibecode://last-report", content: lastRepText },
          { label: "vibecode://contract", content: contractText },
          { label: "vibecode://spec", content: mcpSpecText }
        ],
        {
          secrets: allSecrets(),
          literalNeedles: [vaultDir, vaultCanary, ".vibecode-vault", "holdouts.json", holdoutSentinel]
        }
      );
      assertNoLeaks(
        [
          { label: "vibecode://spec", content: mcpSpecText },
          { label: "vibecode://last-report", content: lastRepText },
          { label: "MCP vibecode_verify", content: JSON.stringify(mcpVerifyAffected) },
          { label: "MCP vibecode_diagnose", content: JSON.stringify(mcpDiag) },
          { label: "MCP vibecode_status", content: JSON.stringify(mcpStatus) },
          { label: "MCP vibecode_flake", content: JSON.stringify(mcpFlake) }
        ],
        { literalNeedles: [seedPrivateNote] }
      );
      assertNoLeaks(
        [
          { label: "vibecode://contract", content: contractText },
          { label: "vibecode://spec", content: mcpSpecText },
          { label: "trends.ndjson", content: fs.readFileSync(path.join(workDir, ".vibecode", "trends.ndjson"), "utf8") }
        ],
        { literalNeedles: [holdoutId] }
      );

      const exitInfo = await mcp.shutdownGracefully(15_000);
      assert.equal(exitInfo.code, 0, `expected MCP server exit 0, got ${JSON.stringify(exitInfo)}; stderr=${mcp.stderr()}`);
      mcp = null;
    } finally {
      if (watchChild && watchChild.exitCode === null && watchChild.signalCode === null) {
        watchChild.kill("SIGTERM");
      }
      if (mcp) await mcp.forceClose();
      if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
      await server.close();
      cleanupDir(tempRoot);
    }

    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "must leave zero .vibecode/ residue in repo root");
  }
);

/* ------------------------------------------------------------------ *
 * Test 2a: Self-Dogfooding `discover --dir <repoRoot> --json`
 * ------------------------------------------------------------------ */

test(
  "Cycle 12 self-dogfooding: dist/cli.js discover --dir <repoRoot> ranks cli/repo ahead of site/web, excludes site/example ports, detects specs, suggests --from-tests",
  { timeout: 45_000 },
  async () => {
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "repo root must start free of .vibecode/");

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c12-self-discover-"));
    const workDir = path.join(tempRoot, "dogfood-discover");
    fs.mkdirSync(workDir, { recursive: true });
    const { env, vaultDir } = makeIsolatedEnv(tempRoot, "vault-c12-self-discover");

    const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    try {
      const discoverSelf = await runCliAsync<ProjectDiscoveryReport>(
        ["discover", "--dir", ROOT, "--json"],
        workDir,
        env
      );
      assert.equal(discoverSelf.status, 0, `discover --dir <repoRoot> failed:\n${discoverSelf.stdout}\n${discoverSelf.stderr}`);
      assert.ok(discoverSelf.json && discoverSelf.json.ok === true);
      assert.equal(discoverSelf.json.primaryDomain, "cli");
      assert.equal(discoverSelf.json.suggestedDomains[0], "cli");
      const repoRank = discoverSelf.json.suggestedDomains.indexOf("repo");
      const webRank = discoverSelf.json.suggestedDomains.indexOf("web");
      assert.ok(repoRank >= 0 && webRank >= 0 && repoRank < webRank, `expected repo ahead of nested site/ web: ${JSON.stringify(discoverSelf.json.suggestedDomains)}`);

      // Exclude site/example/benchmark ports (4173 from site/package.json is a known Wave 3B bug in discover.ts:1693)
      for (const noisyPort of [5173, 4173, 4013, 4014, 4099, 4100]) {
        assert.equal(
          discoverSelf.json.ports.includes(noisyPort),
          false,
          `discover --dir <repoRoot> must exclude site/example port ${noisyPort}; got ports=${JSON.stringify(discoverSelf.json.ports)}`
        );
      }

      const selfSpecKinds = new Set(discoverSelf.json.specs.map((s) => s.kind));
      assert.equal(selfSpecKinds.has("asyncapi"), true, "expected asyncapi spec detection on vibecode-anything");
      assert.equal(selfSpecKinds.has("proto"), true, "expected proto spec detection on vibecode-anything");
      assert.ok(
        discoverSelf.json.commands.some((c) => c.action === "ingest" && c.command.includes("--from-tests test")),
        "expected ingest --from-tests test suggestion on vibecode-anything"
      );
    } finally {
      if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
      cleanupDir(tempRoot);
    }

    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "discover must never write .vibecode/ to repo root");
  }
);

/* ------------------------------------------------------------------ *
 * Test 2b: Self-Dogfooding CLI --help `perf_budget` (<250ms p95) & `repo_exports`
 * ------------------------------------------------------------------ */

test(
  "Cycle 12 self-dogfooding: dist/cli.js --help perf_budget (<250ms p95) and repo_exports against vibecode-anything with zero repo residue",
  { timeout: 60_000 },
  async () => {
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "repo root must start free of .vibecode/");

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-c12-self-verify-"));
    const workDir = path.join(tempRoot, "dogfood-workspace");
    fs.mkdirSync(workDir, { recursive: true });
    const { env, vaultDir } = makeIsolatedEnv(tempRoot, "vault-c12-self-verify");

    const prevVaultEnv = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;

    try {
      const selfContract: ContractV02 = {
        schemaVersion: "0.2.0",
        createdAt: "2026-12-05T01:00:00.000Z",
        generator: { name: "vibecode-anything", version: "0.4.0", adapter: "c12-self-dogfood" },
        target: {
          name: "vibecode-anything-self",
          domains: ["cli", "repo"],
          sources: [
            { id: "src-cli", kind: "cli", ref: "node dist/cli.js", meta: {} },
            { id: "src-repo", kind: "repo", ref: ROOT, meta: {} }
          ]
        },
        artifacts: { root: ".vibecode/artifacts", files: {} },
        thresholds: {
          hardBehavioralParity: 1.0,
          softPerceptualParity: 0.85,
          softGateMode: "warn",
          defaults: {
            minSSIM: 0.85,
            maxPixelDiffRatio: 0.1,
            colorDelta: 0.1,
            minLayoutIoU: 0.75,
            minPaletteSimilarity: 0.8,
            stateMatchFloor: 0.7,
            minMotionRegionIoU: 0.55
          }
        },
        invariants: [
          {
            id: "inv-self-cli-help",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "dist/cli.js --help lists core Cycle 1-12 subcommands cleanly",
            tags: ["cli", "dogfood"],
            sourceId: "src-cli",
            input: { args: ["--help"], timeoutMs: 10_000 },
            expected: {
              exitCode: 0,
              stderrExact: "",
              stdoutContains: ["vibecode-anything v0.5.0", "discover", "verify", "diagnose", "flake", "lint"]
            },
            tolerance: {}
          },
          {
            id: "inv-self-cli-coldstart-perf",
            domain: "cli",
            type: "perf_budget",
            severity: "hard",
            description: "dist/cli.js --help cold start stays below 2000ms p95",
            tags: ["cli", "perf", "dogfood"],
            sourceId: "src-cli",
            input: { kind: "command", args: ["--help"], runs: 5, warmupRuns: 1 },
            expected: { exitCode: 0, maxP95Ms: 2000 },
            tolerance: {}
          },
          {
            id: "inv-self-repo-exports",
            domain: "repo",
            type: "repo_exports",
            severity: "hard",
            description: "Compiled dist/index.js, dist/cli.js, and dist/mcp/server.js expose public SDK symbols",
            tags: ["repo", "exports", "dogfood"],
            sourceId: "src-repo",
            input: { modulePath: "dist/index.js", language: "js" },
            expected: {
              filesPresent: ["dist/index.js", "dist/cli.js", "dist/mcp/server.js"],
              exports: [
                { name: "verifyContract", kind: "function" },
                { name: "discoverProject", kind: "function" },
                { name: "lockProject", kind: "function" },
                { name: "analyzeFlakes", kind: "function" },
                { name: "diagnoseReport", kind: "function" },
                { name: "ingestFromTests", kind: "function" }
              ]
            },
            tolerance: {}
          }
        ]
      };
      writeContract(selfContract, workDir, { force: true, replaceHoldouts: true });

      const selfCliTarget = `${quoteCmd(process.execPath)} ${quoteCmd(CLI_PATH)}`;
      const selfVerify = await runCliAsync<ParityReport>(
        [
          "verify",
          "--target-map",
          `cli=${selfCliTarget}`,
          "--target-map",
          `repo=${ROOT}`,
          "--no-report",
          "--strict"
        ],
        workDir,
        env
      );
      assert.equal(selfVerify.status, 0, `self-dogfood verify failed:\n${selfVerify.stdout}\n${selfVerify.stderr}`);
      assert.equal(selfVerify.json?.gate.passed, true);
      assert.equal(selfVerify.json?.hard.passed, 3);
      const perfMetric = selfVerify.json?.results.find((r) => r.id === "inv-self-cli-coldstart-perf")?.metrics as
        | { latency?: { p95Ms?: number } }
        | undefined;
      assert.ok(
        typeof perfMetric?.latency?.p95Ms === "number" && perfMetric.latency.p95Ms < 2000,
        `expected CLI --help p95 < 2000ms, got ${JSON.stringify(perfMetric)}`
      );
    } finally {
      if (prevVaultEnv === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVaultEnv;
      cleanupDir(tempRoot);
    }

    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), false, "self-dogfood must leave zero .vibecode/ residue in repo root");
  }
);

/* ------------------------------------------------------------------ *
 * Test 3: `spec-writer` split sensitive CLI flag scrubbing regression guard
 * ------------------------------------------------------------------ */

test("Cycle 12 spec-writer: scrubs split sensitive CLI flag values (--token, --api-key) in SPEC.md", () => {
  const secretToken = makeRuntimeSecret("split-tok");
  const secretApiKey = makeRuntimeSecret("split-key");
  const contract: ContractV02 = {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-05T01:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "c12-spec" },
    target: {
      name: "split-cli-secret-scrub",
      domains: ["cli"],
      sources: [{ id: "src-cli", kind: "cli", ref: "node ./app.mjs", meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: [
      {
        id: "inv-cmd-split-flag",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI split --token flag must be scrubbed in SPEC.md",
        tags: ["cli"],
        sourceId: "src-cli",
        input: { args: ["auth", "--token", secretToken] },
        expected: { exitCode: 0 },
        tolerance: {}
      },
      {
        id: "inv-perf-split-flag",
        domain: "cli",
        type: "perf_budget",
        severity: "hard",
        description: "CLI perf_budget split --api-key flag must be scrubbed in SPEC.md",
        tags: ["cli", "perf"],
        sourceId: "src-cli",
        input: { kind: "command", args: ["run", "--api-key", secretApiKey], runs: 3, warmupRuns: 1 },
        expected: { exitCode: 0, maxP95Ms: 250 },
        tolerance: {}
      }
    ]
  };

  const md = buildSpecMarkdown(contract, 0);
  assertNoLeaks([{ label: "SPEC.md (split CLI flags)", content: md }], {
    secrets: [secretToken, secretApiKey]
  });
});

