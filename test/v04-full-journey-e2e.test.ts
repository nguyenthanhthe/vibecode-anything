import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { encodePng } from "../dist/core/png.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (s: string) => `"${s}"`;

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

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

function makeIsolatedEnv(baseDir: string): Record<string, string | undefined> {
  const fakeHome = path.join(baseDir, "home");
  const vaultDir = path.join(baseDir, "vault");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VIBECODE_VAULT_DIR: vaultDir
  };
  delete env.VIBECODE_ANTIGRAVITY_DIR;
  return env;
}

function runCliAsync(
  args: string[],
  { cwd, env }: { cwd: string; env?: Record<string, string | undefined> }
): Promise<CliResult> {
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
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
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
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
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

function createPngBuffer(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => [number, number, number, number]
): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelAt(x, y);
      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = a;
    }
  }
  return encodePng({ width, height, data });
}

test("Journey 1: 7-client ecosystem onboarding via setup --clients all --scope project + doctor", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-v04-j1-"));
  const projectDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(projectDir, { recursive: true });
  const env = makeIsolatedEnv(tmpDir);
  const fakeHome = env.HOME!;

  try {
    const setupRes = await runCliAsync(["setup", "--clients", "all", "--scope", "project"], {
      cwd: projectDir,
      env
    });
    assert.equal(setupRes.status, 0, setupRes.stdout + setupRes.stderr);

    const setupJson = JSON.parse(setupRes.stdout) as {
      ok: boolean;
      scope: string;
      clients: string[];
      warnings: unknown[];
      changes: Array<{ client: string; kind: "mcp" | "skill"; path: string; action: string }>;
    };

    const expectedClients = [
      "claude-code",
      "cursor",
      "antigravity",
      "codex",
      "opencode",
      "windsurf",
      "cline"
    ];

    assert.equal(setupJson.ok, true);
    assert.equal(setupJson.scope, "project");
    assert.deepEqual([...setupJson.clients].sort(), [...expectedClients].sort());
    assert.equal(setupJson.warnings.length, 0);

    for (const client of expectedClients) {
      const mcpChange = setupJson.changes.find((c) => c.client === client && c.kind === "mcp");
      const skillChange = setupJson.changes.find((c) => c.client === client && c.kind === "skill");
      assert.ok(mcpChange, `Expected MCP config change for ${client}`);
      assert.ok(skillChange, `Expected SKILL.md change for ${client}`);
      assert.equal(mcpChange.action, "create", `Expected create action for ${client} MCP config`);
      assert.equal(skillChange.action, "create", `Expected create action for ${client} SKILL.md`);
      assert.ok(fs.existsSync(mcpChange.path), `Missing MCP config on disk for ${client}: ${mcpChange.path}`);
      assert.ok(fs.existsSync(skillChange.path), `Missing SKILL.md on disk for ${client}: ${skillChange.path}`);

      const parsed = JSON.parse(fs.readFileSync(mcpChange.path, "utf8")) as Record<string, unknown>;
      if (client === "opencode") {
        const mcpMap = parsed.mcp as Record<string, unknown> | undefined;
        assert.ok(mcpMap && mcpMap["vibecode-anything"], "opencode.json should register mcp.vibecode-anything");
      } else {
        const servers = parsed.mcpServers as Record<string, unknown> | undefined;
        assert.ok(servers && servers["vibecode-anything"], `${client} config should register mcpServers.vibecode-anything`);
      }

      if (client === "antigravity") {
        assert.ok(
          path.resolve(mcpChange.path).startsWith(path.resolve(fakeHome)),
          "antigravity mcp_config.json must stay inside isolated fake HOME"
        );
      }
    }

    const doctorRes = await runCliAsync(["doctor", "--scope", "project"], {
      cwd: projectDir,
      env
    });
    assert.equal(doctorRes.status, 0, doctorRes.stdout + doctorRes.stderr);

    const doctorJson = JSON.parse(doctorRes.stdout) as {
      ok: boolean;
      command: string;
      scope: string;
      summary: { requiredFailed: number; total: number };
      checks: Array<{ id: string; status: string }>;
    };
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.command, "doctor");
    assert.equal(doctorJson.scope, "project");
    assert.equal(doctorJson.summary.requiredFailed, 0);
    const mcpCheck = doctorJson.checks.find((c) => c.id === "mcp");
    assert.ok(mcpCheck, "doctor report should include mcp check");
    assert.equal(mcpCheck.status, "ok");
  } finally {
    cleanupDir(tmpDir);
  }
});

test("Journey 2: direct HAR auto-ingest + secret redaction + live verify --pretty", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-v04-j2-"));
  const workDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const env = makeIsolatedEnv(tmpDir);

  const bearerSecret = "TOP_SECRET_BEARER";
  const querySecret = "QUERY_SECRET_TOKEN";
  const seenAuthHeaders: string[] = [];

  const server = http.createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth) seenAuthHeaders.push(auth);
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", version: "0.4.0" }));
      return;
    }
    if (reqUrl.pathname === "/v1/items") {
      if (auth !== `Bearer ${bearerSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, items: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }] }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const harFile = path.join(tmpDir, "session.har");
    fs.writeFileSync(
      harFile,
      JSON.stringify(
        {
          log: {
            version: "1.2",
            entries: [
              {
                request: {
                  method: "GET",
                  url: `${baseUrl}/v1/health`,
                  headers: [{ name: "Accept", value: "application/json" }]
                },
                response: {
                  status: 200,
                  content: {
                    mimeType: "application/json",
                    text: JSON.stringify({ status: "healthy", version: "0.4.0" })
                  }
                }
              },
              {
                request: {
                  method: "GET",
                  url: `${baseUrl}/v1/items?access_token=${querySecret}`,
                  headers: [
                    { name: "Authorization", value: `Bearer ${bearerSecret}` },
                    { name: "Accept", value: "application/json" }
                  ]
                },
                response: {
                  status: 200,
                  content: {
                    mimeType: "application/json",
                    text: JSON.stringify({ ok: true, items: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }] })
                  }
                }
              }
            ]
          }
        },
        null,
        2
      ),
      "utf8"
    );

    // Direct auto-route through HAR ingestor WITHOUT --from-har
    const ingestRes = await runCliAsync(["ingest", "--source", harFile, "--force"], {
      cwd: workDir,
      env
    });
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);
    const ingestJson = JSON.parse(ingestRes.stdout) as { ok: boolean; domain: string };
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.domain, "api");

    const contractRaw = fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8");
    const specRaw = fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8");
    for (const [label, content] of [
      ["contract.json", contractRaw],
      ["SPEC.md", specRaw]
    ] as const) {
      assert.equal(content.includes(bearerSecret), false, `${label} leaked bearer secret`);
      assert.equal(content.includes(querySecret), false, `${label} leaked query token`);
    }

    // Live verify against loopback HTTP server with --pretty
    const verifyRes = await runCliAsync(
      ["verify", "--target", baseUrl, "--header", `Authorization: Bearer ${bearerSecret}`, "--pretty"],
      { cwd: workDir, env }
    );
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    assert.match(verifyRes.stdout, /\[PASS\]/);
    assert.match(verifyRes.stdout, /\[#{1,10}\.{0,9}\]/);
    assert.ok(seenAuthHeaders.includes(`Bearer ${bearerSecret}`), "server should have received auth header");
    assert.equal(verifyRes.stdout.includes(bearerSecret), false, "verify --pretty leaked bearer secret");
    assert.equal(verifyRes.stdout.includes(querySecret), false, "verify --pretty leaked query token");

    const lastReportRaw = fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8");
    const reportHtmlRaw = fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8");
    for (const [label, content] of [
      ["last-report.json", lastReportRaw],
      ["report.html", reportHtmlRaw]
    ] as const) {
      assert.equal(content.includes(bearerSecret), false, `${label} leaked bearer secret`);
      assert.equal(content.includes(querySecret), false, `${label} leaked query token`);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(tmpDir);
  }
});

test("Journey 3: visual image verification generates interactive HTML slider & diff heatmap", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-v04-j3-"));
  const workDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const env = makeIsolatedEnv(tmpDir);

  try {
    const refPngPath = path.join(tmpDir, "reference.png");
    const candPngPath = path.join(tmpDir, "candidate.png");

    // 48x48 structured color grid reference
    const refBuf = createPngBuffer(48, 48, (x, y) => {
      const band = Math.floor(y / 16);
      const col = Math.floor(x / 16);
      return [40 + band * 80, 60 + col * 70, (x + y) * 2, 255];
    });
    // Slightly mutated candidate: distinct high-contrast patch in center 16x16 block
    const candBuf = createPngBuffer(48, 48, (x, y) => {
      if (x >= 16 && x < 32 && y >= 16 && y < 32) {
        return [250, 20, 20, 255];
      }
      const band = Math.floor(y / 16);
      const col = Math.floor(x / 16);
      return [40 + band * 80, 60 + col * 70, (x + y) * 2, 255];
    });

    fs.writeFileSync(refPngPath, refBuf);
    fs.writeFileSync(candPngPath, candBuf);

    const ingestRes = await runCliAsync(
      ["ingest", "--domain", "image", "--source", refPngPath, "--name", "visual-journey", "--force"],
      { cwd: workDir, env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);
    const ingestJson = JSON.parse(ingestRes.stdout) as { ok: boolean; domain: string };
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.domain, "image");

    const verifyRes = await runCliAsync(["verify", "--target", candPngPath, "--strict"], {
      cwd: workDir,
      env
    });
    assert.equal(verifyRes.status, 1, "Mutated candidate should fail under --strict");

    const reportHtmlPath = path.join(workDir, ".vibecode", "report.html");
    assert.ok(fs.existsSync(reportHtmlPath), "Expected .vibecode/report.html to be generated");
    const html = fs.readFileSync(reportHtmlPath, "utf8");

    const pngDataUris = html.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/g) ?? [];
    assert.ok(
      pngDataUris.length >= 3,
      `Expected >= 3 embedded PNG data URIs (Reference, Candidate, Diff Heatmap), found ${pngDataUris.length}`
    );
    assert.match(html, /Reference/i);
    assert.match(html, /Candidate/i);
    assert.match(html, /Diff/i);
    assert.match(html, /type="range"/i, "Expected interactive range slider in report.html");
    assert.equal(/<script\b[^>]*\bsrc=/i.test(html), false, "report.html must not load external scripts");
    assert.equal(/<link\b[^>]*\bhref=["']https?:/i.test(html), false, "report.html must not load external stylesheets");
  } finally {
    cleanupDir(tmpDir);
  }
});

test("Journey 4: closed-loop run --agent mock: --cache --pretty + stdio MCP resource reads & cached verify", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-v04-j4-"));
  const workDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const env = makeIsolatedEnv(tmpDir);
  const vaultDir = env.VIBECODE_VAULT_DIR!;
  const holdoutSentinel = "HOLDOUT_SECRET_UNKNOWN_CMD_ERR";

  const refScript = path.join(tmpDir, "ref-cli.mjs");
  const targetScript = path.join(tmpDir, "target-cli.mjs");
  const mockAgent = path.join(tmpDir, "mock-agent.mjs");

  fs.writeFileSync(
    refScript,
    `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: multi-cli <command> [options]\\n\\nCommands:\\n  sum     Add two integers\\n  status  Print JSON status\\n\\nOptions:\\n  --version  Show version");
  process.exit(0);
}
if (args.includes("--version")) { console.log("multi-cli 0.4.0"); process.exit(0); }
if (args[0] === "sum") {
  const a = Number(args[1]);
  const b = Number(args[2]);
  if (Number.isNaN(a) || Number.isNaN(b)) { console.error("sum requires two numbers"); process.exit(2); }
  console.log(String(a + b));
  process.exit(0);
}
if (args[0] === "status") {
  console.log(JSON.stringify({ ok: true, service: "multi-cli", ready: true }));
  process.exit(0);
}
console.error("${holdoutSentinel}: " + (args[0] || ""));
process.exit(2);
`,
    "utf8"
  );

  // Initially broken candidate: sum and status disagree with reference
  fs.writeFileSync(
    targetScript,
    `const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: multi-cli <command> [options]\\n\\nCommands:\\n  sum     Add two integers\\n  status  Print JSON status\\n\\nOptions:\\n  --version  Show version");
  process.exit(0);
}
if (args.includes("--version")) { console.log("multi-cli 0.4.0"); process.exit(0); }
if (args[0] === "sum") {
  const a = Number(args[1]);
  const b = Number(args[2]);
  if (Number.isNaN(a) || Number.isNaN(b)) { console.error("sum requires two numbers"); process.exit(2); }
  console.log(String(a + b + 99));
  process.exit(0);
}
if (args[0] === "status") {
  console.log(JSON.stringify({ ok: false, service: "multi-cli", ready: false }));
  process.exit(0);
}
console.error("${holdoutSentinel}: " + (args[0] || ""));
process.exit(2);
`,
    "utf8"
  );

  // Mock coding agent patches both bugs in target-cli.mjs
  fs.writeFileSync(
    mockAgent,
    `import fs from "node:fs";
const targetPath = process.env.MOCK_TARGET_FILE;
const fixed = fs.readFileSync(targetPath, "utf8")
  .replace("a + b + 99", "a + b")
  .replace("ok: false, service: \\"multi-cli\\", ready: false", "ok: true, service: \\"multi-cli\\", ready: true");
fs.writeFileSync(targetPath, fixed, "utf8");
console.log("mock-agent: patched sum and status");
`,
    "utf8"
  );

  const refCmd = `${quote(process.execPath)} ${quote(refScript)}`;
  const targetCmd = `${quote(process.execPath)} ${quote(targetScript)}`;

  let mcp: ReturnType<typeof startMcp> | null = null;
  try {
    const ingestRes = await runCliAsync(
      [
        "ingest",
        "--domain",
        "cli",
        "--source",
        refCmd,
        "--probe",
        "sum 2 3",
        "--probe",
        "status",
        "--name",
        "loop-e2e",
        "--force"
      ],
      { cwd: workDir, env }
    );
    assert.equal(ingestRes.status, 0, ingestRes.stdout + ingestRes.stderr);
    const ingestJson = JSON.parse(ingestRes.stdout) as { ok: boolean; holdouts: number };
    assert.equal(ingestJson.ok, true);
    assert.ok(ingestJson.holdouts >= 1, "Expected >= 1 holdout invariant");

    const runRes = await runCliAsync(
      [
        "run",
        "--target",
        targetCmd,
        "--agent",
        `mock:${mockAgent}`,
        "--cache",
        "--pretty",
        "--max-iterations",
        "3",
        "--max-minutes",
        "2"
      ],
      { cwd: workDir, env: { ...env, MOCK_TARGET_FILE: targetScript } }
    );
    assert.equal(runRes.status, 0, runRes.stdout + runRes.stderr);
    assert.match(runRes.stdout, /\[RUN PASS\]/);
    assert.match(runRes.stdout, /#1\b.*gate=fail/);
    assert.match(runRes.stdout, /#2\b.*gate=pass/);
    assert.match(runRes.stdout, /\[PASS\]/);
    assert.equal(runRes.stdout.includes(vaultDir), false, "run --pretty leaked vault path");
    assert.equal(runRes.stdout.includes(holdoutSentinel), false, "run --pretty leaked holdout sentinel");

    const historyPath = path.join(workDir, ".vibecode", "history.json");
    assert.ok(fs.existsSync(historyPath), "Expected .vibecode/history.json");
    const history = JSON.parse(fs.readFileSync(historyPath, "utf8")) as Array<{
      iteration: number;
      parity: number;
      gateStatus: string;
    }>;
    assert.ok(history.length >= 2, `Expected >= 2 iterations in history.json, got ${history.length}`);
    assert.ok(history[0].parity < 1, "Expected Iter 1 to have failing parity < 1");
    assert.equal(history[history.length - 1].parity, 1, "Expected final iteration to reach parity 1");
    assert.equal(history[history.length - 1].gateStatus, "pass");

    const reportHtmlPath = path.join(workDir, ".vibecode", "report.html");
    assert.ok(fs.existsSync(reportHtmlPath), "Expected .vibecode/report.html");
    const reportHtml = fs.readFileSync(reportHtmlPath, "utf8");
    assert.match(reportHtml, /<svg\b/i, "Expected <svg convergence chart in report.html");
    assert.match(reportHtml, /Convergence/i);
    assert.equal(reportHtml.includes(vaultDir), false, "report.html leaked vault path");
    assert.equal(reportHtml.includes(holdoutSentinel), false, "report.html leaked holdout sentinel");

    // Connect over stdio MCP (`dist/cli.js mcp`)
    mcp = startMcp({ cwd: workDir, env });
    const initRes = await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "v04-full-journey-e2e", version: "0.4.0" }
    });
    assert.equal(initRes.error, undefined);
    mcp.notify("notifications/initialized");

    // Read vibecode://spec (text/markdown)
    const specRes = (await mcp.request("resources/read", { uri: "vibecode://spec" })) as {
      result: { contents: Array<{ uri: string; mimeType?: string; text: string }> };
    };
    assert.equal(specRes.result.contents[0].mimeType, "text/markdown");
    assert.ok(specRes.result.contents[0].text.length > 0);
    assert.equal(specRes.result.contents[0].text.includes(vaultDir), false, "vibecode://spec leaked vault path");
    assert.equal(specRes.result.contents[0].text.includes(holdoutSentinel), false, "vibecode://spec leaked holdout sentinel");

    // Read vibecode://report (text/html)
    const reportRes = (await mcp.request("resources/read", { uri: "vibecode://report" })) as {
      result: { contents: Array<{ uri: string; mimeType?: string; text: string }> };
    };
    assert.equal(reportRes.result.contents[0].mimeType, "text/html");
    assert.match(reportRes.result.contents[0].text, /<!DOCTYPE html>/i);
    assert.match(reportRes.result.contents[0].text, /<svg\b/i);
    assert.equal(reportRes.result.contents[0].text.includes(vaultDir), false, "vibecode://report leaked vault path");
    assert.equal(
      reportRes.result.contents[0].text.includes(holdoutSentinel),
      false,
      "vibecode://report leaked holdout sentinel"
    );

    // Call vibecode_verify with useCache: true and verify cache hit + zero leaks
    assert.ok(
      fs.existsSync(path.join(workDir, ".vibecode", "cache", "replay.json")),
      "Expected run --cache to populate .vibecode/cache/replay.json"
    );
    const verifyRes = (await mcp.request("tools/call", {
      name: "vibecode_verify",
      arguments: { target: targetCmd, useCache: true }
    })) as {
      result: {
        isError?: boolean;
        structuredContent: {
          gate: { passed: boolean };
          results: Array<{ id: string; status: string }>;
        };
      };
    };
    assert.equal(verifyRes.result.isError, undefined);
    assert.equal(verifyRes.result.structuredContent.gate.passed, true);
    const verifySerialized = JSON.stringify(verifyRes.result.structuredContent);
    assert.equal(verifySerialized.includes(vaultDir), false, "vibecode_verify leaked vault path");
    assert.equal(verifySerialized.includes(holdoutSentinel), false, "vibecode_verify leaked holdout sentinel");

    // Verify full last-report via MCP resource reflects replay cache hit & zero leaks
    const lastReportRes = (await mcp.request("resources/read", { uri: "vibecode://last-report" })) as {
      result: { contents: Array<{ uri: string; mimeType?: string; text: string }> };
    };
    assert.equal(lastReportRes.result.contents[0].mimeType, "application/json");
    assert.equal(lastReportRes.result.contents[0].text.includes(vaultDir), false, "vibecode://last-report leaked vault path");
    assert.equal(
      lastReportRes.result.contents[0].text.includes(holdoutSentinel),
      false,
      "vibecode://last-report leaked holdout sentinel"
    );
    const lastReportJson = JSON.parse(lastReportRes.result.contents[0].text) as {
      results: Array<{ id: string; metrics?: Record<string, unknown> }>;
    };
    assert.ok(
      lastReportJson.results.some((r) => r.metrics?.cached === true),
      "Expected vibecode_verify with useCache: true to hit replay cache"
    );
  } finally {
    if (mcp) await mcp.close();
    cleanupDir(tmpDir);
  }
});
