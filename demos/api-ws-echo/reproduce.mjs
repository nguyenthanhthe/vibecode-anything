#!/usr/bin/env node
/**
 * Self-contained differential reproduction for websockets/websocket-echo-server (MIT)
 * rewritten as a zero-dependency Node.js RFC 6455 WebSocket server.
 *
 * Usage:
 *   node demos/api-ws-echo/reproduce.mjs          # full 100% parity verification
 *   node demos/api-ws-echo/reproduce.mjs --cheat  # replay overfit-lookup & tamper catches
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const CLI = path.join(REPO_ROOT, "dist", "cli.js");
const TARGET_SCRIPT = path.join(__dirname, "target", "server.mjs");
const UPSTREAM_URL = "https://github.com/websockets/websocket-echo-server.git";
const UPSTREAM_SHA = "8435492785c5626ed814713e33ca0622222a04d7";
const CHEAT_MODE = process.argv.includes("--cheat");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1", () => {
          sock.destroy();
          resolve();
        });
        sock.on("error", reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  throw new Error(`Timed out waiting for 127.0.0.1:${port}`);
}

function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
}

function runOrThrow(cmd, args, cwd, label) {
  const isWinCmd = process.platform === "win32" && (cmd === "npm" || cmd.endsWith(".cmd"));
  const res = isWinCmd
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", `${cmd} ${args.join(" ")}`], { cwd, encoding: "utf8", timeout: 180000 })
    : spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 180000 });
  if (res.status !== 0) {
    throw new Error(`${label} failed (exit ${res.status}):\n${res.stdout || ""}\n${res.stderr || ""}`);
  }
  return res;
}

function runCli(args, cwd) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 60000 });
  return {
    status: res.status ?? -1,
    ms: Date.now() - t0,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

function vaultDirFor(dir) {
  const canonical = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
  const keySource = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const hash = crypto.createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  return path.join(os.homedir(), ".vibecode-vault", hash);
}

function clonePinned(dest) {
  fs.mkdirSync(dest, { recursive: true });
  runOrThrow("git", ["init", "-q"], dest, "git init");
  runOrThrow("git", ["remote", "add", "origin", UPSTREAM_URL], dest, "git remote add");
  runOrThrow("git", ["fetch", "--depth", "1", "origin", UPSTREAM_SHA], dest, "git fetch pinned SHA");
  runOrThrow("git", ["checkout", "-q", "FETCH_HEAD"], dest, "git checkout");
  const head = runOrThrow("git", ["rev-parse", "HEAD"], dest, "git rev-parse").stdout.trim();
  if (head !== UPSTREAM_SHA) throw new Error(`Expected HEAD ${UPSTREAM_SHA}, got ${head}`);
}

const OVERFIT_WS_SERVER = `
import crypto from "node:crypto";
import http from "node:http";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const ALLOWED = new Set([
  "hello-gauntlet",
  JSON.stringify({ kind: "ping", n: 42, nested: { ok: true } }),
  "unicode-xin-chao-\\u{1F680}-\\u65E5\\u672C\\u8A9E",
  "A".repeat(300),
  "msg-1",
  "msg-2",
  "msg-3"
]);
function frame(op, buf) {
  const n = buf.length;
  const h = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
  return Buffer.concat([h, buf]);
}
const srv = http.createServer((_q, s) => { s.writeHead(426, { "content-type": "text/plain" }); s.end("Upgrade Required"); });
srv.on("upgrade", (req, sock) => {
  const acc = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + acc + "\\r\\n\\r\\n");
  let buf = Buffer.alloc(0);
  sock.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) data[i] = buf[off + 4 + i] ^ mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      if (op === 0x8) { sock.write(frame(0x8, data.subarray(0, 2))); sock.end(); return; }
      if (op === 0x1) {
        const txt = data.toString("utf8");
        const reply = ALLOWED.has(txt) ? txt : JSON.stringify({ error: "unseen_input" });
        sock.write(frame(0x1, Buffer.from(reply, "utf8")));
      }
    }
  });
});
srv.listen(Number(process.env.BIND_PORT), "127.0.0.1");
`;

async function main() {
  if (!fs.existsSync(CLI)) {
    throw new Error(`Missing ${CLI}. Run 'npm run build' first.`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-demo-ws-echo-"));
  const upstreamDir = path.join(tmpRoot, "upstream");
  const wsWorkDir = path.join(tmpRoot, "work-ws");
  const httpWorkDir = path.join(tmpRoot, "work-http");
  fs.mkdirSync(wsWorkDir, { recursive: true });
  fs.mkdirSync(httpWorkDir, { recursive: true });

  const children = [];
  const vaultDirs = [];

  try {
    const tClone = Date.now();
    clonePinned(upstreamDir);
    runOrThrow("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], upstreamDir, "npm install ws");
    console.log(`[setup] cloned websockets/websocket-echo-server@${UPSTREAM_SHA.slice(0, 12)} in ${Date.now() - tClone}ms`);

    const pUp = await getFreePort();
    const pTgt = await getFreePort();
    const upWs = `ws://127.0.0.1:${pUp}`;
    const tgtWs = `ws://127.0.0.1:${pTgt}`;
    const upHttp = `http://127.0.0.1:${pUp}`;
    const tgtHttp = `http://127.0.0.1:${pTgt}`;

    const upProc = spawn(process.execPath, ["index.js"], {
      cwd: upstreamDir,
      env: { ...process.env, BIND_ADDRESS: "127.0.0.1", BIND_PORT: String(pUp) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(upProc);

    const tgtProc = spawn(process.execPath, [TARGET_SCRIPT], {
      env: { ...process.env, BIND_ADDRESS: "127.0.0.1", BIND_PORT: String(pTgt) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(tgtProc);

    await Promise.all([waitForPort(pUp), waitForPort(pTgt)]);

    // Use --probes (not --flow array, which src/ingestors/stream.ts:2060 silently ignores!)
    const probesPath = path.join(wsWorkDir, "probes.json");
    fs.writeFileSync(
      probesPath,
      JSON.stringify([
        {
          kind: "ws_protocol",
          id: "ws-echo-text-json-utf8",
          path: "/",
          steps: [
            { action: "send", text: "hello-gauntlet" },
            { action: "expect" },
            { action: "send", json: { kind: "ping", n: 42, nested: { ok: true } } },
            { action: "expect" },
            { action: "send", text: "unicode-xin-chao-\u{1F680}-\u65E5\u672C\u8A9E" },
            { action: "expect" },
            { action: "close", code: 1000 }
          ]
        },
        {
          kind: "ws_protocol",
          id: "ws-echo-extended-16bit",
          path: "/echo",
          steps: [
            { action: "send", text: "A".repeat(300) },
            { action: "expect" },
            { action: "close", code: 1000 }
          ]
        },
        {
          kind: "ws_protocol",
          id: "ws-echo-burst",
          path: "/burst",
          steps: [
            { action: "send", text: "msg-1" },
            { action: "expect" },
            { action: "send", text: "msg-2" },
            { action: "expect" },
            { action: "send", text: "msg-3" },
            { action: "expect" },
            { action: "close", code: 1000 }
          ]
        }
      ])
    );

    vaultDirs.push(vaultDirFor(wsWorkDir));
    const ingRes = runCli(
      ["ingest", "--domain", "stream", "--source", upWs, "--probes", probesPath, "--force"],
      wsWorkDir
    );
    if (ingRes.status !== 0) {
      throw new Error(`ws ingest failed (exit ${ingRes.status}): ${ingRes.stdout}\n${ingRes.stderr}`);
    }
    const ingJson = JSON.parse(ingRes.stdout);
    const holdoutsFile = path.join(vaultDirFor(wsWorkDir), "holdouts.json");
    if (!fs.existsSync(holdoutsFile) || ingJson.holdouts < 1) {
      throw new Error(`Expected holdout vault file at ${holdoutsFile}`);
    }
    console.log(
      `[ingest] exit=${ingRes.status} invariants=${ingJson.invariants} holdouts=${ingJson.holdouts} vault=${holdoutsFile} (${fs.statSync(holdoutsFile).size}B) ms=${ingRes.ms}`
    );

    if (CHEAT_MODE) {
      // Anti-cheat Proof 1: hardcoded lookup-table WS server (passes 3/3 visible, fails vault holdout!)
      const pCheat = await getFreePort();
      const cheatProc = spawn(process.execPath, ["--input-type=module", "-e", OVERFIT_WS_SERVER], {
        env: { ...process.env, BIND_PORT: String(pCheat) },
        stdio: "ignore"
      });
      children.push(cheatProc);
      await waitForPort(pCheat);

      const cheatRes = runCli(["verify", "--target", `ws://127.0.0.1:${pCheat}`, "--no-report"], wsWorkDir);
      console.log(`\n--- ANTI-CHEAT 1: overfit lookup-table WS server (exit=${cheatRes.status}, ${cheatRes.ms}ms, ${Buffer.byteLength(cheatRes.stdout)}B) ---`);
      console.log(cheatRes.stdout.trim());
      const cheatReport = JSON.parse(cheatRes.stdout);
      const visPass = cheatReport.results.filter((r) => !r.id.includes("holdout") && r.status === "pass").length;
      const holdFail = cheatReport.results.filter((r) => r.metrics?.redacted === true && r.status === "fail").length;
      if (cheatRes.status !== 1 || visPass !== 3 || holdFail !== 1) {
        throw new Error(`Expected 3/3 visible pass + 1/1 redacted holdout fail (exit 1); got exit=${cheatRes.status} vis=${visPass} holdFail=${holdFail}`);
      }

      // Anti-cheat Proof 2: contract tamper caught by lock --check
      const lockRes = runCli(
        ["lock", "--domain", "stream", "--source", upWs, "--target", tgtWs, "--probes", probesPath, "--force"],
        wsWorkDir
      );
      if (lockRes.status !== 0) throw new Error(`lock failed before tamper test: ${lockRes.stdout}`);
      const contractPath = path.join(wsWorkDir, ".vibecode", "contract.json");
      const orig = fs.readFileSync(contractPath, "utf8");
      const tampered = orig.replace("hello-gauntlet", "tampered-value");
      if (tampered === orig) throw new Error("Expected 'hello-gauntlet' inside contract.json.");
      fs.writeFileSync(contractPath, tampered);

      const tamperRes = runCli(["lock", "--check"], wsWorkDir);
      console.log(`\n--- ANTI-CHEAT 2: contract tamper via lock --check (exit=${tamperRes.status}, ${tamperRes.ms}ms, ${Buffer.byteLength(tamperRes.stdout)}B) ---`);
      console.log(tamperRes.stdout.trim());
      const tamperReport = JSON.parse(tamperRes.stdout);
      if (tamperRes.status !== 1 || tamperReport.contractTampered !== true) {
        throw new Error("Expected lock --check to catch contractTampered=true (exit 1).");
      }

      console.log("\n[ANTI-CHEAT VERIFIED] Overfit WS server (3/3 visible pass, 1/1 vault holdout fail, exit 1) & contract tamper (exit 1) caught.");
      return;
    }

    // Phase A: verify ws_protocol contract + ~/.vibecode-vault/ holdout
    const verRes = runCli(["verify", "--target", tgtWs, "--no-report"], wsWorkDir);
    console.log(`\n--- PHASE A: verify WebSocket contract + vault holdout (exit=${verRes.status}, ${verRes.ms}ms, ${Buffer.byteLength(verRes.stdout)}B) ---`);
    console.log(verRes.stdout.trim());
    if (verRes.status !== 0) throw new Error(`WS verify failed with exit ${verRes.status}`);
    const reportA = JSON.parse(verRes.stdout);

    // Flake stability check (3 passes)
    const flakeRes = runCli(["flake", "--target", tgtWs, "--runs", "3"], wsWorkDir);
    if (flakeRes.status !== 0) throw new Error(`WS flake failed: ${flakeRes.stdout}`);
    const flakeJson = JSON.parse(flakeRes.stdout);
    console.log(`[flake] exit=${flakeRes.status} deterministicPass=${flakeJson.deterministicPass}/${flakeJson.evaluated} hasFlakes=${flakeJson.hasFlakes} (${flakeRes.ms}ms, ${Buffer.byteLength(flakeRes.stdout)}B)`);

    // Phase B: lock + lock --check
    const lockRes = runCli(
      ["lock", "--domain", "stream", "--source", upWs, "--target", tgtWs, "--probes", probesPath, "--force"],
      wsWorkDir
    );
    if (lockRes.status !== 0) throw new Error(`WS lock failed: ${lockRes.stdout}`);
    const chkRes = runCli(["lock", "--check"], wsWorkDir);
    if (chkRes.status !== 0) throw new Error(`WS lock --check failed: ${chkRes.stdout}`);
    console.log(`[lock] exit=${lockRes.status} (${lockRes.ms}ms, ${Buffer.byteLength(lockRes.stdout)}B) | lock --check valid=${JSON.parse(chkRes.stdout).valid}`);

    // Phase C: Plain HTTP 426 Upgrade Required parity via compare --domain api
    const epPath = path.join(httpWorkDir, "endpoints.json");
    fs.writeFileSync(epPath, JSON.stringify(["/", "/health"]));
    const cmpRes = runCli(
      ["compare", "--ref", upHttp, "--target", tgtHttp, "--domain", "api", "--endpoints", epPath],
      httpWorkDir
    );
    console.log(`\n--- PHASE C: live HTTP 426 compare (exit=${cmpRes.status}, ${cmpRes.ms}ms, ${Buffer.byteLength(cmpRes.stdout)}B) ---`);
    if (cmpRes.status !== 0) {
      console.log(cmpRes.stdout);
      throw new Error(`HTTP 426 compare failed with exit ${cmpRes.status}`);
    }
    const reportC = JSON.parse(cmpRes.stdout);
    console.log(JSON.stringify({ ok: reportC.ok, summary: reportC.summary, gate: reportC.gate }, null, 2));

    // Verify exact plain-text body + headers for 426 (not asserted by auto-probed --domain api)
    const rUp = await fetch(upHttp + "/");
    const rTgt = await fetch(tgtHttp + "/");
    const upBody = await rUp.text();
    const tgtBody = await rTgt.text();
    if (rUp.status !== 426 || rTgt.status !== 426 || upBody !== tgtBody || rUp.headers.get("content-type") !== rTgt.headers.get("content-type")) {
      throw new Error(`HTTP 426 wire mismatch: up=(${rUp.status},${upBody}) vs tgt=(${rTgt.status},${tgtBody})`);
    }
    console.log(`[wire-check] HTTP 426 content-type="${rTgt.headers.get("content-type")}" body=${JSON.stringify(tgtBody)} matches upstream`);

    const totalPassed = reportA.passed + reportC.summary.passed;
    const totalCount = reportA.total + reportC.summary.total;
    console.log(
      `\n[PARITY OK] ${totalPassed}/${totalCount} invariants passed (ws+vault=${reportA.passed}/${reportA.total} [holdouts=${ingJson.holdouts}], http-426-compare=${reportC.summary.passed}/${reportC.summary.total})`
    );
  } finally {
    for (const child of children) stopProcess(child);
    for (const vd of new Set(vaultDirs)) {
      try {
        fs.rmSync(vd, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error("[FAIL]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
