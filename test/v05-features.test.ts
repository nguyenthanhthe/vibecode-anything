import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { encodePng } from "../dist/core/png.js";
import {
  ANDROID_REMOTE_SCREENCAP,
  ANDROID_REMOTE_UI_XML,
  PACKAGE_VERSION,
  extractSkillVersion,
  extractTestSummary,
  formatCommandSpecForDisplay,
  formatPrettyDoctor,
  hasFatalAndroidCrash,
  ingestAndroid,
  ingestTestRunner,
  isSkillVersionStale,
  loadProjectConfig,
  lockProject,
  parseAdbDevices,
  parseAndroidSourceSpec,
  parseUiAutomatorXml,
  readContract,
  resolveAndroidDevice,
  resolveCommandTokens,
  runDoctor,
  runSetup,
  verifyAndroidApp,
  verifyAndroidVisual,
  verifyContract,
  type AdbExecFn,
  type ContractV02
} from "../dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args: string[], cwd: string, envExtra: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...envExtra }
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.status === "number" ? e.status : 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? "")
    };
  }
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return encodePng({ width, height, data });
}

/* ---------------------------------------------------------------- *
 * 1. Native --version / -v flags
 * ---------------------------------------------------------------- */

test("v0.5.0 [1]: --version and -v print exact semver from package.json and exit 0", () => {
  assert.equal(PACKAGE_VERSION, PKG.version);
  for (const flag of ["--version", "-v"]) {
    const res = runCli([flag], ROOT);
    assert.equal(res.code, 0, `${flag} should exit 0, stderr=${res.stderr}`);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, `vibecode-anything v${PKG.version}\n`);
  }

  const helpRes = runCli(["help"], ROOT);
  assert.equal(helpRes.code, 0);
  assert.ok(helpRes.stdout.includes(`vibecode-anything v${PKG.version}`));
  assert.ok(helpRes.stdout.includes("--version | -v"));
  assert.ok(helpRes.stdout.includes("--no-default-probes"));
  assert.ok(helpRes.stdout.includes("--domain <cli|test|android|") || helpRes.stdout.includes("cli|test|android|"));
  assert.ok(helpRes.stdout.includes("--device <serial>"));
  assert.ok(helpRes.stdout.includes("--config <path>"));
  assert.ok(helpRes.stdout.includes("--update"));
});

/* ---------------------------------------------------------------- *
 * 2. --no-default-probes and --domain test
 * ---------------------------------------------------------------- */

test("v0.5.0 [2]: --no-default-probes skips default CLI probes and runs only explicit probes", () => {
  const dir = makeTempDir("vc-v05-nodef-");
  const vault = makeTempDir("vc-v05-vault-");
  try {
    const countFile = path.join(dir, "invocations.log");
    const scriptPath = path.join(dir, "strict_runner.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        `const logPath = ${JSON.stringify(countFile)};`,
        "const args = process.argv.slice(2);",
        'fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");',
        "if (args.length > 0) {",
        '  console.error("Unexpected flag: " + args.join(" "));',
        "  process.exit(2);",
        "}",
        'console.log("ALL TESTS PASSED (3 passed, 0 failed)");'
      ].join("\n"),
      "utf8"
    );

    const ingestRes = runCli(
      ["ingest", "--domain", "cli", "--source", `node ${scriptPath}`, "--probe", "", "--no-default-probes", "--force"],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(ingestRes.code, 0, `ingest failed: ${ingestRes.stderr}`);
    const parsed = JSON.parse(ingestRes.stdout);
    assert.equal(parsed.invariants, 1, "should emit only 1 explicit invariant");
    assert.equal(parsed.holdouts, 0, "should emit 0 auto-generated holdouts");

    const lines = fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 1, "strict runner should be invoked exactly once during ingest");
    assert.deepEqual(JSON.parse(lines[0]), []);

    // Also verify lock --no-default-probes works cleanly
    fs.writeFileSync(countFile, "", "utf8");
    const lockRes = runCli(
      ["lock", "--domain", "cli", "--source", `node ${scriptPath}`, "--probe", "", "--no-default-probes", "--force"],
      dir,
      { VIBECODE_VAULT_DIR: vault }
    );
    assert.equal(lockRes.code, 0, `lock failed: ${lockRes.stderr}`);
    const lockParsed = JSON.parse(lockRes.stdout);
    assert.equal(lockParsed.ok, true);
    assert.equal(lockParsed.manifest.visibleInvariants, 1);
    assert.equal(lockParsed.manifest.holdoutInvariants, 0);
    // Invoked once during ingest + once during lock baseline verify = 2
    const lockLines = fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/);
    assert.equal(lockLines.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test("v0.5.0 [2]: --domain test runs target once with zero flags, asserts exit 0, and captures deterministic summary", async () => {
  const dir = makeTempDir("vc-v05-testdom-");
  const vault = makeTempDir("vc-v05-vault-");
  try {
    const summarySample = extractTestSummary("Running suite...\n12 passed in 0.42s\n# pass 12\n# fail 0\n# duration_ms 420.11\n");
    assert.equal(summarySample.passedCount, 12);
    assert.equal(summarySample.failedCount, 0);
    assert.ok(summarySample.deterministicMarkers.includes("# pass 12"));
    assert.ok(summarySample.deterministicMarkers.includes("# fail 0"));
    assert.ok(summarySample.deterministicMarkers.includes("12 passed"));
    assert.ok(!summarySample.deterministicMarkers.some((m) => m.includes("420.11")));

    const countFile = path.join(dir, "runs.txt");
    const runnerPath = path.join(dir, "run_tests.mjs");
    fs.writeFileSync(
      runnerPath,
      [
        'import fs from "node:fs";',
        `const countPath = ${JSON.stringify(countFile)};`,
        "const args = process.argv.slice(2);",
        "if (args.length > 0) { console.error('flags forbidden'); process.exit(9); }",
        'fs.appendFileSync(countPath, "run\\n");',
        'const ms = Math.floor(Math.random() * 900) + 10;',
        'if (process.env.FORCE_FAIL === "1") { console.log("0 passed, 1 failed"); process.exit(1); }',
        'console.log(`ALL TESTS PASSED\\n5 passed in ${ms}ms`);'
      ].join("\n"),
      "utf8"
    );

    const res = await ingestTestRunner({ source: `node ${runnerPath}`, cwd: dir });
    assert.equal(res.domain, "test");
    assert.equal(res.invariants.length, 1);
    assert.equal(res.invariants[0].id, "inv-test-runner");
    assert.equal(res.invariants[0].expected.exitCode, 0);
    assert.deepEqual(res.invariants[0].input.args, []);
    assert.ok(res.invariants[0].expected.stdoutContains?.includes("ALL TESTS PASSED"));
    assert.ok(res.invariants[0].expected.stdoutContains?.includes("5 passed"));
    assert.equal(fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/).length, 1);

    // End-to-end CLI lock + verify (pass and fail)
    const lockRes = runCli(["lock", "--domain", "test", "--source", `node ${runnerPath}`, "--force"], dir, {
      VIBECODE_VAULT_DIR: vault
    });
    assert.equal(lockRes.code, 0, `lock --domain test failed: ${lockRes.stderr}`);

    const verifyPass = runCli(["verify", "--target", `node ${runnerPath}`], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(verifyPass.code, 0, `verify pass failed: ${verifyPass.stderr}`);

    const verifyFail = runCli(["verify", "--target", `node ${runnerPath}`], dir, {
      VIBECODE_VAULT_DIR: vault,
      FORCE_FAIL: "1"
    });
    assert.equal(verifyFail.code, 1, "verify should fail when test runner exits non-zero");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * 3. setup --update & doctor SKILL.md version-drift hint
 * ---------------------------------------------------------------- */

test("v0.5.0 [3]: doctor detects stale SKILL.md version drift and setup --update refreshes all registered clients idempotently", async () => {
  const cwd = makeTempDir("vc-v05-setup-cwd-");
  const homeDir = makeTempDir("vc-v05-setup-home-");
  try {
    assert.equal(extractSkillVersion("---\nname: vibecode-anything\nversion: 0.5.0\n---\n"), "0.5.0");
    assert.equal(extractSkillVersion("---\nname: vibecode-anything\n---\n# legacy"), null);
    assert.equal(isSkillVersionStale("0.3.0", "0.5.0"), true);
    assert.equal(isSkillVersionStale(null, "0.5.0"), true);
    assert.equal(isSkillVersionStale("0.5.0", "0.5.0"), false);

    // Seed stale registrations for Claude Code (project), Cursor (project), and Antigravity (global)
    const claudeSkill = path.join(cwd, ".claude", "skills", "vibecode-anything", "SKILL.md");
    const cursorSkill = path.join(cwd, ".cursor", "skills", "vibecode-anything", "SKILL.md");
    const agySkillGlobal = path.join(homeDir, ".gemini", "antigravity", "skills", "vibecode-anything", "SKILL.md");
    const claudeMcp = path.join(cwd, ".mcp.json");
    const agyMcp = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");

    fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
    fs.mkdirSync(path.dirname(cursorSkill), { recursive: true });
    fs.mkdirSync(path.dirname(agySkillGlobal), { recursive: true });
    fs.mkdirSync(path.dirname(agyMcp), { recursive: true });

    fs.writeFileSync(claudeSkill, "---\nname: vibecode-anything\nversion: 0.2.0\n---\n# stale v0.2\n", "utf8");
    fs.writeFileSync(cursorSkill, "---\nname: vibecode-anything\n---\n# stale legacy v0.3\n", "utf8");
    fs.writeFileSync(agySkillGlobal, "---\nname: vibecode-anything\nversion: 0.3.0\n---\n# stale global\n", "utf8");
    fs.writeFileSync(
      claudeMcp,
      JSON.stringify({ mcpServers: { "vibecode-anything": { command: "vibecode-anything", args: ["mcp"] }, other: { command: "x" } } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      agyMcp,
      JSON.stringify({ mcpServers: { "vibecode-anything": { command: "vibecode-anything", args: ["mcp"] } } }, null, 2),
      "utf8"
    );

    // Doctor detects drift and prints hint
    const docBefore = await runDoctor(
      { cwd, homeDir, scope: "project" },
      {
        probeAdapters: async () => ({
          playwright: { available: false, installHint: "" },
          ffmpeg: { available: false, installHint: "" },
          ffprobe: { available: false, installHint: "" },
          sharp: { available: false, installHint: "" }
        }),
        probeBinary: () => ({ available: false }),
        findExecutable: () => null
      }
    );
    const mcpCheckBefore = docBefore.checks.find((c) => c.id === "mcp");
    assert.ok(mcpCheckBefore);
    assert.equal(mcpCheckBefore.status, "warn");
    assert.ok(mcpCheckBefore.message.includes("stale SKILL.md"));
    assert.ok(mcpCheckBefore.installHint?.includes("setup --update"));
    const prettyBefore = formatPrettyDoctor(docBefore);
    assert.ok(prettyBefore.includes("setup --update"));

    // Run setup --update (no explicit scope => refreshes both project and global registered clients)
    const upd1 = await runSetup({ update: true, cwd, homeDir });
    assert.equal(upd1.ok, true);
    assert.equal(upd1.update, true);
    assert.ok(upd1.clients.includes("claude-code"));
    assert.ok(upd1.clients.includes("cursor"));
    assert.ok(upd1.clients.includes("antigravity"));
    // Unregistered clients like windsurf/cline must NOT be created
    assert.ok(!upd1.clients.includes("windsurf"));
    assert.ok(!fs.existsSync(path.join(cwd, ".windsurf", "mcp.json")));
    assert.ok(upd1.summary.updated >= 3);

    // Verify all 3 SKILL.md files are now on v0.5.0 and document new features
    for (const p of [claudeSkill, cursorSkill, agySkillGlobal]) {
      const text = fs.readFileSync(p, "utf8");
      assert.equal(extractSkillVersion(text), PACKAGE_VERSION);
      assert.ok(text.includes("--no-default-probes"));
      assert.ok(text.includes("--domain test"));
      assert.ok(text.includes("--domain android"));
      assert.ok(text.includes(".vibecode/config.json"));
    }

    // Preserve unrelated MCP keys
    const claudeMcpParsed = JSON.parse(fs.readFileSync(claudeMcp, "utf8"));
    assert.deepEqual(claudeMcpParsed.mcpServers.other, { command: "x" });

    // Second run is 100% idempotent
    const upd2 = await runSetup({ update: true, cwd, homeDir });
    assert.equal(upd2.summary.updated, 0);
    assert.equal(upd2.summary.created, 0);
    assert.equal(upd2.summary.written, 0);

    // Doctor now reports MCP ok with zero drift
    const docAfter = await runDoctor(
      { cwd, homeDir, scope: "project" },
      {
        probeAdapters: async () => ({
          playwright: { available: false, installHint: "" },
          ffmpeg: { available: false, installHint: "" },
          ffprobe: { available: false, installHint: "" },
          sharp: { available: false, installHint: "" }
        }),
        probeBinary: () => ({ available: false }),
        findExecutable: () => null
      }
    );
    const mcpCheckAfter = docAfter.checks.find((c) => c.id === "mcp");
    assert.equal(mcpCheckAfter?.status, "ok");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * 4. Native --domain android adapter (mocked adb)
 * ---------------------------------------------------------------- */

test("v0.5.0 [4]: Android ADB helpers parse devices, XML hierarchy, and logcat crashes", async () => {
  const devices = parseAdbDevices("List of devices attached\nemulator-5554\toffline\nRF8N12345\tdevice\n");
  assert.deepEqual(devices, [
    { serial: "emulator-5554", state: "offline" },
    { serial: "RF8N12345", state: "device" }
  ]);

  const autoSerial = await resolveAndroidDevice(undefined, () => ({
    exitCode: 0,
    stdout: "List of devices attached\nemulator-5554\toffline\nRF8N12345\tdevice\n",
    stderr: ""
  }));
  assert.equal(autoSerial, "RF8N12345");

  const explicitSerial = await resolveAndroidDevice("custom-1234", () => {
    throw new Error("should not call adb devices when explicit serial provided");
  });
  assert.equal(explicitSerial, "custom-1234");

  await assert.rejects(
    () =>
      resolveAndroidDevice(undefined, () => ({
        exitCode: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("spawn adb ENOENT"), { code: "ENOENT" })
      })),
    (err: unknown) => (err as { code?: string })?.code === "ADAPTER_MISSING"
  );

  assert.deepEqual(parseAndroidSourceSpec("com.example.app/.MainActivity"), {
    packageName: "com.example.app",
    activity: ".MainActivity"
  });
  assert.deepEqual(parseAndroidSourceSpec("build/app.apk::com.example.app/.MainActivity"), {
    apkPath: "build/app.apk",
    packageName: "com.example.app",
    activity: ".MainActivity"
  });

  const ui = parseUiAutomatorXml(
    '<hierarchy><node text="Welcome &amp; Hello" resource-id="com.example.app:id/title" content-desc="Header"/><node text="Sign In" resource-id="com.example.app:id/btn_login"/></hierarchy>'
  );
  assert.equal(ui.nodeCount, 2);
  assert.deepEqual(ui.texts, ["Welcome & Hello", "Sign In"]);
  assert.deepEqual(ui.resourceIds, ["com.example.app:id/title", "com.example.app:id/btn_login"]);

  assert.equal(hasFatalAndroidCrash("I/ActivityManager: Displayed com.example.app/.MainActivity", "com.example.app").crashed, false);
  const crash = hasFatalAndroidCrash(
    "E/AndroidRuntime( 1234): FATAL EXCEPTION: main\nE/AndroidRuntime( 1234): Process: com.example.app, PID: 1234\njava.lang.NullPointerException",
    "com.example.app"
  );
  assert.equal(crash.crashed, true);
  assert.ok(crash.excerpt?.includes("FATAL EXCEPTION"));
});

test("v0.5.0 [4]: Android ingest + verify (hard app invariants + Windows-safe screencap/pull visual parity) + failure detection", async () => {
  const dir = makeTempDir("vc-v05-android-");
  const vault = makeTempDir("vc-v05-vault-");
  try {
    const refPng = makeSolidPng(32, 32, 40, 120, 220);
    const alteredPng = makeSolidPng(32, 32, 240, 20, 20);
    let currentPng = refPng;
    let currentLogcat = "";
    let currentXml =
      '<hierarchy><node text="Home Screen" resource-id="com.example.demo:id/home_title"/><node text="Continue" resource-id="com.example.demo:id/cta_btn"/></hierarchy>';
    let currentPid = "4321\n";
    const recordedCalls: string[][] = [];

    const mockAdb: AdbExecFn = (args) => {
      recordedCalls.push([...args]);
      if (args[0] === "devices") {
        return { exitCode: 0, stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "pm" && args[4] === "path") {
        return { exitCode: 0, stdout: "package:/data/app/com.example.demo/base.apk\n", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "logcat" && args[3] === "-c") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "am" && args[4] === "start") {
        return { exitCode: 0, stdout: "Starting: Intent { cmp=com.example.demo/.MainActivity }\nStatus: ok\n", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "pidof") {
        return { exitCode: currentPid ? 0 : 1, stdout: currentPid, stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "logcat" && args[3] === "-d") {
        return { exitCode: 0, stdout: currentLogcat, stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "uiautomator" && args[4] === "dump") {
        return { exitCode: 0, stdout: `UI hierchary dumped to: ${ANDROID_REMOTE_UI_XML}\n`, stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "pull" && args[3] === ANDROID_REMOTE_UI_XML) {
        fs.writeFileSync(args[4], currentXml, "utf8");
        return { exitCode: 0, stdout: "1 file pulled.\n", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "screencap" && args[4] === "-p") {
        assert.equal(args[5], ANDROID_REMOTE_SCREENCAP);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "pull" && args[3] === ANDROID_REMOTE_SCREENCAP) {
        fs.writeFileSync(args[4], currentPng);
        return { exitCode: 0, stdout: "1 file pulled.\n", stderr: "" };
      }
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const ingested = await ingestAndroid({ source: "com.example.demo/.MainActivity", cwd: dir }, { adbExec: mockAdb });
    assert.equal(ingested.domain, "android");
    assert.equal(ingested.invariants.length, 2);
    const appInv = ingested.invariants.find((i) => i.type === "android_app")!;
    const visInv = ingested.invariants.find((i) => i.type === "android_visual")!;
    assert.equal(appInv.severity, "hard");
    assert.equal(visInv.severity, "soft");
    assert.ok(appInv.expected.uiTexts?.includes("Home Screen"));
    assert.ok(appInv.expected.uiResourceIds?.includes("com.example.demo:id/cta_btn"));
    // Verify Windows-safe screencap + pull was used (never exec-out!)
    assert.ok(recordedCalls.some((c) => c.includes("screencap") && c.includes(ANDROID_REMOTE_SCREENCAP)));
    assert.ok(recordedCalls.some((c) => c.includes("pull") && c.includes(ANDROID_REMOTE_SCREENCAP)));
    assert.ok(!recordedCalls.some((c) => c.includes("exec-out")));

    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "vibecode-anything", version: PACKAGE_VERSION, adapter: "android" },
      target: { name: "demo-android", domains: ["android"], sources: ingested.sources },
      artifacts: ingested.artifacts,
      thresholds: {
        hardBehavioralParity: 1.0,
        softPerceptualParity: 0.85,
        softGateMode: "warn",
        defaults: {
          minSSIM: 0.85,
          maxPixelDiffRatio: 0.15,
          colorDelta: 0.1,
          minLayoutIoU: 0.75,
          minPaletteSimilarity: 0.8,
          stateMatchFloor: 0.7,
          minMotionRegionIoU: 0.55
        }
      },
      invariants: ingested.invariants
    };

    // Passing verification
    const passReport = await verifyContract(
      contract,
      { target: "com.example.demo/.MainActivity", cwd: dir, contract },
      { adbExec: mockAdb }
    );
    assert.equal(passReport.gate.passed, true);
    assert.equal(passReport.hard.passed, 1);
    assert.equal(passReport.soft.passed, 1);

    // Crash & missing UI element failure
    currentLogcat = "E/AndroidRuntime(4321): FATAL EXCEPTION: main\nProcess: com.example.demo, PID: 4321\n";
    currentXml = '<hierarchy><node text="Broken" resource-id="com.example.demo:id/other"/></hierarchy>';
    const crashOutcome = await verifyAndroidApp(appInv, { target: "com.example.demo/.MainActivity", cwd: dir, contract }, { adbExec: mockAdb });
    assert.equal(crashOutcome.status, "fail");
    assert.ok(crashOutcome.failures?.some((f) => f.includes("Fatal AndroidRuntime crash")));
    assert.ok(crashOutcome.failures?.some((f) => f.includes("Home Screen")));

    // Visual regression failure
    currentLogcat = "";
    currentXml = '<hierarchy><node text="Home Screen" resource-id="com.example.demo:id/home_title"/><node text="Continue" resource-id="com.example.demo:id/cta_btn"/></hierarchy>';
    currentPng = alteredPng;
    const visFail = await verifyAndroidVisual(visInv, { target: "com.example.demo/.MainActivity", cwd: dir, contract }, { adbExec: mockAdb });
    assert.equal(visFail.status, "fail");
    assert.ok((visFail.failures?.length ?? 0) > 0);

    // Lock project with Android domain end-to-end
    currentPng = refPng;
    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vault;
    try {
      const lockResult = await lockProject(
        { cwd: dir, domain: "android", source: "com.example.demo/.MainActivity", force: true },
        { adbExec: mockAdb }
      );
      assert.equal(lockResult.ok, true);
      assert.equal(lockResult.manifest.domain, "android");
      assert.equal(lockResult.manifest.baselineVerified, true);
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * 5. .vibecode/config.json & --config with argv arrays
 * ---------------------------------------------------------------- */

test("v0.5.0 [5]: .vibecode/config.json supports argv arrays passed directly to spawn without shell-quoting hazards", () => {
  const dir = makeTempDir("vc-v05-cfg-");
  const vault = makeTempDir("vc-v05-vault-");
  try {
    // Unit checks on config helpers
    const argvSample = ["powershell", "-ExecutionPolicy", "Bypass", "-File", "tests/run tests.ps1"];
    assert.deepEqual(resolveCommandTokens(argvSample), argvSample);
    assert.ok(formatCommandSpecForDisplay(argvSample).includes('"tests/run tests.ps1"'));
    assert.equal(loadProjectConfig(dir), null);
    assert.throws(() => loadProjectConfig(dir, "missing.json"), /Config file not found/);

    // Script with spaces in filename that echoes exact argv as JSON
    const scriptName = "echo script with spaces.mjs";
    const scriptPath = path.join(dir, scriptName);
    fs.writeFileSync(
      scriptPath,
      'console.log(JSON.stringify({ argv: process.argv.slice(2), status: "ALL TESTS PASSED" }));\n',
      "utf8"
    );

    const trickyArg = `Write-Host 'nested "double" & $var'`;
    fs.mkdirSync(path.join(dir, ".vibecode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".vibecode", "config.json"),
      JSON.stringify(
        {
          domain: "cli",
          name: "win-quoting-test",
          source: [process.execPath, scriptName, "--expr", trickyArg],
          target: [process.execPath, scriptName, "--expr", trickyArg],
          noDefaultProbes: true,
          probes: [["--flag", "arg with spaces & 'quotes'"]]
        },
        null,
        2
      ),
      "utf8"
    );

    const loaded = loadProjectConfig(dir);
    assert.ok(loaded);
    assert.equal(loaded.config.name, "win-quoting-test");
    assert.ok(Array.isArray(loaded.config.source));

    // Ingest using default .vibecode/config.json (no --source flag needed!)
    const ingestRes = runCli(["ingest", "--force"], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(ingestRes.code, 0, `ingest via config.json failed: ${ingestRes.stderr}`);
    const ingestJson = JSON.parse(ingestRes.stdout);
    assert.equal(ingestJson.invariants, 1);

    const contract = readContract(dir);
    const golden = JSON.parse(String(contract.invariants[0].expected.goldenStdout));
    assert.deepEqual(golden.argv, ["--expr", trickyArg, "--flag", "arg with spaces & 'quotes'"]);

    // Verify using default .vibecode/config.json (no --target flag needed!)
    const verifyRes = runCli(["verify"], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(verifyRes.code, 0, `verify via config.json failed: ${verifyRes.stderr}`);
    const verifyJson = JSON.parse(verifyRes.stdout);
    assert.equal(verifyJson.gate.passed, true);

    // Explicit --config <custom.json> with --domain test and argv array
    const customCfg = path.join(dir, "custom-config.json");
    fs.writeFileSync(
      customCfg,
      JSON.stringify({
        domain: "test",
        source: [process.execPath, scriptName, "--expr", trickyArg],
        target: [process.execPath, scriptName, "--expr", trickyArg]
      }),
      "utf8"
    );
    const lockRes = runCli(["lock", "--config", "custom-config.json", "--force"], dir, { VIBECODE_VAULT_DIR: vault });
    assert.equal(lockRes.code, 0, `lock --config failed: ${lockRes.stderr}`);
    const lockJson = JSON.parse(lockRes.stdout);
    assert.equal(lockJson.ok, true);
    assert.equal(lockJson.manifest.domain, "test");
    assert.equal(lockJson.manifest.baselineVerified, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  }
});
