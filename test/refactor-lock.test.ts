import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VibecodeError } from "../dist/core/errors.js";
import {
  CONTRACT_FILE,
  SPEC_FILE,
  readContract,
  readHoldouts,
  resolveHoldoutVaultPath
} from "../dist/core/store.js";
import { verifyContract } from "../dist/oracles/index.js";
import {
  LOCK_FILE,
  autoInferLockTarget,
  checkLockStatus,
  computeFileSha256,
  computeWorkspaceFingerprint,
  formatPrettyLock,
  formatPrettyLockCheck,
  lockProject,
  readLockManifest,
  redactLockValue,
  resolveLockPath
} from "../dist/discovery/lock.js";
import type { HttpResponseObservation } from "../dist/core/types.js";

const ANSI_RE = /\x1b\[[0-9;]*m/;

async function withTempWorkspace<T>(
  prefix: string,
  fn: (ctx: { cwd: string; vaultDir: string }) => T | Promise<T>
): Promise<T> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-lock-vault-"));
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn({ cwd, vaultDir });
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    fs.rmSync(vaultDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

function writeSampleCli(cwd: string, variant: "good" | "buggy" | "refactored" = "good"): string {
  fs.mkdirSync(path.join(cwd, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, "package.json"),
    JSON.stringify(
      {
        name: "calc-cli",
        version: "1.2.3",
        type: "module",
        bin: { calc: "./bin/calc.mjs" }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const addBody =
    variant === "buggy"
      ? "const sum = Number(args[1]) + Number(args[2]) + 1;"
      : variant === "refactored"
        ? "const nums = [args[1], args[2]].map((n) => Number(n));\n  const sum = nums.reduce((acc, n) => acc + n, 0);"
        : "const sum = Number(args[1]) + Number(args[2]);";

  const cliSource = `#!/usr/bin/env node
const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
  console.log([
    "Usage: calc <command> [options]",
    "",
    "Commands:",
    "  add       Add two numbers",
    "  format    Format a number with --precision <digits>",
    "",
    "Options:",
    "  --precision <digits>  Number of decimal places",
    "  --version             Show version",
    "  --help                Show help"
  ].join("\\n"));
  process.exit(0);
}

if (args[0] === "--version") {
  console.log("calc 1.2.3");
  process.exit(0);
}

if (args[0] === "add") {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: calc add <a> <b>");
    process.exit(0);
  }
  ${addBody}
  console.log(JSON.stringify({ op: "add", result: sum }));
  process.exit(0);
}

if (args[0] === "format") {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: calc format --precision <digits> <value>");
    process.exit(0);
  }
  const idx = args.indexOf("--precision");
  if (idx >= 0) {
    const rawPrec = args[idx + 1];
    if (!rawPrec || !/^\\d+$/.test(rawPrec)) {
      console.error("Error: --precision requires a numeric value");
      process.exit(2);
    }
    const val = Number(args[idx + 2] ?? "0");
    console.log(JSON.stringify({ formatted: val.toFixed(Number(rawPrec)) }));
    process.exit(0);
  }
  console.log(JSON.stringify({ formatted: String(Number(args[1] ?? "0")) }));
  process.exit(0);
}

console.error("Unknown command or option: " + args[0]);
process.exit(2);
`;

  const cliPath = path.join(cwd, "bin", "calc.mjs");
  fs.writeFileSync(cliPath, cliSource, "utf8");
  return cliPath;
}

test("CLI refactor safety workflow: lock -> mutate catches regression -> clean refactor passes", async () => {
  await withTempWorkspace("vibecode-lock-cli-", async ({ cwd, vaultDir }) => {
    writeSampleCli(cwd, "good");

    const locked = await lockProject({
      cwd,
      probes: ["add 2 3", "format --precision 2 3.14159"],
      strict: true
    });

    assert.equal(locked.ok, true);
    assert.equal(locked.manifest.schemaVersion, "1.0.0");
    assert.equal(locked.manifest.name, "calc-cli");
    assert.equal(locked.manifest.domain, "cli");
    assert.equal(locked.manifest.source, "node bin/calc.mjs");
    assert.equal(locked.manifest.target, "node bin/calc.mjs");
    assert.equal(locked.manifest.baselineVerified, true);
    assert.equal(locked.manifest.baselineGate, "pass");
    assert.equal(locked.manifest.baselineHardParity, 1);
    assert.ok(locked.manifest.visibleInvariants >= 4, "expected visible CLI invariants");
    assert.ok(locked.manifest.holdoutInvariants >= 1, "expected external vault holdout invariants");
    assert.match(locked.manifest.verifyCommand, /vibecode-anything verify --target "node bin\/calc\.mjs" --strict/);
    assert.ok(locked.manifest.fingerprintedFiles.includes("package.json"));
    assert.ok(locked.manifest.fingerprintedFiles.includes("bin/calc.mjs"));

    // Verify artifacts exist and vault holdouts live strictly outside the workspace
    assert.equal(fs.existsSync(locked.contractPath), true);
    assert.equal(Boolean(locked.lockPath) && fs.existsSync(locked.lockPath!), true);
    assert.equal(Boolean(locked.specPath && fs.existsSync(locked.specPath)), true);
    const vaultFile = resolveHoldoutVaultPath(cwd);
    assert.equal(fs.existsSync(vaultFile), true);
    assert.ok(vaultFile.startsWith(path.resolve(vaultDir)));
    assert.equal(readHoldouts(cwd).length, locked.manifest.holdoutInvariants);

    const visibleContract = readContract(cwd);
    assert.equal(visibleContract.invariants.some((inv) => inv.holdout === true), false);

    // Lock manifest round-trip & clean check status
    const reloaded = readLockManifest(cwd);
    assert.deepEqual(reloaded, locked.manifest);
    const initialCheck = checkLockStatus(cwd);
    assert.equal(initialCheck.exists, true);
    assert.equal(initialCheck.valid, true);
    assert.equal(initialCheck.contractTampered, false);
    assert.equal(initialCheck.sourceChanged, false);
    assert.deepEqual(initialCheck.issues, []);

    // Introduce subtle behavioral regression in CLI
    writeSampleCli(cwd, "buggy");
    const driftCheck = checkLockStatus(cwd);
    assert.equal(driftCheck.valid, true);
    assert.equal(driftCheck.contractTampered, false);
    assert.equal(driftCheck.sourceChanged, true);

    const brokenReport = await verifyContract(readContract(cwd), {
      target: locked.manifest.target!,
      cwd,
      strict: true
    });
    assert.equal(brokenReport.gate.status, "fail");
    assert.equal(brokenReport.gate.passed, false);

    // Refactor implementation cleanly while fixing the regression
    writeSampleCli(cwd, "refactored");
    const refactoredCheck = checkLockStatus(cwd);
    assert.equal(refactoredCheck.valid, true);
    assert.equal(refactoredCheck.contractTampered, false);
    assert.equal(refactoredCheck.sourceChanged, true);

    const fixedReport = await verifyContract(readContract(cwd), {
      target: locked.manifest.target!,
      cwd,
      strict: true
    });
    assert.equal(fixedReport.gate.status, "pass");
    assert.equal(fixedReport.gate.passed, true);
    assert.equal(fixedReport.hard.parity, 1);
  });
});

test("Repo exports refactor lock workflow: lock -> drop export catches breaking API regression -> restore passes", async () => {
  await withTempWorkspace("vibecode-lock-repo-", async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify(
        {
          name: "math-lib",
          version: "1.0.0",
          type: "module",
          main: "./src/index.mjs"
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    const entryPath = path.join(cwd, "src", "index.mjs");
    fs.writeFileSync(
      entryPath,
      [
        "export function add(a, b) { return a + b; }",
        "export function multiply(a, b) { return a * b; }",
        "export const LIBRARY_VERSION = '1.0.0';"
      ].join("\n") + "\n",
      "utf8"
    );

    const locked = await lockProject({ cwd });
    assert.equal(locked.ok, true);
    assert.equal(locked.manifest.domain, "repo");
    assert.equal(locked.manifest.target, ".");
    assert.equal(locked.manifest.baselineVerified, true);
    assert.equal(locked.manifest.baselineGate, "pass");
    assert.equal(locked.manifest.baselineHardParity, 1);
    assert.ok(locked.manifest.fingerprintedFiles.includes("src/index.mjs"));
    assert.match(locked.manifest.verifyCommand, /vibecode-anything verify --target "\."/);

    // Breaking refactor: rename `multiply` to `mul`
    fs.writeFileSync(
      entryPath,
      [
        "export function add(a, b) { return a + b; }",
        "export function mul(a, b) { return a * b; }",
        "export const LIBRARY_VERSION = '1.0.0';"
      ].join("\n") + "\n",
      "utf8"
    );

    const afterEdit = checkLockStatus(cwd);
    assert.equal(afterEdit.valid, true);
    assert.equal(afterEdit.contractTampered, false);
    assert.equal(afterEdit.sourceChanged, true);

    const failReport = await verifyContract(readContract(cwd), { target: ".", cwd });
    assert.equal(failReport.gate.status, "fail");
    assert.equal(failReport.gate.passed, false);

    // Restore exported symbol
    fs.writeFileSync(
      entryPath,
      [
        "export function add(a, b) { return a + b; }",
        "export function multiply(a, b) { return a * b; }",
        "export const LIBRARY_VERSION = '1.0.0';"
      ].join("\n") + "\n",
      "utf8"
    );

    const passReport = await verifyContract(readContract(cwd), { target: ".", cwd });
    assert.equal(passReport.gate.status, "pass");
    assert.equal(passReport.gate.passed, true);
  });
});

test("Contract tamper detection flags modified or deleted .vibecode/contract.json", async () => {
  await withTempWorkspace("vibecode-lock-tamper-", async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, "src", "index.ts"),
      "export function greet(name: string): string { return `hi ${name}`; }\n",
      "utf8"
    );

    const locked = await lockProject({ cwd, name: "greeter-lib" });
    assert.equal(locked.ok, true);
    assert.equal(computeFileSha256(locked.contractPath), locked.manifest.contractSha256);

    const clean = checkLockStatus(cwd);
    assert.equal(clean.valid, true);
    assert.equal(clean.contractTampered, false);

    // Tamper with .vibecode/contract.json by weakening an invariant
    const rawContract = JSON.parse(fs.readFileSync(locked.contractPath, "utf8")) as Record<string, unknown>;
    rawContract.invariants = [];
    fs.writeFileSync(locked.contractPath, JSON.stringify(rawContract, null, 2) + "\n", "utf8");

    const tampered = checkLockStatus(cwd);
    assert.equal(tampered.exists, true);
    assert.equal(tampered.contractTampered, true);
    assert.equal(tampered.valid, false);
    assert.notEqual(tampered.currentContractSha256, tampered.lockedContractSha256);
    assert.ok(tampered.issues.some((issue) => /tamper|SHA-256/i.test(issue)));

    // Delete .vibecode/contract.json completely
    fs.rmSync(locked.contractPath, { force: true });
    const missingContract = checkLockStatus(cwd);
    assert.equal(missingContract.exists, true);
    assert.equal(missingContract.contractTampered, true);
    assert.equal(missingContract.valid, false);
    assert.ok(missingContract.issues.some((issue) => /missing/i.test(issue)));
  });
});

test("Source drift detection reports sourceChanged=true while keeping contractTampered=false and valid=true", async () => {
  await withTempWorkspace("vibecode-lock-drift-", async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    const entry = path.join(cwd, "src", "index.ts");
    fs.writeFileSync(entry, "export const answer = 42;\n", "utf8");

    const locked = await lockProject({ cwd });
    assert.equal(locked.ok, true);

    const before = checkLockStatus(cwd);
    assert.equal(before.valid, true);
    assert.equal(before.contractTampered, false);
    assert.equal(before.sourceChanged, false);
    assert.equal(before.currentSourceFingerprint, before.lockedSourceFingerprint);

    // Edit source file without touching .vibecode/contract.json
    fs.writeFileSync(entry, "export const answer = 40 + 2; // refactored\n", "utf8");

    const after = checkLockStatus(cwd);
    assert.equal(after.exists, true);
    assert.equal(after.valid, true);
    assert.equal(after.contractTampered, false);
    assert.equal(after.sourceChanged, true);
    assert.notEqual(after.currentSourceFingerprint, after.lockedSourceFingerprint);
    assert.deepEqual(after.issues, []);
  });
});

test("Secret redaction strips credentials, query tokens, auth headers, and vault paths from lock.json and verifyCommand", async () => {
  // Direct unit checks on redactLockValue
  const redactedUrl = redactLockValue("https://user:pass@localhost:9999/?api_key=sekret&token=t1&key=k1&apikey=ak2&secret=s1&password=p1&auth=a1&access_token=at1&page=3");
  assert.doesNotMatch(redactedUrl, /user:pass|sekret|\bt1\b|\bk1\b|ak2|\bs1\b|\bp1\b|\ba1\b|at1/);
  assert.match(redactedUrl, /page=3/);
  assert.match(redactedUrl, /\[REDACTED\]/);

  const redactedAuth = redactLockValue("Authorization: Bearer super-secret-token");
  assert.doesNotMatch(redactedAuth, /super-secret-token/);
  assert.match(redactedAuth, /\[REDACTED\]/);

  const redactedBasic = redactLockValue("Basic dXNlcjpwYXNz");
  assert.doesNotMatch(redactedBasic, /dXNlcjpwYXNz/);
  assert.match(redactedBasic, /\[REDACTED\]/);

  const redactedVaultWin = redactLockValue("C:\\Users\\Admin\\.vibecode-vault\\deadbeef12345678\\holdouts.json");
  assert.doesNotMatch(redactedVaultWin, /\.vibecode-vault|holdouts\.json/i);
  assert.equal(redactedVaultWin, "[REDACTED_VAULT]");

  const redactedVaultPosix = redactLockValue("/home/dev/.vibecode-vault/abc123/holdouts.json");
  assert.doesNotMatch(redactedVaultPosix, /\.vibecode-vault|holdouts\.json/i);
  assert.equal(redactedVaultPosix, "[REDACTED_VAULT]");

  // End-to-end lockProject redaction proof
  await withTempWorkspace("vibecode-lock-secrets-", async ({ cwd, vaultDir }) => {
    const mockHttp = async (): Promise<HttpResponseObservation> => ({
      status: 200,
      headers: { "content-type": "application/json" },
      text: '{"status":"ok"}',
      json: { status: "ok" }
    });

    const locked = await lockProject(
      {
        cwd,
        domain: "api",
        source: "https://user:pass@localhost:9999/?api_key=sekret",
        headers: {
          Authorization: "Bearer super-secret-token",
          "X-API-Key": "sk-live-very-secret"
        }
      },
      { fetchWithTimeout: mockHttp }
    );

    assert.equal(locked.ok, true);
    assert.equal(locked.manifest.baselineVerified, true);
    assert.equal(locked.manifest.baselineGate, "pass");

    const lockJsonRaw = fs.readFileSync(locked.lockPath!, "utf8");
    const prettyLock = formatPrettyLock(locked);
    const prettyCheck = formatPrettyLockCheck(checkLockStatus(cwd));
    const combinedVisible = [
      lockJsonRaw,
      locked.manifest.verifyCommand,
      locked.manifest.source,
      locked.manifest.target ?? "",
      ...locked.warnings,
      ...locked.nextSteps,
      prettyLock,
      prettyCheck
    ].join("\n");

    for (const forbidden of [
      "super-secret-token",
      "sk-live-very-secret",
      "user:pass",
      "sekret",
      ".vibecode-vault",
      vaultDir
    ]) {
      assert.equal(
        combinedVisible.includes(forbidden),
        false,
        `Forbidden secret or vault string leaked into lock artifacts: ${forbidden}`
      );
    }
  });
});

test("Overwrite guard refuses re-locking without force=true and allows overwrite with force=true", async () => {
  await withTempWorkspace("vibecode-lock-force-", async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "index.ts"), "export const version = 1;\n", "utf8");

    const first = await lockProject({ cwd, name: "first-lock" });
    assert.equal(first.ok, true);

    await assert.rejects(
      () => lockProject({ cwd, name: "second-lock" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Also refuses when only .vibecode/contract.json exists
    fs.rmSync(first.lockPath!, { force: true });
    await assert.rejects(
      () => lockProject({ cwd, name: "third-lock" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // Succeeds with force: true
    const forced = await lockProject({ cwd, name: "forced-lock", force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.manifest.name, "forced-lock");
    assert.equal(Boolean(forced.lockPath) && fs.existsSync(forced.lockPath!), true);
  });
});

test("Failed baseline verification returns ok=false and does not write .vibecode/lock.json", async () => {
  await withTempWorkspace("vibecode-lock-fail-baseline-", async ({ cwd }) => {
    fs.writeFileSync(
      path.join(cwd, "good.mjs"),
      'if (process.argv.includes("--help")) { console.log("Usage: good"); process.exit(0); }\nconsole.log("ok");\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(cwd, "broken.mjs"),
      'console.error("crash"); process.exit(1);\n',
      "utf8"
    );

    const res = await lockProject({
      cwd,
      source: "node good.mjs",
      target: "node broken.mjs"
    });

    assert.equal(res.ok, false);
    assert.equal(res.manifest.baselineVerified, false);
    assert.equal(res.manifest.baselineGate, "fail");
    assert.equal(res.baselineReport?.gate.status, "fail");
    assert.equal(Boolean(res.lockPath) && fs.existsSync(res.lockPath!), false);
    assert.ok(res.warnings.some((w) => /failed/i.test(w)));

    const prettyFailed = formatPrettyLock(res);
    assert.match(prettyFailed, /\[LOCK FAILED\]/);
  });
});

test("Offline spec-only lock, discoverHint, autoInferLockTarget, and workspace fingerprint safety guards", async () => {
  await withTempWorkspace("vibecode-lock-edge-", async ({ cwd }) => {
    // 1. Empty workspace throws TARGET_MISSING
    assert.throws(
      () => autoInferLockTarget(cwd, {}),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    // 2. discoverHint inference
    const fromHint = autoInferLockTarget(cwd, {
      discoverHint: {
        domain: "cli",
        source: "node tool.mjs",
        name: "hinted-tool"
      }
    });
    assert.equal(fromHint.domain, "cli");
    assert.equal(fromHint.source, "node tool.mjs");
    assert.equal(fromHint.target, "node tool.mjs");
    assert.equal(fromHint.name, "hinted-tool");

    // 3. HTTP target inference -> web vs api (with endpoints)
    const webInferred = autoInferLockTarget(cwd, { target: "http://localhost:3000" });
    assert.equal(webInferred.domain, "web");
    assert.equal(webInferred.source, "http://localhost:3000");

    const apiInferred = autoInferLockTarget(cwd, {
      target: "http://localhost:3000",
      endpoints: ["GET /health"]
    });
    assert.equal(apiInferred.domain, "api");

    // 4. Fingerprint skips .env*, secrets, huge files (>1 MB), enforces 25-file cap, and blocks escaping symlinks
    fs.writeFileSync(path.join(cwd, "package.json"), '{"name":"fp-test"}\n', "utf8");
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET_KEY=topsecret\n", "utf8");
    fs.writeFileSync(path.join(cwd, ".env.local"), "API_TOKEN=secret2\n", "utf8");
    fs.writeFileSync(path.join(cwd, "secrets.json"), '{"token":"abc"}\n', "utf8");
    fs.writeFileSync(path.join(cwd, "private.key"), "-----BEGIN KEY-----\n", "utf8");
    fs.writeFileSync(path.join(cwd, "huge.txt"), Buffer.alloc(1024 * 1024 + 64, 65));

    const extraFiles = [".env", ".env.local", "secrets.json", "private.key", "huge.txt"];
    for (let i = 0; i < 30; i++) {
      const name = `f${String(i).padStart(2, "0")}.js`;
      fs.writeFileSync(path.join(cwd, name), `export const v${i} = ${i};\n`, "utf8");
      extraFiles.push(name);
    }

    const outsideFile = path.join(os.tmpdir(), `vibecode-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, "outside-secret", "utf8");
    const escapeLink = path.join(cwd, "escape.txt");
    try {
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideFile, escapeLink, "file");
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may forbid file symlinks
      }
      if (symlinkCreated) extraFiles.push("escape.txt");

      const fp = computeWorkspaceFingerprint(cwd, extraFiles);
      assert.ok(fp.files.length <= 25, `expected <= 25 files, got ${fp.files.length}`);
      assert.ok(fp.files.includes("package.json"));
      assert.equal(fp.files.includes(".env"), false);
      assert.equal(fp.files.includes(".env.local"), false);
      assert.equal(fp.files.includes("secrets.json"), false);
      assert.equal(fp.files.includes("private.key"), false);
      assert.equal(fp.files.includes("huge.txt"), false);
      assert.equal(fp.files.includes("escape.txt"), false);
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }

    // 5. Offline OpenAPI YAML lock without target (even with remote servers URL) -> zero network probes, ok=true, baselineGate="unverified"
    const specFile = path.join(cwd, "openapi.yaml");
    fs.writeFileSync(
      specFile,
      [
        "openapi: 3.0.3",
        "info:",
        "  title: Demo API",
        "  version: 1.0.0",
        "servers:",
        "  - url: https://api.example.invalid",
        "paths:",
        "  /health:",
        "    get:",
        "      responses:",
        "        '200':",
        "          description: ok"
      ].join("\n") + "\n",
      "utf8"
    );

    let networkCalled = false;
    const specLock = await lockProject(
      {
        cwd,
        source: "openapi.yaml",
        noSpec: true
      },
      {
        fetchWithTimeout: async () => {
          networkCalled = true;
          throw new Error("should not attempt outbound network probe for offline spec lock");
        }
      }
    );
    assert.equal(networkCalled, false);
    assert.equal(specLock.ok, true);
    assert.equal(specLock.manifest.domain, "api");
    assert.equal(specLock.manifest.baselineVerified, false);
    assert.equal(specLock.manifest.baselineGate, "unverified");
    assert.equal(specLock.manifest.baselineHardParity, null);
    assert.equal(specLock.manifest.baselineSoftParity, null);
    assert.equal(specLock.specPath, undefined);
    assert.equal(Boolean(specLock.lockPath) && fs.existsSync(specLock.lockPath!), true);
    assert.ok(specLock.warnings.some((w) => /offline spec/i.test(w)));

    // 6. Explicit noVerify skips baseline self-verification
    const noVerifyLock = await lockProject({
      cwd,
      domain: "repo",
      source: ".",
      noVerify: true,
      force: true
    });
    assert.equal(noVerifyLock.ok, true);
    assert.equal(noVerifyLock.manifest.baselineVerified, false);
    assert.equal(noVerifyLock.manifest.baselineGate, "unverified");
    assert.equal(noVerifyLock.baselineReport, undefined);
    assert.ok(noVerifyLock.warnings.some((w) => /--no-verify/i.test(w)));
    assert.match(formatPrettyLock(noVerifyLock), /\[LOCKED \(UNVERIFIED\)\]/);
  });
});

test("formatPrettyLock and formatPrettyLockCheck render clean plain and ANSI output across all states", async () => {
  await withTempWorkspace("vibecode-lock-pretty-", async ({ cwd }) => {
    // Missing lock check
    const noLock = checkLockStatus(cwd);
    assert.equal(noLock.exists, false);
    assert.equal(noLock.valid, false);
    const noLockPlain = formatPrettyLockCheck(noLock);
    assert.equal(ANSI_RE.test(noLockPlain), false);
    assert.match(noLockPlain, /\[NO LOCK\]/);
    const noLockColor = formatPrettyLockCheck(noLock, { color: true });
    assert.equal(ANSI_RE.test(noLockColor), true);

    // Corrupt lock.json check
    const lockPath = resolveLockPath(cwd);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, "{invalid-json", "utf8");
    const corrupt = checkLockStatus(cwd);
    assert.equal(corrupt.exists, true);
    assert.equal(corrupt.valid, false);
    assert.match(formatPrettyLockCheck(corrupt), /\[INVALID\]/);
    fs.rmSync(lockPath, { force: true });

    // Valid lock + pretty output
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    const entry = path.join(cwd, "src", "index.ts");
    fs.writeFileSync(entry, "export function ping(): string { return 'pong'; }\n", "utf8");

    const locked = await lockProject({ cwd, name: "ping-pkg" });
    const plainLock = formatPrettyLock(locked);
    assert.equal(ANSI_RE.test(plainLock), false);
    assert.match(plainLock, /\[LOCKED\]/);
    assert.match(plainLock, /ping-pkg/);
    assert.match(plainLock, /100\.0%/);
    assert.ok(plainLock.includes(CONTRACT_FILE));
    assert.ok(plainLock.includes(SPEC_FILE));
    assert.ok(plainLock.includes(LOCK_FILE));

    const colorLock = formatPrettyLock(locked, { color: true });
    assert.equal(ANSI_RE.test(colorLock), true);
    assert.match(colorLock, /\[LOCKED\]/);

    // Clean check formatting
    const cleanCheck = checkLockStatus(cwd);
    const cleanText = formatPrettyLockCheck(cleanCheck);
    assert.equal(ANSI_RE.test(cleanText), false);
    assert.match(cleanText, /\[LOCK VALID - CLEAN\]/);
    assert.match(cleanText, /INTACT/);
    assert.match(cleanText, /UNCHANGED/);

    // Source changed formatting
    fs.writeFileSync(entry, "export function ping(): string { return 'pong'; } // edited\n", "utf8");
    const driftText = formatPrettyLockCheck(checkLockStatus(cwd));
    assert.match(driftText, /\[LOCK VALID - SOURCE CHANGED\]/);
    assert.match(driftText, /CHANGED/);

    // Tampered contract formatting
    fs.appendFileSync(locked.contractPath, "\n", "utf8");
    const tamperText = formatPrettyLockCheck(checkLockStatus(cwd));
    assert.match(tamperText, /\[TAMPERED\]/);
    assert.match(tamperText, /Issues/);
  });
});
