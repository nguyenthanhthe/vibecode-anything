import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PACKAGE_VERSION, readContract, readHoldouts } from "../dist/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "dist", "cli.js");
const ANSI_RE = /\x1b\[[0-9;]*m/;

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

function listFilesSorted(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => (entry as string).replace(/\\/g, "/"))
    .sort();
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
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

function runVibecode(args: string[], cwd: string, vaultDir?: string): Promise<CliResult> {
  return runProcess(
    [CLI, ...args],
    cwd,
    vaultDir !== undefined ? { VIBECODE_VAULT_DIR: vaultDir } : {}
  );
}

function sendHttpRequest(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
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
      }, 30_000);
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

test("read-only self-dogfooding against vibecode-anything repo leaves zero .vibecode/ residue", async () => {
  const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

  const versionRes = await runVibecode(["--version"], ROOT);
  assert.equal(versionRes.status, 0, `version failed: ${versionRes.stderr}`);
  assert.equal(versionRes.stdout.trim(), `vibecode-anything v${PACKAGE_VERSION}`);

  const discoverRes = await runVibecode(["discover"], ROOT);
  assert.equal(discoverRes.status, 0, `discover failed:\n${discoverRes.stdout}\n${discoverRes.stderr}`);
  assert.equal(discoverRes.json?.ok, true);
  assert.equal(discoverRes.json?.projectName, "vibecode-anything");
  assert.ok(
    Array.isArray(discoverRes.json?.ecosystems) && discoverRes.json.ecosystems.includes("node"),
    "expected node ecosystem in repo discover output"
  );
  assert.ok(
    Array.isArray(discoverRes.json?.manifests) &&
      discoverRes.json.manifests.some((m) => (m as { path?: string }).path === "package.json"),
    "expected package.json in repo discover manifests"
  );

  const doctorRes = await runVibecode(["doctor", "--pretty"], ROOT);
  assert.equal(doctorRes.status, 0, `doctor --pretty failed:\n${doctorRes.stdout}\n${doctorRes.stderr}`);
  assert.match(doctorRes.stdout, /vibecode-anything doctor/);
  assert.match(doctorRes.stdout, /Node\.js/);
  assert.equal(ANSI_RE.test(doctorRes.stdout), false, "piped doctor --pretty must not emit ANSI codes");

  assert.equal(
    fs.existsSync(path.join(ROOT, ".vibecode")),
    rootHadVibecode,
    "read-only self-dogfooding must not leave .vibecode/ in repo root"
  );
});

test(
  "Cycle 3 dogfooding: compiled dist/cli.js + stdio MCP in os.tmpdir() catch drift, diagnose, verify, export, and report with zero secret leaks",
  { timeout: 120_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cycle3-dogfood-"));
    const workDir = path.join(tempRoot, "work");
    const vaultDir = path.join(tempRoot, "vault");
    const outDir = path.join(tempRoot, "out");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));
    const apiKeySecret = "c3-header-secret-9981";
    const apiTokenSecret = "c3-runtime-secret-4412";

    try {
      const serverScript = path.join(workDir, "api-server.mjs");
      fs.writeFileSync(
        serverScript,
        `import http from "node:http";

const port = Number(process.argv[2]);
const broken = process.argv.includes("--broken");

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = (req.method || "GET").toUpperCase();
    const sendJson = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };
    if (method === "GET" && url.pathname === "/health") {
      sendJson(200, { ok: true, mode: broken ? "broken" : "healthy" });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/orders") {
      sendJson(201, { id: "ord-2", sku: "SKU-C3", qty: 3, status: "created" });
      return;
    }
    if (method === "GET" && url.pathname === "/v1/orders/ord-1") {
      if (broken) {
        sendJson(500, { error: "db_offline" });
        return;
      }
      sendJson(200, { id: "ord-1", sku: "SKU-C3", qty: 3, status: "confirmed" });
      return;
    }
    sendJson(404, { error: "not_found" });
  });
});

server.listen(port, "127.0.0.1");
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  });
}
`,
        "utf8"
      );

      // 1. Record 3 requests using `--serve`, `--wait-on`, `--redact-header`, and `--var`
      const portRec = await allocateEphemeralPort();
      const recChild = spawn(
        process.execPath,
        [
          CLI,
          "record",
          "--upstream",
          `http://127.0.0.1:${portRec}`,
          "--serve",
          `"${process.execPath}" "${serverScript}" ${portRec}`,
          "--wait-on",
          `http://127.0.0.1:${portRec}/health`,
          "--serve-timeout",
          "8000",
          "--port",
          "0",
          "--redact-header",
          "x-api-key",
          "--var",
          `API_TOKEN=${apiTokenSecret}`,
          "--max-requests",
          "3"
        ],
        {
          cwd: workDir,
          env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        }
      );

      let recStdout = "";
      let recStderr = "";
      recChild.stdout.setEncoding("utf8");
      recChild.stderr.setEncoding("utf8");
      recChild.stdout.on("data", (c: string) => {
        recStdout += c;
      });
      const listenUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          recChild.kill("SIGKILL");
          reject(new Error(`record timed out waiting for listening banner. stderr=${recStderr}`));
        }, 20_000);
        recChild.stderr.on("data", (c: string) => {
          recStderr += c;
          const m = recStderr.match(/\[RECORD PROXY\] listening on (http:\/\/[^\s]+)/);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]!);
          }
        });
        recChild.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        recChild.once("close", (code) => {
          clearTimeout(timer);
          reject(new Error(`record exited early (${code}). stderr=${recStderr}`));
        });
      });

      assert.equal((await sendHttpRequest(`${listenUrl}/health`)).status, 200);
      assert.equal(
        (
          await sendHttpRequest(`${listenUrl}/v1/orders`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sku: "SKU-C3", qty: 3 })
          })
        ).status,
        201
      );
      assert.equal(
        (
          await sendHttpRequest(`${listenUrl}/v1/orders/ord-1`, {
            method: "GET",
            headers: {
              "X-Api-Key": apiKeySecret,
              "X-Trace-Token": `trace-${apiTokenSecret}`
            }
          })
        ).status,
        200
      );

      const [recExit] = (await once(recChild, "close")) as [number | null];
      assert.equal(recExit, 0, `record failed (${recExit}):\n${recStdout}\n${recStderr}`);

      const harRaw = fs.readFileSync(path.join(workDir, ".vibecode", "recorded.har"), "utf8");
      const contractRaw = fs.readFileSync(path.join(workDir, ".vibecode", "contract.json"), "utf8");
      const specRaw = fs.readFileSync(path.join(workDir, ".vibecode", "SPEC.md"), "utf8");
      for (const [name, content] of [
        ["recorded.har", harRaw],
        ["contract.json", contractRaw],
        ["SPEC.md", specRaw],
        ["record stdout", recStdout],
        ["record stderr", recStderr]
      ] as const) {
        assert.equal(content.includes(apiKeySecret), false, `${name} leaked x-api-key`);
        assert.equal(content.includes(apiTokenSecret), false, `${name} leaked API_TOKEN`);
      }

      const prevVault = process.env.VIBECODE_VAULT_DIR;
      process.env.VIBECODE_VAULT_DIR = vaultDir;
      let holdoutsCount = 0;
      let holdoutIds: string[] = [];
      try {
        const contract = readContract(workDir);
        const holdouts = readHoldouts(workDir);
        holdoutsCount = holdouts.length;
        holdoutIds = holdouts.map((h) => h.id);
        assert.equal(contract.invariants.length + holdouts.length, 3);
        assert.ok(holdoutsCount >= 1);
      } finally {
        if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
        else process.env.VIBECODE_VAULT_DIR = prevVault;
      }

      // 2. Catch broken candidate via `verify --strict` + `diagnose`
      const portBroken = await allocateEphemeralPort();
      const brokenVerify = await runVibecode(
        [
          "verify",
          "--target",
          `http://127.0.0.1:${portBroken}`,
          "--serve",
          `"${process.execPath}" "${serverScript}" ${portBroken} --broken`,
          "--wait-on",
          `http://127.0.0.1:${portBroken}/health`,
          "--serve-timeout",
          "8000",
          "--var",
          `API_TOKEN=${apiTokenSecret}`,
          "--strict"
        ],
        workDir,
        vaultDir
      );
      assert.equal(brokenVerify.status, 1, "broken candidate must fail strict verify");
      assert.equal((brokenVerify.json?.gate as { passed?: boolean } | undefined)?.passed, false);

      const brokenDiag = await runVibecode(["diagnose"], workDir, vaultDir);
      assert.equal(brokenDiag.status, 1, `broken diagnose should exit 1:\n${brokenDiag.stdout}\n${brokenDiag.stderr}`);
      assert.equal(brokenDiag.json?.ok, false);
      assert.ok(Number(brokenDiag.json?.totalDiagnosed ?? 0) >= 1, "expected at least 1 diagnosed failure");
      assert.equal(brokenDiag.stdout.includes(apiKeySecret), false);
      assert.equal(brokenDiag.stdout.includes(apiTokenSecret), false);
      assert.equal(brokenDiag.stdout.includes("db_offline"), false, "diagnose must not leak holdout response details");
      const diagItems = (brokenDiag.json?.items as Array<{ invariantId?: string; redacted?: boolean; evidence?: string[] }> | undefined) ?? [];
      for (const hid of holdoutIds) {
        const item = diagItems.find((x) => x.invariantId === hid);
        if (item) {
          assert.equal(item.redacted, true, `holdout item ${hid} must be redacted`);
          assert.deepEqual(item.evidence, ["[REDACTED_HOLDOUT]"]);
        }
      }

      // 3. Re-verify against healthy server -> pass, lint --strength, flake --runs 2, export-tests + node --test, report
      const portOk = await allocateEphemeralPort();
      const okVerify = await runVibecode(
        [
          "verify",
          "--target",
          `http://127.0.0.1:${portOk}`,
          "--serve",
          `"${process.execPath}" "${serverScript}" ${portOk}`,
          "--wait-on",
          `http://127.0.0.1:${portOk}/health`,
          "--serve-timeout",
          "8000",
          "--var",
          `API_TOKEN=${apiTokenSecret}`,
          "--strict"
        ],
        workDir,
        vaultDir
      );
      assert.equal(okVerify.status, 0, `healthy verify failed:\n${okVerify.stdout}\n${okVerify.stderr}`);
      assert.equal((okVerify.json?.gate as { passed?: boolean } | undefined)?.passed, true);
      assert.equal((okVerify.json?.hard as { parity?: number } | undefined)?.parity, 1);

      const lintRes = await runVibecode(["lint", "--strength"], workDir, vaultDir);
      assert.equal(lintRes.status, 0, `lint --strength failed:\n${lintRes.stdout}\n${lintRes.stderr}`);
      assert.equal(lintRes.json?.ok, true);

      const portFlake = await allocateEphemeralPort();
      const flakeRes = await runVibecode(
        [
          "flake",
          "--runs",
          "2",
          "--target",
          `http://127.0.0.1:${portFlake}`,
          "--serve",
          `"${process.execPath}" "${serverScript}" ${portFlake}`,
          "--wait-on",
          `http://127.0.0.1:${portFlake}/health`,
          "--serve-timeout",
          "8000",
          "--var",
          `API_TOKEN=${apiTokenSecret}`,
          "--strict"
        ],
        workDir,
        vaultDir
      );
      assert.equal(flakeRes.status, 0, `flake failed:\n${flakeRes.stdout}\n${flakeRes.stderr}`);
      assert.equal(flakeRes.json?.ok, true);

      const portExport = await allocateEphemeralPort();
      const exportedTestPath = path.join(outDir, "exported-dogfood.test.mjs");
      const exportRes = await runVibecode(
        ["export-tests", "--format", "node-test", "--out", exportedTestPath, "--target", `http://127.0.0.1:${portExport}`],
        workDir,
        vaultDir
      );
      assert.equal(exportRes.status, 0, `export-tests failed:\n${exportRes.stdout}\n${exportRes.stderr}`);
      assert.equal(fs.existsSync(exportedTestPath), true);

      const testServer = spawn(process.execPath, [serverScript, String(portExport)], {
        cwd: workDir,
        stdio: "ignore",
        windowsHide: true
      });
      try {
        for (let i = 0; i < 40; i++) {
          const ready = await sendHttpRequest(`http://127.0.0.1:${portExport}/health`)
            .then((r) => r.status === 200)
            .catch(() => false);
          if (ready) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const runExported = await runProcess(["--test", exportedTestPath], workDir, {
          VIBECODE_VAULT_DIR: vaultDir
        });
        assert.equal(runExported.status, 0, `exported test run failed:\n${runExported.stdout}\n${runExported.stderr}`);
      } finally {
        testServer.kill("SIGKILL");
        if (testServer.exitCode === null) await once(testServer, "close").catch(() => {});
      }

      const sarifPath = path.join(outDir, "report.sarif");
      const junitPath = path.join(outDir, "report.xml");
      const badgePath = path.join(outDir, "badge.svg");
      const mdPath = path.join(outDir, "summary.md");
      const htmlPath = path.join(outDir, "report.html");
      const reportRes = await runVibecode(
        [
          "report",
          "--sarif",
          sarifPath,
          "--junit",
          junitPath,
          "--badge",
          badgePath,
          "--markdown",
          mdPath,
          "--out",
          htmlPath
        ],
        workDir,
        vaultDir
      );
      assert.equal(reportRes.status, 0, `report failed:\n${reportRes.stdout}\n${reportRes.stderr}`);
      for (const f of [sarifPath, junitPath, badgePath, mdPath, htmlPath]) {
        assert.equal(fs.existsSync(f), true, `missing report output ${f}`);
      }

      // 4. Exercise stdio MCP (`initialize`, `vibecode_status`, `vibecode_verify`, `vibecode_diagnose`)
      const portMcp = await allocateEphemeralPort();
      const mcpTargetServer = spawn(process.execPath, [serverScript, String(portMcp)], {
        cwd: workDir,
        stdio: "ignore",
        windowsHide: true
      });
      try {
        for (let i = 0; i < 40; i++) {
          const ready = await sendHttpRequest(`http://127.0.0.1:${portMcp}/health`)
            .then((r) => r.status === 200)
            .catch(() => false);
          if (ready) break;
          await new Promise((r) => setTimeout(r, 50));
        }

        const mcp = startMcpStdio(workDir, vaultDir);
        try {
          const init = await mcp.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "cycle3-dogfood-test", version: "1.0.0" }
          });
          assert.equal(init.jsonrpc, "2.0");
          mcp.notify("notifications/initialized");

          const statusRes = await mcp.request("tools/call", { name: "vibecode_status", arguments: {} });
          const statusData = (
            statusRes.result as { structuredContent?: { contract?: { domains?: string[] } } }
          )?.structuredContent;
          assert.deepEqual(statusData?.contract?.domains, ["api"]);

          const verifyRes = await mcp.request("tools/call", {
            name: "vibecode_verify",
            arguments: {
              target: `http://127.0.0.1:${portMcp}`,
              strict: true,
              vars: { API_TOKEN: apiTokenSecret }
            }
          });
          const verifyData = (
            verifyRes.result as { structuredContent?: { gate?: { passed?: boolean }; hard?: { parity?: number } } }
          )?.structuredContent;
          assert.equal(verifyData?.gate?.passed, true);
          assert.equal(verifyData?.hard?.parity, 1);

          const diagRes = await mcp.request("tools/call", {
            name: "vibecode_diagnose",
            arguments: { includeStrength: true }
          });
          const diagData = (
            diagRes.result as { structuredContent?: { ok?: boolean; totalDiagnosed?: number } }
          )?.structuredContent;
          assert.equal(diagData?.ok, true);
          assert.equal(diagData?.totalDiagnosed, 0);
        } finally {
          await mcp.close();
        }
      } finally {
        mcpTargetServer.kill("SIGKILL");
        if (mcpTargetServer.exitCode === null) await once(mcpTargetServer, "close").catch(() => {});
      }
    } finally {
      removeDirSafe(tempRoot);
      assert.equal(fs.existsSync(tempRoot), false, "expected tempRoot to be removed cleanly");
      assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    }
  }
);

test(
  "examples/tech-cycle3-dogfood/run.ts executes cleanly with zero leftover .vibecode/ or temp artifacts",
  { timeout: 120_000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-cycle3-dogfood");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120_000
    });
    assert.equal(res.status, 0, `tech-cycle3-dogfood failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. record \(--serve \+ --wait-on \+ redaction\) -> ok \(/);
    assert.match(res.stdout, /2\. verify --strict \(--serve \+ --wait-on\) -> ok \(/);
    assert.match(res.stdout, /3\. lint --strength \+ diagnose \+ flake \(--runs 2\) -> ok \(/);
    assert.match(res.stdout, /4\. export-tests \(node --test\) \+ report \(sarif, junit, badge, markdown, html\) -> ok \(/);
    assert.match(res.stdout, /5\. mcp stdio \(status, verify, diagnose\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);
