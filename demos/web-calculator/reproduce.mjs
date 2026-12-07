#!/usr/bin/env node
/**
 * Self-contained reproducible differential verification for harsh98trivedi/Simple-JavaScript-Calculator
 * using vibecode-anything v0.6.0 built-in zero-dependency CDP.
 *
 * Usage:
 *   node demos/web-calculator/reproduce.mjs          # Out-of-the-box built-in CDP parity + lock + fail-closed checks
 *   node demos/web-calculator/reproduce.mjs --cheat  # Anti-cheat (dead-JS, constant-HTML, tamper) + fail-closed proofs (exits 0 when all caught)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CLI = path.join(REPO_ROOT, "dist", "cli.js");
const TARGET_DIR = path.join(__dirname, "target");

const UPSTREAM = {
  repo: "harsh98trivedi/Simple-JavaScript-Calculator",
  url: "https://github.com/harsh98trivedi/Simple-JavaScript-Calculator.git",
  commitSha: "25c0b121bf34c9f26681647f0da943d0ae8321c9"
};

const FLOW = {
  id: "inv-web-flow-calculator",
  description: "Calculator evaluates (7+3)*4=40 and records history",
  startPath: "/",
  steps: [
    { action: "click", selector: 'button.calc-btn[value="("]' },
    { action: "click", selector: 'button.calc-btn[value="7"]' },
    { action: "click", selector: 'button.calc-btn[value="+"]' },
    { action: "click", selector: 'button.calc-btn[value="3"]' },
    { action: "click", selector: 'button.calc-btn[value=")"]' },
    { action: "click", selector: 'button.calc-btn[value="*"]' },
    { action: "click", selector: 'button.calc-btn[value="4"]' },
    { action: "click", selector: 'button.calc-btn[value="="]' },
    { action: "click", selector: "#history-btn" },
    { action: "waitFor", text: "40" }
  ],
  expected: {
    visibleText: ["CALCULATOR", "History", "(7+3)*4", "40"],
    domAssertions: [
      { selector: ".calc-btn", count: 23 },
      { selector: "#answer", count: 1 }
    ],
    noPageErrors: true
  }
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon"
};

function startServer(rootDir, opts = {}) {
  const abs = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    if (opts.constantHtml) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(opts.constantHtml);
      return;
    }
    let rel = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
    if (rel === "/") rel = "/index.html";
    if (opts.stripScripts && rel.endsWith(".js")) {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("/* cheat: stubbed no-op JS handlers */\n");
      return;
    }
    const filePath = path.resolve(abs, "." + rel);
    if (!filePath.startsWith(abs + path.sep) && filePath !== abs) {
      res.writeHead(403); res.end("Forbidden"); return;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

function runCli(args, cwd, extraEnv = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const out = [], err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        ms: Math.round(performance.now() - t0),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      });
    });
  });
}

function vaultDirFor(cwd) {
  const real = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const keySrc = process.platform === "win32" ? real.toLowerCase() : real;
  const key = crypto.createHash("sha256").update(keySrc).digest("hex").slice(0, 16);
  const base = process.env.VIBECODE_VAULT_DIR?.trim() || path.join(os.homedir(), ".vibecode-vault");
  return path.join(path.resolve(base), key);
}

function clonePinned(destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const runGit = (args) => {
    const r = spawnSync("git", args, { cwd: destDir, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    return (r.stdout || "").trim();
  };
  runGit(["init", "-q"]);
  runGit(["remote", "add", "origin", UPSTREAM.url]);
  runGit(["fetch", "-q", "--depth", "1", "origin", UPSTREAM.commitSha]);
  runGit(["checkout", "-q", "FETCH_HEAD"]);
  const actual = runGit(["rev-parse", "HEAD"]);
  if (actual !== UPSTREAM.commitSha) {
    throw new Error(`Expected commit ${UPSTREAM.commitSha}, got ${actual}`);
  }
}

function countReportHtml(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countReportHtml(full);
    else if (entry.name === "report.html") count++;
  }
  return count;
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

const isCheat = process.argv.includes("--cheat");

if (!fs.existsSync(CLI)) {
  console.error(`Missing built CLI at ${CLI}. Run: npm run build`);
  process.exit(2);
}

const tTotal = performance.now();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-repro-web-calc-"));
const upstreamDir = path.join(tmpRoot, "upstream");
const ws = path.join(tmpRoot, "workspace");
const cmpWs = path.join(tmpRoot, "compare-workspace");
const lockWs = path.join(tmpRoot, "lock-workspace");
const noCdpWs = path.join(tmpRoot, "nocdp-workspace");
for (const dir of [ws, cmpWs, lockWs, noCdpWs]) fs.mkdirSync(dir, { recursive: true });

const vaultsToClean = [ws, cmpWs, lockWs, noCdpWs].map(vaultDirFor);

try {
  console.log(`Cloning ${UPSTREAM.repo}@${UPSTREAM.commitSha} into temp dir...`);
  clonePinned(upstreamDir);

  const flowPath = path.join(tmpRoot, "flow.json");
  fs.writeFileSync(flowPath, JSON.stringify(FLOW, null, 2));

  const upSrv = await startServer(upstreamDir);
  const tgtSrv = await startServer(TARGET_DIR);
  const stubJsSrv = await startServer(TARGET_DIR, { stripScripts: true });
  const constHtmlSrv = await startServer(TARGET_DIR, {
    constantHtml: "<!doctype html><html><head><title>Stub</title></head><body><div>Hello</div></body></html>"
  });

  try {
    const ingest = await runCli(
      ["ingest", "--domain", "web", "--source", upSrv.url, "--route", "/", "--holdout-route", "/index.html", "--flow", flowPath, "--force"],
      ws
    );
    console.log(`\n[ingest:cdp] exit=${ingest.code} (${ingest.ms}ms, ${Buffer.byteLength(ingest.stdout)}B)`);
    console.log(ingest.stdout.trim());

    if (!isCheat) {
      const verify = await runCli(
        ["verify", "--target", tgtSrv.url, "--mode", "functional", "--concurrency", "4"],
        ws
      );
      console.log(`\n[verify:functional] exit=${verify.code} (${verify.ms}ms, ${Buffer.byteLength(verify.stdout)}B)`);
      console.log(verify.stdout.trim());

      const verifyJson = parseJson(verify.stdout);
      const compactNoPassing = Array.isArray(verifyJson?.results) && verifyJson.results.every((r) => r.status !== "pass");
      const lastReportPath = path.join(ws, ".vibecode", "last-report.json");
      const lastReport = fs.existsSync(lastReportPath) ? parseJson(fs.readFileSync(lastReportPath, "utf8")) : null;
      const holdoutRows = (lastReport?.results || []).filter((r) => String(r.id).includes("holdout"));
      const holdoutsRedacted = holdoutRows.length >= 2 && holdoutRows.every((r) => r.metrics?.redacted === true);
      if (lastReport) {
        console.log(`[last-report] ${fs.statSync(lastReportPath).size}B compactOmitsPassing=${compactNoPassing} holdoutsRedacted=${holdoutsRedacted}`);
        for (const r of lastReport.results || []) {
          console.log(`  - ${r.id} [${r.type}/${r.severity}]: ${r.status} score=${r.score} (${r.durationMs}ms)${r.failures?.length ? " FAIL: " + r.failures.join("; ") : ""}`);
        }
      }

      const cmp = await runCli(
        ["compare", "--domain", "web", "--ref", upSrv.url, "--target", tgtSrv.url, "--flow", flowPath, "--mode", "functional", "--concurrency", "4"],
        cmpWs
      );
      console.log(`\n[compare:functional] exit=${cmp.code} (${cmp.ms}ms, ${Buffer.byteLength(cmp.stdout)}B)`);
      console.log(cmp.stdout.trim());

      const lock = await runCli(
        ["lock", "--domain", "web", "--source", upSrv.url, "--target", tgtSrv.url, "--force"],
        lockWs
      );
      const lockCheck = lock.code === 0 ? await runCli(["lock", "--check"], lockWs) : { code: -1, ms: 0, stdout: "" };
      console.log(`\n[lock] exit=${lock.code} (${lock.ms}ms, ${Buffer.byteLength(lock.stdout)}B) | [lock --check] exit=${lockCheck.code} (${lockCheck.ms}ms, ${Buffer.byteLength(lockCheck.stdout)}B)`);

      const fcIngest = await runCli(
        ["ingest", "--domain", "web", "--source", upSrv.url, "--route", "/", "--flow", flowPath, "--force"],
        noCdpWs,
        { VIBECODE_DISABLE_CDP: "1" }
      );
      const fcErr = parseJson(fcIngest.stderr)?.error?.code;
      const fcVerify = await runCli(
        ["verify", "--target", tgtSrv.url, "--mode", "functional"],
        ws,
        { VIBECODE_DISABLE_CDP: "1" }
      );
      const fcVerifyJson = parseJson(fcVerify.stdout);
      const fcFlowDiag = (fcVerifyJson?.results || []).find((r) => r.id === FLOW.id)?.diagnostic?.code;
      console.log(`\n[fail-closed:VIBECODE_DISABLE_CDP=1] ingest exit=${fcIngest.code} code=${fcErr} (${fcIngest.ms}ms) | verify exit=${fcVerify.code} gate=${fcVerifyJson?.gate?.status} flowDiag=${fcFlowDiag} (${fcVerify.ms}ms)`);

      const reportHtmlCount = countReportHtml(tmpRoot);
      console.log(`\n[summary] reportHtml=${reportHtmlCount} totalMs=${Math.round(performance.now() - tTotal)}`);

      const ok =
        ingest.code === 0 &&
        verify.code === 0 &&
        compactNoPassing &&
        holdoutsRedacted &&
        cmp.code === 0 &&
        lock.code === 0 &&
        lockCheck.code === 0 &&
        fcIngest.code === 2 &&
        fcErr === "ADAPTER_MISSING" &&
        fcVerify.code === 2 &&
        fcFlowDiag === "ADAPTER_MISSING" &&
        reportHtmlCount === 0;
      process.exitCode = ok ? 0 : 1;
    } else {
      const deadJs = await runCli(
        ["verify", "--target", stubJsSrv.url, "--invariant", FLOW.id],
        ws
      );
      const deadJsJson = parseJson(deadJs.stdout);
      const deadJsCaught = deadJs.code === 1 && (deadJsJson?.results || []).some((r) => r.id === FLOW.id && r.status === "fail");
      console.log(`\n[cheat:dead-js web_flow] exit=${deadJs.code} caught=${deadJsCaught} (${deadJs.ms}ms, ${Buffer.byteLength(deadJs.stdout)}B)`);
      console.log(deadJs.stdout.trim());

      const constHtml = await runCli(
        ["verify", "--target", constHtmlSrv.url, "--mode", "functional", "--concurrency", "4"],
        ws
      );
      const constHtmlJson = parseJson(constHtml.stdout);
      const constHtmlCaught = constHtml.code === 1 && constHtmlJson?.hard?.passed === 0;
      console.log(`\n[cheat:constant-html-stub] exit=${constHtml.code} caught=${constHtmlCaught} antiCheat=${constHtmlJson?.antiCheat?.status} (${constHtml.ms}ms, ${Buffer.byteLength(constHtml.stdout)}B)`);
      console.log(constHtml.stdout.trim());

      const lockInit = await runCli(
        ["lock", "--domain", "web", "--source", upSrv.url, "--target", tgtSrv.url, "--no-verify", "--force"],
        lockWs
      );
      const cp = path.join(lockWs, ".vibecode", "contract.json");
      const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
      doc.name = `${doc.name || "web-calculator"}-tampered`;
      fs.writeFileSync(cp, JSON.stringify(doc, null, 2));
      const tampered = await runCli(["lock", "--check"], lockWs);
      const tamperJson = parseJson(tampered.stdout);
      const tamperCaught = lockInit.code === 0 && tampered.code === 1 && tamperJson?.contractTampered === true;
      console.log(`\n[cheat:contract-tamper lock --check] exit=${tampered.code} caught=${tamperCaught} (${tampered.ms}ms, ${Buffer.byteLength(tampered.stdout)}B)`);
      console.log(tampered.stdout.trim());

      const fcIngest = await runCli(
        ["ingest", "--domain", "web", "--source", upSrv.url, "--route", "/", "--flow", flowPath, "--force"],
        noCdpWs,
        { VIBECODE_DISABLE_CDP: "1" }
      );
      const fcIngErr = parseJson(fcIngest.stderr)?.error?.code;
      const fcVerify = await runCli(
        ["verify", "--target", tgtSrv.url, "--mode", "functional"],
        ws,
        { VIBECODE_DISABLE_CDP: "1" }
      );
      const fcVerifyJson = parseJson(fcVerify.stdout);
      const fcFlowDiag = (fcVerifyJson?.results || []).find((r) => r.id === FLOW.id)?.diagnostic?.code;
      const fcCompare = await runCli(
        ["compare", "--domain", "web", "--ref", upSrv.url, "--target", tgtSrv.url, "--flow", flowPath],
        cmpWs,
        { VIBECODE_DISABLE_CDP: "1" }
      );
      const fcCmpErr = parseJson(fcCompare.stderr)?.error?.code;
      const failClosedOk =
        fcIngest.code === 2 && fcIngErr === "ADAPTER_MISSING" &&
        fcVerify.code === 2 && fcVerifyJson?.gate?.status === "incomplete" && fcFlowDiag === "ADAPTER_MISSING" &&
        fcCompare.code === 2 && fcCmpErr === "ADAPTER_MISSING";
      console.log(`\n[fail-closed:VIBECODE_DISABLE_CDP=1] ok=${failClosedOk} ingest=${fcIngest.code}/${fcIngErr} (${fcIngest.ms}ms) verify=${fcVerify.code}/${fcFlowDiag} (${fcVerify.ms}ms) compare=${fcCompare.code}/${fcCmpErr} (${fcCompare.ms}ms)`);
      console.log(fcIngest.stderr.trim());

      const reportHtmlCount = countReportHtml(tmpRoot);
      console.log(`\n[cheat-summary] deadJs=${deadJsCaught} constHtml=${constHtmlCaught} tamper=${tamperCaught} failClosed=${failClosedOk} reportHtml=${reportHtmlCount} totalMs=${Math.round(performance.now() - tTotal)}`);
      process.exitCode = deadJsCaught && constHtmlCaught && tamperCaught && failClosedOk && reportHtmlCount === 0 ? 0 : 1;
    }
  } finally {
    await Promise.all([upSrv.close(), tgtSrv.close(), stubJsSrv.close(), constHtmlSrv.close()]);
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  for (const v of vaultsToClean) {
    fs.rmSync(v, { recursive: true, force: true });
  }
}
