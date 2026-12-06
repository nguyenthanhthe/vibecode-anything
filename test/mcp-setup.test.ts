import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { runSetup, SUPPORTED_CLIENTS } from "../dist/setup/index.js";

interface RpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (s: string) => `"${s}"`;

/* ---------------------------------------------------------------- *
 * Helpers
 * ---------------------------------------------------------------- */

function tempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFixtureCli(dir: string) {
  const file = path.join(dir, "ref-cli.mjs");
  fs.writeFileSync(
    file,
    `const args = process.argv.slice(2);
const has = (f) => args.includes(f);
if (has("--help") || has("-h")) {
  process.stdout.write("Usage: ref-cli <command> [options]\\n\\nOptions:\\n  --version  Show version\\n");
  process.exit(0);
}
if (has("--version")) { process.stdout.write("ref-cli 1.0.0\\n"); process.exit(0); }
if (args[0] === "add") {
  const a = Number(args[1]);
  const b = Number(args[2]);
  if (Number.isNaN(a) || Number.isNaN(b)) { process.stderr.write("ref-cli: add requires two numbers\\n"); process.exit(2); }
  process.stdout.write(String(a + b) + "\\n");
  process.exit(0);
}
if (args[0] === "json") { process.stdout.write(JSON.stringify({ ok: true, items: [1, 2, 3] }) + "\\n"); process.exit(0); }
process.stderr.write("ref-cli: unknown command: " + (args.join(" ") || "(none)") + "\\n");
process.exit(1);
`,
    "utf8"
  );
  return `${quote(process.execPath)} ${quote(file)}`;
}

function startMcp({ cwd, env }: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env, VIBECODE_MCP_DEBUG: "" }
  });
  const stdoutLines: string[] = [];
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      stdoutLines.push(line);
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)!.resolve(msg);
        pending.delete(msg.id);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr += d));

  function request(method: string, params?: unknown): Promise<RpcResponse> {
    const id = nextId++;
    const message = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for ${method}; stderr=${stderr}`));
      }, 30000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify(message) + "\n");
    });
  }

  function notify(method: string, params?: unknown) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) await once(child, "close").catch(() => {});
  }

  return { request, notify, close, stdoutLines, stderr: () => stderr };
}

function snapshot(dir: string) {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true })) {
    const full = path.join(dir, entry as string);
    if (!fs.statSync(full).isFile()) continue;
    out[path.relative(dir, full).replace(/\\/g, "/")] = fs.readFileSync(full, "utf8");
  }
  return out;
}

/* ---------------------------------------------------------------- *
 * M5.1 — stdio MCP handshake, all four tools, both resources
 * ---------------------------------------------------------------- */
test("M5: stdio MCP server runs initialize → tools → resources with clean JSON-RPC stdout", async () => {
  const dir = tempDir("vibecode-mcp-");
  const cmd = writeFixtureCli(dir);
  const mcp = startMcp({ cwd: dir });
  try {
    const init = (await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "node-test", version: "0.0.0" }
    })) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: { listChanged: boolean } } } };
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.equal(init.result.serverInfo.name, "vibecode-anything");
    assert.equal(init.result.capabilities.tools.listChanged, false);
    mcp.notify("notifications/initialized");

    const ping = await mcp.request("ping");
    assert.deepEqual(ping.result, {});

    const list = (await mcp.request("tools/list")) as {
      result: {
        tools: Array<{
          name: string;
          description?: string;
          inputSchema: {
            type: string;
            additionalProperties?: boolean;
            properties?: Record<string, unknown>;
          };
        }>;
      };
    };
    assert.deepEqual(
      list.result.tools.map((t) => t.name).sort(),
      [
        "vibecode_compare",
        "vibecode_diagnose",
        "vibecode_diff",
        "vibecode_discover",
        "vibecode_doctor",
        "vibecode_flake",
        "vibecode_ingest",
        "vibecode_lock",
        "vibecode_report",
        "vibecode_status",
        "vibecode_verify"
      ]
    );
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} needs an object inputSchema`);
      assert.equal(typeof tool.description, "string");
    }
    const ingestTool = list.result.tools.find((t) => t.name === "vibecode_ingest");
    assert.ok(ingestTool);
    assert.equal(ingestTool.inputSchema.additionalProperties, false);
    assert.ok(ingestTool.inputSchema.properties && "noSpec" in ingestTool.inputSchema.properties);
    assert.ok(ingestTool.inputSchema.properties && "crawlDepth" in ingestTool.inputSchema.properties);
    assert.ok(ingestTool.inputSchema.properties && "holdoutRoutes" in ingestTool.inputSchema.properties);

    const verifyTool = list.result.tools.find((t) => t.name === "vibecode_verify");
    assert.ok(verifyTool);
    assert.equal(verifyTool.inputSchema.additionalProperties, false);
    assert.equal(
      verifyTool.inputSchema.properties ? "revealHoldouts" in verifyTool.inputSchema.properties : false,
      false
    );

    const diagnoseTool = list.result.tools.find((t) => t.name === "vibecode_diagnose");
    assert.ok(diagnoseTool);
    assert.equal(diagnoseTool.inputSchema.additionalProperties, false);
    assert.ok(diagnoseTool.inputSchema.properties && "briefOnly" in diagnoseTool.inputSchema.properties);

    const flakeTool = list.result.tools.find((t) => t.name === "vibecode_flake");
    assert.ok(flakeTool);
    assert.equal(flakeTool.inputSchema.additionalProperties, false);
    assert.ok(flakeTool.inputSchema.properties && "runs" in flakeTool.inputSchema.properties);
    assert.equal(
      flakeTool.inputSchema.properties ? "revealHoldouts" in flakeTool.inputSchema.properties : false,
      false
    );

    const ingested = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        source: cmd,
        name: "mcp-fixture",
        force: true,
        probes: [{ args: ["add", "2", "3"] }, { args: ["json"] }]
      }
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          ok: boolean;
          domain: string;
          invariants: number;
          holdouts: number;
          contractPath: string;
          specPath?: string;
        };
      };
    };
    assert.equal(ingested.result.isError, undefined);
    const ingestPayload = ingested.result.structuredContent;
    assert.equal(ingestPayload.ok, true);
    assert.equal(ingestPayload.domain, "cli");
    assert.ok(ingestPayload.invariants >= 5, `expected >=5 invariants, got ${ingestPayload.invariants}`);
    assert.ok(ingestPayload.holdouts >= 1, `expected >=1 holdouts, got ${ingestPayload.holdouts}`);
    assert.ok(fs.existsSync(ingestPayload.contractPath));
    assert.equal(typeof ingestPayload.specPath, "string");
    assert.ok(ingestPayload.specPath && fs.existsSync(ingestPayload.specPath));

    const verified = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: cmd, sliceIds: ["cli-core"] }
    })) as {
      result: {
        structuredContent: {
          gate: { passed: boolean };
          hard: { failed: number; parity: number };
          slices?: { total: number; passed: number; nextSlice: string | null };
        };
      };
    };
    const verifyPayload = verified.result.structuredContent;
    assert.equal(verifyPayload.gate.passed, true);
    assert.equal(verifyPayload.hard.failed, 0);
    assert.equal(verifyPayload.hard.parity, 1);
    assert.ok(verifyPayload.slices && verifyPayload.slices.passed >= 1 && verifyPayload.slices.nextSlice === null);
    assert.ok(fs.existsSync(path.join(dir, ".vibecode", "last-report.json")));

    const status = (await mcp.request("tools/call", { name: "vibecode_status", arguments: {} })) as {
      result: {
        structuredContent: {
          contract: { exists: boolean; invariants: number; slices?: { total: number; passed: number } };
          lastReport: { gate: { passed: boolean }; compositeScore: number };
          adapters?: Record<string, unknown>;
        };
      };
    };
    const statusPayload = status.result.structuredContent;
    assert.equal(statusPayload.contract.exists, true);
    assert.equal(statusPayload.contract.invariants, ingestPayload.invariants);
    assert.ok(statusPayload.contract.slices && statusPayload.contract.slices.passed >= 1);
    assert.equal(statusPayload.lastReport.gate.passed, true);
    assert.equal(typeof statusPayload.lastReport.compositeScore, "number");
    assert.ok(statusPayload.adapters && "playwright" in statusPayload.adapters && "ffmpeg" in statusPayload.adapters && "sharp" in statusPayload.adapters);

    const doctor = (await mcp.request("tools/call", { name: "vibecode_doctor", arguments: {} })) as {
      result: {
        structuredContent: {
          command: string;
          summary: { total: number };
          checks: Array<{ id: string }>;
        };
      };
    };
    assert.equal(doctor.result.structuredContent.command, "doctor");
    assert.equal(doctor.result.structuredContent.summary.total, 7);
    assert.equal(doctor.result.structuredContent.checks.length, 7);

    const diff = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { invariantId: "inv-cli-json" }
    })) as { result: { structuredContent: { id: string; status: string } } };
    const diffPayload = diff.result.structuredContent;
    assert.equal(diffPayload.id, "inv-cli-json");
    assert.equal(diffPayload.status, "pass");

    const missing = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { invariantId: "inv-does-not-exist" }
    })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
    assert.equal(missing.result.isError, true);
    assert.equal(missing.result.structuredContent.error.code, "NOT_FOUND");

    const resources = (await mcp.request("resources/list")) as { result: { resources: Array<{ uri: string }> } };
    assert.deepEqual(
      resources.result.resources.map((r) => r.uri).sort(),
      ["vibecode://contract", "vibecode://last-report", "vibecode://report", "vibecode://spec"]
    );

    const contractRes = (await mcp.request("resources/read", { uri: "vibecode://contract" })) as { result: { contents: Array<{ text: string }> } };
    const contractText = contractRes.result.contents[0].text;
    const contractDoc = JSON.parse(contractText) as { target: { name: string }; invariants: Array<{ holdout?: boolean }> };
    assert.equal(contractDoc.target.name, "mcp-fixture");
    assert.equal(contractDoc.invariants.some((inv) => inv.holdout === true), false);

    const specRes = (await mcp.request("resources/read", { uri: "vibecode://spec" })) as {
      result: { contents: Array<{ mimeType?: string; text: string }> };
    };
    assert.equal(specRes.result.contents[0].mimeType, "text/markdown");
    const specText = specRes.result.contents[0].text;
    assert.equal(specText, fs.readFileSync(ingestPayload.specPath!, "utf8"));
    assert.match(specText, /# mcp-fixture — Re-Implementation Specification/);
    assert.match(specText, /## Holdout Verification/);
    assert.equal(specText.includes("inv-cli-holdout-"), false);
    assert.equal(specText.includes("__vibecode_unknown_cmd__"), false);

    const reportRes = (await mcp.request("resources/read", { uri: "vibecode://last-report" })) as { result: { contents: Array<{ text: string }> } };
    assert.equal(JSON.parse(reportRes.result.contents[0].text).gate.passed, true);

    const unknownMethod = (await mcp.request("does/not/exist")) as { error: { code: number } };
    assert.equal(unknownMethod.error.code, -32601);

    const unknownResource = (await mcp.request("resources/read", { uri: "vibecode://nope" })) as { error: { code: number } };
    assert.equal(unknownResource.error.code, -32002);

    // stdout must contain ONLY newline-delimited JSON-RPC 2.0 objects.
    assert.ok(mcp.stdoutLines.length >= 10);
    for (const line of mcp.stdoutLines) {
      const msg = JSON.parse(line) as { jsonrpc?: string; id?: number };
      assert.equal(msg.jsonrpc, "2.0", `stray stdout line: ${line}`);
      assert.ok("id" in msg, `response without id: ${line}`);
    }
    assert.equal(mcp.stderr(), "");
  } finally {
    await mcp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M5.2 — setup --dry-run plans without writing
 * ---------------------------------------------------------------- */
test("M5: setup dry-run reports every planned change and writes nothing", async () => {
  const cwd = tempDir("vibecode-setup-dry-cwd-");
  const homeDir = tempDir("vibecode-setup-dry-home-");
  try {
    const autoReport = await runSetup({ cwd, homeDir, dryRun: true });
    assert.equal(autoReport.dryRun, true);
    assert.deepEqual(autoReport.clients, ["claude-code", "cursor", "antigravity"]);
    assert.equal(autoReport.changes.length, 6);
    assert.deepEqual(autoReport.written, []);
    for (const change of autoReport.changes) {
      assert.equal(change.action, "create");
      assert.equal(fs.existsSync(change.path), false, `dry-run wrote ${change.path}`);
    }

    const allReport = await runSetup({ cwd, homeDir, clients: ["all"], dryRun: true });
    assert.equal(allReport.dryRun, true);
    assert.deepEqual(allReport.clients, SUPPORTED_CLIENTS);
    assert.equal(allReport.changes.length, SUPPORTED_CLIENTS.length * 2);
    assert.deepEqual(allReport.written, []);
    for (const change of allReport.changes) {
      assert.equal(change.action, "create");
      assert.equal(fs.existsSync(change.path), false, `dry-run wrote ${change.path}`);
    }
    assert.equal(fs.existsSync(path.join(cwd, ".vibecode")), false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M5.3 — setup merges without clobbering and installs SKILL.md
 * ---------------------------------------------------------------- */
test("M5: setup deep-merges mcpServers, preserves unrelated keys, and copies SKILL.md", async () => {
  const cwd = tempDir("vibecode-setup-merge-cwd-");
  const homeDir = tempDir("vibecode-setup-merge-home-");
  try {
    fs.mkdirSync(path.join(cwd, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      JSON.stringify({ custom: { keep: true }, mcpServers: { other: { command: "other-bin", args: ["serve"] } } }, null, 2) + "\n"
    );
    fs.writeFileSync(
      path.join(cwd, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "cursor-other" } } }, null, 2) + "\n"
    );
    fs.mkdirSync(path.join(homeDir, ".gemini", "antigravity"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      JSON.stringify({ theme: "dark", mcpServers: { other: { command: "antigravity-other" } } }, null, 2) + "\n"
    );

    const report = await runSetup({ cwd, homeDir });
    assert.equal(report.ok, true);
    assert.deepEqual(report.server, { command: "vibecode-anything", args: ["mcp"] });
    assert.equal(report.written.length, 6);

    const claude = JSON.parse(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8"));
    assert.deepEqual(claude.custom, { keep: true });
    assert.deepEqual(claude.mcpServers.other, { command: "other-bin", args: ["serve"] });
    assert.deepEqual(claude.mcpServers["vibecode-anything"], { command: "vibecode-anything", args: ["mcp"] });

    const cursor = JSON.parse(fs.readFileSync(path.join(cwd, ".cursor", "mcp.json"), "utf8"));
    assert.equal(cursor.mcpServers.other.command, "cursor-other");
    assert.deepEqual(cursor.mcpServers["vibecode-anything"], { command: "vibecode-anything", args: ["mcp"] });

    const antigravity = JSON.parse(fs.readFileSync(path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"), "utf8"));
    assert.equal(antigravity.theme, "dark");
    assert.equal(antigravity.mcpServers.other.command, "antigravity-other");
    assert.deepEqual(antigravity.mcpServers["vibecode-anything"], { command: "vibecode-anything", args: ["mcp"] });

    for (const skill of [
      path.join(cwd, ".claude", "skills", "vibecode-anything", "SKILL.md"),
      path.join(cwd, ".cursor", "skills", "vibecode-anything", "SKILL.md"),
      path.join(cwd, ".agents", "skills", "vibecode-anything", "SKILL.md")
    ]) {
      assert.ok(fs.existsSync(skill), `missing skill at ${skill}`);
      assert.match(fs.readFileSync(skill, "utf8"), /name: vibecode-anything/);
    }

    // --local registers the checkout, not the published bin name.
    const localReport = await runSetup({ cwd, homeDir, local: true, dryRun: true });
    assert.equal(localReport.server.command, process.execPath);
    assert.equal(path.basename(localReport.server.args[0]), "cli.js");
    assert.deepEqual(localReport.server.args.slice(1), ["mcp"]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M5.4 — setup is 100% idempotent
 * ---------------------------------------------------------------- */
test("M5: running setup twice is byte-for-byte idempotent", async () => {
  const cwd = tempDir("vibecode-setup-idem-cwd-");
  const homeDir = tempDir("vibecode-setup-idem-home-");
  try {
    const first = await runSetup({ cwd, homeDir });
    assert.equal(first.written.length, 6);
    const before = snapshot(cwd);

    const second = await runSetup({ cwd, homeDir });
    assert.deepEqual(second.written, []);
    assert.ok(second.changes.every((c) => c.action === "unchanged"));
    assert.deepEqual(snapshot(cwd), before);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M5.5 — invalid input is rejected, unknown clients warn without writing
 * ---------------------------------------------------------------- */
test("M5: setup rejects an invalid scope and warns on unknown clients", async () => {
  const cwd = tempDir("vibecode-setup-bad-cwd-");
  const homeDir = tempDir("vibecode-setup-bad-home-");
  try {
    await assert.rejects(() => runSetup({ cwd, homeDir, scope: "galaxy" }), /scope must be one of/);

    const report = await runSetup({ cwd, homeDir, clients: ["nope"] });
    assert.equal(report.ok, false);
    assert.deepEqual(report.clients, []);
    assert.deepEqual(report.written, []);
    assert.equal(report.warnings[0].code, "UNKNOWN_CLIENT");
    assert.deepEqual(report.warnings[0].supported, SUPPORTED_CLIENTS);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * Ecosystem clients — codex, opencode, windsurf, cline + smart auto/all
 * ---------------------------------------------------------------- */
test("setup supports codex, opencode, windsurf, and cline across project and global scopes with --clients all", async () => {
  assert.deepEqual(SUPPORTED_CLIENTS, [
    "claude-code",
    "cursor",
    "antigravity",
    "codex",
    "opencode",
    "windsurf",
    "cline"
  ]);

  for (const scope of ["project", "global"] as const) {
    const cwd = tempDir(`vibecode-setup-all-${scope}-cwd-`);
    const homeDir = tempDir(`vibecode-setup-all-${scope}-home-`);
    const base = scope === "global" ? homeDir : cwd;
    try {
      const first = await runSetup({ cwd, homeDir, scope, clients: ["all"] });
      assert.equal(first.ok, true);
      assert.deepEqual(first.clients, SUPPORTED_CLIENTS);
      assert.equal(first.written.length, 14);
      assert.deepEqual(first.summary, { created: 14, updated: 0, unchanged: 0, written: 14, warnings: 0 });

      const codexMcp = JSON.parse(fs.readFileSync(path.join(base, ".codex", "mcp.json"), "utf8"));
      assert.deepEqual(codexMcp.mcpServers["vibecode-anything"], { command: "vibecode-anything", args: ["mcp"] });

      const opencodePath =
        scope === "global" ? path.join(homeDir, ".config", "opencode", "opencode.json") : path.join(cwd, "opencode.json");
      const opencodeCfg = JSON.parse(fs.readFileSync(opencodePath, "utf8"));
      assert.deepEqual(opencodeCfg.mcp["vibecode-anything"], {
        type: "local",
        command: ["vibecode-anything", "mcp"],
        enabled: true
      });
      assert.equal("mcpServers" in opencodeCfg, false);

      const windsurfPath =
        scope === "global"
          ? path.join(homeDir, ".codeium", "windsurf", "mcp_config.json")
          : path.join(cwd, ".windsurf", "mcp.json");
      const windsurfCfg = JSON.parse(fs.readFileSync(windsurfPath, "utf8"));
      assert.deepEqual(windsurfCfg.mcpServers["vibecode-anything"], { command: "vibecode-anything", args: ["mcp"] });

      const clinePath =
        scope === "global" ? path.join(homeDir, ".cline", "mcp_settings.json") : path.join(cwd, ".cline", "mcp.json");
      const clineCfg = JSON.parse(fs.readFileSync(clinePath, "utf8"));
      assert.deepEqual(clineCfg.mcpServers["vibecode-anything"], { command: "vibecode-anything", args: ["mcp"] });

      for (const skill of [
        path.join(base, ".codex", "skills", "vibecode-anything", "SKILL.md"),
        path.join(base, ".opencode", "skills", "vibecode-anything", "SKILL.md"),
        path.join(base, ".windsurf", "skills", "vibecode-anything", "SKILL.md"),
        path.join(base, ".cline", "skills", "vibecode-anything", "SKILL.md")
      ]) {
        assert.ok(fs.existsSync(skill), `${scope}: missing skill at ${skill}`);
        assert.match(fs.readFileSync(skill, "utf8"), /name: vibecode-anything/);
      }

      // Idempotent second run
      const second = await runSetup({ cwd, homeDir, scope, clients: ["all"] });
      assert.deepEqual(second.written, []);
      assert.equal(second.summary.unchanged, 14);
      assert.ok(second.changes.every((c) => c.action === "unchanged"));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }
});

test("setup smart auto-detection adds present ecosystem clients and explicit comma lists select exact clients", async () => {
  const cwd = tempDir("vibecode-setup-auto-cwd-");
  const homeDir = tempDir("vibecode-setup-auto-home-");
  try {
    // Seed project .codex and opencode.json plus global ~/.codeium/windsurf and ~/.cline
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, "opencode.json"),
      JSON.stringify({ theme: "nord", mcp: { existing: { type: "local", command: ["other"], enabled: true } } }, null, 2) + "\n"
    );
    fs.mkdirSync(path.join(homeDir, ".codeium", "windsurf"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".cline"), { recursive: true });

    const autoReport = await runSetup({ cwd, homeDir, clients: ["auto"], scope: "project" });
    assert.deepEqual(autoReport.clients, SUPPORTED_CLIENTS);
    assert.equal(autoReport.written.length, 14);

    // OpenCode merge preserves unrelated keys and existing mcp entries
    const opencodeCfg = JSON.parse(fs.readFileSync(path.join(cwd, "opencode.json"), "utf8"));
    assert.equal(opencodeCfg.theme, "nord");
    assert.deepEqual(opencodeCfg.mcp.existing, { type: "local", command: ["other"], enabled: true });
    assert.deepEqual(opencodeCfg.mcp["vibecode-anything"], {
      type: "local",
      command: ["vibecode-anything", "mcp"],
      enabled: true
    });

    // Re-running auto is byte-for-byte idempotent
    const second = await runSetup({ cwd, homeDir, clients: ["auto"], scope: "project" });
    assert.deepEqual(second.written, []);
    assert.equal(second.summary.unchanged, 14);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }

  // Explicit comma list configures only requested clients and supports --local for OpenCode
  const cwd2 = tempDir("vibecode-setup-explicit-cwd-");
  const homeDir2 = tempDir("vibecode-setup-explicit-home-");
  try {
    const report = await runSetup({ cwd: cwd2, homeDir: homeDir2, clients: "codex,opencode", local: true });
    assert.deepEqual(report.clients, ["codex", "opencode"]);
    assert.equal(report.written.length, 4);
    assert.equal(fs.existsSync(path.join(cwd2, ".mcp.json")), false);

    const opencodeCfg = JSON.parse(fs.readFileSync(path.join(cwd2, "opencode.json"), "utf8"));
    assert.equal(opencodeCfg.mcp["vibecode-anything"].type, "local");
    assert.equal(opencodeCfg.mcp["vibecode-anything"].enabled, true);
    assert.equal(opencodeCfg.mcp["vibecode-anything"].command[0], process.execPath);
    assert.equal(path.basename(opencodeCfg.mcp["vibecode-anything"].command[1]), "cli.js");
    assert.equal(opencodeCfg.mcp["vibecode-anything"].command[2], "mcp");
  } finally {
    fs.rmSync(cwd2, { recursive: true, force: true });
    fs.rmSync(homeDir2, { recursive: true, force: true });
  }
});

test("setup rejects non-object opencode mcp field with CONFIG_INVALID without partial writes", async () => {
  for (const badMcp of [["not-an-object"], "invalid", null, 123]) {
    const cwd = tempDir("vibecode-setup-badopencode-cwd-");
    const homeDir = tempDir("vibecode-setup-badopencode-home-");
    try {
      const opencodeFile = path.join(cwd, "opencode.json");
      const raw = JSON.stringify({ theme: "dark", mcp: badMcp }, null, 2) + "\n";
      fs.writeFileSync(opencodeFile, raw, "utf8");

      await assert.rejects(
        () => runSetup({ cwd, homeDir, clients: ["codex", "opencode"] }),
        (err: unknown) => {
          const e = err as { code?: string; message: string };
          return e.code === "CONFIG_INVALID" && /"mcp"/.test(e.message) && /Refusing to overwrite/.test(e.message);
        }
      );

      assert.equal(fs.readFileSync(opencodeFile, "utf8"), raw);
      assert.equal(fs.existsSync(path.join(cwd, ".codex")), false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }
});

/* ---------------------------------------------------------------- *
 * M5.6 — `--help` on a subcommand prints help and never executes
 * ---------------------------------------------------------------- */
test("M5: setup/mcp --help prints help and writes nothing", () => {
  const cwd = tempDir("vibecode-help-cwd-");
  const homeDir = tempDir("vibecode-help-home-");
  try {
    for (const args of [["setup", "--help"], ["mcp", "--help"], ["setup", "-h"]]) {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }
      });
      assert.equal(result.status, 0, `${args.join(" ")} exited ${result.status}: ${result.stderr}`);
      assert.match(result.stdout, /vibecode-anything v0\.5\.0/);
      assert.match(result.stdout, /setup \[--clients/);
      assert.equal(result.stdout.includes('"ok"'), false, `${args.join(" ")} ran setup instead of printing help`);
      assert.equal(result.stderr, "");
    }
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.deepEqual(fs.readdirSync(homeDir), []);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("WS-3A MCP: exposes new schema properties, writes SPEC.md, supports trace ingest + auth verify, and returns antiCheat/repro safely", async () => {
  const dir = tempDir("vibecode-mcp-ws3a-");
  const vaultDir = path.join(dir, "vault");
  const secretToken = "Bearer MCP_SECRET_TOKEN_XYZ";
  const server = http.createServer((req, res) => {
    if ((req.headers.authorization || "") !== secretToken) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, item: "alpha" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const mcp = startMcp({ cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "ws3a-test", version: "0.0.0" }
    });
    mcp.notify("notifications/initialized");

    const listed = (await mcp.request("tools/list")) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: {
            additionalProperties?: boolean;
            required?: string[];
            properties: Record<string, unknown>;
          };
        }>;
      };
    };
    const ingestTool = listed.result.tools.find((t) => t.name === "vibecode_ingest")!;
    const verifyTool = listed.result.tools.find((t) => t.name === "vibecode_verify")!;
    assert.equal(ingestTool.inputSchema.additionalProperties, false);
    assert.deepEqual(ingestTool.inputSchema.required, []);
    for (const prop of ["crop", "env", "fsDiff", "headers", "storageState", "fromCommands", "fromHar"]) {
      assert.ok(prop in ingestTool.inputSchema.properties, `vibecode_ingest missing property ${prop}`);
    }
    assert.equal(verifyTool.inputSchema.additionalProperties, false);
    for (const prop of ["headers", "storageState"]) {
      assert.ok(prop in verifyTool.inputSchema.properties, `vibecode_verify missing property ${prop}`);
    }

    // 1. fromCommands + fromHar combined -> CONTRACT_INVALID
    const cmdTrace = path.join(dir, "commands.txt");
    const harTrace = path.join(dir, "session.har");
    const refCli = path.join(dir, "ref-cli.mjs");
    const stubCli = path.join(dir, "stub-cli.mjs");
    fs.writeFileSync(
      refCli,
      `const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("Usage: app"); process.exit(0); }
if (args[0] === "one") { console.log(JSON.stringify({ v: 1 })); process.exit(0); }
if (args[0] === "two") { console.log(JSON.stringify({ v: 2 })); process.exit(0); }
console.error("SECRET_HOLD_TOKEN: unknown");
process.exit(2);
`,
      "utf8"
    );
    fs.writeFileSync(
      stubCli,
      `console.log(JSON.stringify({ constant: "SAME_OUTPUT_FOR_ALL" }));
process.exit(0);
`,
      "utf8"
    );
    fs.writeFileSync(
      cmdTrace,
      `${quote(process.execPath)} ${quote(refCli)} one\n${quote(process.execPath)} ${quote(refCli)} two\n`,
      "utf8"
    );
    fs.writeFileSync(
      harTrace,
      JSON.stringify({
        log: {
          entries: [
            {
              request: {
                method: "GET",
                url: `${baseUrl}/data`,
                headers: [{ name: "Authorization", value: secretToken }]
              },
              response: {
                status: 200,
                content: { mimeType: "application/json", text: JSON.stringify({ ok: true, item: "alpha" }) }
              }
            }
          ]
        }
      }),
      "utf8"
    );

    const combinedErr = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { fromCommands: cmdTrace, fromHar: harTrace, force: true }
    })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
    assert.equal(combinedErr.result.isError, true);
    assert.equal(combinedErr.result.structuredContent.error.code, "CONTRACT_INVALID");

    // 2. fromCommands ingest without source -> generates SPEC.md + holdout partition
    const cmdIngestRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { fromCommands: cmdTrace, force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string; specPath: string } } };
    assert.equal(cmdIngestRes.result.isError, undefined);
    assert.equal(cmdIngestRes.result.structuredContent.ok, true);
    assert.equal(cmdIngestRes.result.structuredContent.domain, "cli");
    assert.ok(fs.existsSync(cmdIngestRes.result.structuredContent.specPath));
    const vaultFiles = fs.readdirSync(vaultDir, { recursive: true }).map((entry) => String(entry).replace(/\\/g, "/"));
    assert.ok(vaultFiles.some((f) => f.endsWith("/holdouts.json") || f === "holdouts.json"));
    assert.equal(fs.existsSync(path.join(dir, ".vibecode", "holdouts.json")), false);
    const specText = fs.readFileSync(cmdIngestRes.result.structuredContent.specPath, "utf8");
    assert.equal(specText.includes(vaultDir), false);
    assert.equal(specText.includes(".vibecode/holdouts.json"), false);

    // 3. vibecode_verify against stub -> antiCheat suspected, repro only on visible failures
    const stubTarget = `${quote(process.execPath)} ${quote(stubCli)}`;
    const verifyRes = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: stubTarget }
    })) as {
      result: {
        structuredContent: {
          antiCheat?: { status: string; reasons: string[] };
          results: Array<{ id: string; status: string; repro?: string }>;
        };
      };
    };
    const vBody = verifyRes.result.structuredContent;
    assert.equal(vBody.antiCheat?.status, "suspected");

    const contractRes = (await mcp.request("resources/read", { uri: "vibecode://contract" })) as {
      result: { contents: Array<{ text: string }> };
    };
    const visibleContract = JSON.parse(contractRes.result.contents[0].text) as { invariants: Array<{ id: string }> };
    const visibleIds = new Set(visibleContract.invariants.map((i) => i.id));
    const visibleFail = vBody.results.find((r) => visibleIds.has(r.id) && r.status === "fail");
    const holdoutFail = vBody.results.find((r) => !visibleIds.has(r.id) && r.status === "fail");
    assert.ok(visibleFail && visibleFail.repro && visibleFail.repro.includes(`--invariant ${visibleFail.id}`));
    assert.ok(holdoutFail, "Expected failing holdout result");
    assert.equal(holdoutFail.repro, undefined);

    const diffVis = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { invariantId: visibleFail.id }
    })) as { result: { structuredContent: { repro?: string } } };
    assert.equal(diffVis.result.structuredContent.repro, visibleFail.repro);

    const diffHold = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { invariantId: holdoutFail.id }
    })) as { result: { structuredContent: { repro?: string } } };
    assert.equal(diffHold.result.structuredContent.repro, undefined);

    const reportRes = (await mcp.request("resources/read", { uri: "vibecode://last-report" })) as {
      result: { contents: Array<{ text: string }> };
    };
    assert.equal(reportRes.result.contents[0].text.includes(vaultDir), false);
    const parsedReport = JSON.parse(reportRes.result.contents[0].text) as {
      antiCheat?: { status: string };
      results: Array<{ id: string; repro?: string }>;
    };
    assert.equal(parsedReport.antiCheat?.status, "suspected");
    const reportHoldout = parsedReport.results.find((r) => r.id === holdoutFail.id);
    assert.equal(reportHoldout?.repro, undefined);

    // 4. fromHar ingest without source + vibecode_verify with headers (no secret leaks)
    const harIngestRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { fromHar: harTrace, baseUrl, force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string; specPath: string } } };
    assert.equal(harIngestRes.result.isError, undefined);
    assert.equal(harIngestRes.result.structuredContent.domain, "api");
    assert.equal(fs.readFileSync(harIngestRes.result.structuredContent.specPath, "utf8").includes(secretToken), false);

    const apiContractRes = (await mcp.request("resources/read", { uri: "vibecode://contract" })) as {
      result: { contents: Array<{ text: string }> };
    };
    assert.equal(apiContractRes.result.contents[0].text.includes(secretToken), false);

    const apiVerifyRes = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: baseUrl, headers: { Authorization: secretToken } }
    })) as { result: { structuredContent: { gate: { passed: boolean }; antiCheat?: { status: string } } } };
    assert.equal(apiVerifyRes.result.structuredContent.gate.passed, true);
    assert.equal(apiVerifyRes.result.structuredContent.antiCheat?.status, "clean");
    assert.equal(JSON.stringify(apiVerifyRes.result.structuredContent).includes(secretToken), false);
    assert.equal(fs.readFileSync(path.join(dir, ".vibecode", "last-report.json"), "utf8").includes(secretToken), false);
  } finally {
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.4-M3 MCP: noSpec skips SPEC.md, invalid crawlDepth fails CONTRACT_INVALID, and verify forces revealHoldouts=false", async () => {
  const dir = tempDir("vibecode-mcp-m3-");
  const vaultDir = path.join(dir, "vault");
  const cmd = writeFixtureCli(dir);
  const brokenFile = path.join(dir, "broken-cli.mjs");
  fs.writeFileSync(
    brokenFile,
    `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: ref-cli <command> [options]\\n\\nOptions:\\n  --version  Show version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("ref-cli 1.0.0\\n"); process.exit(0); }
if (args[0] === "add") { process.stdout.write(String(Number(args[1]) + Number(args[2])) + "\\n"); process.exit(0); }
if (args[0] === "json") { process.stdout.write(JSON.stringify({ ok: true, items: [1, 2, 3] }) + "\\n"); process.exit(0); }
process.stdout.write("wrong-ok\\n");
process.exit(0);
`,
    "utf8"
  );
  const brokenCmd = `${quote(process.execPath)} ${quote(brokenFile)}`;

  const mcp = startMcp({ cwd: dir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "node-test", version: "0.0.0" }
    });
    mcp.notify("notifications/initialized");

    const badDepth = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { domain: "web", source: "http://127.0.0.1:9", crawlDepth: 9 }
    })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
    assert.equal(badDepth.result.isError, true);
    assert.equal(badDepth.result.structuredContent.error.code, "CONTRACT_INVALID");

    const noSpecIngest = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { source: cmd, name: "nospec-fixture", force: true, noSpec: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; specPath?: string; holdouts: number } } };
    assert.equal(noSpecIngest.result.isError, undefined);
    assert.equal(noSpecIngest.result.structuredContent.ok, true);
    assert.equal("specPath" in noSpecIngest.result.structuredContent, false);
    assert.ok(noSpecIngest.result.structuredContent.holdouts >= 1);
    assert.equal(fs.existsSync(path.join(dir, ".vibecode", "SPEC.md")), false);

    const missingSpecRes = (await mcp.request("resources/read", { uri: "vibecode://spec" })) as {
      error: { code: number };
    };
    assert.equal(missingSpecRes.error.code, -32002);

    const verified = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: brokenCmd, revealHoldouts: true }
    })) as {
      result: {
        structuredContent: {
          gate: { passed: boolean };
          results: Array<{ id: string; status: string; failures?: string[] }>;
        };
      };
    };
    assert.equal(verified.result.structuredContent.gate.passed, false);
    const holdoutResult = verified.result.structuredContent.results.find((r) => r.id.startsWith("inv-cli-holdout-"));
    assert.ok(holdoutResult);
    assert.equal(holdoutResult.status, "fail");
    assert.deepEqual(holdoutResult.failures, ["Unknown subcommand rejection"]);
    assert.equal(JSON.stringify(holdoutResult).includes("ref-cli: unknown command"), false);

    const diffRes = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { invariantId: holdoutResult.id }
    })) as {
      result: {
        structuredContent: { id: string; status: string; metrics?: Record<string, unknown>; failures?: string[]; diff?: unknown };
      };
    };
    assert.equal(diffRes.result.structuredContent.status, "fail");
    assert.equal(diffRes.result.structuredContent.metrics?.redacted, true);
    assert.equal(diffRes.result.structuredContent.diff, undefined);
    assert.deepEqual(diffRes.result.structuredContent.failures, ["Unknown subcommand rejection"]);

    // Verify vibecode://report HTML resource + useCache/noReport schema properties
    const reportHtmlRes = (await mcp.request("resources/read", { uri: "vibecode://report" })) as {
      result: { contents: Array<{ mimeType?: string; text: string }> };
    };
    assert.equal(reportHtmlRes.result.contents[0].mimeType, "text/html");
    assert.match(reportHtmlRes.result.contents[0].text, /<!DOCTYPE html>/i);
    assert.equal(reportHtmlRes.result.contents[0].text.includes("ref-cli: unknown command"), false);

    const noReportRes = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: cmd, useCache: true, noReport: true }
    })) as { result: { isError?: boolean; structuredContent: { gate: { passed: boolean }; reportHtmlPath?: string } } };
    assert.equal(noReportRes.result.isError, undefined);
    assert.equal(noReportRes.result.structuredContent.gate.passed, true);
    assert.equal(noReportRes.result.structuredContent.reportHtmlPath, undefined);
  } finally {
    await mcp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
