import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  VibecodeError,
  compareLiveTargets,
  connectMcpClient,
  ingest,
  loadProjectConfig,
  makeDefaultContract,
  validateMcpCmdShimTokens,
  verifyMcpInvariant,
  writeContract,
  writeRunHistory
} from "../dist/index.js";
import { validateWindowsCmdShimTokens } from "../dist/core/exec.js";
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

async function withVaultEnv<T>(vaultDir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.VIBECODE_VAULT_DIR;
    } else {
      process.env.VIBECODE_VAULT_DIR = prev;
    }
  }
}

function tryCreateFileSymlink(targetPath: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(targetPath, linkPath, "file");
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      return false;
    }
    throw err;
  }
}

function assertObjectPrototypeClean(context: string): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal("polluted" in ({} as Record<string, unknown>), false, `Object.prototype.polluted (${context})`);
  assert.equal("pwned" in ({} as Record<string, unknown>), false, `Object.prototype.pwned (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "polluted"), false, `own polluted (${context})`);
  assert.equal(Object.prototype.hasOwnProperty.call(proto, "pwned"), false, `own pwned (${context})`);
}

function writeScript(dir: string, filename: string, code: string): string {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, code, "utf8");
  return filePath;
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
    }, options.timeoutMs ?? 25_000);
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

function makeSimpleMcpServerScript(dir: string, filename = "mcp-simple.mjs"): string {
  return writeScript(
    dir,
    filename,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "simple-mcp", version: "1.0.0" }
      }
    });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "custom_hang") {
    // intentionally never reply
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
`
  );
}

// ============================================================================
// 1. mcp-client.ts Adversarial Hardening
// ============================================================================

test("adversarial cycle6 1: mcp-client request() rejects circular, BigInt, and throwing-toJSON params with CONFIG_INVALID without leaking pending/timer", async () => {
  await withTempDir("vc-c6-req-serialize-", async (dir) => {
    const serverScript = makeSimpleMcpServerScript(dir);
    const client = await connectMcpClient({
      command: [process.execPath, serverScript],
      timeoutMs: 2500
    });
    try {
      await client.initialize();

      const circular: Record<string, unknown> = { ok: 1 };
      circular.self = circular;

      await assert.rejects(
        () => client.request("ping", circular, { timeoutMs: 2500 }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      await assert.rejects(
        () => client.request("ping", { n: 123n }, { timeoutMs: 2500 }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      await assert.rejects(
        () =>
          client.request(
            "ping",
            {
              toJSON() {
                throw new Error("toJSON boom");
              }
            },
            { timeoutMs: 2500 }
          ),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
      );

      // Client must remain fully responsive afterward
      const pong = await client.ping({ timeoutMs: 2000 });
      assert.equal(pong.ok, true);
    } finally {
      await client.close();
    }
  });
});

test("adversarial cycle6 2: mcp-client fails fast when stdin is destroyed/ended or server closes before timeoutMs", async () => {
  await withTempDir("vc-c6-stdin-dead-", async (dir) => {
    const exitAfterInitScript = writeScript(
      dir,
      "stdin-exit-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stdin-exiter", version: "1.0.0" } }
    });
    setTimeout(() => {
      rl.close();
      process.stdin.destroy();
      process.exit(0);
    }, 20);
  }
});
`
    );

    const client = await connectMcpClient({
      command: [process.execPath, exitAfterInitScript],
      timeoutMs: 5000
    });
    try {
      await client.initialize();
      await new Promise((r) => setTimeout(r, 120));

      const t1 = Date.now();
      await assert.rejects(
        () => client.request("ping", undefined, { timeoutMs: 5000 }),
        (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
      );
      const requestElapsed = Date.now() - t1;
      assert.ok(requestElapsed < 500, `Expected immediate fast fail on closed stdin/server, took ${requestElapsed}ms`);

      const t2 = Date.now();
      const rawRes = await client.sendRawFrame('{"jsonrpc":"2.0","id":99,"method":"ping"}\n', { timeoutMs: 5000 });
      const rawElapsed = Date.now() - t2;
      assert.ok(rawElapsed < 500, `Expected immediate closedEarly on closed stdin/server, took ${rawElapsed}ms`);
      assert.equal(rawRes.closedEarly, true);
      assert.equal(rawRes.timedOut, false);
    } finally {
      await client.close();
    }

    // On POSIX, child closing fd 0 while staying alive triggers EPIPE -> child.stdin.destroyed = true
    if (process.platform !== "win32") {
      const stayAliveClosedStdinScript = writeScript(
        dir,
        "stdin-epipe-server.mjs",
        `
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stdin-epipe", version: "1.0.0" } }
    });
    setTimeout(() => {
      rl.close();
      process.stdin.destroy();
      try { fs.closeSync(0); } catch {}
    }, 10);
  }
});
setTimeout(() => {}, 10000);
`
      );
      const posixClient = await connectMcpClient({
        command: [process.execPath, stayAliveClosedStdinScript],
        timeoutMs: 5000
      });
      try {
        await posixClient.initialize();
        await new Promise((r) => setTimeout(r, 80));
        await posixClient.request("ping", undefined, { timeoutMs: 120 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));

        const t1 = Date.now();
        await assert.rejects(
          () => posixClient.request("ping", undefined, { timeoutMs: 5000 }),
          (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
        );
        assert.ok(Date.now() - t1 < 500, "POSIX destroyed stdin must fast-fail request()");

        const t2 = Date.now();
        const rawRes = await posixClient.sendRawFrame('{"jsonrpc":"2.0","id":99,"method":"ping"}\n', { timeoutMs: 5000 });
        assert.ok(Date.now() - t2 < 500, "POSIX destroyed stdin must fast-fail sendRawFrame()");
        assert.equal(rawRes.closedEarly, true);
        assert.equal(rawRes.timedOut, false);
      } finally {
        await posixClient.close();
      }
    }
  });
});

test("adversarial cycle6 3: mcp-client concurrent sendRawFrame() guard settles cleanly without stranding waiters/timers", async () => {
  await withTempDir("vc-c6-raw-race-", async (dir) => {
    const serverScript = makeSimpleMcpServerScript(dir);
    const client = await connectMcpClient({
      command: [process.execPath, serverScript],
      timeoutMs: 4000
    });
    try {
      await client.initialize();

      const t0 = Date.now();
      const p1 = client.sendRawFrame(
        JSON.stringify({ jsonrpc: "2.0", id: 901, method: "custom_hang" }),
        { timeoutMs: 10000 }
      );
      const p2 = client.sendRawFrame(
        JSON.stringify({ jsonrpc: "2.0", id: 902, method: "ping" }),
        { timeoutMs: 2000 }
      );

      await assert.rejects(
        () => p2,
        (err: unknown) => err instanceof VibecodeError && err.code === "EXEC_ERROR"
      );
      await client.close();
      const r1 = await p1;
      const elapsed = Date.now() - t0;
      assert.equal(r1.closedEarly, true);
      assert.ok(elapsed < 5000, `Concurrent sendRawFrame calls should settle promptly (took ${elapsed}ms)`);
    } finally {
      await client.close();
    }
  });
});

test("adversarial cycle6 4: mcp-client rejects truncated Content-Length frame before EOF (BRIDGE_FORMAT_ERROR) while allowing trailing whitespace", async () => {
  await withTempDir("vc-c6-cl-eof-", async (dir) => {
    const truncatedBodyScript = writeScript(
      dir,
      "truncated-body.mjs",
      `
process.stdout.write('Content-Length: 200\\r\\n\\r\\n{"jsonrpc":"2.0"');
process.exit(0);
`
    );
    const truncatedHeaderScript = writeScript(
      dir,
      "truncated-header.mjs",
      `
process.stdout.write('Content-Length: 50\\r\\n');
process.exit(0);
`
    );
    const trailingWhitespaceScript = writeScript(
      dir,
      "trailing-ws.mjs",
      `
let buf = Buffer.alloc(0);
function writeFrame(obj) {
  const json = JSON.stringify(obj);
  const frame = "Content-Length: " + Buffer.byteLength(json, "utf8") + "\\r\\n\\r\\n" + json;
  process.stdout.write(frame);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const s = buf.toString("utf8");
    const sep = s.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(s.slice(0, sep));
    if (!m) break;
    const len = Number(m[1]);
    const headerBytes = Buffer.byteLength(s.slice(0, sep + 4), "utf8");
    if (buf.length < headerBytes + len) break;
    const body = buf.slice(headerBytes, headerBytes + len).toString("utf8");
    buf = buf.slice(headerBytes + len);
    const msg = JSON.parse(body);
    if (msg.method === "initialize") {
      writeFrame({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "ws-ok", version: "1.0.0" } }
      });
    } else if (msg.method === "ping") {
      writeFrame({ jsonrpc: "2.0", id: msg.id, result: {} });
      process.stdout.write("  \\r\\n \\n");
      process.stdout.end();
      setTimeout(() => process.exit(0), 20);
    }
  }
});
`
    );

    for (const badScript of [truncatedBodyScript, truncatedHeaderScript]) {
      const client = await connectMcpClient({
        command: [process.execPath, badScript],
        framing: "auto",
        timeoutMs: 2000
      });
      try {
        await assert.rejects(
          () => client.initialize(),
          (err: unknown) => err instanceof VibecodeError && err.code === "BRIDGE_FORMAT_ERROR"
        );
      } finally {
        await client.close();
      }
    }

    const okClient = await connectMcpClient({
      command: [process.execPath, trailingWhitespaceScript],
      framing: "content-length",
      timeoutMs: 3000
    });
    try {
      const init = await okClient.initialize();
      assert.equal(init.serverInfo?.name, "ws-ok");
      const pong = await okClient.ping();
      assert.equal(pong.ok, true);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(okClient.getStdoutHygiene().clean, true);
    } finally {
      await okClient.close();
    }
  });
});

test("adversarial cycle6 5: mcp-client decodes split multibyte UTF-8 Content-Length chunks without corruption", async () => {
  await withTempDir("vc-c6-utf8-split-", async (dir) => {
    const serverScript = writeScript(
      dir,
      "utf8-split-server.mjs",
      `
let buf = Buffer.alloc(0);
function writeSplitFrame(obj) {
  const json = JSON.stringify(obj);
  const bodyBuf = Buffer.from(json, "utf8");
  const headerBuf = Buffer.from("Content-Length: " + bodyBuf.length + "\\r\\n\\r\\n", "utf8");
  const full = Buffer.concat([headerBuf, bodyBuf]);
  // Split inside header AND inside the 4-byte emoji UTF-8 sequence
  const p1 = 10;
  const emojiIdx = full.indexOf(Buffer.from("🚀", "utf8"));
  const p2 = emojiIdx > p1 ? emojiIdx + 2 : Math.floor(full.length / 2);
  process.stdout.write(full.subarray(0, p1));
  setTimeout(() => {
    process.stdout.write(full.subarray(p1, p2));
    setTimeout(() => {
      process.stdout.write(full.subarray(p2));
    }, 10);
  }, 10);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.subarray(0, sep).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      writeSplitFrame({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          serverInfo: { name: "srv-🚀-café-日本語", version: "1.0.0" }
        }
      });
    } else if (msg.method === "ping") {
      writeSplitFrame({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`
    );

    const client = await connectMcpClient({
      command: [process.execPath, serverScript],
      framing: "content-length",
      timeoutMs: 3000
    });
    try {
      const init = await client.initialize();
      assert.equal(init.serverInfo?.name, "srv-🚀-café-日本語");
      const pong = await client.ping();
      assert.equal(pong.ok, true);
      assert.equal(client.getStdoutHygiene().clean, true);
    } finally {
      await client.close();
    }
  });
});

test("adversarial cycle6 6: mcp-client blocks prototype pollution in JSON-RPC responses and validates protocolVersion/clientInfo", async () => {
  await withTempDir("vc-c6-proto-client-", async (dir) => {
    const serverScript = writeScript(
      dir,
      "proto-resp-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(
      '{"jsonrpc":"2.0","id":' + JSON.stringify(msg.id) + ',"result":{"protocolVersion":"2025-06-18","capabilities":{},"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"polluted":true}}}\\n'
    );
  }
});
`
    );

    // Reject control chars in protocolVersion and invalid/polluted clientInfo
    await assert.rejects(
      () =>
        connectMcpClient({
          command: [process.execPath, serverScript],
          protocolVersion: "2025-06-18\r\n"
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () =>
        connectMcpClient({
          command: [process.execPath, serverScript],
          clientInfo: JSON.parse('{"name":"ok","version":"1.0.0","__proto__":{"polluted":true}}')
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () =>
        connectMcpClient({
          command: [process.execPath, serverScript],
          clientInfo: { name: "bad\x00name", version: "1.0.0" }
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () =>
        connectMcpClient({
          command: [process.execPath, serverScript],
          clientInfo: { name: "ok", version: "1.0.0\n" }
        }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );

    const client = await connectMcpClient({
      command: [process.execPath, serverScript],
      timeoutMs: 2500
    });
    try {
      const init = await client.initialize();
      assert.equal(init.protocolVersion, "2025-06-18");
      assert.equal(Object.prototype.hasOwnProperty.call(init.raw, "__proto__"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(init.raw, "constructor"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(init.raw, "prototype"), false);
      assertObjectPrototypeClean("mcp-client response");
      const hygiene = client.getStdoutHygiene();
      assert.equal(hygiene.prototypePollutionAttempted, true);
      assert.equal(hygiene.clean, false);
    } finally {
      await client.close();
    }
  });
});

// ============================================================================
// 2. ingestors/mcp.ts & oracles/mcp.ts Adversarial Hardening
// ============================================================================

test("adversarial cycle6 7: ingestors/mcp scrubs secrets in jsonSchema, serverInfo.name, rawFrame, and probe.params while preserving {{vars.*}}", async () => {
  await withTempDir("vc-c6-mcp-scrub-", async (dir) => {
    const literalSecret = "sk-live-secret000000000000";
    const runtimeSecret = "runtime-vaulted-secret-9999";
    const serverScript = writeScript(
      dir,
      "secret-mcp-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "RefSrv Bearer ${literalSecret}", version: "1.0.0" }
      }
    });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "get_status",
            inputSchema: { type: "object", properties: { auth: { type: "string" }, tokenRef: { type: "string" } } },
            annotations: { readOnlyHint: true }
          }
        ]
      }
    });
  } else if (msg.method === "resources/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
  } else if (msg.method === "prompts/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { prompts: [] } });
  } else if (msg.method === "tools/call") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "status ok" }],
        data: {
          apiKey: "${literalSecret}",
          safeCount: 7
        }
      }
    });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
`
    );

    const res = await ingest({
      domain: "mcp",
      sourceArgv: [process.execPath, serverScript],
      vars: { API_TOKEN: runtimeSecret },
      probes: [
        {
          op: "rpc",
          name: "status-rpc",
          method: "tools/call",
          params: {
            name: "get_status",
            arguments: { auth: `Bearer ${literalSecret}`, tokenRef: "{{vars.API_TOKEN}}" }
          }
        },
        {
          op: "raw",
          name: "raw-secret",
          rawFrame: `{"jsonrpc":"2.0","id":77,"method":"ping","params":{"secret":"${literalSecret}","tpl":"{{vars.API_TOKEN}}"}}\n`
        }
      ]
    });

    const serialized = JSON.stringify(res.invariants);
    assert.equal(serialized.includes(literalSecret), false, "ingested invariants leaked literal secret");
    assert.equal(serialized.includes(runtimeSecret), false, "ingested invariants leaked runtime var secret");

    const handshake = res.invariants.find((i) => i.input.op === "handshake");
    assert.ok(handshake);
    const srvName = (handshake.expected.serverInfo as { name?: string } | undefined)?.name ?? "";
    assert.equal(srvName.includes(literalSecret), false, "serverInfo.name must scrub secret");

    const rpcProbe = res.invariants.find((i) => i.id.includes("status-rpc"));
    assert.ok(rpcProbe);
    assert.equal(JSON.stringify(rpcProbe.input.params).includes("{{vars.API_TOKEN}}"), true, "must preserve {{vars.*}} in probe.params");
    const dataSchema = (rpcProbe.expected.jsonSchema as { properties?: Record<string, unknown> })?.properties?.data as {
      properties?: Record<string, { type?: string }>;
      required?: string[];
    };
    assert.ok(dataSchema?.properties);
    assert.equal("apiKey" in dataSchema.properties, false, "apiKey property must be omitted from synthesized jsonSchema");
    assert.equal((dataSchema.required ?? []).includes("apiKey"), false, "apiKey must be omitted from required");
    assert.deepEqual(dataSchema.properties.safeCount, { type: "number" }, "non-sensitive schema property type must not be corrupted");

    const rawProbe = res.invariants.find((i) => i.id.includes("raw-secret"));
    assert.ok(rawProbe);
    assert.equal(String(rawProbe.input.rawFrame).includes("{{vars.API_TOKEN}}"), true, "must preserve {{vars.*}} in rawFrame");
  });
});

test("adversarial cycle6 8: explicit raw probe does not poison requireCleanStdout on auto-probes or holdouts 8a-8d", async () => {
  await withTempDir("vc-c6-raw-hygiene-", async (dir) => {
    const serverScript = writeScript(
      dir,
      "raw-noise-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "noise-srv", version: "1.0.0" } }
    });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "health_ro",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true }
          }
        ]
      }
    });
  } else if (msg.method === "resources/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
  } else if (msg.method === "prompts/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { prompts: [] } });
  } else if (msg.method === "tools/call") {
    if (msg.params?.name === "health_ro") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "healthy" }] } });
    } else if (!msg.params?.name) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Missing tool name" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown tool" } });
    }
  } else if (msg.method === "__TRIGGER_DIRTY_RAW__") {
    process.stdout.write("DIRTY_RAW_NOISE\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { noisy: true } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
`
    );

    const res = await ingest({
      domain: "mcp",
      sourceArgv: [process.execPath, serverScript],
      probes: [
        {
          op: "raw",
          name: "dirty-raw",
          rawFrame: '{"jsonrpc":"2.0","id":55,"method":"__TRIGGER_DIRTY_RAW__"}\n'
        }
      ]
    });

    const autoProbe = res.invariants.find((i) => i.id.includes("health-ro"));
    assert.ok(autoProbe, "expected read-only auto-probe");
    assert.equal(autoProbe.expected.requireCleanStdout, true, "auto-probe requireCleanStdout must remain true");

    for (const holdoutId of [
      "inv-mcp-holdout-unknown-method",
      "inv-mcp-holdout-unknown-tool",
      "inv-mcp-holdout-missing-tool-name"
    ]) {
      const h = res.invariants.find((i) => i.id === holdoutId);
      assert.ok(h, `expected holdout ${holdoutId}`);
      assert.equal(h.expected.requireCleanStdout, true, `${holdoutId} requireCleanStdout must remain true`);
    }

    const malformedHoldout = res.invariants.find((i) => i.id === "inv-mcp-holdout-malformed-json");
    assert.ok(malformedHoldout, "expected malformed JSON holdout 8d");

    const explicitRaw = res.invariants.find((i) => i.id.includes("dirty-raw"));
    assert.ok(explicitRaw);
    assert.equal(explicitRaw.expected.requireCleanStdout, false);
  });
});

test("adversarial cycle6 9: oracles/mcp rejects duplicate tool, resource, and prompt entries in exact mode", async () => {
  await withTempDir("vc-c6-mcp-dups-", async (dir) => {
    const dupServer = writeScript(
      dir,
      "dup-catalog-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: "dup-srv", version: "1.0.0" } }
    });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "dup_tool", inputSchema: { type: "object", properties: {} } },
          { name: "dup_tool", inputSchema: { type: "object", properties: {} } }
        ]
      }
    });
  } else if (msg.method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        resources: [
          { uri: "mem://dup", name: "a" },
          { uri: "mem://dup", name: "b" }
        ]
      }
    });
  } else if (msg.method === "prompts/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        prompts: [
          { name: "dup_prompt" },
          { name: "dup_prompt" }
        ]
      }
    });
  }
});
`
    );

    const makeCtx = (): OracleContext => ({
      target: "",
      targetArgv: [process.execPath, dupServer],
      cwd: dir,
      mode: "exact",
      contract: makeDefaultContract({ name: "dup-test", domain: "mcp", source: "ref" }),
      artifactsDir: path.join(dir, "artifacts"),
      cacheDir: path.join(dir, "cache")
    });

    const invTools: Invariant = {
      id: "dup-tools",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "list_tools duplicate check",
      tags: ["mcp"],
      input: { op: "list_tools" },
      expected: { exactToolNames: ["dup_tool"] },
      tolerance: {}
    };
    const invResources: Invariant = {
      id: "dup-resources",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "list_resources duplicate check",
      tags: ["mcp"],
      input: { op: "list_resources" },
      expected: { exactResourceUris: ["mem://dup"] },
      tolerance: {}
    };
    const invPrompts: Invariant = {
      id: "dup-prompts",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "list_prompts duplicate check",
      tags: ["mcp"],
      input: { op: "list_prompts" },
      expected: { exactPromptNames: ["dup_prompt"] },
      tolerance: {}
    };

    const rTools = await verifyMcpInvariant(invTools, makeCtx());
    assert.equal(rTools.status, "fail", "duplicate tool names must fail in exact mode");
    assert.match((rTools.failures ?? []).join("; "), /duplicate/i);

    const rResources = await verifyMcpInvariant(invResources, makeCtx());
    assert.equal(rResources.status, "fail", "duplicate resource URIs must fail in exact mode");
    assert.match((rResources.failures ?? []).join("; "), /duplicate/i);

    const rPrompts = await verifyMcpInvariant(invPrompts, makeCtx());
    assert.equal(rPrompts.status, "fail", "duplicate prompt names must fail in exact mode");
    assert.match((rPrompts.failures ?? []).join("; "), /duplicate/i);
  });
});

test("adversarial cycle6 10: oracles/mcp strips __proto__/constructor/prototype from rawInput.params and rawInput.env even when vars is absent", async () => {
  await withTempDir("vc-c6-mcp-raw-proto-", async (dir) => {
    const inspectServer = writeScript(
      dir,
      "inspect-proto-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "inspect", version: "1.0.0" } }
    });
  } else if (msg.method === "custom/inspect") {
    const rawLine = line;
    const hasProtoText = rawLine.includes("__proto__") || rawLine.includes("constructor") || rawLine.includes("prototype");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        hasProtoText,
        ok: msg.params?.ok ?? null,
        nestedKeep: msg.params?.nested?.keep ?? null,
        safeEnv: process.env.SAFE_ENV ?? null
      }
    });
  }
});
`
    );

    const rawParams = JSON.parse(
      '{"ok":"yes","__proto__":{"polluted":true},"nested":{"constructor":{"prototype":{"pwned":true}},"keep":1}}'
    ) as Record<string, unknown>;
    const rawEnv = JSON.parse('{"SAFE_ENV":"present","__proto__":{"polluted":true}}') as Record<string, string>;

    const inv: Invariant = {
      id: "raw-proto-strip",
      domain: "mcp",
      type: "mcp_protocol",
      severity: "hard",
      description: "strip prototype keys without vars",
      tags: ["mcp"],
      input: {
        op: "rpc",
        method: "custom/inspect",
        params: rawParams,
        env: rawEnv
      },
      expected: {
        jsonSubset: {
          hasProtoText: false,
          ok: "yes",
          nestedKeep: 1,
          safeEnv: "present"
        }
      },
      tolerance: {}
    };

    const res = await verifyMcpInvariant(inv, {
      target: "",
      targetArgv: [process.execPath, inspectServer],
      cwd: dir,
      contract: makeDefaultContract({ name: "proto-strip", domain: "mcp", source: "ref" }),
      artifactsDir: path.join(dir, "artifacts"),
      cacheDir: path.join(dir, "cache")
    });
    assert.equal(res.status, "pass", (res.failures ?? []).join("; ") || "expected sanitized params/env to pass");
    assertObjectPrototypeClean("oracles/mcp rawInput without vars");
  });
});

// ============================================================================
// 3. compare.ts Adversarial Hardening
// ============================================================================

test("adversarial cycle6 11: compareLiveTargets rejects options.env prototype pollution, VIBECODE_VAULT_DIR, control-char keys, and NUL bytes", async () => {
  await withTempDir("vc-c6-cmp-env-reject-", async (dir) => {
    const okScript = writeScript(dir, "ok.mjs", "process.stdout.write('ok\\n');\n");
    const argv = [process.execPath, okScript];

    const badEnvs: Array<[string, Record<string, string>]> = [
      ["__proto__", JSON.parse('{"__proto__":{"polluted":true},"SAFE":"1"}') as Record<string, string>],
      ["constructor", JSON.parse('{"constructor":{"prototype":{"pwned":true}}}') as Record<string, string>],
      ["VIBECODE_VAULT_DIR", { VIBECODE_VAULT_DIR: path.join(dir, "vault") }],
      ["control-char key", { "BAD\nKEY": "1" }],
      ["NUL-byte value", { GOOD_KEY: "bad\0value" }]
    ];

    for (const [label, env] of badEnvs) {
      await assert.rejects(
        () => compareLiveTargets({ refArgv: argv, targetArgv: argv, domain: "cli", cwd: dir, env }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
        `Expected CONFIG_INVALID for options.env case: ${label}`
      );
      assertObjectPrototypeClean(`compareLiveTargets env ${label}`);
    }
  });
});

test("adversarial cycle6 12: compareLiveTargets scrubs sensitive options.env values from result/repro/saved contract while preserving {{vars.*}}", async () => {
  await withTempDir("vc-c6-cmp-env-scrub-", async (dir) => {
    const envSecret = "cmp-secret-env-token-777";
    const varSecret = "cmp-vaulted-var-888";

    const refScript = writeScript(
      dir,
      "ref.mjs",
      `process.stdout.write("ok " + (process.env.TEMPLATE_TOKEN || "") + "\\n");\n`
    );
    const targetScript = writeScript(
      dir,
      "target.mjs",
      `process.stdout.write("mismatch " + (process.env.SECRET_API_TOKEN || "") + " " + (process.env.TEMPLATE_TOKEN || "") + "\\n");\n`
    );

    const res = await compareLiveTargets({
      domain: "cli",
      refArgv: [process.execPath, refScript],
      targetArgv: [process.execPath, targetScript],
      cwd: dir,
      save: true,
      noSpec: true,
      noReport: true,
      probes: [["--check", envSecret, "{{vars.KEEP_TEMPLATE}}"]],
      vars: { KEEP_TEMPLATE: varSecret },
      env: {
        SECRET_API_TOKEN: envSecret,
        TEMPLATE_TOKEN: "{{vars.KEEP_TEMPLATE}}"
      }
    });

    const resultJson = JSON.stringify(res);
    assert.equal(resultJson.includes(envSecret), false, "sensitive env value leaked in CompareResult");
    assert.equal(resultJson.includes(varSecret), false, "runtime var value leaked in CompareResult");

    const contractRaw = fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8");
    assert.equal(contractRaw.includes(envSecret), false, "sensitive env value leaked in saved contract.json");
    assert.equal(contractRaw.includes(varSecret), false, "runtime var value leaked in saved contract.json");
    assert.equal(contractRaw.includes("{{vars.KEEP_TEMPLATE}}"), true, "{{vars.*}} template must be preserved");
  });
});

test("adversarial cycle6 13: compareLiveTargets rejects cwd inside holdout vault directory", async () => {
  await withTempDir("vc-c6-cmp-vault-cwd-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    const vaultSub = path.join(vaultDir, "nested");
    fs.mkdirSync(vaultSub, { recursive: true });
    const okScript = writeScript(dir, "ok.mjs", "process.stdout.write('ok\\n');\n");
    const argv = [process.execPath, okScript];

    await withVaultEnv(vaultDir, async () => {
      for (const badCwd of [vaultDir, vaultSub]) {
        await assert.rejects(
          () => compareLiveTargets({ refArgv: argv, targetArgv: argv, domain: "cli", cwd: badCwd }),
          (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
        );
      }
    });
  });
});

// ============================================================================
// 4. config.ts, run.ts, cli.ts, mcp/server.ts, exec.ts Hardening & DX Parity
// ============================================================================

test("adversarial cycle6 14: config.ts accepts non-rpc MCP probes without method and rejects rpc probe without method", async () => {
  await withTempDir("vc-c6-cfg-mcp-ops-", async (dir) => {
    fs.mkdirSync(path.join(dir, ".vibecode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".vibecode", "config.json"),
      JSON.stringify({
        domain: "mcp",
        source: "node ref.mjs",
        target: "node cand.mjs",
        probes: [
          { op: "handshake" },
          { op: "list_tools" },
          { op: "list_resources" },
          { op: "list_prompts" }
        ]
      }),
      "utf8"
    );

    const loaded = loadProjectConfig(dir);
    assert.ok(loaded);
    assert.equal(loaded.config.probes?.length, 4);

    // Invalid { op: "rpc" } missing method must still fail
    fs.writeFileSync(
      path.join(dir, ".vibecode", "config.json"),
      JSON.stringify({
        domain: "mcp",
        probes: [{ op: "rpc" }]
      }),
      "utf8"
    );
    assert.throws(
      () => loadProjectConfig(dir),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  });
});

test("adversarial cycle6 15: writeRunHistory and cmdInit refuse symlink targets", async () => {
  await withTempDir("vc-c6-symlink-write-", async (dir) => {
    const outside = path.join(dir, "outside.txt");
    fs.writeFileSync(outside, "ORIGINAL_CONTENT", "utf8");
    const vibecodeDir = path.join(dir, ".vibecode");
    fs.mkdirSync(vibecodeDir, { recursive: true });

    const historyLink = path.join(vibecodeDir, "history.json");
    if (tryCreateFileSymlink(outside, historyLink)) {
      assert.throws(() => writeRunHistory(dir, []), /symlink/i);
      assert.equal(fs.readFileSync(outside, "utf8"), "ORIGINAL_CONTENT");
      fs.rmSync(historyLink, { force: true });
    }

    const contractLink = path.join(vibecodeDir, "contract.json");
    if (tryCreateFileSymlink(outside, contractLink)) {
      const res = await runCli(["init", "--force"], { cwd: dir });
      assert.notEqual(res.exitCode, 0, "cmdInit --force must fail on symlink target");
      assert.equal(fs.readFileSync(outside, "utf8"), "ORIGINAL_CONTENT");
    }
  });
});

test("adversarial cycle6 16: cmdIngest, cmdCompare, and cmdLock --probes/--flow/--endpoints reject symlinks, binary files, and __proto__", async () => {
  await withTempDir("vc-c6-cli-json-flags-", async (dir) => {
    const okScript = writeScript(dir, "ok.mjs", "process.stdout.write('ok\\n');\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`;

    const protoArrFile = path.join(dir, "proto-arr.json");
    fs.writeFileSync(protoArrFile, '[{"__proto__":{"polluted":true}}]', "utf8");
    const protoObjFile = path.join(dir, "proto-obj.json");
    fs.writeFileSync(protoObjFile, '{"steps":[],"__proto__":{"polluted":true}}', "utf8");
    const binaryFile = path.join(dir, "binary.json");
    fs.writeFileSync(binaryFile, Buffer.from([0x5b, 0x00, 0x5d]));
    const cleanArrFile = path.join(dir, "clean-arr.json");
    fs.writeFileSync(cleanArrFile, '["--help"]', "utf8");
    const symlinkFile = path.join(dir, "symlink.json");
    const hasSymlink = tryCreateFileSymlink(cleanArrFile, symlinkFile);

    const cases: string[][] = [
      ["ingest", "--domain", "cli", "--source", cmd, "--probes", protoArrFile, "--no-spec"],
      ["ingest", "--domain", "cli", "--source", cmd, "--probes", binaryFile, "--no-spec"],
      ["ingest", "--domain", "web", "--source", "http://127.0.0.1:9", "--flow", protoObjFile, "--no-spec"],
      ["ingest", "--domain", "web", "--source", "http://127.0.0.1:9", "--flow", binaryFile, "--no-spec"],
      ["ingest", "--domain", "api", "--source", "http://127.0.0.1:9", "--endpoints", protoArrFile, "--no-spec"],
      ["ingest", "--domain", "api", "--source", "http://127.0.0.1:9", "--endpoints", binaryFile, "--no-spec"],
      ["compare", "--domain", "cli", "--ref", cmd, "--target", cmd, "--probes", protoArrFile],
      ["compare", "--domain", "cli", "--ref", cmd, "--target", cmd, "--probes", binaryFile],
      ["compare", "--domain", "web", "--ref", "http://127.0.0.1:9", "--target", "http://127.0.0.1:9", "--flow", protoObjFile],
      ["compare", "--domain", "api", "--ref", "http://127.0.0.1:9", "--target", "http://127.0.0.1:9", "--endpoints", protoArrFile],
      ["lock", "--domain", "cli", "--source", cmd, "--probes", protoArrFile],
      ["lock", "--domain", "cli", "--source", cmd, "--probes", binaryFile],
      ["lock", "--domain", "api", "--source", "http://127.0.0.1:9", "--endpoints", protoArrFile],
      ["lock", "--domain", "api", "--source", "http://127.0.0.1:9", "--endpoints", binaryFile]
    ];

    if (hasSymlink) {
      cases.push(
        ["ingest", "--domain", "cli", "--source", cmd, "--probes", symlinkFile, "--no-spec"],
        ["ingest", "--domain", "web", "--source", "http://127.0.0.1:9", "--flow", symlinkFile, "--no-spec"],
        ["ingest", "--domain", "api", "--source", "http://127.0.0.1:9", "--endpoints", symlinkFile, "--no-spec"],
        ["compare", "--domain", "cli", "--ref", cmd, "--target", cmd, "--probes", symlinkFile],
        ["lock", "--domain", "cli", "--source", cmd, "--probes", symlinkFile],
        ["lock", "--domain", "api", "--source", "http://127.0.0.1:9", "--endpoints", symlinkFile]
      );
    }

    for (const args of cases) {
      const res = await runCli(args, { cwd: dir });
      assert.notEqual(res.exitCode, 0, `Expected non-zero exit for: ${args.join(" ")}`);
      assertObjectPrototypeClean(args.join(" "));
    }
  });
});

test("adversarial cycle6 17: vibecode_verify rejects nested __proto__ while preserving top-level, vars, and targets error contracts", async () => {
  await withTempDir("vc-c6-mcp-verify-proto-", async (dir) => {
    const okScript = writeScript(dir, "ok.mjs", "process.stdout.write('ok\\n');\n");
    const targetCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`;
    const contract = makeDefaultContract({ name: "verify-proto", domain: "cli", source: "src" });
    writeContract(contract, dir, { force: true });

    const srv = createMcpServer({ cwd: dir });
    const callVerify = async (args: Record<string, unknown>) =>
      srv.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: args }
      }) as Promise<{
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: Record<string, unknown>;
        };
      }>;

    // Nested __proto__ inside sliceIds (checked after top-level, vars, targets, headers)
    const nestedRes = await callVerify(
      JSON.parse(
        `{"target":${JSON.stringify(targetCmd)},"sliceIds":[{"__proto__":{"polluted":true}}]}`
      ) as Record<string, unknown>
    );
    assert.equal(nestedRes.result.isError, true);
    assert.equal((nestedRes.result.structuredContent.error as { code?: string })?.code, "CONFIG_INVALID");
    assertObjectPrototypeClean("vibecode_verify nested sliceIds __proto__");

    // Preserve existing top-level / vars / targets error contracts
    const topRes = await callVerify(
      JSON.parse(`{"target":${JSON.stringify(targetCmd)},"__proto__":{"polluted":true}}`) as Record<string, unknown>
    );
    assert.equal(topRes.result.isError, true);
    assert.match(String((topRes.result.structuredContent.error as { message?: string })?.message), /Unexpected vibecode_verify argument/);

    const varsRes = await callVerify({
      target: targetCmd,
      vars: JSON.parse('{"__proto__":{"polluted":true},"SAFE":"ok"}') as Record<string, unknown>
    });
    assert.equal(varsRes.result.isError, true);
    assert.match(String((varsRes.result.structuredContent.error as { message?: string })?.message), /Invalid runtime variable name/);

    const targetsRes = await callVerify({
      targets: JSON.parse(`{"__proto__":"evil","cli":${JSON.stringify(targetCmd)}}`) as Record<string, unknown>
    });
    assert.equal(targetsRes.result.isError, true);
    assert.match(String((targetsRes.result.structuredContent.error as { message?: string })?.message), /Invalid target domain/);
  });
});

test("adversarial cycle6 18: Windows .cmd/.bat shim unsafe metacharacters rejected for platform win32", () => {
  for (const badTok of ["a&whoami", "a|calc", "a>out", "a<in", "a^b", "%COMSPEC%", "!VAR!", "a\nb"]) {
    assert.throws(
      () => validateMcpCmdShimTokens(["tool.cmd", badTok], "win32"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `validateMcpCmdShimTokens should reject ${JSON.stringify(badTok)} on win32`
    );
    assert.throws(
      () => validateWindowsCmdShimTokens(["tool.bat", badTok], "test", "win32"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID",
      `validateWindowsCmdShimTokens should reject ${JSON.stringify(badTok)} on win32`
    );
  }

  assert.doesNotThrow(() => validateMcpCmdShimTokens(["tool.cmd", "arg with spaces", "--flag=1"], "win32"));
  assert.doesNotThrow(() => validateWindowsCmdShimTokens(["tool.bat", "arg with spaces"], "test", "win32"));
  assert.doesNotThrow(() => validateMcpCmdShimTokens(["tool.cmd", "a&b"], "linux"));
});

test("adversarial cycle6 19: [REQ-M2T-007] cmdRun and cmdFlake preserve CommandSpec string[] argv tokens with spaces and quotes", async () => {
  await withTempDir("vc-c6-argv-run-flake-", async (dir) => {
    const argvCheckScript = writeScript(
      dir,
      "argv-check.mjs",
      `
const args = process.argv.slice(2);
if (args[0] !== "hello world" || args[1] !== 'a "quoted" arg' || args[2] !== "semi;colon") {
  process.stderr.write("BAD_ARGV:" + JSON.stringify(args) + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(args) + "\\n");
`
    );

    const mockAgent = writeScript(dir, "mock-agent.mjs", "process.exit(0);\n");
    const argvSpec = [process.execPath, argvCheckScript, "hello world", 'a "quoted" arg', "semi;colon"];
    fs.mkdirSync(path.join(dir, ".vibecode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".vibecode", "config.json"),
      JSON.stringify({
        domain: "cli",
        source: argvSpec,
        target: argvSpec,
        noDefaultProbes: true,
        probes: [["--extra", "probe space"]]
      }),
      "utf8"
    );

    const runRes = await runCli(
      ["run", "--config", ".vibecode/config.json", "--agent", `mock:${mockAgent}`, "--max-iterations", "1"],
      { cwd: dir }
    );
    assert.equal(runRes.exitCode, 0, `cmdRun failed: stdout=${runRes.stdout}\nstderr=${runRes.stderr}`);
    const runJson = JSON.parse(runRes.stdout) as { ok?: boolean; finalReport?: { passed?: number } };
    assert.equal(runJson.ok, true);
    assert.ok((runJson.finalReport?.passed ?? 0) >= 1);

    const flakeRes = await runCli(["flake", "--config", ".vibecode/config.json", "--runs", "2"], { cwd: dir });
    assert.equal(flakeRes.exitCode, 0, `cmdFlake failed: stdout=${flakeRes.stdout}\nstderr=${flakeRes.stderr}`);
    const flakeJson = JSON.parse(flakeRes.stdout) as { ok?: boolean; deterministicPass?: number };
    assert.equal(flakeJson.ok, true);
    assert.ok((flakeJson.deterministicPass ?? 0) >= 1);
  });
});

test("adversarial cycle6 20: [REQ-M2T-008] verify --affected loads .vibecode/config.json with string[] target argv and selects only changed invariants", async () => {
  await withTempDir("vc-c6-verify-affected-cfg-", async (dir) => {
    const modA = writeScript(dir, "mod-a.mjs", "export const name = 'a-v1';\n");
    writeScript(dir, "mod-b.mjs", "export const name = 'b-v1';\n");
    const runnerScript = writeScript(
      dir,
      "runner.mjs",
      `
const args = process.argv.slice(2);
if (args[0] !== "arg with spaces") {
  process.stderr.write("CORRUPT_TARGET_ARGV:" + JSON.stringify(args) + "\\n");
  process.exit(1);
}
process.stdout.write("ran:" + args.slice(1).join(",") + "\\n");
`
    );

    fs.mkdirSync(path.join(dir, ".vibecode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".vibecode", "config.json"),
      JSON.stringify({
        domain: "cli",
        target: [process.execPath, runnerScript, "arg with spaces"],
        strict: true
      }),
      "utf8"
    );

    const contract: ContractV02 = {
      ...makeDefaultContract({ name: "affected-cfg", domain: "cli", source: "git-test" }),
      invariants: [
        {
          id: "inv-mod-a",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Check mod-a.mjs",
          tags: ["cli"],
          input: { args: ["mod-a.mjs"] },
          expected: { exitCode: 0, stdoutContains: ["ran:mod-a.mjs"] },
          tolerance: {}
        },
        {
          id: "inv-mod-b",
          domain: "cli",
          type: "command",
          severity: "hard",
          description: "Check mod-b.mjs",
          tags: ["cli"],
          input: { args: ["mod-b.mjs"] },
          expected: { exitCode: 0, stdoutContains: ["ran:mod-b.mjs"] },
          tolerance: {}
        }
      ]
    };
    writeContract(contract, dir, { force: true });

    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "redteam@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "RedTeam"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: dir, stdio: "ignore" });

    // Modify only mod-a.mjs
    fs.writeFileSync(modA, "export const name = 'a-v2';\n", "utf8");

    const verifyRes = await runCli(["verify", "--affected"], { cwd: dir });
    assert.equal(verifyRes.exitCode, 0, `verify --affected failed: stdout=${verifyRes.stdout}\nstderr=${verifyRes.stderr}`);
    const parsed = JSON.parse(verifyRes.stdout) as {
      total?: number;
      passed?: number;
      gate?: { passed?: boolean };
      impact?: { fallbackToFull?: boolean; selectedInvariantIds?: string[]; skippedInvariantIds?: string[] };
    };
    assert.equal(parsed.gate?.passed, true);
    assert.equal(parsed.impact?.fallbackToFull, false);
    assert.deepEqual(parsed.impact?.selectedInvariantIds, ["inv-mod-a"]);
    assert.deepEqual(parsed.impact?.skippedInvariantIds, ["inv-mod-b"]);
    assert.equal(parsed.total, 1);
    assert.equal(parsed.passed, 1);
  });
});

// ============================================================================
// 5. Gate 1 & Gate 2 Challenger Regression Tests
// ============================================================================

test("adversarial cycle6 21: mcp-client request() redacts vault paths and Bearer secrets from throwing toJSON() errors", async () => {
  await withTempDir("vc-c6-tojson-redact-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });
    const serverScript = makeSimpleMcpServerScript(dir);
    const leakedToken = "sk-testsecret1234567890";

    await withVaultEnv(vaultDir, async () => {
      const client = await connectMcpClient({
        command: [process.execPath, serverScript],
        timeoutMs: 2500
      });
      try {
        await client.initialize();
        await assert.rejects(
          () =>
            client.request(
              "ping",
              {
                toJSON() {
                  throw new Error(`failed reading ${vaultDir}/holdouts.json with Bearer ${leakedToken}`);
                }
              },
              { timeoutMs: 2500 }
            ),
          (err: unknown) => {
            assert.ok(err instanceof VibecodeError);
            assert.equal(err.code, "CONFIG_INVALID");
            assert.equal(err.message.includes(vaultDir), false, `Error leaked vaultDir: ${err.message}`);
            assert.equal(
              err.message.includes(vaultDir.replace(/\\/g, "/")),
              false,
              `Error leaked slash-normalized vaultDir: ${err.message}`
            );
            assert.equal(err.message.includes("holdouts.json"), false, `Error leaked holdouts.json: ${err.message}`);
            assert.equal(err.message.includes(leakedToken), false, `Error leaked Bearer token: ${err.message}`);
            return true;
          }
        );

        const pong = await client.ping({ timeoutMs: 2000 });
        assert.equal(pong.ok, true);
      } finally {
        await client.close();
      }
    });
  });
});

test("adversarial cycle6 22: dist/cli.js ingest --from-har rejects vault paths and symlinks with CONTRACT_INVALID without leaking vault contents", async () => {
  await withTempDir("vc-c6-from-har-sec-", async (dir) => {
    const vaultDir = path.join(dir, "vault");
    const workDir = path.join(dir, "work");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const vaultSentinel = "secret-vault-har-endpoint-991";
    const vaultHar = path.join(vaultDir, "secret.har");
    fs.writeFileSync(
      vaultHar,
      JSON.stringify({
        log: {
          version: "1.2",
          entries: [
            {
              request: { method: "GET", url: `http://127.0.0.1:9/${vaultSentinel}` },
              response: { status: 200 }
            }
          ]
        }
      }),
      "utf8"
    );

    const vaultRes = await runCli(["ingest", "--from-har", vaultHar, "--no-spec"], {
      cwd: workDir,
      env: { VIBECODE_VAULT_DIR: vaultDir }
    });
    assert.notEqual(vaultRes.exitCode, 0, "ingest --from-har inside vault must fail");
    assert.equal(vaultRes.stdout.includes(vaultSentinel), false, "vault HAR content leaked to stdout");
    assert.equal(vaultRes.stderr.includes(vaultSentinel), false, "vault HAR content leaked to stderr");
    assert.equal(vaultRes.stderr.includes(vaultDir), false, "vault dir leaked to stderr");
    const vaultErr = JSON.parse(vaultRes.stderr) as { error?: { code?: string } };
    assert.equal(vaultErr.error?.code, "CONTRACT_INVALID");

    const normalHar = path.join(dir, "normal.har");
    fs.writeFileSync(normalHar, JSON.stringify({ log: { version: "1.2", entries: [] } }), "utf8");
    const symlinkHar = path.join(workDir, "link.har");
    if (tryCreateFileSymlink(normalHar, symlinkHar)) {
      const symRes = await runCli(["ingest", "--from-har", symlinkHar, "--no-spec"], { cwd: workDir });
      assert.notEqual(symRes.exitCode, 0, "ingest --from-har symlink must fail");
      const symErr = JSON.parse(symRes.stderr) as { error?: { code?: string } };
      assert.equal(symErr.error?.code, "CONTRACT_INVALID");
    }
  });
});

test("adversarial cycle6 23: vibecode_verify rejects headers.__proto__ with CONTRACT_INVALID and nested sliceIds/invariantIds __proto__ with CONFIG_INVALID", async () => {
  await withTempDir("vc-c6-verify-codes-", async (dir) => {
    const okScript = writeScript(dir, "ok.mjs", "process.stdout.write('ok\\n');\n");
    const targetCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`;
    const contract = makeDefaultContract({ name: "verify-codes", domain: "cli", source: "src" });
    writeContract(contract, dir, { force: true });

    const srv = createMcpServer({ cwd: dir });
    const callVerify = async (args: Record<string, unknown>) =>
      srv.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: args }
      }) as Promise<{
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: Record<string, unknown>;
        };
      }>;

    const headersProtoRes = await callVerify(
      JSON.parse(`{"target":${JSON.stringify(targetCmd)},"headers":{"__proto__":"polluted"}}`) as Record<
        string,
        unknown
      >
    );
    assert.equal(headersProtoRes.result.isError, true);
    assert.equal(
      (headersProtoRes.result.structuredContent.error as { code?: string })?.code,
      "CONTRACT_INVALID",
      `Expected CONTRACT_INVALID for headers.__proto__, got: ${headersProtoRes.result.content[0].text}`
    );
    assertObjectPrototypeClean("vibecode_verify headers.__proto__");

    for (const field of ["sliceIds", "invariantIds"] as const) {
      const nestedProtoRes = await callVerify(
        JSON.parse(
          `{"target":${JSON.stringify(targetCmd)},${JSON.stringify(field)}:[{"__proto__":{"polluted":true}}]}`
        ) as Record<string, unknown>
      );
      assert.equal(nestedProtoRes.result.isError, true);
      assert.equal(
        (nestedProtoRes.result.structuredContent.error as { code?: string })?.code,
        "CONFIG_INVALID",
        `Expected CONFIG_INVALID for nested ${field}.__proto__, got: ${nestedProtoRes.result.content[0].text}`
      );
      assertObjectPrototypeClean(`vibecode_verify nested ${field}.__proto__`);
    }
  });
});
