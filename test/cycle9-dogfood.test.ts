import test from "node:test";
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

import { encodePng } from "../dist/core/png.js";
import { encodeWsServerFrame } from "../dist/core/mock-server.js";
import {
  decodeWsFrames,
  formatPrettyHarExport,
  formatPrettyLoadExport,
  makeDefaultContract,
  verifyContract,
  writeHarArchive,
  writeLoadSuite
} from "../dist/index.js";
import type { ContractV02, RgbaImage } from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "dist", "cli.js");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface CliJson {
  ok?: boolean;
  command?: string;
  saved?: boolean;
  changed?: boolean;
  breaking?: boolean;
  outPath?: string;
  wcagLevel?: string;
  summary?: {
    parity?: number;
    passed?: number;
    failed?: number;
  };
  gate?: {
    passed?: boolean;
    status?: string;
    exitCode?: number;
  };
  hard?: {
    passed?: number;
    total?: number;
    parity?: number;
  };
  strength?: {
    ok?: boolean;
    score?: number;
  };
  results?: Array<{
    id?: string;
    status?: string;
    repro?: string;
    failures?: string[];
    metrics?: {
      cached?: boolean;
      wcag?: {
        level?: string;
        passed?: boolean;
        worstContrastRatio?: number;
      };
      stepSummaries?: Array<{
        id?: string;
        attempts?: number;
        passed?: boolean;
      }>;
    };
  }>;
  [k: string]: unknown;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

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
  vaultDir: string,
  extraEnv?: Record<string, string>
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, VIBECODE_VAULT_DIR: vaultDir, ...(extraEnv ?? {}) };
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
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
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
): Promise<{ httpUrl: string; wsUrl: string; close: () => Promise<void> }> {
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
        if (socket.writable && !socket.destroyed) {
          socket.write(encodeWsServerFrame(0x1, Buffer.from(text, "utf8")));
        }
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
            if (socket.writable && !socket.destroyed) {
              socket.write(encodeWsServerFrame(0xa, f.payload));
            }
            continue;
          }
          if (f.opcode === 0x1) {
            wsHandler(f.payload.toString("utf8"), sendText, closeWith);
          }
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

test(
  "Cycle 9 dogfood: --wcag-level aa vs aaa on compare/verify + cache isolation + stdio MCP parity",
  { timeout: 120_000 },
  async () => {
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c9-wcag-"));
    const workDir = path.join(tempRoot, "work");
    const cmpDir = path.join(tempRoot, "cmp");
    const mcpDir = path.join(tempRoot, "mcp");
    const vaultDir = path.join(tempRoot, "vault");
    for (const d of [workDir, cmpDir, mcpDir, vaultDir]) fs.mkdirSync(d, { recursive: true });

    try {
      // #000000 on #ffffff -> 21:1 contrast; #666666 on #ffffff -> ~5.74:1 (passes AA 4.5, fails AAA 7.0)
      const refPng = path.join(tempRoot, "ref.png");
      const midPng = path.join(tempRoot, "mid.png");
      fs.writeFileSync(refPng, makeContrastPng(200, 100, [255, 255, 255], [0, 0, 0]));
      fs.writeFileSync(midPng, makeContrastPng(200, 100, [255, 255, 255], [102, 102, 102]));

      // 1. Ephemeral compare --mode reskin --wcag-level aa vs aaa
      const cmpAa = await runVibecode(
        ["compare", "--domain", "image", "--ref", refPng, "--target", midPng, "--mode", "reskin", "--wcag-level", "aa", "--strict"],
        cmpDir,
        vaultDir
      );
      assert.equal(cmpAa.status, 0, `compare AA failed:\n${cmpAa.stdout}\n${cmpAa.stderr}`);
      assert.equal(cmpAa.json?.ok, true);
      assert.equal(cmpAa.json?.saved, false);
      assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

      const cmpAaa = await runVibecode(
        ["compare", "--domain", "image", "--ref", refPng, "--target", midPng, "--mode", "reskin", "--wcag-level", "aaa", "--strict"],
        cmpDir,
        vaultDir
      );
      assert.equal(cmpAaa.status, 1, `expected compare AAA to fail:\n${cmpAaa.stdout}`);
      assert.equal(cmpAaa.json?.ok, false);
      assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

      // 2. Ingest + verify --mode reskin --wcag-level aa vs aaa
      const ing = await runVibecode(["ingest", "--domain", "image", "--source", refPng, "--force"], workDir, vaultDir);
      assert.equal(ing.status, 0, ing.stderr);

      const verReskinAa = await runVibecode(
        ["verify", "--target", midPng, "--mode", "reskin", "--wcag-level", "aa", "--strict"],
        workDir,
        vaultDir
      );
      assert.equal(verReskinAa.status, 0, `verify reskin AA failed:\n${verReskinAa.stdout}\n${verReskinAa.stderr}`);
      assert.equal(verReskinAa.json?.gate?.passed, true);

      const verReskinAaa = await runVibecode(
        ["verify", "--target", midPng, "--mode", "reskin", "--wcag-level", "aaa", "--strict"],
        workDir,
        vaultDir
      );
      assert.equal(verReskinAaa.status, 1, `expected verify reskin AAA to fail:\n${verReskinAaa.stdout}`);
      assert.equal(verReskinAaa.json?.gate?.passed, false);

      // 3. mode=exact + --cache isolation between --wcag-level aa and --wcag-level aaa
      const ingMid = await runVibecode(["ingest", "--domain", "image", "--source", midPng, "--force"], mcpDir, vaultDir);
      assert.equal(ingMid.status, 0, ingMid.stderr);
      const exactAa1 = await runVibecode(
        ["verify", "--target", midPng, "--mode", "exact", "--wcag-level", "aa", "--strict", "--cache"],
        mcpDir,
        vaultDir
      );
      assert.equal(exactAa1.status, 0, exactAa1.stdout);
      const exactAa2 = await runVibecode(
        ["verify", "--target", midPng, "--mode", "exact", "--wcag-level", "aa", "--strict", "--cache"],
        mcpDir,
        vaultDir
      );
      assert.equal(exactAa2.status, 0, exactAa2.stdout);
      assert.equal(exactAa2.json?.results?.every((r) => r.metrics?.cached === true), true);

      const exactAaa = await runVibecode(
        ["verify", "--target", midPng, "--mode", "exact", "--wcag-level", "aaa", "--strict", "--cache"],
        mcpDir,
        vaultDir
      );
      assert.equal(exactAaa.status, 1, `expected verify exact AAA to fail despite AA cache:\n${exactAaa.stdout}`);
      const aaaFail = exactAaa.json?.results?.find((r) => r.status === "fail");
      assert.ok(aaaFail);
      assert.match(aaaFail.repro ?? "", /--wcag-level aaa/);

      // 4. Stdio MCP vibecode_compare + vibecode_verify with wcagLevel (files inside mcpDir workspace)
      const mcpRefPng = path.join(mcpDir, "mcp-ref.png");
      const mcpMidPng = path.join(mcpDir, "mcp-mid.png");
      fs.copyFileSync(refPng, mcpRefPng);
      fs.copyFileSync(midPng, mcpMidPng);
      const mcp = startMcpStdio(mcpDir, vaultDir);
      try {
        await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cycle9-dogfood-wcag", version: "1.0.0" }
        });
        mcp.notify("notifications/initialized");

        const mcpCmpAa = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: { domain: "image", ref: mcpRefPng, target: mcpMidPng, mode: "reskin", wcagLevel: "aa", strict: true }
        });
        assert.equal(mcpCmpAa.error, undefined, JSON.stringify(mcpCmpAa));
        const cmpAaSc = (mcpCmpAa.result as { structuredContent?: CliJson })?.structuredContent;
        assert.equal(cmpAaSc?.ok, true, JSON.stringify(mcpCmpAa.result));

        const mcpCmpAaa = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: { domain: "image", ref: mcpRefPng, target: mcpMidPng, mode: "reskin", wcagLevel: "aaa", strict: true }
        });
        assert.equal(mcpCmpAaa.error, undefined, JSON.stringify(mcpCmpAaa));
        const cmpAaaSc = (mcpCmpAaa.result as { structuredContent?: CliJson })?.structuredContent;
        assert.equal(cmpAaaSc?.ok, false, JSON.stringify(mcpCmpAaa.result));

        const mcpVerAa = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: { target: mcpMidPng, mode: "exact", wcagLevel: "AA", strict: true }
        });
        assert.equal(mcpVerAa.error, undefined, JSON.stringify(mcpVerAa));
        assert.equal((mcpVerAa.result as { structuredContent?: CliJson })?.structuredContent?.gate?.passed, true);

        const mcpVerAaa = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: { target: mcpMidPng, mode: "exact", wcagLevel: "AAA", strict: true }
        });
        assert.equal(mcpVerAaa.error, undefined, JSON.stringify(mcpVerAaa));
        assert.equal((mcpVerAaa.result as { structuredContent?: CliJson })?.structuredContent?.gate?.passed, false);
      } finally {
        await mcp.close();
      }
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    } finally {
      removeDirSafe(tempRoot);
    }
  }
);

test(
  "Cycle 9 dogfood: [REQ-M2T-013] export-load & export-har outPath (CLI + SDK) + diff --with + lint --strength",
  { timeout: 120_000 },
  async () => {
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c9-export-diff-"));
    const workDir = path.join(tempRoot, "work");
    const vaultDir = path.join(tempRoot, "vault");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const endpointsPath = path.join(workDir, "endpoints.json");
      fs.writeFileSync(
        endpointsPath,
        JSON.stringify([
          { id: "health", method: "GET", path: "/health", expectedStatus: 200, expectedJsonSubset: { ok: true } },
          { id: "items", method: "GET", path: "/items", expectedStatus: 200, expectedJsonSubset: { items: [] } }
        ]),
        "utf8"
      );

      const srv = http.createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/items") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

      try {
        const ing = await runVibecode(
          ["ingest", "--domain", "api", "--source", baseUrl, "--endpoints", endpointsPath, "--force"],
          workDir,
          vaultDir
        );
        assert.equal(ing.status, 0, ing.stderr);

        // 1. CLI export-load & export-har (JSON outPath + --pretty Output fallback)
        const loadOutCli = path.join(workDir, "k6-load.js");
        const harOutCli = path.join(workDir, "suite.har");
        const expLoadJson = await runVibecode(
          ["export-load", "--format", "k6", "--out", loadOutCli, "--base-url", baseUrl],
          workDir,
          vaultDir
        );
        assert.equal(expLoadJson.status, 0, expLoadJson.stderr);
        assert.ok(expLoadJson.json?.outPath);
        assert.equal(fs.realpathSync.native(expLoadJson.json.outPath), fs.realpathSync.native(loadOutCli));
        assert.equal(fs.existsSync(loadOutCli), true);

        const expLoadPretty = await runVibecode(
          ["export-load", "--format", "k6", "--out", loadOutCli, "--base-url", baseUrl, "--pretty"],
          workDir,
          vaultDir
        );
        assert.equal(expLoadPretty.status, 0, expLoadPretty.stderr);
        assert.match(expLoadPretty.stdout, /Output:\s+.*k6-load\.js/);

        const expHarJson = await runVibecode(
          ["export-har", "--out", harOutCli, "--base-url", baseUrl],
          workDir,
          vaultDir
        );
        assert.equal(expHarJson.status, 0, expHarJson.stderr);
        assert.ok(expHarJson.json?.outPath);
        assert.equal(fs.realpathSync.native(expHarJson.json.outPath), fs.realpathSync.native(harOutCli));
        assert.equal(fs.existsSync(harOutCli), true);

        const expHarPretty = await runVibecode(
          ["export-har", "--out", harOutCli, "--base-url", baseUrl, "--pretty"],
          workDir,
          vaultDir
        );
        assert.equal(expHarPretty.status, 0, expHarPretty.stderr);
        assert.match(expHarPretty.stdout, /Output:\s+.*suite\.har/);

        // 2. SDK writeLoadSuite / writeHarArchive outPath + formatPretty* fallback
        const contract = JSON.parse(fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8")) as ContractV02;
        const loadOutSdk = path.join(workDir, "sdk-load.mjs");
        const harOutSdk = path.join(workDir, "sdk-suite.har");
        const loadRes = writeLoadSuite(contract, loadOutSdk, { format: "node-bench", baseUrl });
        assert.ok(loadRes.outPath);
        assert.equal(fs.realpathSync.native(loadRes.outPath), fs.realpathSync.native(loadOutSdk));
        assert.match(formatPrettyLoadExport(loadRes), /Output:\s+.*sdk-load\.mjs/);

        const harRes = writeHarArchive(contract, harOutSdk, { baseUrl, pretty: true });
        assert.ok(harRes.outPath);
        assert.equal(fs.realpathSync.native(harRes.outPath), fs.realpathSync.native(harOutSdk));
        assert.match(formatPrettyHarExport(harRes), /Output:\s+.*sdk-suite\.har/);

        // 3. diff --with (non-breaking exit 0 vs breaking exit 1) + lint --strength
        const nonBreakingPath = path.join(workDir, "non-breaking.contract.json");
        const breakingPath = path.join(workDir, "breaking.contract.json");
        fs.writeFileSync(
          nonBreakingPath,
          JSON.stringify(
            {
              ...contract,
              invariants: [
                ...contract.invariants,
                {
                  id: "inv-api-extra",
                  domain: "api",
                  type: "http",
                  severity: "hard",
                  description: "Extra endpoint",
                  tags: ["api"],
                  sourceId: "src-1",
                  input: { method: "GET", path: "/version" },
                  expected: { status: 200 },
                  tolerance: {}
                }
              ]
            },
            null,
            2
          ),
          "utf8"
        );
        fs.writeFileSync(breakingPath, JSON.stringify({ ...contract, invariants: [] }, null, 2), "utf8");

        const diffOk = await runVibecode(["diff", "--with", nonBreakingPath], workDir, vaultDir);
        assert.equal(diffOk.status, 0, diffOk.stderr);
        assert.equal(diffOk.json?.changed, true);
        assert.equal(diffOk.json?.breaking, false);

        const diffBreak = await runVibecode(["diff", "--with", breakingPath], workDir, vaultDir);
        assert.equal(diffBreak.status, 1, diffBreak.stderr);
        assert.equal(diffBreak.json?.breaking, true);

        const diffPretty = await runVibecode(["diff", "--with", nonBreakingPath, "--pretty"], workDir, vaultDir);
        assert.equal(diffPretty.status, 0, diffPretty.stderr);
        assert.match(diffPretty.stdout, /inv-api-extra/);

        const lintRes = await runVibecode(["lint", "--strength"], workDir, vaultDir);
        assert.equal(lintRes.status, 0, lintRes.stdout + lintRes.stderr);
        assert.equal(lintRes.json?.ok, true);
        assert.equal(lintRes.json?.strength?.ok, true);

        const lintPretty = await runVibecode(["lint", "--strength", "--pretty"], workDir, vaultDir);
        assert.equal(lintPretty.status, 0, lintPretty.stdout + lintPretty.stderr);
        assert.match(lintPretty.stdout, /Combined Gate:\s+PASS/);
      } finally {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    } finally {
      removeDirSafe(tempRoot);
    }
  }
);

test(
  "Cycle 9 dogfood: --domain stream (ws:// + SSE) + http_workflow (poll/callback/hmacSign) via CLI & stdio MCP",
  { timeout: 120_000 },
  async () => {
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c9-stream-wf-"));
    const streamDir = path.join(tempRoot, "stream");
    const wfDir = path.join(tempRoot, "wf");
    const mcpDir = path.join(tempRoot, "mcp");
    const vaultDir = path.join(tempRoot, "vault");
    for (const d of [streamDir, wfDir, mcpDir, vaultDir]) fs.mkdirSync(d, { recursive: true });

    const STRIPE_SECRET = "whsec_c9_dogfood_stripe";
    const GITHUB_SECRET = "ghsec_c9_dogfood_github";
    let seq = 0;

    const refStream = await startStreamServer(
      (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/events") {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.write('event: chunk\ndata: {"ts":"2026-01-01T00:00:00.000Z","msg":"  ok  "}\n\n');
          res.write("event: done\ndata: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      },
      (msg, sendText, closeWith) => {
        const parsed = JSON.parse(msg) as { type?: string };
        sendText(parsed.type === "ping" ? "PONG 2026-01-01T00:00:00.000Z\r\n" : "UNKNOWN");
        closeWith(1000);
      }
    );

    const candStream = await startStreamServer(
      (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/events") {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.write('event: chunk\ndata: {"ts":"2026-12-06T22:00:00.000Z","msg":"ok"}\n\n');
          res.write("event: done\ndata: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      },
      (msg, sendText, closeWith) => {
        const parsed = JSON.parse(msg) as { type?: string };
        sendText(parsed.type === "ping" ? "PONG 2026-12-06T22:00:00.000Z\n" : "UNKNOWN");
        closeWith(1000);
      }
    );

    const jobs = new Map<string, { polls: number; deleted: boolean }>();
    const wfServer = http.createServer(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const bodyBuf = await readReqBody(req);
      const bodyText = bodyBuf.toString("utf8");

      if (req.method === "POST" && u.pathname === "/jobs") {
        const parsed = bodyText ? (JSON.parse(bodyText) as { callbackUrl?: string }) : {};
        const jobId = `job-${++seq}`;
        jobs.set(jobId, { polls: 0, deleted: false });
        if (parsed.callbackUrl) {
          const cbUrl = parsed.callbackUrl;
          setTimeout(() => {
            const payload = JSON.stringify({ eventId: `evt_${jobId}`, jobId, event: "job.done" });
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

      const jobMatch = /^\/jobs\/([^/]+)$/.exec(u.pathname);
      if (jobMatch && req.method === "GET") {
        const job = jobs.get(jobMatch[1]);
        if (!job) {
          res.writeHead(404);
          res.end();
          return;
        }
        job.polls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jobId: jobMatch[1], status: job.polls >= 2 ? "completed" : "pending" }));
        return;
      }
      if (jobMatch && req.method === "DELETE") {
        const job = jobs.get(jobMatch[1]);
        if (job) job.deleted = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
      if (req.method === "POST" && u.pathname === "/webhooks/inbound") {
        const sig = String(req.headers["x-hub-signature-256"] ?? "");
        const expected = "sha256=" + crypto.createHmac("sha256", GITHUB_SECRET).update(bodyBuf).digest("hex");
        if (sig !== expected) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => wfServer.listen(0, "127.0.0.1", resolve));
    const wfUrl = `http://127.0.0.1:${(wfServer.address() as AddressInfo).port}`;

    try {
      // 1. --domain stream SSE + ws:// compare & ingest/verify
      const cmpSse = await runVibecode(
        [
          "compare",
          "--domain",
          "stream",
          "--ref",
          `${refStream.httpUrl}/events`,
          "--target",
          `${candStream.httpUrl}/events`,
          "--normalize",
          "timestamps,trim"
        ],
        streamDir,
        vaultDir
      );
      assert.equal(cmpSse.status, 0, cmpSse.stderr + cmpSse.stdout);
      assert.equal(cmpSse.json?.ok, true);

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
      assert.equal(cmpWs.status, 0, cmpWs.stderr + cmpWs.stdout);
      assert.equal(cmpWs.json?.ok, true);
      assert.equal(fs.existsSync(path.join(streamDir, ".vibecode")), false);

      // 2. http_workflow (poll + callback + hmacSign) via CLI
      const flowPath = path.join(wfDir, "flow.json");
      fs.writeFileSync(
        flowPath,
        JSON.stringify({
          id: "c9-async-flow",
          callbackServer: true,
          steps: [
            {
              id: "create",
              method: "POST",
              path: "/jobs",
              body: { callbackUrl: "{{callback.url}}" },
              extract: { jobId: "$.jobId" },
              expected: { status: 202 }
            },
            {
              id: "poll_job",
              method: "GET",
              path: "/jobs/{{steps.create.extracted.jobId}}",
              poll: { intervalMs: 15, maxAttempts: 5, untilJsonPath: [{ path: "$.status", equals: "completed" }] },
              expected: { status: 200 }
            },
            {
              id: "wait_cb",
              callback: {
                method: "POST",
                path: "/cb",
                timeoutMs: 3000,
                hmac: { header: "Stripe-Signature", secretVar: "WEBHOOK_SECRET", format: "stripe", toleranceSec: 60 }
              },
              extract: { evtId: "$.eventId" },
              expected: { status: 200, jsonPaths: [{ path: "$.event", equals: "job.done" }] }
            },
            {
              id: "outbound",
              method: "POST",
              path: "/webhooks/inbound",
              body: { jobId: "{{steps.create.extracted.jobId}}", evtId: "{{steps.wait_cb.extracted.evtId}}" },
              hmacSign: { header: "X-Hub-Signature-256", secretVar: "GITHUB_SECRET", format: "github" },
              expected: { status: 200, jsonPaths: [{ path: "$.accepted", equals: true }] }
            }
          ],
          finallySteps: [
            {
              id: "cleanup",
              method: "DELETE",
              path: "/jobs/{{steps.create.extracted.jobId}}",
              expected: { status: 200 }
            }
          ]
        }),
        "utf8"
      );

      const ingWf = await runVibecode(["ingest", "--domain", "api", "--flow", flowPath, "--force"], wfDir, vaultDir);
      assert.equal(ingWf.status, 0, ingWf.stderr);

      const verWf = await runVibecode(
        [
          "verify",
          "--target",
          wfUrl,
          "--var",
          `WEBHOOK_SECRET=${STRIPE_SECRET}`,
          "--var",
          `GITHUB_SECRET=${GITHUB_SECRET}`,
          "--strict"
        ],
        wfDir,
        vaultDir
      );
      assert.equal(verWf.status, 0, verWf.stdout + verWf.stderr);
      assert.equal(verWf.json?.gate?.passed, true);
      assert.doesNotMatch(verWf.stdout, new RegExp(STRIPE_SECRET));
      assert.doesNotMatch(verWf.stdout, new RegExp(GITHUB_SECRET));
      assert.equal(jobs.get("job-1")?.deleted, true);

      // 3. Stdio MCP vibecode_verify (http_workflow) + vibecode_compare (domain=stream)
      const mcp = startMcpStdio(wfDir, vaultDir);
      try {
        await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cycle9-dogfood-stream-wf", version: "1.0.0" }
        });
        mcp.notify("notifications/initialized");

        const mcpVer = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: {
            target: wfUrl,
            vars: { WEBHOOK_SECRET: STRIPE_SECRET, GITHUB_SECRET },
            strict: true
          }
        });
        assert.equal(mcpVer.error, undefined, JSON.stringify(mcpVer));
        assert.equal((mcpVer.result as { structuredContent?: CliJson })?.structuredContent?.gate?.passed, true);

        const mcpCmpStream = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: {
            domain: "stream",
            ref: `${refStream.wsUrl}/ws`,
            target: `${candStream.wsUrl}/ws`,
            probes: ['send:{"type":"ping"}'],
            normalize: ["crlf", "timestamps", "trim"]
          }
        });
        assert.equal(mcpCmpStream.error, undefined, JSON.stringify(mcpCmpStream));
        assert.equal((mcpCmpStream.result as { structuredContent?: CliJson })?.structuredContent?.ok, true);
      } finally {
        await mcp.close();
      }
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    } finally {
      wfServer.closeAllConnections?.();
      await Promise.all([
        refStream.close(),
        candStream.close(),
        new Promise<void>((resolve) => wfServer.close(() => resolve()))
      ]);
      removeDirSafe(tempRoot);
    }
  }
);

test(
  "Cycle 9 dogfood: vibecode-anything self-dogfooding (--help, ingest --help, cli + api temp contract & SDK)",
  { timeout: 120_000 },
  async () => {
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c9-self-"));
    const selfDir = path.join(tempRoot, "self");
    const vaultDir = path.join(tempRoot, "vault");
    fs.mkdirSync(path.join(selfDir, ".vibecode"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const mockApiTarget = http.createServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, tool: "vibecode-anything" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockApiTarget.listen(0, "127.0.0.1", resolve));
    const apiBaseUrl = `http://127.0.0.1:${(mockApiTarget.address() as AddressInfo).port}`;

    try {
      // 1. CLI help & ingest --help ([REQ-M2T-013] + [REQ-M2T-015])
      const helpRes = await runVibecode(["--help"], selfDir, vaultDir);
      assert.equal(helpRes.status, 0);
      assert.match(helpRes.stdout, /--wcag-level <aa\|aaa>/);
      assert.match(helpRes.stdout, /--source is optional when --from-tests, --flow, --from-har, or --from-commands is passed/);

      const ingestHelpRes = await runVibecode(["ingest", "--help"], selfDir, vaultDir);
      assert.equal(ingestHelpRes.status, 0);
      assert.match(ingestHelpRes.stdout, /export-client\/har\/graphql\/mcp\/schema\/load\/docs\/ci\/server emit JSON by default/);

      const verHelpRes = await runVibecode(["--version"], selfDir, vaultDir);
      assert.equal(verHelpRes.status, 0);
      assert.match(verHelpRes.stdout, /^vibecode-anything v\d+\.\d+\.\d+/);

      // 2. Temp contract describing vibecode-anything's own CLI + API behavior
      const quotedSelfCli = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;
      const baseContract = makeDefaultContract({
        name: "vibecode-self-dogfood",
        domain: "cli",
        source: quotedSelfCli
      });
      const contract: ContractV02 = {
        ...baseContract,
        target: {
          ...baseContract.target,
          domains: ["cli", "api"]
        },
        invariants: [
          {
            id: "inv-self-cli-version",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "vibecode-anything --version prints semantic version",
            tags: ["cli", "self"],
            sourceId: "src-1",
            input: { args: ["--version"] },
            expected: { exitCode: 0, stdoutContains: ["vibecode-anything v"] },
            tolerance: {}
          },
          {
            id: "inv-self-cli-help",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "vibecode-anything --help documents Cycle 9 flags",
            tags: ["cli", "self"],
            sourceId: "src-1",
            input: { args: ["--help"] },
            expected: { exitCode: 0, stdoutContains: ["--wcag-level <aa|aaa>", "--from-commands"] },
            tolerance: {}
          },
          {
            id: "inv-self-api-status",
            domain: "api",
            type: "http",
            severity: "hard",
            description: "Companion API status endpoint",
            tags: ["api", "self"],
            sourceId: "src-1",
            input: { method: "GET", path: "/status" },
            expected: { status: 200, jsonSubset: { ok: true, tool: "vibecode-anything" } },
            tolerance: {}
          }
        ]
      };
      fs.writeFileSync(path.join(selfDir, ".vibecode", "contract.json"), JSON.stringify(contract, null, 2), "utf8");

      const selfVerify = await runVibecode(
        [
          "verify",
          "--target-map",
          `cli=${quotedSelfCli}`,
          "--target-map",
          `api=${apiBaseUrl}`,
          "--strict"
        ],
        selfDir,
        vaultDir
      );
      assert.equal(selfVerify.status, 0, selfVerify.stdout + selfVerify.stderr);
      assert.equal(selfVerify.json?.gate?.passed, true);
      assert.equal(selfVerify.json?.hard?.parity, 1);

      // 3. SDK verifyContract parity on same contract
      const sdkReport = await verifyContract(contract, {
        cwd: selfDir,
        targets: { cli: quotedSelfCli, api: apiBaseUrl },
        strict: true
      });
      assert.equal(sdkReport.gate.passed, true);
      assert.equal(sdkReport.hard.parity, 1);
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    } finally {
      mockApiTarget.closeAllConnections?.();
      await new Promise<void>((resolve) => mockApiTarget.close(() => resolve()));
      removeDirSafe(tempRoot);
    }
  }
);
