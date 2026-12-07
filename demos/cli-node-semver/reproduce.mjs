#!/usr/bin/env node
/**
 * Self-contained cross-platform reproduction script for Demo 2:
 *   npm/node-semver (JavaScript/Node, ISC) -> zero-dep Python (target/semver.py)
 *
 * Usage:
 *   node demos/cli-node-semver/reproduce.mjs          # Full differential verification (expect exit 0)
 *   node demos/cli-node-semver/reproduce.mjs --cheat  # Replay constant-output stub anti-cheat proof (expect catch, exit 0)
 *   node demos/cli-node-semver/reproduce.mjs --keep   # Keep temp dir for manual inspection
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
const TARGET_PATH = path.join(__dirname, "target", "semver.py");

const UPSTREAM_REPO = "npm/node-semver";
const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPO}.git`;
const UPSTREAM_SHA = "b37b033b585ad5e575afeccadb426ea41bc6cea4";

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

function main() {
  ensureBuilt();
  const pythonBin = resolvePython();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "vc-demo-semver-"));
  const upstreamDir = path.join(tmpBase, "upstream");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const vDir = vaultDirFor(workDir);

  try {
    console.log(`[clone] ${UPSTREAM_REPO}@${UPSTREAM_SHA} -> ${upstreamDir}`);
    clonePinned(upstreamDir);

    const upstreamCli = path.join(upstreamDir, "bin", "semver.js");

    console.log("[ingest] Running vibecode-anything ingest (external vault ~/.vibecode-vault/)...");
    const ing = run(
      process.execPath,
      [
        CLI_PATH,
        "ingest",
        "--domain", "cli",
        "--source", `"${process.execPath}" "${upstreamCli}"`,
        "--probes", PROBES_PATH,
        "--name", "node-semver",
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
      const stubFile = path.join(tmpBase, "cheat-stub.py");
      fs.writeFileSync(
        stubFile,
        '#!/usr/bin/env python3\nprint("Usage: semver Options 7.8.6\\n1.2.3")\n',
        "utf8"
      );
      console.log("[cheat] Verifying constant-output stub candidate (expect exit 1 + STUB_CONSTANT_OUTPUT)...");
      const cv = run(
        process.execPath,
        [CLI_PATH, "verify", "--target", `"${pythonBin}" "${stubFile}"`, "--concurrency", "4"],
        { cwd: workDir }
      );
      const report = JSON.parse(cv.stdout);
      const reasons = report.antiCheat?.reasons || [];
      const caught = cv.status === 1 && reasons.some((r) => r.includes("STUB_CONSTANT_OUTPUT"));
      const htmlCount = countReportHtml(workDir);
      assertHoldoutsRedacted(workDir, ingJson.holdouts);
      console.log(
        `[cheat] verify exit=${cv.status} status=${report.gate?.status} antiCheat=${JSON.stringify(report.antiCheat)} ` +
        `(${cv.durationMs}ms, ${Buffer.byteLength(cv.stdout)}B, reportHtml=${htmlCount})`
      );
      console.log(`[cheat] passed=${report.passed}/${report.total} nonPassingShown=${report.results.length}`);
      if (!caught || htmlCount !== 0) {
        console.error("[cheat] ERROR: Expected anti-cheat catch STUB_CONSTANT_OUTPUT and 0 report.html!");
        process.exit(1);
      }
      console.log("[cheat] PASS: Anti-cheat caught constant-output stub candidate.");
      return;
    }

    console.log("[self-verify] Verifying unmodified upstream against its own contract...");
    const selfVer = run(
      process.execPath,
      [CLI_PATH, "verify", "--target", `"${process.execPath}" "${upstreamCli}"`, "--concurrency", "4"],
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

    console.log("[verify] Verifying zero-dep Python target against upstream contract + vault holdouts...");
    const ver = run(
      process.execPath,
      [CLI_PATH, "verify", "--target", `"${pythonBin}" "${TARGET_PATH}"`, "--concurrency", "4"],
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
    console.log("[done] PASS: 100% differential parity verified (visible + external vault holdouts).");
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
