#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { encodePng } from "../../dist/core/png.js";
import { PACKAGE_VERSION, readContract } from "../../dist/index.js";

interface CliJson {
  ok?: boolean;
  command?: string;
  domain?: string;
  invariants?: number;
  holdouts?: number;
  gate?: { passed?: boolean; status?: string; exitCode?: number };
  hard?: { passed?: number; total?: number; parity?: number };
  soft?: { passed?: number; total?: number };
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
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

function createMockAdbBinDir(dir: string, pngBuf: Buffer): { binDir: string; shimPath: string } {
  const binDir = path.join(dir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const refPngPath = path.join(binDir, "emulator-screen.png");
  fs.writeFileSync(refPngPath, pngBuf);

  const mockAdbJs = path.join(binDir, "adb-mock.mjs");
  fs.writeFileSync(
    mockAdbJs,
    `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const joined = args.join(" ");
const refPng = ${JSON.stringify(refPngPath)};
const uiXml = '<hierarchy rotation="0"><node text="Shop Home" resource-id="com.example.shop:id/header"/><node text="Checkout" resource-id="com.example.shop:id/checkout_btn"/></hierarchy>';

if (joined === "devices") {
  process.stdout.write("List of devices attached\\nemulator-5554\\tdevice\\n");
  process.exit(0);
}
if (joined.includes("shell pm path")) {
  process.stdout.write("package:/data/app/com.example.shop/base.apk\\n");
  process.exit(0);
}
if (joined.includes("logcat -c") || joined.includes("logcat -d")) {
  process.exit(0);
}
if (joined.includes("shell am start") || joined.includes("shell monkey")) {
  process.stdout.write("Status: ok\\n");
  process.exit(0);
}
if (joined.includes("shell pidof")) {
  process.stdout.write("8842\\n");
  process.exit(0);
}
if (joined.includes("shell uiautomator dump") || joined.includes("shell screencap -p") || joined.includes("shell rm -f")) {
  process.exit(0);
}
if (args.includes("pull")) {
  const pullIdx = args.indexOf("pull");
  const remote = args[pullIdx + 1] || "";
  const localOut = args[pullIdx + 2] || "";
  if (localOut) {
    fs.mkdirSync(path.dirname(localOut), { recursive: true });
    if (remote.endsWith(".xml")) {
      fs.writeFileSync(localOut, uiXml, "utf8");
    } else {
      fs.copyFileSync(refPng, localOut);
    }
  }
  process.exit(0);
}
process.exit(0);
`,
    "utf8"
  );

  const cmdShim = path.join(binDir, "adb.cmd");
  fs.writeFileSync(cmdShim, `@echo off\r\n"${process.execPath}" "${mockAdbJs}" %*\r\n`, "utf8");
  const posixShim = path.join(binDir, "adb");
  fs.writeFileSync(posixShim, `#!/bin/sh\nexec "${process.execPath}" "${mockAdbJs}" "$@"\n`, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(posixShim, 0o755);
  }
  return {
    binDir,
    shimPath: process.platform === "win32" ? cmdShim : posixShim
  };
}

function runVibecode(
  args: string[],
  cwd: string,
  envExtra: Record<string, string | undefined> = {}
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: CliJson | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as CliJson) : null;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function startMcpStdio(cwd: string, envExtra: Record<string, string | undefined>) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env: { ...process.env, ...envExtra, VIBECODE_MCP_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)!.resolve(msg);
        pending.delete(msg.id);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 30_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    child.kill();
    if (child.exitCode === null) {
      await once(child, "close").catch(() => {});
    }
  }

  return { request, notify, close };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex-v05-test-android-"));
const workDir = path.join(tempRoot, "work");
const androidDir = path.join(tempRoot, "android");
const mcpDir = path.join(tempRoot, "mcp");
const vaultDir = path.join(tempRoot, "vault");
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(androidDir, { recursive: true });
fs.mkdirSync(mcpDir, { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const prevVaultDir = process.env.VIBECODE_VAULT_DIR;
process.env.VIBECODE_VAULT_DIR = vaultDir;

try {
  // 0. Native `--version` check
  const verRes = await runVibecode(["--version"], workDir, { VIBECODE_VAULT_DIR: vaultDir });
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout, `vibecode-anything v${PACKAGE_VERSION}\n`);

  // 1. `--domain test` + `--no-default-probes` + `.vibecode/config.json` argv arrays
  const runnerScript = path.join(workDir, "suite runner.mjs");
  const callLog = path.join(workDir, "calls.log");
  fs.writeFileSync(
    runnerScript,
    `import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + "\\n");
if (args.length > 0 && args[0] !== "--suite") {
  console.error("Unexpected flag: " + args.join(" "));
  process.exit(2);
}
console.log("ALL TESTS PASSED\\n6 passed in 14ms");
`,
    "utf8"
  );

  // 1a. CLI `--domain test --no-default-probes` runs once with zero extra flags
  const testIngestRes = await runVibecode(
    ["ingest", "--domain", "test", "--source", `"${process.execPath}" "${runnerScript}"`, "--no-default-probes", "--force"],
    workDir,
    { VIBECODE_VAULT_DIR: vaultDir }
  );
  assert.equal(testIngestRes.status, 0, `test ingest failed:\n${testIngestRes.stdout}\n${testIngestRes.stderr}`);
  assert.equal(testIngestRes.json?.domain, "test");
  assert.equal(testIngestRes.json?.invariants, 1);

  const testVerifyRes = await runVibecode(
    ["verify", "--target", `"${process.execPath}" "${runnerScript}"`, "--strict"],
    workDir,
    { VIBECODE_VAULT_DIR: vaultDir }
  );
  assert.equal(testVerifyRes.status, 0, `test verify failed:\n${testVerifyRes.stdout}\n${testVerifyRes.stderr}`);
  assert.equal(testVerifyRes.json?.gate?.passed, true);

  // 1b. `.vibecode/config.json` argv arrays with spaces & quotes (Windows PowerShell-safe)
  const expr = `Write-Host 'v0.5.0 "argv"'`;
  const echoScript = path.join(workDir, "echo argv.mjs");
  fs.writeFileSync(echoScript, "console.log(JSON.stringify({ argv: process.argv.slice(2), ok: true }));\n", "utf8");
  fs.writeFileSync(
    path.join(workDir, ".vibecode", "config.json"),
    JSON.stringify(
      {
        domain: "cli",
        name: "v05-argv-demo",
        source: [process.execPath, "echo argv.mjs", "--expr", expr],
        target: [process.execPath, "echo argv.mjs", "--expr", expr],
        noDefaultProbes: true,
        probes: [["--label", "hello world"]]
      },
      null,
      2
    ),
    "utf8"
  );

  const cfgIngestRes = await runVibecode(["ingest", "--force"], workDir, { VIBECODE_VAULT_DIR: vaultDir });
  assert.equal(cfgIngestRes.status, 0, `config.json ingest failed:\n${cfgIngestRes.stdout}\n${cfgIngestRes.stderr}`);
  assert.equal(cfgIngestRes.json?.invariants, 1);
  assert.equal(cfgIngestRes.json?.holdouts, 0);

  const cfgVerifyRes = await runVibecode(["verify", "--strict"], workDir, { VIBECODE_VAULT_DIR: vaultDir });
  assert.equal(cfgVerifyRes.status, 0, `config.json verify failed:\n${cfgVerifyRes.stdout}\n${cfgVerifyRes.stderr}`);
  assert.equal(cfgVerifyRes.json?.gate?.passed, true);

  console.log(
    `1. test + noDefaultProbes + config.json argv -> ok (domain=test, argvSafe=true, gate=${cfgVerifyRes.json?.gate?.status})`
  );

  // 2. `--domain android --device emulator-5554` with cross-platform mock `adb` shim
  const pngBuf = makeSolidPng(16, 16, 40, 180, 90);
  const { binDir, shimPath } = createMockAdbBinDir(tempRoot, pngBuf);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const adbEnv: Record<string, string | undefined> = {
    VIBECODE_VAULT_DIR: vaultDir,
    [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] ?? ""}`,
    VIBECODE_ADB_PATH: shimPath
  };

  const androidIngestRes = await runVibecode(
    ["ingest", "--domain", "android", "--source", "com.example.shop/.MainActivity", "--device", "emulator-5554", "--force"],
    androidDir,
    adbEnv
  );
  assert.equal(
    androidIngestRes.status,
    0,
    `android ingest failed:\n${androidIngestRes.stdout}\n${androidIngestRes.stderr}`
  );
  assert.equal(androidIngestRes.json?.domain, "android");
  assert.equal(androidIngestRes.json?.invariants, 2);

  const androidContract = readContract(androidDir);
  assert.deepEqual(androidContract.target.domains, ["android"]);

  const androidVerifyRes = await runVibecode(
    ["verify", "--target", "com.example.shop/.MainActivity", "--device", "emulator-5554", "--strict"],
    androidDir,
    adbEnv
  );
  assert.equal(
    androidVerifyRes.status,
    0,
    `android verify failed:\n${androidVerifyRes.stdout}\n${androidVerifyRes.stderr}`
  );
  assert.equal(androidVerifyRes.json?.gate?.passed, true);
  assert.equal(androidVerifyRes.json?.hard?.passed, 1);
  assert.equal(androidVerifyRes.json?.soft?.passed, 1);

  console.log(
    `2. android --device emulator-5554 -> ok (hard=${androidVerifyRes.json?.hard?.passed}/${androidVerifyRes.json?.hard?.total}, soft=${androidVerifyRes.json?.soft?.passed}/${androidVerifyRes.json?.soft?.total})`
  );

  // 3. Stdio MCP `vibecode_ingest` + `vibecode_verify` for `test` and `android`
  const mcpRunner = path.join(mcpDir, "mcp-tests.mjs");
  fs.writeFileSync(mcpRunner, 'console.log("ALL TESTS PASSED\\n3 passed in 8ms");\n', "utf8");

  const mcp = startMcpStdio(mcpDir, adbEnv);
  try {
    const init = await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tech-v05-test-android-example", version: "1.0.0" }
    });
    assert.equal(init.jsonrpc, "2.0");
    mcp.notify("notifications/initialized");

    const mcpTestIngest = await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { domain: "test", source: `node mcp-tests.mjs`, force: true }
    });
    assert.equal((mcpTestIngest.result as { isError?: boolean })?.isError, undefined);

    const mcpTestVerify = await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: `node mcp-tests.mjs`, strict: true }
    });
    assert.equal(
      (mcpTestVerify.result as { structuredContent?: { gate?: { passed?: boolean } } })?.structuredContent?.gate?.passed,
      true
    );

    const mcpAndroidIngest = await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "android",
        source: "com.example.shop/.MainActivity",
        device: "emulator-5554",
        force: true
      }
    });
    assert.equal((mcpAndroidIngest.result as { isError?: boolean })?.isError, undefined);

    const mcpAndroidVerify = await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: "com.example.shop/.MainActivity", strict: true }
    });
    const mcpAndroidData = (
      mcpAndroidVerify.result as { structuredContent?: { gate?: { passed?: boolean }; hard?: { passed?: number } } }
    )?.structuredContent;
    assert.equal(mcpAndroidData?.gate?.passed, true);

    console.log("3. mcp stdio test + android verify -> ok (test=pass, android=pass)");
  } finally {
    await mcp.close();
  }
} finally {
  if (prevVaultDir === undefined) {
    delete process.env.VIBECODE_VAULT_DIR;
  } else {
    process.env.VIBECODE_VAULT_DIR = prevVaultDir;
  }
  removeDirSafe(tempRoot);
}
