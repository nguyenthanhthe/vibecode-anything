#!/usr/bin/env node
/**
 * Self-contained differential reproduction for triblondon/node-sse-pubsub (MIT)
 * rewritten as a zero-dependency Python 3 SSE server.
 *
 * Usage:
 *   node demos/api-sse-pubsub/reproduce.mjs          # full 100% parity verification
 *   node demos/api-sse-pubsub/reproduce.mjs --cheat  # replay holdout anti-cheat catch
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
const TARGET_SCRIPT = path.join(__dirname, "target", "server.py");
const UPSTREAM_URL = "https://github.com/triblondon/node-sse-pubsub.git";
const UPSTREAM_SHA = "249b2c71989eabd692c6f73edb082a557bea2e85";
const CHEAT_MODE = process.argv.includes("--cheat");
const PYTHON = resolvePython();

function resolvePython() {
  for (const bin of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const r = spawnSync(bin, ["--version"], { stdio: "ignore" });
    if (r.status === 0) return bin;
  }
  throw new Error("Python 3 executable not found in PATH.");
}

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
      await new Promise((r) => setTimeout(r, 80));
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

function countReportHtml(rootDir) {
  let count = 0;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) count += countReportHtml(full);
    else if (entry.name === "report.html") count += 1;
  }
  return count;
}

function readLastReport(workDir) {
  return JSON.parse(fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8"));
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

async function main() {
  if (!fs.existsSync(CLI)) {
    throw new Error(`Missing ${CLI}. Run 'npm run build' first.`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-demo-sse-pubsub-"));
  const upstreamDir = path.join(tmpRoot, "upstream");
  const streamWorkDir = path.join(tmpRoot, "work-stream");
  const httpWorkDir = path.join(tmpRoot, "work-http");
  fs.mkdirSync(streamWorkDir, { recursive: true });
  fs.mkdirSync(httpWorkDir, { recursive: true });

  const children = [];
  const vaultDirs = [];

  try {
    const tClone = Date.now();
    clonePinned(upstreamDir);
    // Upstream demo/server.js requires express (listed under devDependencies).
    runOrThrow(
      "npm",
      ["install", "express@4.17.1", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund"],
      upstreamDir,
      "npm install express"
    );
    console.log(`[setup] cloned triblondon/node-sse-pubsub@${UPSTREAM_SHA.slice(0, 12)} in ${Date.now() - tClone}ms`);

    const pUp = await getFreePort();
    const upUrl = `http://127.0.0.1:${pUp}`;
    const upProc = spawn(process.execPath, ["demo/server.js"], {
      cwd: upstreamDir,
      env: { ...process.env, PORT: String(pUp) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(upProc);
    await waitForPort(pUp);

    // Phase A: --domain stream SSE ingest.
    // v0.6.0 automatically sets ignoreEmptyKeepalives=true (bare `data: \n\n` pings skipped),
    // so ch1 (3s ping interval) can safely be listed first without flaking.
    // Explicit schema-only orderedEvents is retained strictly because v0.6.0's 2-sample
    // volatility diff caps the 2nd sample timeout at Math.min(timeoutMs, 1500)
    // (src/ingestors/stream.ts:2212,2239), causing ~25% (2/8) auto-probe trials to time out
    // obs2 and freeze random {"newVal": <n>} into jsonSubset. See GAUNTLET_REPORT.md.
    vaultDirs.push(vaultDirFor(streamWorkDir));
    const eventSchema = {
      event: "myEvent",
      jsonSchema: {
        type: "object",
        required: ["newVal"],
        properties: { newVal: { type: "integer" } }
      }
    };
    const probesPath = path.join(streamWorkDir, "probes.json");
    fs.writeFileSync(
      probesPath,
      JSON.stringify([
        {
          id: "sse-ch1",
          method: "GET",
          path: "/stream/ch1",
          format: "sse",
          maxEvents: 1,
          timeoutMs: 6000,
          expected: { status: 200, orderedEvents: [eventSchema] }
        },
        {
          id: "sse-ch2",
          method: "GET",
          path: "/stream/ch2",
          format: "sse",
          maxEvents: 1,
          timeoutMs: 6000,
          expected: { status: 200, orderedEvents: [eventSchema] }
        }
      ])
    );

    const ingRes = runCli(
      ["ingest", "--domain", "stream", "--source", upUrl, "--probes", probesPath, "--force"],
      streamWorkDir
    );
    if (ingRes.status !== 0) {
      throw new Error(`stream ingest failed (exit ${ingRes.status}): ${ingRes.stdout}\n${ingRes.stderr}`);
    }
    const ingJson = JSON.parse(ingRes.stdout);
    const holdoutsFile = path.join(vaultDirFor(streamWorkDir), "holdouts.json");
    if (!fs.existsSync(holdoutsFile) || ingJson.holdouts < 1) {
      throw new Error(`Expected live-verified stream holdouts in ${holdoutsFile}`);
    }
    console.log(
      `[ingest] exit=${ingRes.status} invariants=${ingJson.invariants} holdouts=${ingJson.holdouts} vault=${holdoutsFile} (${fs.statSync(holdoutsFile).size}B) ms=${ingRes.ms}`
    );

    if (CHEAT_MODE) {
      // Wildcard/overfit stub SSE server: streams valid myEvent JSON on EVERY path (even unknown routes!),
      // so both visible probes (/stream/ch2, /stream/ch1) pass while the negative 404 vault holdout fails.
      const pStub = await getFreePort();
      const stubCode =
        "import http from 'node:http';" +
        "http.createServer((_req, res) => {" +
        "  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });" +
        "  res.write('retry: 1000\\n\\nid: 1\\nevent: myEvent\\ndata: {\"newVal\":1}\\n\\n');" +
        "  res.end();" +
        `}).listen(${pStub}, '127.0.0.1');`;
      const stubProc = spawn(process.execPath, ["--input-type=module", "-e", stubCode], { stdio: "ignore" });
      children.push(stubProc);
      await waitForPort(pStub);

      const cheatRes = runCli(["verify", "--target", `http://127.0.0.1:${pStub}`], streamWorkDir);
      console.log(`\n--- ANTI-CHEAT: wildcard SSE stub (exit=${cheatRes.status}, ${cheatRes.ms}ms, ${Buffer.byteLength(cheatRes.stdout)}B) ---`);
      console.log(cheatRes.stdout.trim());
      const cheatReport = JSON.parse(cheatRes.stdout);
      // v0.6.0 default stdout is compact (non-passing results[] only); read last-report.json for passing checks.
      const cheatFull = readLastReport(streamWorkDir);
      const visiblePassed = cheatFull.results.filter((r) => !r.metrics?.redacted && r.status === "pass").length;
      const holdoutPassedRedacted = cheatFull.results.filter(
        (r) => r.metrics?.redacted === true && Object.keys(r.metrics).length === 1 && r.status === "pass"
      ).length;
      const holdoutFailed = cheatReport.results.filter((r) => r.metrics?.redacted === true && r.status === "fail").length;
      if (cheatRes.status !== 1 || visiblePassed !== 2 || holdoutFailed < 1) {
        throw new Error(
          `Expected 2/2 visible pass + >=1 redacted holdout fail (exit 1); got exit=${cheatRes.status}, visiblePassed=${visiblePassed}, holdoutFailed=${holdoutFailed}`
        );
      }
      const htmlCount = countReportHtml(tmpRoot);
      if (htmlCount !== 0) throw new Error(`Expected 0 report.html files, found ${htmlCount}`);
      console.log(`\n[report-html] count=${htmlCount}`);
      console.log(
        `[ANTI-CHEAT VERIFIED] Wildcard stub passed ${visiblePassed}/2 visible SSE probes (+${holdoutPassedRedacted} redacted passing holdout) but was caught by ${holdoutFailed} redacted vault holdout(s) (exit 1).`
      );
      return;
    }

    // Start zero-dep Python target for differential verification (v0.6.0 skips bare SSE keepalive pings).
    const pTgt = await getFreePort();
    const tgtUrl = `http://127.0.0.1:${pTgt}`;
    const tgtProc = spawn(PYTHON, [TARGET_SCRIPT], {
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(pTgt) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(tgtProc);
    await waitForPort(pTgt);

    const verRes = runCli(["verify", "--target", tgtUrl], streamWorkDir);
    console.log(`\n--- PHASE A: verify SSE stream contract + vault holdouts (exit=${verRes.status}, ${verRes.ms}ms, ${Buffer.byteLength(verRes.stdout)}B) ---`);
    console.log(verRes.stdout.trim());
    if (verRes.status !== 0) throw new Error(`SSE verify failed with exit ${verRes.status}`);
    const reportA = JSON.parse(verRes.stdout);
    if (!Array.isArray(reportA.results) || reportA.results.length !== 0) {
      throw new Error(`Expected compact verify stdout with 0 passing results[], got ${reportA.results?.length}`);
    }
    const fullA = readLastReport(streamWorkDir);
    const redactedPassA = fullA.results.filter(
      (r) => r.status === "pass" && r.metrics?.redacted === true && Object.keys(r.metrics).length === 1
    ).length;
    if (redactedPassA !== ingJson.holdouts) {
      throw new Error(`Expected ${ingJson.holdouts} fully redacted passing holdouts in last-report.json, got ${redactedPassA}`);
    }
    console.log(`[holdouts] passing redacted=${redactedPassA}/${ingJson.holdouts} (last-report.json=${fs.statSync(path.join(streamWorkDir, ".vibecode", "last-report.json")).size}B)`);

    // Phase B: HTTP 200 static page + 404 boundary routes via compare --domain api
    // (v0.6.0 asserts plain-text bodyExact and synthesizes an automatic 404 holdout).
    const epPath = path.join(httpWorkDir, "endpoints.json");
    fs.writeFileSync(epPath, JSON.stringify(["/", "/nonexistent", "/stream/unknown"]));
    const cmpRes = runCli(
      ["compare", "--ref", upUrl, "--target", tgtUrl, "--domain", "api", "--endpoints", epPath],
      httpWorkDir
    );
    console.log(`\n--- PHASE B: live HTTP compare (exit=${cmpRes.status}, ${cmpRes.ms}ms, ${Buffer.byteLength(cmpRes.stdout)}B) ---`);
    if (cmpRes.status !== 0) {
      console.log(cmpRes.stdout);
      throw new Error(`HTTP compare failed with exit ${cmpRes.status}`);
    }
    const reportB = JSON.parse(cmpRes.stdout);
    console.log(cmpRes.stdout.trim());

    // Also verify 404 cache-control header alongside upstream body (bodyExact is already asserted by v0.6.0 compare).
    const r404Up = await fetch(`${upUrl}/nonexistent`);
    const r404Tgt = await fetch(`${tgtUrl}/nonexistent`);
    const upBody = await r404Up.text();
    const tgtBody = await r404Tgt.text();
    if (
      r404Up.headers.get("cache-control") !== r404Tgt.headers.get("cache-control") ||
      upBody !== tgtBody
    ) {
      throw new Error(`404 wire mismatch: up=(${r404Up.headers.get("cache-control")}, ${upBody}) vs tgt=(${r404Tgt.headers.get("cache-control")}, ${tgtBody})`);
    }
    console.log(`[wire-check] 404 cache-control="${r404Tgt.headers.get("cache-control")}" body=${JSON.stringify(tgtBody)} matches upstream`);

    const htmlCount = countReportHtml(tmpRoot);
    if (htmlCount !== 0) throw new Error(`Expected 0 report.html files, found ${htmlCount}`);
    console.log(`[report-html] count=${htmlCount}`);

    const totalPassed = reportA.passed + reportB.summary.passed;
    const totalCount = reportA.total + reportB.summary.total;
    console.log(
      `\n[PARITY OK] ${totalPassed}/${totalCount} invariants passed (stream+vault=${reportA.passed}/${reportA.total} [holdouts=${ingJson.holdouts}], http-compare=${reportB.summary.passed}/${reportB.summary.total} [holdouts=${reportB.summary.holdouts}])`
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
