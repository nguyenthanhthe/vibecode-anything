import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createMcpServer } from "../dist/mcp/server.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withTempVault<T>(fn: (cwd: string, vault: string) => Promise<T>): Promise<T> {
  const cwd = mkTmp("vc-mcp-v06-");
  const vault = mkTmp("vc-mcp-v06-vault-");
  const prev = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vault;
  try {
    return await fn(cwd, vault);
  } finally {
    if (prev === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prev;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function parseToolPayload(resp: unknown): { isError: boolean; data: Record<string, unknown>; raw: Record<string, unknown> } {
  const r = resp as { result?: { isError?: boolean; content?: Array<{ type: string; text: string }>; structuredContent?: unknown } };
  assert.ok(r.result, `Expected result envelope, got ${JSON.stringify(resp)}`);
  assert.equal(r.result.structuredContent, undefined, "Must NOT double-serialize structuredContent");
  assert.equal(Array.isArray(r.result.content) && r.result.content[0]?.type, "text");
  return {
    isError: r.result.isError === true,
    data: JSON.parse(r.result.content![0].text) as Record<string, unknown>,
    raw: r.result as unknown as Record<string, unknown>
  };
}

test("MCP v0.6: initialize, tools/list (< 6 KB, 6 annotated tools), and resources/list (no report.html)", async () => {
  await withTempVault(async (cwd) => {
    const server = createMcpServer({ cwd });
    const init = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }
    })) as { result: { protocolVersion: string; serverInfo: { name: string; version: string } } };
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "vibecode-anything");
    assert.equal(init.result.serverInfo.version, "0.6.0");

    const listResp = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {}
    })) as { result: { tools: Array<{ name: string; title?: string; annotations?: Record<string, unknown> }> } };
    const wireBytes = Buffer.byteLength(JSON.stringify(listResp), "utf8");
    assert.ok(wireBytes < 6144, `tools/list wire size ${wireBytes} B exceeds 6 KB`);
    const names = listResp.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "vibecode_compare",
      "vibecode_diagnose",
      "vibecode_ingest",
      "vibecode_lock",
      "vibecode_status",
      "vibecode_verify"
    ]);
    for (const tool of listResp.result.tools) {
      assert.ok(tool.title && tool.title.length > 0, `missing title on ${tool.name}`);
      assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `missing readOnlyHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.destructiveHint, "boolean", `missing destructiveHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.idempotentHint, "boolean", `missing idempotentHint on ${tool.name}`);
      assert.equal(typeof tool.annotations?.openWorldHint, "boolean", `missing openWorldHint on ${tool.name}`);
    }

    const resList = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/list",
      params: {}
    })) as { result: { resources: Array<{ uri: string }> } };
    assert.deepEqual(
      resList.result.resources.map((r) => r.uri),
      ["vibecode://contract", "vibecode://spec", "vibecode://last-report"]
    );
  });
});

test("MCP v0.6: full ingest -> verify (compact + verbose) -> diagnose -> lock --check -> compare -> status with zero report.html", async () => {
  await withTempVault(async (cwd) => {
    const good = path.join(cwd, "good.mjs");
    const bad = path.join(cwd, "bad.mjs");
    fs.writeFileSync(good, `console.log("val:" + process.argv.slice(2).join(","));\n`, "utf8");
    fs.writeFileSync(bad, `console.log("wrong");\n`, "utf8");
    const goodCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(good)}`;
    const badCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(bad)}`;

    const server = createMcpServer({ cwd });

    const ing = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "vibecode_ingest",
          arguments: {
            domain: "cli",
            source: goodCmd,
            noDefaultProbes: true,
            probes: [{ name: "a", args: ["1"] }, { name: "b", args: ["2"] }],
            holdoutProbes: [{ name: "h", args: ["secret"] }],
            force: true
          }
        }
      })
    );
    assert.equal(ing.isError, false);
    assert.equal(ing.data.visibleInvariants, 2);
    assert.equal(ing.data.holdouts, 1);

    const verPass = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: { target: goodCmd } }
      })
    );
    assert.equal(verPass.isError, false);
    assert.equal(verPass.data.ok, true);
    assert.equal(verPass.data.passed, 3);
    assert.deepEqual(verPass.data.results, [], "default verify omits passing results[]");
    assert.equal(fs.existsSync(path.join(cwd, ".vibecode", "report.html")), false);

    const verVerbose = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: { target: goodCmd, verbose: true } }
      })
    );
    assert.equal((verVerbose.data.results as unknown[]).length, 3);

    const verFail = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: { target: badCmd } }
      })
    );
    assert.equal(verFail.data.ok, false);
    assert.ok((verFail.data.results as unknown[]).length >= 2);
    assert.equal(JSON.stringify(verFail.data).includes("secret"), false, "holdout must not leak");

    const diag = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "vibecode_diagnose", arguments: { briefOnly: true } }
      })
    );
    assert.equal(diag.isError, false);
    assert.equal(typeof diag.data.repairBrief, "string");

    const lockRes = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "vibecode_lock", arguments: { domain: "cli", source: goodCmd, target: goodCmd, noDefaultProbes: true, probes: [{ args: ["1"] }], force: true } }
      })
    );
    assert.equal(lockRes.data.ok, true);

    const lockCheck = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "vibecode_lock", arguments: { check: true } }
      })
    );
    assert.equal(lockCheck.data.valid, true);
    assert.equal(lockCheck.data.contractTampered, false);

    const cmp = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 17,
        method: "tools/call",
        params: { name: "vibecode_compare", arguments: { domain: "cli", ref: goodCmd, target: goodCmd, noDefaultProbes: true, probes: [{ args: ["x"] }] } }
      })
    );
    assert.equal(cmp.data.ok, true);

    const status = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 18,
        method: "tools/call",
        params: { name: "vibecode_status", arguments: {} }
      })
    );
    assert.equal(status.data.hasContract, true);
  });
});

test("MCP v0.6: rejects CLI-only keys, unknown args, VIBECODE_VAULT_DIR, path escapes, and __proto__", async () => {
  await withTempVault(async (cwd) => {
    const server = createMcpServer({ cwd });
    for (const [tool, badArgs] of [
      ["vibecode_verify", { target: "echo ok", revealHoldouts: true }],
      ["vibecode_verify", { target: "echo ok", plugin: ["evil.mjs"] }],
      ["vibecode_verify", { target: "echo ok", allowFixtureCommands: true }],
      ["vibecode_verify", { target: "echo ok", unknownField: 1 }],
      ["vibecode_verify", { target: "echo ok", vars: { VIBECODE_VAULT_DIR: "/tmp/x" } }],
      ["vibecode_compare", { ref: "echo ok", revealHoldouts: true }],
      ["vibecode_ingest", { fromHar: "../../etc/passwd" }],
      ["vibecode_ingest", { storageState: ".env" }],
      ["vibecode_ingest", { source: "http://127.0.0.1:1", crawlDepth: 9 }]
    ] as const) {
      const res = parseToolPayload(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: tool, arguments: badArgs }
        })
      );
      assert.equal(res.isError, true, `Expected error for ${tool} ${JSON.stringify(badArgs)}`);
    }

    const protoArgs = JSON.parse('{"target":"echo ok","headers":{"__proto__":{"polluted":true}}}');
    const protoResp = parseToolPayload(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "vibecode_verify", arguments: protoArgs }
      })
    );
    assert.equal(protoResp.isError, true);

    const nonObjArgs = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "vibecode_verify", arguments: "not-an-object" }
    })) as { error?: { code: number } };
    assert.equal(nonObjArgs.error?.code, -32602);
  });
});

test("MCP v0.6: stdio subprocess has clean stderr and handles NDJSON requests cleanly", async () => {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
  child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "vibecode_status", arguments: {} } }) + "\n");
  child.stdin.end();
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  assert.equal(stderr, "");
  const lines = stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].result, {});
  assert.equal(lines[1].result.structuredContent, undefined);
});
