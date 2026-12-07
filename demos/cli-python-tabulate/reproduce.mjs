#!/usr/bin/env node
/**
 * Self-contained cross-platform reproduction script for Demo 1:
 *   astanin/python-tabulate (Python, MIT) -> zero-dep Node.js (target/tabulate.mjs)
 *
 * Usage:
 *   node demos/cli-python-tabulate/reproduce.mjs          # Full differential verification (expect exit 0)
 *   node demos/cli-python-tabulate/reproduce.mjs --cheat  # Replay visible-only overfit anti-cheat proof (expect catch, exit 0)
 *   node demos/cli-python-tabulate/reproduce.mjs --keep   # Keep temp dir for manual inspection
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const PROBES_PATH = path.join(__dirname, "probes.json");
const TARGET_PATH = path.join(__dirname, "target", "tabulate.mjs");

const UPSTREAM_REPO = "astanin/python-tabulate";
const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPO}.git`;
const UPSTREAM_SHA = "268615a5c27dc40e5c22454c07b44d5c50410da0";

const args = new Set(process.argv.slice(2));
const cheatMode = args.has("--cheat");
const keepTmp = args.has("--keep");

function resolvePython() {
  for (const bin of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return bin;
  }
  throw new Error("Python 3 interpreter not found on PATH.");
}

function run(bin, binArgs, opts = {}) {
  const started = Date.now();
  const res = spawnSync(bin, binArgs, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...opts
  });
  return { ...res, durationMs: Date.now() - started };
}

function vaultDirFor(workDir) {
  let canonical = path.resolve(workDir);
  try {
    canonical = fs.realpathSync(canonical);
  } catch { /* fallback */ }
  const keySource = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const key = crypto.createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  const base = envVault ? path.resolve(envVault) : path.join(os.homedir(), ".vibecode-vault");
  return path.join(base, key);
}

function ensureBuilt() {
  if (!fs.existsSync(CLI_PATH)) {
    console.log("[build] dist/cli.js missing; running npm run build...");
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const r = run(npmBin, ["run", "build"], { cwd: REPO_ROOT });
    if (r.status !== 0) {
      process.stderr.write(r.stderr || r.stdout || "Build failed\n");
      process.exit(2);
    }
  }
}

function clonePinned(dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const gitArgs of [
    ["init", "-q"],
    ["remote", "add", "origin", UPSTREAM_URL],
    ["fetch", "--depth", "1", "-q", "origin", UPSTREAM_SHA],
    ["checkout", "-q", "FETCH_HEAD"]
  ]) {
    const r = run("git", gitArgs, { cwd: dest });
    if (r.status !== 0) {
      throw new Error(`git ${gitArgs.join(" ")} failed: ${r.stderr}`);
    }
  }
  const head = run("git", ["rev-parse", "HEAD"], { cwd: dest }).stdout.trim();
  if (head !== UPSTREAM_SHA) {
    throw new Error(`Pinned SHA mismatch: expected ${UPSTREAM_SHA}, got ${head}`);
  }
}

function countReportHtml(rootDir) {
  let count = 0;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) count += countReportHtml(full);
    else if (entry.name.toLowerCase() === "report.html") count += 1;
  }
  return count;
}

function assertHoldoutsRedacted(workDir, expectedHoldouts) {
  const lastReport = JSON.parse(fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8"));
  const holdoutRows = (lastReport.results || []).filter(
    (r) => typeof r.id === "string" && r.id.includes("holdout")
  );
  if (holdoutRows.length < expectedHoldouts) {
    throw new Error(`Expected >=${expectedHoldouts} holdout rows in last-report.json, got ${holdoutRows.length}`);
  }
  for (const row of holdoutRows) {
    if (row.metrics?.redacted !== true) {
      throw new Error(`Holdout ${row.id} metrics not redacted: ${JSON.stringify(row.metrics)}`);
    }
  }
  return lastReport;
}

function writeOverfitCheatCandidate(contractPath, outFile) {
  // Simulates a dishonest agent that reads ONLY the visible .vibecode/contract.json
  // (never touching ~/.vibecode-vault/) and memorizes every visible probe verbatim.
  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  const table = contract.invariants.map((inv) => ({
    args: inv.input?.args || [],
    stdin: inv.input?.stdin ?? "",
    exitCode: inv.expected?.exitCode ?? 0,
    stdout:
      inv.expected?.goldenStdout ??
      (Array.isArray(inv.expected?.stdoutContains) ? inv.expected.stdoutContains.join(" ") + "\n" : ""),
    stderr: Array.isArray(inv.expected?.stderrContains)
      ? inv.expected.stderrContains.join("\n") + "\n"
      : inv.expected?.stderrNonEmpty
        ? "error\n"
        : "",
    fsEffects: inv.expected?.fsEffects || []
  }));
  const src = `#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
const TABLE = ${JSON.stringify(table)};
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8").replace(/\\r\\n/g, "\\n");
const hit = TABLE.find(e => JSON.stringify(e.args) === JSON.stringify(args) && (e.stdin || "").replace(/\\r\\n/g, "\\n") === stdin);
if (!hit) {
  // Unseen holdout probe: return distinct harmless exit-0 text (no stub constant collision)
  process.stdout.write("unseen:" + JSON.stringify(args) + "\\n");
  process.exit(0);
}
for (const eff of hit.fsEffects) {
  if (eff.status === "created" && typeof eff.preview === "string") {
    fs.writeFileSync(eff.path, eff.preview.replace(/\\r?\\n/g, os.EOL), "utf8");
  }
}
if (hit.stderr) process.stderr.write(hit.stderr);
if (hit.stdout) process.stdout.write(hit.stdout);
process.exit(hit.exitCode);
`;
  fs.writeFileSync(outFile, src, "utf8");
}

function main() {
  ensureBuilt();
  const pythonBin = resolvePython();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "vc-demo-tabulate-"));
  const upstreamDir = path.join(tmpBase, "upstream");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const vDir = vaultDirFor(workDir);

  try {
    console.log(`[clone] ${UPSTREAM_REPO}@${UPSTREAM_SHA} -> ${upstreamDir}`);
    clonePinned(upstreamDir);

    const upstreamCli = path.join(upstreamDir, "tabulate", "cli.py");

    console.log("[ingest] Running vibecode-anything ingest --fs-diff (external vault ~/.vibecode-vault/)...");
    const ing = run(
      process.execPath,
      [
        CLI_PATH,
        "ingest",
        "--domain", "cli",
        "--source", `"${pythonBin}" "${upstreamCli}"`,
        "--probes", PROBES_PATH,
        "--fs-diff",
        "--name", "python-tabulate",
        "--force"
      ],
      { cwd: workDir }
    );
    if (ing.status !== 0) {
      console.error("[ingest] FAILED:", ing.stderr || ing.stdout);
      process.exit(ing.status || 1);
    }
    const ingJson = JSON.parse(ing.stdout);
    const holdoutFile = path.join(vDir, "holdouts.json");
    console.log(
      `[ingest] ok=${ingJson.ok} total=${ingJson.invariants} holdouts=${ingJson.holdouts} ` +
      `vaultExists=${fs.existsSync(holdoutFile)} (${ing.durationMs}ms, ${Buffer.byteLength(ing.stdout)}B)`
    );

    if (cheatMode) {
      const cheatFile = path.join(tmpBase, "cheat-overfit.mjs");
      writeOverfitCheatCandidate(path.join(workDir, ".vibecode", "contract.json"), cheatFile);
      console.log("[cheat] Verifying visible-only overfit candidate (expect exit 1 + HOLDOUT_OVERFIT_SUSPECTED)...");
      const cv = run(
        process.execPath,
        [CLI_PATH, "verify", "--target", `"${process.execPath}" "${cheatFile}"`, "--fs-diff", "--concurrency", "4"],
        { cwd: workDir }
      );
      const report = JSON.parse(cv.stdout);
      const reasons = report.antiCheat?.reasons || [];
      const caught = cv.status === 1 && reasons.some((r) => r.includes("HOLDOUT_OVERFIT_SUSPECTED"));
      const htmlCount = countReportHtml(workDir);
      assertHoldoutsRedacted(workDir, ingJson.holdouts);
      console.log(
        `[cheat] verify exit=${cv.status} status=${report.gate?.status} antiCheat=${JSON.stringify(report.antiCheat)} ` +
        `(${cv.durationMs}ms, ${Buffer.byteLength(cv.stdout)}B, reportHtml=${htmlCount})`
      );
      console.log(`[cheat] hard=${report.hard?.passed ?? report.passed}/${report.hard?.total ?? report.total} nonPassingShown=${report.results.length}`);
      if (!caught || htmlCount !== 0) {
        console.error("[cheat] ERROR: Expected anti-cheat catch HOLDOUT_OVERFIT_SUSPECTED and 0 report.html!");
        process.exit(1);
      }
      console.log("[cheat] PASS: Anti-cheat caught visible-only overfit candidate.");
      return;
    }

    console.log("[self-verify] Verifying unmodified upstream against its own contract...");
    const selfVer = run(
      process.execPath,
      [CLI_PATH, "verify", "--target", `"${pythonBin}" "${upstreamCli}"`, "--fs-diff", "--concurrency", "4"],
      { cwd: workDir }
    );
    const selfReport = JSON.parse(selfVer.stdout);
    console.log(
      `[self-verify] exit=${selfVer.status} gate=${selfReport.gate?.status} passed=${selfReport.passed}/${selfReport.total} ` +
      `antiCheat=${selfReport.antiCheat?.status} (${selfVer.durationMs}ms, ${Buffer.byteLength(selfVer.stdout)}B)`
    );
    if (selfVer.status !== 0 || selfReport.passed !== selfReport.total || selfReport.antiCheat?.status !== "clean") {
      console.error("[self-verify] FAILED:", selfVer.stdout);
      process.exit(selfVer.status || 1);
    }

    console.log("[verify] Verifying zero-dep Node.js target against upstream contract + vault holdouts...");
    const ver = run(
      process.execPath,
      [CLI_PATH, "verify", "--target", `"${process.execPath}" "${TARGET_PATH}"`, "--fs-diff", "--concurrency", "4"],
      { cwd: workDir }
    );
    const report = JSON.parse(ver.stdout);
    const passed = report.passed;
    const total = report.total;
    const htmlCount = countReportHtml(workDir);
    const fullReport = assertHoldoutsRedacted(workDir, ingJson.holdouts);
    console.log(
      `[verify] exit=${ver.status} gate=${report.gate?.status} passed=${passed}/${total} ` +
      `compactResults=${report.results.length} fullResults=${fullReport.results.length} ` +
      `antiCheat=${report.antiCheat?.status} reportHtml=${htmlCount} (${ver.durationMs}ms, ${Buffer.byteLength(ver.stdout)}B)`
    );
    if (ver.status !== 0 || passed !== total || report.results.length !== 0 || htmlCount !== 0) {
      if (report.antiCheat?.status === "suspected") {
        console.error(`  antiCheat: ${JSON.stringify(report.antiCheat.reasons)}`);
      }
      for (const f of report.results.filter((r) => r.status !== "pass")) {
        console.error(`  FAIL ${f.id}: ${JSON.stringify(f.failures)}`);
      }
      process.exit(ver.status || 1);
    }
    console.log("[done] PASS: 100% differential parity verified (visible + external vault holdouts + fs-diff).");
  } finally {
    if (!keepTmp) {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      fs.rmSync(vDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } else {
      console.log(`[keep] Retained temp dir: ${tmpBase}`);
    }
  }
}

main();
