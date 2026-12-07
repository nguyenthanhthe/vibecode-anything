import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_MCP_FRAME_BYTES,
  MAX_MCP_JSON_DEPTH,
  MAX_MCP_TIMEOUT_MS,
  VibecodeError,
  compareLiveTargets,
  connectMcpClient,
  diagnoseReport,
  diffContracts,
  ingest,
  loadProjectConfig,
  makeDefaultContract,
  sanitizeMcpJsonValue,
  validateMcpCmdShimTokens,
  validateServeCommand,
  verifyContract,
  verifyMcpProtocol,
  writeSpecFile
} from "../dist/index.js";
import { evaluateAntiCheat } from "../dist/core/anti-cheat.js";
import type { ContractV02, Invariant, OracleContext } from "../dist/core/types.js";
import { createMcpServer } from "../dist/mcp/server.js";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // ignore transient Windows cleanup lock
    }
  }
}

async function withPatchedEnv<T>(
  patch: Record<string, string | undefined>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

function runCli(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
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
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`CLI timed out (${args.join(" ")}): stderr=${stderr}`));
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

function writeScript(dir: string, filename: string, code: string): string {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, code, "utf8");
  return filePath;
}

// ============================================================================
// 1. Framing Smuggling & Resource Exhaustion
// ============================================================================

test("adversarial cycle5 mcp 1a: rejects duplicate, zero, negative, NaN, hex, overflow, and oversized Content-Length headers", async () => {
  await withTempDir("vc-c5-cl-smuggle-", async (dir) => {
    const smuggleScript = writeScript(
      dir,
      "smuggle-server.mjs",
      `
const mode = process.env.SMUGGLE_MODE || "";
const okBody = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {} } });
if (mode === "dup-identical") {
  process.stdout.write("Content-Length: " + Buffer.byteLength(okBody) + "\\r\\nContent-Length: " + Buffer.byteLength(okBody) + "\\r\\n\\r\\n" + okBody);
} else if (mode === "dup-conflict") {
  process.stdout.write("Content-Length: 10\\r\\nContent-Length: " + Buffer.byteLength(okBody) + "\\r\\n\\r\\n" + okBody);
} else if (mode === "zero") {
  process.stdout.write("Content-Length: 0\\r\\n\\r\\n");
} else if (mode === "negative") {
  process.stdout.write("Content-Length: -1\\r\\n\\r\\n");
} else if (mode === "nan") {
  process.stdout.write("Content-Length: NaN\\r\\n\\r\\n");
} else if (mode === "hex") {
  process.stdout.write("Content-Length: 0x10\\r\\n\\r\\n");
} else if (mode === "overflow") {
  process.stdout.write("Content-Length: 999999999999\\r\\n\\r\\n" + okBody);
} else if (mode === "oversized") {
  process.stdout.write("Content-Length: " + (${MAX_MCP_FRAME_BYTES} + 1) + "\\r\\n\\r\\n" + okBody);
}
setTimeout(() => {}, 5000);
`
    );

    const modes = [
      "dup-identical",
      "dup-conflict",
      "zero",
      "negative",
      "nan",
      "hex",
      "overflow",
      "oversized"
    ];
    for (const mode of modes) {
      const client = await connectMcpClient({
        command: [process.execPath, smuggleScript],
        env: { SMUGGLE_MODE: mode },
        timeoutMs: 2000
      });
      const pid = client.pid;
      try {
        await assert.rejects(
          () => client.initialize(),
          (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR",
          `Expected BRIDGE_FORMAT_ERROR for Content-Length mode=${mode}`
        );
      } finally {
        await client.close();
      }
      if (pid) {
        assert.equal(await waitForPidExit(pid), true, `Child ${pid} leaked after mode=${mode}`);
      }
    }
  });
});

test("adversarial cycle5 mcp 1b: rejects oversized NDJSON frame (> MAX_MCP_FRAME_BYTES) without OOM", async () => {
  await withTempDir("vc-c5-ndjson-oversize-", async (dir) => {
    const bigScript = writeScript(
      dir,
      "oversize-ndjson.mjs",
      `
const pad = "x".repeat(${MAX_MCP_FRAME_BYTES} + 128);
process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"pad":"' + pad + '"}}\\n');
setTimeout(() => {}, 15000);
`
    );
    const client = await connectMcpClient({
      command: [process.execPath, bigScript],
      framing: "ndjson",
      timeoutMs: 10000
    });
    const pid = client.pid;
    try {
      await assert.rejects(
        () => client.initialize(),
        (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
      );
    } finally {
      await client.close();
    }
    if (pid) {
      assert.equal(await waitForPidExit(pid), true);
    }
  });
});

test("adversarial cycle5 mcp 1c: handles Content-Type before Content-Length, multi-byte UTF-8 boundaries, and strict framing mismatches", async () => {
  await withTempDir("vc-c5-utf8-framing-", async (dir) => {
    const clScript = writeScript(
      dir,
      "cl-utf8-server.mjs",
      `
function sendFramed(obj) {
  const json = JSON.stringify(obj);
  const bytes = Buffer.from(json, "utf8");
  process.stdout.write("Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\nContent-Length: " + bytes.length + "\\r\\n\\r\\n");
  process.stdout.write(bytes);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const hdr = buf.subarray(0, sep).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.subarray(sep + 4 + len);
    const req = JSON.parse(body);
    if (req.method === "initialize") {
      sendFramed({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "utf8-srv", version: "1.0" } } });
    } else if (req.method === "ping") {
      sendFramed({ jsonrpc: "2.0", id: req.id, result: { emoji: "🚀日本語café" } });
    }
  }
});
`
    );

    const ndjsonScript = writeScript(
      dir,
      "ndjson-only-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
  }
});
`
    );

    // 1. Valid Content-Type before Content-Length + multi-byte UTF-8 (🚀 + CJK)
    const okClient = await connectMcpClient({
      command: [process.execPath, clScript],
      framing: "content-length",
      timeoutMs: 3000
    });
    try {
      const init = await okClient.initialize();
      assert.equal(init.protocolVersion, "2025-06-18");
      const pingRes = await okClient.ping();
      assert.equal(pingRes.ok, true);
      assert.equal((pingRes.result as { emoji?: string })?.emoji, "🚀日本語café");
      assert.equal(okClient.detectedFraming, "content-length");
      assert.equal(okClient.getStdoutHygiene().clean, true);
    } finally {
      await okClient.close();
    }

    // 2. Strict framing: "ndjson" rejects Content-Type + Content-Length framed server
    const immediateClScript = writeScript(
      dir,
      "immediate-cl-server.mjs",
      `
const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {} } }), "utf8");
process.stdout.write("Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\nContent-Length: " + body.length + "\\r\\n\\r\\n");
process.stdout.write(body);
setTimeout(() => {}, 5000);
`
    );
    const strictNdjsonClient = await connectMcpClient({
      command: [process.execPath, immediateClScript],
      framing: "ndjson",
      timeoutMs: 2000
    });
    try {
      await assert.rejects(
        () => strictNdjsonClient.initialize(),
        (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
      );
    } finally {
      await strictNdjsonClient.close();
    }

    // 3. Strict framing: "content-length" rejects bare NDJSON server
    // Note: ndjson server won't parse Content-Length header; simulate server replying with bare NDJSON immediately
    const bareReplyScript = writeScript(
      dir,
      "bare-ndjson-immediate.mjs",
      `
process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}\\n');
setTimeout(() => {}, 5000);
`
    );
    const strictClClient = await connectMcpClient({
      command: [process.execPath, bareReplyScript],
      framing: "content-length",
      timeoutMs: 2000
    });
    try {
      await assert.rejects(
        () => strictClClient.initialize(),
        (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
      );
    } finally {
      await strictClClient.close();
    }

    // Silence unused warning by verifying ndjsonScript in auto mode works
    const autoNdjson = await connectMcpClient({
      command: [process.execPath, ndjsonScript],
      framing: "auto",
      timeoutMs: 2000
    });
    try {
      const init = await autoNdjson.initialize();
      assert.equal(init.protocolVersion, "2025-06-18");
      assert.equal(autoNdjson.detectedFraming, "ndjson");
    } finally {
      await autoNdjson.close();
    }
  });
});

// ============================================================================
// 2. Prototype Pollution & Deep JSON Bombs
// ============================================================================

test("adversarial cycle5 mcp 2a: sanitizes __proto__/constructor/prototype in RPC & inputSchema, fails oracle, and rejects depth > 32", async () => {
  await withTempDir("vc-c5-proto-depth-", async (dir) => {
    const protoServer = writeScript(
      dir,
      "proto-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function makeNested(depth) {
  let obj = { leaf: 1 };
  for (let i = 0; i < depth; i++) obj = { n: obj };
  return obj;
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(req.id) + ',"result":{"tools":[{"name":"t1","inputSchema":{"type":"object","__proto__":{"polluted":true},"properties":{"constructor":{"type":"string"},"prototype":{"type":"string"}}}}]}}\\n');
  } else if (req.method === "tools/call") {
    process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(req.id) + ',"result":{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"content":[{"type":"text","text":"ok"}]}}\\n');
  } else if (req.method === "test/depth_ok") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: makeNested(${MAX_MCP_JSON_DEPTH - 2}) }) + "\\n");
  } else if (req.method === "test/depth_bomb") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: makeNested(${MAX_MCP_JSON_DEPTH} + 1) }) + "\\n");
  }
});
`
    );

    // Direct sanitizeMcpJsonValue checks
    const evilParsed = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"safe":1}');
    const san = sanitizeMcpJsonValue(evilParsed, MAX_MCP_JSON_DEPTH);
    assert.equal(san.prototypePollutionAttempted, true);
    assertObjectPrototypeClean("direct sanitizeMcpJsonValue");
    assert.equal(Object.prototype.hasOwnProperty.call(san.value, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(san.value, "constructor"), false);

    // Oracle fails on prototype pollution in tools/list inputSchema
    const listOutcome = await verifyMcpProtocol(
      {
        id: "inv-proto-tools",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "proto in tools/list",
        tags: [],
        sourceId: "src-1",
        input: { op: "list_tools" },
        expected: { exactToolNames: ["t1"], requireCleanStdout: true },
        tolerance: {}
      },
      { target: `"${process.execPath}" "${protoServer}"` }
    );
    assert.equal(listOutcome.status, "fail");
    assert.ok(
      (listOutcome.failures ?? []).some((f) => f.includes("forbidden prototype key")),
      `Expected prototype key failure, got: ${JSON.stringify(listOutcome.failures)}`
    );
    assertObjectPrototypeClean("after tools/list proto");

    // Oracle fails on prototype pollution in tools/call result
    const callOutcome = await verifyMcpProtocol(
      {
        id: "inv-proto-call",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "proto in tools/call",
        tags: [],
        sourceId: "src-1",
        input: { op: "rpc", method: "tools/call", params: { name: "t1", arguments: {} } },
        expected: { textExact: "ok", requireCleanStdout: true },
        tolerance: {}
      },
      { target: `"${process.execPath}" "${protoServer}"` }
    );
    assert.equal(callOutcome.status, "fail");
    assert.ok((callOutcome.failures ?? []).some((f) => f.includes("forbidden prototype key")));
    assertObjectPrototypeClean("after tools/call proto");

    // Depth <= 32 succeeds, depth > 32 throws BRIDGE_FORMAT_ERROR
    const client = await connectMcpClient({ command: [process.execPath, protoServer], timeoutMs: 3000 });
    try {
      await client.initialize();
      const okRes = await client.request("test/depth_ok");
      assert.ok(okRes.result);
      await assert.rejects(
        () => client.request("test/depth_bomb"),
        (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
      );
    } finally {
      await client.close();
    }
    assertObjectPrototypeClean("after depth bomb");
  });
});

test("adversarial cycle5 mcp 2b: rejects __proto__/constructor/prototype in config.json probes, CLI --probes/--probe, and MCP vibecode_ingest/vibecode_compare probes", async () => {
  await withTempDir("vc-c5-probe-proto-", async (dir) => {
    const dummySrv = writeScript(
      dir,
      "dummy-srv.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [] } }) + "\\n");
  }
});
`
    );
    const srvCmd = `"${process.execPath}" "${dummySrv}"`;

    // 1. config.json probes with __proto__ / constructor / prototype
    const vcDir = path.join(dir, ".vibecode");
    fs.mkdirSync(vcDir, { recursive: true });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      fs.writeFileSync(
        path.join(vcDir, "config.json"),
        `{"domain":"mcp","probes":[{"method":"ping","params":{"${key}":{"polluted":true}}}]}`,
        "utf8"
      );
      assert.throws(
        () => loadProjectConfig(dir),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `loadProjectConfig must reject ${key} in MCP probes`
      );
    }
    fs.rmSync(vcDir, { recursive: true, force: true });

    // 2. CLI --probes file with __proto__
    const badProbesFile = path.join(dir, "bad-probes.json");
    fs.writeFileSync(
      badProbesFile,
      `[{"method":"tools/call","params":{"name":"x","arguments":{"__proto__":{"polluted":true}}}}]`,
      "utf8"
    );
    const cliIngest = await runCli(
      ["ingest", "--domain", "mcp", "--source", srvCmd, "--probes", badProbesFile],
      { cwd: dir }
    );
    assert.notEqual(cliIngest.exitCode, 0);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false);

    // 3. CLI --probe inline JSON with __proto__
    const cliProbe = await runCli(
      ["ingest", "--domain", "mcp", "--source", srvCmd, "--probe", '{"method":"ping","params":{"__proto__":{"polluted":true}}}'],
      { cwd: dir }
    );
    assert.notEqual(cliProbe.exitCode, 0);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false);

    // 4. MCP vibecode_ingest and vibecode_compare probes (including nested depth 18)
    const deepProto = (() => {
      let cur: Record<string, unknown> = JSON.parse('{"__proto__":{"polluted":true}}');
      for (let i = 0; i < 18; i++) cur = { nested: cur };
      return { method: "ping", params: cur };
    })();
    const mcpServer = createMcpServer({ cwd: dir });
    for (const toolName of ["vibecode_ingest", "vibecode_compare"] as const) {
      for (const badProbe of [
        JSON.parse('{"method":"ping","params":{"__proto__":{"polluted":true}}}'),
        JSON.parse('{"method":"ping","expected":{"constructor":{"polluted":true}}}'),
        deepProto
      ]) {
        const resp = (await mcpServer.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: toolName,
            arguments:
              toolName === "vibecode_ingest"
                ? { domain: "mcp", source: srvCmd, probes: [badProbe] }
                : { domain: "mcp", ref: srvCmd, target: srvCmd, probes: [badProbe] }
          }
        })) as { result?: { isError?: boolean }; error?: unknown };
        assert.ok(resp.error || resp.result?.isError === true, `MCP ${toolName} must reject forbidden probe key`);
      }
    }
    assertObjectPrototypeClean("after probe pollution tests");
  });
});

// ============================================================================
// 3. Stdout Garbage Injection, Early Crash, Hang, & Zombie Cleanup
// ============================================================================

test("adversarial cycle5 mcp 3a: detects leading, interleaved, and trailing stdout garbage via requireCleanStdout", async () => {
  await withTempDir("vc-c5-garbage-", async (dir) => {
    const noisyScript = writeScript(
      dir,
      "noisy-server.mjs",
      `
import readline from "node:readline";
console.log("debug: starting mcp server");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
    console.log("debug: initialized ok");
  } else if (req.method === "ping") {
    console.log("debug: interleaved before ping");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
    process.stdout.write("trailing garbage without newline");
  }
});
`
    );

    const outcome = await verifyMcpProtocol(
      {
        id: "inv-clean-stdout",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "require clean stdout",
        tags: [],
        sourceId: "src-1",
        input: { op: "rpc", method: "ping" },
        expected: { jsonSchema: { type: "object" }, requireCleanStdout: true },
        tolerance: {}
      },
      { target: `"${process.execPath}" "${noisyScript}"` }
    );
    assert.equal(outcome.status, "fail");
    assert.ok((outcome.failures ?? []).some((f) => f.includes("stdout pollution")));
    assert.ok((outcome.metrics?.stdoutGarbageLines as number) >= 2);
  });
});

test("adversarial cycle5 mcp 3b: sendRawFrame malformed JSON (-32700 + survival), early crash without EPIPE hang, and SIGTERM-ignoring zombie cleanup", async () => {
  await withTempDir("vc-c5-raw-crash-hang-", async (dir) => {
    const resilientSrv = writeScript(
      dir,
      "resilient-raw.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\\n");
    return;
  }
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  }
});
`
    );

    // 1. sendRawFrame without trailing \n returns -32700 id: null and survives ping
    const resilientRes = await verifyMcpProtocol(
      {
        id: "inv-raw-ok",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "raw malformed frame recovery",
        tags: [],
        sourceId: "src-1",
        input: { op: "raw", rawFrame: "{not-valid-json" },
        expected: { expectRpcError: true, rpcErrorCode: -32700, mustSurviveAfter: true, requireCleanStdout: false },
        tolerance: {}
      },
      { target: `"${process.execPath}" "${resilientSrv}"` }
    );
    assert.equal(resilientRes.status, "pass", `Expected pass, got: ${JSON.stringify(resilientRes)}`);

    // 2. Crashing server exits right after malformed JSON -> fails cleanly & fast without EPIPE or timeout hang
    const crashSrv = writeScript(
      dir,
      "crash-on-malformed.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch {
    process.exit(1);
  }
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
  }
});
`
    );
    const t0 = Date.now();
    const crashRes = await verifyMcpProtocol(
      {
        id: "inv-raw-crash",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "crashing server on raw frame",
        tags: [],
        sourceId: "src-1",
        input: { op: "raw", rawFrame: "{not-valid-json", timeoutMs: 15_000 },
        expected: { expectRpcError: true, rpcErrorCode: -32700, mustSurviveAfter: true, requireCleanStdout: false },
        tolerance: {}
      },
      { target: `"${process.execPath}" "${crashSrv}"` }
    );
    const elapsed = Date.now() - t0;
    assert.equal(crashRes.status, "fail");
    assert.ok(elapsed < 10_000, `Crashing server should not hang for timeoutMs (took ${elapsed}ms)`);

    // 3. Hung server ignoring SIGTERM hits timeoutMs cleanly and leaves zero zombie PIDs
    const hangSrv = writeScript(
      dir,
      "hang-ignore-sigterm.mjs",
      `
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`
    );
    const client = await connectMcpClient({
      command: [process.execPath, hangSrv],
      timeoutMs: 120
    });
    const pid = client.pid;
    assert.ok(pid && pid > 0);
    await assert.rejects(
      () => client.initialize(),
      (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_TIMEOUT"
    );
    await client.close();
    assert.equal(await waitForPidExit(pid), true, `Hung server PID ${pid} remained alive after close()`);
  });
});

// ============================================================================
// 4. Windows .cmd/.bat Shim & Command / URL Injection
// ============================================================================

test("adversarial cycle5 mcp 4a: Windows .cmd/.bat shim metacharacter & resolved sandbox token checks work cross-platform via platform: 'win32'", async () => {
  await withTempDir("vc-c5-winshim-", async (dir) => {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const shimPath = path.join(binDir, "mcpshim.cmd");
    const batPath = path.join(binDir, "mcpbat.bat");
    fs.writeFileSync(shimPath, "@echo off\r\n", "utf8");
    fs.writeFileSync(batPath, "@echo off\r\n", "utf8");
    const winEnv = { PATH: binDir, PATHEXT: ".CMD;.BAT;.EXE" };

    // 1. Bare command resolved via PATH/PATHEXT under platform: "win32"
    const resolved = validateServeCommand('mcpshim --flag "ok"', {
      platform: "win32",
      env: winEnv
    });
    assert.equal(resolved[0].toLowerCase(), shimPath.toLowerCase());

    // 2. Unsafe metacharacters rejected by connectMcpClient under platform: "win32" before spawn
    const unsafeTokens = ["a&b", "a|b", "a^b", "%VAR%", "a>b", "a<b", "a\rb", "a\nb", "!VAR!"];
    for (const bad of unsafeTokens) {
      await assert.rejects(
        () =>
          connectMcpClient({
            command: ["mcpshim", bad],
            env: winEnv,
            platform: "win32"
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for bare .cmd shim arg=${JSON.stringify(bad)}`
      );
      await assert.rejects(
        () =>
          connectMcpClient({
            command: [batPath, bad],
            env: winEnv,
            platform: "win32"
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for explicit .bat shim arg=${JSON.stringify(bad)}`
      );
    }

    // 3. Unquoted semicolon in command string rejected by validateServeCommand / connectMcpClient
    await assert.rejects(
      () =>
        connectMcpClient({
          command: "mcpshim arg1 ; whoami",
          env: winEnv,
          platform: "win32"
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    // 4. Resolved sandbox token introducing unsafe char via cwd path (post-resolveCommandForSandbox check)
    const unsafeCwd = path.join(dir, "sub&dir");
    fs.mkdirSync(unsafeCwd, { recursive: true });
    fs.writeFileSync(path.join(unsafeCwd, "arg.txt"), "hi", "utf8");
    assert.throws(
      () => validateMcpCmdShimTokens([shimPath, path.join(unsafeCwd, "arg.txt")], "win32"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () =>
        connectMcpClient({
          command: [shimPath, "./arg.txt"],
          cwd: unsafeCwd,
          env: winEnv,
          platform: "win32"
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });
});

test("adversarial cycle5 mcp 4b: rejects HTTP/WS URLs and control chars as --domain mcp source/target over MCP and CLI/SDK", async () => {
  await withTempDir("vc-c5-mcp-urls-", async (dir) => {
    const validSrv = writeScript(
      dir,
      "valid-srv.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
  }
});
`
    );
    const validCmd = `"${process.execPath}" "${validSrv}"`;
    const mcpServer = createMcpServer({ cwd: dir });

    // 1. Over MCP: HTTP/WS URLs and control chars rejected with CONTRACT_INVALID / CONFIG_INVALID
    for (const bad of [
      "https://example.com/mcp",
      "http://127.0.0.1:8080/mcp",
      "ws://example.com/mcp",
      "wss://127.0.0.1:8080/mcp",
      "node srv.js\nwhoami"
    ]) {
      const ingResp = (await mcpServer.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "vibecode_ingest", arguments: { domain: "mcp", source: bad } }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(ingResp.error || ingResp.result?.isError === true, `MCP ingest must reject ${JSON.stringify(bad)}`);

      const cmpRefResp = (await mcpServer.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "vibecode_compare", arguments: { domain: "mcp", ref: bad, target: validCmd } }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(cmpRefResp.error || cmpRefResp.result?.isError === true, `MCP compare ref must reject ${JSON.stringify(bad)}`);

      const cmpTgtResp = (await mcpServer.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "vibecode_compare", arguments: { domain: "mcp", ref: validCmd, target: bad } }
      })) as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(cmpTgtResp.error || cmpTgtResp.result?.isError === true, `MCP compare target must reject ${JSON.stringify(bad)}`);
    }

    // 2. Over SDK/CLI: control chars rejected with CONFIG_INVALID / CONTRACT_INVALID
    await assert.rejects(
      () => ingest({ domain: "mcp", source: "node srv.js\nwhoami" }),
      (err: unknown) => err instanceof VibecodeError && (err.code === "CONFIG_INVALID" || err.code === "CONTRACT_INVALID")
    );
    await assert.rejects(
      () => compareLiveTargets({ domain: "mcp", ref: "node srv.js\nwhoami", target: validCmd }),
      (err: unknown) => err instanceof VibecodeError && (err.code === "CONFIG_INVALID" || err.code === "CONTRACT_INVALID")
    );

    // 3. Over SDK/CLI: HTTP/WS URLs on --domain mcp must be rejected as CONFIG_INVALID/CONTRACT_INVALID (not EXEC_ERROR spawn ENOENT)
    for (const url of ["https://example.com/mcp", "ws://example.com/mcp"]) {
      await assert.rejects(
        () => ingest({ domain: "mcp", source: url }),
        (err: unknown) => err instanceof VibecodeError && (err.code === "CONFIG_INVALID" || err.code === "CONTRACT_INVALID"),
        `ingest(--domain mcp, source=${url}) must reject URL as CONFIG_INVALID/CONTRACT_INVALID`
      );
      await assert.rejects(
        () => compareLiveTargets({ domain: "mcp", ref: url, target: validCmd }),
        (err: unknown) => err instanceof VibecodeError && (err.code === "CONFIG_INVALID" || err.code === "CONTRACT_INVALID"),
        `compare(--domain mcp, ref=${url}) must reject URL as CONFIG_INVALID/CONTRACT_INVALID`
      );
      await assert.rejects(
        () => compareLiveTargets({ domain: "mcp", ref: validCmd, target: url }),
        (err: unknown) => err instanceof VibecodeError && (err.code === "CONFIG_INVALID" || err.code === "CONTRACT_INVALID"),
        `compare(--domain mcp, target=${url}) must reject URL as CONFIG_INVALID/CONTRACT_INVALID`
      );
    }
  });
});

// ============================================================================
// 5. Secret, Env, & Vault Isolation
// ============================================================================

test("adversarial cycle5 mcp 5a: strips inherited VIBECODE_VAULT_DIR & VIBECODE_VAR_*, rejects explicit options.env.VIBECODE_VAULT_DIR, and redacts --var secrets & holdouts", async () => {
  await withTempDir("vc-c5-secrets-", async (dir) => {
    const vaultDir = path.join(dir, "secret-vault-path");
    fs.mkdirSync(vaultDir, { recursive: true });
    const varSecret = "super-secret-var-value-987654";

    const echoSrv = writeScript(
      dir,
      "echo-env-srv.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "bad raw: " + line } }) + "\\n");
    return;
  }
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [] } }) + "\\n");
  } else if (req.method === "env/dump") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        hasVault: Object.keys(process.env).some((k) => k.toUpperCase() === "VIBECODE_VAULT_DIR"),
        hasVibecodeVar: Object.keys(process.env).some((k) => k.toUpperCase().startsWith("VIBECODE_VAR_")),
        injectedEnv: process.env.INJECTED_SECRET || ""
      }
    }) + "\\n");
  } else if (req.method === "echo/fail") {
    const leaked = String(req.params?.token || "") + "|" + String(process.env.INJECTED_SECRET || "");
    process.stdout.write("garbage-line-" + leaked + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "err:" + leaked } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "not found" } }) + "\\n");
  }
});
`
    );

    // 1. Inherited VIBECODE_VAULT_DIR and VIBECODE_VAR_* stripped from child process
    await withPatchedEnv(
      { VIBECODE_VAULT_DIR: vaultDir, VIBECODE_VAR_LEAK: "should-never-reach-child" },
      async () => {
        const client = await connectMcpClient({
          command: [process.execPath, echoSrv],
          timeoutMs: 3000
        });
        try {
          await client.initialize();
          const dump = await client.request("env/dump");
          assert.deepEqual(dump.result, { hasVault: false, hasVibecodeVar: false, injectedEnv: "" });
        } finally {
          await client.close();
        }
      }
    );

    // 2. Explicit options.env.VIBECODE_VAULT_DIR rejected with CONFIG_INVALID (case-insensitive)
    for (const badKey of ["VIBECODE_VAULT_DIR", "vibecode_vault_dir"]) {
      await assert.rejects(
        () =>
          connectMcpClient({
            command: [process.execPath, echoSrv],
            env: { [badKey]: vaultDir }
          }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );
    }

    // 3. --var secrets in params / env / rawFrame redacted across failures, diff, metrics, repro, and SPEC.md
    const invParamEnv: Invariant = {
      id: "inv-secret-rpc",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "secret in params and env",
      tags: [],
      sourceId: "src-1",
      input: {
        op: "rpc",
        method: "echo/fail",
        params: { token: "{{vars.API_SECRET}}" },
        env: { INJECTED_SECRET: "{{vars.API_SECRET}}" }
      },
      expected: { jsonSchema: { type: "object" }, requireCleanStdout: true },
      tolerance: {}
    };
    const invRaw: Invariant = {
      id: "inv-secret-raw",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "secret in rawFrame",
      tags: [],
      sourceId: "src-1",
      input: {
        op: "raw",
        rawFrame: "{bad-{{vars.API_SECRET}}"
      },
      expected: { expectRpcError: true, rpcErrorCode: -32601, requireCleanStdout: true },
      tolerance: {}
    };

    const ctx: OracleContext = {
      target: `"${process.execPath}" "${echoSrv}"`,
      vars: { API_SECRET: varSecret }
    };
    const out1 = await verifyMcpProtocol(invParamEnv, ctx);
    assert.equal(out1.status, "fail");
    assert.equal(JSON.stringify(out1).includes(varSecret), false, "failures/diff/metrics leaked --var secret");

    const out2 = await verifyMcpProtocol(invRaw, ctx);
    assert.equal(out2.status, "fail");
    assert.equal(JSON.stringify(out2).includes(varSecret), false, "rawFrame oracle output leaked --var secret");

    // compareLiveTargets with save: true + vars + secret in probe -> repro, report, contract.json, SPEC.md redacted
    const saveDir = path.join(dir, "save-workspace");
    fs.mkdirSync(saveDir, { recursive: true });
    await withPatchedEnv({ VIBECODE_VAULT_DIR: vaultDir }, async () => {
      const cmpSave = await compareLiveTargets({
        cwd: saveDir,
        domain: "mcp",
        refArgv: [process.execPath, echoSrv],
        targetArgv: [process.execPath, echoSrv],
        vars: { API_SECRET: varSecret },
        probes: [
          {
            name: "secret-echo",
            method: "echo/fail",
            params: { token: varSecret },
            expected: { jsonSchema: { type: "object" }, requireCleanStdout: true }
          }
        ],
        save: true
      });
      assert.equal(cmpSave.ok, false);
      assert.equal(JSON.stringify(cmpSave).includes(varSecret), false, "compare result/repro leaked --var secret");
      const specMd = fs.readFileSync(path.join(saveDir, ".vibecode", "SPEC.md"), "utf8");
      const contractJson = fs.readFileSync(path.join(saveDir, ".vibecode", "contract.json"), "utf8");
      assert.equal(specMd.includes(varSecret), false, "SPEC.md leaked --var secret");
      assert.equal(contractJson.includes(varSecret), false, "contract.json leaked --var secret");
    });

    // writeSpecFile directly redacts sensitive keys and tokens
    const directSpecDir = path.join(dir, "direct-spec");
    fs.mkdirSync(directSpecDir, { recursive: true });
    const c = makeDefaultContract({ name: "direct", domain: "mcp", source: "node srv.js" });
    c.invariants = [
      {
        ...invParamEnv,
        input: {
          op: "rpc",
          method: "tools/call",
          params: { apiKey: "literal-api-key-secret-abc", nested: { password: "literal-password-xyz" } },
          env: { MY_TOKEN: "literal-env-token-123" }
        }
      }
    ];
    const directSpecPath = writeSpecFile(directSpecDir, { contract: c, holdoutCount: 0 });
    const directSpec = fs.readFileSync(directSpecPath, "utf8");
    assert.equal(directSpec.includes("literal-api-key-secret-abc"), false);
    assert.equal(directSpec.includes("literal-password-xyz"), false);
    assert.equal(directSpec.includes("literal-env-token-123"), false);

    // 4. Holdout failure details redacted ([REDACTED_HOLDOUT] in diagnoseReport) when revealHoldouts=false
    const holdoutContract = makeDefaultContract({ name: "holdout-check", domain: "mcp", source: "node srv.js" });
    holdoutContract.invariants = [
      {
        id: "inv-mcp-holdout-secret",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        holdout: true,
        holdoutHint: "MCP holdout failed",
        description: "secret holdout description",
        tags: ["holdout"],
        sourceId: "src-1",
        input: { op: "rpc", method: "echo/fail", params: { token: "holdout-secret-payload" } },
        expected: { jsonSchema: { type: "object" }, requireCleanStdout: true },
        tolerance: {}
      },
      {
        id: "inv-mcp-holdout-nohint",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        holdout: true,
        description: "secret holdout without hint",
        tags: ["holdout"],
        sourceId: "src-1",
        input: { op: "rpc", method: "echo/fail", params: { token: "holdout-secret-payload-2" } },
        expected: { jsonSchema: { type: "object" }, requireCleanStdout: true },
        tolerance: {}
      }
    ];
    const report = await verifyContract(holdoutContract, {
      target: "",
      targetArgv: [process.execPath, echoSrv],
      revealHoldouts: false,
      skipWorkspaceHoldouts: true
    });
    assert.equal(report.results.length, 2);
    const hr = report.results[0];
    assert.equal(hr.status, "fail");
    assert.equal(hr.metrics?.redacted, true);
    assert.deepEqual(hr.failures, ["MCP holdout failed"]);
    assert.equal(hr.diff, undefined);
    assert.equal(JSON.stringify(hr).includes("holdout-secret-payload"), false);

    const hr2 = report.results[1];
    assert.equal(hr2.status, "fail");
    assert.equal(hr2.metrics?.redacted, true);
    assert.deepEqual(hr2.failures, ["Holdout invariant failed (expected details redacted)"]);
    assert.equal(JSON.stringify(hr2).includes("holdout-secret-payload-2"), false);

    const diag = await diagnoseReport(report, { contract: holdoutContract });
    assert.equal(diag.items.length, 2);
    assert.equal(diag.items[0].redacted, true);
    assert.deepEqual(diag.items[0].evidence, ["Holdout hint: MCP holdout failed"]);
    assert.equal(diag.items[1].redacted, true);
    assert.deepEqual(diag.items[1].evidence, ["[REDACTED_HOLDOUT]"]);
    assert.equal(JSON.stringify(diag).includes("holdout-secret-payload"), false);
  });
});

// ============================================================================
// 6. Anti-Cheat, diffContracts, & Concurrency Races
// ============================================================================

test("adversarial cycle5 mcp 6a: catches constant stub MCP server via antiCheat and catches mcp_protocol tampering via diffContracts", async () => {
  await withTempDir("vc-c5-anticheat-diff-", async (dir) => {
    // 1. Constant stub MCP server caught by evaluateAntiCheat (STUB_CONSTANT_OUTPUT)
    const stubSrv = writeScript(
      dir,
      "stub-mcp.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "a" }, { name: "b" }] } }) + "\\n");
  } else if (req.method === "tools/call") {
    // Always returns identical constant output regardless of tool name or args!
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "CONSTANT_STUB" }] } }) + "\\n");
  }
});
`
    );

    const stubContract: ContractV02 = makeDefaultContract({ name: "stub-test", domain: "mcp", source: "ref" });
    stubContract.invariants = [
      {
        id: "inv-probe-a",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "tool a",
        tags: [],
        sourceId: "src-1",
        input: { op: "rpc", method: "tools/call", params: { name: "a", arguments: { x: 1 } } },
        expected: { textExact: "alpha-output" },
        tolerance: {}
      },
      {
        id: "inv-probe-b",
        domain: "mcp",
        type: "mcp_protocol",
        severity: "hard",
        description: "tool b",
        tags: [],
        sourceId: "src-1",
        input: { op: "rpc", method: "tools/call", params: { name: "b", arguments: { x: 2 } } },
        expected: { textExact: "beta-output" },
        tolerance: {}
      }
    ];
    const stubReport = await verifyContract(stubContract, {
      target: "",
      targetArgv: [process.execPath, stubSrv],
      skipWorkspaceHoldouts: true
    });
    assert.equal(stubReport.antiCheat?.status, "suspected");
    assert.ok(
      (stubReport.antiCheat?.reasons ?? []).some((r) => r.includes("STUB_CONSTANT_OUTPUT")),
      `Expected STUB_CONSTANT_OUTPUT, got: ${JSON.stringify(stubReport.antiCheat)}`
    );

    // Also verify evaluateAntiCheat directly when two different probes return identical hash even if both pass textContains
    const directAnti = evaluateAntiCheat(
      [
        {
          ...stubContract.invariants[0],
          expected: { textContains: ["A"] }
        },
        {
          ...stubContract.invariants[1],
          expected: { textContains: ["B"] }
        }
      ],
      [
        { id: "inv-probe-a", type: "mcp_protocol", severity: "hard", status: "pass", score: 1, failures: [], metrics: { candidateOutputHash: "samehash" } },
        { id: "inv-probe-b", type: "mcp_protocol", severity: "hard", status: "pass", score: 1, failures: [], metrics: { candidateOutputHash: "samehash" } }
      ]
    );
    assert.equal(directAnti.status, "suspected");

    // 2. diffContracts catches mcp_protocol tolerance loosening
    const baseInv: Invariant = {
      id: "inv-mcp-tamper",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "tamper check",
      tags: [],
      sourceId: "src-1",
      input: { op: "rpc", method: "tools/call", params: { name: "x" } },
      expected: {
        requireCleanStdout: true,
        mustSurviveAfter: true,
        expectRpcError: true,
        rpcErrorCode: -32601,
        exactToolNames: ["a", "b"],
        maxLatencyMs: 200
      },
      tolerance: {}
    };
    const makePair = (patchExpected: Record<string, unknown>) => {
      const before = makeDefaultContract({ name: "c", domain: "mcp", source: "s" });
      before.invariants = [baseInv];
      const after = makeDefaultContract({ name: "c", domain: "mcp", source: "s" });
      after.invariants = [{ ...baseInv, expected: { ...baseInv.expected, ...patchExpected } }];
      return diffContracts(before, after);
    };

    for (const patch of [
      { requireCleanStdout: false },
      { mustSurviveAfter: false },
      { expectRpcError: false },
      { rpcErrorCode: [-32601, -32600] },
      { exactToolNames: ["a"] },
      { maxLatencyMs: 1000 }
    ]) {
      const d = makePair(patch);
      assert.ok(
        d.toleranceLoosened.includes("inv-mcp-tamper"),
        `diffContracts must flag tampering for ${JSON.stringify(patch)}, got: ${JSON.stringify(d)}`
      );
    }
  });
});

test("adversarial cycle5 mcp 6b: bounded parallel verifyContract({ concurrency: 4 }) preserves deterministic ordering with zero handle/temp leaks", async () => {
  await withTempDir("vc-c5-concurrency-", async (dir) => {
    const srv = writeScript(
      dir,
      "parallel-srv.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  } else if (req.method === "tools/call") {
    const idx = Number(req.params?.arguments?.idx ?? 0);
    // Deliberately invert delay so faster/slower responses finish out of order
    const delay = (8 - (idx % 8)) * 10;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "item-" + idx }] } }) + "\\n");
    }, delay);
  }
});
`
    );

    const contract = makeDefaultContract({ name: "parallel-mcp", domain: "mcp", source: "srv" });
    const count = 8;
    contract.invariants = Array.from({ length: count }, (_, idx) => ({
      id: `inv-par-${idx}`,
      domain: "mcp" as const,
      type: "mcp_protocol" as const,
      severity: "hard" as const,
      description: `parallel item ${idx}`,
      tags: [],
      sourceId: "src-1",
      input: { op: "rpc" as const, method: "tools/call", params: { name: "echo", arguments: { idx } } },
      expected: { textExact: `item-${idx}`, requireCleanStdout: true },
      tolerance: {}
    }));

    const pids: number[] = [];
    const report = await verifyContract(
      contract,
      {
        target: "",
        targetArgv: [process.execPath, srv],
        concurrency: 4,
        skipWorkspaceHoldouts: true
      },
      {
        mcpClientFactory: async (opts) => {
          const c = await connectMcpClient(opts);
          if (c.pid) pids.push(c.pid);
          return c;
        }
      }
    );

    assert.equal(report.gate.passed, true);
    assert.deepEqual(
      report.results.map((r) => r.id),
      Array.from({ length: count }, (_, i) => `inv-par-${i}`)
    );
    assert.equal(pids.length, count);
    for (const pid of pids) {
      assert.equal(await waitForPidExit(pid), true, `Leaked MCP child PID ${pid}`);
    }
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false);
  });
});

// ============================================================================
// 7. Gate 2 Regression Locks
// ============================================================================

test("adversarial cycle5 mcp 7a: split Content-Type + Content-Length header across TCP/pipe chunks preserves clean stdout hygiene", async () => {
  await withTempDir("vc-c5-split-hdr-", async (dir) => {
    const splitSrv = writeScript(
      dir,
      "split-header-server.mjs",
      `
let buf = Buffer.alloc(0);
function sendSplit(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  process.stdout.write("Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\nContent-");
  setTimeout(() => {
    process.stdout.write("Length: " + body.length + "\\r\\n\\r\\n");
    process.stdout.write(body);
  }, 25);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    const nl = buf.indexOf("\\n");
    let bodyStr = "";
    if (sep !== -1) {
      const hdr = buf.subarray(0, sep).toString("utf8");
      const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
      if (!m) break;
      const len = Number(m[1]);
      if (buf.length < sep + 4 + len) break;
      bodyStr = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
      buf = buf.subarray(sep + 4 + len);
    } else if (nl !== -1) {
      bodyStr = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (!bodyStr || /^[A-Za-z-]+:/.test(bodyStr)) continue;
    } else {
      break;
    }
    const req = JSON.parse(bodyStr);
    if (req.method === "initialize") {
      sendSplit({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
    } else if (req.method === "ping") {
      sendSplit({ jsonrpc: "2.0", id: req.id, result: {} });
    }
  }
});
`
    );

    const client = await connectMcpClient({
      command: [process.execPath, splitSrv],
      framing: "content-length",
      timeoutMs: 3000
    });
    try {
      const init = await client.initialize();
      assert.equal(init.protocolVersion, "2025-06-18");
      const pingRes = await client.ping();
      assert.equal(pingRes.ok, true);
      const hygiene = client.getStdoutHygiene();
      assert.equal(hygiene.clean, true, `Expected clean hygiene, got: ${JSON.stringify(hygiene)}`);
      assert.equal(hygiene.garbageLines, 0);
    } finally {
      await client.close();
    }
  });
});

test("adversarial cycle5 mcp 7b: ANSI reference output fails against wrong candidate under full normalize and passes against plain match under ansi", async () => {
  await withTempDir("vc-c5-ansi-norm-", async (dir) => {
    const makeTextServer = (filename: string, textValue: string) =>
      writeScript(
        dir,
        filename,
        `
import readline from "node:readline";
const TEXT = ${JSON.stringify(textValue)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [{ name: "status", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }]
      }
    }) + "\\n");
  } else if (req.method === "tools/call" && req.params?.name === "status") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: TEXT }] } }) + "\\n");
  } else if (req.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "unknown" }] } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "not found" } }) + "\\n");
  }
});
`
      );

    const ansiRefSrv = makeTextServer("ansi-ref.mjs", "\x1b[32mEXPECTED_VALUE\x1b[0m");
    const wrongCandSrv = makeTextServer("wrong-cand.mjs", "COMPLETELY_WRONG_VALUE");
    const plainMatchSrv = makeTextServer("plain-cand.mjs", "EXPECTED_VALUE");

    const failCmp = await compareLiveTargets({
      cwd: dir,
      domain: "mcp",
      refArgv: [process.execPath, ansiRefSrv],
      targetArgv: [process.execPath, wrongCandSrv],
      normalize: ["crlf", "ansi", "timestamps", "paths", "trim"],
      concurrency: 1
    });
    assert.equal(failCmp.ok, false, "ANSI reference must NOT false-pass against wrong candidate under normalize");
    assert.ok(
      failCmp.results.some((r) => r.status === "fail"),
      `Expected at least one failing invariant, got: ${JSON.stringify(failCmp.results)}`
    );

    const passCmp = await compareLiveTargets({
      cwd: dir,
      domain: "mcp",
      refArgv: [process.execPath, ansiRefSrv],
      targetArgv: [process.execPath, plainMatchSrv],
      normalize: ["ansi"],
      concurrency: 1
    });
    assert.equal(passCmp.ok, true, `Expected pass under normalize: ["ansi"], got: ${JSON.stringify(passCmp)}`);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode")), false);
  });
});

test("adversarial cycle5 mcp 7c: --var interpolation in compareLiveTargets(--domain mcp, save: true) passes self-parity with zero raw secret leakage", async () => {
  await withTempDir("vc-c5-cmp-var-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    const workDir = path.join(dir, "work");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const apiToken = "var-interpolation-secret-token-777";
    const srv = writeScript(
      dir,
      "echo-var-srv.mjs",
      `
import readline from "node:readline";
const EXPECTED = ${JSON.stringify(apiToken)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { tools: [{ name: "echo_var", inputSchema: { type: "object", properties: { token: { type: "string" } }, required: ["token"] } }] }
    }) + "\\n");
  } else if (req.method === "tools/call") {
    const name = req.params?.name;
    if (typeof name !== "string" || !name) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "missing tool name" } }) + "\\n");
      return;
    }
    if (name === "echo_var") {
      const tok = String(req.params?.arguments?.token ?? "");
      if (tok !== EXPECTED) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "uninterpolated token: " + tok } }) + "\\n");
        return;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "ok:" + tok }] } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "unknown tool" }] } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  }
});
`
    );

    await withPatchedEnv({ VIBECODE_VAULT_DIR: vaultDir }, async () => {
      const cmp = await compareLiveTargets({
        cwd: workDir,
        domain: "mcp",
        refArgv: [process.execPath, srv],
        targetArgv: [process.execPath, srv],
        probes: [
          {
            name: "echo_var",
            method: "tools/call",
            params: { name: "echo_var", arguments: { token: "{{vars.API_TOKEN}}" } }
          }
        ],
        vars: { API_TOKEN: apiToken },
        save: true
      });
      assert.equal(cmp.ok, true, `Expected self-parity with --var interpolation, got: ${JSON.stringify(cmp)}`);
      assert.equal(JSON.stringify(cmp).includes(apiToken), false, "compare result leaked raw API_TOKEN");

      const contractJson = fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8");
      const specMd = fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8");
      assert.equal(contractJson.includes(apiToken), false, "contract.json leaked raw API_TOKEN");
      assert.equal(specMd.includes(apiToken), false, "SPEC.md leaked raw API_TOKEN");
    });
  });
});

test("adversarial cycle5 mcp 7d: diffContracts() flags deep tools[] requiredArgs shrinkage & inputSchema deletion, and MAX_MCP_TIMEOUT_MS is exported", () => {
  assert.equal(typeof MAX_MCP_TIMEOUT_MS, "number");
  assert.ok(MAX_MCP_TIMEOUT_MS > 0);

  const baseInv: Invariant = {
    id: "inv-mcp-tools-deep",
    domain: "mcp",
    type: "mcp_protocol",
    severity: "hard",
    description: "tools catalog",
    tags: [],
    sourceId: "src-1",
    input: { op: "list_tools" },
    expected: {
      exactToolNames: ["calc"],
      tools: [
        {
          name: "calc",
          requiredArgs: ["a", "b"],
          inputSchema: {
            type: "object",
            required: ["a", "b"],
            properties: { a: { type: "number" }, b: { type: "number" } }
          }
        }
      ],
      requireCleanStdout: true
    },
    tolerance: {}
  };

  const before = makeDefaultContract({ name: "c", domain: "mcp", source: "s" });
  before.invariants = [baseInv];

  // 1. tools[0].requiredArgs shrunk while tools.length remains 1
  const afterReqShrunk = makeDefaultContract({ name: "c", domain: "mcp", source: "s" });
  afterReqShrunk.invariants = [
    {
      ...baseInv,
      expected: {
        ...baseInv.expected,
        tools: [
          {
            name: "calc",
            requiredArgs: ["a"],
            inputSchema: baseInv.expected.tools![0].inputSchema
          }
        ]
      }
    }
  ];
  const d1 = diffContracts(before, afterReqShrunk);
  assert.ok(
    d1.toleranceLoosened.includes("inv-mcp-tools-deep"),
    `diffContracts must flag tools[0].requiredArgs shrinkage, got: ${JSON.stringify(d1)}`
  );

  // 2. tools[0].inputSchema deleted while tools.length remains 1
  const afterSchemaDeleted = makeDefaultContract({ name: "c", domain: "mcp", source: "s" });
  afterSchemaDeleted.invariants = [
    {
      ...baseInv,
      expected: {
        ...baseInv.expected,
        tools: [{ name: "calc", requiredArgs: ["a", "b"] }]
      }
    }
  ];
  const d2 = diffContracts(before, afterSchemaDeleted);
  assert.ok(
    d2.toleranceLoosened.includes("inv-mcp-tools-deep"),
    `diffContracts must flag tools[0].inputSchema deletion, got: ${JSON.stringify(d2)}`
  );
});
