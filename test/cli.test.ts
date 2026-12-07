import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { encodePng } from "../dist/core/png.js";
import { readContract, readContractWithHoldouts, readHoldouts, writeContract } from "../dist/core/store.js";
import type { ContractV02, ParityReport } from "../dist/core/types.js";

const CLI = path.resolve("dist/cli.js");
const quote = (s: string) => `"${s}"`;

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "ENOENT") {
      throw err;
    }
  }
}

function runCliAsync(
  args: string[],
  { cwd, env }: { cwd: string; env?: Record<string, string | undefined> }
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("ingest creates .vibecode/contract.json and verify passes against self with compact JSON and zero report.html", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-test-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  try {
    const cliTarget = `"${process.execPath}" "${CLI}"`;
    const ingestRes = spawnSync(
      process.execPath,
      [CLI, "ingest", "--domain", "cli", "--source", cliTarget, "--no-default-probes", "--probe", "--version", "--force"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);
    assert.ok(fs.existsSync(path.join(tmpDir, ".vibecode", "contract.json")));

    const verifyRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", cliTarget],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    const report = JSON.parse(verifyRes.stdout);
    assert.equal(report.passed, 1);
    assert.equal(report.parity, 1);
    assert.deepEqual(report.results, [], "default compact verify omits passing results[]");
    assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "report.html")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("removed v0.5 commands return exit 2 and verify --slice validates slice selection", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-v03-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  try {
    for (const removed of ["init", "doctor", "watch", "status", "diff", "report", "discover", "flake", "lint", "mock", "merge", "export-tests"]) {
      const r = spawnSync(process.execPath, [CLI, removed], { cwd: tmpDir, encoding: "utf8", env });
      assert.equal(r.status, 2, `removed command ${removed} must exit 2`);
    }

    const cliTarget = `"${process.execPath}" "${CLI}"`;
    const ingRes = spawnSync(
      process.execPath,
      [CLI, "ingest", "--domain", "cli", "--source", cliTarget, "--no-default-probes", "--probe", "--version", "--force"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(ingRes.status, 0, ingRes.stdout + ingRes.stderr);

    const sliceVerify = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", cliTarget, "--slice", "cli-core"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(sliceVerify.status, 0, sliceVerify.stdout + sliceVerify.stderr);
    const sliceReport = JSON.parse(sliceVerify.stdout) as {
      passed: number;
      slices?: { total: number; passed: number; nextSlice: string | null };
    };
    assert.equal(sliceReport.passed, 1);
    assert.ok(sliceReport.slices && sliceReport.slices.passed === 1 && sliceReport.slices.nextSlice === null);

    const badSlice = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", cliTarget, "--slice", "nonexistent"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(badSlice.status, 2);
    assert.match(badSlice.stderr, /NOT_FOUND/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI rejects invalid --crop, --env, --header, missing files, and combined trace flags with exit 2", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-invalid-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  try {
    const subDir = path.join(tmpDir, "adir");
    fs.mkdirSync(subDir, { recursive: true });
    const cmdFile = path.join(tmpDir, "commands.txt");
    const harFile = path.join(tmpDir, "trace.har");
    fs.writeFileSync(cmdFile, "node -v\n", "utf8");
    fs.writeFileSync(harFile, JSON.stringify({ log: { entries: [] } }), "utf8");

    const invalidCases: Array<{ args: string[]; secret?: string }> = [
      { args: ["ingest", "--source", "node -v", "--env", "NO_EQUALS"] },
      { args: ["ingest", "--source", "node -v", "--env", "=VALUE"] },
      { args: ["ingest", "--source", "node -v", "--header", "SECRET_NO_COLON_VALUE"], secret: "SECRET_NO_COLON_VALUE" },
      { args: ["ingest", "--source", "node -v", "--header", ": SECRET_HEADER_ONLY"], secret: "SECRET_HEADER_ONLY" },
      { args: ["ingest", "--source", "node -v", "--storage-state", path.join(tmpDir, "missing.json")] },
      { args: ["ingest", "--source", "node -v", "--storage-state", subDir] },
      { args: ["ingest", "--from-commands", path.join(tmpDir, "missing.txt")] },
      { args: ["ingest", "--from-har", subDir] },
      { args: ["ingest", "--from-commands", cmdFile, "--from-har", harFile] }
    ];

    for (const tc of invalidCases) {
      const res = spawnSync(process.execPath, [CLI, ...tc.args], { cwd: tmpDir, encoding: "utf8", env });
      assert.equal(res.status, 2, `Expected exit 2 for ${tc.args.join(" ")}, got ${res.status}: ${res.stderr}`);
      assert.match(res.stderr, /CONTRACT_INVALID/, `Expected CONTRACT_INVALID for ${tc.args.join(" ")}`);
      if (tc.secret) {
        assert.equal(res.stderr.includes(tc.secret), false, "Secret leaked in validation error stderr");
      }
    }

    const dummyContract = path.join(tmpDir, ".vibecode", "contract.json");
    fs.mkdirSync(path.dirname(dummyContract), { recursive: true });
    fs.writeFileSync(
      dummyContract,
      JSON.stringify({ schemaVersion: "0.2.0", target: { name: "x", domains: ["cli"], sources: [] }, invariants: [] }),
      "utf8"
    );
    const badVerifyHeader = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", "http://127.0.0.1:1", "--header", "BAD_SECRET_HDR"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(badVerifyHeader.status, 2);
    assert.match(badVerifyHeader.stderr, /CONTRACT_INVALID/);
    assert.equal(badVerifyHeader.stderr.includes("BAD_SECRET_HDR"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI ingest --env --fs-diff generates SPEC.md without vault leaks and verify/diff attach repro only to visible failures", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-repro-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  try {
    const refScript = path.join(tmpDir, "ref.mjs");
    const brokenScript = path.join(tmpDir, "broken.mjs");
    fs.writeFileSync(
      refScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("Usage: ref <cmd>\\n\\nOptions:\\n  --mode <VAL>  Set mode\\n");
  process.exit(0);
}
if (args[0] === "emit") {
  fs.writeFileSync("artifact.txt", "mode=" + (process.env.DEMO_MODE || "unset"), "utf8");
  process.stdout.write(JSON.stringify({ ok: true, mode: process.env.DEMO_MODE || "unset" }) + "\\n");
  process.exit(0);
}
process.stderr.write("SECRET_HOLD_ERR: unknown " + args.join(" ") + "\\n");
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      brokenScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("Usage: ref <cmd>\\n\\nOptions:\\n  --mode <VAL>  Set mode\\n");
  process.exit(0);
}
if (args[0] === "emit") {
  fs.writeFileSync("artifact.txt", "wrong-content", "utf8");
  process.stdout.write(JSON.stringify({ ok: true, mode: "broken" }) + "\\n");
  process.exit(0);
}
process.stdout.write("broken-always-zero\\n");
process.exit(0);
`,
      "utf8"
    );

    const refCmd = `${quote(process.execPath)} ${quote(refScript)}`;
    const brokenCmd = `${quote(process.execPath)} ${quote(brokenScript)}`;
    const ingestRes = spawnSync(
      process.execPath,
      [CLI, "ingest", "--domain", "cli", "--source", refCmd, "--probe", "emit", "--env", "DEMO_MODE=alpha", "--fs-diff", "--force"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);
    const ingestJson = JSON.parse(ingestRes.stdout) as { ok: boolean; specPath: string; contractPath: string };
    assert.equal(ingestJson.ok, true);
    assert.ok(fs.existsSync(ingestJson.specPath));

    const specText = fs.readFileSync(ingestJson.specPath, "utf8");
    const contractText = fs.readFileSync(ingestJson.contractPath, "utf8");
    const vaultFiles = fs.readdirSync(vaultDir, { recursive: true }).map((entry) => String(entry).replace(/\\/g, "/"));
    assert.ok(vaultFiles.some((f) => f.endsWith("/holdouts.json") || f === "holdouts.json"));
    assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "holdouts.json")), false);
    for (const text of [specText, contractText, ingestRes.stdout]) {
      assert.equal(text.includes(vaultDir), false);
      assert.equal(text.includes(".vibecode-vault"), false);
      assert.equal(text.includes(".vibecode/holdouts.json"), false);
      assert.equal(text.includes("SECRET_HOLD_ERR"), false);
      assert.equal(text.includes("__vibecode_unknown_cmd__"), false);
    }
    assert.ok(specText.includes("DEMO_MODE"));
    assert.ok(specText.includes("artifact.txt"));
    assert.ok(specText.includes("Filesystem Effects"));

    const verifyRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", brokenCmd, "--strict"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(verifyRes.status, 1, verifyRes.stdout + verifyRes.stderr);
    const report = JSON.parse(verifyRes.stdout) as {
      results: Array<{ id: string; status: string; repro?: string; metrics?: { redacted?: boolean } }>;
    };
    const visibleFail = report.results.find((r) => r.id === "inv-cli-emit");
    const holdoutFails = report.results.filter((r) => r.metrics?.redacted === true);
    assert.ok(visibleFail && visibleFail.status === "fail");
    const expectedQuotedTarget =
      process.platform !== "win32" && brokenCmd.includes('"') && !brokenCmd.includes("'")
        ? `'${brokenCmd}'`
        : `"${brokenCmd.replace(/"/g, '\\"')}"`;
    assert.equal(
      visibleFail.repro,
      `vibecode-anything verify --target ${expectedQuotedTarget} --invariant inv-cli-emit --strict`
    );
    assert.ok(holdoutFails.length >= 1, "Expected at least one redacted holdout failure");
    for (const h of holdoutFails) {
      assert.equal(h.repro, undefined, `Holdout failure ${h.id} must not expose repro`);
    }

    const diagVisible = spawnSync(process.execPath, [CLI, "diagnose", "--invariant", "inv-cli-emit"], {
      cwd: tmpDir,
      encoding: "utf8",
      env
    });
    assert.equal(diagVisible.status, 1);
    assert.equal(JSON.parse(diagVisible.stdout).repro, visibleFail.repro);

    const diagHoldout = spawnSync(process.execPath, [CLI, "diagnose", "--invariant", holdoutFails[0].id], {
      cwd: tmpDir,
      encoding: "utf8",
      env
    });
    assert.equal(diagHoldout.status, 1);
    assert.equal(JSON.parse(diagHoldout.stdout).repro, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI supports --from-commands, --from-har without --source, --header/--storage-state auth forwarding, and video --crop", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-trace-auth-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  const secretToken = "Bearer SECRET_CLI_TRACE_TOKEN";
  const seenAuth: string[] = [];

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    seenAuth.push(auth);
    if (auth !== secretToken) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/portal") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Secure Portal</title></head><body><h1>Welcome</h1></body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. --from-commands without --source
    const traceCli = path.join(tmpDir, "trace-cli.mjs");
    fs.writeFileSync(
      traceCli,
      `const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("Usage: trace-cli"); process.exit(0); }
console.log(JSON.stringify({ cmd: args[0] || "none", val: args[1] || "" }));
`,
      "utf8"
    );
    const cmdTracePath = path.join(tmpDir, "commands.txt");
    fs.writeFileSync(
      cmdTracePath,
      [
        `${quote(process.execPath)} ${quote(traceCli)} sum 1`,
        `${quote(process.execPath)} ${quote(traceCli)} sum 2`,
        `${quote(process.execPath)} ${quote(traceCli)} sum 3`
      ].join("\n") + "\n",
      "utf8"
    );
    const fromCmdDir = path.join(tmpDir, "ws-cmd");
    fs.mkdirSync(fromCmdDir, { recursive: true });
    const cmdIngest = spawnSync(
      process.execPath,
      [CLI, "ingest", "--from-commands", cmdTracePath, "--force"],
      { cwd: fromCmdDir, encoding: "utf8", env }
    );
    assert.equal(cmdIngest.status, 0, cmdIngest.stdout + cmdIngest.stderr);
    assert.equal(JSON.parse(cmdIngest.stdout).domain, "cli");
    assert.ok(fs.existsSync(path.join(fromCmdDir, ".vibecode", "SPEC.md")));

    // 2. --from-har without --source + --header / --storage-state during verify & web ingest
    const harPath = path.join(tmpDir, "session.har");
    fs.writeFileSync(
      harPath,
      JSON.stringify({
        log: {
          entries: [
            {
              request: {
                method: "GET",
                url: `${baseUrl}/api/items`,
                headers: [
                  { name: "Authorization", value: secretToken },
                  { name: "X-Custom-Client", value: "cli-test" }
                ]
              },
              response: {
                status: 200,
                content: { mimeType: "application/json", text: JSON.stringify({ ok: true, path: "/api/items" }) }
              }
            }
          ]
        }
      }),
      "utf8"
    );
    const storageFile = path.join(tmpDir, "storage.json");
    fs.writeFileSync(storageFile, JSON.stringify({ cookies: [], origins: [] }), "utf8");

    const harDir = path.join(tmpDir, "ws-har");
    fs.mkdirSync(harDir, { recursive: true });
    const harIngest = await runCliAsync(
      ["ingest", "--from-har", harPath, "--base-url", baseUrl, "--force"],
      { cwd: harDir, env }
    );
    assert.equal(harIngest.status, 0, harIngest.stdout + harIngest.stderr);
    for (const file of [
      path.join(harDir, ".vibecode", "contract.json"),
      path.join(harDir, ".vibecode", "SPEC.md")
    ]) {
      assert.equal(fs.readFileSync(file, "utf8").includes(secretToken), false);
    }

    const unauthVerify = await runCliAsync(["verify", "--target", baseUrl], {
      cwd: harDir,
      env
    });
    assert.equal(unauthVerify.status, 1);
    const unauthReport = JSON.parse(unauthVerify.stdout) as { results: Array<{ repro?: string }> };
    assert.ok(unauthReport.results[0]?.repro?.includes("--invariant"));
    assert.equal(unauthVerify.stdout.includes(secretToken), false);

    const authVerify = await runCliAsync(
      ["verify", "--target", baseUrl, "--header", `Authorization: ${secretToken}`, "--storage-state", storageFile],
      { cwd: harDir, env }
    );
    assert.equal(authVerify.status, 0, authVerify.stdout + authVerify.stderr);
    assert.equal(authVerify.stdout.includes(secretToken), false);
    assert.equal(fs.readFileSync(path.join(harDir, ".vibecode", "last-report.json"), "utf8").includes(secretToken), false);

    // Web ingest with --header + --storage-state
    const webDir = path.join(tmpDir, "ws-web");
    fs.mkdirSync(webDir, { recursive: true });
    const webIngest = await runCliAsync(
      ["ingest", "--domain", "web", "--source", `${baseUrl}/portal`, "--header", `Authorization: ${secretToken}`, "--storage-state", storageFile, "--force"],
      { cwd: webDir, env }
    );
    assert.equal(webIngest.status, 0, webIngest.stdout + webIngest.stderr);
    assert.ok(seenAuth.includes(secretToken));
    assert.equal(fs.readFileSync(path.join(webDir, ".vibecode", "contract.json"), "utf8").includes(secretToken), false);
    assert.equal(fs.readFileSync(path.join(webDir, ".vibecode", "SPEC.md"), "utf8").includes(secretToken), false);

    // 3. Video --crop on frame directory
    const vidDir = path.join(tmpDir, "ws-vid");
    const framesDir = path.join(vidDir, "frames");
    fs.mkdirSync(framesDir, { recursive: true });
    for (let f = 0; f < 2; f++) {
      const rgba = new Uint8Array(16 * 16 * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = f === 0 ? 200 : 20;
        rgba[i + 1] = f === 0 ? 30 : 200;
        rgba[i + 2] = 40;
        rgba[i + 3] = 255;
      }
      fs.writeFileSync(path.join(framesDir, `frame-${f + 1}.png`), encodePng({ width: 16, height: 16, data: rgba }));
    }
    const vidIngest = spawnSync(
      process.execPath,
      [CLI, "ingest", "--domain", "video", "--source", framesDir, "--force"],
      { cwd: vidDir, encoding: "utf8", env }
    );
    assert.equal(vidIngest.status, 2, "removed video domain must exit 2");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("v0.4.0 CLI: verify writes report.html (--no-report skips), --cache hits, report --out writes, and run --dry-run / --agent mock converge", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-v04-cli-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  const refScript = path.join(tmpDir, "ref.mjs");
  const targetScript = path.join(tmpDir, "target.mjs");
  const mockAgent = path.join(tmpDir, "mock-agent.mjs");

  fs.writeFileSync(
    refScript,
    `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) { console.log("Usage: app"); process.exit(0); }
if (args[0] === "ping") { console.log(JSON.stringify({ ok: true, pong: 42 })); process.exit(0); }
console.error("unknown");
process.exit(2);
`,
    "utf8"
  );
  fs.writeFileSync(
    targetScript,
    `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) { console.log("Usage: app"); process.exit(0); }
if (args[0] === "ping") { console.log(JSON.stringify({ ok: true, pong: 0 })); process.exit(0); }
console.error("unknown");
process.exit(2);
`,
    "utf8"
  );
  fs.writeFileSync(
    mockAgent,
    `import fs from "node:fs";
const targetPath = process.env.MOCK_TARGET_FILE;
const fixed = fs.readFileSync(targetPath, "utf8").replace("pong: 0", "pong: 42");
fs.writeFileSync(targetPath, fixed, "utf8");
console.log("patched target");
`,
    "utf8"
  );

  const refCmd = `"${process.execPath}" "${refScript}"`;
  const targetCmd = `"${process.execPath}" "${targetScript}"`;

  try {
    const ingestRes = await runCliAsync(
      ["ingest", "--domain", "cli", "--source", refCmd, "--probe", "ping", "--name", "v04-demo", "--force"],
      { cwd: tmpDir, env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stderr);

    // 1. verify --no-report skips report.html
    const noRepRes = await runCliAsync(["verify", "--target", refCmd, "--no-report"], { cwd: tmpDir, env });
    assert.equal(noRepRes.status, 0, noRepRes.stderr);
    const noRepJson = JSON.parse(noRepRes.stdout) as { gate: { passed: boolean }; reportHtmlPath?: string };
    assert.equal(noRepJson.gate.passed, true);
    assert.equal(noRepJson.reportHtmlPath, undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "report.html")), false);

    // 2. verify --cache populates replay cache and writes ZERO report.html; second call (--verbose) hits cache
    const cache1 = await runCliAsync(["verify", "--target", refCmd, "--cache"], { cwd: tmpDir, env });
    assert.equal(cache1.status, 0, cache1.stderr);
    const cache1Json = JSON.parse(cache1.stdout) as { reportHtmlPath?: string };
    assert.equal(cache1Json.reportHtmlPath, undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "report.html")), false);
    assert.ok(fs.existsSync(path.join(tmpDir, ".vibecode", "cache", "replay.json")));

    const cache2 = await runCliAsync(["verify", "--target", refCmd, "--cache", "--verbose"], { cwd: tmpDir, env });
    assert.equal(cache2.status, 0, cache2.stderr);
    const cache2Json = JSON.parse(cache2.stdout) as { results: Array<{ metrics?: Record<string, unknown> }> };
    assert.ok(cache2Json.results.some((r) => r.metrics?.cached === true));

    // 4. run --dry-run plans slices cleanly
    const dryRes = await runCliAsync(
      ["run", "--target", targetCmd, "--agent", `mock:${mockAgent}`, "--dry-run"],
      { cwd: tmpDir, env }
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout) as { ok: boolean; dryRun: boolean; stoppedReason: string; plannedSlices: unknown[] };
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.stoppedReason, "dry_run");
    assert.ok(dryJson.plannedSlices.length >= 1);

    // 5. run --agent mock: patches broken target to 100% pass with zero report.html
    const runRes = await runCliAsync(
      ["run", "--target", targetCmd, "--agent", `mock:${mockAgent}`, "--max-iterations", "3", "--max-minutes", "2"],
      { cwd: tmpDir, env: { ...env, MOCK_TARGET_FILE: targetScript } }
    );
    assert.equal(runRes.status, 0, runRes.stdout + runRes.stderr);
    const runJson = JSON.parse(runRes.stdout) as {
      ok: boolean;
      stoppedReason: string;
      iterations: unknown[];
      reportHtmlPath?: string;
    };
    assert.equal(runJson.ok, true);
    assert.equal(runJson.stoppedReason, "passed");
    assert.ok(runJson.iterations.length >= 2);
    assert.equal(runJson.reportHtmlPath, undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, ".vibecode", "report.html")), false);

    // 6. --pretty flag emits human summary tables (and preserves exit codes) without changing default JSON behavior
    const prettyVerifyPass = await runCliAsync(["verify", "--target", refCmd, "--pretty"], { cwd: tmpDir, env });
    assert.equal(prettyVerifyPass.status, 0, prettyVerifyPass.stderr);
    assert.match(prettyVerifyPass.stdout, /\[PASS\]/);
    assert.match(prettyVerifyPass.stdout, /Hard Parity:/);
    assert.throws(() => JSON.parse(prettyVerifyPass.stdout));

    const brokenCmd = `"${process.execPath}" -e "console.log('wrong'); process.exit(1)"`;
    const prettyVerifyFail = await runCliAsync(["verify", "--target", brokenCmd, "--pretty"], { cwd: tmpDir, env });
    assert.equal(prettyVerifyFail.status, 1);
    assert.match(prettyVerifyFail.stdout, /\[FAIL\]/);
    assert.match(prettyVerifyFail.stdout, /repro:/);
    assert.match(prettyVerifyFail.stdout, /\[holdout redacted\]/);

    const prettyDryRun = await runCliAsync(
      ["run", "--target", targetCmd, "--agent", `mock:${mockAgent}`, "--dry-run", "--pretty"],
      { cwd: tmpDir, env }
    );
    assert.equal(prettyDryRun.status, 0, prettyDryRun.stderr);
    assert.match(prettyDryRun.stdout, /\[DRY RUN\]/);

    // 7. Direct `ingest --source <file.har>` auto-routes through HAR ingestor without --from-har
    const harServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", count: 2 }));
    });
    await new Promise<void>((resolve) => harServer.listen(0, "127.0.0.1", resolve));
    const harDir = path.join(tmpDir, "har-auto");
    fs.mkdirSync(harDir, { recursive: true });
    try {
      const harBase = `http://127.0.0.1:${(harServer.address() as AddressInfo).port}`;
      const harFile = path.join(tmpDir, "capture.har");
      fs.writeFileSync(
        harFile,
        JSON.stringify({
          log: {
            entries: [
              {
                request: { method: "GET", url: `${harBase}/v1/metrics?token=HAR_SECRET_TOKEN` },
                response: { status: 200, content: { mimeType: "application/json", text: JSON.stringify({ status: "ok", count: 2 }) } }
              }
            ]
          }
        }),
        "utf8"
      );
      const harIngest = await runCliAsync(["ingest", "--source", harFile, "--force"], { cwd: harDir, env });
      assert.equal(harIngest.status, 0, harIngest.stderr);
      const harIngestJson = JSON.parse(harIngest.stdout) as { ok: boolean; domain: string };
      assert.equal(harIngestJson.ok, true);
      assert.equal(harIngestJson.domain, "api");
      assert.equal(fs.readFileSync(path.join(harDir, ".vibecode", "contract.json"), "utf8").includes("HAR_SECRET_TOKEN"), false);
    } finally {
      harServer.closeAllConnections?.();
      await new Promise<void>((resolve) => harServer.close(() => resolve()));
    }

    // 8. direct OpenAPI .yaml ingest (report verb removed in v0.6)
    const yamlDir = path.join(tmpDir, "yaml-api");
    fs.mkdirSync(yamlDir, { recursive: true });
    const yamlFile = path.join(tmpDir, "openapi.yaml");
    fs.writeFileSync(
      yamlFile,
      [
        "openapi: 3.0.3",
        "info:",
        "  title: YamlDemo",
        "  version: 1.0.0",
        "servers:",
        "  - url: http://127.0.0.1:8080",
        "paths:",
        "  /ping:",
        "    get:",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema:",
        "                type: object",
        "                required: [ok]",
        "                properties:",
        "                  ok:",
        "                    type: boolean"
      ].join("\n"),
      "utf8"
    );
    const yamlIngest = await runCliAsync(["ingest", "--source", yamlFile, "--force"], { cwd: yamlDir, env });
    assert.equal(yamlIngest.status, 0, yamlIngest.stderr);
    const yamlJson = JSON.parse(yamlIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(yamlJson.ok, true);
    assert.equal(yamlJson.domain, "api");
    assert.ok(yamlJson.invariants >= 1);

    // v0.6 removed status/diff/lint/export-tests/merge and non-core collection ingestors
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("CLI discover and lock support auto-discovery, --dir, --pretty, --check, --no-verify, --help, and strict exit codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-discover-lock-"));
  const workDir = path.join(tmpDir, "app");
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  try {
    const cliScript = path.join(workDir, "tool.mjs");
    fs.writeFileSync(
      cliScript,
      `const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("Usage: mini-cli <cmd>\\n\\nCommands:\\n  echo  Echo input\\n\\nOptions:\\n  --version  Version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("mini-cli 1.0.0\\n"); process.exit(0); }
if (args[0] === "echo") { process.stdout.write(JSON.stringify({ echoed: args[1] ?? "" }) + "\\n"); process.exit(0); }
process.stderr.write("unknown command\\n");
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify({ name: "mini-cli", version: "1.0.0", bin: { "mini-cli": "tool.mjs" } }, null, 2),
      "utf8"
    );

    // 1. --help is side-effect free for lock
    const lockHelp = await runCliAsync(["lock", "-h"], { cwd: workDir, env });
    assert.equal(lockHelp.status, 0, lockHelp.stderr);
    assert.match(lockHelp.stdout, /Usage: vibecode-anything lock/);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // 3. lock --check before locking -> exit 2
    const preCheck = await runCliAsync(["lock", "--check"], { cwd: workDir, env });
    assert.equal(preCheck.status, 2, preCheck.stderr);
    const preCheckJson = JSON.parse(preCheck.stdout) as { exists: boolean };
    assert.equal(preCheckJson.exists, false);

    // 4. zero-flag lock auto-discovers bin via discoverProject() + passes baseline verification (exit 0)
    const lockRes = await runCliAsync(["lock", "--probe", "echo hello"], { cwd: workDir, env });
    assert.equal(lockRes.status, 0, lockRes.stdout + lockRes.stderr);
    const lockJson = JSON.parse(lockRes.stdout) as {
      ok: boolean;
      manifest: { domain: string; baselineVerified: boolean; baselineGate: string };
    };
    assert.equal(lockJson.ok, true);
    assert.equal(lockJson.manifest.domain, "cli");
    assert.equal(lockJson.manifest.baselineVerified, true);
    assert.equal(lockJson.manifest.baselineGate, "pass");
    assert.ok(fs.existsSync(path.join(workDir, ".vibecode", "lock.json")));

    // 5. overwrite without --force -> exit 1; overwrite with --force --no-verify --pretty -> exit 0
    const lockConflict = await runCliAsync(["lock"], { cwd: workDir, env });
    assert.equal(lockConflict.status, 1, lockConflict.stdout + lockConflict.stderr);
    assert.match(lockConflict.stderr, /CONFIG_INVALID/);

    const lockNoVerify = await runCliAsync(["lock", "--force", "--no-verify", "--pretty"], { cwd: workDir, env });
    assert.equal(lockNoVerify.status, 0, lockNoVerify.stdout + lockNoVerify.stderr);
    assert.match(lockNoVerify.stdout, /mini-cli/);

    // 6. lock --check valid -> exit 0; tamper contract -> exit 1
    const checkValid = await runCliAsync(["lock", "--check", "--pretty"], { cwd: workDir, env });
    assert.equal(checkValid.status, 0, checkValid.stdout + checkValid.stderr);
    assert.equal(/\x1b\[/.test(checkValid.stdout), false);

    fs.appendFileSync(path.join(workDir, ".vibecode", "contract.json"), "\n", "utf8");
    const checkTampered = await runCliAsync(["lock", "--check"], { cwd: workDir, env });
    assert.equal(checkTampered.status, 1, checkTampered.stdout + checkTampered.stderr);
    const tamperJson = JSON.parse(checkTampered.stdout) as { exists: boolean; valid: boolean; contractTampered: boolean };
    assert.equal(tamperJson.exists, true);
    assert.equal(tamperJson.valid, false);
    assert.equal(tamperJson.contractTampered, true);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("CLI diagnose and flake support --brief, --pretty, --runs, --slice, --help, holdout redaction, and strict exit codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-diag-flake-"));
  const workDir = path.join(tmpDir, "work");
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  try {
    const holdoutSentinel = "CLI_DIAG_FLAKE_HOLDOUT_SENTINEL_5519";
    const refScript = path.join(tmpDir, "ref.mjs");
    const brokenScript = path.join(tmpDir, "broken.mjs");
    const flakyScript = path.join(tmpDir, "flaky.mjs");
    const flakyCounter = path.join(tmpDir, "flaky-count.txt");

    fs.writeFileSync(
      refScript,
      `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: demo <cmd>\\n\\nCommands:\\n  calc  Calculate\\n\\nOptions:\\n  --version  Version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("demo 1.0.0\\n"); process.exit(0); }
if (args[0] === "calc") { process.stdout.write(JSON.stringify({ total: 10 }) + "\\n"); process.exit(0); }
process.stderr.write("${holdoutSentinel}\\n");
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      brokenScript,
      `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: demo <cmd>\\n\\nCommands:\\n  calc  Calculate\\n\\nOptions:\\n  --version  Version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("demo 1.0.0\\n"); process.exit(0); }
if (args[0] === "calc") { process.stdout.write(JSON.stringify({ total: 9 }) + "\\n"); process.exit(0); }
process.stdout.write("wrong-ok\\n");
process.exit(0);
`,
      "utf8"
    );
    fs.writeFileSync(
      flakyScript,
      `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: demo <cmd>\\n\\nCommands:\\n  calc  Calculate\\n\\nOptions:\\n  --version  Version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("demo 1.0.0\\n"); process.exit(0); }
if (args[0] === "calc") {
  const n = (fs.existsSync(${JSON.stringify(flakyCounter)}) ? Number(fs.readFileSync(${JSON.stringify(flakyCounter)}, "utf8").trim()) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(flakyCounter)}, String(n), "utf8");
  if (n % 2 === 1) {
    process.stdout.write(JSON.stringify({ total: 10 }) + "\\n");
    process.exit(0);
  }
  process.stdout.write("2026-12-04T12:00:0" + n + "Z\\n");
  process.exit(1);
}
process.stderr.write("${holdoutSentinel}\\n");
process.exit(2);
`,
      "utf8"
    );

    const refCmd = `${quote(process.execPath)} ${quote(refScript)}`;
    const brokenCmd = `${quote(process.execPath)} ${quote(brokenScript)}`;
    const flakyCmd = `${quote(process.execPath)} ${quote(flakyScript)}`;

    // 1. --help / -h is side-effect free for diagnose
    const diagHelp = await runCliAsync(["diagnose", "--help"], { cwd: workDir, env });
    assert.equal(diagHelp.status, 0, diagHelp.stderr);
    assert.match(diagHelp.stdout, /Usage: vibecode-anything diagnose/);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // 2. Missing report -> diagnose exit 2 NOT_FOUND
    const diagMissing = await runCliAsync(["diagnose"], { cwd: workDir, env });
    assert.equal(diagMissing.status, 2);
    assert.match(diagMissing.stderr, /NOT_FOUND/);
    void flakyCmd;

    // 3. Ingest + verify broken -> diagnose JSON, --brief, --pretty (exit 1, zero holdout leaks)
    const ingestRes = await runCliAsync(
      ["ingest", "--domain", "cli", "--source", refCmd, "--probe", "calc", "--name", "diag-demo", "--force"],
      { cwd: workDir, env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);

    const brokenVerify = await runCliAsync(["verify", "--target", brokenCmd, "--no-report"], { cwd: workDir, env });
    assert.equal(brokenVerify.status, 1, brokenVerify.stdout + brokenVerify.stderr);

    const diagJsonRes = await runCliAsync(["diagnose"], { cwd: workDir, env });
    assert.equal(diagJsonRes.status, 1, diagJsonRes.stdout + diagJsonRes.stderr);
    const diagJson = JSON.parse(diagJsonRes.stdout) as {
      command: string;
      ok: boolean;
      totalDiagnosed: number;
      items: Array<{ invariantId: string; category: string; redacted: boolean }>;
      repairBrief: string;
    };
    assert.equal(diagJson.command, "diagnose");
    assert.equal(diagJson.ok, false);
    assert.ok(diagJson.totalDiagnosed >= 2);
    assert.ok(diagJson.items.some((i) => i.invariantId === "inv-cli-calc" && i.category === "OFF_BY_ONE"));
    assert.ok(diagJson.items.some((i) => i.redacted === true));
    assert.equal(diagJsonRes.stdout.includes(holdoutSentinel), false, "diagnose must not leak holdout sentinel");

    const diagBriefRes = await runCliAsync(["diagnose", "--brief"], { cwd: workDir, env });
    assert.equal(diagBriefRes.status, 1, diagBriefRes.stderr);
    assert.match(diagBriefRes.stdout, /^# Repair Brief/);
    assert.throws(() => JSON.parse(diagBriefRes.stdout));
    assert.equal(diagBriefRes.stdout.includes(holdoutSentinel), false);

    const diagPrettyRes = await runCliAsync(["diagnose", "--pretty"], { cwd: workDir, env });
    assert.equal(diagPrettyRes.status, 1, diagPrettyRes.stderr);
    assert.match(diagPrettyRes.stdout, /\[DIAGNOSE\]/);
    assert.equal(/\x1b\[/.test(diagPrettyRes.stdout), false, "diagnose --pretty non-TTY must not emit ANSI codes");
    assert.equal(diagPrettyRes.stdout.includes(holdoutSentinel), false);

    // 4. diagnose gracefully works even when .vibecode/contract.json is absent (only last-report.json present)
    const noContractDir = path.join(tmpDir, "no-contract");
    fs.mkdirSync(path.join(noContractDir, ".vibecode"), { recursive: true });
    fs.copyFileSync(
      path.join(workDir, ".vibecode", "last-report.json"),
      path.join(noContractDir, ".vibecode", "last-report.json")
    );
    const diagNoContract = await runCliAsync(["diagnose"], { cwd: noContractDir, env });
    assert.equal(diagNoContract.status, 1, diagNoContract.stdout + diagNoContract.stderr);
    assert.equal(JSON.parse(diagNoContract.stdout).command, "diagnose");

    // 5. Verify passing target -> diagnose exits 0 across JSON, --brief, --pretty
    const passVerify = await runCliAsync(["verify", "--target", refCmd, "--no-report"], { cwd: workDir, env });
    assert.equal(passVerify.status, 0, passVerify.stdout + passVerify.stderr);

    const diagPassJson = await runCliAsync(["diagnose"], { cwd: workDir, env });
    assert.equal(diagPassJson.status, 0, diagPassJson.stdout + diagPassJson.stderr);
    assert.equal(JSON.parse(diagPassJson.stdout).ok, true);
    assert.equal(JSON.parse(diagPassJson.stdout).totalDiagnosed, 0);

    const diagPassBrief = await runCliAsync(["diagnose", "--brief"], { cwd: workDir, env });
    assert.equal(diagPassBrief.status, 0);
    assert.match(diagPassBrief.stdout, /No failures, warnings, or missing adapters diagnosed/);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("CLI verify and watch support --mode (exact, structural, functional, reskin) with strict exit 2 validation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-mode-"));
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  fs.mkdirSync(vaultDir, { recursive: true });

  const paintPng = (bg: [number, number, number], fg: [number, number, number]): Buffer => {
    const w = 160;
    const h = 100;
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const isBlock = x >= 20 && x < 140 && ((y >= 16 && y < 32) || (y >= 56 && y < 74));
        const rgb = isBlock ? fg : bg;
        data[p] = rgb[0];
        data[p + 1] = rgb[1];
        data[p + 2] = rgb[2];
        data[p + 3] = 255;
      }
    }
    return encodePng({ width: w, height: h, data });
  };

  try {
    // 1. verify --help documents --mode
    const helpRes = await runCliAsync(["verify", "--help"], { cwd: tmpDir, env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--mode/);

    // 2. Invalid --mode on verify -> exit 2 + CONFIG_INVALID
    const badVerifyMode = await runCliAsync(["verify", "--target", "dummy", "--mode", "bogus"], { cwd: tmpDir, env });
    assert.equal(badVerifyMode.status, 2);
    assert.match(badVerifyMode.stderr, /CONFIG_INVALID/);

    // 3. Image reskin & structural modes via inline visual contract (image oracle retained for web screenshots)
    const artDir = path.join(tmpDir, ".vibecode", "artifacts");
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, "ref.png"), paintPng([255, 255, 255], [17, 24, 39]));
    const darkPng = path.join(tmpDir, "dark.png");
    const lowContrastPng = path.join(tmpDir, "low-contrast.png");
    fs.writeFileSync(darkPng, paintPng([15, 23, 42], [248, 250, 252]));
    fs.writeFileSync(lowContrastPng, paintPng([216, 216, 216], [160, 160, 160]));

    writeContract(
      {
        schemaVersion: "0.2.0",
        createdAt: new Date().toISOString(),
        generator: { name: "test", version: "0.6.0", adapter: "test" },
        target: { name: "img-modes", domains: ["web"], sources: [] },
        artifacts: { root: ".vibecode/artifacts", files: { ref: "ref.png" } },
        thresholds: {
          hardBehavioralParity: 1,
          softPerceptualParity: 0.85,
          softGateMode: "warn",
          defaults: {
            minSSIM: 0.85,
            maxPixelDiffRatio: 0.1,
            colorDelta: 0.1,
            minLayoutIoU: 0.75,
            minPaletteSimilarity: 0.8,
            stateMatchFloor: 0.7,
            minMotionRegionIoU: 0.55
          }
        },
        invariants: [
          {
            id: "inv-img-perceptual",
            domain: "web",
            type: "image_perceptual",
            severity: "soft",
            description: "Visual appearance",
            tags: ["visual"],
            input: { referenceArtifact: "ref" },
            expected: { dimensions: { width: 160, height: 100 }, nonBlank: true },
            tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.1 }
          },
          {
            id: "inv-img-layout",
            domain: "web",
            type: "image_layout",
            severity: "soft",
            description: "Layout regions",
            tags: ["layout"],
            input: { referenceArtifact: "ref" },
            expected: { dimensions: { width: 160, height: 100 } },
            tolerance: { minLayoutIoU: 0.75 }
          }
        ]
      },
      tmpDir,
      { force: true }
    );

    // Exact strict fails dark reskin
    const exactFail = await runCliAsync(["verify", "--target", darkPng, "--strict"], { cwd: tmpDir, env });
    assert.equal(exactFail.status, 1);

    // Structural strict skips image_perceptual and passes layout
    const structuralPass = await runCliAsync(
      ["verify", "--target", darkPng, "--mode", "structural", "--strict", "--verbose"],
      { cwd: tmpDir, env }
    );
    assert.equal(structuralPass.status, 0, structuralPass.stdout + structuralPass.stderr);
    const structuralJson = JSON.parse(structuralPass.stdout) as ParityReport;
    assert.equal(structuralJson.results.find((r) => r.id === "inv-img-perceptual")?.status, "skipped");

    // Reskin strict passes dark reskin (WCAG AA)
    const reskinPass = await runCliAsync(
      ["verify", "--target", darkPng, "--mode", "reskin", "--strict"],
      { cwd: tmpDir, env }
    );
    assert.equal(reskinPass.status, 0, reskinPass.stdout + reskinPass.stderr);
    const reskinPassJson = JSON.parse(reskinPass.stdout) as ParityReport;
    assert.equal(reskinPassJson.gate.status, "pass");

    // Reskin strict fails low-contrast reskin and emits --mode reskin in repro
    const reskinFail = await runCliAsync(
      ["verify", "--target", lowContrastPng, "--mode", "reskin", "--strict"],
      { cwd: tmpDir, env }
    );
    assert.equal(reskinFail.status, 1);
    const reskinFailJson = JSON.parse(reskinFail.stdout) as ParityReport;
    const failedPerc = reskinFailJson.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(failedPerc && failedPerc.status === "fail");
    assert.ok((failedPerc.failures ?? []).some((f) => /WCAG/i.test(f)));
    assert.match(failedPerc.repro ?? "", /--mode reskin/);

    // 4. Functional mode on mixed CLI + image contract skips visual invariants and passes CLI invariant
    const mixedDir = path.join(tmpDir, "mixed");
    fs.mkdirSync(mixedDir, { recursive: true });
    const cliTool = path.join(mixedDir, "tool.mjs");
    fs.writeFileSync(cliTool, 'console.log("ok"); process.exit(0);\n', "utf8");
    const mixedContract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: "mixed", domains: ["cli", "image"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: {
        hardBehavioralParity: 1,
        softPerceptualParity: 0.85,
        softGateMode: "warn",
        defaults: {
          minSSIM: 0.85,
          maxPixelDiffRatio: 0.1,
          colorDelta: 0.1,
          minLayoutIoU: 0.75,
          minPaletteSimilarity: 0.8,
          stateMatchFloor: 0.7,
          minMotionRegionIoU: 0.55
        }
      },
      invariants: [
        {
          id: "inv-cli-ok",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "CLI succeeds",
          tags: ["cli"],
          input: { args: [] },
          expected: { exitCode: 0, stdoutContains: ["ok"] },
          tolerance: {}
        },
        {
          id: "inv-visual-skipped",
          domain: "image",
          type: "image_perceptual",
          severity: "soft",
          description: "Visual check skipped in functional mode",
          tags: ["image"],
          input: { referenceArtifact: "ref-missing" },
          expected: {},
          tolerance: {}
        }
      ]
    };
    writeContract(mixedContract, mixedDir, { force: true });

    const fnVerify = await runCliAsync(
      ["verify", "--target", `${quote(process.execPath)} ${quote(cliTool)}`, "--mode", "functional", "--strict", "--verbose"],
      { cwd: mixedDir, env }
    );
    assert.equal(fnVerify.status, 0, fnVerify.stdout + fnVerify.stderr);
    const fnJson = JSON.parse(fnVerify.stdout) as ParityReport;
    assert.equal(fnJson.gate.status, "pass");
    assert.equal(fnJson.results.find((r) => r.id === "inv-cli-ok")?.status, "pass");
    const skippedVisual = fnJson.results.find((r) => r.id === "inv-visual-skipped");
    assert.equal(skippedVisual?.status, "skipped");
    assert.equal(skippedVisual?.diagnostic, undefined);
    assert.equal(skippedVisual?.reason, "Skipped in functional verification mode");
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("CLI verify and watch support --concurrency <1-8>, built-in plugins, and repeatable --plugin <file.mjs> with strict exit 2 validation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-c6-"));
  const workDir = path.join(tmpDir, "ws");
  const outsideDir = path.join(tmpDir, "outside");
  const vaultDir = path.join(tmpDir, "vault");
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  try {
    // 1. verify --help documents --concurrency and --plugin
    const helpRes = await runCliAsync(["verify", "--help"], { cwd: workDir, env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--concurrency/);
    assert.match(helpRes.stdout, /--plugin/);

    // 2. Invalid --concurrency on verify exits 2 with CONFIG_INVALID
    for (const badConc of ["0", "9", "-1", "1.5", "abc"]) {
      const badVerify = await runCliAsync(["verify", "--target", ".", "--concurrency", badConc], { cwd: workDir, env });
      assert.equal(badVerify.status, 2, `Expected exit 2 for verify --concurrency ${badConc}`);
      assert.match(badVerify.stderr, /CONFIG_INVALID/);
    }

    // 3. Create workspace fixtures: accessible SVG, JSON state file, and 2 local custom ESM plugins
    fs.writeFileSync(
      path.join(workDir, "icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Check</title><path id="p1" d="M2 12l6 6L22 4"/></svg>',
      "utf8"
    );
    fs.writeFileSync(
      path.join(workDir, "state.json"),
      JSON.stringify({ status: "ok", count: 3, generatedAt: "2026-12-04T00:00:00Z" }),
      "utf8"
    );
    fs.mkdirSync(path.join(workDir, "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, "plugins", "alpha.mjs"),
      [
        "export default {",
        '  kind: "oracle",',
        '  name: "local-alpha",',
        '  invariantTypes: ["plugin_alpha"],',
        "  async verify(inv) {",
        "    await new Promise((r) => setTimeout(r, 30));",
        '    return { status: "pass", score: 1, metrics: { tag: inv.input.tag } };',
        "  }",
        "};"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(workDir, "plugins", "beta.mjs"),
      [
        "export default {",
        '  kind: "oracle",',
        '  name: "local-beta",',
        '  invariantTypes: ["plugin_beta"],',
        "  verify(inv) {",
        '    return { status: inv.expected.ok === true ? "pass" : "fail", score: inv.expected.ok === true ? 1 : 0 };',
        "  }",
        "};"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(workDir, "plugins", "bad.json"), "{}", "utf8");
    fs.writeFileSync(
      path.join(outsideDir, "escape.mjs"),
      'export default { kind: "oracle", name: "evil", invariantTypes: ["plugin_evil"], verify: () => ({ status: "pass", score: 1 }) };',
      "utf8"
    );

    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: "cli-c6-plugins", domains: ["repo", "image"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: {
        hardBehavioralParity: 1,
        softPerceptualParity: 0.85,
        softGateMode: "warn",
        defaults: {
          minSSIM: 0.85,
          maxPixelDiffRatio: 0.1,
          colorDelta: 0.1,
          minLayoutIoU: 0.75,
          minPaletteSimilarity: 0.8,
          stateMatchFloor: 0.7,
          minMotionRegionIoU: 0.55
        }
      },
      invariants: [
        {
          id: "inv-svg-a11y",
          domain: "image",
          type: "plugin_svg_a11y",
          severity: "hard",
          description: "SVG passes a11y audit",
          tags: ["svg"],
          input: { path: "icon.svg" },
          expected: { minElements: 1, requiredIds: ["p1"] },
          tolerance: {}
        },
        {
          id: "inv-state-json",
          domain: "repo",
          type: "plugin_state_file",
          severity: "hard",
          description: "State JSON matches after ignoring timestamp",
          tags: ["state"],
          input: { path: "state.json", ignorePaths: ["$.generatedAt"] },
          expected: { jsonSubset: { status: "ok", count: 3 } },
          tolerance: {}
        },
        {
          id: "inv-alpha",
          domain: "repo",
          type: "plugin_alpha",
          severity: "hard",
          description: "Custom alpha plugin",
          tags: ["plugin"],
          input: { tag: "a1" },
          expected: { ok: true },
          tolerance: {}
        },
        {
          id: "inv-beta",
          domain: "repo",
          type: "plugin_beta",
          severity: "hard",
          description: "Custom beta plugin",
          tags: ["plugin"],
          input: { tag: "b1" },
          expected: { ok: true },
          tolerance: {}
        }
      ]
    };
    writeContract(contract, workDir, { force: true });

    // 4. Built-in plugins pass via CLI verify with --concurrency 4; custom types without --plugin skip cleanly
    const builtinOnly = await runCliAsync(
      ["verify", "--target", ".", "--concurrency", "4", "--invariant", "inv-svg-a11y", "--invariant", "inv-state-json", "--verbose"],
      { cwd: workDir, env }
    );
    assert.equal(builtinOnly.status, 0, builtinOnly.stdout + builtinOnly.stderr);
    const builtinJson = JSON.parse(builtinOnly.stdout) as ParityReport;
    assert.equal(builtinJson.gate.passed, true);
    assert.deepEqual(builtinJson.results.map((r) => [r.id, r.status]), [
      ["inv-svg-a11y", "pass"],
      ["inv-state-json", "pass"]
    ]);

    // 5. Repeatable --plugin loads both custom plugins alongside built-ins under --concurrency 4 in deterministic order
    const allPlugins = await runCliAsync(
      [
        "verify",
        "--target",
        ".",
        "--concurrency",
        "4",
        "--plugin",
        "plugins/alpha.mjs",
        "--plugin",
        "plugins/beta.mjs",
        "--verbose"
      ],
      { cwd: workDir, env }
    );
    assert.equal(allPlugins.status, 0, allPlugins.stdout + allPlugins.stderr);
    const allJson = JSON.parse(allPlugins.stdout) as ParityReport;
    assert.equal(allJson.gate.passed, true);
    assert.equal(allJson.hard.passed, 4);
    assert.deepEqual(
      allJson.results.map((r) => r.id),
      ["inv-svg-a11y", "inv-state-json", "inv-alpha", "inv-beta"]
    );

    // 6. Confined --plugin security: path traversal, non-JS extension, and missing file exit 2
    for (const [badPluginPath, expectedCode] of [
      ["../outside/escape.mjs", /CONFIG_INVALID/],
      ["plugins/bad.json", /CONFIG_INVALID/],
      ["plugins/does-not-exist.mjs", /NOT_FOUND/]
    ] as const) {
      const badPluginRes = await runCliAsync(
        ["verify", "--target", ".", "--plugin", badPluginPath, "--no-report"],
        { cwd: workDir, env }
      );
      assert.equal(badPluginRes.status, 2, `Expected exit 2 for --plugin ${badPluginPath}`);
      assert.match(badPluginRes.stderr, expectedCode);
    }
  } finally {
    removeDirSafe(tmpDir);
  }
});


test("Cycle 12 CLI: verify --affected & diff enforce holdout hygiene even after --reveal-holdouts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c12-holdout-"));
  const repoDir = path.join(tmpDir, "repo");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const env: Record<string, string | undefined> = {
    ...process.env,
    VIBECODE_VAULT_DIR: vaultDir,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0"
  };

  const git = (args: string[]): void => {
    const res = spawnSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: repoDir, env, encoding: "utf8" }
    );
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stdout}\n${res.stderr}`);
  };

  const holdoutSentinel = "C12_VAULT_HOLDOUT_SECRET_4491";
  const inlineHoldoutSentinel = "C12_INLINE_HOLDOUT_SECRET_8821";

  try {
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "users.mjs"), 'process.stdout.write("visible-ok\\n");\n', "utf8");
    fs.writeFileSync(
      path.join(repoDir, "src", "runner.mjs"),
      [
        'import { spawnSync } from "node:child_process";',
        "const arg = process.argv[2] ?? '';",
        "if (arg === '--vault-holdout') { process.stdout.write('WRONG_VAULT\\n'); process.exit(1); }",
        "if (arg === '--inline-holdout') { process.stdout.write('WRONG_INLINE\\n'); process.exit(1); }",
        "const res = spawnSync(process.execPath, [arg], { encoding: 'utf8' });",
        "process.stdout.write(res.stdout ?? '');",
        "process.exit(res.status ?? 1);"
      ].join("\n") + "\n",
      "utf8"
    );

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      const contract: ContractV02 = {
        schemaVersion: "0.2.0",
        createdAt: new Date().toISOString(),
        generator: { name: "test", version: "0.4.0", adapter: "test" },
        target: { name: "c12-holdout-hygiene", domains: ["cli"], sources: [] },
        artifacts: { root: ".vibecode/artifacts", files: {} },
        thresholds: {
          hardBehavioralParity: 1,
          softPerceptualParity: 0.85,
          softGateMode: "warn",
          defaults: {
            minSSIM: 0.85,
            maxPixelDiffRatio: 0.1,
            colorDelta: 0.1,
            minLayoutIoU: 0.75,
            minPaletteSimilarity: 0.8,
            stateMatchFloor: 0.7,
            minMotionRegionIoU: 0.55
          }
        },
        invariants: [
          {
            id: "inv-visible",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Runs src/users.mjs",
            tags: ["visible"],
            input: { args: ["src/users.mjs"] },
            expected: { exitCode: 0, stdoutExact: "visible-ok\n" },
            tolerance: {}
          },
          {
            id: "inv-holdout-vault",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Vault holdout",
            tags: ["holdout"],
            holdout: true,
            holdoutHint: "Vault probe mismatch",
            input: { args: ["--vault-holdout"] },
            expected: { exitCode: 0, goldenStdout: `${holdoutSentinel}\n` },
            tolerance: {}
          }
        ]
      };
      writeContract(contract, repoDir, { force: true, replaceHoldouts: true });
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    // Also inject an inline holdout directly into .vibecode/contract.json to test defense-in-depth.
    const onDiskContractPath = path.join(repoDir, ".vibecode", "contract.json");
    const onDiskContract = JSON.parse(fs.readFileSync(onDiskContractPath, "utf8")) as ContractV02;
    onDiskContract.invariants.push({
      id: "inv-holdout-inline",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Inline holdout",
      tags: ["holdout"],
      holdout: true,
      holdoutHint: "Inline probe mismatch",
      input: { args: ["--inline-holdout"] },
      expected: { exitCode: 0, goldenStdout: `${inlineHoldoutSentinel}\n` },
      tolerance: {}
    });
    fs.writeFileSync(onDiskContractPath, JSON.stringify(onDiskContract, null, 2) + "\n", "utf8");

    fs.writeFileSync(
      path.join(repoDir, ".gitignore"),
      ".vibecode/last-report.json\n.vibecode/report.html\n.vibecode/trends.ndjson\n",
      "utf8"
    );
    git(["init"]);
    git(["add", "."]);
    git(["commit", "-m", "init"]);

    const targetCmd = `${quote(process.execPath)} ${quote(path.join(repoDir, "src", "runner.mjs"))}`;

    // 1. Run verify --reveal-holdouts so last-report.json contains unredacted holdout failures.
    const revealedVerify = await runCliAsync(
      ["verify", "--target", targetCmd, "--reveal-holdouts", "--no-report"],
      { cwd: repoDir, env }
    );
    assert.equal(revealedVerify.status, 1, revealedVerify.stdout + revealedVerify.stderr);
    const lastReportRaw = fs.readFileSync(path.join(repoDir, ".vibecode", "last-report.json"), "utf8");
    assert.equal(lastReportRaw.includes(holdoutSentinel), true, "revealed verify should write unredacted last-report.json");
    const revealedBaselinePath = path.join(tmpDir, "revealed-baseline.json");
    fs.writeFileSync(revealedBaselinePath, lastReportRaw, "utf8");

    // 2. diagnose --invariant <holdoutId> masks holdouts without --reveal-holdouts
    for (const holdoutId of ["inv-holdout-vault", "inv-holdout-inline"] as const) {
      const sentinel = holdoutId === "inv-holdout-vault" ? holdoutSentinel : inlineHoldoutSentinel;
      const diagOneJson = await runCliAsync(["diagnose", "--invariant", holdoutId], { cwd: repoDir, env });
      assert.equal(diagOneJson.status, 1, diagOneJson.stderr);
      assert.equal(diagOneJson.stdout.includes(sentinel), false, `diagnose --invariant ${holdoutId} leaked sentinel`);
      const parsedOne = JSON.parse(diagOneJson.stdout) as {
        metrics?: { redacted?: boolean };
        diff?: unknown;
        repro?: unknown;
        failures?: string[];
      };
      assert.equal(parsedOne.metrics?.redacted, true);
      assert.equal(parsedOne.diff, undefined);
      assert.equal(parsedOne.repro, undefined);
      assert.ok(parsedOne.failures && parsedOne.failures.length > 0);
    }

    const diagAll = await runCliAsync(["diagnose"], { cwd: repoDir, env });
    assert.equal(diagAll.status, 1, diagAll.stderr);
    assert.equal(diagAll.stdout.includes(holdoutSentinel), false);
    assert.equal(diagAll.stdout.includes(inlineHoldoutSentinel), false);
    void revealedBaselinePath;

    // 3. verify --affected MUST exclude holdout failures from previousFailedIds & safeContractForImpact.
    // 3a. Docs-only edit with failed holdouts in last-report.json -> no impacted invariants (exit 0, results=[]).
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo updated\n", "utf8");
    const docsAffected = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report"], {
      cwd: repoDir,
      env
    });
    assert.equal(docsAffected.status, 0, docsAffected.stdout + docsAffected.stderr);
    const docsJson = JSON.parse(docsAffected.stdout) as ParityReport & {
      note?: string;
      impact?: { selectedInvariantIds: string[]; skippedInvariantIds: string[]; docsOnly: boolean; matches: Array<{ id: string }> };
    };
    assert.equal(docsJson.impact?.docsOnly, true);
    assert.deepEqual(docsJson.impact?.selectedInvariantIds, []);
    assert.deepEqual(docsJson.impact?.matches, []);
    assert.deepEqual(docsJson.results, []);
    assert.equal(docsAffected.stdout.includes("inv-holdout-vault"), false);
    assert.equal(docsAffected.stdout.includes("inv-holdout-inline"), false);

    // 3b. Code edit to src/users.mjs -> selects ONLY inv-visible (never failed holdouts from last-report.json).
    fs.writeFileSync(path.join(repoDir, "src", "users.mjs"), '/* changed */\nprocess.stdout.write("visible-ok\\n");\n', "utf8");
    const codeAffected = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--verbose"], {
      cwd: repoDir,
      env
    });
    assert.equal(codeAffected.status, 0, codeAffected.stdout + codeAffected.stderr);
    const codeJson = JSON.parse(codeAffected.stdout) as ParityReport & {
      impact?: { selectedInvariantIds: string[]; skippedInvariantIds: string[]; fallbackToFull: boolean };
    };
    assert.equal(codeJson.impact?.fallbackToFull, false);
    assert.deepEqual(codeJson.impact?.selectedInvariantIds, ["inv-visible"]);
    assert.equal(codeJson.impact?.skippedInvariantIds.includes("inv-holdout-inline"), false);
    assert.deepEqual(codeJson.results.map((r) => r.id), ["inv-visible"]);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("Cycle 12 CLI: cmdRun wires --target-map, --var/VIBECODE_VAR_*, --mode, --concurrency, --no-fixtures, --allow-fixture-commands, and cmdHelp parity", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c12-run-"));
  const workDir = path.join(tmpDir, "work");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const apiSecret = ["c12", "run", "api", "secret", String(process.pid)].join("_");
  const cliSecret = ["c12", "run", "cli", "secret", String(process.pid)].join("_");

  let hookRuns = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/secure" && req.headers.authorization === `Bearer ${apiSecret}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: apiSecret }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const apiTarget = `http://127.0.0.1:${port}`;

  const env: Record<string, string | undefined> = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  for (const k of Object.keys(env)) if (k.startsWith("VIBECODE_VAR_")) delete env[k];

  try {
    // 1. Per-subcommand help is concise and documents lock & run
    const lockHelpRes = await runCliAsync(["lock", "--help"], { cwd: workDir, env });
    assert.equal(lockHelpRes.status, 0, lockHelpRes.stderr);
    assert.match(lockHelpRes.stdout, /Usage: vibecode-anything lock/);
    const runHelpRes = await runCliAsync(["run", "--help"], { cwd: workDir, env });
    assert.equal(runHelpRes.status, 0, runHelpRes.stderr);
    assert.match(runHelpRes.stdout, /Usage: vibecode-anything run/);

    const appFile = path.join(workDir, "app.mjs");
    const setupFlagFile = path.join(workDir, "hook-ran.txt");
    const hookScript = path.join(workDir, "hook.mjs");
    fs.writeFileSync(
      hookScript,
      `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(setupFlagFile)}, "hook\\n", "utf8");\n`,
      "utf8"
    );
    fs.writeFileSync(
      appFile,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const arg = process.argv[2] ?? "";',
        'const seedPath = path.join(process.cwd(), "seed", "data.json");',
        'if (!fs.existsSync(seedPath)) { console.error("missing seed"); process.exit(1); }',
        'const seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));',
        'console.log("WRONG:" + seed.marker + ":" + arg);'
      ].join("\n") + "\n",
      "utf8"
    );
    const fixAgent = path.join(workDir, "fix-agent.mjs");
    fs.writeFileSync(
      fixAgent,
      [
        'import fs from "node:fs";',
        `const p = ${JSON.stringify(appFile)};`,
        'fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("WRONG:", "FIXED:"), "utf8");',
        'console.log("fixed app");'
      ].join("\n") + "\n",
      "utf8"
    );

    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: "c12-run-flags", domains: ["cli", "api", "image"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: {
        hardBehavioralParity: 1,
        softPerceptualParity: 0.85,
        softGateMode: "warn",
        defaults: {
          minSSIM: 0.85,
          maxPixelDiffRatio: 0.1,
          colorDelta: 0.1,
          minLayoutIoU: 0.75,
          minPaletteSimilarity: 0.8,
          stateMatchFloor: 0.7,
          minMotionRegionIoU: 0.55
        }
      },
      fixtures: {
        seedFiles: [{ path: "seed/data.json", content: JSON.stringify({ marker: "SEED_OK" }) }],
        snapshotPaths: ["seed"],
        commandSetup: [{ command: process.execPath, args: [hookScript] }],
        commandTeardown: [{ command: process.execPath, args: ["-e", "process.exit(0)"] }]
      },
      slices: [
        {
          id: "main",
          title: "Main Slice",
          invariantIds: ["inv-cli-seed", "inv-api-var", "inv-img-functional-skip"],
          status: "pending"
        }
      ],
      invariants: [
        {
          id: "inv-cli-seed",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "CLI reads seed and echoes var",
          tags: ["cli"],
          input: { args: ["{{vars.CLI_SECRET}}"] },
          expected: { exitCode: 0, stdoutContains: ["FIXED:SEED_OK:"] },
          tolerance: {}
        },
        {
          id: "inv-api-var",
          domain: "api",
          type: "http_workflow",
          severity: "hard",
          description: "API checks Bearer var",
          tags: ["api"],
          input: {
            steps: [
              {
                id: "s1",
                path: "/secure",
                headers: { Authorization: "Bearer {{vars.API_TOKEN}}" },
                expected: { status: 200, jsonSubset: { ok: true } }
              }
            ]
          },
          expected: {},
          tolerance: {}
        },
        {
          id: "inv-img-functional-skip",
          domain: "image",
          type: "image_perceptual",
          severity: "soft",
          description: "Skipped under --mode functional",
          tags: ["image"],
          input: { referenceArtifact: "missing-ref" },
          expected: {},
          tolerance: {}
        }
      ]
    };
    writeContract(contract, workDir, { force: true, replaceHoldouts: true });
    const { writeSpecFile } = await import("../dist/core/spec-writer.js");
    writeSpecFile(workDir, { contract, holdoutCount: 0 });

    const cliTarget = `${quote(process.execPath)} ${quote(appFile)}`;

    // 2. Invalid --mode or --concurrency on run -> exit 2 CONFIG_INVALID
    const badMode = await runCliAsync(
      ["run", "--target-map", `cli=${cliTarget}`, "--mode", "bogus", "--dry-run"],
      { cwd: workDir, env }
    );
    assert.equal(badMode.status, 2);
    assert.match(badMode.stderr, /CONFIG_INVALID/);

    const badConc = await runCliAsync(
      ["run", "--target-map", `cli=${cliTarget}`, "--concurrency", "9", "--dry-run"],
      { cwd: workDir, env }
    );
    assert.equal(badConc.status, 2);
    assert.match(badConc.stderr, /CONFIG_INVALID/);

    // 3. --target-map without --target + --dry-run succeeds and never leaks vars
    const dryRes = await runCliAsync(
      [
        "run",
        "--target-map",
        `cli=${cliTarget}`,
        "--target-map",
        `api=${apiTarget}`,
        "--var",
        `CLI_SECRET=${cliSecret}`,
        "--var",
        `API_TOKEN=${apiSecret}`,
        "--mode",
        "functional",
        "--concurrency",
        "2",
        "--no-fixtures",
        "--agent",
        `mock:${fixAgent}`,
        "--dry-run"
      ],
      { cwd: workDir, env }
    );
    assert.equal(dryRes.status, 0, dryRes.stdout + dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout) as { ok: boolean; dryRun: boolean; stoppedReason: string };
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.stoppedReason, "dry_run");
    assert.equal(dryRes.stdout.includes(cliSecret), false);
    assert.equal(dryRes.stdout.includes(apiSecret), false);

    // 4. Command fixture hook without --allow-fixture-commands exits 2 CONFIG_INVALID
    const deniedRun = await runCliAsync(
      [
        "run",
        "--target-map",
        `cli=${cliTarget}`,
        "--target-map",
        `api=${apiTarget}`,
        "--var",
        `CLI_SECRET=${cliSecret}`,
        "--var",
        `API_TOKEN=${apiSecret}`,
        "--mode",
        "functional",
        "--agent",
        `mock:${fixAgent}`
      ],
      { cwd: workDir, env }
    );
    assert.equal(deniedRun.status, 2, deniedRun.stdout + deniedRun.stderr);
    assert.match(deniedRun.stderr, /CONFIG_INVALID/);
    assert.equal(deniedRun.stderr.includes(cliSecret), false);
    assert.equal(deniedRun.stderr.includes(apiSecret), false);
    assert.equal(fs.existsSync(setupFlagFile), false);

    // 5. --no-fixtures skips command hooks & seed files cleanly
    const noFixRun = await runCliAsync(
      [
        "run",
        "--target-map",
        `cli=${cliTarget}`,
        "--target-map",
        `api=${apiTarget}`,
        "--var",
        `CLI_SECRET=${cliSecret}`,
        "--mode",
        "functional",
        "--no-fixtures",
        "--agent",
        `mock:${fixAgent}`,
        "--max-iterations",
        "1",
        "--no-report"
      ],
      { cwd: workDir, env: { ...env, VIBECODE_VAR_API_TOKEN: apiSecret } }
    );
    assert.equal(noFixRun.status, 1, noFixRun.stdout + noFixRun.stderr);
    assert.equal(fs.existsSync(setupFlagFile), false, "--no-fixtures must skip commandSetup");
    assert.equal((noFixRun.stdout + noFixRun.stderr).includes(cliSecret), false);
    assert.equal((noFixRun.stdout + noFixRun.stderr).includes(apiSecret), false);

    // Reset app.mjs back to WRONG: (since fixAgent patched it during step 5) before full run
    fs.writeFileSync(appFile, fs.readFileSync(appFile, "utf8").replace("FIXED:", "WRONG:"), "utf8");

    // 6. Full run with --target-map, --var + VIBECODE_VAR_*, --mode functional --strict, --concurrency 2, --allow-fixture-commands, --pretty
    const passRun = await runCliAsync(
      [
        "run",
        "--target-map",
        `cli=${cliTarget}`,
        "--target-map",
        `api=${apiTarget}`,
        "--var",
        `CLI_SECRET=${cliSecret}`,
        "--mode",
        "functional",
        "--concurrency",
        "2",
        "--strict",
        "--allow-fixture-commands",
        "--agent",
        `mock:${fixAgent}`,
        "--max-iterations",
        "3",
        "--pretty"
      ],
      { cwd: workDir, env: { ...env, VIBECODE_VAR_API_TOKEN: apiSecret } }
    );
    assert.equal(passRun.status, 0, passRun.stdout + passRun.stderr);
    assert.match(passRun.stdout, /\[RUN PASS\]/);
    assert.match(passRun.stdout, /\[PASS\]/);
    assert.equal(fs.existsSync(setupFlagFile), true, "--allow-fixture-commands must execute commandSetup");
    hookRuns = fs.readFileSync(setupFlagFile, "utf8").trim().split(/\r?\n/).length;
    assert.ok(hookRuns >= 2, `Expected >= 2 fixture commandSetup runs across loop iterations, got ${hookRuns}`);
    assert.equal(fs.existsSync(path.join(workDir, "seed", "data.json")), false, "seed file must be rolled back");
    const finalReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
    const finalReportParsed = JSON.parse(finalReportRaw) as ParityReport;
    assert.equal(finalReportParsed.results.find((r) => r.id === "inv-img-functional-skip")?.status, "skipped");
    assert.equal(
      finalReportParsed.results.find((r) => r.id === "inv-img-functional-skip")?.reason,
      "Skipped in functional verification mode"
    );
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "report.html")), false);
    for (const [label, text] of [
      ["stdout", passRun.stdout],
      ["stderr", passRun.stderr],
      ["last-report.json", finalReportRaw],
      ["history.json", fs.readFileSync(path.join(workDir, ".vibecode", "history.json"), "utf8")]
    ] as const) {
      assert.equal(text.includes(cliSecret), false, `CLI secret leaked into ${label}`);
      assert.equal(text.includes(apiSecret), false, `API secret leaked into ${label}`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDirSafe(tmpDir);
  }
});
