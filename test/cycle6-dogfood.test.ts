import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "dist", "cli.js");
const quote = (v: string): string => `"${v.replace(/"/g, '\\"')}"`;

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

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

function runProcess(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string | undefined> = {}
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...envOverrides },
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
      let json: Record<string, unknown> | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : null;
      } catch {
        json = null;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function runVibecode(args: string[], cwd: string, vaultDir: string): Promise<CliResult> {
  return runProcess([CLI, ...args], cwd, { VIBECODE_VAULT_DIR: vaultDir });
}

function runGit(args: string[], cwd: string): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
}

function startMcpStdio(cwd: string, vaultDir: string) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir, VIBECODE_MCP_DEBUG: "" },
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
      }, 60_000);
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

test(
  "Cycle 6 dogfood: run --config preserves string[] source/target argv with spaces and quotes ([REQ-M2T-007])",
  { timeout: 60_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c6-run-cfg-"));
    const workDir = path.join(tempRoot, "work");
    const vaultDir = path.join(tempRoot, "vault");
    fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    try {
      const expr = `Write-Host 'c6 "run" argv'`;
      const refScript = path.join(workDir, "ref runner.mjs");
      const candScript = path.join(workDir, "cand runner.mjs");
      const argvLog = path.join(workDir, "cand-argv.ndjson");
      const mockAgent = path.join(workDir, "mock-agent.mjs");

      fs.writeFileSync(
        refScript,
        `console.log(JSON.stringify({ ok: true, state: "fixed", mode: process.env.C6_MODE || "", argv: process.argv.slice(2) }));\n`,
        "utf8"
      );
      fs.writeFileSync(
        candScript,
        `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ env: process.env.C6_MODE || "", argv: process.argv.slice(2) }) + "\\n", "utf8");
/* @patch:state:start */
const state = "broken";
/* @patch:state:end */
console.log(JSON.stringify({ ok: true, state, mode: process.env.C6_MODE || "", argv: process.argv.slice(2) }));
`,
        "utf8"
      );
      fs.writeFileSync(
        mockAgent,
        `import fs from "node:fs";
import path from "node:path";
const p = path.join(process.cwd(), "cand runner.mjs");
const raw = fs.readFileSync(p, "utf8");
const s = "/* @patch:state:start */";
const e = "/* @patch:state:end */";
const si = raw.indexOf(s);
const ei = raw.indexOf(e);
if (si >= 0 && ei > si) {
  fs.writeFileSync(p, raw.slice(0, si) + s + '\\nconst state = "fixed";\\n' + raw.slice(ei), "utf8");
}
process.stdout.write("patched cand runner\\n");
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(workDir, ".vibecode", "config.json"),
        JSON.stringify(
          {
            domain: "cli",
            name: "c6-run-argv",
            source: [process.execPath, refScript, "--expr", expr],
            target: [process.execPath, candScript, "--expr", expr],
            probes: [["--label", "space arg"]],
            env: { C6_MODE: "strict-argv" },
            noDefaultProbes: true,
            strict: true
          },
          null,
          2
        ),
        "utf8"
      );

      const res = await runVibecode(
        ["run", "--config", ".vibecode/config.json", "--agent", `mock:${mockAgent}`, "--max-iterations", "3", "--force"],
        workDir,
        vaultDir
      );
      assert.equal(res.status, 0, `run --config failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(res.json?.ok, true);
      assert.equal(res.json?.stoppedReason, "passed");
      const iters = res.json?.iterations as Array<{ gateStatus?: string }> | undefined;
      assert.ok((iters?.length ?? 0) >= 2);
      assert.equal(iters?.[0]?.gateStatus, "fail");
      assert.equal((res.json?.finalReport as { gate?: { passed?: boolean } } | undefined)?.gate?.passed, true);

      const calls = fs
        .readFileSync(argvLog, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { env: string; argv: string[] });
      assert.ok(
        calls.some(
          (c) =>
            c.env === "strict-argv" &&
            c.argv.length === 4 &&
            c.argv[0] === "--expr" &&
            c.argv[1] === expr &&
            c.argv[2] === "--label" &&
            c.argv[3] === "space arg"
        ),
        `expected exact argv tokens in ${JSON.stringify(calls)}`
      );
    } finally {
      removeDirSafe(tempRoot);
      assert.equal(fs.existsSync(tempRoot), false);
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    }
  }
);

test(
  "Cycle 6 dogfood: verify --affected --config selects git-changed invariants and falls back fail-closed ([REQ-M2T-008])",
  { timeout: 60_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c6-affected-"));
    const gitDir = path.join(tempRoot, "repo");
    const vaultDir = path.join(tempRoot, "vault");
    fs.mkdirSync(path.join(gitDir, ".vibecode"), { recursive: true });
    fs.mkdirSync(path.join(gitDir, "src"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    try {
      const expr = `Write-Host 'c6 "affected"'`;
      fs.writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ name: "c6-affected", version: "1.0.0" }) + "\n", "utf8");
      fs.writeFileSync(path.join(gitDir, "src", "orders.mjs"), "export const v = 1;\n", "utf8");
      fs.writeFileSync(path.join(gitDir, "src", "billing.mjs"), "export const v = 1;\n", "utf8");
      fs.writeFileSync(
        path.join(gitDir, "app runner.mjs"),
        `const args = process.argv.slice(2);
const idx = args.indexOf("--route");
console.log(JSON.stringify({ ok: true, route: idx >= 0 ? args[idx + 1] : "none", args }));
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(gitDir, ".vibecode", "config.json"),
        JSON.stringify(
          {
            domain: "cli",
            name: "c6-affected-cfg",
            source: [process.execPath, "app runner.mjs", "--expr", expr],
            target: [process.execPath, "app runner.mjs", "--expr", expr],
            probes: [["--route", "orders"], ["--route", "billing"]],
            noDefaultProbes: true,
            strict: true
          },
          null,
          2
        ),
        "utf8"
      );

      const ing = await runVibecode(["ingest", "--config", ".vibecode/config.json", "--force"], gitDir, vaultDir);
      assert.equal(ing.status, 0, `ingest failed:\n${ing.stdout}\n${ing.stderr}`);

      runGit(["init"], gitDir);
      runGit(["config", "user.email", "c6@example.com"], gitDir);
      runGit(["config", "user.name", "C6"], gitDir);
      runGit(["config", "core.autocrlf", "false"], gitDir);
      runGit(["add", "."], gitDir);
      runGit(["commit", "-m", "init"], gitDir);

      fs.writeFileSync(path.join(gitDir, "src", "orders.mjs"), "export const v = 2;\n", "utf8");
      const targeted = await runVibecode(["verify", "--affected", "--config", ".vibecode/config.json"], gitDir, vaultDir);
      assert.equal(targeted.status, 0, `verify --affected failed:\n${targeted.stdout}\n${targeted.stderr}`);
      const impact = targeted.json?.impact as {
        fallbackToFull?: boolean;
        summary?: { selected?: number; total?: number };
      };
      assert.equal(impact?.fallbackToFull, false);
      assert.equal(impact?.summary?.selected, 1);
      assert.equal(impact?.summary?.total, 2);

      fs.writeFileSync(path.join(gitDir, "src", "orders.mjs"), "export const v = 1;\n", "utf8");
      fs.writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ name: "c6-affected", version: "1.0.1" }) + "\n", "utf8");
      const fallback = await runVibecode(["verify", "--affected", "--config", ".vibecode/config.json"], gitDir, vaultDir);
      assert.equal(fallback.status, 0, `verify --affected fallback failed:\n${fallback.stdout}\n${fallback.stderr}`);
      const fallbackImpact = fallback.json?.impact as {
        fallbackToFull?: boolean;
        fallbackReason?: string;
        summary?: { selected?: number };
      };
      assert.equal(fallbackImpact?.fallbackToFull, true);
      assert.equal(fallbackImpact?.fallbackReason, "global_config");
      assert.equal(fallbackImpact?.summary?.selected, 2);
    } finally {
      removeDirSafe(tempRoot);
      assert.equal(fs.existsSync(tempRoot), false);
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    }
  }
);

test(
  "Cycle 6 dogfood: compare --domain mcp self-dogfoods dist/cli.js mcp and catches mutated MCP server with zero residue",
  { timeout: 60_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c6-mcp-cmp-"));
    const cmpDir = path.join(tempRoot, "cmp");
    const vaultDir = path.join(tempRoot, "vault");
    fs.mkdirSync(cmpDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const brokenMcp = path.join(tempRoot, "broken-mcp.mjs");
      fs.writeFileSync(
        brokenMcp,
        `import readline from "node:readline";
process.stdout.write("STDOUT_NOISE\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { process.exit(1); }
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "broken", version: "0.1" } } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [] } }) + "\\n");
});
`,
        "utf8"
      );

      const selfCmd = `${quote(process.execPath)} ${quote(CLI)} mcp`;
      const brokenCmd = `${quote(process.execPath)} ${quote(brokenMcp)}`;

      const okRes = await runVibecode(["compare", "--domain", "mcp", "--ref", selfCmd, "--target", selfCmd], cmpDir, vaultDir);
      assert.equal(okRes.status, 0, `self MCP compare failed:\n${okRes.stdout}\n${okRes.stderr}`);
      assert.equal(okRes.json?.ok, true);
      assert.equal((okRes.json?.summary as { parity?: number } | undefined)?.parity, 1);
      assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);

      const badRes = await runVibecode(
        ["compare", "--domain", "mcp", "--ref", selfCmd, "--target", brokenCmd],
        cmpDir,
        vaultDir
      );
      assert.equal(badRes.status, 1, "mutated MCP server must fail compare");
      assert.equal(badRes.json?.ok, false);
      assert.ok(((badRes.json?.summary as { failed?: number } | undefined)?.failed ?? 0) >= 1);
      assert.equal(fs.existsSync(path.join(cmpDir, ".vibecode")), false);
    } finally {
      removeDirSafe(tempRoot);
      assert.equal(fs.existsSync(tempRoot), false);
    }
  }
);

test(
  "Cycle 6 dogfood: flake --config preserves string[] target argv and stdio MCP structuredContent schemas stay stable",
  { timeout: 60_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c6-flake-mcp-"));
    const workDir = path.join(tempRoot, "work");
    const vaultDir = path.join(tempRoot, "vault");
    fs.mkdirSync(path.join(workDir, ".vibecode"), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    try {
      const expr = `Write-Host 'c6 "flake"'`;
      const toolPath = path.join(workDir, "flake tool.mjs");
      const callsPath = path.join(workDir, "flake-calls.ndjson");
      fs.writeFileSync(
        toolPath,
        `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");
console.log(JSON.stringify({ ok: true, argv: process.argv.slice(2) }));
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(workDir, ".vibecode", "config.json"),
        JSON.stringify(
          {
            domain: "cli",
            name: "c6-flake-cfg",
            source: [process.execPath, toolPath, "--expr", expr],
            target: [process.execPath, toolPath, "--expr", expr],
            probes: [["--check", "alpha beta"]],
            noDefaultProbes: true,
            strict: true
          },
          null,
          2
        ),
        "utf8"
      );

      const ing = await runVibecode(["ingest", "--config", ".vibecode/config.json", "--force"], workDir, vaultDir);
      assert.equal(ing.status, 0, `ingest failed:\n${ing.stdout}\n${ing.stderr}`);

      const flakeRes = await runVibecode(
        ["flake", "--config", ".vibecode/config.json", "--runs", "2"],
        workDir,
        vaultDir
      );
      assert.equal(flakeRes.status, 0, `flake --config failed:\n${flakeRes.stdout}\n${flakeRes.stderr}`);
      assert.equal(flakeRes.json?.ok, true);

      const recorded = fs
        .readFileSync(callsPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as string[]);
      assert.ok(
        recorded.filter(
          (a) => a.length === 4 && a[0] === "--expr" && a[1] === expr && a[2] === "--check" && a[3] === "alpha beta"
        ).length >= 3,
        "expected un-split argv across ingest + 2 flake runs"
      );

      // Verify stdio MCP tool surface (11 tools) and `structuredContent` schemas on status, verify, and compare
      const mcp = startMcpStdio(workDir, vaultDir);
      try {
        const init = await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cycle6-dogfood-test", version: "1.0.0" }
        });
        assert.equal(init.jsonrpc, "2.0");
        mcp.notify("notifications/initialized");

        const list = await mcp.request("tools/list");
        const tools = ((list.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((t) => t.name);
        assert.equal(tools.length, 11);
        for (const expectedTool of ["vibecode_status", "vibecode_verify", "vibecode_compare"]) {
          assert.ok(tools.includes(expectedTool), `missing tool ${expectedTool}`);
        }

        const statusRes = await mcp.request("tools/call", {
          name: "vibecode_status",
          arguments: { includeTrends: true }
        });
        const statusData = (statusRes.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
        assert.equal(statusData?.ok, true);
        assert.equal(statusData?.command, "status");
        assert.equal((statusData?.contract as { exists?: boolean } | undefined)?.exists, true);
        assert.equal(typeof statusData?.adapters, "object");
        assert.equal(typeof statusData?.trends, "object");

        const verifyRes = await mcp.request("tools/call", {
          name: "vibecode_verify",
          arguments: {
            target: `${quote(process.execPath)} ${quote(toolPath)} --expr ${quote(expr)}`,
            strict: true
          }
        });
        const verifyData = (verifyRes.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
        assert.equal(typeof verifyData?.schemaVersion, "string");
        assert.equal(typeof verifyData?.timestamp, "string");
        assert.equal(verifyData?.parity, 1);
        assert.equal((verifyData?.gate as { passed?: boolean } | undefined)?.passed, true);
        assert.equal(typeof (verifyData?.hard as { parity?: number } | undefined)?.parity, "number");
        assert.equal(typeof (verifyData?.soft as { parity?: number } | undefined)?.parity, "number");
        assert.ok(Array.isArray(verifyData?.results));

        const selfMcpCmd = `${quote(process.execPath)} ${quote(CLI)} mcp`;
        const compareRes = await mcp.request("tools/call", {
          name: "vibecode_compare",
          arguments: { domain: "mcp", ref: selfMcpCmd, target: selfMcpCmd }
        });
        const compareData = (compareRes.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
        assert.equal(compareData?.ok, true);
        assert.equal(compareData?.command, "compare");
        assert.equal(compareData?.domain, "mcp");
        assert.equal(compareData?.saved, false);
        assert.equal((compareData?.summary as { parity?: number } | undefined)?.parity, 1);
        assert.equal((compareData?.gate as { passed?: boolean } | undefined)?.passed, true);
        assert.ok(Array.isArray(compareData?.warnings));
        assert.ok(Array.isArray(compareData?.results));
      } finally {
        await mcp.close();
      }
    } finally {
      removeDirSafe(tempRoot);
      assert.equal(fs.existsSync(tempRoot), false);
    }
  }
);
