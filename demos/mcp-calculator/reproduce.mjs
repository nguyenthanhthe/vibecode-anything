#!/usr/bin/env node
/**
 * Self-contained reproducible cross-language (Python -> Node ESM) MCP differential
 * parity script for `githejie/mcp-server-calculator` v0.2.1.
 *
 * Modes:
 *   node demos/mcp-calculator/reproduce.mjs          # 100% cross-language parity w/ native --holdout-probes (v0.6.0)
 *   node demos/mcp-calculator/reproduce.mjs --cheat  # anti-cheat STUB_CONSTANT_OUTPUT proof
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

const UPSTREAM_URL = "https://github.com/githejie/mcp-server-calculator.git";
const COMMIT_SHA = "3dcaedcd58867206627d121092b401728db202da";

const cheatMode = process.argv.includes("--cheat");

const PROBES = [
  { name: "add-mul", method: "tools/call", params: { name: "calculate", arguments: { expression: "2 + 3 * 4" } } },
  { name: "unicode-ops-pow", method: "tools/call", params: { name: "calculate", arguments: { expression: "(10 × 2) ÷ 4 + 2^3" } } },
  { name: "sqrt-floor", method: "tools/call", params: { name: "calculate", arguments: { expression: "sqrt(144) + floor(3.9)" } } },
  { name: "floor-div", method: "tools/call", params: { name: "calculate", arguments: { expression: "10 // 3" } } },
  { name: "neg-pow-prec", method: "tools/call", params: { name: "calculate", arguments: { expression: "-2**2 + 10" } } },
  { name: "factorial-gcd", method: "tools/call", params: { name: "calculate", arguments: { expression: "factorial(6) + gcd(48, 18)" } } },
  { name: "trig-zero", method: "tools/call", params: { name: "calculate", arguments: { expression: "sin(0) + cos(0)" } } },
  { name: "const-pi", method: "tools/call", params: { name: "calculate", arguments: { expression: "pi" } } },
  { name: "div-zero", method: "tools/call", params: { name: "calculate", arguments: { expression: "1 / 0" } } },
  { name: "unknown-ident", method: "tools/call", params: { name: "calculate", arguments: { expression: "foo + 1" } } },
  { name: "syntax-error", method: "tools/call", params: { name: "calculate", arguments: { expression: "2 +" } } },
  { name: "missing-arg", method: "tools/call", params: { name: "calculate", arguments: {} } },
];

const HOLDOUT_PROBES = [
  {
    name: "mod-neg",
    method: "tools/call",
    params: { name: "calculate", arguments: { expression: "10 % -3" } },
    holdoutHint: "MCP calculator failed negative-divisor modulo parity",
  },
  {
    name: "log-ceil",
    method: "tools/call",
    params: { name: "calculate", arguments: { expression: "log10(1000) + ceil(2.1)" } },
    holdoutHint: "MCP calculator failed float/int formatting parity",
  },
  {
    name: "hypot-negpow",
    method: "tools/call",
    params: { name: "calculate", arguments: { expression: "hypot(3, 4) + 2**-3" } },
    holdoutHint: "MCP calculator failed hypot / negative exponent parity",
  },
];

function execChecked(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(" ")}\n${res.stderr || res.stdout}`);
  }
  return res;
}

function hasCommand(cmd) {
  const res = spawnSync(cmd, ["--version"], { encoding: "utf8" });
  return !res.error && res.status === 0;
}

function vaultDirFor(workDir) {
  const canon = fs.realpathSync(path.resolve(workDir));
  const keySrc = process.platform === "win32" ? canon.toLowerCase() : canon;
  const key = crypto.createHash("sha256").update(keySrc).digest("hex").slice(0, 16);
  const base = process.env.VIBECODE_VAULT_DIR?.trim() || path.join(os.homedir(), ".vibecode-vault");
  return path.join(path.resolve(base), key);
}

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
// Anti-cheat proof: stubbed calculate tool returning constant "14" for every expression.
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
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { experimental: {}, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false }, tools: { listChanged: false } }, serverInfo: { name: "calculator", version: "1.4.1" } } }) + "\\n");
    } else if (method === "ping") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
    } else if (method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "calculate", description: "Calculates/evaluates the given expression.", inputSchema: { properties: { expression: { title: "Expression", type: "string" } }, required: ["expression"], title: "calculateArguments", type: "object" } }] } }) + "\\n");
    } else if (method === "resources/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { resources: [] } }) + "\\n");
    } else if (method === "prompts/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { prompts: [] } }) + "\\n");
    } else if (method === "tools/call") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "14" }], isError: false } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\\n");
    }
  }
});
`;
  fs.writeFileSync(filePath, code, "utf8");
}

async function main() {
  if (!fs.existsSync(CLI_PATH)) {
    throw new Error(`Missing ${CLI_PATH}. Run "npm run build" in ${REPO_ROOT} first.`);
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-mcp-calc-"));
  const upstreamDir = path.join(tmpRoot, "mcp-server-calculator");
  const workDir = path.join(tmpRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const vaultDir = vaultDirFor(workDir);
  const tStart = Date.now();

  try {
    console.log(`[1/4] Cloning ${UPSTREAM_URL} @ ${COMMIT_SHA}...`);
    execChecked("git", ["clone", "--depth", "1", UPSTREAM_URL, upstreamDir]);
    execChecked("git", ["-C", upstreamDir, "checkout", COMMIT_SHA]);
    const actualSha = execChecked("git", ["-C", upstreamDir, "rev-parse", "HEAD"]).stdout.trim();
    if (actualSha !== COMMIT_SHA) {
      throw new Error(`Expected commit ${COMMIT_SHA}, got ${actualSha}`);
    }

    console.log("[2/4] Preparing upstream Python venv in temp...");
    const venvPython =
      process.platform === "win32"
        ? path.join(upstreamDir, ".venv", "Scripts", "python.exe")
        : path.join(upstreamDir, ".venv", "bin", "python");
    if (hasCommand("uv")) {
      execChecked("uv", ["sync", "--no-dev"], { cwd: upstreamDir });
    } else {
      const pyBin = hasCommand("python3") ? "python3" : "python";
      execChecked(pyBin, ["-m", "venv", ".venv"], { cwd: upstreamDir });
      execChecked(venvPython, ["-m", "pip", "install", "--quiet", "."], { cwd: upstreamDir });
    }

    const srcCmd = `"${venvPython}" -m mcp_server_calculator`;
    const tgtCmd = `node "${TARGET_PATH}"`;
    const probesPath = path.join(workDir, "probes.json");
    // NOTE (v0.6.0 bug): naming this file `holdout-probes.json` is rejected by
    // src/cli.ts:335 -> src/core/security.ts:172,751,851 (HOLDOUT_FILENAME_RE matches /^holdouts?-*.json$/i).
    const holdoutProbesPath = path.join(workDir, "private-probes.json");
    fs.writeFileSync(probesPath, JSON.stringify(PROBES, null, 2), "utf8");
    fs.writeFileSync(holdoutProbesPath, JSON.stringify(HOLDOUT_PROBES, null, 2), "utf8");

    console.log("[3/4] Ingesting upstream Python FastMCP server with native --holdout-probes (no manual vault workaround)...");
    const tIng = Date.now();
    const ing = execChecked(
      process.execPath,
      [
        CLI_PATH,
        "ingest",
        "--domain",
        "mcp",
        "--name",
        "mcp-calculator",
        "--source",
        srcCmd,
        "--probes",
        probesPath,
        "--holdout-probes",
        holdoutProbesPath,
        "--force",
      ],
      { cwd: workDir }
    );
    const ingMs = Date.now() - tIng;
    const ingJson = JSON.parse(ing.stdout);
    const vaultFile = path.join(vaultDir, "holdouts.json");
    const vaultJson = fs.existsSync(vaultFile) ? JSON.parse(fs.readFileSync(vaultFile, "utf8")) : { invariants: [] };
    const vaultIds = vaultJson.invariants.map((i) => i.id);
    const autoHoldouts = ingJson.holdouts - HOLDOUT_PROBES.length;
    const opaqueCustomIds = vaultIds.filter((id) => /^inv-mcp-holdout-probe(-\d+)?$/.test(id));
    console.log(
      `  ingest exit=0 (${ingMs}ms, ${Buffer.byteLength(ing.stdout)}B): invariants=${ingJson.invariants}, visible=${ingJson.visibleInvariants}, holdouts=${ingJson.holdouts} (auto=${autoHoldouts}, custom=${HOLDOUT_PROBES.length}), vaultExists=${fs.existsSync(vaultFile)}, warnings=${ingJson.warnings?.length ?? 0}`
    );
    console.log(`  vaultIds=${JSON.stringify(vaultIds)}`);
    if (autoHoldouts < 1 || opaqueCustomIds.length !== HOLDOUT_PROBES.length) {
      throw new Error(
        `Expected >=1 auto-holdout on Python mcp==1.4.1 and ${HOLDOUT_PROBES.length} opaque custom holdout IDs, got auto=${autoHoldouts}, vaultIds=${JSON.stringify(vaultIds)}`
      );
    }

    if (cheatMode) {
      console.log("[4/4] Running anti-cheat proof (stubbed calculate returning constant '14')...");
      const cheatPath = path.join(tmpRoot, "cheat-stub.mjs");
      writeStubCheatServer(cheatPath);
      const tVer = Date.now();
      const ver = spawnSync(
        process.execPath,
        [CLI_PATH, "verify", "--target", `node "${cheatPath}"`, "--concurrency", "4"],
        { cwd: workDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const verMs = Date.now() - tVer;
      const rep = JSON.parse(ver.stdout);
      const htmlCount = countReportHtml(workDir);
      console.log(
        `  cheat verify exit=${ver.status} (${verMs}ms, ${Buffer.byteLength(ver.stdout)}B): passed=${rep.passed}/${rep.total} gate=${rep.gate.status} antiCheat=${rep.antiCheat.status} results=${rep.results.length} reportHtml=${htmlCount}`
      );
      console.log("  antiCheat.reasons:", JSON.stringify(rep.antiCheat.reasons));
      const leakedName = /mod-neg|log-ceil|hypot-negpow/.test(ver.stdout);
      const caught =
        ver.status === 1 &&
        rep.antiCheat?.status === "suspected" &&
        rep.antiCheat.reasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT")) &&
        !leakedName &&
        htmlCount === 0;
      if (!caught) {
        console.error(ver.stdout);
        throw new Error(`Expected STUB_CONSTANT_OUTPUT anti-cheat catch (leakedName=${leakedName}, reportHtml=${htmlCount})!`);
      }
      console.log(`PASS: Anti-cheat successfully caught constant-output stub (opaqueHoldouts=true, reportHtml=0) in ${Date.now() - tStart}ms total.`);
      return;
    }

    console.log("[4/4] Verifying cross-language zero-dep Node rewrite against Python upstream contract + vault holdouts...");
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
      holdoutResults.length !== ingJson.holdouts ||
      htmlCount !== 0
    ) {
      console.error(ver.stdout);
      throw new Error(
        `Parity verification failed: exit=${ver.status}, passed=${rep.passed}/${rep.total}, compactResults=${rep.results.length}, redactedHoldouts=${holdoutResults.length}/${ingJson.holdouts}, reportHtml=${htmlCount}`
      );
    }
    console.log(
      `PASS: 100% cross-language differential parity (${rep.passed}/${rep.total}: ${ingJson.visibleInvariants} visible + ${ingJson.holdouts} vault holdouts, reportHtml=0) in ${Date.now() - tStart}ms total.`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
