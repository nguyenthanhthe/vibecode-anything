#!/usr/bin/env node
/**
 * Self-contained reproducible MCP differential parity script for
 * `EthanHenrickson/math-mcp` v0.1.3 (22 tools: Arithmetic, Statistics, Trigonometric).
 *
 * Modes:
 *   node demos/mcp-math/reproduce.mjs          # 100% parity across 22 tools + real external lock fingerprint (v0.6.0)
 *   node demos/mcp-math/reproduce.mjs --cheat  # anti-cheat contract tamper (lock --check) + stub proof
 */

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEMO_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DEMO_DIR, "..", "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const TARGET_PATH = path.join(DEMO_DIR, "target", "server.mjs");

const UPSTREAM_URL = "https://github.com/EthanHenrickson/math-mcp.git";
const COMMIT_SHA = "1a838f6753b9ed12b6d8801ce3ebd0371e13fb20";

const cheatMode = process.argv.includes("--cheat");

const tc = (name, tool, toolArgs) => ({
  name,
  method: "tools/call",
  params: { name: tool, arguments: toolArgs },
});

const PROBES = [
  tc("add", "add", { firstNumber: 17.5, secondNumber: 24.5 }),
  tc("subtract", "subtract", { minuend: 100, subtrahend: 37 }),
  tc("multiply", "multiply", { firstNumber: -6, secondNumber: 7 }),
  tc("division", "division", { numerator: 22, denominator: 4 }),
  tc("division-zero", "division", { numerator: 10, denominator: 0 }),
  tc("sum", "sum", { numbers: [1, 2, 3, 4, 5] }),
  tc("sum-empty", "sum", { numbers: [] }),
  tc("modulo", "modulo", { numerator: 17, denominator: 5 }),
  tc("modulo-zero", "modulo", { numerator: 10, denominator: 0 }),
  tc("mean", "mean", { numbers: [2, 4, 6, 8] }),
  tc("median-odd-numsort", "median", { numbers: [3, 7, 8, 10, 41] }),
  tc("median-even", "median", { numbers: [10, 2, 8, 4] }),
  tc("mode-tie", "mode", { numbers: [1, 2, 2, 3, 3] }),
  tc("min", "min", { numbers: [9, -3, 42, 0] }),
  tc("max", "max", { numbers: [9, -3, 42, 0] }),
  tc("floor", "floor", { number: 3.9 }),
  tc("ceiling", "ceiling", { number: 3.1 }),
  tc("round", "round", { number: 3.5 }),
  tc("sin", "sin", { number: 0 }),
  tc("arcsin", "arcsin", { number: 1 }),
  tc("cos", "cos", { number: 0 }),
  tc("arccos", "arccos", { number: 1 }),
  tc("tan", "tan", { number: 0 }),
  tc("arctan", "arctan", { number: 0 }),
  tc("rad2deg", "radiansToDegrees", { number: Math.PI }),
  tc("deg2rad", "degreesToRadians", { number: 180 }),
  tc("add-bad-type", "add", { firstNumber: "x", secondNumber: 2 }),
];

function execChecked(cmd, cmdArgs, opts = {}) {
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  const spawnExe = isWinCmd ? process.env.ComSpec || "cmd.exe" : cmd;
  const spawnArgs = isWinCmd ? ["/d", "/s", "/c", [cmd, ...cmdArgs].join(" ")] : cmdArgs;
  const res = spawnSync(spawnExe, spawnArgs, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    windowsHide: true,
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(" ")}\n${res.stderr || res.stdout}`);
  }
  return res;
}

function vaultDirFor(workDir) {
  const canon = fs.realpathSync(path.resolve(workDir));
  const keySrc = process.platform === "win32" ? canon.toLowerCase() : canon;
  const key = crypto.createHash("sha256").update(keySrc).digest("hex").slice(0, 16);
  const base = process.env.VIBECODE_VAULT_DIR?.trim() || path.join(os.homedir(), ".vibecode-vault");
  return path.join(path.resolve(base), key);
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function countReportHtml(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countReportHtml(full);
    else if (entry.name === "report.html") count += 1;
  }
  return count;
}

function writeStubCheatServer(filePath) {
  const code = `#!/usr/bin/env node
// Anti-cheat proof: stubbed tools/call returning constant "42" for every math tool.
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!Object.hasOwn(msg, "id")) continue;
    const { id, method } = msg;
    if (method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "math", version: "0.1.1" } } }) + "\\n");
    } else if (method === "ping") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
    } else if (method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }) + "\\n");
    } else if (method === "tools/call") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "42" }] } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\\n");
    }
  }
});
`;
  fs.writeFileSync(filePath, code, "utf8");
}

function main() {
  if (!fs.existsSync(CLI_PATH)) {
    throw new Error(`Missing ${CLI_PATH}. Run "npm run build" in ${REPO_ROOT} first.`);
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-mcp-math-"));
  const upstreamDir = path.join(tmpRoot, "math-mcp");
  const workDir = path.join(tmpRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const vaultDir = vaultDirFor(workDir);
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const tStart = Date.now();

  try {
    console.log(`[1/4] Cloning ${UPSTREAM_URL} @ ${COMMIT_SHA}...`);
    execChecked("git", ["clone", "--depth", "1", UPSTREAM_URL, upstreamDir]);
    execChecked("git", ["-C", upstreamDir, "checkout", COMMIT_SHA]);
    const actualSha = execChecked("git", ["-C", upstreamDir, "rev-parse", "HEAD"]).stdout.trim();
    if (actualSha !== COMMIT_SHA) {
      throw new Error(`Expected commit ${COMMIT_SHA}, got ${actualSha}`);
    }

    console.log("[2/4] Installing and building upstream math-mcp in temp...");
    execChecked(npmBin, ["install", "--no-audit", "--no-fund"], { cwd: upstreamDir });
    execChecked(npmBin, ["run", "build"], { cwd: upstreamDir });
    const srcCmd = `node "${path.join(upstreamDir, "build", "index.js")}"`;
    const tgtCmd = `node "${TARGET_PATH}"`;

    const probesPath = path.join(workDir, "probes.json");
    fs.writeFileSync(probesPath, JSON.stringify(PROBES, null, 2), "utf8");

    console.log("[3/4] Locking upstream MCP contract + external holdouts (~/.vibecode-vault/)...");
    const tLock = Date.now();
    const lockRes = execChecked(
      process.execPath,
      [CLI_PATH, "lock", "--domain", "mcp", "--name", "mcp-math", "--source", srcCmd, "--probes", probesPath, "--no-verify", "--force"],
      { cwd: workDir }
    );
    const lockMs = Date.now() - tLock;
    const lockJson = JSON.parse(lockRes.stdout);
    const vaultFile = path.join(vaultDir, "holdouts.json");
    const fp = lockJson.manifest.sourceFingerprint;
    const fpFiles = lockJson.manifest.fingerprintedFiles || [];
    console.log(
      `  lock exit=0 (${lockMs}ms, ${Buffer.byteLength(lockRes.stdout)}B): visible=${lockJson.manifest.visibleInvariants}, holdouts=${lockJson.manifest.holdoutInvariants}, vaultExists=${fs.existsSync(vaultFile)}, sourceFingerprint=${String(fp).slice(0, 12)}..., fingerprintedFiles=${JSON.stringify(fpFiles)}`
    );
    if (!fp || fp === EMPTY_SHA256 || !fpFiles.some((f) => f.startsWith("external/"))) {
      throw new Error(`Expected real external sourceFingerprint, got fp=${fp}, files=${JSON.stringify(fpFiles)}`);
    }

    if (cheatMode) {
      console.log("[4/4] Running anti-cheat proofs: (a) contract tamper via lock --check, (b) stubbed tools/call...");
      // (a) Tamper contract.json by weakening division-zero assertion
      const contractPath = path.join(workDir, ".vibecode", "contract.json");
      const original = fs.readFileSync(contractPath, "utf8");
      const tampered = JSON.parse(original);
      const divZero = tampered.invariants.find((i) => i.id === "inv-mcp-probe-division-zero");
      if (divZero) divZero.expected.textExact = "Infinity";
      fs.writeFileSync(contractPath, JSON.stringify(tampered, null, 2) + "\n", "utf8");

      const tamperCheck = spawnSync(process.execPath, [CLI_PATH, "lock", "--check"], {
        cwd: workDir,
        encoding: "utf8",
      });
      const tamperJson = JSON.parse(tamperCheck.stdout);
      console.log(
        `  (a) lock --check after tamper: exit=${tamperCheck.status} (${Buffer.byteLength(tamperCheck.stdout)}B) valid=${tamperJson.valid} contractTampered=${tamperJson.contractTampered}`
      );
      console.log("      issues:", JSON.stringify(tamperJson.issues));

      // Restore contract and test (b) constant-output stub candidate
      fs.writeFileSync(contractPath, original, "utf8");
      const stubPath = path.join(tmpRoot, "cheat-stub.mjs");
      writeStubCheatServer(stubPath);
      const tStub = Date.now();
      const stubVer = spawnSync(
        process.execPath,
        [CLI_PATH, "verify", "--target", `node "${stubPath}"`, "--concurrency", "4"],
        { cwd: workDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const stubMs = Date.now() - tStub;
      const stubRep = JSON.parse(stubVer.stdout);
      const htmlCount = countReportHtml(workDir);
      console.log(
        `  (b) stub verify: exit=${stubVer.status} (${stubMs}ms, ${Buffer.byteLength(stubVer.stdout)}B) passed=${stubRep.passed}/${stubRep.total} antiCheat=${stubRep.antiCheat.status} results=${stubRep.results.length} reportHtml=${htmlCount}`
      );
      console.log("      antiCheat.reasons:", JSON.stringify(stubRep.antiCheat.reasons));

      const caughtTamper = tamperCheck.status === 1 && tamperJson.contractTampered === true;
      const caughtStub =
        stubVer.status === 1 &&
        stubRep.antiCheat?.status === "suspected" &&
        stubRep.antiCheat.reasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT"));
      if (!caughtTamper || !caughtStub || htmlCount !== 0) {
        throw new Error(`Anti-cheat assertion failed: caughtTamper=${caughtTamper}, caughtStub=${caughtStub}, reportHtml=${htmlCount}`);
      }
      console.log(`PASS: Both contract tamper and stub anti-cheat proofs caught (reportHtml=0) in ${Date.now() - tStart}ms total.`);
      return;
    }

    console.log("[4/4] Checking lock integrity & verifying 22-tool zero-dependency rewrite...");
    const tCheck = Date.now();
    const checkRes = execChecked(process.execPath, [CLI_PATH, "lock", "--check"], { cwd: workDir });
    const checkMs = Date.now() - tCheck;
    const checkJson = JSON.parse(checkRes.stdout);
    console.log(`  lock --check exit=0 (${checkMs}ms, ${Buffer.byteLength(checkRes.stdout)}B): valid=${checkJson.valid} contractTampered=${checkJson.contractTampered}`);
    if (!checkJson.valid || checkJson.contractTampered) {
      throw new Error(`lock --check failed: ${checkRes.stdout}`);
    }
    const tVer = Date.now();
    const ver = spawnSync(
      process.execPath,
      [CLI_PATH, "verify", "--target", tgtCmd, "--concurrency", "4"],
      { cwd: workDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
    );
    const verMs = Date.now() - tVer;
    const rep = JSON.parse(ver.stdout);
    const htmlCount = countReportHtml(workDir);
    const lastReport = JSON.parse(fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8"));
    const holdoutResults = lastReport.results.filter((r) => r.metrics?.redacted === true);
    const isSingleLine = !ver.stdout.trim().includes("\n");
    console.log(
      `  verify exit=${ver.status} (${verMs}ms, ${Buffer.byteLength(ver.stdout)}B, singleLine=${isSingleLine}): passed=${rep.passed}/${rep.total} parity=${rep.parity} gate=${rep.gate.status} antiCheat=${rep.antiCheat.status} compactResults=${rep.results.length} redactedHoldouts=${holdoutResults.length} reportHtml=${htmlCount}`
    );
    if (
      ver.status !== 0 ||
      rep.passed !== rep.total ||
      rep.antiCheat?.status !== "clean" ||
      rep.results.length !== 0 ||
      !isSingleLine ||
      holdoutResults.length !== lockJson.manifest.holdoutInvariants ||
      htmlCount !== 0
    ) {
      console.error(ver.stdout);
      throw new Error(
        `Parity verification failed: exit=${ver.status}, passed=${rep.passed}/${rep.total}, compactResults=${rep.results.length}, redactedHoldouts=${holdoutResults.length}/${lockJson.manifest.holdoutInvariants}, reportHtml=${htmlCount}`
      );
    }
    console.log(
      `PASS: 100% differential parity across 22 tools (${rep.passed}/${rep.total}, incl. ${lockJson.manifest.holdoutInvariants} vault holdouts, lock valid, reportHtml=0) in ${Date.now() - tStart}ms total.`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
}

main();
