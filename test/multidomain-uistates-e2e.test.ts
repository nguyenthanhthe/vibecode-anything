import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ParityReport } from "../dist/core/types.js";
import {
  CLI_PATH,
  INVARIANT_IDS,
  assertNoLeaks,
  cliTarget,
  isolatedEnv,
  leakVariants,
  makeSecret,
  parseJson,
  readVibecodeFile,
  removeDirSafe,
  runCli,
  scaffoldWorkspace,
  startFixtureServers,
  BROKEN_HTML
} from "../examples/multidomain-vars-uistates/run.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMPLE_DIR = path.join(ROOT, "examples", "multidomain-vars-uistates");

function listFilesSorted(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => String(entry).replace(/\\/g, "/"))
    .sort();
}

/** Every file under .vibecode/ (reports, html, cache, artifacts) as leak-check entries. */
function vibecodeTreeEntries(workDir: string, labelPrefix: string): Array<{ label: string; content: string }> {
  const root = path.join(workDir, ".vibecode");
  if (!fs.existsSync(root)) return [];
  return listFilesSorted(root)
    .map((rel) => path.join(root, rel))
    .filter((abs) => fs.statSync(abs).isFile())
    .map((abs) => ({ label: `${labelPrefix} ${path.relative(workDir, abs)}`, content: fs.readFileSync(abs, "latin1") }));
}

test("leak detector self-check: catches raw, URL-encoded, form-encoded and JSON-escaped secret variants", () => {
  const secret = makeSecret("selfcheck");
  const variants = leakVariants(secret);
  assert.ok(variants.includes(encodeURIComponent(secret)));
  assert.ok(variants.length >= 5, `expected distinct encodings, got ${variants.length}`);
  for (const variant of variants) {
    assert.throws(() => assertNoLeaks([{ label: "probe", content: `x ${variant} y` }], [secret]), /leaked a runtime secret/);
  }
  assert.doesNotThrow(() => assertNoLeaks([{ label: "clean", content: "[REDACTED_VAR] only" }], [secret]));
});

test("examples/multidomain-vars-uistates/run.ts passes end-to-end from a fresh temp cwd with zero residue", () => {
  const beforeFiles = listFilesSorted(EXAMPLE_DIR);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-e2e-cwd-"));
  try {
    const res = spawnSync(process.execPath, [path.join(EXAMPLE_DIR, "run.ts")], {
      cwd,
      encoding: "utf8",
      timeout: 180000
    });
    assert.equal(res.status, 0, `run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. contract \+ lint --strict -> exit 0 \(invariants=4, errors=0, warnings=0, secretInContract=false\)/);
    assert.match(
      res.stdout,
      /2\. verify --target-map cli\/api\/web --var ADMIN_PASS --concurrency 4 --strict \(no --target\) -> exit 0 \(gate=pass, 4\/4, uiChecks=4\/4 .*logins=1, authedActions=1, logouts=1\)/
    );
    assert.match(res.stdout, /3\. verify with wrong --var ADMIN_PASS -> exit 1 \(api=fail at login, logouts=2, repro="--var ADMIN_PASS=<REDACTED>", leaks=0\)/);
    assert.match(res.stdout, /4\. verify mutated HTML \(tabindex=-1 trap, no role=alert\) -> exit 1 \(web=fail, diagnose=STATE_ORDER_BROKEN, leaks=0\)/);
    assert.match(res.stdout, /5\. summary -> domains=cli,api,web,repo invariants=4 secretsLeaked=0 tokensLeaked=0 residue=none/);

    assert.deepEqual(fs.readdirSync(cwd), [], "temp cwd must stay empty");
    assert.equal(fs.existsSync(path.join(EXAMPLE_DIR, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(EXAMPLE_DIR), beforeFiles);
  } finally {
    removeDirSafe(cwd);
  }
});

test("dist/cli.js verify: --var overrides VIBECODE_VAR_*, JSON --target-map, --concurrency 4 --cache bypasses replay cache, zero leaks incl. diagnose --brief", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-e2e-cli-"));
  const workDir = path.join(tempRoot, "workspace");
  const vaultDir = path.join(tempRoot, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const adminPass = makeSecret("admin");
  const apiKey = makeSecret("apikey");
  const decoyKey = makeSecret("decoy");
  const wrongKey = makeSecret("wrongkey");
  const servers = await startFixtureServers({ adminPass, apiKey });
  try {
    scaffoldWorkspace(workDir, { apiKeyHeader: true });
    // ADMIN_PASS arrives via env only; API_KEY env holds a decoy that --var must override.
    const env = isolatedEnv(vaultDir, { VIBECODE_VAR_ADMIN_PASS: adminPass, VIBECODE_VAR_API_KEY: decoyKey });
    const targetMapJson = JSON.stringify({ cli: cliTarget(), api: servers.apiUrl, web: servers.webUrl });
    const verifyArgs = (key: string): string[] => [
      "verify",
      "--target-map",
      targetMapJson,
      "--var",
      `API_KEY=${key}`,
      "--concurrency",
      "4",
      "--cache",
      "--strict"
    ];
    const allSecrets = (): string[] => [adminPass, apiKey, decoyKey, wrongKey, ...servers.issuedTokens];

    const cold = await runCli(verifyArgs(apiKey), workDir, env);
    assert.equal(cold.status, 0, `cold verify failed:\n${cold.stdout}\n${cold.stderr}`);
    const warm = await runCli(verifyArgs(apiKey), workDir, env);
    assert.equal(warm.status, 0, `warm verify failed:\n${warm.stdout}\n${warm.stderr}`);
    for (const [label, run] of [["cold", cold], ["warm", warm]] as const) {
      const report = parseJson<ParityReport>(run.stdout, label);
      assert.equal(report.gate.status, "pass");
      assert.deepEqual(report.results.map((r) => r.id), [...INVARIANT_IDS]);
      assert.equal(report.results.filter((r) => r.metrics?.cached === true).length, 0, `${label}: runtime vars must bypass the replay cache`);
    }
    assert.equal(servers.stats.authorizedActions, 2, "--var API_KEY must override the VIBECODE_VAR_API_KEY decoy on every run");
    assert.equal(servers.stats.deniedActions, 0);
    assert.equal(fs.existsSync(path.join(workDir, ".vibecode", "cache", "replay.json")), false, "no replay cache may be written when runtime vars are present");

    // Failing run: wrong --var API_KEY -> create-note 403, still zero leaks anywhere.
    const fail = await runCli(verifyArgs(wrongKey), workDir, env);
    assert.equal(fail.status, 1, `wrong-key verify should exit 1:\n${fail.stdout}\n${fail.stderr}`);
    const failReport = parseJson<ParityReport>(fail.stdout, "fail");
    const apiFail = failReport.results.find((r) => r.id === "inv-api-admin-flow");
    assert.equal(apiFail?.status, "fail");
    assert.match(String(apiFail?.failures?.join("\n")), /step create-note failed/);
    assert.equal(servers.stats.deniedActions, 1);
    const savedRepro = String(
      parseJson<ParityReport>(readVibecodeFile(workDir, "last-report.json"), "last-report").results.find((r) => r.id === "inv-api-admin-flow")?.repro
    );
    assert.match(savedRepro, /--var API_KEY=<REDACTED>/);
    assert.doesNotMatch(savedRepro, /ADMIN_PASS=/, "env-only vars are not echoed as --var flags");
    const brief = await runCli(["diagnose", "--brief"], workDir, env);
    assert.match(brief.stdout + brief.stderr, /inv-api-admin-flow/);

    assertNoLeaks(
      [
        { label: "cold stdout", content: cold.stdout },
        { label: "cold stderr", content: cold.stderr },
        { label: "warm stdout", content: warm.stdout },
        { label: "fail stdout", content: fail.stdout },
        { label: "fail stderr", content: fail.stderr },
        { label: "diagnose --brief", content: brief.stdout + brief.stderr },
        { label: "repro", content: savedRepro },
        ...vibecodeTreeEntries(workDir, "fail")
      ],
      allSecrets()
    );
    assert.ok(readVibecodeFile(workDir, "report.html").length > 0);
  } finally {
    await servers.close();
    removeDirSafe(tempRoot);
  }
});

interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: { isError?: boolean; content?: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };
  error?: { code: number; message: string };
}

test("dist/cli.js mcp over stdio: vibecode_verify with targets (no target) + vars passes/fails leak-free, rejects bad targets/plugin, exits 0 on stdin close", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c7-e2e-mcp-"));
  const workDir = path.join(tempRoot, "workspace");
  const vaultDir = path.join(tempRoot, "vault");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const adminPass = makeSecret("admin");
  const wrongPass = makeSecret("wrong");
  const servers = await startFixtureServers({ adminPass });
  scaffoldWorkspace(workDir);
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd: workDir,
    env: { ...isolatedEnv(vaultDir), VIBECODE_MCP_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  const pending = new Map<number, (msg: RpcResponse) => void>();
  const transcript: string[] = [];
  let stderr = "";
  let buffer = "";
  let nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => (stderr += c));
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      transcript.push(line);
      try {
        const msg = JSON.parse(line) as RpcResponse;
        if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
      } catch {
        /* non-JSON noise is caught by the transcript assertions */
      }
    }
  });

  /** Send a request; `rawParams` lets us ship JSON that JS object literals cannot express (own "__proto__" keys). */
  const request = (method: string, params?: unknown, rawParams?: string): Promise<RpcResponse> => {
    const id = nextId++;
    const line = rawParams !== undefined
      ? `{"jsonrpc":"2.0","id":${id},"method":${JSON.stringify(method)},"params":${rawParams}}`
      : JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out; stderr=${stderr}`));
      }, 90000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(msg);
      });
      child.stdin.write(line + "\n");
    });
  };
  const callVerify = (args: Record<string, unknown>) => request("tools/call", { name: "vibecode_verify", arguments: args });
  const targets = { cli: cliTarget(), api: servers.apiUrl, web: servers.webUrl };

  try {
    const init = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "c7-dogfood", version: "1.0.0" }
    });
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 1. targets map only (no target string) + runtime vars + concurrency 4 -> pass.
    const ok = await callVerify({ targets, vars: { ADMIN_PASS: adminPass }, concurrency: 4, strict: true });
    assert.notEqual(ok.result?.isError, true, JSON.stringify(ok));
    const okReport = ok.result?.structuredContent as unknown as ParityReport;
    assert.equal(okReport.gate.status, "pass", JSON.stringify(okReport.results.map((r) => [r.id, r.status, r.failures])));
    assert.deepEqual(okReport.results.map((r) => r.id), [...INVARIANT_IDS]);
    assert.equal(servers.stats.authorizedActions, 1);
    assert.equal(servers.stats.logouts, 1);
    const okRaw = JSON.stringify(ok);

    // 2. wrong vars + mutated web HTML -> fail, still zero secret leakage in failures/diff/metrics/repro.
    servers.setWebHtml(BROKEN_HTML);
    const bad = await callVerify({ targets, vars: { ADMIN_PASS: wrongPass }, concurrency: 4, strict: true });
    const badReport = bad.result?.structuredContent as unknown as ParityReport;
    assert.ok(badReport && Array.isArray(badReport.results), JSON.stringify(bad));
    assert.equal(badReport.gate.status, "fail");
    const byId = new Map(badReport.results.map((r) => [r.id, r]));
    assert.equal(byId.get("inv-api-admin-flow")?.status, "fail");
    assert.equal(byId.get("inv-web-ui-states")?.status, "fail");
    assert.equal(byId.get("inv-cli-status")?.status, "pass");
    assert.equal(byId.get("inv-repo-logo-a11y")?.status, "pass");
    assert.match(String(byId.get("inv-api-admin-flow")?.failures?.join("\n")), /\[REDACTED/, "reflected secret must be present-but-redacted");
    assert.match(String(byId.get("inv-api-admin-flow")?.repro), /--var ADMIN_PASS=<REDACTED>/);
    assert.equal(servers.stats.logouts, 2, "finallySteps cleanup runs on MCP failure path too");
    const badRaw = JSON.stringify(bad);

    // 3. Clean rejections: own "__proto__" target key, unknown domain, non-string target, and plugin param.
    const rejections: Array<{ label: string; res: RpcResponse }> = [
      {
        label: "__proto__ targets",
        res: await request(
          "tools/call",
          undefined,
          `{"name":"vibecode_verify","arguments":{"targets":{"__proto__":"x"},"vars":{"ADMIN_PASS":${JSON.stringify(adminPass)}}}}`
        )
      },
      { label: "bad domain", res: await callVerify({ targets: { desktop: "./app" }, vars: { ADMIN_PASS: adminPass } }) },
      { label: "non-string target", res: await callVerify({ targets: { web: 42 } }) },
      { label: "plugin param", res: await callVerify({ targets, vars: { ADMIN_PASS: adminPass }, plugin: "plugins/evil.mjs" }) }
    ];
    for (const { label, res } of rejections) {
      assert.equal(res.error, undefined, `${label}: tool errors are reported as isError results`);
      assert.equal(res.result?.isError, true, `${label}: ${JSON.stringify(res)}`);
      assert.match(String(res.result?.content?.[0]?.text), /CONFIG_INVALID/, label);
    }
    assert.equal(servers.stats.logins, 1, "rejected calls must never reach the API");

    assertNoLeaks(
      [
        { label: "mcp pass response", content: okRaw },
        { label: "mcp fail response", content: badRaw },
        ...rejections.map(({ label, res }) => ({ label: `mcp ${label}`, content: JSON.stringify(res) })),
        { label: "mcp stdout transcript", content: transcript.join("\n") },
        { label: "mcp stderr", content: stderr },
        ...vibecodeTreeEntries(workDir, "mcp")
      ],
      [adminPass, wrongPass, ...servers.issuedTokens]
    );

    // 4. Closing stdin shuts the server down promptly with exit code 0.
    child.stdin.end();
    const code = await Promise.race([
      exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 15000).unref())
    ]);
    assert.equal(code, 0, `MCP server should exit 0 after stdin closes (got ${String(code)}); stderr=${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await servers.close();
    removeDirSafe(tempRoot);
  }
});
