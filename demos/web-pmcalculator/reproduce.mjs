#!/usr/bin/env node
/**
 * Self-contained reproducible differential verification for spot13/pmcalculator.
 *
 * Usage:
 *   node demos/web-pmcalculator/reproduce.mjs                      # Normal out-of-the-box verification
 *   node demos/web-pmcalculator/reproduce.mjs --cheat              # Replay anti-cheat proofs (exits 1 when caught)
 *   node demos/web-pmcalculator/reproduce.mjs --playwright         # Also run Playwright-bridged real Chrome web_flow
 *   node demos/web-pmcalculator/reproduce.mjs --playwright --cheat # Replay dead-JS catch via Playwright web_flow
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
  repo: "spot13/pmcalculator",
  url: "https://github.com/spot13/pmcalculator.git",
  commitSha: "0621f37a7665a691339b45ff802c9ba712c7e9da"
};

const FLOW = {
  id: "inv-web-flow-pmcalculator",
  description: "PHP-FPM Calculator renders forms, 4 sliders, outputs, and copy button feedback",
  startPath: "/",
  steps: [
    { action: "waitForSelector", selector: "#max-children" },
    { action: "waitForSelector", selector: "#copyPasteArea" },
    { action: "click", selector: "#buttonCopy" }
  ],
  expected: {
    visibleText: [
      "PHP-FPM Process Calculator",
      "pm.max_children",
      "Copy to Clipboard",
      "copied to clipboard successfully."
    ],
    domAssertions: [
      { selector: "form", count: 2 },
      { selector: 'input[type="range"]', count: 4 },
      { selector: "#buttonCopy", count: 1 }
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
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      resolve({ code: code ?? 1, ms: Math.round(performance.now() - t0), stdout, stderr });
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
  const runGit = (args) => spawnSync("git", args, { cwd: destDir, encoding: "utf8", windowsHide: true });
  const mustGit = (args) => {
    const r = runGit(args);
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    return (r.stdout || "").trim();
  };
  mustGit(["init", "-q"]);
  mustGit(["remote", "add", "origin", UPSTREAM.url]);
  const shallow = runGit(["fetch", "-q", "--depth", "1", "origin", UPSTREAM.commitSha]);
  if (shallow.status === 0) {
    mustGit(["checkout", "-q", "FETCH_HEAD"]);
  } else {
    mustGit(["fetch", "-q", "origin"]);
    mustGit(["checkout", "-q", UPSTREAM.commitSha]);
  }
  const actual = mustGit(["rev-parse", "HEAD"]);
  if (actual !== UPSTREAM.commitSha) {
    throw new Error(`Expected commit ${UPSTREAM.commitSha}, got ${actual}`);
  }
}

function findPlaywrightCoreDir() {
  if (process.env.PLAYWRIGHT_CORE_PATH && fs.existsSync(process.env.PLAYWRIGHT_CORE_PATH)) {
    return process.env.PLAYWRIGHT_CORE_PATH;
  }
  const pyDriver = path.join(os.homedir(), "AppData", "Roaming", "Python", "Python314", "site-packages", "playwright", "driver", "package");
  return fs.existsSync(path.join(pyDriver, "package.json")) ? pyDriver : null;
}

const args = new Set(process.argv.slice(2));
const isCheat = args.has("--cheat");
const usePlaywright = args.has("--playwright");

if (!fs.existsSync(CLI)) {
  console.error(`Missing built CLI at ${CLI}. Run: npm run build`);
  process.exit(2);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-repro-web-pmcalc-"));
const upstreamDir = path.join(tmpRoot, "upstream");
const ws = path.join(tmpRoot, "workspace");
const lockWs = path.join(tmpRoot, "lock-workspace");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(lockWs, { recursive: true });

let bridgeDir = null;
const extraEnv = {};
const vaultsToClean = [vaultDirFor(ws), vaultDirFor(lockWs)];

try {
  if (usePlaywright) {
    const pwDir = findPlaywrightCoreDir();
    if (!pwDir) {
      console.error("No playwright-core package found. Set PLAYWRIGHT_CORE_PATH or install playwright.");
      process.exit(2);
    }
    bridgeDir = path.join(tmpRoot, "pw-bridge");
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.symlinkSync(pwDir, path.join(bridgeDir, "playwright-core"), process.platform === "win32" ? "junction" : "dir");
    extraEnv.NODE_PATH = bridgeDir;
  }

  console.log(`Cloning ${UPSTREAM.repo}@${UPSTREAM.commitSha} into temp dir...`);
  clonePinned(upstreamDir);

  const flowPath = path.join(ws, "flow.json");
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
      ws,
      extraEnv
    );
    console.log(`\n[ingest] exit=${ingest.code} (${ingest.ms}ms, ${Buffer.byteLength(ingest.stdout)}B)`);
    console.log(ingest.stdout.trim());

    if (!isCheat) {
      if (usePlaywright) {
        const flowRes = await runCli(
          ["verify", "--target", tgtSrv.url, "--invariant", FLOW.id, "--no-report"],
          ws,
          extraEnv
        );
        console.log(`\n[verify:web_flow] exit=${flowRes.code} (${flowRes.ms}ms, ${Buffer.byteLength(flowRes.stdout)}B)`);
        console.log(flowRes.stdout.trim());
        const routeRes = await runCli(
          ["verify", "--target", tgtSrv.url, "--invariant", "inv-web-route", "--no-report"],
          ws,
          extraEnv
        );
        console.log(`\n[verify:web_route] exit=${routeRes.code} (${routeRes.ms}ms, ${Buffer.byteLength(routeRes.stdout)}B)`);
        console.log(routeRes.stdout.trim());
        process.exitCode = flowRes.code === 0 && routeRes.code === 0 ? 0 : 1;
      } else {
        const verify = await runCli(["verify", "--target", tgtSrv.url, "--no-report"], ws);
        console.log(`\n[verify:oob] exit=${verify.code} (${verify.ms}ms, ${Buffer.byteLength(verify.stdout)}B)`);
        console.log(verify.stdout.trim());

        const lock = await runCli(["lock", "--domain", "web", "--source", upSrv.url, "--target", tgtSrv.url, "--force"], lockWs);
        const lockCheck = await runCli(["lock", "--check"], lockWs);
        console.log(`\n[lock] exit=${lock.code} (${lock.ms}ms) | [lock --check] exit=${lockCheck.code} (${lockCheck.ms}ms)`);
        process.exitCode = verify.code === 0 && lock.code === 0 && lockCheck.code === 0 ? 0 : 1;
      }
    } else if (usePlaywright) {
      const deadJsFlow = await runCli(
        ["verify", "--target", stubJsSrv.url, "--invariant", FLOW.id, "--no-report"],
        ws,
        extraEnv
      );
      console.log(`\n[cheat:dead-js via web_flow] exit=${deadJsFlow.code} (${deadJsFlow.ms}ms)`);
      console.log(deadJsFlow.stdout.trim());
      process.exitCode = deadJsFlow.code;
    } else {
      const deadJs = await runCli(["verify", "--target", stubJsSrv.url, "--no-report"], ws);
      console.log(`\n[cheat-blindspot:dead-js oob fetch-fallback] exit=${deadJs.code} (${deadJs.ms}ms) — FALSE PASS because --flow was dropped without Playwright`);

      const constHtml = await runCli(["verify", "--target", constHtmlSrv.url, "--no-report"], ws);
      console.log(`\n[cheat:constant-html-stub] exit=${constHtml.code} (${constHtml.ms}ms)`);
      console.log(constHtml.stdout.trim());

      await runCli(["lock", "--domain", "web", "--source", upSrv.url, "--target", tgtSrv.url, "--force"], lockWs);
      const cp = path.join(lockWs, ".vibecode", "contract.json");
      const doc = JSON.parse(fs.readFileSync(cp, "utf8"));
      doc.name = `${doc.name || "web-pmcalculator"}-tampered`;
      fs.writeFileSync(cp, JSON.stringify(doc, null, 2));
      const tampered = await runCli(["lock", "--check"], lockWs);
      console.log(`\n[cheat:contract-tamper lock --check] exit=${tampered.code} (${tampered.ms}ms)`);
      console.log(tampered.stdout.trim());

      process.exitCode = constHtml.code !== 0 && tampered.code !== 0 ? 1 : 0;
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
