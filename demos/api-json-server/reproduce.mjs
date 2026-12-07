#!/usr/bin/env node
/**
 * Self-contained differential reproduction for typicode/json-server (MIT)
 * rewritten as a zero-dependency Python 3 HTTP server.
 *
 * Usage:
 *   node demos/api-json-server/reproduce.mjs          # full 100% parity verification
 *   node demos/api-json-server/reproduce.mjs --cheat  # replay anti-cheat & tamper catches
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
const UPSTREAM_URL = "https://github.com/typicode/json-server.git";
const UPSTREAM_SHA = "89a34a44b7a6a5311dc84f3b8a1b8b45c0905aea";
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

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-demo-json-server-"));
  const upstreamDir = path.join(tmpRoot, "upstream");
  const recordWorkDir = path.join(tmpRoot, "work-record");
  const workflowWorkDir = path.join(tmpRoot, "work-workflow");
  const lockWorkDir = path.join(tmpRoot, "work-lock");
  fs.mkdirSync(recordWorkDir, { recursive: true });
  fs.mkdirSync(workflowWorkDir, { recursive: true });
  fs.mkdirSync(lockWorkDir, { recursive: true });

  const children = [];
  const vaultDirs = [];

  try {
    const tClone = Date.now();
    clonePinned(upstreamDir);
    runOrThrow("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], upstreamDir, "npm install");
    console.log(`[setup] cloned typicode/json-server@${UPSTREAM_SHA.slice(0, 12)} and installed deps in ${Date.now() - tClone}ms`);

    const dbUp = path.join(tmpRoot, "db-upstream.json");
    const dbTgt = path.join(tmpRoot, "db-target.json");
    const seedPath = path.join(upstreamDir, "fixtures", "db.json");
    fs.copyFileSync(seedPath, dbUp);
    fs.copyFileSync(seedPath, dbTgt);

    const pUp = await getFreePort();
    const pTgt = await getFreePort();
    const upUrl = `http://127.0.0.1:${pUp}`;
    const tgtUrl = `http://127.0.0.1:${pTgt}`;

    const upProc = spawn(process.execPath, ["src/bin.ts", dbUp, "--host", "127.0.0.1", "--port", String(pUp)], {
      cwd: upstreamDir,
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(upProc);

    const tgtProc = spawn(PYTHON, [TARGET_SCRIPT, dbTgt, "--host", "127.0.0.1", "--port", String(pTgt)], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(tgtProc);

    await Promise.all([waitForPort(pUp), waitForPort(pTgt)]);

    // Phase A: Live record proxy -> HAR 1.2 + contract + external ~/.vibecode-vault/ holdouts
    vaultDirs.push(vaultDirFor(recordWorkDir));
    const pRec = await getFreePort();
    const recProc = spawn(
      process.execPath,
      [CLI, "record", "--upstream", upUrl, "--port", String(pRec), "--max-requests", "10"],
      { cwd: recordWorkDir, stdio: ["ignore", "pipe", "pipe"] }
    );
    children.push(recProc);
    let recStdout = "";
    let recStderr = "";
    recProc.stdout.on("data", (d) => (recStdout += d));
    recProc.stderr.on("data", (d) => (recStderr += d));
    await waitForPort(pRec);

    const recordedRequests = [
      ["GET", "/posts"],
      ["GET", "/posts/1"],
      ["GET", "/posts/2"],
      ["GET", "/posts/999"],
      ["GET", "/posts?_page=1&_per_page=1"],
      ["GET", "/posts?_sort=-id"],
      ["GET", "/posts?title:contains=another"],
      ["GET", "/posts/1?_embed=comments"],
      ["GET", "/comments/1?_embed=post"],
      ["POST", "/posts", "[1,2,3]"]
    ];
    for (const [method, reqPath, body] of recordedRequests) {
      await fetch(`http://127.0.0.1:${pRec}${reqPath}`, {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        body
      });
    }
    const recExit = await new Promise((resolve) => recProc.on("close", resolve));
    if (recExit !== 0) {
      throw new Error(`record failed (exit ${recExit}): ${recStdout}\n${recStderr}`);
    }
    const recSummary = JSON.parse(recStdout);
    const holdoutsFile = path.join(vaultDirFor(recordWorkDir), "holdouts.json");
    if (!fs.existsSync(holdoutsFile)) {
      throw new Error(`Expected holdout vault file at ${holdoutsFile}`);
    }
    console.log(
      `[record] exit=${recExit} invariants=${recSummary.invariantsCount} holdouts=${recSummary.holdoutsCount} vault=${holdoutsFile} (${fs.statSync(holdoutsFile).size}B) stdout=${Buffer.byteLength(recStdout)}B`
    );

    const detEndpoints = path.join(lockWorkDir, "endpoints.json");
    fs.writeFileSync(
      detEndpoints,
      JSON.stringify([
        { id: "get-profile", method: "GET", path: "/profile" },
        { id: "get-post-1", method: "GET", path: "/posts/1" },
        { id: "get-post-404", method: "GET", path: "/posts/does-not-exist" },
        { id: "get-paginated", method: "GET", path: "/posts", query: { _page: 1, _per_page: 1 } },
        { id: "post-bad-body", method: "POST", path: "/posts", headers: { "content-type": "application/json" }, body: [1, 2, 3] }
      ])
    );

    if (CHEAT_MODE) {
      // Anti-cheat Proof 1: constant-output stub candidate server
      const pStub = await getFreePort();
      const stubCode =
        "import http from 'node:http';" +
        "http.createServer((req, res) => {" +
        "  req.resume();" +
        "  res.writeHead(200, { 'content-type': 'application/json' });" +
        "  res.end(JSON.stringify({ id: '1', title: 'a title' }));" +
        `}).listen(${pStub}, '127.0.0.1');`;
      const stubProc = spawn(process.execPath, ["--input-type=module", "-e", stubCode], { stdio: "ignore" });
      children.push(stubProc);
      await waitForPort(pStub);

      const stubRes = runCli(["verify", "--target", `http://127.0.0.1:${pStub}`], recordWorkDir);
      console.log(`\n--- ANTI-CHEAT 1: constant-output stub (exit=${stubRes.status}, ${stubRes.ms}ms, ${Buffer.byteLength(stubRes.stdout)}B) ---`);
      console.log(stubRes.stdout.trim());
      const stubReport = JSON.parse(stubRes.stdout);
      const stubFull = readLastReport(recordWorkDir);
      const redactedFailCount = stubReport.results.filter((r) => r.status === "fail" && r.metrics?.redacted === true).length;
      const hasStubSignal =
        stubRes.status === 1 &&
        stubReport.antiCheat?.status === "suspected" &&
        stubReport.antiCheat.reasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT")) &&
        stubReport.results.length === stubReport.total - stubReport.passed &&
        stubFull.results.length === stubReport.total &&
        redactedFailCount === recSummary.holdoutsCount;
      if (!hasStubSignal) {
        throw new Error(
          `Expected STUB_CONSTANT_OUTPUT anti-cheat failure (exit 1, compact failing results=${stubReport.total - stubReport.passed}, redacted=${recSummary.holdoutsCount}); got exit=${stubRes.status}, compactResults=${stubReport.results.length}, redacted=${redactedFailCount}.`
        );
      }

      // Anti-cheat Proof 2: contract tamper caught by lock --check
      vaultDirs.push(vaultDirFor(lockWorkDir));
      const lockRes = runCli(
        ["lock", "--domain", "api", "--source", upUrl, "--target", tgtUrl, "--endpoints", detEndpoints, "--force"],
        lockWorkDir
      );
      if (lockRes.status !== 0) throw new Error(`lock failed before tamper test: ${lockRes.stdout}`);
      const contractPath = path.join(lockWorkDir, ".vibecode", "contract.json");
      const orig = fs.readFileSync(contractPath, "utf8");
      const tampered = orig.replace('"typicode"', '"forged"');
      if (tampered === orig) throw new Error("Failed to mutate contract.json for tamper proof.");
      fs.writeFileSync(contractPath, tampered);

      const tamperRes = runCli(["lock", "--check"], lockWorkDir);
      console.log(`\n--- ANTI-CHEAT 2: contract tamper via lock --check (exit=${tamperRes.status}, ${tamperRes.ms}ms, ${Buffer.byteLength(tamperRes.stdout)}B) ---`);
      console.log(tamperRes.stdout.trim());
      const tamperReport = JSON.parse(tamperRes.stdout);
      if (tamperRes.status !== 1 || tamperReport.contractTampered !== true) {
        throw new Error("Expected lock --check to flag contractTampered=true (exit 1).");
      }
      if (!tamperReport.lockedSourceFingerprint || tamperReport.lockedSourceFingerprint === EMPTY_SHA256) {
        throw new Error(`Expected non-empty lockedSourceFingerprint, got ${tamperReport.lockedSourceFingerprint}`);
      }

      const htmlCount = countReportHtml(tmpRoot);
      if (htmlCount !== 0) throw new Error(`Expected 0 report.html files, found ${htmlCount}`);
      console.log(`\n[report-html] count=${htmlCount}`);
      console.log("[ANTI-CHEAT VERIFIED] Both STUB_CONSTANT_OUTPUT (exit 1) and contractTampered (exit 1) caught.");
      return;
    }

    // Verify Phase A (record + external vault holdouts) against zero-dep Python target (compact stdout, no report.html)
    const verifyA = runCli(["verify", "--target", tgtUrl], recordWorkDir);
    console.log(`\n--- PHASE A: verify recorded contract + vault holdouts (exit=${verifyA.status}, ${verifyA.ms}ms, ${Buffer.byteLength(verifyA.stdout)}B) ---`);
    console.log(verifyA.stdout.trim());
    if (verifyA.status !== 0) throw new Error(`Phase A verify failed with exit ${verifyA.status}`);
    const reportA = JSON.parse(verifyA.stdout);
    if (!Array.isArray(reportA.results) || reportA.results.length !== 0) {
      throw new Error(`Expected compact verify stdout with 0 passing results[], got ${reportA.results?.length}`);
    }
    const fullA = readLastReport(recordWorkDir);
    const redactedPassA = fullA.results.filter(
      (r) => r.status === "pass" && r.metrics?.redacted === true && Object.keys(r.metrics).length === 1
    ).length;
    if (redactedPassA !== recSummary.holdoutsCount) {
      throw new Error(`Expected ${recSummary.holdoutsCount} fully redacted passing holdouts in last-report.json, got ${redactedPassA}`);
    }
    console.log(`[holdouts] passing redacted=${redactedPassA}/${recSummary.holdoutsCount} (last-report.json=${fs.statSync(path.join(recordWorkDir, ".vibecode", "last-report.json")).size}B)`);

    // Phase B: Stateful CRUD http_workflow (POST dynamic ID -> GET -> PATCH -> PUT -> DELETE -> GET 404)
    vaultDirs.push(vaultDirFor(workflowWorkDir));
    const flowPath = path.join(workflowWorkDir, "flow.json");
    fs.writeFileSync(
      flowPath,
      JSON.stringify({
        id: "crud-lifecycle",
        steps: [
          {
            id: "create",
            method: "POST",
            path: "/posts",
            headers: { "content-type": "application/json" },
            body: { title: "gauntlet-post", views: 7 },
            extract: { id: "$.id" },
            expected: {
              status: 201,
              jsonSubset: { title: "gauntlet-post", views: 7 },
              jsonPaths: [{ path: "$.id", matches: "^[A-Za-z0-9_-]{11}$" }]
            }
          },
          {
            id: "read",
            method: "GET",
            path: "/posts/{{steps.create.extracted.id}}",
            expected: { status: 200, jsonSubset: { title: "gauntlet-post", views: 7 } }
          },
          {
            id: "patch",
            method: "PATCH",
            path: "/posts/{{steps.create.extracted.id}}",
            headers: { "content-type": "application/json" },
            body: { views: 99 },
            expected: { status: 200, jsonSubset: { title: "gauntlet-post", views: 99 } }
          },
          {
            id: "put",
            method: "PUT",
            path: "/posts/{{steps.create.extracted.id}}",
            headers: { "content-type": "application/json" },
            body: { title: "replaced" },
            expected: { status: 200, jsonSubset: { title: "replaced" } }
          },
          {
            id: "del",
            method: "DELETE",
            path: "/posts/{{steps.create.extracted.id}}",
            expected: { status: 200, jsonSubset: { title: "replaced" } }
          },
          {
            id: "gone",
            method: "GET",
            path: "/posts/{{steps.create.extracted.id}}",
            expected: { status: 404, jsonSubset: { error: "Not Found" } }
          }
        ]
      })
    );
    const ingB = runCli(
      ["ingest", "--domain", "api", "--source", upUrl, "--flow", flowPath, "--no-default-probes", "--force"],
      workflowWorkDir
    );
    if (ingB.status !== 0) throw new Error(`Phase B ingest failed: ${ingB.stdout}\n${ingB.stderr}`);
    const verifyBUp = runCli(["verify", "--target", upUrl], workflowWorkDir);
    if (verifyBUp.status !== 0) throw new Error(`Phase B upstream check failed: ${verifyBUp.stdout}`);
    const verifyBTgt = runCli(["verify", "--target", tgtUrl], workflowWorkDir);
    console.log(`\n--- PHASE B: stateful CRUD http_workflow (exit=${verifyBTgt.status}, ${verifyBTgt.ms}ms, ${Buffer.byteLength(verifyBTgt.stdout)}B) ---`);
    console.log(verifyBTgt.stdout.trim());
    if (verifyBTgt.status !== 0) throw new Error(`Phase B target verify failed with exit ${verifyBTgt.status}`);
    const reportB = JSON.parse(verifyBTgt.stdout);

    // Phase C: Zero-residue live compare + lock / lock --check (v0.6.0 auto-synthesizes 404 holdout)
    vaultDirs.push(vaultDirFor(lockWorkDir));
    const cmpC = runCli(
      ["compare", "--ref", upUrl, "--target", tgtUrl, "--domain", "api", "--endpoints", detEndpoints],
      lockWorkDir
    );
    console.log(`\n--- PHASE C: live compare (exit=${cmpC.status}, ${cmpC.ms}ms, ${Buffer.byteLength(cmpC.stdout)}B) ---`);
    if (cmpC.status !== 0) {
      console.log(cmpC.stdout);
      throw new Error(`Phase C compare failed with exit ${cmpC.status}`);
    }
    const reportC = JSON.parse(cmpC.stdout);
    console.log(cmpC.stdout.trim());

    const lockC = runCli(
      ["lock", "--domain", "api", "--source", upUrl, "--target", tgtUrl, "--endpoints", detEndpoints, "--force"],
      lockWorkDir
    );
    if (lockC.status !== 0) throw new Error(`Phase C lock failed: ${lockC.stdout}`);
    const chkC = runCli(["lock", "--check"], lockWorkDir);
    if (chkC.status !== 0) throw new Error(`Phase C lock --check failed: ${chkC.stdout}`);
    const chkCJson = JSON.parse(chkC.stdout);
    if (!chkCJson.lockedSourceFingerprint || chkCJson.lockedSourceFingerprint === EMPTY_SHA256) {
      throw new Error(`Expected non-empty lockedSourceFingerprint, got ${chkCJson.lockedSourceFingerprint}`);
    }
    console.log(
      `[lock] exit=${lockC.status} (${lockC.ms}ms, ${Buffer.byteLength(lockC.stdout)}B) | lock --check valid=${chkCJson.valid} sourceFingerprint=${chkCJson.lockedSourceFingerprint.slice(0, 12)}... (${chkC.ms}ms, ${Buffer.byteLength(chkC.stdout)}B)`
    );

    const htmlCount = countReportHtml(tmpRoot);
    if (htmlCount !== 0) throw new Error(`Expected 0 report.html files, found ${htmlCount}`);
    console.log(`[report-html] count=${htmlCount}`);

    const totalPassed = reportA.passed + reportB.passed + reportC.summary.passed;
    const totalCount = reportA.total + reportB.total + reportC.summary.total;
    console.log(
      `\n[PARITY OK] ${totalPassed}/${totalCount} invariants passed (record+vault=${reportA.passed}/${reportA.total} [holdouts=${recSummary.holdoutsCount}], workflow=${reportB.passed}/${reportB.total}, compare=${reportC.summary.passed}/${reportC.summary.total} [holdouts=${reportC.summary.holdouts}])`
    );
  } finally {
    for (const child of children) stopProcess(child);
    for (const vd of new Set(vaultDirs)) {
      try {
        fs.rmSync(vd, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

main().catch((err) => {
  console.error("[FAIL]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
