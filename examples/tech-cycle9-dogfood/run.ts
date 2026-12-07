#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { encodePng } from "../../dist/core/png.js";
import { encodeWsServerFrame } from "../../dist/core/mock-server.js";
import {
  decodeWsFrames,
  formatPrettyHarExport,
  formatPrettyLoadExport,
  makeDefaultContract,
  verifyContract,
  writeHarArchive,
  writeLoadSuite
} from "../../dist/index.js";
import type { ContractV02, RgbaImage } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  changed?: boolean;
  breaking?: boolean;
  outPath?: string;
  gate?: { passed?: boolean };
  hard?: { parity?: number };
  strength?: { ok?: boolean };
  results?: Array<{ status?: string; metrics?: { cached?: boolean } }>;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface RpcResponse {
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string };
}

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

function runVibecode(
  args: string[],
  cwd: string,
  vaultDir: string
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: CliJson | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as CliJson) : null;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function startMcpStdio(cwd: string, vaultDir: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir, VIBECODE_MCP_DEBUG: "" };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}; stderr=${stderr}`));
      }, 60_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    child.kill();
    if (child.exitCode === null) {
      await once(child, "close").catch(() => {});
    }
  }

  return { request, notify, close };
}

function makeContrastPng(width: number, height: number, bg: [number, number, number], fg: [number, number, number]): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBar = x >= 20 && x < width - 20 && y >= 42 && y < 56;
      const [r, g, b] = inBar ? fg : bg;
      const p = (y * width + x) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = 255;
    }
  }
  const img: RgbaImage = { width, height, data };
  return encodePng(img);
}

function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function startStreamServer(
  handler: http.RequestListener,
  wsHandler?: (msg: string, sendText: (text: string) => void, closeWith: (code: number) => void) => void
) {
  const server = http.createServer(handler);
  const sockets = new Set<net.Socket>();
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
  });
  if (wsHandler) {
    server.on("upgrade", (req, rawSocket, head) => {
      const socket = rawSocket as net.Socket;
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      const key = String(req.headers["sec-websocket-key"] || "");
      const accept = crypto.createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      const sendText = (text: string): void => {
        if (socket.writable && !socket.destroyed) socket.write(encodeWsServerFrame(0x1, Buffer.from(text, "utf8")));
      };
      const closeWith = (code: number): void => {
        if (socket.writable && !socket.destroyed) {
          const b = Buffer.alloc(2);
          b.writeUInt16BE(code & 0xffff, 0);
          socket.write(encodeWsServerFrame(0x8, b));
          socket.end();
        }
      };
      let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      const processBuf = (): void => {
        const dec = decodeWsFrames(buf, 1024 * 1024);
        buf = Buffer.from(dec.remainder);
        for (const f of dec.frames) {
          if (f.opcode === 0x8) {
            closeWith(1000);
            return;
          }
          if (f.opcode === 0x9) {
            if (socket.writable && !socket.destroyed) socket.write(encodeWsServerFrame(0xa, f.payload));
            continue;
          }
          if (f.opcode === 0x1) wsHandler(f.payload.toString("utf8"), sendText, closeWith);
        }
      };
      if (buf.length > 0) processBuf();
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        processBuf();
      });
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  return {
    httpUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        server.close(() => resolve());
      })
  };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-c9-"));
const wcagDir = path.join(tempRoot, "wcag");
const apiDir = path.join(tempRoot, "api");
const streamDir = path.join(tempRoot, "stream");
const wfDir = path.join(tempRoot, "workflow");
const selfDir = path.join(tempRoot, "self");
const vaultDir = path.join(tempRoot, "vault");
for (const d of [wcagDir, apiDir, streamDir, wfDir, path.join(selfDir, ".vibecode"), vaultDir]) {
  fs.mkdirSync(d, { recursive: true });
}

const STRIPE_SECRET = "whsec_demo_cycle9_stripe";
const GITHUB_SECRET = "ghsec_demo_cycle9_github";
let jobSeq = 0;

const apiServer = http.createServer(async (req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  const bodyBuf = await readReqBody(req);

  if (req.method === "GET" && u.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "GET" && u.pathname === "/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, tool: "vibecode-anything" }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/jobs") {
    const parsed = bodyBuf.length ? (JSON.parse(bodyBuf.toString("utf8")) as { callbackUrl?: string }) : {};
    const jobId = `job-${++jobSeq}`;
    if (parsed.callbackUrl) {
      const cbUrl = parsed.callbackUrl;
      setTimeout(() => {
        const payload = JSON.stringify({ eventId: `evt_${jobId}`, jobId, event: "job.completed" });
        const ts = Math.floor(Date.now() / 1000);
        const v1 = crypto.createHmac("sha256", STRIPE_SECRET).update(`${ts}.${payload}`, "utf8").digest("hex");
        void fetch(cbUrl, {
          method: "POST",
          headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${v1}` },
          body: payload
        }).catch(() => undefined);
      }, 25);
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ jobId, status: "queued" }));
    return;
  }
  if (req.method === "GET" && /^\/jobs\/[^/]+$/.test(u.pathname)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "completed" }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/webhooks/inbound") {
    const sig = String(req.headers["x-hub-signature-256"] ?? "");
    const expected = "sha256=" + crypto.createHmac("sha256", GITHUB_SECRET).update(bodyBuf).digest("hex");
    res.writeHead(sig === expected ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: sig === expected }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
const apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

const refStream = await startStreamServer(
  (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: token\ndata: {"ts":"2026-01-01T00:00:00.000Z","msg":"  hello  "}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  },
  (msg, sendText, closeWith) => {
    const parsed = JSON.parse(msg) as { type?: string };
    sendText(parsed.type === "ping" ? "PONG 2026-01-01T00:00:00.000Z\r\n" : "ERR");
    closeWith(1000);
  }
);

const candStream = await startStreamServer(
  (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: token\ndata: {"ts":"2026-12-06T22:00:00.000Z","msg":"hello"}\n\n');
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  },
  (msg, sendText, closeWith) => {
    const parsed = JSON.parse(msg) as { type?: string };
    sendText(parsed.type === "ping" ? "PONG 2026-12-06T22:00:00.000Z\n" : "ERR");
    closeWith(1000);
  }
);

try {
  // 1. --wcag-level aa vs aaa + replay cache isolation
  const refPng = path.join(wcagDir, "ref.png");
  const midPng = path.join(wcagDir, "mid.png");
  fs.writeFileSync(refPng, makeContrastPng(200, 100, [255, 255, 255], [0, 0, 0]));
  fs.writeFileSync(midPng, makeContrastPng(200, 100, [255, 255, 255], [102, 102, 102]));

  const cmpAa = await runVibecode(
    ["compare", "--domain", "image", "--ref", refPng, "--target", midPng, "--mode", "reskin", "--wcag-level", "aa", "--strict"],
    wcagDir,
    vaultDir
  );
  assert.equal(cmpAa.status, 0);
  const cmpAaa = await runVibecode(
    ["compare", "--domain", "image", "--ref", refPng, "--target", midPng, "--mode", "reskin", "--wcag-level", "aaa", "--strict"],
    wcagDir,
    vaultDir
  );
  assert.equal(cmpAaa.status, 1);

  const ingImg = await runVibecode(["ingest", "--domain", "image", "--source", midPng, "--force"], wcagDir, vaultDir);
  assert.equal(ingImg.status, 0);
  const verAa1 = await runVibecode(
    ["verify", "--target", midPng, "--mode", "exact", "--wcag-level", "aa", "--strict", "--cache"],
    wcagDir,
    vaultDir
  );
  assert.equal(verAa1.status, 0);
  const verAa2 = await runVibecode(
    ["verify", "--target", midPng, "--mode", "exact", "--wcag-level", "aa", "--strict", "--cache"],
    wcagDir,
    vaultDir
  );
  assert.equal(verAa2.status, 0);
  assert.equal(verAa2.json?.results?.every((r) => r.metrics?.cached === true), true);
  const verAaa = await runVibecode(
    ["verify", "--target", midPng, "--mode", "exact", "--wcag-level", "aaa", "--strict", "--cache"],
    wcagDir,
    vaultDir
  );
  assert.equal(verAaa.status, 1);
  console.log("1. wcag-level aa vs aaa (compare + verify --cache) -> ok (aa=exit 0, aaa=exit 1, cacheIsolated=true)");

  // 2. export-load + export-har outPath (CLI + SDK)
  const endpointsPath = path.join(apiDir, "endpoints.json");
  fs.writeFileSync(
    endpointsPath,
    JSON.stringify([{ id: "health", method: "GET", path: "/health", expectedStatus: 200, expectedJsonSubset: { ok: true } }]),
    "utf8"
  );
  const ingApi = await runVibecode(
    ["ingest", "--domain", "api", "--source", apiUrl, "--endpoints", endpointsPath, "--force"],
    apiDir,
    vaultDir
  );
  assert.equal(ingApi.status, 0);

  const loadOut = path.join(apiDir, "suite.k6.js");
  const harOut = path.join(apiDir, "suite.har");
  const expLoad = await runVibecode(["export-load", "--format", "k6", "--out", loadOut, "--base-url", apiUrl], apiDir, vaultDir);
  assert.equal(expLoad.status, 0);
  assert.ok(expLoad.json?.outPath);
  assert.equal(fs.realpathSync.native(expLoad.json.outPath), fs.realpathSync.native(loadOut));

  const expHar = await runVibecode(["export-har", "--out", harOut, "--base-url", apiUrl], apiDir, vaultDir);
  assert.equal(expHar.status, 0);
  assert.ok(expHar.json?.outPath);
  assert.equal(fs.realpathSync.native(expHar.json.outPath), fs.realpathSync.native(harOut));

  const apiContract = JSON.parse(fs.readFileSync(path.join(apiDir, ".vibecode", "contract.json"), "utf8")) as ContractV02;
  const sdkLoad = writeLoadSuite(apiContract, path.join(apiDir, "sdk.bench.mjs"), { format: "node-bench", baseUrl: apiUrl });
  const sdkHar = writeHarArchive(apiContract, path.join(apiDir, "sdk.har"), { baseUrl: apiUrl, pretty: true });
  assert.ok(sdkLoad.outPath && fs.existsSync(sdkLoad.outPath));
  assert.ok(sdkHar.outPath && fs.existsSync(sdkHar.outPath));
  assert.match(formatPrettyLoadExport(sdkLoad), /Output:\s+/);
  assert.match(formatPrettyHarExport(sdkHar), /Output:\s+/);
  console.log("2. export-load + export-har outPath (CLI + SDK) -> ok (outPath populated)");

  // 3. diff --with + lint --strength
  const nonBreakPath = path.join(apiDir, "next.contract.json");
  const breakPath = path.join(apiDir, "broken.contract.json");
  fs.writeFileSync(
    nonBreakPath,
    JSON.stringify({
      ...apiContract,
      invariants: [
        ...apiContract.invariants,
        {
          id: "inv-api-extra",
          domain: "api",
          type: "http",
          severity: "hard",
          description: "Extra status check",
          tags: ["api"],
          sourceId: "src-1",
          input: { method: "GET", path: "/status" },
          expected: { status: 200 },
          tolerance: {}
        }
      ]
    }),
    "utf8"
  );
  fs.writeFileSync(breakPath, JSON.stringify({ ...apiContract, invariants: [] }), "utf8");

  const diffOk = await runVibecode(["diff", "--with", nonBreakPath], apiDir, vaultDir);
  assert.equal(diffOk.status, 0);
  assert.equal(diffOk.json?.breaking, false);
  const diffBreak = await runVibecode(["diff", "--with", breakPath], apiDir, vaultDir);
  assert.equal(diffBreak.status, 1);
  assert.equal(diffBreak.json?.breaking, true);
  const lintRes = await runVibecode(["lint", "--strength"], apiDir, vaultDir);
  assert.equal(lintRes.status, 0);
  assert.equal(lintRes.json?.strength?.ok, true);
  console.log("3. diff --with (non-breaking=exit 0, breaking=exit 1) + lint --strength -> ok");

  // 4. --domain stream (SSE + ws://)
  const cmpSse = await runVibecode(
    ["compare", "--domain", "stream", "--ref", `${refStream.httpUrl}/events`, "--target", `${candStream.httpUrl}/events`, "--normalize", "timestamps,trim"],
    streamDir,
    vaultDir
  );
  assert.equal(cmpSse.status, 0);
  const cmpWs = await runVibecode(
    [
      "compare",
      "--domain",
      "stream",
      "--ref",
      `${refStream.wsUrl}/ws`,
      "--target",
      `${candStream.wsUrl}/ws`,
      "--probe",
      'send:{"type":"ping"}',
      "--normalize",
      "crlf,timestamps,trim"
    ],
    streamDir,
    vaultDir
  );
  assert.equal(cmpWs.status, 0);
  assert.equal(fs.existsSync(path.join(streamDir, ".vibecode")), false);
  console.log("4. --domain stream (SSE + ws://) -> ok (sse=exit 0, ws=exit 0)");

  // 5. http_workflow (poll + callback + hmacSign) + stdio MCP
  const flowPath = path.join(wfDir, "flow.json");
  fs.writeFileSync(
    flowPath,
    JSON.stringify({
      id: "c9-demo-workflow",
      callbackServer: true,
      steps: [
        { id: "create", method: "POST", path: "/jobs", body: { callbackUrl: "{{callback.url}}" }, extract: { jobId: "$.jobId" }, expected: { status: 202 } },
        { id: "poll_job", method: "GET", path: "/jobs/{{steps.create.extracted.jobId}}", poll: { intervalMs: 15, maxAttempts: 3, untilJsonPath: [{ path: "$.status", equals: "completed" }] }, expected: { status: 200 } },
        { id: "wait_cb", callback: { method: "POST", path: "/hook", timeoutMs: 3000, hmac: { header: "Stripe-Signature", secretVar: "WEBHOOK_SECRET", format: "stripe", toleranceSec: 60 } }, expected: { status: 200 } },
        { id: "outbound", method: "POST", path: "/webhooks/inbound", body: { jobId: "{{steps.create.extracted.jobId}}" }, hmacSign: { header: "X-Hub-Signature-256", secretVar: "GITHUB_SECRET", format: "github" }, expected: { status: 200 } }
      ]
    }),
    "utf8"
  );
  const ingWf = await runVibecode(["ingest", "--domain", "api", "--flow", flowPath, "--force"], wfDir, vaultDir);
  assert.equal(ingWf.status, 0);
  const verWf = await runVibecode(
    ["verify", "--target", apiUrl, "--var", `WEBHOOK_SECRET=${STRIPE_SECRET}`, "--var", `GITHUB_SECRET=${GITHUB_SECRET}`, "--strict"],
    wfDir,
    vaultDir
  );
  assert.equal(verWf.status, 0);
  assert.equal(verWf.json?.gate?.passed, true);

  const mcpRefPng = path.join(wfDir, "mcp-ref.png");
  const mcpMidPng = path.join(wfDir, "mcp-mid.png");
  fs.copyFileSync(refPng, mcpRefPng);
  fs.copyFileSync(midPng, mcpMidPng);
  const mcp = startMcpStdio(wfDir, vaultDir);
  try {
    await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tech-cycle9-dogfood", version: "1.0.0" } });
    mcp.notify("notifications/initialized");
    const mcpVer = await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: apiUrl, vars: { WEBHOOK_SECRET: STRIPE_SECRET, GITHUB_SECRET }, strict: true }
    });
    assert.equal(mcpVer.error, undefined);
    const passed = (mcpVer.result as { structuredContent?: CliJson })?.structuredContent?.gate?.passed;
    assert.equal(passed, true);
    const mcpCmp = await mcp.request("tools/call", {
      name: "vibecode_compare",
      arguments: { domain: "image", ref: mcpRefPng, target: mcpMidPng, mode: "reskin", wcagLevel: "aa", strict: true }
    });
    assert.equal(mcpCmp.error, undefined);
    assert.equal((mcpCmp.result as { structuredContent?: CliJson })?.structuredContent?.ok, true);
  } finally {
    await mcp.close();
  }
  console.log("5. http_workflow (poll + callback + hmacSign) + stdio MCP -> ok (gate.passed=true)");

  // 6. Self-dogfood vibecode-anything (cli + api + --help)
  const helpRes = await runVibecode(["--help"], selfDir, vaultDir);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--wcag-level <aa\|aaa>/);
  const ingHelp = await runVibecode(["ingest", "--help"], selfDir, vaultDir);
  assert.equal(ingHelp.status, 0);
  const quotedSelfCli = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;
  const baseSelf = makeDefaultContract({
    name: "vibecode-self",
    domain: "cli",
    source: quotedSelfCli
  });
  const selfContract: ContractV02 = {
    ...baseSelf,
    target: {
      ...baseSelf.target,
      domains: ["cli", "api"]
    },
    invariants: [
      {
        id: "inv-self-version",
        domain: "cli",
        type: "command",
        severity: "hard",
        description: "CLI version check",
        tags: ["cli"],
        sourceId: "src-1",
        input: { args: ["--version"] },
        expected: { exitCode: 0, stdoutContains: ["vibecode-anything v"] },
        tolerance: {}
      },
      {
        id: "inv-self-api",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "API status check",
        tags: ["api"],
        sourceId: "src-1",
        input: { method: "GET", path: "/status" },
        expected: { status: 200, jsonSubset: { ok: true } },
        tolerance: {}
      }
    ]
  };
  fs.writeFileSync(path.join(selfDir, ".vibecode", "contract.json"), JSON.stringify(selfContract, null, 2), "utf8");
  const selfCli = await runVibecode(
    ["verify", "--target-map", `cli=${quotedSelfCli}`, "--target-map", `api=${apiUrl}`, "--strict"],
    selfDir,
    vaultDir
  );
  assert.equal(selfCli.status, 0);
  assert.equal(selfCli.json?.hard?.parity, 1);
  const selfSdk = await verifyContract(selfContract, {
    cwd: selfDir,
    targets: { cli: quotedSelfCli, api: apiUrl },
    strict: true
  });
  assert.equal(selfSdk.gate.passed, true);
  console.log("6. self-dogfood vibecode-anything (cli + api + --help) -> ok (parity=1, zero .vibecode/ residue)");
} finally {
  apiServer.closeAllConnections?.();
  await Promise.all([
    refStream.close(),
    candStream.close(),
    new Promise<void>((resolve) => apiServer.close(() => resolve()))
  ]);
  removeDirSafe(tempRoot);
}
