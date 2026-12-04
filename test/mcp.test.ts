import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
            properties?: Record<string, { type?: string }>;
          };
        }>;
      };
    };

    assert.deepEqual(
      toolsRes.result.tools.map((t) => t.name).sort(),
      [
        "vibecode_diff",
        "vibecode_doctor",
        "vibecode_ingest",
        "vibecode_report",
        "vibecode_status",
        "vibecode_verify"
      ]
    );

    const reportTool = toolsRes.result.tools.find((t) => t.name === "vibecode_report");
    assert.ok(reportTool, "Expected vibecode_report in tools/list");
    assert.equal(reportTool.inputSchema.type, "object");
    assert.equal(reportTool.inputSchema.additionalProperties, false);
    const props = reportTool.inputSchema.properties ?? {};
    assert.equal(props.outPath?.type, "string");
    assert.equal(props.badgePath?.type, "string");
    assert.equal(props.markdownPath?.type, "string");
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

    // 5. Reject path traversal & outside absolute paths & NUL bytes & directory paths
    const outsideHtml = path.join(tmpDir, "escaped.html");
    for (const badArgs of [
      { outPath: "../escaped.html" },
      { badgePath: "../escaped.svg" },
      { markdownPath: "../escaped.md" },
      { outPath: outsideHtml },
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

    // 6. Generate HTML report + custom SVG badge + PR Markdown summary
    const reportRes = (await mcp.request("tools/call", {
      name: "vibecode_report",
      arguments: {
        outPath: ".vibecode/custom-report.html",
        badgePath: ".vibecode/badges/parity.svg",
        markdownPath: ".vibecode/pr-summary.md",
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

    const htmlContent = fs.readFileSync(payload.reportHtmlPath, "utf8");
    const svgContent = fs.readFileSync(payload.badgePath, "utf8");
    const mdContent = fs.readFileSync(payload.markdownPath, "utf8");

    assert.match(htmlContent, /<!DOCTYPE html>/i);
    assert.match(svgContent, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svgContent, />calc parity</);
    assert.match(svgContent, /FAIL/);
    assert.match(payload.markdownSummary, /## ❌ Vibecode Parity: FAIL — `calc-cli-mcp`/);
    assert.match(payload.markdownSummary, /### Failing & Warned Invariants/);
    assert.match(payload.markdownSummary, /### Holdout Failures/);
    assert.match(mdContent, /## ❌ Vibecode Parity: FAIL — `calc-cli-mcp`/);

    // Zero vault, holdout sentinel, or bearer secret leaks across all outputs
    for (const [name, text] of [
      ["reportHtml", htmlContent],
      ["badgeSvg", svgContent],
      ["markdownFile", mdContent],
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
          markdownSummary: string;
        };
      };
    };
    assert.equal(noReportRes.result.isError, undefined);
    assert.equal(noReportRes.result.structuredContent.ok, true);
    assert.equal(noReportRes.result.structuredContent.gate.passed, true);
    assert.equal(noReportRes.result.structuredContent.reportHtmlPath, undefined);
    assert.equal(noReportRes.result.structuredContent.markdownPath, undefined);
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
