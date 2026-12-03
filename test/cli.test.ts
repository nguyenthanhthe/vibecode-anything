import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { encodePng } from "../dist/core/png.js";

const CLI = path.resolve("dist/cli.js");
const quote = (s: string) => `"${s}"`;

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

    const watchHelp = spawnSync(process.execPath, [CLI, "watch", "--help"], {
      cwd: tmpDir,
      encoding: "utf8"
    });
    assert.equal(watchHelp.status, 0, watchHelp.stderr);
    assert.match(watchHelp.stdout, /vibecode-anything v0\.3\.0/);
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
    assert.equal(
      visibleFail.repro,
      `vibecode-anything verify --target "${brokenCmd.replace(/"/g, '\\"')}" --invariant inv-cli-emit --strict`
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
