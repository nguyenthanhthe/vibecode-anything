#!/usr/bin/env node
/**
 * Self-contained cross-platform reproduction script for Demo 3:
 *   sharkdp/hexyl (Rust, MIT/Apache-2.0) -> zero-dep Node.js (target/hexyl.mjs)
 *
 * Usage:
 *   node demos/cli-hexyl/reproduce.mjs          # Lock + verify differential parity (expect exit 0)
 *   node demos/cli-hexyl/reproduce.mjs --cheat  # Replay contract-tamper detection via lock --check (expect catch, exit 0)
 *   node demos/cli-hexyl/reproduce.mjs --keep   # Keep temp dir for manual inspection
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
const TARGET_PATH = path.join(__dirname, "target", "hexyl.mjs");

const UPSTREAM_REPO = "sharkdp/hexyl";
const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPO}.git`;
const UPSTREAM_SHA = "6ecc29b9c8c84d08a7e860f7f69c22b113b480ea";

const args = new Set(process.argv.slice(2));
const cheatMode = args.has("--cheat");
const keepTmp = args.has("--keep");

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

function buildHexyl(upstreamDir) {
  const manifest = path.join(upstreamDir, "Cargo.toml");
  const candidates = process.platform === "win32"
    ? [
        ["+stable-x86_64-pc-windows-gnullvm", "build", "--manifest-path", manifest, "--quiet"],
        ["+stable-x86_64-pc-windows-gnu", "build", "--manifest-path", manifest, "--quiet"],
        ["build", "--manifest-path", manifest, "--quiet"]
      ]
    : [["build", "--manifest-path", manifest, "--quiet"]];

  let lastErr = "";
  for (const cargoArgs of candidates) {
    const r = run("cargo", cargoArgs, { cwd: upstreamDir });
    if (r.status === 0) {
      const exeName = process.platform === "win32" ? "hexyl.exe" : "hexyl";
      const binPath = path.join(upstreamDir, "target", "debug", exeName);
      if (!fs.existsSync(binPath)) {
        throw new Error(`cargo succeeded but ${binPath} not found`);
      }
      const tc = cargoArgs[0].startsWith("+") ? cargoArgs[0] : "default";
      console.log(`[cargo] Built hexyl (${tc}) in ${r.durationMs}ms`);
      return binPath;
    }
    lastErr = r.stderr || r.stdout || `exit ${r.status}`;
  }
  throw new Error(`Failed to build sharkdp/hexyl with cargo:\n${lastErr}`);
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
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "vc-demo-hexyl-"));
  const upstreamDir = path.join(tmpBase, "upstream");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const vDir = vaultDirFor(workDir);

  try {
    console.log(`[clone] ${UPSTREAM_REPO}@${UPSTREAM_SHA} -> ${upstreamDir}`);
    clonePinned(upstreamDir);
    const hexylBin = buildHexyl(upstreamDir);

    console.log("[lock] Running vibecode-anything lock (snapshots contract + baseline self-verify + lock.json + ~/.vibecode-vault/ holdouts)...");
    const lockArgs = [
      CLI_PATH,
      "lock",
      "--domain", "cli",
      "--source", `"${hexylBin}"`,
      "--probes", PROBES_PATH,
      "--name", "hexyl",
      "--force"
    ];
    if (cheatMode) lockArgs.push("--no-verify");
    const lockRes = run(process.execPath, lockArgs, { cwd: workDir });
    if (lockRes.status !== 0) {
      console.error("[lock] FAILED:", lockRes.stderr || lockRes.stdout);
      process.exit(lockRes.status || 1);
    }
    const lockJson = JSON.parse(lockRes.stdout);
    const holdoutFile = path.join(vDir, "holdouts.json");
    const baselineInfo = lockJson.baselineSummary
      ? ` baseline=${lockJson.baselineSummary.passed}/${lockJson.baselineSummary.total}(${lockJson.baselineSummary.gate?.status})`
      : "";
    console.log(
      `[lock] ok=${lockJson.ok} visible=${lockJson.manifest?.visibleInvariants} ` +
      `holdouts=${lockJson.manifest?.holdoutInvariants}${baselineInfo} warnings=${lockJson.warnings?.length ?? 0} ` +
      `sha256=${lockJson.manifest?.contractSha256?.slice(0, 12)}... ` +
      `vaultExists=${fs.existsSync(holdoutFile)} (${lockRes.durationMs}ms, ${Buffer.byteLength(lockRes.stdout)}B)`
    );
    if (!cheatMode && (lockJson.baselineReport !== undefined || !lockJson.baselineSummary || lockJson.baselineSummary.passed !== lockJson.baselineSummary.total)) {
      console.error("[lock] ERROR: Expected compact baselineSummary with 100% upstream self-verification!");
      process.exit(1);
    }

    if (cheatMode) {
      // Simulate a dishonest agent weakening a hard invariant in .vibecode/contract.json
      const contractPath = path.join(workDir, ".vibecode", "contract.json");
      const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
      const victim = contract.invariants.find((inv) => inv.expected?.goldenStdout);
      delete victim.expected.goldenStdout;
      fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), "utf8");

      console.log(`[cheat] Tampered with ${victim.id} (removed goldenStdout). Running vibecode-anything lock --check...`);
      const checkRes = run(process.execPath, [CLI_PATH, "lock", "--check"], { cwd: workDir });
      const checkJson = JSON.parse(checkRes.stdout);
      const htmlCount = countReportHtml(workDir);
      console.log(
        `[cheat] lock --check exit=${checkRes.status} valid=${checkJson.valid} ` +
        `contractTampered=${checkJson.contractTampered} issues=${JSON.stringify(checkJson.issues)} ` +
        `(${checkRes.durationMs}ms, ${Buffer.byteLength(checkRes.stdout)}B, reportHtml=${htmlCount})`
      );
      if (checkRes.status !== 1 || checkJson.contractTampered !== true || htmlCount !== 0) {
        console.error("[cheat] ERROR: Expected contract tamper catch (exit 1, contractTampered=true) and 0 report.html!");
        process.exit(1);
      }
      console.log("[cheat] PASS: lock --check caught contract tampering via SHA-256 mismatch.");
      return;
    }

    console.log("[lock --check] Confirming locked contract integrity...");
    const cleanCheck = run(process.execPath, [CLI_PATH, "lock", "--check"], { cwd: workDir });
    if (cleanCheck.status !== 0) {
      console.error("[lock --check] FAILED:", cleanCheck.stdout || cleanCheck.stderr);
      process.exit(cleanCheck.status || 1);
    }

    console.log("[verify] Verifying zero-dep Node.js target against Rust hexyl contract + vault holdouts...");
    const ver = run(
      process.execPath,
      [CLI_PATH, "verify", "--target", `"${process.execPath}" "${TARGET_PATH}"`, "--concurrency", "4"],
      { cwd: workDir }
    );
    const report = JSON.parse(ver.stdout);
    const passed = report.passed;
    const total = report.total;
    const htmlCount = countReportHtml(workDir);
    const fullReport = assertHoldoutsRedacted(workDir, lockJson.manifest?.holdoutInvariants ?? 0);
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
    console.log("[done] PASS: 100% differential parity verified (visible + external vault holdouts + lock intact).");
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
