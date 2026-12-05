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
import { startWatch } from "../dist/core/watch.js";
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

test("init creates .vibecode/contract.json and verify passes against self", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-test-"));
  try {
    const initRes = spawnSync(process.execPath, [CLI, "init", "--domain", "cli", "--source", "self"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(initRes.status, 0, initRes.stderr);
    assert.ok(fs.existsSync(path.join(tmpDir, ".vibecode", "contract.json")));

    const verifyRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", `"${process.execPath}" "${CLI}"`],
      { cwd: tmpDir, encoding: "utf8" }
    );
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    const report = JSON.parse(verifyRes.stdout);
    assert.equal(report.passed, 1);
    assert.equal(report.parity, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("doctor, watch --help/missing-target, and verify --slice update status cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cli-v03-"));
  try {
    const docRes = spawnSync(process.execPath, [CLI, "doctor"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(docRes.status, 0, docRes.stdout + docRes.stderr);
    const docReport = JSON.parse(docRes.stdout) as {
      ok: boolean;
      command: string;
      summary: { total: number; requiredFailed: number };
      checks: Array<{ id: string }>;
    };
    assert.equal(docReport.ok, true);
    assert.equal(docReport.command, "doctor");
    assert.equal(docReport.summary.total, 7);
    assert.equal(docReport.summary.requiredFailed, 0);
    assert.equal(docReport.checks.length, 7);

    const docPretty = spawnSync(process.execPath, [CLI, "doctor", "--pretty"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(docPretty.status, 0, docPretty.stdout + docPretty.stderr);
    assert.match(docPretty.stdout, /vibecode-anything doctor/);
    assert.match(docPretty.stdout, /Environment Checks:/);
    assert.match(docPretty.stdout, /Autonomous Coding Agents/);
    assert.equal(/\x1b\[/.test(docPretty.stdout), false, "doctor --pretty non-TTY should not emit ANSI color codes");

    const watchHelp = spawnSync(process.execPath, [CLI, "watch", "--help"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(watchHelp.status, 0, watchHelp.stderr);
    assert.match(watchHelp.stdout, /vibecode-anything v0\.5\.0/);
    assert.match(watchHelp.stdout, /watch --target/);

    const watchNoTarget = spawnSync(process.execPath, [CLI, "watch"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(watchNoTarget.status, 2);
    assert.match(watchNoTarget.stderr, /TARGET_MISSING/);

    const initRes = spawnSync(process.execPath, [CLI, "init", "--domain", "cli", "--source", "self"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(initRes.status, 0, initRes.stderr);

    const sliceVerify = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", `"${process.execPath}" "${CLI}"`, "--slice", "cli-core"],
      { cwd: tmpDir, encoding: "utf8" }
    );
    assert.equal(sliceVerify.status, 0, sliceVerify.stdout + sliceVerify.stderr);
    const sliceReport = JSON.parse(sliceVerify.stdout) as {
      passed: number;
      slices?: { total: number; passed: number; nextSlice: string | null };
    };
    assert.equal(sliceReport.passed, 1);
    assert.ok(sliceReport.slices && sliceReport.slices.passed === 1 && sliceReport.slices.nextSlice === null);

    const statusRes = spawnSync(process.execPath, [CLI, "status"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const status = JSON.parse(statusRes.stdout) as {
      contract: { slices?: { total: number; passed: number } };
    };
    assert.ok(status.contract.slices && status.contract.slices.total === 1 && status.contract.slices.passed === 1);

    const badSlice = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", `"${process.execPath}" "${CLI}"`, "--slice", "nonexistent"],
      { cwd: tmpDir, encoding: "utf8" }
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
      { args: ["ingest", "--domain", "video", "--source", subDir, "--crop", "bad"] },
      { args: ["ingest", "--domain", "video", "--source", subDir, "--crop", "0:10:0:0"] },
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
      brokenCmd.includes('"') && !brokenCmd.includes("'")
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

    const diffVisible = spawnSync(process.execPath, [CLI, "diff", "--invariant", "inv-cli-emit"], {
      cwd: tmpDir,
      encoding: "utf8",
      env
    });
    assert.equal(diffVisible.status, 0);
    assert.equal(JSON.parse(diffVisible.stdout).repro, visibleFail.repro);

    const diffHoldout = spawnSync(process.execPath, [CLI, "diff", "--invariant", holdoutFails[0].id], {
      cwd: tmpDir,
      encoding: "utf8",
      env
    });
    assert.equal(diffHoldout.status, 0);
    assert.equal(JSON.parse(diffHoldout.stdout).repro, undefined);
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
      [CLI, "ingest", "--domain", "video", "--source", framesDir, "--crop", "16:16:0:0", "--force"],
      { cwd: vidDir, encoding: "utf8", env }
    );
    assert.equal(vidIngest.status, 0, vidIngest.stdout + vidIngest.stderr);
    const vidContract = JSON.parse(fs.readFileSync(path.join(vidDir, ".vibecode", "contract.json"), "utf8")) as {
      target: { sources: Array<{ meta: { crop?: string } }> };
    };
    assert.equal(vidContract.target.sources[0]?.meta?.crop, "16:16:0:0");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ingest writes SPEC.md (--no-spec skips), validates --crawl-depth, wires --holdout-route, and gates --reveal-holdouts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m3-cli-"));
  const noSpecDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m3-nospec-"));
  const webDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m3-web-"));
  const vaultDir = path.join(tmpDir, "vault");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };

  const writeRefAndBroken = (dir: string): { refCmd: string; brokenCmd: string } => {
    const refScript = path.join(dir, "ref-cli.mjs");
    const brokenScript = path.join(dir, "broken-cli.mjs");
    fs.writeFileSync(
      refScript,
      `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: demo <cmd> [options]\\n\\nCommands:\\n  run  Run task\\n\\nOptions:\\n  --format <fmt>  Output format\\n  --version  Version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("demo 1.0.0\\n"); process.exit(0); }
if (args.includes("--__vibecode_unknown_flag__")) { process.stderr.write("Unknown flag\\n"); process.exit(2); }
const fmtIdx = args.indexOf("--format");
if (fmtIdx >= 0 && (args[fmtIdx + 1] === undefined || args[fmtIdx + 1].startsWith("--"))) {
  process.stderr.write("SECRET_MISSING_FORMAT_TOKEN\\n");
  process.exit(2);
}
if (args[0] === "run") { process.stdout.write("SECRET_GOLDEN_OUTPUT\\n"); process.exit(0); }
if (args.length === 0) { process.stderr.write("Usage: demo\\n"); process.exit(1); }
process.stderr.write("SECRET_UNKNOWN_CMD_TOKEN: " + args[0] + "\\n");
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      brokenScript,
      `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: demo <cmd> [options]\\n\\nCommands:\\n  run  Run task\\n\\nOptions:\\n  --format <fmt>  Output format\\n  --version  Version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("demo 1.0.0\\n"); process.exit(0); }
if (args.includes("--__vibecode_unknown_flag__")) { process.stderr.write("Unknown flag\\n"); process.exit(2); }
const fmtIdx = args.indexOf("--format");
if (fmtIdx >= 0 && (args[fmtIdx + 1] === undefined || args[fmtIdx + 1].startsWith("--"))) {
  process.stdout.write("wrong-ok\\n");
  process.exit(0);
}
if (args[0] === "run") { process.stdout.write("BROKEN_OUTPUT\\n"); process.exit(0); }
if (args.length === 0) { process.stderr.write("Usage: demo\\n"); process.exit(1); }
process.stdout.write("wrong-ok\\n");
process.exit(0);
`,
      "utf8"
    );
    return {
      refCmd: `"${process.execPath}" "${refScript}"`,
      brokenCmd: `"${process.execPath}" "${brokenScript}"`
    };
  };

  try {
    const { refCmd, brokenCmd } = writeRefAndBroken(tmpDir);

    // 1. Default ingest writes .vibecode/SPEC.md and emits specPath + holdouts
    const ingestRes = spawnSync(
      process.execPath,
      [CLI, "ingest", "--domain", "cli", "--source", refCmd, "--name", "spec-demo", "--force"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stderr);
    const ingestJson = JSON.parse(ingestRes.stdout) as {
      ok: boolean;
      specPath?: string;
      holdouts: number;
      invariants: number;
    };
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.specPath, path.join(tmpDir, ".vibecode", "SPEC.md"));
    assert.ok(ingestJson.holdouts >= 2, `expected >= 2 holdouts, got ${ingestJson.holdouts}`);
    assert.ok(fs.existsSync(ingestJson.specPath));

    const specText = fs.readFileSync(ingestJson.specPath, "utf8");
    assert.match(specText, /# spec-demo — Re-Implementation Specification/);
    assert.match(specText, /## Visible Invariants/);
    assert.match(specText, /## Holdout Verification/);
    assert.equal(specText.includes("SECRET_MISSING_FORMAT_TOKEN"), false);
    assert.equal(specText.includes("SECRET_UNKNOWN_CMD_TOKEN"), false);
    assert.equal(specText.includes("inv-cli-holdout-"), false);

    const visibleContract = readContract(tmpDir);
    assert.equal(visibleContract.invariants.some((inv) => inv.holdout === true), false);
    assert.ok(readHoldouts(tmpDir).length >= 2);

    // 2. --no-spec skips SPEC.md creation and omits specPath from JSON output
    const noSpecRefs = writeRefAndBroken(noSpecDir);
    const noSpecRes = spawnSync(
      process.execPath,
      [CLI, "ingest", "--domain", "cli", "--source", noSpecRefs.refCmd, "--name", "spec-demo", "--force", "--no-spec"],
      { cwd: noSpecDir, encoding: "utf8", env }
    );
    assert.equal(noSpecRes.status, 0, noSpecRes.stderr);
    const noSpecJson = JSON.parse(noSpecRes.stdout) as { ok: boolean; specPath?: string; holdouts: number };
    assert.equal(noSpecJson.ok, true);
    assert.equal("specPath" in noSpecJson, false);
    assert.ok(noSpecJson.holdouts >= 2);
    assert.equal(fs.existsSync(path.join(noSpecDir, ".vibecode", "SPEC.md")), false);

    // 3. Invalid --crawl-depth exits with code 2 and CONTRACT_INVALID
    for (const badDepth of ["9", "0", "abc"]) {
      const badDepthRes = spawnSync(
        process.execPath,
        [CLI, "ingest", "--domain", "web", "--source", "http://127.0.0.1:9", "--crawl-depth", badDepth],
        { cwd: tmpDir, encoding: "utf8", env }
      );
      assert.equal(badDepthRes.status, 2, `expected exit 2 for --crawl-depth ${badDepth}, got ${badDepthRes.status}`);
      const errJson = JSON.parse(badDepthRes.stderr) as { error: { code: string } };
      assert.equal(errJson.error.code, "CONTRACT_INVALID");
    }

    // 4. Redacted holdouts vs --reveal-holdouts + slice preservation
    const merged: ContractV02 = readContractWithHoldouts(tmpDir);
    merged.invariants.push({
      id: "inv-cli-holdout-golden",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      holdoutHint: "Golden output holdout",
      description: "Holdout golden stdout check",
      tags: ["cli", "holdout"],
      input: { args: ["run", "--holdout"] },
      expected: { exitCode: 0, goldenStdout: "SECRET_GOLDEN_OUTPUT\n" },
      tolerance: {}
    });
    const visibleHelp = merged.invariants.find((i) => i.holdout !== true);
    assert.ok(visibleHelp);
    merged.slices = [{ id: "cli-core", title: "CLI Core", invariantIds: [visibleHelp.id], status: "pending" }];
    writeContract(merged, tmpDir, { force: true });

    const redactedRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", brokenCmd],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(redactedRes.status, 1);
    const redactedReport = JSON.parse(redactedRes.stdout) as ParityReport;
    const redactedGolden = redactedReport.results.find((r) => r.id === "inv-cli-holdout-golden");
    assert.ok(redactedGolden);
    assert.equal(redactedGolden.status, "fail");
    assert.equal(redactedGolden.metrics?.redacted, true);
    assert.equal(redactedGolden.diff, undefined);
    assert.deepEqual(redactedGolden.failures, ["Golden output holdout"]);
    assert.equal(redactedRes.stdout.includes("SECRET_MISSING_FORMAT_TOKEN"), false);
    assert.equal(redactedRes.stdout.includes("SECRET_UNKNOWN_CMD_TOKEN"), false);
    assert.equal(redactedRes.stdout.includes("SECRET_GOLDEN_OUTPUT"), false);

    const revealedRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", brokenCmd, "--reveal-holdouts"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(revealedRes.status, 1);
    const revealedReport = JSON.parse(revealedRes.stdout) as ParityReport;
    const revealedGolden = revealedReport.results.find((r) => r.id === "inv-cli-holdout-golden");
    assert.ok(revealedGolden);
    assert.equal(revealedGolden.status, "fail");
    assert.notEqual(revealedGolden.metrics?.redacted, true);
    assert.ok(revealedGolden.diff && "goldenStdout" in revealedGolden.diff);
    assert.ok(revealedGolden.failures?.some((f) => f.includes("stdout differs from golden")));
    assert.equal(revealedRes.stdout.includes("SECRET_MISSING_FORMAT_TOKEN"), true);
    assert.equal(revealedRes.stdout.includes("SECRET_UNKNOWN_CMD_TOKEN"), true);

    // Slice update preserves holdouts
    const sliceRes = spawnSync(
      process.execPath,
      [CLI, "verify", "--target", refCmd, "--slice", "cli-core"],
      { cwd: tmpDir, encoding: "utf8", env }
    );
    assert.equal(sliceRes.status, 0, sliceRes.stdout + sliceRes.stderr);
    assert.ok(readHoldouts(tmpDir).length >= 3);

    // Watch slice update preserves holdouts and passes preserveHoldouts: true
    let watchWriteOpts: { force?: boolean; preserveHoldouts?: boolean } | undefined;
    const watchHandle = await startWatch(
      { target: refCmd, cwd: tmpDir, sliceIds: ["cli-core"], debounceMs: 5, maxRuns: 1 },
      {
        writeContract: (c, dir, opts) => {
          watchWriteOpts = opts;
          return writeContract(c, dir, opts);
        },
        fsWatch: () => ({ close: () => {} })
      }
    );
    await watchHandle.done;
    assert.deepEqual(watchWriteOpts, { force: true, preserveHoldouts: true });
    assert.ok(readHoldouts(tmpDir).length >= 3);

    // 5. Web CLI --crawl-depth 2 and --holdout-route /secret-admin wiring
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url === "/about") {
        res.end("<html><head><title>About</title></head><body><h1>About Page</h1></body></html>");
      } else if (req.url === "/secret-admin") {
        res.end("<html><head><title>Admin Secret</title></head><body><h1>Secret Console</h1></body></html>");
      } else {
        res.end('<html><head><title>Home</title></head><body><h1>Home</h1><a href="/about">About</a></body></html>');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const webIngest = await runCliAsync(
        [
          "ingest",
          "--domain",
          "web",
          "--source",
          baseUrl,
          "--crawl-depth",
          "2",
          "--holdout-route",
          "/secret-admin",
          "--force"
        ],
        { cwd: webDir, env }
      );
      assert.equal(webIngest.status, 0, webIngest.stderr);
      const webJson = JSON.parse(webIngest.stdout) as { ok: boolean; holdouts: number; specPath?: string };
      assert.equal(webJson.ok, true);
      assert.ok(webJson.holdouts >= 1);
      assert.ok(webJson.specPath && fs.existsSync(webJson.specPath));

      const webContract = readContract(webDir);
      const crawledPaths = webContract.invariants.map((inv) => inv.input.path);
      assert.ok(crawledPaths.includes("/"), "expected crawled root route /");
      assert.ok(crawledPaths.includes("/about"), "expected crawled depth-2 route /about");
      assert.equal(crawledPaths.includes("/secret-admin"), false);

      const webHoldouts = readHoldouts(webDir);
      assert.ok(webHoldouts.some((inv) => inv.input.path === "/secret-admin"));
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    removeDirSafe(tmpDir);
    removeDirSafe(noSpecDir);
    removeDirSafe(webDir);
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

    // 2. verify --cache populates replay cache and writes report.html; second call hits cache
    const cache1 = await runCliAsync(["verify", "--target", refCmd, "--cache"], { cwd: tmpDir, env });
    assert.equal(cache1.status, 0, cache1.stderr);
    const cache1Json = JSON.parse(cache1.stdout) as { reportHtmlPath?: string };
    assert.ok(cache1Json.reportHtmlPath && fs.existsSync(cache1Json.reportHtmlPath));
    assert.ok(fs.existsSync(path.join(tmpDir, ".vibecode", "cache", "replay.json")));

    const cache2 = await runCliAsync(["verify", "--target", refCmd, "--cache"], { cwd: tmpDir, env });
    assert.equal(cache2.status, 0, cache2.stderr);
    const cache2Json = JSON.parse(cache2.stdout) as { results: Array<{ metrics?: Record<string, unknown> }> };
    assert.ok(cache2Json.results.some((r) => r.metrics?.cached === true));

    // 3. report --out writes standalone HTML report to custom destination
    const customOut = path.join(tmpDir, "custom-proof.html");
    const repRes = await runCliAsync(["report", "--out", customOut], { cwd: tmpDir, env });
    assert.equal(repRes.status, 0, repRes.stderr);
    const repJson = JSON.parse(repRes.stdout) as { ok: boolean; command: string; reportHtmlPath: string };
    assert.equal(repJson.ok, true);
    assert.equal(repJson.command, "report");
    assert.equal(repJson.reportHtmlPath, customOut);
    assert.match(fs.readFileSync(customOut, "utf8"), /<!DOCTYPE html>/i);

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

    // 5. run --agent mock: patches broken target to 100% pass and generates report.html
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
    assert.ok(runJson.reportHtmlPath && fs.existsSync(runJson.reportHtmlPath));
    assert.match(fs.readFileSync(runJson.reportHtmlPath, "utf8"), /Convergence/i);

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

    // 8. report --badge --markdown --sarif --junit + direct OpenAPI .yaml ingest
    const cleanVerifyForReport = await runCliAsync(["verify", "--target", refCmd, "--no-report"], { cwd: tmpDir, env });
    assert.equal(cleanVerifyForReport.status, 0, cleanVerifyForReport.stderr);
    const badgeFile = path.join(tmpDir, "parity.svg");
    const mdFile = path.join(tmpDir, "summary.md");
    const sarifFile = path.join(tmpDir, "parity.sarif");
    const junitFile = path.join(tmpDir, "junit.xml");
    const badgeReport = await runCliAsync(
      ["report", "--badge", badgeFile, "--markdown", mdFile, "--sarif", sarifFile, "--junit", junitFile, "--no-report"],
      { cwd: tmpDir, env }
    );
    assert.equal(badgeReport.status, 0, badgeReport.stderr);
    const badgeJson = JSON.parse(badgeReport.stdout) as {
      ok: boolean;
      badgeSvgPath?: string;
      markdownPath?: string;
      sarifPath?: string;
      junitPath?: string;
      reportHtmlPath?: string;
    };
    assert.equal(badgeJson.ok, true);
    assert.equal(badgeJson.badgeSvgPath, badgeFile);
    assert.equal(badgeJson.markdownPath, mdFile);
    assert.equal(badgeJson.sarifPath, sarifFile);
    assert.equal(badgeJson.junitPath, junitFile);
    assert.equal(badgeJson.reportHtmlPath, undefined);
    assert.match(fs.readFileSync(badgeFile, "utf8"), /<svg[^>]*>[\s\S]*PASS/);
    assert.match(fs.readFileSync(mdFile, "utf8"), /Hard Parity/);
    const sarifParsed = JSON.parse(fs.readFileSync(sarifFile, "utf8")) as { version?: string; runs?: unknown[] };
    assert.equal(sarifParsed.version, "2.1.0");
    assert.ok(Array.isArray(sarifParsed.runs) && sarifParsed.runs.length === 1);
    assert.match(fs.readFileSync(junitFile, "utf8"), /<testsuite\b[\s\S]*<testcase\b/);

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

    // 9. status --pretty, diff --pretty, and Postman Collection v2.1 auto-ingest
    const statusPretty = await runCliAsync(["status", "--pretty"], { cwd: tmpDir, env });
    assert.equal(statusPretty.status, 0, statusPretty.stderr);
    assert.match(statusPretty.stdout, /\[CONTRACT\]/);
    assert.match(statusPretty.stdout, /Last Report:/);

    const brokenAgain = await runCliAsync(["verify", "--target", brokenCmd, "--no-report"], { cwd: tmpDir, env });
    assert.equal(brokenAgain.status, 1, brokenAgain.stderr);
    const diffPrettyAll = await runCliAsync(["diff", "--pretty"], { cwd: tmpDir, env });
    assert.equal(diffPrettyAll.status, 0, diffPrettyAll.stderr);
    assert.match(diffPrettyAll.stdout, /\[FAIL\]/);
    const diffPrettyOne = await runCliAsync(["diff", "--invariant", "inv-cli-help", "--pretty"], { cwd: tmpDir, env });
    assert.equal(diffPrettyOne.status, 0, diffPrettyOne.stderr);

    const postmanDir = path.join(tmpDir, "postman-auto");
    fs.mkdirSync(postmanDir, { recursive: true });
    const postmanFile = path.join(tmpDir, "api.postman_collection.json");
    fs.writeFileSync(
      postmanFile,
      JSON.stringify({
        info: {
          name: "PostmanAuto",
          schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        variable: [
          { key: "apiToken", value: "POSTMAN_SUPER_SECRET", type: "secret" },
          { key: "ver", value: "v1" }
        ],
        item: [
          {
            name: "Health",
            request: {
              method: "GET",
              header: [{ key: "Authorization", value: "Bearer {{apiToken}}" }],
              url: "http://127.0.0.1:8080/{{ver}}/health?token=URL_SECRET"
            },
            response: [
              {
                name: "OK",
                code: 200,
                header: [{ key: "Content-Type", value: "application/json" }],
                body: JSON.stringify({ status: "ok" })
              }
            ]
          }
        ]
      }),
      "utf8"
    );
    const postmanIngest = await runCliAsync(["ingest", "--source", postmanFile, "--force"], { cwd: postmanDir, env });
    assert.equal(postmanIngest.status, 0, postmanIngest.stderr);
    const postmanJson = JSON.parse(postmanIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(postmanJson.ok, true);
    assert.equal(postmanJson.domain, "api");
    assert.equal(postmanJson.invariants, 1);
    const postmanContractRaw = fs.readFileSync(path.join(postmanDir, ".vibecode", "contract.json"), "utf8");
    assert.equal(postmanContractRaw.includes("POSTMAN_SUPER_SECRET"), false);
    assert.equal(postmanContractRaw.includes("URL_SECRET"), false);

    // 10. Copy-as-cURL auto-ingest from .curl file without --domain flag
    const curlDir = path.join(tmpDir, "curl-auto");
    fs.mkdirSync(curlDir, { recursive: true });
    const curlFile = path.join(tmpDir, "sample.curl");
    fs.writeFileSync(
      curlFile,
      [
        "curl 'http://127.0.0.1:8080/v1/ping?token=CURL_URL_SECRET' \\",
        "  -H 'Authorization: Bearer CURL_BEARER_SECRET' \\",
        "  --compressed"
      ].join("\n"),
      "utf8"
    );
    const curlIngest = await runCliAsync(["ingest", "--source", curlFile, "--force"], { cwd: curlDir, env });
    assert.equal(curlIngest.status, 0, curlIngest.stderr);
    const curlJson = JSON.parse(curlIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(curlJson.ok, true);
    assert.equal(curlJson.domain, "api");
    assert.equal(curlJson.invariants, 1);
    const curlContractRaw = fs.readFileSync(path.join(curlDir, ".vibecode", "contract.json"), "utf8");
    assert.equal(curlContractRaw.includes("CURL_URL_SECRET"), false);
    assert.equal(curlContractRaw.includes("CURL_BEARER_SECRET"), false);

    // 11. GraphQL SDL auto-ingest from .graphql file without --domain flag
    const gqlDir = path.join(tmpDir, "graphql-auto");
    fs.mkdirSync(gqlDir, { recursive: true });
    const gqlFile = path.join(tmpDir, "api.graphql");
    fs.writeFileSync(
      gqlFile,
      [
        "type Query { health: String! }",
        "type Mutation { reset: Boolean! }"
      ].join("\n"),
      "utf8"
    );
    const gqlIngest = await runCliAsync(["ingest", "--source", gqlFile, "--force"], { cwd: gqlDir, env });
    assert.equal(gqlIngest.status, 0, gqlIngest.stderr);
    const gqlJson = JSON.parse(gqlIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(gqlJson.ok, true);
    assert.equal(gqlJson.domain, "api");
    assert.equal(gqlJson.invariants, 1);
    const gqlContractRaw = fs.readFileSync(path.join(gqlDir, ".vibecode", "contract.json"), "utf8");
    assert.ok(gqlContractRaw.includes("/graphql"));
    assert.ok(gqlContractRaw.includes("health"));
    assert.equal(gqlContractRaw.includes("reset"), false);

    // 12. .http file auto-ingest without --domain flag (redacting secret @apiToken) + diff --baseline --pretty
    const httpDir = path.join(tmpDir, "http-file-auto");
    fs.mkdirSync(httpDir, { recursive: true });
    const httpFile = path.join(tmpDir, "endpoints.http");
    fs.writeFileSync(
      httpFile,
      [
        "@apiToken = HTTP_FILE_SECRET_TOKEN",
        "",
        "### Health check",
        "GET http://127.0.0.1:8080/health?token={{apiToken}}",
        "Authorization: Bearer {{apiToken}}",
        ""
      ].join("\n"),
      "utf8"
    );
    const httpIngest = await runCliAsync(["ingest", "--source", httpFile, "--force"], { cwd: httpDir, env });
    assert.equal(httpIngest.status, 0, httpIngest.stderr);
    const httpJson = JSON.parse(httpIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(httpJson.ok, true);
    assert.equal(httpJson.domain, "api");
    assert.equal(httpJson.invariants, 1);
    const httpContractRaw = fs.readFileSync(path.join(httpDir, ".vibecode", "contract.json"), "utf8");
    assert.equal(httpContractRaw.includes("HTTP_FILE_SECRET_TOKEN"), false);

    // diff --baseline: passing vs failing baseline detection
    const passVerify = await runCliAsync(["verify", "--target", refCmd, "--no-report"], { cwd: tmpDir, env });
    assert.equal(passVerify.status, 0, passVerify.stderr);
    const passReportPath = path.join(tmpDir, "baseline-pass.json");
    fs.copyFileSync(path.join(tmpDir, ".vibecode", "last-report.json"), passReportPath);

    const failVerify = await runCliAsync(["verify", "--target", brokenCmd, "--no-report"], { cwd: tmpDir, env });
    assert.equal(failVerify.status, 1, failVerify.stderr);
    const failReportPath = path.join(tmpDir, "baseline-fail.json");
    fs.copyFileSync(path.join(tmpDir, ".vibecode", "last-report.json"), failReportPath);

    const diffRegression = await runCliAsync(["diff", "--baseline", passReportPath, "--pretty"], { cwd: tmpDir, env });
    assert.equal(diffRegression.status, 1, diffRegression.stderr);
    assert.match(diffRegression.stdout, /\[REGRESSION\]/);

    const restoreVerify = await runCliAsync(["verify", "--target", refCmd, "--no-report"], { cwd: tmpDir, env });
    assert.equal(restoreVerify.status, 0, restoreVerify.stderr);
    const diffImproved = await runCliAsync(["diff", "--baseline", failReportPath, "--pretty"], { cwd: tmpDir, env });
    assert.equal(diffImproved.status, 0, diffImproved.stderr);
    assert.match(diffImproved.stdout, /\[IMPROVED\]/);

    // 13. lint --pretty on clean contract (exit 0) and secret-leaking contract (exit 1 without echoing secret)
    const lintClean = await runCliAsync(["lint", "--pretty"], { cwd: tmpDir, env });
    assert.equal(lintClean.status, 0, lintClean.stdout + lintClean.stderr);
    assert.match(lintClean.stdout, /vibecode-anything lint/);
    assert.match(lintClean.stdout, /\[PASS\]/);

    const dirtyLintDir = path.join(tmpDir, "dirty-lint");
    fs.mkdirSync(dirtyLintDir, { recursive: true });
    await runCliAsync(["ingest", "--source", httpFile, "--force"], { cwd: dirtyLintDir, env });
    const rawContract = JSON.parse(fs.readFileSync(path.join(dirtyLintDir, ".vibecode", "contract.json"), "utf8")) as {
      invariants: Array<{ input: { headers?: Record<string, string> } }>;
    };
    rawContract.invariants[0].input.headers = { Authorization: "Bearer TOP_SECRET_LINT_999" };
    fs.writeFileSync(path.join(dirtyLintDir, ".vibecode", "contract.json"), JSON.stringify(rawContract, null, 2), "utf8");

    const lintDirty = await runCliAsync(["lint", "--pretty"], { cwd: dirtyLintDir, env });
    assert.equal(lintDirty.status, 1, lintDirty.stdout + lintDirty.stderr);
    assert.match(lintDirty.stdout, /SECRET_EXPOSED/);
    assert.equal(lintDirty.stdout.includes("TOP_SECRET_LINT_999"), false, "lint output must not echo secret literal");

    // 14. export-tests (real node --test execution) + merge --dry-run/--pretty & real merge + Insomnia/Bruno auto-ingest
    const exportedTestPath = path.join(tmpDir, "exported", "contract.test.mjs");
    const exportRes = await runCliAsync(
      ["export-tests", "--format", "node-test", "--out", exportedTestPath, "--target", refCmd],
      { cwd: tmpDir, env }
    );
    assert.equal(exportRes.status, 0, exportRes.stdout + exportRes.stderr);
    const exportJson = JSON.parse(exportRes.stdout) as {
      ok: boolean;
      command: string;
      exportedCount: number;
      excludedHoldoutCount: number;
      outPath: string;
    };
    assert.equal(exportJson.ok, true);
    assert.equal(exportJson.command, "export-tests");
    assert.ok(exportJson.exportedCount >= 1);
    assert.equal(exportJson.excludedHoldoutCount, 0);
    assert.ok(fs.existsSync(exportedTestPath));

    const cleanChildEnv: Record<string, string | undefined> = { ...process.env };
    delete cleanChildEnv.NODE_TEST_CONTEXT;

    const runExportedPass = spawnSync(process.execPath, ["--test", exportedTestPath], {
      cwd: tmpDir,
      env: cleanChildEnv,
      encoding: "utf8"
    });
    assert.equal(runExportedPass.status, 0, runExportedPass.stdout + runExportedPass.stderr);
    assert.match(runExportedPass.stdout, /pass [1-9]/i);

    const runExportedFail = spawnSync(process.execPath, ["--test", exportedTestPath], {
      cwd: tmpDir,
      env: { ...cleanChildEnv, VIBECODE_TARGET: brokenCmd },
      encoding: "utf8"
    });
    assert.equal(runExportedFail.status, 1, "exported standalone suite must fail against broken target");
    assert.match(runExportedFail.stdout, /fail [1-9]/i);

    const exportInvalid = await runCliAsync(["export-tests", "--format", "bogus"], { cwd: tmpDir, env });
    assert.equal(exportInvalid.status, 2);

    // 14b. export-tests --format playwright + export-openapi (YAML & JSON + CLI roundtrip ingest)
    const playwrightOutPath = path.join(tmpDir, "exported", "contract.spec.ts");
    const pwExportRes = await runCliAsync(
      ["export-tests", "--format", "playwright", "--out", playwrightOutPath, "--target", "http://127.0.0.1:8080"],
      { cwd: httpDir, env }
    );
    assert.equal(pwExportRes.status, 0, pwExportRes.stdout + pwExportRes.stderr);
    const pwExportJson = JSON.parse(pwExportRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      suggestedFilename: string;
      exportedCount: number;
      code: string;
      outPath: string;
    };
    assert.equal(pwExportJson.ok, true);
    assert.equal(pwExportJson.command, "export-tests");
    assert.equal(pwExportJson.format, "playwright");
    assert.equal(pwExportJson.suggestedFilename, "vibecode-contract.spec.ts");
    assert.ok(pwExportJson.exportedCount >= 1);
    assert.ok(fs.existsSync(playwrightOutPath));
    assert.match(fs.readFileSync(playwrightOutPath, "utf8"), /@playwright\/test/);

    const openapiYamlOut = path.join(tmpDir, "exported", "openapi.yaml");
    const oaYamlRes = await runCliAsync(
      ["export-openapi", "--out", openapiYamlOut, "--name", "Roundtrip API", "--base-url", "http://127.0.0.1:8080"],
      { cwd: httpDir, env }
    );
    assert.equal(oaYamlRes.status, 0, oaYamlRes.stdout + oaYamlRes.stderr);
    const oaYamlJson = JSON.parse(oaYamlRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      suggestedFilename: string;
      endpointCount: number;
      pathCount: number;
      outPath: string;
    };
    assert.equal(oaYamlJson.ok, true);
    assert.equal(oaYamlJson.command, "export-openapi");
    assert.equal(oaYamlJson.format, "yaml");
    assert.equal(oaYamlJson.suggestedFilename, "openapi.yaml");
    assert.ok(oaYamlJson.endpointCount >= 1 && oaYamlJson.pathCount >= 1);
    const openapiText = fs.readFileSync(openapiYamlOut, "utf8");
    assert.match(openapiText, /openapi:\s*["']?3\.0\.3["']?/);
    assert.match(openapiText, /title:\s*["']?Roundtrip API["']?/);

    const oaJsonRes = await runCliAsync(["export-openapi", "--format", "json"], { cwd: httpDir, env });
    assert.equal(oaJsonRes.status, 0, oaJsonRes.stdout + oaJsonRes.stderr);
    const oaJsonOut = JSON.parse(oaJsonRes.stdout) as { ok: boolean; format: string; spec: { openapi: string } };
    assert.equal(oaJsonOut.ok, true);
    assert.equal(oaJsonOut.format, "json");
    assert.equal(oaJsonOut.spec.openapi, "3.0.3");

    const oaInvalid = await runCliAsync(["export-openapi", "--format", "toml"], { cwd: httpDir, env });
    assert.equal(oaInvalid.status, 2);

    // 14c. export-http (.http, curl, postman) & mock (--dry-run --pretty + live port + invalid port)
    const httpExportPath = path.join(tmpDir, "exported", "requests.http");
    const exportHttpRes = await runCliAsync(
      ["export-http", "--format", "http-file", "--out", httpExportPath, "--name", "Tasks Bundle", "--base-url", "http://127.0.0.1:8080"],
      { cwd: httpDir, env }
    );
    assert.equal(exportHttpRes.status, 0, exportHttpRes.stdout + exportHttpRes.stderr);
    const exportHttpJson = JSON.parse(exportHttpRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      suggestedFilename: string;
      exportedCount: number;
      outPath: string;
    };
    assert.equal(exportHttpJson.ok, true);
    assert.equal(exportHttpJson.command, "export-http");
    assert.equal(exportHttpJson.format, "http-file");
    assert.equal(exportHttpJson.suggestedFilename, "vibecode-requests.http");
    assert.ok(exportHttpJson.exportedCount >= 1 && fs.existsSync(httpExportPath));

    const exportCurlRes = await runCliAsync(["export-http", "--format", "curl"], { cwd: httpDir, env });
    assert.equal(exportCurlRes.status, 0, exportCurlRes.stdout + exportCurlRes.stderr);
    const exportCurlJson = JSON.parse(exportCurlRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportCurlJson.ok, true);
    assert.equal(exportCurlJson.format, "curl");
    assert.match(exportCurlJson.content, /curl -X /);

    const exportPostmanRes = await runCliAsync(["export-http", "--format", "postman"], { cwd: httpDir, env });
    assert.equal(exportPostmanRes.status, 0, exportPostmanRes.stdout + exportPostmanRes.stderr);
    const exportPostmanJson = JSON.parse(exportPostmanRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportPostmanJson.ok, true);
    assert.equal(exportPostmanJson.format, "postman");
    assert.match(exportPostmanJson.content, /schema\.getpostman\.com/);

    const exportHttpInvalid = await runCliAsync(["export-http", "--format", "bogus"], { cwd: httpDir, env });
    assert.equal(exportHttpInvalid.status, 2);

    const mockDryRes = await runCliAsync(["mock", "--port", "0", "--dry-run", "--pretty"], { cwd: httpDir, env });
    assert.equal(mockDryRes.status, 0, mockDryRes.stdout + mockDryRes.stderr);
    assert.match(mockDryRes.stdout, /\[MOCK SERVER\]/i);

    const mockBadPort = await runCliAsync(["mock", "--port", "99999"], { cwd: httpDir, env });
    assert.equal(mockBadPort.status, 2);

    // 14d. export-client (ts-fetch, python, go, --out, --pretty, invalid --format) & export-har (--out, --pretty)
    const clientOutPath = path.join(tmpDir, "exported", "tasks-client.ts");
    const exportClientTsRes = await runCliAsync(
      ["export-client", "--format", "ts-fetch", "--out", clientOutPath, "--name", "Tasks Client", "--base-url", "http://127.0.0.1:8080"],
      { cwd: httpDir, env }
    );
    assert.equal(exportClientTsRes.status, 0, exportClientTsRes.stdout + exportClientTsRes.stderr);
    const exportClientTsJson = JSON.parse(exportClientTsRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      exportedCount: number;
      content: string;
    };
    assert.equal(exportClientTsJson.ok, true);
    assert.equal(exportClientTsJson.command, "export-client");
    assert.equal(exportClientTsJson.format, "ts-fetch");
    assert.ok(exportClientTsJson.exportedCount >= 1 && fs.existsSync(clientOutPath));

    const exportClientPyRes = await runCliAsync(["export-client", "--format", "python"], { cwd: httpDir, env });
    assert.equal(exportClientPyRes.status, 0, exportClientPyRes.stdout + exportClientPyRes.stderr);
    const exportClientPyJson = JSON.parse(exportClientPyRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportClientPyJson.ok, true);
    assert.equal(exportClientPyJson.format, "python");
    assert.match(exportClientPyJson.content, /urllib\.request/);

    const exportClientGoRes = await runCliAsync(["export-client", "--format", "go"], { cwd: httpDir, env });
    assert.equal(exportClientGoRes.status, 0, exportClientGoRes.stdout + exportClientGoRes.stderr);
    const exportClientGoJson = JSON.parse(exportClientGoRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportClientGoJson.ok, true);
    assert.equal(exportClientGoJson.format, "go");
    assert.match(exportClientGoJson.content, /net\/http/);

    const exportClientPrettyRes = await runCliAsync(["export-client", "--format", "ts-fetch", "--pretty"], { cwd: httpDir, env });
    assert.equal(exportClientPrettyRes.status, 0, exportClientPrettyRes.stdout + exportClientPrettyRes.stderr);
    assert.match(exportClientPrettyRes.stdout, /\[CLIENT SDK\]/i);

    const exportClientInvalid = await runCliAsync(["export-client", "--format", "bogus"], { cwd: httpDir, env });
    assert.equal(exportClientInvalid.status, 2);

    const harOutPath = path.join(tmpDir, "exported", "tasks.har");
    const exportHarRes = await runCliAsync(
      ["export-har", "--out", harOutPath, "--name", "Tasks HAR", "--base-url", "http://127.0.0.1:8080"],
      { cwd: httpDir, env }
    );
    assert.equal(exportHarRes.status, 0, exportHarRes.stdout + exportHarRes.stderr);
    const exportHarJson = JSON.parse(exportHarRes.stdout) as { ok: boolean; command: string; exportedCount: number };
    assert.equal(exportHarJson.ok, true);
    assert.equal(exportHarJson.command, "export-har");
    assert.ok(exportHarJson.exportedCount >= 1 && fs.existsSync(harOutPath));
    const parsedHar = JSON.parse(fs.readFileSync(harOutPath, "utf8")) as { log: { version: string; entries: unknown[] } };
    assert.equal(parsedHar.log.version, "1.2");
    assert.ok(parsedHar.log.entries.length >= 1);

    const exportHarPrettyRes = await runCliAsync(["export-har", "--pretty"], { cwd: httpDir, env });
    assert.equal(exportHarPrettyRes.status, 0, exportHarPrettyRes.stdout + exportHarPrettyRes.stderr);
    assert.match(exportHarPrettyRes.stdout, /\[HAR EXPORT\]/i);

    // 14e. export-graphql (sdl, introspection, --out, --pretty, invalid --format) & export-mcp (node-mjs, ts, --out, --pretty, invalid --format)
    const graphqlOutPath = path.join(tmpDir, "exported", "schema.graphql");
    const exportGraphqlSdlRes = await runCliAsync(
      ["export-graphql", "--format", "sdl", "--out", graphqlOutPath, "--name", "Tasks Graph"],
      { cwd: httpDir, env }
    );
    assert.equal(exportGraphqlSdlRes.status, 0, exportGraphqlSdlRes.stdout + exportGraphqlSdlRes.stderr);
    const exportGraphqlSdlJson = JSON.parse(exportGraphqlSdlRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      exportedCount: number;
    };
    assert.equal(exportGraphqlSdlJson.ok, true);
    assert.equal(exportGraphqlSdlJson.command, "export-graphql");
    assert.equal(exportGraphqlSdlJson.format, "sdl");
    assert.ok(exportGraphqlSdlJson.exportedCount >= 1 && fs.existsSync(graphqlOutPath));
    assert.match(fs.readFileSync(graphqlOutPath, "utf8"), /type Query/);

    const exportGraphqlIntroRes = await runCliAsync(["export-graphql", "--format", "introspection"], { cwd: httpDir, env });
    assert.equal(exportGraphqlIntroRes.status, 0, exportGraphqlIntroRes.stdout + exportGraphqlIntroRes.stderr);
    const exportGraphqlIntroJson = JSON.parse(exportGraphqlIntroRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportGraphqlIntroJson.ok, true);
    assert.equal(exportGraphqlIntroJson.format, "introspection");
    assert.match(exportGraphqlIntroJson.content, /"__schema"/);

    const exportGraphqlPrettyRes = await runCliAsync(["export-graphql", "--pretty"], { cwd: httpDir, env });
    assert.equal(exportGraphqlPrettyRes.status, 0, exportGraphqlPrettyRes.stdout + exportGraphqlPrettyRes.stderr);
    assert.match(exportGraphqlPrettyRes.stdout, /\[GRAPHQL EXPORT\]/i);

    const exportGraphqlInvalid = await runCliAsync(["export-graphql", "--format", "bogus"], { cwd: httpDir, env });
    assert.equal(exportGraphqlInvalid.status, 2);

    const mcpOutPath = path.join(tmpDir, "exported", "mcp-server.mjs");
    const exportMcpMjsRes = await runCliAsync(
      ["export-mcp", "--format", "node-mjs", "--out", mcpOutPath, "--name", "Tasks MCP", "--base-url", "http://127.0.0.1:8080"],
      { cwd: httpDir, env }
    );
    assert.equal(exportMcpMjsRes.status, 0, exportMcpMjsRes.stdout + exportMcpMjsRes.stderr);
    const exportMcpMjsJson = JSON.parse(exportMcpMjsRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      exportedCount: number;
    };
    assert.equal(exportMcpMjsJson.ok, true);
    assert.equal(exportMcpMjsJson.command, "export-mcp");
    assert.equal(exportMcpMjsJson.format, "node-mjs");
    assert.ok(exportMcpMjsJson.exportedCount >= 1 && fs.existsSync(mcpOutPath));
    assert.match(fs.readFileSync(mcpOutPath, "utf8"), /tools\/list/);

    const exportMcpTsRes = await runCliAsync(["export-mcp", "--format", "ts"], { cwd: httpDir, env });
    assert.equal(exportMcpTsRes.status, 0, exportMcpTsRes.stdout + exportMcpTsRes.stderr);
    const exportMcpTsJson = JSON.parse(exportMcpTsRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportMcpTsJson.ok, true);
    assert.equal(exportMcpTsJson.format, "ts");
    assert.match(exportMcpTsJson.content, /tools\/list/);

    const exportMcpPrettyRes = await runCliAsync(["export-mcp", "--pretty"], { cwd: httpDir, env });
    assert.equal(exportMcpPrettyRes.status, 0, exportMcpPrettyRes.stdout + exportMcpPrettyRes.stderr);
    assert.match(exportMcpPrettyRes.stdout, /\[MCP SERVER\]/i);

    const exportMcpInvalid = await runCliAsync(["export-mcp", "--format", "bogus"], { cwd: httpDir, env });
    assert.equal(exportMcpInvalid.status, 2);

    // 14f. export-schema (zod, json-schema, typescript, --out, --strict, --pretty, invalid --format)
    const schemaDir = path.join(tmpDir, "schema-load-demo");
    fs.mkdirSync(path.join(schemaDir, ".vibecode"), { recursive: true });
    fs.writeFileSync(
      path.join(schemaDir, ".vibecode", "contract.json"),
      JSON.stringify(
        {
          schemaVersion: "0.2.0",
          target: {
            name: "tasks-api",
            domains: ["api"],
            sources: [{ id: "src-1", kind: "api", ref: "http://127.0.0.1:8080", meta: {} }]
          },
          artifacts: {},
          thresholds: { hardBehavioralParity: 1.0, softPerceptualMin: 0.85 },
          slices: [],
          invariants: [
            {
              id: "inv-create-task",
              type: "http",
              severity: "hard",
              description: "Create task",
              input: {
                method: "POST",
                path: "/tasks",
                query: { dryRun: "false" },
                body: { title: "Ship v1", priority: 1 }
              },
              expected: {
                status: 201,
                jsonSchema: {
                  type: "object",
                  required: ["id", "title"],
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" }
                  }
                }
              }
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const schemaOutPath = path.join(tmpDir, "exported", "schemas.ts");
    const exportSchemaZodRes = await runCliAsync(
      ["export-schema", "--format", "zod", "--out", schemaOutPath, "--name", "Tasks Schemas", "--strict"],
      { cwd: schemaDir, env }
    );
    assert.equal(exportSchemaZodRes.status, 0, exportSchemaZodRes.stdout + exportSchemaZodRes.stderr);
    const exportSchemaZodJson = JSON.parse(exportSchemaZodRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      schemaCount: number;
      outPath?: string;
    };
    assert.equal(exportSchemaZodJson.ok, true);
    assert.equal(exportSchemaZodJson.command, "export-schema");
    assert.equal(exportSchemaZodJson.format, "zod");
    assert.ok(exportSchemaZodJson.schemaCount >= 1 && fs.existsSync(schemaOutPath));
    assert.match(fs.readFileSync(schemaOutPath, "utf8"), /\.strict\(\)/);

    const exportSchemaTsRes = await runCliAsync(["export-schema", "--format", "typescript", "--strict"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportSchemaTsRes.status, 0, exportSchemaTsRes.stdout + exportSchemaTsRes.stderr);
    const exportSchemaTsJson = JSON.parse(exportSchemaTsRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportSchemaTsJson.ok, true);
    assert.equal(exportSchemaTsJson.format, "typescript");
    assert.match(exportSchemaTsJson.content, /export function is[A-Z]/);

    const exportSchemaPrettyRes = await runCliAsync(["export-schema", "--format", "json-schema", "--pretty"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportSchemaPrettyRes.status, 0, exportSchemaPrettyRes.stdout + exportSchemaPrettyRes.stderr);
    assert.match(exportSchemaPrettyRes.stdout, /\[SCHEMA EXPORT\]/i);

    const exportSchemaInvalid = await runCliAsync(["export-schema", "--format", "bogus"], { cwd: schemaDir, env });
    assert.equal(exportSchemaInvalid.status, 2);

    // 14g. export-load (k6, artillery, node-bench, --out, --base-url, --strict, --pretty, invalid --format)
    const loadOutPath = path.join(tmpDir, "exported", "load-bench.mjs");
    const exportLoadBenchRes = await runCliAsync(
      ["export-load", "--format", "node-bench", "--out", loadOutPath, "--name", "Tasks Load", "--base-url", "http://127.0.0.1:8080", "--strict"],
      { cwd: schemaDir, env }
    );
    assert.equal(exportLoadBenchRes.status, 0, exportLoadBenchRes.stdout + exportLoadBenchRes.stderr);
    const exportLoadBenchJson = JSON.parse(exportLoadBenchRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      scenarioCount: number;
      outPath?: string;
    };
    assert.equal(exportLoadBenchJson.ok, true);
    assert.equal(exportLoadBenchJson.command, "export-load");
    assert.equal(exportLoadBenchJson.format, "node-bench");
    assert.ok(exportLoadBenchJson.scenarioCount >= 1 && fs.existsSync(loadOutPath));
    assert.match(fs.readFileSync(loadOutPath, "utf8"), /API_BASE_URL/);

    const exportLoadK6Res = await runCliAsync(["export-load", "--format", "k6", "--strict"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportLoadK6Res.status, 0, exportLoadK6Res.stdout + exportLoadK6Res.stderr);
    const exportLoadK6Json = JSON.parse(exportLoadK6Res.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportLoadK6Json.ok, true);
    assert.equal(exportLoadK6Json.format, "k6");
    assert.match(exportLoadK6Json.content, /k6\/http/);

    const exportLoadPrettyRes = await runCliAsync(["export-load", "--format", "artillery", "--pretty"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportLoadPrettyRes.status, 0, exportLoadPrettyRes.stdout + exportLoadPrettyRes.stderr);
    assert.match(exportLoadPrettyRes.stdout, /\[LOAD EXPORT\]/i);

    const exportLoadInvalid = await runCliAsync(["export-load", "--format", "bogus"], { cwd: schemaDir, env });
    assert.equal(exportLoadInvalid.status, 2);

    // 14h. export-docs (markdown, html, llms-txt, --out, --name, --base-url, --strict, --pretty, invalid --format)
    const docsOutPath = path.join(tmpDir, "exported", "portal.html");
    const exportDocsHtmlRes = await runCliAsync(
      ["export-docs", "--format", "html", "--out", docsOutPath, "--name", "Tasks Portal", "--base-url", "http://127.0.0.1:8080", "--strict"],
      { cwd: schemaDir, env }
    );
    assert.equal(exportDocsHtmlRes.status, 0, exportDocsHtmlRes.stdout + exportDocsHtmlRes.stderr);
    const exportDocsHtmlJson = JSON.parse(exportDocsHtmlRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      documentedCount: number;
      outPath?: string;
    };
    assert.equal(exportDocsHtmlJson.ok, true);
    assert.equal(exportDocsHtmlJson.command, "export-docs");
    assert.equal(exportDocsHtmlJson.format, "html");
    assert.ok(exportDocsHtmlJson.documentedCount >= 1 && fs.existsSync(docsOutPath));
    assert.match(fs.readFileSync(docsOutPath, "utf8"), /<!doctype html>/i);

    const exportDocsLlmsRes = await runCliAsync(["export-docs", "--format", "llms-txt", "--strict"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportDocsLlmsRes.status, 0, exportDocsLlmsRes.stdout + exportDocsLlmsRes.stderr);
    const exportDocsLlmsJson = JSON.parse(exportDocsLlmsRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportDocsLlmsJson.ok, true);
    assert.equal(exportDocsLlmsJson.format, "llms-txt");
    assert.match(exportDocsLlmsJson.content, /http:\/\/|Tasks/i);

    const exportDocsPrettyRes = await runCliAsync(["export-docs", "--format", "markdown", "--pretty"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportDocsPrettyRes.status, 0, exportDocsPrettyRes.stdout + exportDocsPrettyRes.stderr);
    assert.match(exportDocsPrettyRes.stdout, /\[DOCS EXPORT\]/i);

    const exportDocsInvalid = await runCliAsync(["export-docs", "--format", "bogus"], { cwd: schemaDir, env });
    assert.equal(exportDocsInvalid.status, 2);

    // 14i. asyncapi auto-ingest & --domain asyncapi
    const asyncDir = path.join(tmpDir, "asyncapi-ws");
    fs.mkdirSync(asyncDir, { recursive: true });
    const asyncSpecPath = path.join(asyncDir, "asyncapi.yaml");
    fs.writeFileSync(
      asyncSpecPath,
      [
        'asyncapi: "2.6.0"',
        "info:",
        "  title: Order Events",
        '  version: "1.0.0"',
        "servers:",
        "  local:",
        "    url: http://127.0.0.1:8080",
        "channels:",
        "  /webhooks/orders:",
        "    publish:",
        "      operationId: orderCreated",
        "      message:",
        "        payload:",
        "          type: object",
        "          required:",
        "            - orderId",
        "          properties:",
        "            orderId:",
        "              type: string",
        ""
      ].join("\n"),
      "utf8"
    );
    const asyncAutoRes = await runCliAsync(["ingest", "--source", asyncSpecPath, "--no-spec"], { cwd: asyncDir, env });
    assert.equal(asyncAutoRes.status, 0, asyncAutoRes.stdout + asyncAutoRes.stderr);
    const asyncAutoJson = JSON.parse(asyncAutoRes.stdout) as { ok: boolean; domain?: string; invariants?: number };
    assert.equal(asyncAutoJson.ok, true);
    assert.ok(asyncAutoJson.domain === "asyncapi" || asyncAutoJson.domain === "api");
    assert.ok((asyncAutoJson.invariants ?? 0) >= 1);

    const asyncExplicitRes = await runCliAsync(
      ["ingest", "--domain", "asyncapi", "--source", asyncSpecPath, "--force", "--no-spec"],
      { cwd: asyncDir, env }
    );
    assert.equal(asyncExplicitRes.status, 0, asyncExplicitRes.stdout + asyncExplicitRes.stderr);
    const asyncExplicitJson = JSON.parse(asyncExplicitRes.stdout) as { ok: boolean; domain?: string; invariants?: number };
    assert.equal(asyncExplicitJson.ok, true);
    assert.ok(asyncExplicitJson.domain === "asyncapi" || asyncExplicitJson.domain === "api");
    assert.ok((asyncExplicitJson.invariants ?? 0) >= 1);

    // 14j. export-ci (github-actions, gitlab-ci, makefile, --out, --name, --target, --strict, --cache, --pretty, invalid --format)
    const ciOutPath = path.join(tmpDir, "exported", "vibecode-parity.yml");
    const exportCiGhRes = await runCliAsync(
      ["export-ci", "--format", "github-actions", "--out", ciOutPath, "--name", "Tasks Parity", "--target", "http://127.0.0.1:8080", "--strict", "--cache"],
      { cwd: schemaDir, env }
    );
    assert.equal(exportCiGhRes.status, 0, exportCiGhRes.stdout + exportCiGhRes.stderr);
    const exportCiGhJson = JSON.parse(exportCiGhRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      invariantCount: number;
      outPath?: string;
    };
    assert.equal(exportCiGhJson.ok, true);
    assert.equal(exportCiGhJson.command, "export-ci");
    assert.equal(exportCiGhJson.format, "github-actions");
    assert.ok(exportCiGhJson.invariantCount >= 1 && fs.existsSync(ciOutPath));
    assert.match(fs.readFileSync(ciOutPath, "utf8"), /actions\/checkout@v4/);

    const exportCiMakeRes = await runCliAsync(["export-ci", "--format", "makefile", "--strict", "--cache"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportCiMakeRes.status, 0, exportCiMakeRes.stdout + exportCiMakeRes.stderr);
    const exportCiMakeJson = JSON.parse(exportCiMakeRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportCiMakeJson.ok, true);
    assert.equal(exportCiMakeJson.format, "makefile");
    assert.match(exportCiMakeJson.content, /^\t/m);

    const exportCiPrettyRes = await runCliAsync(["export-ci", "--format", "gitlab-ci", "--pretty"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportCiPrettyRes.status, 0, exportCiPrettyRes.stdout + exportCiPrettyRes.stderr);
    assert.match(exportCiPrettyRes.stdout, /\[CI EXPORT\]/i);

    const exportCiInvalid = await runCliAsync(["export-ci", "--format", "bogus"], { cwd: schemaDir, env });
    assert.equal(exportCiInvalid.status, 2);

    // 14k. proto auto-ingest & --domain proto
    const protoDir = path.join(tmpDir, "proto-ws");
    fs.mkdirSync(protoDir, { recursive: true });
    const protoSpecPath = path.join(protoDir, "orders.proto");
    fs.writeFileSync(
      protoSpecPath,
      [
        'syntax = "proto3";',
        "package acme.orders.v1;",
        "message GetOrderRequest { string order_id = 1; }",
        "message GetOrderResponse { string order_id = 1; string status = 2; }",
        "service OrdersService {",
        "  rpc GetOrder (GetOrderRequest) returns (GetOrderResponse);",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
    const protoAutoRes = await runCliAsync(["ingest", "--source", protoSpecPath, "--no-spec"], { cwd: protoDir, env });
    assert.equal(protoAutoRes.status, 0, protoAutoRes.stdout + protoAutoRes.stderr);
    const protoAutoJson = JSON.parse(protoAutoRes.stdout) as { ok: boolean; domain?: string; invariants?: number };
    assert.equal(protoAutoJson.ok, true);
    assert.ok(protoAutoJson.domain === "proto" || protoAutoJson.domain === "api");
    assert.ok((protoAutoJson.invariants ?? 0) >= 1);

    const protoExplicitRes = await runCliAsync(
      ["ingest", "--domain", "proto", "--source", protoSpecPath, "--force", "--no-spec"],
      { cwd: protoDir, env }
    );
    assert.equal(protoExplicitRes.status, 0, protoExplicitRes.stdout + protoExplicitRes.stderr);
    const protoExplicitJson = JSON.parse(protoExplicitRes.stdout) as { ok: boolean; domain?: string; invariants?: number };
    assert.equal(protoExplicitJson.ok, true);
    assert.ok(protoExplicitJson.domain === "proto" || protoExplicitJson.domain === "api");
    assert.ok((protoExplicitJson.invariants ?? 0) >= 1);

    // 14l. export-server (node-http, express-ts, python-http, --out, --name, --port, --strict, --pretty, invalid --format/--port)
    const serverOutPath = path.join(tmpDir, "exported", "server.mjs");
    const exportServerNodeRes = await runCliAsync(
      ["export-server", "--format", "node-http", "--out", serverOutPath, "--name", "Tasks Server", "--port", "4040", "--strict"],
      { cwd: schemaDir, env }
    );
    assert.equal(exportServerNodeRes.status, 0, exportServerNodeRes.stdout + exportServerNodeRes.stderr);
    const exportServerNodeJson = JSON.parse(exportServerNodeRes.stdout) as {
      ok: boolean;
      command: string;
      format: string;
      routeCount: number;
      outPath?: string;
    };
    assert.equal(exportServerNodeJson.ok, true);
    assert.equal(exportServerNodeJson.command, "export-server");
    assert.equal(exportServerNodeJson.format, "node-http");
    assert.ok(exportServerNodeJson.routeCount >= 1 && fs.existsSync(serverOutPath));
    assert.match(fs.readFileSync(serverOutPath, "utf8"), /4040/);

    const exportServerExpressRes = await runCliAsync(["export-server", "--format", "express-ts"], { cwd: schemaDir, env });
    assert.equal(exportServerExpressRes.status, 0, exportServerExpressRes.stdout + exportServerExpressRes.stderr);
    const exportServerExpressJson = JSON.parse(exportServerExpressRes.stdout) as { ok: boolean; format: string; content: string };
    assert.equal(exportServerExpressJson.ok, true);
    assert.equal(exportServerExpressJson.format, "express-ts");
    assert.match(exportServerExpressJson.content, /express/i);

    const exportServerPyPrettyRes = await runCliAsync(["export-server", "--format", "python-http", "--pretty"], {
      cwd: schemaDir,
      env
    });
    assert.equal(exportServerPyPrettyRes.status, 0, exportServerPyPrettyRes.stdout + exportServerPyPrettyRes.stderr);
    assert.match(exportServerPyPrettyRes.stdout, /\[SERVER EXPORT\]/i);

    const exportServerBadFmt = await runCliAsync(["export-server", "--format", "bogus"], { cwd: schemaDir, env });
    assert.equal(exportServerBadFmt.status, 2);

    const exportServerBadPort = await runCliAsync(["export-server", "--port", "99999"], { cwd: schemaDir, env });
    assert.equal(exportServerBadPort.status, 2);

    // 14m. openrpc auto-ingest (json & yaml) + --domain openrpc
    const openrpcDir = path.join(tmpDir, "openrpc-ws");
    fs.mkdirSync(openrpcDir, { recursive: true });
    const openrpcJsonPath = path.join(openrpcDir, "petstore.openrpc.json");
    fs.writeFileSync(
      openrpcJsonPath,
      JSON.stringify(
        {
          openrpc: "1.3.2",
          info: { title: "Pets RPC", version: "1.0.0" },
          servers: [{ url: "http://127.0.0.1:4100/rpc" }],
          methods: [
            {
              name: "listPets",
              paramStructure: "by-name",
              params: [{ name: "limit", required: false, schema: { type: "integer", example: 5 } }],
              result: { name: "pets", schema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] } }
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    const openrpcAutoRes = await runCliAsync(["ingest", "--source", openrpcJsonPath], { cwd: openrpcDir, env });
    assert.equal(openrpcAutoRes.status, 0, openrpcAutoRes.stdout + openrpcAutoRes.stderr);
    const openrpcAutoJson = JSON.parse(openrpcAutoRes.stdout) as { ok: boolean; domain?: string; invariants?: number; specPath?: string };
    assert.equal(openrpcAutoJson.ok, true);
    assert.ok(openrpcAutoJson.domain === "openrpc" || openrpcAutoJson.domain === "api");
    assert.ok((openrpcAutoJson.invariants ?? 0) >= 1);
    assert.ok(openrpcAutoJson.specPath && fs.existsSync(openrpcAutoJson.specPath));

    const openrpcYamlPath = path.join(openrpcDir, "petstore.openrpc.yaml");
    fs.writeFileSync(
      openrpcYamlPath,
      [
        'openrpc: "1.3.2"',
        "info:",
        "  title: Pets YAML",
        "  version: 1.0.0",
        "methods:",
        "  - name: getStatus",
        "    params: []",
        "    result:",
        "      name: status",
        "      schema:",
        "        type: object",
        "        properties:",
        "          ok:",
        "            type: boolean",
        ""
      ].join("\n"),
      "utf8"
    );
    const openrpcExplicitRes = await runCliAsync(
      ["ingest", "--domain", "openrpc", "--source", openrpcYamlPath, "--force", "--no-spec"],
      { cwd: openrpcDir, env }
    );
    assert.equal(openrpcExplicitRes.status, 0, openrpcExplicitRes.stdout + openrpcExplicitRes.stderr);
    const openrpcExplicitJson = JSON.parse(openrpcExplicitRes.stdout) as { ok: boolean; domain?: string; invariants?: number };
    assert.equal(openrpcExplicitJson.ok, true);
    assert.ok(openrpcExplicitJson.domain === "openrpc" || openrpcExplicitJson.domain === "api");
    assert.ok((openrpcExplicitJson.invariants ?? 0) >= 1);

    const mockChild = spawn(process.execPath, [CLI, "mock", "--port", "0"], {
      cwd: httpDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    try {
      const mockStarted = await new Promise<{ ok?: boolean; command?: string; url?: string; routeCount?: number }>((resolve, reject) => {
        let buf = "";
        let errBuf = "";
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for mock startup: ${errBuf}`)), 15000);
        mockChild.stdout.setEncoding("utf8");
        mockChild.stderr.setEncoding("utf8");
        mockChild.stderr.on("data", (chunk: string) => { errBuf += chunk; });
        mockChild.stdout.on("data", (chunk: string) => {
          buf += chunk;
          const idx = buf.indexOf("\n}\n");
          if (idx >= 0 || buf.trimEnd().endsWith("}")) {
            try {
              const parsed = JSON.parse(buf) as { ok?: boolean; command?: string; url?: string; routeCount?: number };
              clearTimeout(timer);
              resolve(parsed);
            } catch {
              // wait for more JSON lines
            }
          }
        });
        mockChild.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`mock process exited early (${code}): ${errBuf}`));
        });
      });
      assert.equal(mockStarted.ok, true);
      assert.equal(mockStarted.command, "mock");
      assert.ok(typeof mockStarted.url === "string" && mockStarted.url.startsWith("http://127.0.0.1:"));
      assert.ok((mockStarted.routeCount ?? 0) >= 1);

      const verifyMockRes = await runCliAsync(["verify", "--target", mockStarted.url!, "--no-report"], { cwd: httpDir, env });
      assert.equal(verifyMockRes.status, 0, verifyMockRes.stdout + verifyMockRes.stderr);
    } finally {
      mockChild.kill();
      await new Promise<void>((resolve) => {
        if (mockChild.exitCode !== null || mockChild.signalCode !== null) {
          resolve();
          return;
        }
        const t = setTimeout(resolve, 2000);
        mockChild.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }

    const roundtripDir = path.join(tmpDir, "openapi-roundtrip");
    fs.mkdirSync(roundtripDir, { recursive: true });
    const roundtripIngest = await runCliAsync(
      ["ingest", "--source", openapiYamlOut, "--force"],
      { cwd: roundtripDir, env }
    );
    assert.equal(roundtripIngest.status, 0, roundtripIngest.stderr);
    const rtJson = JSON.parse(roundtripIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(rtJson.ok, true);
    assert.equal(rtJson.domain, "api");
    assert.ok(rtJson.invariants >= 1);

    // merge --with (dry-run --pretty + actual merge updating contract.json and SPEC.md)
    const incomingContractPath = path.join(tmpDir, "incoming-api-contract.json");
    fs.copyFileSync(path.join(httpDir, ".vibecode", "contract.json"), incomingContractPath);
    const baseBeforeMerge = fs.readFileSync(path.join(tmpDir, ".vibecode", "contract.json"), "utf8");

    const mergeDryRun = await runCliAsync(
      ["merge", "--with", incomingContractPath, "--prefix", "api", "--on-conflict", "prefix", "--dry-run", "--pretty"],
      { cwd: tmpDir, env }
    );
    assert.equal(mergeDryRun.status, 0, mergeDryRun.stdout + mergeDryRun.stderr);
    assert.match(mergeDryRun.stdout, /Contract Diff|Added Invariants/i);
    assert.equal(fs.readFileSync(path.join(tmpDir, ".vibecode", "contract.json"), "utf8"), baseBeforeMerge);

    const mergeReal = await runCliAsync(
      ["merge", "--with", incomingContractPath, "--prefix", "api", "--on-conflict", "prefix"],
      { cwd: tmpDir, env }
    );
    assert.equal(mergeReal.status, 0, mergeReal.stdout + mergeReal.stderr);
    const mergeJson = JSON.parse(mergeReal.stdout) as {
      ok: boolean;
      command: string;
      dryRun: boolean;
      addedInvariants: number;
      mergedDomains: string[];
    };
    assert.equal(mergeJson.ok, true);
    assert.equal(mergeJson.command, "merge");
    assert.equal(mergeJson.dryRun, false);
    assert.equal(mergeJson.addedInvariants, 1);
    assert.ok(mergeJson.mergedDomains.includes("cli") && mergeJson.mergedDomains.includes("api"));

    // Bruno .bru & Insomnia v4 JSON zero-flag CLI auto-ingest
    const brunoDir = path.join(tmpDir, "bruno-auto");
    fs.mkdirSync(brunoDir, { recursive: true });
    const bruFile = path.join(brunoDir, "status.bru");
    fs.writeFileSync(
      bruFile,
      [
        "meta {",
        "  name: Health Check",
        "  type: http",
        "  seq: 1",
        "}",
        "get {",
        "  url: http://127.0.0.1:8080/health?api_key=BRU_SECRET_999",
        "  auth: bearer",
        "}",
        "auth:bearer {",
        "  token: BRU_BEARER_SECRET_888",
        "}"
      ].join("\n"),
      "utf8"
    );
    const bruIngest = await runCliAsync(["ingest", "--source", bruFile, "--force"], { cwd: brunoDir, env });
    assert.equal(bruIngest.status, 0, bruIngest.stderr);
    const bruJson = JSON.parse(bruIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(bruJson.ok, true);
    assert.equal(bruJson.domain, "api");
    assert.equal(bruJson.invariants, 1);
    const bruContractRaw = fs.readFileSync(path.join(brunoDir, ".vibecode", "contract.json"), "utf8");
    assert.equal(bruContractRaw.includes("BRU_SECRET_999"), false);
    assert.equal(bruContractRaw.includes("BRU_BEARER_SECRET_888"), false);

    const insomniaDir = path.join(tmpDir, "insomnia-auto");
    fs.mkdirSync(insomniaDir, { recursive: true });
    const insomniaFile = path.join(insomniaDir, "insomnia.json");
    fs.writeFileSync(
      insomniaFile,
      JSON.stringify({
        _type: "export",
        __export_format: 4,
        resources: [
          {
            _id: "req_1",
            _type: "request",
            name: "Get Items",
            method: "GET",
            url: "http://127.0.0.1:8080/items",
            headers: [{ name: "Authorization", value: "Bearer INSOMNIA_SECRET_777" }]
          }
        ]
      }),
      "utf8"
    );
    const insIngest = await runCliAsync(["ingest", "--source", insomniaFile, "--force"], { cwd: insomniaDir, env });
    assert.equal(insIngest.status, 0, insIngest.stderr);
    const insJson = JSON.parse(insIngest.stdout) as { ok: boolean; domain: string; invariants: number };
    assert.equal(insJson.ok, true);
    assert.equal(insJson.domain, "api");
    assert.equal(insJson.invariants, 1);
    const insContractRaw = fs.readFileSync(path.join(insomniaDir, ".vibecode", "contract.json"), "utf8");
    assert.equal(insContractRaw.includes("INSOMNIA_SECRET_777"), false);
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

    // 1. --help is side-effect free for both discover and lock
    const discHelp = await runCliAsync(["discover", "--help"], { cwd: workDir, env });
    assert.equal(discHelp.status, 0, discHelp.stderr);
    assert.match(discHelp.stdout, /discover \[--dir/);
    const lockHelp = await runCliAsync(["lock", "-h"], { cwd: workDir, env });
    assert.equal(lockHelp.status, 0, lockHelp.stderr);
    assert.match(lockHelp.stdout, /lock \[--source/);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // 2. discover JSON, --pretty, --dir, positional, and invalid dir exit 2
    const discJson = await runCliAsync(["discover", "--dir", workDir], { cwd: tmpDir, env });
    assert.equal(discJson.status, 0, discJson.stderr);
    const parsedDisc = JSON.parse(discJson.stdout) as { ok: boolean; projectName: string; entrypoints: Array<{ kind: string }> };
    assert.equal(parsedDisc.ok, true);
    assert.equal(parsedDisc.projectName, "mini-cli");
    assert.ok(parsedDisc.entrypoints.some((e) => e.kind === "cli"));

    const discPretty = await runCliAsync(["discover", workDir, "--pretty"], { cwd: tmpDir, env });
    assert.equal(discPretty.status, 0, discPretty.stderr);
    assert.match(discPretty.stdout, /mini-cli/);
    assert.equal(/\x1b\[/.test(discPretty.stdout), false);

    const discMissing = await runCliAsync(["discover", "--dir", path.join(tmpDir, "missing-dir")], { cwd: tmpDir, env });
    assert.equal(discMissing.status, 2);
    assert.match(discMissing.stderr, /NOT_FOUND/);

    const discFile = await runCliAsync(["discover", "--dir", cliScript], { cwd: tmpDir, env });
    assert.equal(discFile.status, 2);
    assert.match(discFile.stderr, /CONFIG_INVALID/);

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

    // 1. --help / -h are side-effect free for diagnose and flake
    const diagHelp = await runCliAsync(["diagnose", "--help"], { cwd: workDir, env });
    assert.equal(diagHelp.status, 0, diagHelp.stderr);
    assert.match(diagHelp.stdout, /diagnose \[--brief\]/);
    const flakeHelp = await runCliAsync(["flake", "-h"], { cwd: workDir, env });
    assert.equal(flakeHelp.status, 0, flakeHelp.stderr);
    assert.match(flakeHelp.stdout, /flake --target/);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode")), false);

    // 2. Missing report -> diagnose exit 2 NOT_FOUND; missing target / invalid --runs / missing contract -> flake exit 2
    const diagMissing = await runCliAsync(["diagnose"], { cwd: workDir, env });
    assert.equal(diagMissing.status, 2);
    assert.match(diagMissing.stderr, /NOT_FOUND/);

    const flakeNoTarget = await runCliAsync(["flake"], { cwd: workDir, env });
    assert.equal(flakeNoTarget.status, 2);
    assert.match(flakeNoTarget.stderr, /TARGET_MISSING/);

    for (const badRuns of ["1", "11", "abc", "2.5", "-2"]) {
      const badRunsRes = await runCliAsync(["flake", "--target", refCmd, "--runs", badRuns], { cwd: workDir, env });
      assert.equal(badRunsRes.status, 2, `Expected exit 2 for --runs ${badRuns}`);
      assert.match(badRunsRes.stderr, /CONFIG_INVALID/);
    }

    const flakeNoContract = await runCliAsync(["flake", "--target", refCmd, "--runs", "2"], { cwd: workDir, env });
    assert.equal(flakeNoContract.status, 2);
    assert.match(flakeNoContract.stderr, /CONTRACT_NOT_FOUND/);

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

    // 6. flake deterministic pass -> exit 0 (JSON & --pretty)
    const flakePass = await runCliAsync(["flake", "--target", refCmd, "--runs", "2", "--slice", "cli-core"], {
      cwd: workDir,
      env
    });
    assert.equal(flakePass.status, 0, flakePass.stdout + flakePass.stderr);
    const flakePassJson = JSON.parse(flakePass.stdout) as {
      command: string;
      ok: boolean;
      hasFlakes: boolean;
      runs: number;
      deterministicPass: number;
    };
    assert.equal(flakePassJson.command, "flake");
    assert.equal(flakePassJson.ok, true);
    assert.equal(flakePassJson.hasFlakes, false);
    assert.equal(flakePassJson.runs, 2);
    assert.ok(flakePassJson.deterministicPass >= 1);

    const flakePassPretty = await runCliAsync(["flake", "--target", refCmd, "--runs", "2", "--pretty"], {
      cwd: workDir,
      env
    });
    assert.equal(flakePassPretty.status, 0, flakePassPretty.stdout + flakePassPretty.stderr);
    assert.match(flakePassPretty.stdout, /\[STABLE\]/);
    assert.equal(/\x1b\[/.test(flakePassPretty.stdout), false, "flake --pretty non-TTY must not emit ANSI codes");

    // 7. flake intermittent flaky target -> exit 1, detects flaky_intermittent & timestamps normalize mode
    const flakeIntermittent = await runCliAsync(["flake", "--target", flakyCmd, "--runs", "4"], {
      cwd: workDir,
      env
    });
    assert.equal(flakeIntermittent.status, 1, flakeIntermittent.stdout + flakeIntermittent.stderr);
    const flakeFailJson = JSON.parse(flakeIntermittent.stdout) as {
      ok: boolean;
      hasFlakes: boolean;
      flakyIntermittent: number;
      invariants: Array<{ id: string; classification: string }>;
    };
    assert.equal(flakeFailJson.ok, false);
    assert.equal(flakeFailJson.hasFlakes, true);
    assert.ok(flakeFailJson.flakyIntermittent >= 1);
    assert.ok(flakeFailJson.invariants.some((i) => i.id === "inv-cli-calc" && i.classification === "flaky_intermittent"));
    assert.equal(flakeIntermittent.stdout.includes(holdoutSentinel), false);

    const flakeFailPretty = await runCliAsync(["flake", "--target", flakyCmd, "--runs", "2", "--pretty"], {
      cwd: workDir,
      env
    });
    assert.equal(flakeFailPretty.status, 1, flakeFailPretty.stderr);
    assert.match(flakeFailPretty.stdout, /\[FLAKY\]/);

    // 8. flake unknown slice -> exit 2 NOT_FOUND; all-skipped contract -> exit 2
    const flakeBadSlice = await runCliAsync(["flake", "--target", refCmd, "--slice", "nonexistent"], {
      cwd: workDir,
      env
    });
    assert.equal(flakeBadSlice.status, 2);
    assert.match(flakeBadSlice.stderr, /NOT_FOUND/);

    const skippedDir = path.join(tmpDir, "all-skipped");
    fs.mkdirSync(path.join(skippedDir, ".vibecode"), { recursive: true });
    fs.writeFileSync(
      path.join(skippedDir, ".vibecode", "contract.json"),
      JSON.stringify(
        {
          schemaVersion: "0.2.0",
          target: { name: "all-skipped", domains: ["web"], sources: [] },
          invariants: [
            {
              id: "inv-web-net-only",
              domain: "web",
              type: "web_network",
              severity: "hard",
              description: "Requires playwright adapter",
              tags: [],
              input: { path: "/" },
              expected: {},
              tolerance: {}
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    const flakeSkipped = await runCliAsync(
      ["flake", "--target", "http://127.0.0.1:1", "--runs", "2"],
      { cwd: skippedDir, env: { ...env, NODE_PATH: "" } }
    );
    const flakeSkippedJson = JSON.parse(flakeSkipped.stdout) as {
      skipped: number;
      evaluated: number;
      invariants: Array<{ classification: string }>;
    };
    if (flakeSkippedJson.skipped === flakeSkippedJson.invariants.length && flakeSkippedJson.invariants.length > 0) {
      assert.equal(flakeSkipped.status, 2, "all-skipped flake run must exit 2");
      assert.equal(flakeSkippedJson.evaluated, 0);
    }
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
    // 1. help prints --mode on verify and watch
    const helpRes = await runCliAsync(["help"], { cwd: tmpDir, env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /verify[^\n]*--mode <exact\|structural\|functional\|reskin>/);
    assert.match(helpRes.stdout, /watch[^\n]*--mode <exact\|structural\|functional\|reskin>/);

    // 2. Invalid --mode on verify & watch -> exit 2 + CONFIG_INVALID
    const badVerifyMode = await runCliAsync(["verify", "--target", "dummy", "--mode", "bogus"], { cwd: tmpDir, env });
    assert.equal(badVerifyMode.status, 2);
    assert.match(badVerifyMode.stderr, /CONFIG_INVALID/);

    const badWatchMode = await runCliAsync(["watch", "--target", "dummy", "--mode", "invalid"], { cwd: tmpDir, env });
    assert.equal(badWatchMode.status, 2);
    assert.match(badWatchMode.stderr, /CONFIG_INVALID/);

    // 3. Image reskin & structural modes via CLI
    const refPng = path.join(tmpDir, "ref.png");
    const darkPng = path.join(tmpDir, "dark.png");
    const lowContrastPng = path.join(tmpDir, "low-contrast.png");
    fs.writeFileSync(refPng, paintPng([255, 255, 255], [17, 24, 39]));
    fs.writeFileSync(darkPng, paintPng([15, 23, 42], [248, 250, 252]));
    fs.writeFileSync(lowContrastPng, paintPng([216, 216, 216], [160, 160, 160]));

    const imgIngest = await runCliAsync(["ingest", "--domain", "image", "--source", refPng, "--force"], { cwd: tmpDir, env });
    assert.equal(imgIngest.status, 0, imgIngest.stderr);

    // Exact strict fails dark reskin
    const exactFail = await runCliAsync(["verify", "--target", darkPng, "--strict", "--no-report"], { cwd: tmpDir, env });
    assert.equal(exactFail.status, 1);

    // Structural strict skips image_perceptual and passes layout
    const structuralPass = await runCliAsync(
      ["verify", "--target", darkPng, "--mode", "structural", "--strict", "--no-report"],
      { cwd: tmpDir, env }
    );
    assert.equal(structuralPass.status, 0, structuralPass.stdout + structuralPass.stderr);
    const structuralJson = JSON.parse(structuralPass.stdout) as ParityReport;
    assert.equal(structuralJson.results.find((r) => r.id === "inv-img-perceptual")?.status, "skipped");

    // Reskin strict passes dark reskin (WCAG AA)
    const reskinPass = await runCliAsync(
      ["verify", "--target", darkPng, "--mode", "reskin", "--strict", "--no-report"],
      { cwd: tmpDir, env }
    );
    assert.equal(reskinPass.status, 0, reskinPass.stdout + reskinPass.stderr);
    const reskinPassJson = JSON.parse(reskinPass.stdout) as ParityReport;
    assert.equal(reskinPassJson.gate.status, "pass");

    // Reskin strict fails low-contrast reskin and emits --mode reskin in repro
    const reskinFail = await runCliAsync(
      ["verify", "--target", lowContrastPng, "--mode", "reskin", "--strict", "--no-report"],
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
      ["verify", "--target", `${quote(process.execPath)} ${quote(cliTool)}`, "--mode", "functional", "--strict", "--no-report"],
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
    // 1. help documents --concurrency and --plugin on verify, and --concurrency on watch
    const helpRes = await runCliAsync(["help"], { cwd: workDir, env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /verify[^\n]*--concurrency <1-8>[^\n]*--plugin <file\.mjs>/);
    assert.match(helpRes.stdout, /watch[^\n]*--concurrency <1-8>/);

    // 2. Invalid --concurrency on verify and watch exits 2 with CONFIG_INVALID
    for (const badConc of ["0", "9", "-1", "1.5", "abc"]) {
      const badVerify = await runCliAsync(["verify", "--target", ".", "--concurrency", badConc], { cwd: workDir, env });
      assert.equal(badVerify.status, 2, `Expected exit 2 for verify --concurrency ${badConc}`);
      assert.match(badVerify.stderr, /CONFIG_INVALID/);

      const badWatch = await runCliAsync(["watch", "--target", ".", "--concurrency", badConc], { cwd: workDir, env });
      assert.equal(badWatch.status, 2, `Expected exit 2 for watch --concurrency ${badConc}`);
      assert.match(badWatch.stderr, /CONFIG_INVALID/);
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
      ["verify", "--target", ".", "--concurrency", "4", "--invariant", "inv-svg-a11y", "--invariant", "inv-state-json", "--no-report"],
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
        "--no-report"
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

test("Cycle 7 CLI: --target-map routes domains without --target, --var/VIBECODE_VAR_* secrets never leak, repro redacts vars and keeps --plugin", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-cli-"));
  // Synthetic runtime secret built dynamically (never a committed literal token pattern).
  const secret = ["vc", "c7", "runtime", "secret", String(process.pid), String(Date.now())].join("_");
  const server = http.createServer((req, res) => {
    if (req.url === "/secure" && req.headers.authorization === `Bearer ${secret}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: secret }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const workDir = path.join(tmpDir, "work");
    fs.mkdirSync(path.join(workDir, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "ok.mjs"), 'process.stdout.write("cycle7-ok\\n");\n', "utf8");
    fs.writeFileSync(
      path.join(workDir, "plugins", "beta.mjs"),
      'export default { kind: "oracle", name: "c7-beta", invariantTypes: ["plugin_beta"], verify: (inv) => ({ status: inv.expected.ok === true ? "pass" : "fail", score: 0, failures: ["beta mismatch"] }) };\n',
      "utf8"
    );
    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: "c7-multi", domains: ["cli", "api", "repo"], sources: [] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: {
        hardBehavioralParity: 1,
        softPerceptualParity: 0.85,
        softGateMode: "warn",
        defaults: { minSSIM: 0.85, maxPixelDiffRatio: 0.1, colorDelta: 0.1, minLayoutIoU: 0.75, minPaletteSimilarity: 0.8, stateMatchFloor: 0.7, minMotionRegionIoU: 0.55 }
      },
      invariants: [
        {
          id: "inv-cli-ok", domain: "cli", type: "command", severity: "hard", description: "cli prints ok", tags: [],
          input: { args: [] }, expected: { exitCode: 0, stdoutContains: ["cycle7-ok"] }, tolerance: {}
        },
        {
          id: "inv-api-secure", domain: "api", type: "http_workflow", severity: "hard", description: "secure endpoint", tags: [],
          input: { steps: [{ id: "s1", path: "/secure", headers: { Authorization: "Bearer {{vars.API_TOKEN}}" }, expected: { status: 200, bodyContains: ["never-present-marker"] } }] },
          expected: {}, tolerance: {}
        },
        {
          id: "inv-beta", domain: "repo", type: "plugin_beta", severity: "hard", description: "plugin beta", tags: [],
          input: { tag: "b" }, expected: { ok: false }, tolerance: {}
        }
      ]
    };
    writeContract(contract, workDir, { force: true });
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("VIBECODE_VAR_")) delete env[k];
    const cliTarget = `"${process.execPath}" "${path.join(workDir, "ok.mjs")}"`;
    const apiTarget = `http://127.0.0.1:${port}`;

    // 1. No --target: --target-map routes cli + api, --var feeds {{vars.API_TOKEN}}.
    const res = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", JSON.stringify({ api: apiTarget }), "--var", `API_TOKEN=${secret}`, "--plugin", "plugins/beta.mjs"],
      { cwd: workDir, env }
    );
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout) as ParityReport;
    const byId = new Map(report.results.map((r) => [r.id, r]));
    assert.equal(byId.get("inv-cli-ok")?.status, "pass", JSON.stringify(byId.get("inv-cli-ok")));
    const apiRes = byId.get("inv-api-secure");
    assert.equal(apiRes?.status, "fail");
    assert.match(String(apiRes?.failures?.join("\n")), /never-present-marker/, "authorized request reached body assertion (status 200)");
    // stdout is additionally scrubbed by redactRuntimeVars, which may normalise the marker to [REDACTED].
    assert.match(String(apiRes?.repro), /--var API_TOKEN=(?:<REDACTED>|\[REDACTED\])/);
    const savedReport = JSON.parse(fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8")) as ParityReport;
    assert.match(String(savedReport.results.find((r) => r.id === "inv-api-secure")?.repro), /--var API_TOKEN=<REDACTED>/);
    assert.match(String(apiRes?.repro), /--target-map "api=http:\/\/127\.0\.0\.1:\d+"/);
    assert.doesNotMatch(String(apiRes?.repro), /--target "/);
    assert.doesNotMatch(String(apiRes?.repro), /--plugin/);
    assert.match(String(byId.get("inv-beta")?.repro), /--plugin "plugins\/beta\.mjs"/);
    for (const [label, text] of [
      ["stdout", res.stdout],
      ["stderr", res.stderr],
      ["last-report.json", fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8")],
      ["report.html", fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8")]
    ] as const) {
      assert.equal(text.includes(secret), false, `runtime secret leaked into ${label}`);
    }

    // 2. VIBECODE_VAR_* env loading works with the same redaction guarantees (and no --var in repro).
    const envRes = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--invariant", "inv-api-secure", "--no-report", "--pretty"],
      { cwd: workDir, env: { ...env, VIBECODE_VAR_API_TOKEN: secret } }
    );
    assert.equal(envRes.status, 1, envRes.stdout + envRes.stderr);
    assert.equal((envRes.stdout + envRes.stderr).includes(secret), false, "env runtime secret leaked");
    assert.match(envRes.stdout, /never-present-marker/);

    // 3. Neither --target nor --target-map keeps exit-2 TARGET_MISSING; invalid domains are CONFIG_INVALID exit 2.
    for (const cmd of ["verify", "flake", "watch"]) {
      const missing = await runCliAsync([cmd, "--var", `API_TOKEN=${secret}`], { cwd: workDir, env });
      assert.equal(missing.status, 2, `${cmd}: ${missing.stderr}`);
      assert.match(missing.stderr, /TARGET_MISSING/);
      assert.equal(missing.stderr.includes(secret), false);
    }
    const badDomain = await runCliAsync(["verify", "--target-map", "desktop=./app"], { cwd: workDir, env });
    assert.equal(badDomain.status, 2, badDomain.stderr);
    assert.match(badDomain.stderr, /CONFIG_INVALID/);
    const badVar = await runCliAsync(["verify", "--target", ".", "--var", "no-equals-sign"], { cwd: workDir, env });
    assert.equal(badVar.status, 2, badVar.stderr);
    assert.match(badVar.stderr, /CONFIG_INVALID/);

    // 4. flake runs with --target-map only and stays secret-free.
    const flake = await runCliAsync(
      ["flake", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--var", `API_TOKEN=${secret}`, "--runs", "2", "--invariant", "inv-cli-ok"],
      { cwd: workDir, env }
    );
    assert.equal(flake.status, 0, flake.stdout + flake.stderr);
    assert.equal((flake.stdout + flake.stderr).includes(secret), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDirSafe(tmpDir);
  }
});

test("Cycle 8 CLI: verify --affected, watch --smart, lint --strength, and --help wiring", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c8-cli-"));
  const repoDir = path.join(tmpDir, "repo");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

  const git = (args: string[]): void => {
    const res = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: repoDir,
      env,
      encoding: "utf8"
    });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stdout}\n${res.stderr}`);
  };

  try {
    // 1. CLI help documents --affected, --smart, and --strength
    const helpRes = await runCliAsync(["help"], { cwd: repoDir, env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /verify[\s\S]*--affected/);
    assert.match(helpRes.stdout, /watch[\s\S]*--smart/);
    assert.match(helpRes.stdout, /lint[^\n]*--strength/);

    // 2. Build a clean git repository with two CLI scripts & contract invariants
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "c8-demo", type: "module" }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "users.mjs"), 'process.stdout.write("users-ok\\n");\n', "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "orders.mjs"), 'process.stdout.write("orders-ok\\n");\n', "utf8");
    fs.writeFileSync(
      path.join(repoDir, "src", "dispatch.mjs"),
      [
        'import { spawnSync } from "node:child_process";',
        'const script = process.argv[2];',
        'const res = spawnSync(process.execPath, [script], { encoding: "utf8" });',
        'process.stdout.write(res.stdout ?? "");',
        'process.exit(res.status ?? 1);'
      ].join("\n") + "\n",
      "utf8"
    );

    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: "c8-cli-impact", domains: ["cli"], sources: [] },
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
          id: "inv-users",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Runs src/users.mjs",
          tags: ["users"],
          input: { args: ["src/users.mjs"] },
          expected: { exitCode: 0, stdoutExact: "users-ok\n" },
          tolerance: {}
        },
        {
          id: "inv-orders",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Runs src/orders.mjs",
          tags: ["orders"],
          input: { args: ["src/orders.mjs"] },
          expected: { exitCode: 0, stdoutExact: "orders-ok\n" },
          tolerance: {}
        }
      ]
    };
    writeContract(contract, repoDir, { force: true });
    fs.writeFileSync(path.join(repoDir, ".gitignore"), ".vibecode/last-report.json\n.vibecode/report.html\n", "utf8");

    git(["init"]);
    git(["add", "."]);
    git(["commit", "-m", "initial"]);

    const targetCmd = `${quote(process.execPath)} ${quote(path.join(repoDir, "src", "dispatch.mjs"))}`;

    // 3. Clean git tree -> verify --affected returns clean pass exit 0 (never exit 2)
    const cleanRes = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report"], { cwd: repoDir, env });
    assert.equal(cleanRes.status, 0, cleanRes.stdout + cleanRes.stderr);
    const cleanJson = JSON.parse(cleanRes.stdout) as ParityReport & {
      note?: string;
      impact?: { selectedInvariantIds: string[]; fallbackToFull: boolean; docsOnly: boolean };
    };
    assert.equal(cleanJson.gate.status, "pass");
    assert.equal(cleanJson.gate.exitCode, 0);
    assert.equal(cleanJson.note, "No impacted invariants to re-run");
    assert.deepEqual(cleanJson.results, []);
    assert.deepEqual(cleanJson.impact?.selectedInvariantIds, []);

    const cleanPretty = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report", "--pretty"], {
      cwd: repoDir,
      env
    });
    assert.equal(cleanPretty.status, 0, cleanPretty.stdout + cleanPretty.stderr);
    assert.match(cleanPretty.stdout, /Impact analysis:/);
    assert.match(cleanPretty.stdout, /\[PASS\]/);
    assert.match(cleanPretty.stdout, /No impacted invariants to re-run/);

    // 4. Docs-only edit -> clean pass exit 0 with impact.docsOnly = true
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo Updated\n", "utf8");
    const docsRes = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report"], { cwd: repoDir, env });
    assert.equal(docsRes.status, 0, docsRes.stdout + docsRes.stderr);
    const docsJson = JSON.parse(docsRes.stdout) as ParityReport & {
      impact?: { docsOnly: boolean; selectedInvariantIds: string[] };
    };
    assert.equal(docsJson.gate.status, "pass");
    assert.equal(docsJson.impact?.docsOnly, true);
    assert.deepEqual(docsJson.impact?.selectedInvariantIds, []);
    assert.deepEqual(docsJson.results, []);

    // 5. Targeted code edit (src/users.mjs) -> runs ONLY inv-users
    fs.writeFileSync(path.join(repoDir, "src", "users.mjs"), '/* edit */\nprocess.stdout.write("users-ok\\n");\n', "utf8");
    const targetedRes = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report"], { cwd: repoDir, env });
    assert.equal(targetedRes.status, 0, targetedRes.stdout + targetedRes.stderr);
    const targetedJson = JSON.parse(targetedRes.stdout) as ParityReport & {
      impact?: { selectedInvariantIds: string[]; skippedInvariantIds: string[]; fallbackToFull: boolean };
    };
    assert.equal(targetedJson.gate.status, "pass");
    assert.equal(targetedJson.impact?.fallbackToFull, false);
    assert.deepEqual(targetedJson.impact?.selectedInvariantIds, ["inv-users"]);
    assert.deepEqual(targetedJson.impact?.skippedInvariantIds, ["inv-orders"]);
    assert.deepEqual(targetedJson.results.map((r) => r.id), ["inv-users"]);

    // 6. Intersecting --affected with disjoint --invariant yields clean pass exit 0 (no re-run needed)
    const disjointRes = await runCliAsync(
      ["verify", "--target", targetCmd, "--affected", "--invariant", "inv-orders", "--no-report"],
      { cwd: repoDir, env }
    );
    assert.equal(disjointRes.status, 0, disjointRes.stdout + disjointRes.stderr);
    const disjointJson = JSON.parse(disjointRes.stdout) as ParityReport & { note?: string };
    assert.equal(disjointJson.note, "No impacted invariants to re-run");
    assert.deepEqual(disjointJson.results, []);

    // 7. --affected --pretty renders Impact analysis above Parity report
    const targetedPretty = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report", "--pretty"], {
      cwd: repoDir,
      env
    });
    assert.equal(targetedPretty.status, 0, targetedPretty.stdout + targetedPretty.stderr);
    const impactIdx = targetedPretty.stdout.indexOf("Impact analysis:");
    const passIdx = targetedPretty.stdout.indexOf("[PASS]");
    assert.ok(impactIdx >= 0 && passIdx > impactIdx, "formatPrettyImpact must render above formatPrettyReport");

    // 8. Global config change (package.json) -> fail-closed fallback runs ALL invariants
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "c8-demo", version: "1.0.1", type: "module" }, null, 2) + "\n", "utf8");
    const fallbackRes = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report"], { cwd: repoDir, env });
    assert.equal(fallbackRes.status, 0, fallbackRes.stdout + fallbackRes.stderr);
    const fallbackJson = JSON.parse(fallbackRes.stdout) as ParityReport & {
      impact?: { fallbackToFull: boolean; fallbackReason: string };
    };
    assert.equal(fallbackJson.impact?.fallbackToFull, true);
    assert.equal(fallbackJson.impact?.fallbackReason, "global_config");
    assert.deepEqual(fallbackJson.results.map((r) => r.id), ["inv-users", "inv-orders"]);

    // 9. lint --strength emits strength report and honors --pretty
    const lintStrengthRes = await runCliAsync(["lint", "--strength"], { cwd: repoDir, env });
    assert.equal(lintStrengthRes.status, 0, lintStrengthRes.stdout + lintStrengthRes.stderr);
    const lintStrengthJson = JSON.parse(lintStrengthRes.stdout) as {
      ok: boolean;
      strength?: { ok: boolean; score: number; grade: string; hardeningBrief: string };
    };
    assert.equal(lintStrengthJson.ok, true);
    assert.ok(lintStrengthJson.strength);
    assert.equal(typeof lintStrengthJson.strength.score, "number");
    assert.match(lintStrengthJson.strength.grade, /^[ABCDF]$/);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("Cycle 9 CLI polish: clean single-quoted repro for double-quoted --target-map and --cache + --var bypass notice", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c9-polish-"));
  const secret = ["vc", "c9", "cache", "secret", String(process.pid), String(Date.now())].join("_");
  try {
    const workDir = path.join(tmpDir, "work");
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "ok.mjs"), 'process.stdout.write("c9-ok\\n");\n', "utf8");
    fs.writeFileSync(path.join(workDir, "bad.mjs"), 'process.stdout.write("c9-wrong\\n");\n', "utf8");

    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: new Date().toISOString(),
      generator: { name: "test", version: "0.4.0", adapter: "test" },
      target: { name: "c9-polish", domains: ["cli"], sources: [] },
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
          id: "inv-cli-c9",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "CLI prints c9-ok",
          tags: [],
          input: { args: [] },
          expected: { exitCode: 0, stdoutExact: "c9-ok\n" },
          tolerance: {}
        }
      ]
    };
    writeContract(contract, workDir, { force: true });

    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("VIBECODE_VAR_")) delete env[k];

    const quotedBadTarget = `"${process.execPath}" "${path.join(workDir, "bad.mjs")}"`;
    const quotedOkTarget = `"${process.execPath}" "${path.join(workDir, "ok.mjs")}"`;

    // 1. Failing verify with double-quoted --target-map wraps cleanly in single quotes (no ugly \" escapes)
    const failRes = await runCliAsync(
      ["verify", "--target-map", `cli=${quotedBadTarget}`, "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(failRes.status, 1, failRes.stdout + failRes.stderr);
    const failJson = JSON.parse(failRes.stdout) as ParityReport & { cacheBypassedReason?: string };
    const repro = String(failJson.results[0]?.repro ?? "");
    if (!quotedBadTarget.includes("'")) {
      assert.equal(
        repro.includes(`--target-map 'cli=${quotedBadTarget}'`),
        true,
        `Expected single-quoted --target-map in repro, got: ${repro}`
      );
      assert.equal(repro.includes('\\"'), false, `Expected no escaped double quotes in repro, got: ${repro}`);
    }
    assert.equal(failJson.cacheBypassedReason, undefined);

    // 2. verify --cache + --var emits cacheBypassedReason: "runtime_vars_present" in JSON and one-line note in --pretty
    const cacheVarJson = await runCliAsync(
      ["verify", "--target", quotedOkTarget, "--cache", "--var", `API_KEY=${secret}`, "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(cacheVarJson.status, 0, cacheVarJson.stdout + cacheVarJson.stderr);
    assert.equal((cacheVarJson.stdout + cacheVarJson.stderr).includes(secret), false);
    const parsedCacheVar = JSON.parse(cacheVarJson.stdout) as ParityReport & { cacheBypassedReason?: string };
    assert.equal(parsedCacheVar.gate.passed, true);
    assert.equal(parsedCacheVar.cacheBypassedReason, "runtime_vars_present");

    const cacheVarPretty = await runCliAsync(
      ["verify", "--target", quotedOkTarget, "--cache", "--var", `API_KEY=${secret}`, "--no-report", "--pretty"],
      { cwd: workDir, env }
    );
    assert.equal(cacheVarPretty.status, 0, cacheVarPretty.stdout + cacheVarPretty.stderr);
    assert.equal((cacheVarPretty.stdout + cacheVarPretty.stderr).includes(secret), false);
    assert.match(cacheVarPretty.stdout, /Note: replay cache bypassed \(runtime_vars_present\) for secret safety\./);

    // 3. verify --cache + VIBECODE_VAR_* env emits the same cacheBypassedReason & pretty note
    const cacheEnvJson = await runCliAsync(
      ["verify", "--target", quotedOkTarget, "--cache", "--no-report"],
      { cwd: workDir, env: { ...env, VIBECODE_VAR_API_KEY: secret } }
    );
    assert.equal(cacheEnvJson.status, 0, cacheEnvJson.stdout + cacheEnvJson.stderr);
    assert.equal((cacheEnvJson.stdout + cacheEnvJson.stderr).includes(secret), false);
    assert.equal(
      (JSON.parse(cacheEnvJson.stdout) as { cacheBypassedReason?: string }).cacheBypassedReason,
      "runtime_vars_present"
    );

    // 4. verify --cache without runtime vars omits cacheBypassedReason & pretty note
    const cacheOnlyJson = await runCliAsync(
      ["verify", "--target", quotedOkTarget, "--cache", "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(cacheOnlyJson.status, 0, cacheOnlyJson.stdout + cacheOnlyJson.stderr);
    assert.equal("cacheBypassedReason" in JSON.parse(cacheOnlyJson.stdout), false);

    const cacheOnlyPretty = await runCliAsync(
      ["verify", "--target", quotedOkTarget, "--cache", "--no-report", "--pretty"],
      { cwd: workDir, env }
    );
    assert.equal(cacheOnlyPretty.status, 0, cacheOnlyPretty.stdout + cacheOnlyPretty.stderr);
    assert.doesNotMatch(cacheOnlyPretty.stdout, /cache bypassed/i);

    // 5. verify --var without --cache also omits cacheBypassedReason
    const varOnlyJson = await runCliAsync(
      ["verify", "--target", quotedOkTarget, "--var", `API_KEY=${secret}`, "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(varOnlyJson.status, 0, varOnlyJson.stdout + varOnlyJson.stderr);
    assert.equal("cacheBypassedReason" in JSON.parse(varOnlyJson.stdout), false);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("Cycle 10 CLI wiring: perf_budget live execution, trends ledger, status --trends, and --affected filter", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c10-cli-"));
  const workDir = path.join(tmpDir, "work");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const secret = ["c10", "cli", "secret", "99887766"].join("_");
  const holdoutSentinel = "HOLDOUT_C10_CLI_SENTINEL_7741";
  let httpHits = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/fast") {
      httpHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, hit: httpHits }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const apiTarget = `http://127.0.0.1:${port}`;

  try {
    // 1. help output documents status --trends
    const helpRes = await runCliAsync(["--help"], { cwd: workDir });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /status \[--trends\] \[--pretty\]/);

    // Prepare workspace scripts + git repo for gitSha & consecutive verify --affected tests
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src", "greeter.js"), "export const version = 1;\n");
    fs.writeFileSync(
      path.join(workDir, "ok.mjs"),
      `const args = process.argv.slice(2);\nif (args.includes("--holdout")) { console.log(${JSON.stringify(holdoutSentinel)}); } else { console.log("ok"); }\n`
    );

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      const contract: ContractV02 = {
        schemaVersion: "0.2.0",
        createdAt: new Date().toISOString(),
        generator: { name: "test", version: "0.4.0", adapter: "test" },
        target: { name: "c10-cli-app", domains: ["cli", "api"], sources: [] },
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
            id: "inv-cmd-ok",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "CLI smoke check mapped to src/greeter.js",
            tags: ["smoke"],
            input: { args: ["src/greeter.js"] },
            expected: { exitCode: 0, stdoutContains: ["ok"] },
            tolerance: {}
          },
          {
            id: "inv-perf-http",
            domain: "api",
            type: "perf_budget",
            severity: "hard",
            description: "Fast HTTP latency and payload budget",
            tags: ["perf"],
            input: { kind: "http", method: "GET", path: "/fast", runs: 3, warmupRuns: 1 },
            expected: { status: 200, maxP95Ms: 5000, maxBytes: 1024 },
            tolerance: {}
          },
          {
            id: "inv-holdout",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Hidden holdout check",
            tags: ["holdout"],
            holdout: true,
            input: { args: ["--holdout"] },
            expected: { exitCode: 0, stdoutContains: [holdoutSentinel] },
            tolerance: {}
          }
        ]
      };
      writeContract(contract, workDir, { force: true, replaceHoldouts: true });
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    const gitRun = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: workDir, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stdout} ${r.stderr}`);
    };
    gitRun(["init"]);
    gitRun(["config", "user.email", "c10@example.com"]);
    gitRun(["config", "user.name", "C10 Test"]);
    gitRun(["add", "src/greeter.js", "ok.mjs", ".vibecode/contract.json"]);
    gitRun(["commit", "-m", "init"]);

    const env: Record<string, string | undefined> = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
    for (const k of Object.keys(env)) if (k.startsWith("VIBECODE_VAR_")) delete env[k];
    const cliTarget = `${quote(process.execPath)} ${quote(path.join(workDir, "ok.mjs"))}`;
    const trendsFile = path.join(workDir, ".vibecode", "trends.ndjson");

    // 2. verify --no-report does NOT create .vibecode/trends.ndjson
    const noRepRes = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(noRepRes.status, 0, noRepRes.stdout + noRepRes.stderr);
    assert.equal(fs.existsSync(trendsFile), false, "--no-report must not write trends.ndjson");
    assert.equal(httpHits, 4, "expected warmup(1) + runs(3) = 4 HTTP hits");

    // 3. verify --cache (twice!) still executes perf_budget live every time and appends to trends.ndjson safely
    const cacheRun1 = await runCliAsync(
      [
        "verify",
        "--target-map",
        `cli=${cliTarget}`,
        "--target-map",
        `api=${apiTarget}`,
        "--cache",
        "--var",
        `API_KEY=${secret}`
      ],
      { cwd: workDir, env }
    );
    assert.equal(cacheRun1.status, 0, cacheRun1.stdout + cacheRun1.stderr);
    assert.equal(httpHits, 8, "perf_budget must execute live on cache run 1");
    assert.equal(fs.existsSync(trendsFile), true, "verify should create .vibecode/trends.ndjson");

    const cacheRun2 = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--cache", "--mode", "exact"],
      { cwd: workDir, env }
    );
    assert.equal(cacheRun2.status, 0, cacheRun2.stdout + cacheRun2.stderr);
    assert.equal(httpHits, 12, "perf_budget must bypass replay cache on cache run 2 without vars");

    const rawTrends = fs.readFileSync(trendsFile, "utf8");
    assert.equal(rawTrends.includes(holdoutSentinel), false, "trends.ndjson must not leak holdout sentinel");
    assert.equal(rawTrends.includes("inv-holdout"), false, "trends.ndjson must not leak holdout ID");
    assert.equal(rawTrends.includes(secret), false, "trends.ndjson must not leak runtime var secret");
    assert.equal(rawTrends.includes(vaultDir), false, "trends.ndjson must not leak vault path");
    const trendLines = rawTrends
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { gitSha?: string; mode?: string; holdoutCount: number; visibleInvariants: Array<{ id: string }> });
    assert.equal(trendLines.length, 2);
    assert.match(String(trendLines[0].gitSha), /^[0-9a-f]{4,40}$/i);
    assert.equal(trendLines[0].mode, undefined);
    assert.equal(trendLines[1].mode, "exact");
    assert.equal(trendLines[0].holdoutCount, 1);
    assert.deepEqual(
      trendLines[0].visibleInvariants.map((v) => v.id).sort(),
      ["inv-cmd-ok", "inv-perf-http"]
    );

    // 4. Consecutive verify --affected runs never trigger false unmapped_code_change from .vibecode/trends.ndjson
    fs.writeFileSync(path.join(workDir, "src", "greeter.js"), "export const version = 2;\n");
    const aff1 = await runCliAsync(
      ["verify", "--affected", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`],
      { cwd: workDir, env }
    );
    assert.equal(aff1.status, 0, aff1.stdout + aff1.stderr);
    const aff1Json = JSON.parse(aff1.stdout) as ParityReport & {
      impact?: { fallbackToFull: boolean; fallbackReason: string; changedFiles: string[]; selectedInvariantIds: string[] };
    };
    assert.equal(aff1Json.impact?.fallbackToFull, false, JSON.stringify(aff1Json.impact));
    assert.equal(aff1Json.impact?.fallbackReason, "none");
    assert.equal(aff1Json.impact?.changedFiles.includes(".vibecode/trends.ndjson"), false);

    const aff2 = await runCliAsync(
      ["verify", "--affected", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`],
      { cwd: workDir, env }
    );
    assert.equal(aff2.status, 0, aff2.stdout + aff2.stderr);
    const aff2Json = JSON.parse(aff2.stdout) as ParityReport & {
      impact?: { fallbackToFull: boolean; fallbackReason: string; changedFiles: string[]; selectedInvariantIds: string[] };
    };
    assert.equal(aff2Json.impact?.fallbackToFull, false, JSON.stringify(aff2Json.impact));
    assert.equal(aff2Json.impact?.fallbackReason, "none");
    assert.equal(aff2Json.impact?.changedFiles.includes(".vibecode/trends.ndjson"), false);
    assert.equal(aff2Json.impact?.selectedInvariantIds.includes("inv-cmd-ok"), true);

    // 5. status (no --trends) omits trends; status --trends attaches trends JSON; --pretty renders [TRENDS]
    const statusPlain = await runCliAsync(["status"], { cwd: workDir, env });
    assert.equal(statusPlain.status, 0, statusPlain.stderr);
    assert.equal("trends" in JSON.parse(statusPlain.stdout), false);

    const statusTrends = await runCliAsync(["status", "--trends"], { cwd: workDir, env });
    assert.equal(statusTrends.status, 0, statusTrends.stderr);
    assert.equal(statusTrends.stdout.includes(holdoutSentinel), false);
    assert.equal(statusTrends.stdout.includes("inv-holdout"), false);
    assert.equal(statusTrends.stdout.includes(secret), false);
    const statusTrendsJson = JSON.parse(statusTrends.stdout) as {
      trends?: {
        runCount: number;
        windowSize: number;
        latest?: { affected?: boolean; holdoutCount: number };
        scoreSparkline: string;
        durationSparkline: string;
        hotspots: unknown[];
        summaryBrief: string;
      };
    };
    assert.equal(statusTrendsJson.trends?.runCount, 4);
    assert.equal(statusTrendsJson.trends?.windowSize, 4);
    assert.equal(statusTrendsJson.trends?.latest?.affected, true);
    assert.equal(statusTrendsJson.trends?.latest?.holdoutCount, 0);
    assert.equal(statusTrendsJson.trends?.scoreSparkline.length, 4);
    assert.equal(typeof statusTrendsJson.trends?.summaryBrief, "string");

    const statusPretty = await runCliAsync(["status", "--trends", "--pretty"], { cwd: workDir, env });
    assert.equal(statusPretty.status, 0, statusPretty.stderr);
    assert.match(statusPretty.stdout, /\[TRENDS\]/);
    assert.match(statusPretty.stdout, /Score sparkline:/);
    assert.match(statusPretty.stdout, /Latency sparkline:/);
    assert.equal(/\x1b\[/.test(statusPretty.stdout), false, "piped --pretty must omit ANSI escapes");
    assert.equal(statusPretty.stdout.includes(holdoutSentinel), false);
    assert.equal(statusPretty.stdout.includes("inv-holdout"), false);
    assert.equal(statusPretty.stdout.includes(secret), false);

    // 6. Non-fatal trend append when .vibecode/trends.ndjson cannot be written (directory obstruction)
    fs.rmSync(trendsFile, { force: true });
    fs.mkdirSync(trendsFile);
    const obstructedRes = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`],
      { cwd: workDir, env }
    );
    assert.equal(obstructedRes.status, 0, obstructedRes.stdout + obstructedRes.stderr);
    assert.equal((JSON.parse(obstructedRes.stdout) as ParityReport).gate.passed, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDirSafe(tmpDir);
  }
});

test("Cycle 11 CLI: ingest --from-tests (dir/file/--pretty/mutual-exclusivity) + verify/flake/watch fixtures & rollback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c11-cli-"));
  const workDir = path.join(tmpDir, "work");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const env: Record<string, string | undefined> = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
  for (const k of Object.keys(env)) if (k.startsWith("VIBECODE_VAR_")) delete env[k];

  const leakedTestToken = ["sk", "live", "FromTestsSecretHeader998877"].join("_");
  fs.writeFileSync(
    path.join(workDir, "tests", "api.test.ts"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("GET /health returns ok", async () => {',
      `  const res = await fetch("http://127.0.0.1:4000/health", { headers: { Authorization: "Bearer ${leakedTestToken}" } });`,
      "  assert.equal(res.status, 200);",
      "  const data = await res.json();",
      '  assert.equal(data.status, "ok");',
      "});",
      'test("GET /version returns 200", async () => {',
      '  const res = await fetch("http://127.0.0.1:4000/version");',
      "  assert.equal(res.status, 200);",
      "});",
      'test("GET /missing returns 404 not found", async () => {',
      '  const res = await fetch("http://127.0.0.1:4000/missing");',
      "  assert.equal(res.status, 404);",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "cmds.txt"), "echo hello\n", "utf8");

  let setupCalls = 0;
  let teardownCalls = 0;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && pathname === "/__setup") {
      setupCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && pathname === "/__teardown") {
      teardownCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const apiTarget = `http://127.0.0.1:${addr.port}`;

    // 1. ingest --from-tests with a directory succeeds and partitions holdouts while scrubbing secrets
    const dirIngest = await runCliAsync(["ingest", "--from-tests", "tests", "--name", "c11-imported", "--force"], {
      cwd: workDir,
      env
    });
    assert.equal(dirIngest.status, 0, dirIngest.stdout + dirIngest.stderr);
    const dirJson = JSON.parse(dirIngest.stdout) as {
      ok: boolean;
      command: string;
      invariants: number;
      visibleInvariants: number;
      holdouts: number;
      filesScanned: number;
      frameworks: string[];
    };
    assert.equal(dirJson.ok, true);
    assert.equal(dirJson.command, "ingest");
    assert.equal(dirJson.filesScanned, 1);
    assert.ok(dirJson.invariants >= 2);
    assert.ok(dirJson.holdouts >= 1);
    assert.ok(dirJson.frameworks.includes("node-test"));
    const contractText = fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8");
    assert.equal(contractText.includes(leakedTestToken), false, "contract must not contain raw test token");

    // 2. ingest --from-tests with a single file + --pretty formats cleanly without ANSI in pipes
    const filePretty = await runCliAsync(["ingest", "--from-tests", "tests/api.test.ts", "--pretty", "--force"], {
      cwd: workDir,
      env
    });
    assert.equal(filePretty.status, 0, filePretty.stdout + filePretty.stderr);
    assert.match(filePretty.stdout, /vibecode-anything import-tests \[OK\]/);
    assert.equal(/\x1b\[/.test(filePretty.stdout), false);

    // 3. Mutual exclusivity: combining --from-tests and --from-commands fails with exit 2 CONTRACT_INVALID
    const conflict = await runCliAsync(["ingest", "--from-tests", "tests", "--from-commands", "cmds.txt"], {
      cwd: workDir,
      env
    });
    assert.equal(conflict.status, 2, conflict.stdout + conflict.stderr);
    assert.match(conflict.stderr, /CONTRACT_INVALID/);
    assert.match(conflict.stderr, /Cannot combine --from-commands, --from-har, and --from-tests/);

    // 4. Declarative fixtures on verify + rollback + SPEC.md secret redaction
    const seedSentinel = "SEED_MARKER_OK_112233";
    const seedPrivateBody = "PRIVATE_SEED_ONLY_CONTENT_998877";
    const httpSetupHeaderSecret = ["fixture", "setup", "token", "776655"].join("_");
    fs.writeFileSync(
      path.join(workDir, "check-seed.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const seedFile = path.join(process.cwd(), "data", "seed.json");',
        'const markerFile = path.join(process.cwd(), "data", "ephemeral.txt");',
        'if (!fs.existsSync(seedFile)) { console.error("missing seed"); process.exit(1); }',
        'const parsed = JSON.parse(fs.readFileSync(seedFile, "utf8"));',
        'fs.writeFileSync(markerFile, "dirty-during-run", "utf8");',
        'process.stdout.write(`seeded=${parsed.marker}\\n`);'
      ].join("\n"),
      "utf8"
    );

    const prevVault = process.env.VIBECODE_VAULT_DIR;
    process.env.VIBECODE_VAULT_DIR = vaultDir;
    try {
      const fixtureContract: ContractV02 = {
        schemaVersion: "0.2.0",
        createdAt: new Date().toISOString(),
        generator: { name: "test", version: "0.4.0", adapter: "test" },
        target: { name: "c11-fixture-app", domains: ["cli", "api"], sources: [] },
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
          seedFiles: [{ path: "data/seed.json", content: JSON.stringify({ marker: seedSentinel, secret: seedPrivateBody }) }],
          snapshotPaths: ["data"],
          httpSetup: [
            {
              method: "POST",
              path: "/__setup",
              headers: { Authorization: `Bearer ${httpSetupHeaderSecret}` },
              expectStatus: 200,
              targetDomain: "api"
            }
          ],
          httpTeardown: [{ method: "POST", path: "/__teardown", expectStatus: 200, targetDomain: "api" }]
        },
        invariants: [
          {
            id: "inv-check-seed",
            domain: "cli",
            type: "command",
            severity: "hard",
            description: "Reads fixture seed and writes ephemeral file",
            tags: ["fixture"],
            input: { args: [] },
            expected: { exitCode: 0, stdoutContains: [`seeded=${seedSentinel}`] },
            tolerance: {}
          }
        ]
      };
      writeContract(fixtureContract, workDir, { force: true, replaceHoldouts: true });
      const { writeSpecFile } = await import("../dist/core/spec-writer.js");
      const specPath = writeSpecFile(workDir, { contract: fixtureContract });
      const specText = fs.readFileSync(specPath, "utf8");
      assert.match(specText, /## Fixtures & Rollback/);
      assert.match(specText, /\| Seed Files \| 1 \|/);
      assert.match(specText, /\| HTTP Setup \/ Teardown Hooks \| 1 \/ 1 \|/);
      assert.equal(specText.includes(seedPrivateBody), false, "SPEC.md must never echo raw seedFiles content");
      assert.equal(specText.includes(httpSetupHeaderSecret), false, "SPEC.md must never echo sensitive fixture headers");
    } finally {
      if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
      else process.env.VIBECODE_VAULT_DIR = prevVault;
    }

    const cliTarget = `${quote(process.execPath)} ${quote(path.join(workDir, "check-seed.mjs"))}`;

    // 4a. verify --pretty applies fixtures, prints [FIXTURES] ROLLED BACK, and restores workspace cleanly
    const prettyVerify = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--pretty", "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(prettyVerify.status, 0, prettyVerify.stdout + prettyVerify.stderr);
    assert.match(prettyVerify.stdout, /\[FIXTURES\] ROLLED BACK/);
    assert.equal(setupCalls, 1);
    assert.equal(teardownCalls, 1);
    assert.equal(fs.existsSync(path.join(workDir, "data", "seed.json")), false, "seeded file must be rolled back");
    assert.equal(fs.existsSync(path.join(workDir, "data", "ephemeral.txt")), false, "created file must be removed on rollback");

    // 4b. verify --no-fixtures skips setup/teardown and omits fixtureSummary
    const skipVerify = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--no-fixtures", "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(skipVerify.status, 1, "without fixtures seed file is missing so invariant fails");
    const skipReport = JSON.parse(skipVerify.stdout) as ParityReport;
    assert.equal(skipReport.fixtureSummary, undefined);
    assert.equal(setupCalls, 1, "httpSetup must not run when --no-fixtures is passed");
    assert.equal(teardownCalls, 1, "httpTeardown must not run when --no-fixtures is passed");

    // 5. Command hooks require explicit --allow-fixture-commands on verify and flake
    const cmdContract = readContract(workDir);
    cmdContract.fixtures = {
      ...cmdContract.fixtures,
      commandSetup: [{ command: process.execPath, args: ["-e", "process.exit(0)"] }],
      commandTeardown: [{ command: process.execPath, args: ["-e", "process.exit(0)"] }]
    };
    writeContract(cmdContract, workDir, { force: true, preserveHoldouts: true });

    const deniedVerify = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(deniedVerify.status, 2, deniedVerify.stdout + deniedVerify.stderr);
    assert.match(deniedVerify.stderr, /CONFIG_INVALID/);

    const allowedVerify = await runCliAsync(
      ["verify", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--allow-fixture-commands", "--no-report"],
      { cwd: workDir, env }
    );
    assert.equal(allowedVerify.status, 0, allowedVerify.stdout + allowedVerify.stderr);
    const allowedReport = JSON.parse(allowedVerify.stdout) as ParityReport;
    assert.equal(allowedReport.fixtureSummary?.applied, true);
    assert.equal(allowedReport.fixtureSummary?.commandSetupCount, 1);
    assert.equal(allowedReport.fixtureSummary?.commandTeardownCount, 1);

    const flakeAllowed = await runCliAsync(
      ["flake", "--target-map", `cli=${cliTarget}`, "--target-map", `api=${apiTarget}`, "--runs", "2", "--allow-fixture-commands"],
      { cwd: workDir, env }
    );
    assert.equal(flakeAllowed.status, 0, flakeAllowed.stdout + flakeAllowed.stderr);

    // 6. startWatch threads skipFixtures cleanly
    const watchEvents: ParityReport[] = [];
    const handle = await startWatch({
      targets: { cli: cliTarget, api: apiTarget },
      cwd: workDir,
      skipFixtures: true,
      maxRuns: 1,
      onRun: (ev) => watchEvents.push(ev.report)
    });
    await handle.done;
    assert.equal(watchEvents.length, 1);
    assert.equal(watchEvents[0].fixtureSummary, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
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

    // 2. cmdDiff --invariant <holdoutId> (JSON & --pretty), cmdDiff (all), and cmdDiff --baseline MUST mask holdouts without --reveal-holdouts.
    for (const holdoutId of ["inv-holdout-vault", "inv-holdout-inline"] as const) {
      const sentinel = holdoutId === "inv-holdout-vault" ? holdoutSentinel : inlineHoldoutSentinel;
      const diffOneJson = await runCliAsync(["diff", "--invariant", holdoutId], { cwd: repoDir, env });
      assert.equal(diffOneJson.status, 0, diffOneJson.stderr);
      assert.equal(diffOneJson.stdout.includes(sentinel), false, `diff --invariant ${holdoutId} leaked sentinel`);
      const parsedOne = JSON.parse(diffOneJson.stdout) as {
        metrics?: { redacted?: boolean };
        diff?: unknown;
        repro?: unknown;
        failures?: string[];
      };
      assert.equal(parsedOne.metrics?.redacted, true);
      assert.equal(parsedOne.diff, undefined);
      assert.equal(parsedOne.repro, undefined);
      assert.ok(parsedOne.failures && parsedOne.failures.length > 0);

      const diffOnePretty = await runCliAsync(["diff", "--invariant", holdoutId, "--pretty"], { cwd: repoDir, env });
      assert.equal(diffOnePretty.status, 0, diffOnePretty.stderr);
      assert.equal(diffOnePretty.stdout.includes(sentinel), false, `diff --invariant ${holdoutId} --pretty leaked sentinel`);
      assert.match(diffOnePretty.stdout, /\[holdout redacted\]/);
    }

    const diffAllJson = await runCliAsync(["diff"], { cwd: repoDir, env });
    assert.equal(diffAllJson.status, 0, diffAllJson.stderr);
    assert.equal(diffAllJson.stdout.includes(holdoutSentinel), false);
    assert.equal(diffAllJson.stdout.includes(inlineHoldoutSentinel), false);
    const parsedAll = JSON.parse(diffAllJson.stdout) as ParityReport;
    for (const hid of ["inv-holdout-vault", "inv-holdout-inline"]) {
      const entry = parsedAll.results.find((r) => r.id === hid);
      assert.ok(entry);
      assert.equal(entry.metrics?.redacted, true);
      assert.equal(entry.diff, undefined);
      assert.equal(entry.repro, undefined);
    }

    const diffBaseline = await runCliAsync(["diff", "--baseline", revealedBaselinePath, "--pretty"], {
      cwd: repoDir,
      env
    });
    assert.equal(diffBaseline.status, 0, diffBaseline.stderr);
    assert.equal(diffBaseline.stdout.includes(holdoutSentinel), false);
    assert.equal(diffBaseline.stdout.includes(inlineHoldoutSentinel), false);

    // Explicit --reveal-holdouts on diff reveals the holdout details on CLI when requested.
    const diffRevealed = await runCliAsync(["diff", "--invariant", "inv-holdout-vault", "--reveal-holdouts"], {
      cwd: repoDir,
      env
    });
    assert.equal(diffRevealed.status, 0, diffRevealed.stderr);
    assert.equal(diffRevealed.stdout.includes(holdoutSentinel), true);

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
    const codeAffected = await runCliAsync(["verify", "--target", targetCmd, "--affected", "--no-report"], {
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
    // 1. cmdHelp documents lock & run & diff flags cleanly
    const helpRes = await runCliAsync(["help"], { cwd: workDir, env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /lock[\s\S]*--probe[\s\S]*--route[\s\S]*--crawl-depth[\s\S]*--endpoints[\s\S]*--header[\s\S]*--fs-diff/);
    assert.match(
      helpRes.stdout,
      /run[\s\S]*--target-map[\s\S]*--var[\s\S]*--mode[\s\S]*--concurrency[\s\S]*--no-fixtures[\s\S]*--allow-fixture-commands/
    );
    assert.match(helpRes.stdout, /diff[^\n]*--reveal-holdouts/);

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
    for (const [label, text] of [
      ["stdout", passRun.stdout],
      ["stderr", passRun.stderr],
      ["last-report.json", finalReportRaw],
      ["history.json", fs.readFileSync(path.join(workDir, ".vibecode", "history.json"), "utf8")],
      ["report.html", fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8")]
    ] as const) {
      assert.equal(text.includes(cliSecret), false, `CLI secret leaked into ${label}`);
      assert.equal(text.includes(apiSecret), false, `API secret leaked into ${label}`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDirSafe(tmpDir);
  }
});
