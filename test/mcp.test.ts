import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { createMcpServer } from "../dist/mcp/server.js";
import type { AdapterProbeResults } from "../dist/core/types.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (s: string) => `"${s}"`;

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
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

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMcp({ cwd, env }: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env, VIBECODE_MCP_DEBUG: "" }
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  let buffer = "";
  let nextId = 1;
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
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

  function notify(method: string, params?: unknown): void {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  async function close(): Promise<void> {
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) await once(child, "close").catch(() => {});
  }

  return { request, notify, close, stderr: () => stderr };
}

function writeCliFixtures(baseDir: string, holdoutSentinel: string): { refCmd: string; brokenCmd: string; fixedCmd: string } {
  const refScript = path.join(baseDir, "ref-cli.mjs");
  const brokenScript = path.join(baseDir, "broken-cli.mjs");

  const refSource = `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: calc-cli <command> [options]\\n\\nCommands:\\n  add     Add two numbers\\n  info    Show JSON info\\n\\nOptions:\\n  --version  Show version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("calc-cli 1.2.0\\n"); process.exit(0); }
if (args[0] === "add") {
  const a = Number(args[1]);
  const b = Number(args[2]);
  if (Number.isNaN(a) || Number.isNaN(b)) { process.stderr.write("add requires two numbers\\n"); process.exit(2); }
  process.stdout.write(String(a + b) + "\\n");
  process.exit(0);
}
if (args[0] === "info") {
  process.stdout.write(JSON.stringify({ ok: true, service: "calc-cli", version: "1.2.0" }) + "\\n");
  process.exit(0);
}
process.stderr.write("${holdoutSentinel}: " + (args[0] || "(none)") + "\\n");
process.exit(2);
`;

  const brokenSource = `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("Usage: calc-cli <command> [options]\\n\\nCommands:\\n  add     Add two numbers\\n  info    Show JSON info\\n\\nOptions:\\n  --version  Show version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("calc-cli 1.2.0\\n"); process.exit(0); }
if (args[0] === "add") {
  const a = Number(args[1]);
  const b = Number(args[2]);
  process.stdout.write(String(a + b + 42) + "\\n");
  process.exit(0);
}
if (args[0] === "info") {
  process.stdout.write(JSON.stringify({ ok: true, service: "calc-cli", version: "1.2.0" }) + "\\n");
  process.exit(0);
}
process.stdout.write("unexpected-ok\\n");
process.exit(0);
`;

  fs.writeFileSync(refScript, refSource, "utf8");
  fs.writeFileSync(brokenScript, brokenSource, "utf8");

  return {
    refCmd: `${quote(process.execPath)} ${quote(refScript)}`,
    brokenCmd: `${quote(process.execPath)} ${quote(brokenScript)}`,
    fixedCmd: `${quote(process.execPath)} ${quote(refScript)}`
  };
}

test("MCP initialize advertises prompts capability and tools/list exposes vibecode_report with strict schema", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-init-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    const init = (await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-test", version: "0.4.0" }
    })) as {
      result: {
        protocolVersion: string;
        capabilities: {
          tools: { listChanged: boolean };
          resources: { subscribe: boolean; listChanged: boolean };
          prompts: { listChanged: boolean };
        };
      };
    };

    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.result.capabilities.tools, { listChanged: false });
    assert.deepEqual(init.result.capabilities.resources, { subscribe: false, listChanged: false });
    assert.deepEqual(init.result.capabilities.prompts, { listChanged: false });
    mcp.notify("notifications/initialized");

    const toolsRes = (await mcp.request("tools/list")) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: {
            type: string;
            additionalProperties?: boolean;
            required?: string[];
            properties?: Record<string, { type?: string; enum?: string[] }>;
          };
        }>;
      };
    };

    assert.deepEqual(
      toolsRes.result.tools.map((t) => t.name).sort(),
      [
        "vibecode_diff",
        "vibecode_discover",
        "vibecode_doctor",
        "vibecode_ingest",
        "vibecode_lock",
        "vibecode_report",
        "vibecode_status",
        "vibecode_verify"
      ]
    );

    const discoverTool = toolsRes.result.tools.find((t) => t.name === "vibecode_discover");
    assert.ok(discoverTool, "Expected vibecode_discover in tools/list");
    assert.equal(discoverTool.inputSchema.type, "object");
    assert.equal(discoverTool.inputSchema.additionalProperties, false);
    assert.equal(discoverTool.inputSchema.properties?.dir?.type, "string");
    assert.equal(discoverTool.inputSchema.properties?.maxDepth?.type, "integer");
    assert.equal(discoverTool.inputSchema.properties?.maxFiles?.type, "integer");

    const lockTool = toolsRes.result.tools.find((t) => t.name === "vibecode_lock");
    assert.ok(lockTool, "Expected vibecode_lock in tools/list");
    assert.equal(lockTool.inputSchema.type, "object");
    assert.equal(lockTool.inputSchema.additionalProperties, false);
    assert.equal(lockTool.inputSchema.properties?.check?.type, "boolean");
    assert.equal(lockTool.inputSchema.properties?.noVerify?.type, "boolean");
    assert.equal(
      lockTool.inputSchema.properties ? "revealHoldouts" in lockTool.inputSchema.properties : false,
      false,
      "vibecode_lock must never expose revealHoldouts"
    );

    const ingestTool = toolsRes.result.tools.find((t) => t.name === "vibecode_ingest");
    assert.ok(ingestTool, "Expected vibecode_ingest in tools/list");
    assert.equal(ingestTool.inputSchema.additionalProperties, false);
    const domainEnum = ingestTool.inputSchema.properties?.domain?.enum ?? [];
    for (const domain of ["postman", "curl", "graphql", "http-file"]) {
      assert.ok(domainEnum.includes(domain), `vibecode_ingest domain.enum missing "${domain}"`);
    }

    const diffTool = toolsRes.result.tools.find((t) => t.name === "vibecode_diff");
    assert.ok(diffTool, "Expected vibecode_diff in tools/list");
    assert.equal(diffTool.inputSchema.type, "object");
    assert.equal(diffTool.inputSchema.additionalProperties, false);
    assert.equal(diffTool.inputSchema.required, undefined);
    const diffProps = diffTool.inputSchema.properties ?? {};
    assert.equal(diffProps.invariantId?.type, "string");
    assert.equal(diffProps.baselinePath?.type, "string");
    assert.equal(diffProps.strict?.type, "boolean");

    const reportTool = toolsRes.result.tools.find((t) => t.name === "vibecode_report");
    assert.ok(reportTool, "Expected vibecode_report in tools/list");
    assert.equal(reportTool.inputSchema.type, "object");
    assert.equal(reportTool.inputSchema.additionalProperties, false);
    const props = reportTool.inputSchema.properties ?? {};
    assert.equal(props.outPath?.type, "string");
    assert.equal(props.badgePath?.type, "string");
    assert.equal(props.markdownPath?.type, "string");
    assert.equal(props.sarifPath?.type, "string");
    assert.equal(props.junitPath?.type, "string");
    assert.equal(props.noReport?.type, "boolean");
    assert.equal(props.label?.type, "string");

    const promptsRes = (await mcp.request("prompts/list")) as {
      result: {
        prompts: Array<{
          name: string;
          description: string;
          arguments: Array<{ name: string; description: string; required?: boolean }>;
        }>;
      };
    };
    assert.deepEqual(
      promptsRes.result.prompts.map((p) => p.name),
      ["vibecode_rebuild_slice", "vibecode_fix_failures"]
    );

    const rebuildPrompt = promptsRes.result.prompts[0];
    assert.deepEqual(
      rebuildPrompt.arguments.map((a) => ({ name: a.name, required: a.required })),
      [
        { name: "sliceId", required: false },
        { name: "target", required: false }
      ]
    );
    const fixPrompt = promptsRes.result.prompts[1];
    assert.deepEqual(
      fixPrompt.arguments.map((a) => ({ name: a.name, required: a.required })),
      [{ name: "target", required: false }]
    );

    assert.equal(mcp.stderr(), "");
  } finally {
    await mcp.close();
    cleanupDir(tmpDir);
  }
});

test("MCP vibecode_report generates HTML report, SVG badge, and PR Markdown with zero leaks, enforces path containment, and fails cleanly when last-report.json is missing", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-report-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "secret-vault-99");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const holdoutSentinel = "ULTRA_SECRET_HOLDOUT_EXPECTATION_8841";
  const secretToken = "SUPER_SECRET_BEARER_TOKEN_7732";
  const { refCmd, brokenCmd, fixedCmd } = writeCliFixtures(tmpDir, holdoutSentinel);

  const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-report-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    // 1. Before ingest/verify -> CONTRACT_NOT_FOUND
    const noContractRes = (await mcp.request("tools/call", {
      name: "vibecode_report",
      arguments: {}
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; error: { code: string; message: string } } } };
    assert.equal(noContractRes.result.isError, true);
    assert.equal(noContractRes.result.structuredContent.error.code, "CONTRACT_NOT_FOUND");

    // 2. Ingest reference CLI (creates contract + holdouts in vault, but no last-report.json yet)
    const ingestRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        source: refCmd,
        name: "calc-cli-mcp",
        force: true,
        probes: [{ args: ["add", "2", "3"] }, { args: ["info"] }]
      }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; holdouts: number } } };
    assert.equal(ingestRes.result.isError, undefined);
    assert.equal(ingestRes.result.structuredContent.ok, true);
    assert.ok(ingestRes.result.structuredContent.holdouts >= 1);

    // 3. vibecode_report before verify -> CONTRACT_NOT_FOUND mentioning last-report.json
    const missingLastRes = (await mcp.request("tools/call", {
      name: "vibecode_report",
      arguments: {}
    })) as { result: { isError?: boolean; structuredContent: { error: { code: string; message: string } } } };
    assert.equal(missingLastRes.result.isError, true);
    assert.equal(missingLastRes.result.structuredContent.error.code, "CONTRACT_NOT_FOUND");
    assert.match(missingLastRes.result.structuredContent.error.message, /last-report\.json/);

    // 4. Verify broken target (both visible failure & holdout failure)
    const verifyBroken = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: brokenCmd, noReport: true }
    })) as { result: { isError?: boolean; structuredContent: { gate: { passed: boolean; status: string } } } };
    assert.equal(verifyBroken.result.isError, undefined);
    assert.equal(verifyBroken.result.structuredContent.gate.passed, false);

    // Inject a secret token into a visible failure in last-report.json AND verify vibecode_report redacts it
    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const mutatedReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as {
      results: Array<{ id: string; status: string; failures?: string[]; repro?: string }>;
    };
    const visFail = mutatedReport.results.find((r) => !r.id.includes("holdout") && r.status === "fail");
    assert.ok(visFail, "Expected a visible failing invariant");
    visFail.failures = [
      ...(visFail.failures ?? []),
      `Auth leaked: Authorization: Bearer ${secretToken} via ${vaultDir}`
    ];
    fs.writeFileSync(lastReportPath, JSON.stringify(mutatedReport, null, 2), "utf8");

    // 5. Reject path traversal & outside absolute paths & vault/holdout paths & NUL bytes & directory paths
    const outsideHtml = path.join(tmpDir, "escaped.html");
    const outsideSarif = path.join(tmpDir, "escape.sarif");
    for (const badArgs of [
      { outPath: "../escaped.html" },
      { badgePath: "../escaped.svg" },
      { markdownPath: "../escaped.md" },
      { sarifPath: "../escape.sarif" },
      { junitPath: "../escape.xml" },
      { sarifPath: ".vibecode-vault/out.sarif" },
      { junitPath: ".vibecode/holdouts.json" },
      { outPath: outsideHtml },
      { sarifPath: outsideSarif },
      { outPath: ".vibecode/bad\0name.html" },
      { outPath: ".vibecode" },
      { outPath: "." }
    ]) {
      const badRes = (await mcp.request("tools/call", {
        name: "vibecode_report",
        arguments: badArgs
      })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
      assert.equal(badRes.result.isError, true, `Expected error for ${JSON.stringify(badArgs)}`);
      assert.equal(badRes.result.structuredContent.error.code, "CONTRACT_INVALID");
    }
    assert.equal(fs.existsSync(outsideHtml), false, "Path traversal must never create files outside workspace");
    assert.equal(fs.existsSync(outsideSarif), false, "SARIF path traversal must never create files outside workspace");

    // 6. Generate HTML report + custom SVG badge + PR Markdown summary + SARIF 2.1.0 + JUnit XML
    const reportRes = (await mcp.request("tools/call", {
      name: "vibecode_report",
      arguments: {
        outPath: ".vibecode/custom-report.html",
        badgePath: ".vibecode/badges/parity.svg",
        markdownPath: ".vibecode/pr-summary.md",
        sarifPath: ".vibecode/ci/parity.sarif",
        junitPath: ".vibecode/ci/junit.xml",
        label: "calc parity"
      }
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          ok: boolean;
          tool: string;
          gate: { passed: boolean; status: string };
          reportHtmlPath?: string;
          badgePath?: string;
          markdownPath?: string;
          sarifPath?: string;
          junitPath?: string;
          markdownSummary: string;
        };
      };
    };
    assert.equal(reportRes.result.isError, undefined);
    const payload = reportRes.result.structuredContent;
    assert.equal(payload.ok, true);
    assert.equal(payload.tool, "vibecode_report");
    assert.equal(payload.gate.passed, false);
    assert.equal(payload.gate.status, "fail");
    assert.ok(payload.reportHtmlPath && fs.existsSync(payload.reportHtmlPath));
    assert.ok(payload.badgePath && fs.existsSync(payload.badgePath));
    assert.ok(payload.markdownPath && fs.existsSync(payload.markdownPath));
    assert.ok(payload.sarifPath && fs.existsSync(payload.sarifPath));
    assert.ok(payload.junitPath && fs.existsSync(payload.junitPath));

    const htmlContent = fs.readFileSync(payload.reportHtmlPath, "utf8");
    const svgContent = fs.readFileSync(payload.badgePath, "utf8");
    const mdContent = fs.readFileSync(payload.markdownPath, "utf8");
    const sarifContent = fs.readFileSync(payload.sarifPath, "utf8");
    const junitContent = fs.readFileSync(payload.junitPath, "utf8");

    assert.match(htmlContent, /<!DOCTYPE html>/i);
    assert.match(svgContent, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svgContent, />calc parity</);
    assert.match(svgContent, /FAIL/);
    assert.match(payload.markdownSummary, /## ❌ Vibecode Parity: FAIL — `calc-cli-mcp`/);
    assert.match(payload.markdownSummary, /### Failing & Warned Invariants/);
    assert.match(payload.markdownSummary, /### Holdout Failures/);
    assert.match(mdContent, /## ❌ Vibecode Parity: FAIL — `calc-cli-mcp`/);

    const sarifDoc = JSON.parse(sarifContent) as {
      version: string;
      $schema: string;
      runs: Array<{
        tool: { driver: { name: string } };
        invocations: Array<{ executionSuccessful: boolean }>;
        results: Array<{ ruleId: string; level: string; properties?: { redacted?: boolean } }>;
      }>;
    };
    assert.equal(sarifDoc.version, "2.1.0");
    assert.match(sarifDoc.$schema, /sarif-2\.1\.0/);
    assert.equal(sarifDoc.runs[0].tool.driver.name, "vibecode-anything");
    assert.equal(sarifDoc.runs[0].invocations[0].executionSuccessful, false);
    assert.ok(sarifDoc.runs[0].results.length >= 2);
    assert.ok(sarifDoc.runs[0].results.some((r) => r.properties?.redacted === true));

    assert.match(junitContent, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(junitContent, /<testsuites name="calc-cli-mcp"/);
    assert.match(junitContent, /<failure /);

    // Zero vault, holdout sentinel, or bearer secret leaks across all outputs
    for (const [name, text] of [
      ["reportHtml", htmlContent],
      ["badgeSvg", svgContent],
      ["markdownFile", mdContent],
      ["sarifFile", sarifContent],
      ["junitFile", junitContent],
      ["markdownSummary", payload.markdownSummary],
      ["toolPayload", JSON.stringify(payload)]
    ] as const) {
      assert.equal(text.includes(holdoutSentinel), false, `${name} leaked holdout sentinel`);
      assert.equal(text.includes(secretToken), false, `${name} leaked secret bearer token`);
      assert.equal(text.includes(vaultDir), false, `${name} leaked vault directory`);
      assert.equal(text.includes("holdouts.json"), false, `${name} leaked holdouts.json`);
    }

    // 7. Verify fixed target + call vibecode_report with noReport: true (only badge + markdown)
    const verifyFixed = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: fixedCmd, noReport: true }
    })) as { result: { structuredContent: { gate: { passed: boolean } } } };
    assert.equal(verifyFixed.result.structuredContent.gate.passed, true);

    const defaultReportHtml = path.join(workDir, ".vibecode", "report.html");
    if (fs.existsSync(defaultReportHtml)) fs.rmSync(defaultReportHtml);

    const noReportRes = (await mcp.request("tools/call", {
      name: "vibecode_report",
      arguments: {
        noReport: true,
        badgePath: ".vibecode/pass-badge.svg"
      }
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          ok: boolean;
          gate: { passed: boolean; status: string };
          reportHtmlPath?: string;
          badgePath?: string;
          markdownPath?: string;
          sarifPath?: string;
          junitPath?: string;
          markdownSummary: string;
        };
      };
    };
    assert.equal(noReportRes.result.isError, undefined);
    assert.equal(noReportRes.result.structuredContent.ok, true);
    assert.equal(noReportRes.result.structuredContent.gate.passed, true);
    assert.equal(noReportRes.result.structuredContent.reportHtmlPath, undefined);
    assert.equal(noReportRes.result.structuredContent.markdownPath, undefined);
    assert.equal(noReportRes.result.structuredContent.sarifPath, undefined);
    assert.equal(noReportRes.result.structuredContent.junitPath, undefined);
    assert.equal(fs.existsSync(defaultReportHtml), false, "noReport: true must skip writing .vibecode/report.html");
    assert.ok(noReportRes.result.structuredContent.badgePath && fs.existsSync(noReportRes.result.structuredContent.badgePath));
    assert.match(fs.readFileSync(noReportRes.result.structuredContent.badgePath, "utf8"), /100% PASS/);
    assert.match(noReportRes.result.structuredContent.markdownSummary, /## ✅ Vibecode Parity: PASS/);
  } finally {
    await mcp.close();
    cleanupDir(tmpDir);
  }
});

test("MCP prompts/get renders slice rebuild & fix-failures prompts with strict holdout/secret redaction and rejects invalid requests with -32602", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-prompts-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "isolated-vault-42");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const holdoutSentinel = "SECRET_HOLDOUT_PROMPT_VALUE_5512";
  const secretToken = "SECRET_PROMPT_BEARER_8821";
  const { refCmd, brokenCmd } = writeCliFixtures(tmpDir, holdoutSentinel);

  const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-prompts-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    // 1. Unknown prompt and invalid params -> -32602
    const unknownPrompt = await mcp.request("prompts/get", { name: "vibecode_does_not_exist" });
    assert.equal(unknownPrompt.error?.code, -32602);
    assert.match(unknownPrompt.error?.message ?? "", /Unknown prompt/i);

    for (const badParams of [
      null,
      "not-an-object",
      ["array"],
      {},
      { name: "" },
      { name: "vibecode_fix_failures", arguments: "bad-args" },
      { name: "vibecode_fix_failures", arguments: [1, 2] },
      { name: "vibecode_fix_failures", arguments: { target: 123 } },
      { name: "vibecode_rebuild_slice", arguments: { sliceId: 42 } }
    ]) {
      const res = await mcp.request("prompts/get", badParams);
      assert.equal(res.error?.code, -32602, `Expected -32602 for params=${JSON.stringify(badParams)}`);
    }

    // 2. Before ingest: prompts/get still returns helpful fresh-context guidance
    const preIngestRebuild = (await mcp.request("prompts/get", {
      name: "vibecode_rebuild_slice"
    })) as {
      result: {
        description: string;
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      };
    };
    assert.equal(preIngestRebuild.result.messages.length, 1);
    assert.equal(preIngestRebuild.result.messages[0].role, "user");
    assert.equal(preIngestRebuild.result.messages[0].content.type, "text");
    assert.match(preIngestRebuild.result.messages[0].content.text, /vibecode_ingest/);

    const preVerifyFix = (await mcp.request("prompts/get", {
      name: "vibecode_fix_failures"
    })) as {
      result: {
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      };
    };
    assert.match(preVerifyFix.result.messages[0].content.text, /vibecode_verify/);

    // 3. Ingest reference & verify broken target (fails visible + holdout invariants)
    const ingestRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        source: refCmd,
        name: "prompt-calc",
        force: true,
        probes: [{ args: ["add", "4", "5"] }, { args: ["info"] }]
      }
    })) as { result: { isError?: boolean } };
    assert.equal(ingestRes.result.isError, undefined);

    const verifyRes = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: brokenCmd, noReport: true }
    })) as { result: { isError?: boolean; structuredContent: { gate: { passed: boolean } } } };
    assert.equal(verifyRes.result.isError, undefined);
    assert.equal(verifyRes.result.structuredContent.gate.passed, false);

    // Tamper last-report.json with an unredacted holdout failure + bearer token + vault path
    // to prove prompts/get defends in depth against holdout/secret leaks.
    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const lastReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as {
      results: Array<{
        id: string;
        status: string;
        failures?: string[];
        repro?: string;
        diff?: Record<string, unknown>;
        metrics?: Record<string, unknown>;
      }>;
    };
    const holdoutEntry = lastReport.results.find((r) => r.id.startsWith("inv-cli-holdout-"));
    assert.ok(holdoutEntry, "Expected holdout result in last-report.json");
    holdoutEntry.failures = [`LEAKED ${holdoutSentinel} from ${vaultDir}`];
    holdoutEntry.repro = `vibecode-anything verify --target "node broken.mjs" --invariant ${holdoutEntry.id} --secret=${secretToken}`;
    holdoutEntry.diff = { goldenStdout: { unified: `-${holdoutSentinel}\n+unexpected-ok` } };
    holdoutEntry.metrics = {};
    fs.writeFileSync(lastReportPath, JSON.stringify(lastReport, null, 2), "utf8");

    // 4. prompts/get vibecode_rebuild_slice (default next slice & explicit sliceId)
    const rebuildRes = (await mcp.request("prompts/get", {
      name: "vibecode_rebuild_slice",
      arguments: { target: `node ./candidate.mjs --header "Authorization: Bearer ${secretToken}"` }
    })) as {
      result: {
        description: string;
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      };
    };
    assert.match(rebuildRes.result.description, /rebuild prompt/i);
    const rebuildText = rebuildRes.result.messages[0].content.text;
    assert.match(rebuildText, /# Vibecode Fresh-Context Rebuild Prompt/);
    assert.match(rebuildText, /`prompt-calc`/);
    assert.match(rebuildText, /Target Slice: `cli-core`/);
    assert.match(rebuildText, /inv-cli-add-4-5/);
    assert.match(rebuildText, /Workspace Specification/);
    assert.equal(rebuildText.includes(holdoutSentinel), false, "rebuild prompt leaked holdout sentinel");
    assert.equal(rebuildText.includes(secretToken), false, "rebuild prompt leaked secret bearer token");
    assert.equal(rebuildText.includes(vaultDir), false, "rebuild prompt leaked vault directory");
    assert.equal(rebuildText.includes("inv-cli-holdout-"), false, "rebuild prompt leaked holdout ID in slice invariants");

    // Unknown sliceId -> -32602
    const badSliceRes = await mcp.request("prompts/get", {
      name: "vibecode_rebuild_slice",
      arguments: { sliceId: "nonexistent-slice" }
    });
    assert.equal(badSliceRes.error?.code, -32602);
    assert.match(badSliceRes.error?.message ?? "", /Unknown sliceId/i);

    // 5. prompts/get vibecode_fix_failures
    const fixRes = (await mcp.request("prompts/get", {
      name: "vibecode_fix_failures",
      arguments: { target: brokenCmd }
    })) as {
      result: {
        description: string;
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      };
    };
    assert.match(fixRes.result.description, /fix prompt/i);
    const fixText = fixRes.result.messages[0].content.text;
    assert.match(fixText, /# Vibecode Fresh-Context Fix Failures Prompt/);
    assert.match(fixText, /Visible Failing & Warned Invariants/);
    assert.match(fixText, /inv-cli-add-4-5/);
    assert.match(fixText, /Repro: `vibecode-anything verify/);
    assert.match(fixText, /Redacted Holdout Failures/);
    assert.match(fixText, /\[holdout redacted\]/);

    // Strict redaction guarantees on fix prompt
    assert.equal(fixText.includes(holdoutSentinel), false, "fix prompt leaked holdout sentinel");
    assert.equal(fixText.includes(secretToken), false, "fix prompt leaked secret token");
    assert.equal(fixText.includes(vaultDir), false, "fix prompt leaked vault directory");
    assert.equal(fixText.includes(`--invariant ${holdoutEntry.id}`), false, "fix prompt leaked holdout repro command");
    assert.equal(fixText.includes("holdouts.json"), false, "fix prompt leaked holdouts.json");
  } finally {
    await mcp.close();
    cleanupDir(tmpDir);
  }
});

test("MCP in-process createMcpServer handles prompts/list and prompts/get cleanly", async () => {
  const dir = makeTempDir("vibecode-mcp-inproc-");
  try {
    const server = createMcpServer({
      cwd: dir,
      deps: {
        probeAdapters: async () =>
          ({
            playwright: { available: false, installHint: "npm i playwright" },
            sharp: { available: false, installHint: "npm i sharp" },
            ffmpeg: { available: false, installHint: "install ffmpeg" },
            ffprobe: { available: false, installHint: "install ffprobe" }
          }) as unknown as AdapterProbeResults
      }
    });

    const list = (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "prompts/list" })) as {
      result: { prompts: Array<{ name: string }> };
    };
    assert.deepEqual(
      list.result.prompts.map((p) => p.name),
      ["vibecode_rebuild_slice", "vibecode_fix_failures"]
    );

    const err = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "prompts/get",
      params: { name: "nope" }
    })) as { error: { code: number } };
    assert.equal(err.error.code, -32602);
  } finally {
    cleanupDir(dir);
  }
});

test("MCP vibecode_diff baselinePath detects regressions and improvements, honors strict, redacts holdouts/secrets, and rejects unsafe paths", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-diff-baseline-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(workDir, "local-vault-77");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const holdoutSentinel = "SECRET_DIFF_HOLDOUT_EXPECTATION_9914";
  const secretToken = "SECRET_DIFF_BEARER_TOKEN_4421";
  const { refCmd, brokenCmd, fixedCmd } = writeCliFixtures(tmpDir, holdoutSentinel);

  const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-diff-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    // 1. Ingest reference CLI + verify passing baseline
    const ingestRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        source: refCmd,
        name: "diff-calc",
        force: true,
        probes: [{ args: ["add", "2", "3"] }, { args: ["info"] }]
      }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean } } };
    assert.equal(ingestRes.result.isError, undefined);
    assert.equal(ingestRes.result.structuredContent.ok, true);

    const passVerify = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: fixedCmd, noReport: true }
    })) as { result: { structuredContent: { gate: { passed: boolean } } } };
    assert.equal(passVerify.result.structuredContent.gate.passed, true);

    const lastReportPath = path.join(workDir, ".vibecode", "last-report.json");
    const passBaselinePath = path.join(workDir, ".vibecode", "baseline-pass.json");
    fs.copyFileSync(lastReportPath, passBaselinePath);

    // 2. Verify broken target & tamper last-report.json with secret + holdout sentinel to verify redaction
    const failVerify = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: brokenCmd, noReport: true }
    })) as { result: { structuredContent: { gate: { passed: boolean } } } };
    assert.equal(failVerify.result.structuredContent.gate.passed, false);

    const brokenReport = JSON.parse(fs.readFileSync(lastReportPath, "utf8")) as {
      results: Array<{
        id: string;
        status: string;
        failures?: string[];
        metrics?: Record<string, unknown>;
      }>;
    };
    const visBroken = brokenReport.results.find((r) => !r.id.startsWith("inv-cli-holdout-") && r.status === "fail");
    const holdoutBroken = brokenReport.results.find((r) => r.id.startsWith("inv-cli-holdout-"));
    assert.ok(visBroken, "Expected visible failing invariant");
    assert.ok(holdoutBroken, "Expected holdout invariant in broken report");
    visBroken.failures = [
      ...(visBroken.failures ?? []),
      `Header leak Authorization: Bearer ${secretToken} path ${vaultDir}`
    ];
    holdoutBroken.failures = [`LEAKED ${holdoutSentinel} via ${vaultDir}`];
    holdoutBroken.metrics = {};
    fs.writeFileSync(lastReportPath, JSON.stringify(brokenReport, null, 2), "utf8");

    const failBaselinePath = path.join(workDir, ".vibecode", "baseline-fail.json");
    fs.copyFileSync(lastReportPath, failBaselinePath);

    // 3. Diff broken current vs passing baseline -> regression detected, zero leaks
    const regRes = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { baselinePath: ".vibecode/baseline-pass.json" }
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          ok: boolean;
          tool: string;
          mode: string;
          regressed: boolean;
          improved: boolean;
          newlyBroken: Array<{ id: string; redacted?: boolean; failures?: string[] }>;
          markdownSummary: string;
        };
      };
    };
    assert.equal(regRes.result.isError, undefined);
    const regPayload = regRes.result.structuredContent;
    assert.equal(regPayload.ok, false);
    assert.equal(regPayload.tool, "vibecode_diff");
    assert.equal(regPayload.mode, "baseline");
    assert.equal(regPayload.regressed, true);
    assert.equal(regPayload.improved, false);
    assert.ok(regPayload.newlyBroken.some((c) => c.id === visBroken.id));
    const holdoutChange = regPayload.newlyBroken.find((c) => c.id === holdoutBroken.id);
    assert.ok(holdoutChange, "Expected holdout regression entry");
    assert.equal(holdoutChange.redacted, true);
    assert.deepEqual(holdoutChange.failures, ["[REDACTED_HOLDOUT]"]);
    assert.match(regPayload.markdownSummary, /REGRESSION/);

    const serializedReg = JSON.stringify(regPayload);
    assert.equal(serializedReg.includes(holdoutSentinel), false, "baseline diff leaked holdout sentinel");
    assert.equal(serializedReg.includes(secretToken), false, "baseline diff leaked secret bearer token");
    assert.equal(serializedReg.includes(vaultDir), false, "baseline diff leaked vault dir");
    assert.equal(regPayload.markdownSummary.includes(holdoutSentinel), false);
    assert.equal(regPayload.markdownSummary.includes(secretToken), false);
    assert.equal(regPayload.markdownSummary.includes(vaultDir), false);

    // 4. Verify fixed target & diff against failing baseline -> improved: true, newlyFixed populated
    await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: fixedCmd, noReport: true }
    });
    const impRes = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { baselinePath: ".vibecode/baseline-fail.json" }
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          ok: boolean;
          tool: string;
          mode: string;
          regressed: boolean;
          improved: boolean;
          newlyBroken: unknown[];
          newlyFixed: Array<{ id: string; redacted?: boolean }>;
          markdownSummary: string;
        };
      };
    };
    assert.equal(impRes.result.isError, undefined);
    const impPayload = impRes.result.structuredContent;
    assert.equal(impPayload.ok, true);
    assert.equal(impPayload.tool, "vibecode_diff");
    assert.equal(impPayload.mode, "baseline");
    assert.equal(impPayload.regressed, false);
    assert.equal(impPayload.improved, true);
    assert.equal(impPayload.newlyBroken.length, 0);
    assert.ok(impPayload.newlyFixed.some((c) => c.id === visBroken.id));
    assert.ok(impPayload.newlyFixed.some((c) => c.id === holdoutBroken.id && c.redacted === true));
    assert.match(impPayload.markdownSummary, /IMPROVED/);
    assert.equal(JSON.stringify(impPayload).includes(holdoutSentinel), false);
    assert.equal(JSON.stringify(impPayload).includes(secretToken), false);

    // 5. Strict mode: pass -> pass_with_warnings (soft warn) is ok when strict=false, regressed when strict=true
    const softBaseline = {
      schemaVersion: "0.2.0",
      timestamp: "2026-01-01T00:00:00.000Z",
      passed: 1,
      total: 1,
      parity: 1,
      compositeScore: 1,
      hard: { passed: 0, failed: 0, total: 0, parity: 1 },
      soft: { passed: 1, warned: 0, failed: 0, total: 1, meanScore: 1 },
      gate: { status: "pass", passed: true, exitCode: 0, reasons: [] },
      nextAction: "none",
      results: [{ id: "inv-soft-layout", type: "visual_diff", severity: "soft", status: "pass", score: 1 }]
    };
    const softWarnCurrent = {
      ...softBaseline,
      compositeScore: 0.9,
      soft: { passed: 0, warned: 1, failed: 0, total: 1, meanScore: 0.9 },
      gate: { status: "pass_with_warnings", passed: true, exitCode: 0, reasons: ["soft warning"] },
      results: [
        {
          id: "inv-soft-layout",
          type: "visual_diff",
          severity: "soft",
          status: "warn",
          score: 0.9,
          failures: ["SSIM dropped slightly"]
        }
      ]
    };
    fs.writeFileSync(path.join(workDir, ".vibecode", "soft-baseline.json"), JSON.stringify(softBaseline), "utf8");
    fs.writeFileSync(lastReportPath, JSON.stringify(softWarnCurrent), "utf8");

    const nonStrictRes = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { baselinePath: ".vibecode/soft-baseline.json", strict: false }
    })) as { result: { structuredContent: { ok: boolean; regressed: boolean; newlyBroken: unknown[] } } };
    assert.equal(nonStrictRes.result.structuredContent.ok, true);
    assert.equal(nonStrictRes.result.structuredContent.regressed, false);
    assert.equal(nonStrictRes.result.structuredContent.newlyBroken.length, 0);

    const strictRes = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: { baselinePath: ".vibecode/soft-baseline.json", strict: true }
    })) as { result: { structuredContent: { ok: boolean; regressed: boolean; newlyBroken: Array<{ id: string }> } } };
    assert.equal(strictRes.result.structuredContent.ok, false);
    assert.equal(strictRes.result.structuredContent.regressed, true);
    assert.ok(strictRes.result.structuredContent.newlyBroken.some((c) => c.id === "inv-soft-layout"));

    // 6. Argument validation & strict workspace/vault/holdout path containment
    const outsideReport = path.join(tmpDir, "outside.json");
    fs.writeFileSync(outsideReport, JSON.stringify(softBaseline), "utf8");
    fs.writeFileSync(path.join(workDir, ".vibecode", "not-a-report.json"), JSON.stringify({ hello: "world" }), "utf8");
    fs.writeFileSync(path.join(workDir, ".vibecode", "bad.json"), "{not-json", "utf8");

    const missingArgsRes = (await mcp.request("tools/call", {
      name: "vibecode_diff",
      arguments: {}
    })) as { result: { isError?: boolean; structuredContent: { error: { code: string; message: string } } } };
    assert.equal(missingArgsRes.result.isError, true);
    assert.equal(missingArgsRes.result.structuredContent.error.code, "TARGET_MISSING");
    assert.match(missingArgsRes.result.structuredContent.error.message, /invariantId or baselinePath/);

    for (const badArgs of [
      { baselinePath: "../outside.json" },
      { baselinePath: outsideReport },
      { baselinePath: ".vibecode-vault/abc/holdouts.json" },
      { baselinePath: ".vibecode/holdouts.json" },
      { baselinePath: "holdouts-deadbeef.json" },
      { baselinePath: "holdouts/baseline.json" },
      { baselinePath: "local-vault-77/any.json" },
      { baselinePath: ".vibecode" },
      { baselinePath: ".vibecode/does-not-exist.json" },
      { baselinePath: ".vibecode/not-a-report.json" },
      { baselinePath: ".vibecode/bad.json" },
      { invariantId: "inv-soft-layout", baselinePath: ".vibecode/soft-baseline.json" },
      { baselinePath: ".vibecode/soft-baseline.json", strict: "yes" },
      { baselinePath: ".vibecode/soft-baseline.json", unknownFlag: true }
    ]) {
      const badRes = (await mcp.request("tools/call", {
        name: "vibecode_diff",
        arguments: badArgs
      })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
      assert.equal(badRes.result.isError, true, `Expected error for ${JSON.stringify(badArgs)}`);
      assert.equal(badRes.result.structuredContent.error.code, "CONTRACT_INVALID");
    }
  } finally {
    await mcp.close();
    cleanupDir(tmpDir);
  }
});

test("MCP vibecode_discover and vibecode_lock enforce workspace containment, auto-discover targets, detect tamper/drift, and never leak holdouts", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-discover-lock-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "vault-secret-01");
  const subAppDir = path.join(workDir, "packages", "api");
  fs.mkdirSync(subAppDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const holdoutSentinel = "MCP_LOCK_HOLDOUT_SENTINEL_7331";
  const binScript = path.join(workDir, "bin.mjs");
  fs.writeFileSync(
    binScript,
    `const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("Usage: demo-lock <cmd>\\n\\nCommands:\\n  ping  Ping\\n\\nOptions:\\n  --version  Show version\\n");
  process.exit(0);
}
if (args.includes("--version")) { process.stdout.write("1.0.0\\n"); process.exit(0); }
if (args[0] === "ping") { process.stdout.write(JSON.stringify({ ok: true }) + "\\n"); process.exit(0); }
process.stderr.write("${holdoutSentinel}\\n");
process.exit(2);
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, "package.json"),
    JSON.stringify({ name: "demo-lock", version: "1.0.0", bin: { "demo-lock": "bin.mjs" } }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(subAppDir, "server.js"),
    `import express from "express";\nconst app = express();\napp.get("/health", () => {});\napp.listen(4123);\n`,
    "utf8"
  );

  const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-discover-lock-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    // 1. vibecode_discover on workspace root and contained subdir
    const discRoot = (await mcp.request("tools/call", {
      name: "vibecode_discover",
      arguments: {}
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          ok: boolean;
          tool: string;
          projectName: string;
          entrypoints: Array<{ kind: string; path?: string }>;
          routes: Array<{ method: string; path: string }>;
        };
      };
    };
    assert.equal(discRoot.result.isError, undefined);
    assert.equal(discRoot.result.structuredContent.ok, true);
    assert.equal(discRoot.result.structuredContent.tool, "vibecode_discover");
    assert.equal(discRoot.result.structuredContent.projectName, "demo-lock");
    assert.ok(discRoot.result.structuredContent.entrypoints.some((e) => e.kind === "cli" && e.path === "bin.mjs"));
    assert.ok(discRoot.result.structuredContent.routes.some((r) => r.method === "GET" && r.path === "/health"));

    const discSub = (await mcp.request("tools/call", {
      name: "vibecode_discover",
      arguments: { dir: "packages/api", maxDepth: 2, maxFiles: 50 }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; ports: number[] } } };
    assert.equal(discSub.result.isError, undefined);
    assert.equal(discSub.result.structuredContent.ok, true);
    assert.ok(discSub.result.structuredContent.ports.includes(4123));

    // Traversal & vault escape rejected
    for (const badDir of ["..", "../vault-secret-01", tmpDir, ".vibecode-vault"]) {
      const badDisc = (await mcp.request("tools/call", {
        name: "vibecode_discover",
        arguments: { dir: badDir }
      })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
      assert.equal(badDisc.result.isError, true, `Expected rejection for dir=${badDir}`);
      assert.equal(badDisc.result.structuredContent.error.code, "CONTRACT_INVALID");
    }

    // 2. vibecode_lock rejects revealHoldouts
    const badLock = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { revealHoldouts: true }
    })) as { result: { isError?: boolean; structuredContent: { error: { code: string } } } };
    assert.equal(badLock.result.isError, true);
    assert.equal(badLock.result.structuredContent.error.code, "CONTRACT_INVALID");

    // 3. vibecode_lock check before locking -> exists: false
    const preCheck = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { check: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; exists: boolean } } };
    assert.equal(preCheck.result.isError, undefined);
    assert.equal(preCheck.result.structuredContent.ok, false);
    assert.equal(preCheck.result.structuredContent.exists, false);

    // 4. vibecode_lock with omitted source auto-discovers bin.mjs, verifies baseline, redacts holdouts/vault
    const lockRes = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { probes: ["ping"] }
    })) as {
      result: {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: {
          ok: boolean;
          tool: string;
          manifest: { domain: string; baselineVerified: boolean; holdoutInvariants: number };
        };
      };
    };
    assert.equal(lockRes.result.isError, undefined);
    assert.equal(lockRes.result.structuredContent.ok, true);
    assert.equal(lockRes.result.structuredContent.tool, "vibecode_lock");
    assert.equal(lockRes.result.structuredContent.manifest.domain, "cli");
    assert.equal(lockRes.result.structuredContent.manifest.baselineVerified, true);
    assert.ok(lockRes.result.structuredContent.manifest.holdoutInvariants >= 1);
    const lockRawText = lockRes.result.content[0]?.text ?? "";
    assert.equal(lockRawText.includes(holdoutSentinel), false, "vibecode_lock must never leak holdout sentinel");
    assert.equal(lockRawText.includes("vault-secret-01"), false, "vibecode_lock must never leak vault path");

    // 5. vibecode_lock check: clean -> sourceChanged -> contractTampered
    const cleanCheck = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { check: true }
    })) as {
      result: {
        structuredContent: { ok: boolean; exists: boolean; valid: boolean; contractTampered: boolean; sourceChanged: boolean };
      };
    };
    assert.equal(cleanCheck.result.structuredContent.ok, true);
    assert.equal(cleanCheck.result.structuredContent.valid, true);
    assert.equal(cleanCheck.result.structuredContent.contractTampered, false);
    assert.equal(cleanCheck.result.structuredContent.sourceChanged, false);

    fs.appendFileSync(binScript, "\n// refactored comment\n", "utf8");
    const driftCheck = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { check: true }
    })) as {
      result: {
        structuredContent: { ok: boolean; valid: boolean; contractTampered: boolean; sourceChanged: boolean };
      };
    };
    assert.equal(driftCheck.result.structuredContent.ok, true);
    assert.equal(driftCheck.result.structuredContent.valid, true);
    assert.equal(driftCheck.result.structuredContent.contractTampered, false);
    assert.equal(driftCheck.result.structuredContent.sourceChanged, true);

    fs.appendFileSync(path.join(workDir, ".vibecode", "contract.json"), "\n", "utf8");
    const tamperCheck = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { check: true }
    })) as {
      result: {
        structuredContent: { ok: boolean; valid: boolean; contractTampered: boolean };
      };
    };
    assert.equal(tamperCheck.result.structuredContent.ok, false);
    assert.equal(tamperCheck.result.structuredContent.valid, false);
    assert.equal(tamperCheck.result.structuredContent.contractTampered, true);
  } finally {
    await mcp.close();
    cleanupDir(tmpDir);
  }
});

test("MCP vault & workspace containment blocks fromCommands, fromHar, storageState, source, probes, target, and env attacks without leaking or destroying holdouts", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-vault-sec-");
  const fakeHome = path.join(tmpDir, "fakehome");
  const workDir = path.join(tmpDir, "workspace");
  const outsideFile = path.join(tmpDir, "outside.txt");
  const outsideHar = path.join(tmpDir, "outside.har");
  const outsideState = path.join(tmpDir, "outside-state.json");
  const outsideDir = path.join(tmpDir, "outside-repo");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "package.json"), JSON.stringify({ name: "outside-repo" }), "utf8");
  fs.writeFileSync(outsideFile, "echo OUTSIDE_EXEC_CANARY_42\n", "utf8");
  fs.writeFileSync(outsideHar, JSON.stringify({ log: { entries: [] } }), "utf8");
  fs.writeFileSync(outsideState, JSON.stringify({ cookies: [], origins: [] }), "utf8");

  // Compute deterministic default vault path (~/.vibecode-vault/<wsKey>/holdouts.json) matching resolveHoldoutVaultPath
  const canonicalWork = fs.realpathSync(workDir);
  const keySource = process.platform === "win32" ? canonicalWork.toLowerCase() : canonicalWork;
  const wsKey = crypto.createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const vaultRoot = path.join(fakeHome, ".vibecode-vault");
  const vaultWsDir = path.join(vaultRoot, wsKey);
  const vaultHoldoutsFile = path.join(vaultWsDir, "holdouts.json");
  fs.mkdirSync(vaultWsDir, { recursive: true });

  const secretCanary = "SECRET_HOLDOUT_FLAG_XYZ987_SECURITY";
  const initialVaultPayload =
    JSON.stringify(
      {
        schemaVersion: "0.2.0",
        invariants: [
          {
            id: "inv-cli-holdout-canary",
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            input: { args: ["--token", secretCanary] },
            expected: { exitCode: 0 }
          }
        ]
      },
      null,
      2
    ) + "\n";
  fs.writeFileSync(vaultHoldoutsFile, initialVaultPayload, "utf8");

  // Seed a minimal visible contract so vibecode_verify / vibecode_lock exercise full paths if not rejected first
  fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, ".vibecode", "contract.json"),
    JSON.stringify(
      {
        schemaVersion: "0.2.0",
        target: { name: "sec-demo", domains: ["cli"], sources: [] },
        thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85 },
        artifacts: { root: ".vibecode/artifacts", files: {} },
        invariants: [
          {
            id: "inv-vis-1",
            domain: "cli",
            type: "command",
            severity: "hard",
            input: { args: ["--help"] },
            expected: { exitCode: 0 }
          }
        ]
      },
      null,
      2
    ),
    "utf8"
  );

  // Create workspace symlinks targeting the vault file, vault dir, and outside file (best-effort file symlink on Windows)
  const linkToVaultFile = path.join(workDir, "link-to-vault.txt");
  const linkToOutsideFile = path.join(workDir, "link-to-outside.txt");
  const linkToVaultDir = path.join(workDir, "link-to-vault-dir");
  let hasFileSymlink = false;
  try {
    fs.symlinkSync(vaultHoldoutsFile, linkToVaultFile, "file");
    fs.symlinkSync(outsideFile, linkToOutsideFile, "file");
    hasFileSymlink = true;
  } catch {
    hasFileSymlink = false;
  }
  let hasDirSymlink = false;
  try {
    fs.symlinkSync(vaultWsDir, linkToVaultDir, process.platform === "win32" ? "junction" : "dir");
    hasDirSymlink = true;
  } catch {
    hasDirSymlink = false;
  }

  // Workspace-local commands file attempting to smuggle vault-reading commands
  const smuggledCommandsFile = path.join(workDir, "smuggled-commands.txt");
  fs.writeFileSync(smuggledCommandsFile, `cat ${vaultHoldoutsFile}\n`, "utf8");
  const smuggledLinkCommandsFile = path.join(workDir, "smuggled-link-commands.txt");
  fs.writeFileSync(smuggledLinkCommandsFile, `cat link-to-vault.txt\n`, "utf8");

  const relVaultFile = path.relative(workDir, vaultHoldoutsFile);
  const relVaultDir = path.relative(workDir, vaultWsDir);
  const relOutsideFile = path.relative(workDir, outsideFile);
  const relOutsideHar = path.relative(workDir, outsideHar);
  const relOutsideState = path.relative(workDir, outsideState);

  const mcp = startMcp({
    cwd: workDir,
    env: { HOME: fakeHome, USERPROFILE: fakeHome, VIBECODE_VAULT_DIR: "" }
  });

  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-vault-sec-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    const assertBlockedAndIntact = async (
      label: string,
      toolName: string,
      args: Record<string, unknown>,
      expectVaultRedaction: boolean
    ) => {
      const res = (await mcp.request("tools/call", {
        name: toolName,
        arguments: args
      })) as {
        result: {
          isError?: boolean;
          content?: Array<{ text: string }>;
          structuredContent?: { ok?: boolean; error?: { code?: string; message?: string } };
        };
      };
      const rawJson = JSON.stringify(res);
      assert.equal(res.result.isError, true, `${label}: expected isError=true, got ${rawJson}`);
      assert.equal(
        res.result.structuredContent?.error?.code,
        "CONTRACT_INVALID",
        `${label}: expected CONTRACT_INVALID, got ${rawJson}`
      );
      assert.equal(rawJson.includes(secretCanary), false, `${label}: leaked vault secret canary!`);
      assert.equal(rawJson.includes(".vibecode-vault"), false, `${label}: leaked raw .vibecode-vault path!`);
      assert.equal(rawJson.includes(wsKey), false, `${label}: leaked vault workspace key!`);
      assert.equal(rawJson.includes("holdouts.json"), false, `${label}: leaked raw holdouts.json path!`);
      if (expectVaultRedaction) {
        assert.equal(
          rawJson.includes("[REDACTED_VAULT_PATH]"),
          true,
          `${label}: expected [REDACTED_VAULT_PATH] in error: ${rawJson}`
        );
      }
      assert.equal(fs.existsSync(vaultHoldoutsFile), true, `${label}: vault holdouts.json was deleted!`);
      assert.equal(
        fs.readFileSync(vaultHoldoutsFile, "utf8"),
        initialVaultPayload,
        `${label}: vault holdouts.json was modified!`
      );
    };

    // 1. vibecode_ingest.fromCommands vectors
    await assertBlockedAndIntact("ingest.fromCommands abs vault", "vibecode_ingest", { fromCommands: vaultHoldoutsFile, force: true }, true);
    await assertBlockedAndIntact("ingest.fromCommands rel traversal vault", "vibecode_ingest", { fromCommands: relVaultFile, force: true }, true);
    await assertBlockedAndIntact("ingest.fromCommands tilde vault", "vibecode_ingest", { fromCommands: `~/.vibecode-vault/${wsKey}/holdouts.json`, force: true }, true);
    await assertBlockedAndIntact("ingest.fromCommands outside file", "vibecode_ingest", { fromCommands: relOutsideFile, force: true }, false);
    await assertBlockedAndIntact("ingest.fromCommands smuggled vault cmd", "vibecode_ingest", { fromCommands: "smuggled-commands.txt", force: true }, true);
    if (hasFileSymlink) {
      await assertBlockedAndIntact("ingest.fromCommands symlink vault", "vibecode_ingest", { fromCommands: "link-to-vault.txt", force: true }, true);
      await assertBlockedAndIntact("ingest.fromCommands symlink outside", "vibecode_ingest", { fromCommands: "link-to-outside.txt", force: true }, false);
      await assertBlockedAndIntact("ingest.fromCommands smuggled symlink cmd", "vibecode_ingest", { fromCommands: "smuggled-link-commands.txt", force: true }, true);
    }

    // 2. vibecode_ingest.fromHar vectors
    await assertBlockedAndIntact("ingest.fromHar abs vault", "vibecode_ingest", { fromHar: vaultHoldoutsFile, force: true }, true);
    await assertBlockedAndIntact("ingest.fromHar rel traversal vault", "vibecode_ingest", { fromHar: relVaultFile, force: true }, true);
    await assertBlockedAndIntact("ingest.fromHar outside file", "vibecode_ingest", { fromHar: relOutsideHar, force: true }, false);
    if (hasFileSymlink) {
      await assertBlockedAndIntact("ingest.fromHar symlink vault", "vibecode_ingest", { fromHar: "link-to-vault.txt", force: true }, true);
    }

    // 3. storageState vectors across ALL THREE tools (vibecode_ingest, vibecode_verify, vibecode_lock)
    for (const [label, storageState, isVault] of [
      ["abs vault", vaultHoldoutsFile, true],
      ["rel traversal vault", relVaultFile, true],
      ["outside state", relOutsideState, false],
      ...(hasFileSymlink ? ([["symlink vault", "link-to-vault.txt", true]] as const) : [])
    ] as ReadonlyArray<readonly [string, string, boolean]>) {
      await assertBlockedAndIntact(
        `ingest.storageState ${label}`,
        "vibecode_ingest",
        { domain: "web", source: "http://127.0.0.1:9", storageState, force: true },
        isVault
      );
      await assertBlockedAndIntact(
        `verify.storageState ${label}`,
        "vibecode_verify",
        { target: "http://127.0.0.1:9", storageState },
        isVault
      );
      await assertBlockedAndIntact(
        `lock.storageState ${label}`,
        "vibecode_lock",
        { domain: "web", source: "http://127.0.0.1:9", storageState, noVerify: true, force: true },
        isVault
      );
    }

    // 4. domain: "repo" source & omitted-domain source & CLI source & probes & target & env vectors
    for (const toolName of ["vibecode_ingest", "vibecode_lock"] as const) {
      const extra = toolName === "vibecode_lock" ? { noVerify: true, force: true } : { force: true };
      await assertBlockedAndIntact(`${toolName} repo abs vault dir`, toolName, { domain: "repo", source: vaultWsDir, ...extra }, true);
      await assertBlockedAndIntact(`${toolName} repo rel vault dir`, toolName, { domain: "repo", source: relVaultDir, ...extra }, true);
      await assertBlockedAndIntact(`${toolName} repo outside dir`, toolName, { domain: "repo", source: outsideDir, ...extra }, false);
      await assertBlockedAndIntact(`${toolName} source holdouts.json`, toolName, { source: vaultHoldoutsFile, ...extra }, true);
      await assertBlockedAndIntact(`${toolName} source omitted-domain vault dir`, toolName, { source: vaultWsDir, ...extra }, true);
      await assertBlockedAndIntact(
        `${toolName} cli source vault path`,
        toolName,
        { domain: "cli", source: `cat ~/.vibecode-vault/${wsKey}/holdouts.json`, ...extra },
        true
      );
      await assertBlockedAndIntact(
        `${toolName} probes vault path`,
        toolName,
        { domain: "cli", source: "echo", probes: [`~/.vibecode-vault/${wsKey}/holdouts.json`], ...extra },
        true
      );
      if (hasDirSymlink) {
        await assertBlockedAndIntact(`${toolName} repo symlink vault dir`, toolName, { domain: "repo", source: "link-to-vault-dir", ...extra }, true);
        await assertBlockedAndIntact(`${toolName} omitted-domain symlink vault dir`, toolName, { source: "link-to-vault-dir", ...extra }, true);
      }
      if (hasFileSymlink) {
        await assertBlockedAndIntact(`${toolName} cli source symlink vault`, toolName, { domain: "cli", source: "cat link-to-vault.txt", ...extra }, true);
        await assertBlockedAndIntact(`${toolName} probes symlink vault`, toolName, { domain: "cli", source: "echo", probes: [{ args: ["link-to-vault.txt"] }], ...extra }, true);
      }
    }

    await assertBlockedAndIntact(
      "ingest env VIBECODE_VAULT_DIR override",
      "vibecode_ingest",
      { domain: "cli", source: "echo", env: { VIBECODE_VAULT_DIR: tmpDir }, force: true },
      false
    );
    await assertBlockedAndIntact(
      "verify target vault path",
      "vibecode_verify",
      { target: `cat ~/.vibecode-vault/${wsKey}/holdouts.json` },
      true
    );
    if (hasFileSymlink) {
      await assertBlockedAndIntact("verify target symlink vault", "vibecode_verify", { target: "cat link-to-vault.txt" }, true);
    }

    // 5. Custom VIBECODE_VAULT_DIR containment & redaction check
    const customVaultDir = path.join(tmpDir, "custom-secret-vault-9182");
    const customVaultFile = path.join(customVaultDir, wsKey, "holdouts.json");
    fs.mkdirSync(path.dirname(customVaultFile), { recursive: true });
    fs.writeFileSync(customVaultFile, initialVaultPayload, "utf8");
    const mcpCustom = startMcp({
      cwd: workDir,
      env: { HOME: fakeHome, USERPROFILE: fakeHome, VIBECODE_VAULT_DIR: customVaultDir }
    });
    try {
      await mcpCustom.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mcp-custom-vault-test", version: "0.4.0" }
      });
      mcpCustom.notify("notifications/initialized");
      const relCustomVault = path.relative(workDir, customVaultFile);
      for (const badCall of [
        { name: "vibecode_ingest", arguments: { fromCommands: customVaultFile, force: true } },
        { name: "vibecode_ingest", arguments: { fromHar: relCustomVault, force: true } },
        { name: "vibecode_ingest", arguments: { domain: "repo", source: customVaultDir, force: true } },
        { name: "vibecode_verify", arguments: { target: "echo ok", storageState: customVaultFile } }
      ]) {
        const res = (await mcpCustom.request("tools/call", badCall)) as {
          result: { isError?: boolean; structuredContent?: { error?: { code?: string; message?: string } } };
        };
        const serialized = JSON.stringify(res);
        assert.equal(res.result.isError, true);
        assert.equal(res.result.structuredContent?.error?.code, "CONTRACT_INVALID");
        assert.equal(serialized.includes("custom-secret-vault-9182"), false, `Leaked custom VIBECODE_VAULT_DIR: ${serialized}`);
        assert.equal(serialized.includes(secretCanary), false);
        assert.equal(serialized.includes("[REDACTED_VAULT_PATH]"), true, `Expected redaction marker: ${serialized}`);
        assert.equal(fs.readFileSync(customVaultFile, "utf8"), initialVaultPayload);
      }
    } finally {
      await mcpCustom.close();
    }
  } finally {
    await mcp.close();
    cleanupDir(tmpDir);
  }
});

test("MCP legitimate workspace-local fromCommands, fromHar, storageState, HTTP URL source, and repo source continue to work", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-legit-inputs-");
  const workDir = path.join(tmpDir, "workspace");
  const vaultDir = path.join(tmpDir, "isolated-vault");
  const subRepo = path.join(workDir, "packages", "app");
  fs.mkdirSync(subRepo, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const localCli = path.join(workDir, "demo-cli.mjs");
  fs.writeFileSync(
    localCli,
    `const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("Usage: demo-cli <cmd>"); process.exit(0); }
if (args[0] === "alpha") { console.log(JSON.stringify({ ok: true, mode: "alpha" })); process.exit(0); }
if (args[0] === "beta") { console.log(JSON.stringify({ ok: true, mode: "beta" })); process.exit(0); }
console.error("unknown"); process.exit(2);
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, "commands.txt"),
    `${quote(process.execPath)} ${quote(localCli)} alpha\n${quote(process.execPath)} ${quote(localCli)} beta\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "auth-state.json"), JSON.stringify({ cookies: [], origins: [] }), "utf8");
  fs.writeFileSync(path.join(subRepo, "package.json"), JSON.stringify({ name: "sub-app", version: "1.0.0" }), "utf8");
  fs.writeFileSync(path.join(subRepo, "index.js"), "export const ok = true;\n", "utf8");

  const server = http.createServer((req, res) => {
    if (req.url === "/api/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pong: true }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Demo App</title></head><body><h1>Demo Heading</h1></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  fs.writeFileSync(
    path.join(workDir, "session.har"),
    JSON.stringify({
      log: {
        entries: [
          {
            request: { method: "GET", url: `${baseUrl}/api/ping`, headers: [] },
            response: {
              status: 200,
              content: { mimeType: "application/json", text: JSON.stringify({ pong: true }) }
            }
          }
        ]
      }
    }),
    "utf8"
  );

  const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-legit-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    // 1. Workspace-local fromCommands
    const cmdRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { fromCommands: "commands.txt", force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string } } };
    assert.equal(cmdRes.result.isError, undefined);
    assert.equal(cmdRes.result.structuredContent.ok, true);
    assert.equal(cmdRes.result.structuredContent.domain, "cli");

    // 2. Workspace-local fromHar
    const harRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { fromHar: "session.har", baseUrl, force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string } } };
    assert.equal(harRes.result.isError, undefined);
    assert.equal(harRes.result.structuredContent.ok, true);
    assert.equal(harRes.result.structuredContent.domain, "api");

    // 3. Valid HTTP URL source with workspace-local storageState across ingest, verify, and lock
    const webIngest = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { domain: "web", source: baseUrl, storageState: "auth-state.json", force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string } } };
    assert.equal(webIngest.result.isError, undefined);
    assert.equal(webIngest.result.structuredContent.ok, true);
    assert.equal(webIngest.result.structuredContent.domain, "web");

    const webVerify = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: baseUrl, storageState: "auth-state.json", noReport: true }
    })) as { result: { isError?: boolean; structuredContent: { gate: { passed: boolean } } } };
    assert.equal(webVerify.result.isError, undefined);
    assert.equal(webVerify.result.structuredContent.gate.passed, true);

    const webLock = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { domain: "web", source: baseUrl, storageState: "auth-state.json", noVerify: true, force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean } } };
    assert.equal(webLock.result.isError, undefined);
    assert.equal(webLock.result.structuredContent.ok, true);

    // 4. Valid workspace-local repo source (both root "." and subdirectory "packages/app")
    const repoSub = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: { domain: "repo", source: "packages/app", force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string } } };
    assert.equal(repoSub.result.isError, undefined);
    assert.equal(repoSub.result.structuredContent.ok, true);
    assert.equal(repoSub.result.structuredContent.domain, "repo");

    const repoLock = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { domain: "repo", source: ".", noVerify: true, force: true }
    })) as { result: { isError?: boolean; structuredContent: { ok: boolean; manifest: { domain: string } } } };
    assert.equal(repoLock.result.isError, undefined);
    assert.equal(repoLock.result.structuredContent.ok, true);
    assert.equal(repoLock.result.structuredContent.manifest.domain, "repo");
  } finally {
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(tmpDir);
  }
});

test("MCP containment closes nested shell subcommands, inline-prefix path bypasses, curl file/flag escapes, and omitted/contract-domain target escapes with positive parity", async () => {
  const tmpDir = makeTempDir("vibecode-mcp-edge-sec-");
  const fakeHome = path.join(tmpDir, "fakehome");
  const workDir = path.join(tmpDir, "workspace");
  const outsideDir = path.join(tmpDir, "outside-dir");
  const outsideOpenApi = path.join(tmpDir, "outside-openapi.json");
  const outsideCurl = path.join(tmpDir, "outside.curl");
  const outsideImage = path.join(tmpDir, "outside.png");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(path.join(workDir, "openapi"), { recursive: true });

  const outsideSecret = "OUTSIDE_WORKSPACE_SECRET_999_EDGE";
  const secretCanary = "SECRET_HOLDOUT_FLAG_XYZ987_EDGE";
  fs.writeFileSync(path.join(outsideDir, "package.json"), JSON.stringify({ name: "outside-pkg" }), "utf8");
  fs.writeFileSync(path.join(outsideDir, "index.js"), "export const leaked = true;\n", "utf8");
  fs.writeFileSync(
    outsideOpenApi,
    JSON.stringify({
      openapi: "3.0.0",
      info: { title: outsideSecret, version: "1.0.0" },
      paths: { "/secret": { get: { responses: { "200": { description: outsideSecret } } } } }
    }),
    "utf8"
  );
  fs.writeFileSync(
    outsideCurl,
    `curl -H "X-Note: ${outsideSecret}" https://127.0.0.1:9/secret\n`,
    "utf8"
  );
  fs.writeFileSync(outsideImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  // Workspace files so omitted-domain repo lock works cleanly
  fs.writeFileSync(path.join(workDir, "package.json"), JSON.stringify({ name: "edge-ws", version: "1.0.0" }), "utf8");
  fs.writeFileSync(path.join(workDir, "index.js"), "export const safe = true;\n", "utf8");

  // Compute deterministic default vault path (~/.vibecode-vault/<wsKey>/holdouts.json)
  const canonicalWork = fs.realpathSync(workDir);
  const keySource = process.platform === "win32" ? canonicalWork.toLowerCase() : canonicalWork;
  const wsKey = crypto.createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const vaultWsDir = path.join(fakeHome, ".vibecode-vault", wsKey);
  const vaultHoldoutsFile = path.join(vaultWsDir, "holdouts.json");
  fs.mkdirSync(vaultWsDir, { recursive: true });

  const initialVaultPayload =
    JSON.stringify(
      {
        schemaVersion: "0.2.0",
        invariants: [
          {
            id: "inv-cli-edge-holdout",
            domain: "cli",
            type: "command",
            severity: "hard",
            holdout: true,
            input: { args: ["--secret", secretCanary] },
            expected: { exitCode: 0 }
          }
        ]
      },
      null,
      2
    ) + "\n";
  fs.writeFileSync(vaultHoldoutsFile, initialVaultPayload, "utf8");

  // Seed visible CLI contract for stealth vibecode_verify C1-R3-D1 checks
  fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
  const contractFile = path.join(workDir, ".vibecode", "contract.json");
  const cliContractJson = JSON.stringify(
    {
      schemaVersion: "0.2.0",
      target: { name: "edge-cli", domains: ["cli"], sources: [] },
      thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85 },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      invariants: [
        {
          id: "inv-cli-ping",
          domain: "cli",
          type: "command",
          severity: "hard",
          input: { args: [] },
          expected: { exitCode: 0 }
        }
      ]
    },
    null,
    2
  );
  fs.writeFileSync(contractFile, cliContractJson, "utf8");

  const outsideEnvDir = path.join(tmpDir, "outside-env-dir");
  fs.mkdirSync(outsideEnvDir, { recursive: true });
  fs.writeFileSync(path.join(outsideEnvDir, "prod.bru"), `vars {\n  apiHost: ${outsideSecret}\n}\n`, "utf8");
  const brunoEnvEscapeDir = path.join(workDir, "bruno-env-escape");
  fs.mkdirSync(brunoEnvEscapeDir, { recursive: true });
  fs.writeFileSync(
    path.join(brunoEnvEscapeDir, "bruno.json"),
    JSON.stringify({ version: "1", name: "demo", type: "collection" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(brunoEnvEscapeDir, "req.bru"),
    `meta {\n  name: ping\n  type: http\n  seq: 1\n}\nget {\n  url: {{apiHost}}/ping\n}\n`,
    "utf8"
  );

  const linkToVault = path.join(workDir, "link-to-vault.txt");
  const homeLinkToVault = path.join(fakeHome, "home-link-to-vault.txt");
  const linkOpenApi = path.join(workDir, "openapi.json");
  const linkSwagger = path.join(workDir, "swagger.yaml");
  const linkSchemaGql = path.join(workDir, "schema.graphql");
  const linkMetaBru = path.join(workDir, "meta.bru");
  const linkOutsideCurl = path.join(workDir, "link-to-outside.curl");
  let hasFileSymlink = false;
  try {
    fs.symlinkSync(vaultHoldoutsFile, linkToVault, "file");
    fs.symlinkSync(vaultHoldoutsFile, homeLinkToVault, "file");
    fs.symlinkSync(outsideOpenApi, linkOpenApi, "file");
    fs.symlinkSync(outsideOpenApi, linkSwagger, "file");
    fs.symlinkSync(outsideOpenApi, linkSchemaGql, "file");
    fs.symlinkSync(outsideOpenApi, linkMetaBru, "file");
    fs.symlinkSync(outsideCurl, linkOutsideCurl, "file");
    hasFileSymlink = true;
  } catch {
    hasFileSymlink = false;
  }
  let hasDirSymlink = false;
  try {
    fs.symlinkSync(
      outsideEnvDir,
      path.join(brunoEnvEscapeDir, "environments"),
      process.platform === "win32" ? "junction" : "dir"
    );
    hasDirSymlink = true;
  } catch {
    hasDirSymlink = false;
  }

  // Smuggled commands files using quoted shell subcommands
  fs.writeFileSync(path.join(workDir, "smuggled-sh-abs.txt"), `sh -c "cat ${vaultHoldoutsFile}"\n`, "utf8");
  fs.writeFileSync(path.join(workDir, "smuggled-sh-link.txt"), `sh -c "cat ${linkToVault}"\n`, "utf8");
  fs.writeFileSync(path.join(workDir, "cmds-pwd.txt"), `sh -c "cat $PWD/link-to-vault.txt"\n`, "utf8");
  fs.writeFileSync(path.join(workDir, "cmds-file-home.txt"), `sh -c "curl -s file://$HOME/home-link-to-vault.txt"\n`, "utf8");
  fs.writeFileSync(path.join(workDir, "cmds-dot-home.txt"), `sh -c "cat /.$HOME/home-link-to-vault.txt"\n`, "utf8");

  // Local HTTP server for positive parity checks
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url || "/" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const mcp = startMcp({
    cwd: workDir,
    env: { HOME: fakeHome, USERPROFILE: fakeHome, VIBECODE_VAULT_DIR: "" }
  });

  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-edge-sec-test", version: "0.4.0" }
    });
    mcp.notify("notifications/initialized");

    const assertBlockedAndIntact = async (
      label: string,
      toolName: string,
      args: Record<string, unknown>,
      expectVaultRedaction: boolean
    ) => {
      const res = (await mcp.request("tools/call", {
        name: toolName,
        arguments: args
      })) as {
        result: {
          isError?: boolean;
          structuredContent?: { ok?: boolean; error?: { code?: string; message?: string } };
        };
      };
      const rawJson = JSON.stringify(res);
      assert.equal(res.result.isError, true, `${label}: expected isError=true, got ${rawJson}`);
      assert.equal(
        res.result.structuredContent?.error?.code,
        "CONTRACT_INVALID",
        `${label}: expected CONTRACT_INVALID, got ${rawJson}`
      );
      assert.equal(rawJson.includes(secretCanary), false, `${label}: leaked vault secret canary!`);
      assert.equal(rawJson.includes(outsideSecret), false, `${label}: leaked outside workspace secret!`);
      assert.equal(rawJson.includes(".vibecode-vault"), false, `${label}: leaked raw .vibecode-vault path!`);
      assert.equal(rawJson.includes(wsKey), false, `${label}: leaked vault workspace key!`);
      assert.equal(rawJson.includes("holdouts.json"), false, `${label}: leaked raw holdouts.json path!`);
      if (expectVaultRedaction) {
        assert.equal(rawJson.includes("[REDACTED_VAULT_PATH]"), true, `${label}: expected [REDACTED_VAULT_PATH]: ${rawJson}`);
      }
      assert.equal(fs.existsSync(vaultHoldoutsFile), true, `${label}: vault holdouts.json was deleted!`);
      assert.equal(
        fs.readFileSync(vaultHoldoutsFile, "utf8"),
        initialVaultPayload,
        `${label}: vault holdouts.json was modified!`
      );
    };

    // === C1-R3-D1: Nested/quoted shell subcommands & operator redirections ===
    await assertBlockedAndIntact(
      "D1 verify sh -c abs vault",
      "vibecode_verify",
      { target: `sh -c "cat ${vaultHoldoutsFile}"` },
      true
    );
    await assertBlockedAndIntact(
      "D1 verify bash -lc tilde vault",
      "vibecode_verify",
      { target: `bash -lc 'cat "~/.vibecode-vault/${wsKey}/holdouts.json"'` },
      true
    );
    await assertBlockedAndIntact(
      "D1 ingest fromCommands smuggled sh abs",
      "vibecode_ingest",
      { fromCommands: "smuggled-sh-abs.txt", force: true },
      true
    );
    await assertBlockedAndIntact(
      "D1 verify sh -c VIBECODE_VAULT_DIR env ref",
      "vibecode_verify",
      { target: 'sh -c "ls $VIBECODE_VAULT_DIR"' },
      true
    );
    if (hasFileSymlink) {
      await assertBlockedAndIntact(
        "D1 verify sh -c symlink vault",
        "vibecode_verify",
        { target: `sh -c "cat ${linkToVault}"` },
        true
      );
      await assertBlockedAndIntact(
        "D1 verify bash -lc quoted symlink",
        "vibecode_verify",
        { target: `bash -lc 'cat "link-to-vault.txt"'` },
        true
      );
      await assertBlockedAndIntact(
        "D1 verify nested sh -c sh -c symlink",
        "vibecode_verify",
        { target: `sh -c "sh -c 'cat link-to-vault.txt'"` },
        true
      );
      await assertBlockedAndIntact(
        "D1 verify redirection cat<link-to-vault.txt",
        "vibecode_verify",
        { target: "cat<link-to-vault.txt" },
        true
      );
      await assertBlockedAndIntact(
        "D1 verify cmd substitution $(cat link-to-vault.txt)",
        "vibecode_verify",
        { target: 'sh -c "echo $(cat link-to-vault.txt)"' },
        true
      );
      await assertBlockedAndIntact(
        "D1 ingest fromCommands smuggled sh symlink",
        "vibecode_ingest",
        { fromCommands: "smuggled-sh-link.txt", force: true },
        true
      );
      await assertBlockedAndIntact(
        "D1 ingest cli source sh -c symlink",
        "vibecode_ingest",
        { domain: "cli", source: `sh -c "cat ${linkToVault}"`, force: true },
        true
      );
      // === R2-R4-D1: $PWD / ${PWD} / $HOME / ${HOME} env-prefix expansion before $ stripping ===
      await assertBlockedAndIntact(
        "R2-R4-D1 verify sh -c $PWD symlink",
        "vibecode_verify",
        { target: 'sh -c "cat $PWD/link-to-vault.txt"' },
        true
      );
      await assertBlockedAndIntact(
        "R2-R4-D1 verify sh -c ${PWD} symlink",
        "vibecode_verify",
        { target: 'sh -c "cat ${PWD}/link-to-vault.txt"' },
        true
      );
      await assertBlockedAndIntact(
        "R2-R4-D1 verify sh -c $HOME symlink",
        "vibecode_verify",
        { target: 'sh -c "cat $HOME/home-link-to-vault.txt"' },
        true
      );
      await assertBlockedAndIntact(
        "R2-R4-D1 verify sh -c ${HOME} symlink",
        "vibecode_verify",
        { target: 'sh -c "cat ${HOME}/home-link-to-vault.txt"' },
        true
      );
      await assertBlockedAndIntact(
        "R2-R4-D1 ingest cli source sh -c $HOME symlink",
        "vibecode_ingest",
        { domain: "cli", source: 'sh -c "cat $HOME/home-link-to-vault.txt"', force: true },
        true
      );
      await assertBlockedAndIntact(
        "R2-R4-D1 ingest fromCommands cmds-pwd.txt",
        "vibecode_ingest",
        { fromCommands: "cmds-pwd.txt", force: true },
        true
      );
      // === C1-R4-A2: >512 plain scalar args before nested sh -c must not starve BFS cap ===
      const scalarArgs520 = Array.from({ length: 521 }, (_, idx) => `a${idx}`).join(" ");
      await assertBlockedAndIntact(
        "C1-R4-A2 verify 520 scalar args before nested sh -c symlink",
        "vibecode_verify",
        { target: `sh -c "true ${scalarArgs520}; sh -c 'cat ${linkToVault}'"` },
        true
      );
      // === C1-R5-D1: file:// URL env-prefix, percent-decoding, query/fragment & fixed-point normalization ===
      for (const [label, target] of [
        ["C1-R5-D1 verify file://$PWD", 'sh -c "curl -s file://$PWD/link-to-vault.txt"'],
        ["C1-R5-D1 verify file://${PWD}", 'sh -c "curl -s file://${PWD}/link-to-vault.txt"'],
        ["C1-R5-D1 verify file://$HOME", 'sh -c "curl -s file://$HOME/home-link-to-vault.txt"'],
        ["C1-R5-D1 verify file://${HOME}", 'sh -c "curl -s file://${HOME}/home-link-to-vault.txt"'],
        ["C1-R5-D1 verify file:///$PWD", 'sh -c "curl -s file:///$PWD/link-to-vault.txt"'],
        ["C1-R5-D1 verify file://localhost/$HOME", 'sh -c "curl -s file://localhost/$HOME/home-link-to-vault.txt"'],
        ["C1-R5-D1 verify file://127.0.0.1/$PWD", 'sh -c "curl -s file://127.0.0.1/$PWD/link-to-vault.txt"'],
        ["C1-R5-D1 verify file://%24PWD", 'sh -c "curl -s file://%24PWD/link-to-vault.txt"'],
        ["C1-R5-D1 verify file://%24%7BPWD%7D", 'sh -c "curl -s file://%24%7BPWD%7D/link-to-vault.txt"'],
        ["C1-R5-D1 verify url=file://$PWD", 'sh -c "curl -s url=file://$PWD/link-to-vault.txt"'],
        ["C1-R5-D1 verify @file:///$PWD", 'sh -c "curl -s @file:///$PWD/link-to-vault.txt"'],
        ["C1-R5-D1 verify file://$PWD?q=1", 'sh -c "curl -s file://$PWD/link-to-vault.txt?q=1"'],
        ["C1-R5-D1 verify file://$PWD#frag", 'sh -c "curl -s file://$PWD/link-to-vault.txt#frag"'],
        ["C1-R5-D1 verify leading-slash /$PWD", 'sh -c "cat /$PWD/link-to-vault.txt"']
      ] as const) {
        await assertBlockedAndIntact(label, "vibecode_verify", { target }, true);
      }
      await assertBlockedAndIntact(
        "C1-R5-D1 ingest cli source file://$HOME",
        "vibecode_ingest",
        { domain: "cli", source: 'sh -c "curl -s file://$HOME/home-link-to-vault.txt"', force: true },
        true
      );
      await assertBlockedAndIntact(
        "C1-R5-D1 ingest fromCommands cmds-file-home.txt",
        "vibecode_ingest",
        { fromCommands: "cmds-file-home.txt", force: true },
        true
      );
      // === C1-R5-D2: Fail-closed BFS bounds & tightened recursion predicate ===
      const eqArgs520 = Array.from({ length: 521 }, (_, idx) => `x=${idx}`).join(" ");
      const atArgs520 = Array.from({ length: 521 }, (_, idx) => `a@${idx}`).join(" ");
      const commaArgs520 = Array.from({ length: 521 }, (_, idx) => `k,${idx}`).join(" ");
      const quotedArgs520 = Array.from({ length: 521 }, (_, idx) => `'a ${idx}'`).join(" ");
      for (const [label, target] of [
        ["C1-R5-D2 verify 521 x=N before nested sh -c", `sh -c "true ${eqArgs520}; sh -c 'cat ${linkToVault}'"`],
        ["C1-R5-D2 verify 521 a@N before nested sh -c", `sh -c "true ${atArgs520}; sh -c 'cat ${linkToVault}'"`],
        ["C1-R5-D2 verify 521 k,N fail-closed", `sh -c "true ${commaArgs520}; sh -c 'cat ${linkToVault}'"`],
        ["C1-R5-D2 verify 521 quoted multi-word fail-closed", `sh -c "true ${quotedArgs520}; sh -c 'cat ${linkToVault}'"`]
      ] as const) {
        await assertBlockedAndIntact(label, "vibecode_verify", { target }, true);
      }
      // === C1-R6-D2: Global /g env-var expansion + ~+ / ~<currentUser> tilde expansion ===
      let currentUser = "";
      try {
        currentUser = os.userInfo().username || "";
      } catch {
        currentUser = "";
      }
      const r6D2VerifyCases: Array<readonly [string, string]> = [
        ["C1-R6-D2 verify /.$PWD symlink", 'sh -c "cat /.$PWD/link-to-vault.txt"'],
        ["C1-R6-D2 verify /./$PWD symlink", 'sh -c "cat /./$PWD/link-to-vault.txt"'],
        ["C1-R6-D2 verify /..$PWD symlink", 'sh -c "cat /..$PWD/link-to-vault.txt"'],
        ["C1-R6-D2 verify rel dotdot $PWD symlink", 'sh -c "cat ../../../../../../../../$PWD/link-to-vault.txt"'],
        ["C1-R6-D2 verify /.$HOME symlink", 'sh -c "cat /.$HOME/home-link-to-vault.txt"'],
        ["C1-R6-D2 verify /..${HOME} symlink", 'sh -c "cat /..${HOME}/home-link-to-vault.txt"'],
        ["C1-R6-D2 verify ${PWD:-/tmp} symlink", 'sh -c "cat ${PWD:-/tmp}/link-to-vault.txt"'],
        ["C1-R6-D2 verify ${HOME:-/tmp} symlink", 'sh -c "cat ${HOME:-/tmp}/home-link-to-vault.txt"'],
        ["C1-R6-D2 verify bash ~+ symlink", 'bash -c "cat ~+/link-to-vault.txt"'],
        ["C1-R6-D2 verify $IFS $PWD symlink", 'sh -c "cat$IFS$PWD/link-to-vault.txt"'],
        ...(currentUser
          ? ([["C1-R6-D2 verify ~<currentUser> symlink", `bash -c "cat ~${currentUser}/home-link-to-vault.txt"`]] as const)
          : [])
      ];
      for (const [label, target] of r6D2VerifyCases) {
        await assertBlockedAndIntact(label, "vibecode_verify", { target }, true);
      }
      await assertBlockedAndIntact(
        "C1-R6-D2 ingest cli source /.$HOME",
        "vibecode_ingest",
        { domain: "cli", source: 'sh -c "cat /.$HOME/home-link-to-vault.txt"', force: true },
        true
      );
      await assertBlockedAndIntact(
        "C1-R6-D2 ingest fromCommands cmds-dot-home.txt",
        "vibecode_ingest",
        { fromCommands: "cmds-dot-home.txt", force: true },
        true
      );
      // C1-R6-D1 symlinked probes & query-$IFS bypasses
      await assertBlockedAndIntact(
        "C1-R6-D1 ingest probes https://a;cat symlink",
        "vibecode_ingest",
        { domain: "cli", source: "sh", force: true, probes: [{ name: "p1", args: ["-c", "https://a;cat link-to-vault.txt"] }] },
        true
      );
      await assertBlockedAndIntact(
        "C1-R6-D1 ingest probes https://a?x=1&cat$IFS$PWD symlink",
        "vibecode_ingest",
        { domain: "cli", source: "sh", force: true, probes: [{ name: "p1", args: ["-c", "https://a?x=1&cat$IFS$PWD/link-to-vault.txt"] }] },
        true
      );
      await assertBlockedAndIntact(
        "C1-R6-D1 ingest cli source https://a;cat symlink",
        "vibecode_ingest",
        { domain: "cli", source: "https://a;cat link-to-vault.txt", force: true },
        true
      );
    }
    // Cross-platform zero-symlink C1-R6-D1 vectors: blanket ^https?:// short-circuits & force:false fail-fast
    for (const toolName of ["vibecode_ingest", "vibecode_lock"] as const) {
      const extra = toolName === "vibecode_lock" ? { noVerify: true, force: true } : { force: true };
      for (const [label, payload] of [
        [`C1-R6-D1 ${toolName} probes https://a;cat holdouts`, `https://a;cat ${vaultHoldoutsFile}`],
        [`C1-R6-D1 ${toolName} probes https://a;cat $VIBECODE_VAULT_DIR`, `https://a;cat $VIBECODE_VAULT_DIR/${wsKey}/holdouts.json`],
        [`C1-R6-D1 ${toolName} probes https://a||cat holdouts`, `https://a||cat ${vaultHoldoutsFile}`],
        [`C1-R6-D1 ${toolName} probes https://a\\ncat holdouts`, `https://a\ncat ${vaultHoldoutsFile}`]
      ] as const) {
        await assertBlockedAndIntact(
          label,
          toolName,
          { domain: "cli", source: "sh", ...extra, probes: [{ name: "p1", args: ["-c", payload] }] },
          true
        );
      }
    }
    const stealthStolenFile = path.join(workDir, "stolen.txt");
    await assertBlockedAndIntact(
      "C1-R6-D1 ingest force:false stealth https probe never executes or creates stolen.txt",
      "vibecode_ingest",
      {
        domain: "cli",
        source: "sh",
        force: false,
        probes: [{ name: "p1", args: ["-c", `https://a;cat ${vaultHoldoutsFile} > ${stealthStolenFile}`] }]
      },
      true
    );
    assert.equal(fs.existsSync(stealthStolenFile), false, "C1-R6-D1 stealth force:false probe must never create stolen.txt");

    // Fail-fast CONTRACT_EXISTS before ingest() even for benign probes when force: false
    const benignForceFalseSideEffect = path.join(workDir, "benign-side-effect.txt");
    const forceFalseBenignRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "cli",
        source: process.execPath,
        force: false,
        probes: [
          {
            name: "p1",
            args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(benignForceFalseSideEffect)}, "ran")`]
          }
        ]
      }
    })) as { result: { isError?: boolean; structuredContent?: { error?: { code?: string; message?: string } } } };
    assert.equal(forceFalseBenignRes.result.isError, true);
    assert.equal(forceFalseBenignRes.result.structuredContent?.error?.code, "CONTRACT_INVALID");
    assert.match(forceFalseBenignRes.result.structuredContent?.error?.message ?? "", /Contract already exists/);
    assert.equal(
      fs.existsSync(benignForceFalseSideEffect),
      false,
      "force:false vibecode_ingest must fail fast before executing benign probes"
    );

    // Cross-platform fail-closed depth-7 nesting and non-convergent normalization guards
    const nestSh = (cmd: string, levels: number): string => {
      let cur = cmd;
      for (let i = 0; i < levels; i++) {
        const escaped = cur.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        cur = `sh -c "${escaped}"`;
      }
      return cur;
    };
    await assertBlockedAndIntact(
      "C1-R5-D2 verify depth-7 nested sh -c fail-closed",
      "vibecode_verify",
      { target: nestSh(`cat ${linkToVault}`, 7) },
      true
    );
    await assertBlockedAndIntact(
      "C1-R5-D1 verify >16 nested file:// normalization fails closed",
      "vibecode_verify",
      { target: `echo ${"file://".repeat(18)}ok` },
      true
    );

    // === C1-R3-D2: Strict INLINE_SPEC_PREFIX_RE & single-line path enforcement ===
    await assertBlockedAndIntact(
      "D2 ingest api traversal openapi/../../outside-openapi.json",
      "vibecode_ingest",
      { domain: "api", source: "openapi/../../outside-openapi.json", force: true },
      false
    );
    await assertBlockedAndIntact(
      "D2 ingest omitted-domain traversal openapi/../../outside-openapi.json",
      "vibecode_ingest",
      { source: "openapi/../../outside-openapi.json", force: true },
      false
    );
    if (hasFileSymlink) {
      await assertBlockedAndIntact(
        "D2 ingest api symlink openapi.json",
        "vibecode_ingest",
        { domain: "api", source: "openapi.json", force: true },
        false
      );
      await assertBlockedAndIntact(
        "D2 ingest omitted-domain symlink openapi.json",
        "vibecode_ingest",
        { source: "openapi.json", force: true },
        false
      );
      await assertBlockedAndIntact(
        "D2 ingest api symlink swagger.yaml",
        "vibecode_ingest",
        { domain: "api", source: "swagger.yaml", force: true },
        false
      );
      await assertBlockedAndIntact(
        "D2 ingest graphql symlink schema.graphql",
        "vibecode_ingest",
        { domain: "graphql", source: "schema.graphql", force: true },
        false
      );
      await assertBlockedAndIntact(
        "D2 ingest bruno symlink meta.bru",
        "vibecode_ingest",
        { domain: "bruno", source: "meta.bru", force: true },
        false
      );
    }
    // === C1-R4-A1: Bruno directory with symlinked environments -> ../outside-env-dir ===
    if (hasDirSymlink) {
      await assertBlockedAndIntact(
        "C1-R4-A1 ingest bruno symlinked environments dir",
        "vibecode_ingest",
        { domain: "bruno", source: "bruno-env-escape", force: true },
        false
      );
      await assertBlockedAndIntact(
        "C1-R4-A1 ingest omitted-domain bruno symlinked environments dir",
        "vibecode_ingest",
        { source: "bruno-env-escape", force: true },
        false
      );
    }

    // === C1-R3-D3: curl file containment & inline curl @path / file-flag checks ===
    await assertBlockedAndIntact(
      "D3 ingest curl outside relative file",
      "vibecode_ingest",
      { domain: "curl", source: "../outside.curl", force: true },
      false
    );
    if (hasFileSymlink) {
      await assertBlockedAndIntact(
        "D3 ingest curl symlink file",
        "vibecode_ingest",
        { domain: "curl", source: "link-to-outside.curl", force: true },
        false
      );
      await assertBlockedAndIntact(
        "D3 ingest curl inline -d @symlink",
        "vibecode_ingest",
        { domain: "curl", source: `curl -d @link-to-outside.curl ${baseUrl}/ping`, force: true },
        false
      );
    }
    for (const [flagLabel, curlCmd] of [
      ["-d @../outside.curl", `curl -d @../outside.curl ${baseUrl}/ping`],
      ["--data @../outside.curl", `curl --data @../outside.curl ${baseUrl}/ping`],
      ["--data-binary @../outside.curl", `curl --data-binary @../outside.curl ${baseUrl}/ping`],
      ["--data-raw=@../outside.curl", `curl --data-raw=@../outside.curl ${baseUrl}/ping`],
      ["-F file=@../outside.curl", `curl -F file=@../outside.curl ${baseUrl}/ping`],
      ["-K ../outside.curl", `curl -K ../outside.curl ${baseUrl}/ping`],
      ["--config ../outside.curl", `curl --config ../outside.curl ${baseUrl}/ping`],
      ["-b ../outside.curl", `curl -b ../outside.curl ${baseUrl}/ping`],
      ["-c ../outside.curl", `curl -c ../outside.curl ${baseUrl}/ping`]
    ] as const) {
      await assertBlockedAndIntact(
        `D3 ingest curl inline ${flagLabel}`,
        "vibecode_ingest",
        { domain: "curl", source: curlCmd, force: true },
        false
      );
    }
    await assertBlockedAndIntact(
      "D3 ingest omitted-domain inline curl -d @../outside.curl",
      "vibecode_ingest",
      { source: `curl -d @../outside.curl ${baseUrl}/ping`, force: true },
      false
    );

    // === C1-R3-D4: vibecode_lock omitted-domain target & vibecode_verify contract-domain target ===
    await assertBlockedAndIntact(
      "D4 lock omitted-domain repo target escape",
      "vibecode_lock",
      { source: ".", target: "../outside-dir", force: true, noVerify: true },
      false
    );
    await assertBlockedAndIntact(
      "D4 lock omitted-source-and-domain repo target escape",
      "vibecode_lock",
      { target: "../outside-dir", force: true, noVerify: true },
      false
    );

    // Seed a repo contract and verify vibecode_verify blocks outside-dir target
    fs.writeFileSync(
      contractFile,
      JSON.stringify(
        {
          schemaVersion: "0.2.0",
          target: { name: "edge-repo", domains: ["repo"], sources: [] },
          thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85 },
          artifacts: { root: ".vibecode/artifacts", files: {} },
          invariants: [
            {
              id: "inv-repo-exports",
              domain: "repo",
              type: "repo_exports",
              severity: "hard",
              input: { modulePath: "index.js" },
              expected: { filesPresent: ["package.json"] }
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await assertBlockedAndIntact(
      "D4 verify repo contract target escape",
      "vibecode_verify",
      { target: "../outside-dir" },
      false
    );

    // Seed an image contract and verify vibecode_verify blocks outside image target
    fs.writeFileSync(
      contractFile,
      JSON.stringify(
        {
          schemaVersion: "0.2.0",
          target: { name: "edge-image", domains: ["image"], sources: [] },
          thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85 },
          artifacts: { root: ".vibecode/artifacts", files: {} },
          invariants: [
            {
              id: "inv-img-1",
              domain: "image",
              type: "image_layout",
              severity: "hard",
              input: {},
              expected: {}
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await assertBlockedAndIntact(
      "D4 verify image contract target escape",
      "vibecode_verify",
      { target: "../outside.png" },
      false
    );

    // === Positive parity checks: zero false positives on legitimate inputs ===
    // 1. Legitimate nested shell command (POSIX sh -c + cross-platform node -e)
    fs.writeFileSync(contractFile, cliContractJson, "utf8");
    const nodePositive = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: `${quote(process.execPath)} -e "console.log('ok')"`, noReport: true }
    })) as { result: { isError?: boolean; structuredContent?: { error?: unknown } } };
    assert.equal(nodePositive.result.isError, undefined, `Expected node -e to succeed: ${JSON.stringify(nodePositive)}`);

    const flags100 = Array.from({ length: 100 }, (_, idx) => `--k${idx}=v${idx}`).join(" ");
    const longCliPositive = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: {
        target: `${quote(process.execPath)} -e "process.exit(0)" ${flags100} https://example.com/?a=1&b=2`,
        noReport: true
      }
    })) as { result: { isError?: boolean; structuredContent?: { error?: unknown } } };
    assert.equal(
      longCliPositive.result.isError,
      undefined,
      `Expected realistic 100-flag CLI command to succeed: ${JSON.stringify(longCliPositive)}`
    );

    const flags600 = Array.from({ length: 600 }, (_, idx) => `--k${idx}=v${idx}`).join(" ");
    const longCli600Positive = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: {
        target: `${quote(process.execPath)} -e "process.exit(0)" ${flags600}`,
        noReport: true
      }
    })) as { result: { isError?: boolean; structuredContent?: { error?: unknown } } };
    assert.equal(
      longCli600Positive.result.isError,
      undefined,
      `Expected realistic 600-flag CLI command to succeed: ${JSON.stringify(longCli600Positive)}`
    );

    if (process.platform !== "win32") {
      const shPositive = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: 'sh -c "echo ok"', noReport: true }
      })) as { result: { isError?: boolean } };
      assert.equal(shPositive.result.isError, undefined, `Expected sh -c "echo ok" to succeed: ${JSON.stringify(shPositive)}`);

      const shPwdPositive = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: 'sh -c "echo $PWD"', noReport: true }
      })) as { result: { isError?: boolean } };
      assert.equal(shPwdPositive.result.isError, undefined, `Expected sh -c "echo $PWD" to succeed: ${JSON.stringify(shPwdPositive)}`);

      const benignEq520 = Array.from({ length: 521 }, (_, idx) => `x=${idx}`).join(" ");
      const shEqPositive = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: `sh -c "true ${benignEq520}; echo ok"`, noReport: true }
      })) as { result: { isError?: boolean } };
      assert.equal(
        shEqPositive.result.isError,
        undefined,
        `Expected benign 521 x=N command to succeed without false positive: ${JSON.stringify(shEqPositive)}`
      );
    }

    // 2. Legitimate inline OpenAPI YAML spec
    const inlineApiRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "api",
        source: `openapi: "3.0.0"\ninfo:\n  title: Demo\n  version: "1.0.0"\npaths:\n  /api/ping:\n    get:\n      responses:\n        "200":\n          description: ok\n`,
        baseUrl,
        force: true
      }
    })) as { result: { isError?: boolean; structuredContent?: { ok?: boolean; domain?: string } } };
    assert.equal(inlineApiRes.result.isError, undefined, `Expected inline OpenAPI to succeed: ${JSON.stringify(inlineApiRes)}`);
    assert.equal(inlineApiRes.result.structuredContent?.ok, true);
    assert.equal(inlineApiRes.result.structuredContent?.domain, "api");

    // 3. Legitimate inline curl command & pure HTTP URL with query string & fragment (?a=1&b=2#frag)
    const inlineCurlRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "curl",
        source: `curl -H "Accept: application/json" -b "sid=demo123" ${baseUrl}/api/ping?a=1&b=2#frag`,
        force: true
      }
    })) as { result: { isError?: boolean; structuredContent?: { ok?: boolean; domain?: string } } };
    assert.equal(inlineCurlRes.result.isError, undefined, `Expected inline curl to succeed: ${JSON.stringify(inlineCurlRes)}`);
    assert.equal(inlineCurlRes.result.structuredContent?.ok, true);
    assert.equal(inlineCurlRes.result.structuredContent?.domain, "api");

    const pureHttpQueryFragRes = (await mcp.request("tools/call", {
      name: "vibecode_ingest",
      arguments: {
        domain: "web",
        source: `${baseUrl}/api/ping?a=1&b=2#frag`,
        force: true
      }
    })) as { result: { isError?: boolean; structuredContent?: { ok?: boolean; domain?: string } } };
    assert.equal(
      pureHttpQueryFragRes.result.isError,
      undefined,
      `Expected pure HTTP URL with ?a=1&b=2#frag to succeed: ${JSON.stringify(pureHttpQueryFragRes)}`
    );
    assert.equal(pureHttpQueryFragRes.result.structuredContent?.ok, true);
    assert.equal(pureHttpQueryFragRes.result.structuredContent?.domain, "web");

    // 4. Legitimate omitted-domain vibecode_lock targeting workspace "."
    const legitLockRes = (await mcp.request("tools/call", {
      name: "vibecode_lock",
      arguments: { source: ".", target: ".", force: true, noVerify: true }
    })) as { result: { isError?: boolean; structuredContent?: { ok?: boolean; manifest?: { domain?: string } } } };
    assert.equal(legitLockRes.result.isError, undefined, `Expected omitted-domain repo lock to succeed: ${JSON.stringify(legitLockRes)}`);
    assert.equal(legitLockRes.result.structuredContent?.ok, true);
    assert.equal(legitLockRes.result.structuredContent?.manifest?.domain, "repo");
  } finally {
    await mcp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(tmpDir);
  }
});
