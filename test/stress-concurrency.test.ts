import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  REPLAY_CACHE_FILENAME,
  REPLAY_CACHE_SCHEMA_VERSION,
  type ReplayCacheStore
} from "../dist/core/cache.js";
import {
  buildSpecMarkdown,
  formatPrettyDiff,
  formatPrettyReport,
  makeDefaultContract,
  parseYaml,
  readContractWithHoldouts,
  redactHoldoutResult,
  resolveHoldoutVaultPath,
  resolveWorkspace,
  scoreReport,
  verifyContract,
  VibecodeError,
  writeContract,
  writeSpecFile
} from "../dist/index.js";
import type {
  ContractV02,
  Invariant,
  InvariantResult,
  RunHistoryEntry
} from "../dist/index.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (value: string): string => `"${value}"`;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    throw err;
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------------------------------------------------------------- *
 * 1. Concurrent --cache verification stress
 * ---------------------------------------------------------------- */

test("Stress 1: 3 parallel verifyContract() calls with useCache=true share replay.json without corruption and warm run hits cache", { timeout: 60000 }, async () => {
  const tmpDir = makeTempDir("vibecode-stress-cache-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  await withVaultEnv(vaultDir, async () => {
    try {
      const cliScript = path.join(workDir, "calc-cli.mjs");
      fs.writeFileSync(
        cliScript,
        [
          "const [op, raw] = process.argv.slice(2);",
          "const n = Number(raw ?? '0');",
          "if (op === 'square') { process.stdout.write(JSON.stringify({ op, input: n, out: n * n }) + '\\n'); process.exit(0); }",
          "if (op === 'cube') { process.stdout.write(JSON.stringify({ op, input: n, out: n * n * n }) + '\\n'); process.exit(0); }",
          "if (op === 'double') { process.stdout.write(JSON.stringify({ op, input: n, out: n * 2 }) + '\\n'); process.exit(0); }",
          "if (op === 'inc') { process.stdout.write(JSON.stringify({ op, input: n, out: n + 1 }) + '\\n'); process.exit(0); }",
          "if (op === 'neg') { process.stdout.write(JSON.stringify({ op, input: n, out: -n }) + '\\n'); process.exit(0); }",
          "process.stderr.write('unknown op\\n');",
          "process.exit(2);"
        ].join("\n") + "\n",
        "utf8"
      );

      const target = `${quote(process.execPath)} ${quote(cliScript)}`;
      const cases: ReadonlyArray<{ id: string; op: string; arg: string; expectedOut: number }> = [
        { id: "inv-cache-square", op: "square", arg: "7", expectedOut: 49 },
        { id: "inv-cache-cube", op: "cube", arg: "4", expectedOut: 64 },
        { id: "inv-cache-double", op: "double", arg: "21", expectedOut: 42 },
        { id: "inv-cache-inc", op: "inc", arg: "99", expectedOut: 100 },
        { id: "inv-cache-neg", op: "neg", arg: "13", expectedOut: -13 }
      ];

      const contract: ContractV02 = makeDefaultContract({
        name: "concurrent-cache-cli",
        domain: "cli",
        source: target
      });
      contract.invariants = cases.map((c): Invariant => ({
        id: c.id,
        domain: "cli",
        type: "command",
        severity: "hard",
        description: `Verify ${c.op}(${c.arg}) === ${c.expectedOut}`,
        tags: ["cli", "cache-stress"],
        input: { args: [c.op, c.arg] },
        expected: {
          exitCode: 0,
          jsonPaths: [
            { path: "$.op", equals: c.op },
            { path: "$.out", equals: c.expectedOut }
          ]
        },
        tolerance: {}
      }));

      writeContract(contract, workDir, { force: true, replaceHoldouts: true });

      const [r1, r2, r3] = await Promise.all([
        verifyContract(contract, { target, cwd: workDir, contract, useCache: true, strict: false }),
        verifyContract(contract, { target, cwd: workDir, contract, useCache: true, strict: false }),
        verifyContract(contract, { target, cwd: workDir, contract, useCache: true, strict: false })
      ]);

      for (const [idx, rep] of [r1, r2, r3].entries()) {
        assert.equal(rep.gate.passed, true, `Parallel run #${idx + 1} should pass`);
        assert.equal(rep.hard.passed, 5);
        assert.equal(rep.hard.total, 5);
        assert.equal(rep.results.length, 5);
      }

      const { cacheDir } = resolveWorkspace(workDir);
      const replayPath = path.join(cacheDir, REPLAY_CACHE_FILENAME);
      assert.equal(fs.existsSync(replayPath), true, "Expected .vibecode/cache/replay.json to exist");
      assert.equal(fs.existsSync(`${replayPath}.tmp`), false, "No leftover .tmp file after atomic rename");

      const parsedCache = JSON.parse(fs.readFileSync(replayPath, "utf8")) as ReplayCacheStore;
      assert.equal(parsedCache.schemaVersion, REPLAY_CACHE_SCHEMA_VERSION);
      assert.equal(Object.keys(parsedCache.entries).length, 5);

      const warmReport = await verifyContract(contract, {
        target,
        cwd: workDir,
        contract,
        useCache: true,
        strict: false
      });
      assert.equal(warmReport.gate.passed, true);
      assert.equal(warmReport.results.length, 5);
      for (const item of warmReport.results) {
        assert.equal(item.status, "pass");
        assert.equal(item.metrics?.cached, true, `Expected warm invariant ${item.id} to be served from cache`);
        assert.equal(item.durationMs, 0);
      }
    } finally {
      cleanupDir(tmpDir);
    }
  });
});

/* ---------------------------------------------------------------- *
 * 2. 60-invariant multi-domain scale stress + zero holdout leaks
 * ---------------------------------------------------------------- */


/* ---------------------------------------------------------------- *
 * 3. YAML depth & scale stress
 * ---------------------------------------------------------------- */

test("Stress 3: parseYaml handles 20-level nested mapping and 300-item sequence cleanly and rejects 36-level nesting bomb with CONTRACT_INVALID", () => {
  // 20-level deep block mapping
  const deep20Lines: string[] = [];
  for (let level = 0; level < 20; level++) {
    const indent = "  ".repeat(level);
    deep20Lines.push(level === 19 ? `${indent}level_${level}: "deep-leaf-ok"` : `${indent}level_${level}:`);
  }
  const parsed20 = parseYaml(deep20Lines.join("\n") + "\n") as Record<string, unknown>;
  let cursor: unknown = parsed20;
  for (let level = 0; level < 20; level++) {
    assert.ok(cursor !== null && typeof cursor === "object", `Expected object at level ${level}`);
    cursor = (cursor as Record<string, unknown>)[`level_${level}`];
  }
  assert.equal(cursor, "deep-leaf-ok");

  // 300-item YAML sequence
  const seqLines: string[] = [];
  for (let i = 0; i < 300; i++) {
    seqLines.push(`- id: item-${i}`);
    seqLines.push(`  index: ${i}`);
    seqLines.push(`  active: ${i % 2 === 0 ? "true" : "false"}`);
    seqLines.push(`  tags: [batch, "tag-${i}"]`);
  }
  const parsed300 = parseYaml(seqLines.join("\n") + "\n");
  assert.ok(Array.isArray(parsed300), "Expected 300-item YAML sequence to parse as an array");
  assert.equal(parsed300.length, 300);
  assert.deepEqual(parsed300[0], { id: "item-0", index: 0, active: true, tags: ["batch", "tag-0"] });
  assert.deepEqual(parsed300[149], { id: "item-149", index: 149, active: false, tags: ["batch", "tag-149"] });
  assert.deepEqual(parsed300[299], { id: "item-299", index: 299, active: false, tags: ["batch", "tag-299"] });

  // 36-level deep YAML bomb (> MAX_YAML_DEPTH = 32)
  const bomb36Lines: string[] = [];
  for (let level = 0; level < 36; level++) {
    const indent = "  ".repeat(level);
    bomb36Lines.push(level === 35 ? `${indent}n${level}: "boom"` : `${indent}n${level}:`);
  }
  assert.throws(
    () => parseYaml(bomb36Lines.join("\n") + "\n"),
    (err: unknown) => {
      assert.ok(err instanceof VibecodeError, "Expected VibecodeError for YAML nesting bomb");
      assert.equal(err.code, "CONTRACT_INVALID");
      assert.match(err.message, /Maximum YAML nesting depth/i);
      return true;
    }
  );
});

/* ---------------------------------------------------------------- *
 * 4. Unicode & whitespace workspace path stress
 * ---------------------------------------------------------------- */


/* ---------------------------------------------------------------- *
 * 5. Fragmented stdio MCP stress (7-byte chunks)
 * ---------------------------------------------------------------- */

test("Stress 5: MCP stdio server parses 8 fragmented 7-byte chunked JSON-RPC requests in exact order with zero stdout garbage", { timeout: 60000 }, async () => {
  const tmpDir = makeTempDir("vibecode-stress-mcp-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd: workDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      VIBECODE_VAULT_DIR: vaultDir,
      VIBECODE_MCP_DEBUG: ""
    }
  });

  let stdoutBuf = "";
  let stderrText = "";
  const parsedResponses: JsonRpcResponse[] = [];
  const garbageLines: string[] = [];
  let onResponseNotify: (() => void) | null = null;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let nl: number;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const rawLine = stdoutBuf.slice(0, nl).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (rawLine.length === 0) {
        garbageLines.push("(empty line)");
        continue;
      }
      try {
        const msg = JSON.parse(rawLine) as JsonRpcResponse;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
          garbageLines.push(rawLine);
          continue;
        }
        parsedResponses.push(msg);
        onResponseNotify?.();
      } catch {
        garbageLines.push(rawLine);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });

  async function waitForResponseCount(expectedCount: number, timeoutMs = 30000): Promise<void> {
    if (parsedResponses.length >= expectedCount) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        onResponseNotify = null;
        reject(
          new Error(
            `Timed out waiting for ${expectedCount} MCP responses (got ${parsedResponses.length}); stderr=${stderrText}`
          )
        );
      }, timeoutMs);
      onResponseNotify = () => {
        if (parsedResponses.length >= expectedCount) {
          clearTimeout(timer);
          onResponseNotify = null;
          resolve();
        }
      };
    });
  }

  try {
    // 1. Initialize protocol cleanly
    const initPayload =
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "stress-mcp-client", version: "0.4.0" }
        }
      }) + "\n";
    child.stdin.write(initPayload);
    await waitForResponseCount(1);
    assert.equal(parsedResponses[0].id, 1);
    assert.ok(parsedResponses[0].result, "Expected initialize result");

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 2. Build 8-request stream and drip-feed in 7-byte chunks with brief delays
    const requests = [
      { jsonrpc: "2.0", id: 101, method: "ping" },
      { jsonrpc: "2.0", id: 102, method: "tools/list" },
      { jsonrpc: "2.0", id: 103, method: "resources/list" },
      { jsonrpc: "2.0", id: 104, method: "prompts/list" },
      { jsonrpc: "2.0", id: 105, method: "tools/call", params: { name: "vibecode_status", arguments: {} } },
      { jsonrpc: "2.0", id: 106, method: "tools/call", params: { name: "vibecode_status", arguments: {} } },
      { jsonrpc: "2.0", id: 107, method: "prompts/get", params: { name: "unknown_prompt_stress" } },
      { jsonrpc: "2.0", id: 108, method: "vibecode/nonexistent_method" }
    ];

    const streamBuffer = Buffer.from(requests.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const CHUNK_BYTES = 7;
    for (let offset = 0; offset < streamBuffer.length; offset += CHUNK_BYTES) {
      const slice = streamBuffer.subarray(offset, Math.min(offset + CHUNK_BYTES, streamBuffer.length));
      child.stdin.write(slice);
      await delay(2);
    }

    await waitForResponseCount(9, 45000);

    // Assert zero stdout garbage and zero stderr noise
    assert.deepEqual(garbageLines, [], `Expected zero stdout garbage lines, got: ${JSON.stringify(garbageLines)}`);
    assert.equal(stdoutBuf, "", `Expected no partial trailing stdout buffer, got: ${JSON.stringify(stdoutBuf)}`);
    assert.equal(stderrText, "", `Expected empty stderr, got: ${stderrText}`);

    const batch = parsedResponses.slice(1);
    assert.equal(batch.length, 8);
    assert.deepEqual(
      batch.map((r) => r.id),
      [101, 102, 103, 104, 105, 106, 107, 108],
      "Responses must arrive in exact FIFO request order"
    );

    // Verify each of the 8 responses
    // 101: ping
    assert.deepEqual(batch[0].result, {});

    // 102: tools/list
    const toolsResult = batch[1].result as { tools: Array<{ name: string }> };
    assert.ok(Array.isArray(toolsResult.tools) && toolsResult.tools.length >= 6);

    // 103: resources/list
    const resourcesResult = batch[2].result as { resources: Array<{ uri: string }> };
    assert.ok(Array.isArray(resourcesResult.resources) && resourcesResult.resources.length >= 3);

    // 104: prompts/list
    const promptsResult = batch[3].result as { prompts: Array<{ name: string }> };
    assert.ok(Array.isArray(promptsResult.prompts));

    // 105: vibecode_status (single-encoded content[0].text, no structuredContent duplication)
    const statusResult = batch[4].result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent?: unknown;
    };
    assert.equal(statusResult.isError, undefined);
    assert.equal(statusResult.structuredContent, undefined);
    const statusBody = JSON.parse(statusResult.content[0].text) as { ok: boolean };
    assert.equal(statusBody.ok, true);

    // 106: second vibecode_status in FIFO order
    const statusResult2 = batch[5].result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(statusResult2.isError, undefined);
    assert.equal((JSON.parse(statusResult2.content[0].text) as { ok: boolean }).ok, true);

    // 107: prompts/get (removed in slim MCP v0.6 -> -32601/-32602)
    assert.ok(batch[6].error?.code === -32601 || batch[6].error?.code === -32602);

    // 108: unknown method -> -32601
    assert.equal(batch[7].error?.code, -32601);
    assert.match(batch[7].error?.message ?? "", /Method not found/i);
  } finally {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) {
      await once(child, "close").catch(() => {});
    }
    cleanupDir(tmpDir);
  }
});
