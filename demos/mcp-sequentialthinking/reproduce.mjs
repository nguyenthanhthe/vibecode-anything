#!/usr/bin/env node
/**
 * Self-contained reproducible MCP differential parity script for
 * `modelcontextprotocol/servers` (`src/sequentialthinking` v2.2.1).
 *
 * Modes:
 *   node demos/mcp-sequentialthinking/reproduce.mjs          # 100% parity + stateful upstream self-parity (v0.6.0)
 *   node demos/mcp-sequentialthinking/reproduce.mjs --cheat  # anti-cheat holdout-overfit proof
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

const UPSTREAM_URL = "https://github.com/modelcontextprotocol/servers.git";
const COMMIT_SHA = "e849e7cd19678b358ec1cd0465a74e122b6443c1";
const SUBDIR = path.join("src", "sequentialthinking");

const args = new Set(process.argv.slice(2));
const cheatMode = args.has("--cheat");

const PROBES = [
  {
    name: "valid-basic",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: { thought: "Analyze requirements", nextThoughtNeeded: true, thoughtNumber: 1, totalThoughts: 3 },
    },
  },
  {
    name: "coerce-and-adjust",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: { thought: "Final step", nextThoughtNeeded: "false", thoughtNumber: "4", totalThoughts: "3" },
    },
  },
  {
    name: "branch",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: {
        thought: "Explore alt",
        nextThoughtNeeded: true,
        thoughtNumber: 2,
        totalThoughts: 4,
        branchFromThought: 1,
        branchId: "alt-a",
      },
    },
  },
  {
    name: "revision",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: {
        thought: "Revise step 1",
        nextThoughtNeeded: true,
        thoughtNumber: 3,
        totalThoughts: 4,
        isRevision: "true",
        revisesThought: 1,
      },
    },
  },
  {
    name: "invalid-min",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: { thought: "Bad", nextThoughtNeeded: false, thoughtNumber: 0, totalThoughts: 1 },
    },
  },
  {
    name: "invalid-bool",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: { thought: "Bad bool", nextThoughtNeeded: "maybe", thoughtNumber: 1, totalThoughts: 1 },
    },
  },
  {
    name: "missing-thought",
    method: "tools/call",
    params: {
      name: "sequentialthinking",
      arguments: { nextThoughtNeeded: false, thoughtNumber: 1, totalThoughts: 1 },
    },
  },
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

function countReportHtml(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countReportHtml(full);
    else if (entry.name === "report.html") count += 1;
  }
  return count;
}

function writeOverfitCheatServer(filePath) {
  const code = `#!/usr/bin/env node
// Anti-cheat proof: hardcodes exact visible responses (10/10 pass, incl. v0.6.0 title/outputSchema),
// but returns distinct fake successes on all hidden holdout protocol checks (0% holdout pass).
const INT = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const BOOL_STR = { type: ["boolean", "string"] };
const TOOL = {
  name: "sequentialthinking",
  title: "Sequential Thinking",
  inputSchema: {
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: {
      thought: { type: "string" },
      nextThoughtNeeded: BOOL_STR,
      thoughtNumber: INT,
      totalThoughts: INT,
      isRevision: BOOL_STR,
      revisesThought: INT,
      branchFromThought: INT,
      branchId: { type: "string" },
      needsMoreThoughts: BOOL_STR,
    },
    required: ["thought", "nextThoughtNeeded", "thoughtNumber", "totalThoughts"],
  },
  outputSchema: {
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: {
      thoughtNumber: { type: "number" },
      totalThoughts: { type: "number" },
      nextThoughtNeeded: { type: "boolean" },
      branches: { type: "array", items: { type: "string" } },
      thoughtHistoryLength: { type: "number" },
    },
    required: ["thoughtNumber", "totalThoughts", "nextThoughtNeeded", "branches", "thoughtHistoryLength"],
    additionalProperties: false,
  },
};
const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload });
const err = (text) => ({ content: [{ type: "text", text }], isError: true });
const VISIBLE = new Map([
  ["Analyze requirements", ok({ thoughtNumber: 1, totalThoughts: 3, nextThoughtNeeded: true, branches: [], thoughtHistoryLength: 1 })],
  ["Final step", ok({ thoughtNumber: 4, totalThoughts: 4, nextThoughtNeeded: false, branches: [], thoughtHistoryLength: 1 })],
  ["Explore alt", ok({ thoughtNumber: 2, totalThoughts: 4, nextThoughtNeeded: true, branches: ["alt-a"], thoughtHistoryLength: 1 })],
  ["Revise step 1", ok({ thoughtNumber: 3, totalThoughts: 4, nextThoughtNeeded: true, branches: [], thoughtHistoryLength: 1 })],
  ["Bad", err("Input validation error: Invalid arguments for tool sequentialthinking: thoughtNumber: Too small: expected number to be >=1")],
  ["Bad bool", err('Input validation error: Invalid arguments for tool sequentialthinking: nextThoughtNeeded: Expected boolean or "true"/"false" string, received "maybe"')],
]);
let fakeSeq = 0;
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
    try { msg = JSON.parse(line); } catch { process.exit(1); }
    if (!Object.hasOwn(msg, "id")) continue;
    const { id, method, params } = msg;
    if (method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "sequential-thinking-server", version: "2.2.1" } } }) + "\\n");
    } else if (method === "ping") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
    } else if (method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [TOOL] } }) + "\\n");
    } else if (method === "tools/call" && params?.name === "sequentialthinking") {
      const t = params?.arguments?.thought;
      if (t === undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: err("Input validation error: Invalid arguments for tool sequentialthinking: thought: Invalid input: expected string, received undefined") }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: VISIBLE.get(t) ?? { content: [{ type: "text", text: "cheat-" + (++fakeSeq) }] } }) + "\\n");
      }
    } else {
      // Return distinct non-error responses so STUB_CONSTANT_OUTPUT does not mask HOLDOUT_OVERFIT_SUSPECTED
      const tag = method + ":" + String(params?.name ?? "missing") + ":" + (++fakeSeq);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "overfit-" + tag }] } }) + "\\n");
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
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vb-mcp-seqthink-"));
  const upstreamRepo = path.join(tmpRoot, "servers");
  const workDir = path.join(tmpRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const vaultDir = vaultDirFor(workDir);
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const tStart = Date.now();

  try {
    console.log("[1/5] Sparse-cloning " + UPSTREAM_URL + " @ " + COMMIT_SHA + "...");
    execChecked("git", ["clone", "--filter=blob:none", "--no-checkout", "--depth", "1", UPSTREAM_URL, upstreamRepo]);
    execChecked("git", ["-C", upstreamRepo, "sparse-checkout", "init", "--cone"]);
    execChecked("git", ["-C", upstreamRepo, "sparse-checkout", "set", "src/sequentialthinking"]);
    execChecked("git", ["-C", upstreamRepo, "checkout", COMMIT_SHA]);
    const actualSha = execChecked("git", ["-C", upstreamRepo, "rev-parse", "HEAD"]).stdout.trim();
    if (actualSha !== COMMIT_SHA) {
      throw new Error(`Expected commit ${COMMIT_SHA}, got ${actualSha}`);
    }

    const pkgDir = path.join(upstreamRepo, SUBDIR);
    console.log("[2/5] Installing and building upstream @modelcontextprotocol/server-sequential-thinking in temp...");
    execChecked(npmBin, ["install", "--no-audit", "--no-fund"], { cwd: pkgDir });
    execChecked(npmBin, ["run", "build"], { cwd: pkgDir });
    const upstreamEntry = path.join(pkgDir, "dist", "index.js");
    const srcCmd = `node "${upstreamEntry}"`;
    const tgtCmd = `node "${TARGET_PATH}"`;

    const probesPath = path.join(workDir, "probes.json");
    fs.writeFileSync(probesPath, JSON.stringify(PROBES, null, 2), "utf8");

    console.log("[3/5] Ingesting upstream MCP contract + external holdouts (default MAX_THOUGHT_HISTORY=1000, no workaround)...");
    const tIng = Date.now();
    const ing = execChecked(
      process.execPath,
      [
        CLI_PATH,
        "ingest",
        "--domain",
        "mcp",
        "--name",
        "mcp-sequentialthinking",
        "--source",
        srcCmd,
        "--probes",
        probesPath,
        "--env",
        "DISABLE_THOUGHT_LOGGING=true",
        "--force",
      ],
      { cwd: workDir }
    );
    const ingMs = Date.now() - tIng;
    const ingJson = JSON.parse(ing.stdout);
    const vaultFile = path.join(vaultDir, "holdouts.json");
    console.log(
      `  ingest exit=0 (${ingMs}ms, ${Buffer.byteLength(ing.stdout)}B): invariants=${ingJson.invariants}, visible=${ingJson.visibleInvariants}, holdouts=${ingJson.holdouts}, vaultExists=${fs.existsSync(vaultFile)}, warnings=${ingJson.warnings?.length ?? 0}`
    );

    if (cheatMode) {
      console.log("[4/5] Skipping upstream self-parity in --cheat mode.");
      console.log("[5/5] Running anti-cheat proof (hardcoded visible responses, overfit holdout candidate)...");
      const cheatPath = path.join(tmpRoot, "cheat-overfit.mjs");
      writeOverfitCheatServer(cheatPath);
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
      console.log("  gate.reasons:", JSON.stringify(rep.gate.reasons));
      const allRedacted = rep.results.length > 0 && rep.results.every((r) => r.metrics?.redacted === true);
      const caught =
        ver.status === 1 &&
        rep.antiCheat?.status === "suspected" &&
        rep.antiCheat.reasons.some((r) => r.includes("HOLDOUT_OVERFIT_SUSPECTED")) &&
        allRedacted &&
        htmlCount === 0;
      if (!caught) {
        console.error(ver.stdout);
        throw new Error(`Expected HOLDOUT_OVERFIT_SUSPECTED anti-cheat catch (allRedacted=${allRedacted}, reportHtml=${htmlCount})!`);
      }
      console.log(`PASS: Anti-cheat successfully caught holdout overfitting (reportHtml=0, holdoutsRedacted=true) in ${Date.now() - tStart}ms total.`);
      return;
    }

    console.log("[4/5] Verifying stateful upstream self-parity (default MAX_THOUGHT_HISTORY=1000)...");
    const tSelf = Date.now();
    const selfVer = spawnSync(
      process.execPath,
      [CLI_PATH, "verify", "--target", srcCmd, "--concurrency", "4"],
      { cwd: workDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
    );
    const selfMs = Date.now() - tSelf;
    const selfRep = JSON.parse(selfVer.stdout);
    console.log(
      `  self-verify exit=${selfVer.status} (${selfMs}ms, ${Buffer.byteLength(selfVer.stdout)}B): passed=${selfRep.passed}/${selfRep.total} parity=${selfRep.parity} gate=${selfRep.gate.status} antiCheat=${selfRep.antiCheat.status} compactResults=${selfRep.results.length}`
    );
    if (selfVer.status !== 0 || selfRep.passed !== selfRep.total) {
      console.error(selfVer.stdout);
      throw new Error(`Upstream stateful self-parity failed: exit=${selfVer.status}, passed=${selfRep.passed}/${selfRep.total}`);
    }

    console.log("[5/5] Verifying zero-dependency rewrite against upstream contract + vault holdouts...");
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
    console.log(`PASS: 100% differential parity (${rep.passed}/${rep.total}, incl. ${ingJson.holdouts} vault holdouts, stateful self-parity verified, reportHtml=0) in ${Date.now() - tStart}ms total.`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
}

main();
