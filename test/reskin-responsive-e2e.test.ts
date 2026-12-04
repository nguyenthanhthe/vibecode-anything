import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { encodePng } from "../dist/core/png.js";
import type { ContractV02, ParityReport, RgbaImage } from "../dist/core/types.js";
import { parseHexColor } from "../dist/core/visual-semantic.js";
import type { DiagnosisReport } from "../dist/diagnostics/diagnose.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

const CARD_WIDTH = 240;
const CARD_HEIGHT = 160;
const CARD_LAYOUT = {
  heading: { x: 24, y: 20, w: 192, h: 18 },
  body: { x: 24, y: 58, w: 168, h: 14 },
  cta: { x: 24, y: 102, w: 116, h: 34 }
} as const;

const RESPONSIVE_VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1440, height: 900 }
] as const;

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message?: string; data?: unknown };
}

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface LocalWebServerHandle {
  url: string;
  close(): Promise<void>;
}

function listFilesSorted(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => String(entry).replace(/\\/g, "/"))
    .sort();
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function assertNoLeaks(
  entries: Array<{ label: string; content: string }>,
  forbidden: readonly string[]
): void {
  for (const entry of entries) {
    for (const needle of forbidden) {
      assert.equal(
        entry.content.includes(needle),
        false,
        `${entry.label} must never contain "${needle}"`
      );
    }
  }
}

function paintCardPng(colors: { bg: string; text: string; cta: string }): Buffer {
  const bg = parseHexColor(colors.bg);
  const text = parseHexColor(colors.text);
  const cta = parseHexColor(colors.cta);
  assert.ok(bg && text && cta, "expected valid fixture hex colors");

  const data = new Uint8Array(CARD_WIDTH * CARD_HEIGHT * 4);
  const fill = (
    x0: number,
    y0: number,
    w: number,
    h: number,
    rgb: { r: number; g: number; b: number }
  ): void => {
    const xs = Math.max(0, x0);
    const ys = Math.max(0, y0);
    const xe = Math.min(CARD_WIDTH, x0 + w);
    const ye = Math.min(CARD_HEIGHT, y0 + h);
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        const p = (y * CARD_WIDTH + x) * 4;
        data[p] = rgb.r;
        data[p + 1] = rgb.g;
        data[p + 2] = rgb.b;
        data[p + 3] = 255;
      }
    }
  };

  fill(0, 0, CARD_WIDTH, CARD_HEIGHT, bg);
  fill(CARD_LAYOUT.heading.x, CARD_LAYOUT.heading.y, CARD_LAYOUT.heading.w, CARD_LAYOUT.heading.h, text);
  fill(CARD_LAYOUT.body.x, CARD_LAYOUT.body.y, CARD_LAYOUT.body.w, CARD_LAYOUT.body.h, text);
  fill(CARD_LAYOUT.cta.x, CARD_LAYOUT.cta.y, CARD_LAYOUT.cta.w, CARD_LAYOUT.cta.h, cta);

  const img: RgbaImage = { width: CARD_WIDTH, height: CARD_HEIGHT, data };
  return encodePng(img);
}

function writeCardFixtures(dir: string): {
  refLightPath: string;
  candDarkAccessiblePath: string;
  candDarkBadContrastPath: string;
} {
  fs.mkdirSync(dir, { recursive: true });
  const refLightPath = path.join(dir, "ref-light.png");
  const candDarkAccessiblePath = path.join(dir, "cand-dark-accessible.png");
  const candDarkBadContrastPath = path.join(dir, "cand-dark-bad-contrast.png");

  fs.writeFileSync(refLightPath, paintCardPng({ bg: "#ffffff", text: "#111827", cta: "#2563eb" }));
  fs.writeFileSync(candDarkAccessiblePath, paintCardPng({ bg: "#0f172a", text: "#f8fafc", cta: "#22c55e" }));
  fs.writeFileSync(candDarkBadContrastPath, paintCardPng({ bg: "#1e293b", text: "#334155", cta: "#22c55e" }));

  return { refLightPath, candDarkAccessiblePath, candDarkBadContrastPath };
}

async function startLocalWebServer(): Promise<LocalWebServerHandle> {
  const sockets = new Set<net.Socket>();

  const brokenMobileHtml = [
    "<!doctype html>",
    '<html lang="en"><head>',
    "<title>Broken Mobile Layout</title>",
    "</head><body>",
    "<header><h1>Pricing</h1></header>",
    '<main><div id="hero-banner" style="width: 1200px">Fixed width overflow</div></main>',
    "</body></html>"
  ].join("");

  const responsiveHtml = [
    "<!doctype html>",
    '<html lang="en"><head>',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Responsive Layout</title>",
    "<style>",
    "* { box-sizing: border-box; }",
    "body { margin: 0; font-family: system-ui, sans-serif; }",
    ".shell { width: 100%; max-width: 1120px; margin: 0 auto; padding: 16px; }",
    "button { min-width: 48px; min-height: 44px; padding: 10px 16px; }",
    "</style>",
    "</head><body>",
    '<header class="shell"><h1>Pricing</h1></header>',
    '<main class="shell"><p>Adaptive layout passes all breakpoints.</p><button id="cta">Continue</button></main>',
    "</body></html>"
  ].join("");

  const server = http.createServer((req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (method === "GET" && pathname === "/broken-mobile") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(brokenMobileHtml);
      return;
    }

    if (method === "GET" && pathname === "/responsive") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(responsiveHtml);
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "reskin-e2e" }));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  });

  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo | null;
  assert.ok(addr && typeof addr === "object");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    async close(): Promise<void> {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function buildMixedVisualBehavioralContract(imageContract: ContractV02): ContractV02 {
  const viewports = RESPONSIVE_VIEWPORTS.map((v) => ({ ...v }));
  return {
    ...imageContract,
    target: {
      name: "reskin-mixed-e2e",
      domains: ["image", "web", "api"],
      sources: [
        ...imageContract.target.sources,
        { id: "src-local-web", kind: "web", ref: "local-responsive-e2e", meta: {} }
      ]
    },
    invariants: [
      ...imageContract.invariants,
      {
        id: "inv-web-broken-mobile",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Multi-viewport responsive check against /broken-mobile",
        tags: ["web", "responsive"],
        sourceId: "src-local-web",
        input: { path: "/broken-mobile", timeoutMs: 5000 },
        expected: {
          status: 200,
          titleContains: "Broken Mobile Layout",
          landmarks: [{ tag: "main", required: true }],
          responsiveViewports: viewports
        },
        tolerance: {}
      },
      {
        id: "inv-web-responsive",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Multi-viewport responsive check against /responsive",
        tags: ["web", "responsive"],
        sourceId: "src-local-web",
        input: { path: "/responsive", timeoutMs: 5000 },
        expected: {
          status: 200,
          titleContains: "Responsive Layout",
          landmarks: [
            { tag: "header", required: true },
            { tag: "main", required: true }
          ],
          responsiveViewports: viewports
        },
        tolerance: {}
      },
      {
        id: "inv-api-health",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Health endpoint returns service status JSON",
        tags: ["api", "functional"],
        sourceId: "src-local-web",
        input: { method: "GET", path: "/api/health", timeoutMs: 5000 },
        expected: {
          status: 200,
          jsonSubset: { ok: true, service: "reskin-e2e" }
        },
        tolerance: {}
      }
    ]
  };
}

function runCliAsync<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out for: ${args.join(" ")}`));
    }, 60000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function startMcp({ cwd, env }: { cwd: string; env?: Record<string, string | undefined> }) {
  const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env, VIBECODE_MCP_DEBUG: "" }
  });
  const pending = new Map<number, { resolve: (msg: RpcResponse) => void }>();
  const rawResponses: string[] = [];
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
      rawResponses.push(line);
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
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out for ${method}; stderr=${stderr}`));
      }, 30000);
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
      /* already closed */
    }
    child.kill();
    if (child.exitCode === null) await once(child, "close").catch(() => {});
  }

  return {
    request,
    notify,
    close,
    stderr: () => stderr,
    rawTranscript: () => rawResponses.join("\n")
  };
}

test(
  "examples/reskin-wcag-responsive/run.ts runs offline from a fresh empty temp cwd with zero residue",
  { timeout: 60000 },
  () => {
    const exDir = path.join(ROOT, "examples", "reskin-wcag-responsive");
    const beforeFiles = listFilesSorted(exDir);
    const spawnCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vca-reskin-walkthrough-cwd-"));

    try {
      const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
        cwd: spawnCwd,
        encoding: "utf8",
        timeout: 60000
      });
      if (res.error) throw res.error;

      assert.equal(
        res.status,
        0,
        `examples/reskin-wcag-responsive/run.ts failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );

      assert.match(
        res.stdout,
        /1\. ingest ref-light\.png \+ verify dark reskin \(--mode exact --strict\) -> exit 1 \(gate=fail, softFailed=1, ssim=[0-9.]+, diffRatio=1\.00\)/
      );
      assert.match(
        res.stdout,
        /2\. verify dark reskin \(--mode reskin --strict\) -> exit 0 \(gate=pass, theme=dark, regionIoU=[0-9.]+, wcagAA=[0-9.]+:1\)/
      );
      assert.match(
        res.stdout,
        /3\. verify bad-contrast reskin \(--mode reskin --strict\) \+ diagnose --brief -> exit 1 \(category=COLOR_CONTRAST_FAIL, worstContrast=[0-9.]+:1, violations=\d+\)/
      );
      assert.match(
        res.stdout,
        /4\. web_route responsiveViewports \(mobile\/tablet\/desktop\) -> \/broken-mobile exit 1 \(failed=mobile,tablet, HORIZONTAL_OVERFLOW\+MISSING_VIEWPORT_META\), \/responsive exit 0 \(viewports=3\/3\)/
      );
      assert.match(
        res.stdout,
        /5\. verify mixed contract \(--mode functional --strict\) -> exit 0 \(gate=pass, visualSkipped=3, behavioralPassed=2\/2\)/
      );

      assertNoLeaks(
        [
          { label: "example stdout", content: res.stdout },
          { label: "example stderr", content: res.stderr }
        ],
        ["vault-reskin-wcag-canary", ".vibecode-vault", "holdouts.json"]
      );

      assert.equal(
        fs.existsSync(path.join(exDir, ".vibecode")),
        false,
        "must leave zero .vibecode/ inside examples/reskin-wcag-responsive"
      );
      assert.deepEqual(listFilesSorted(exDir), beforeFiles, "must leave zero extra files in example dir");
      assert.equal(
        fs.existsSync(path.join(spawnCwd, ".vibecode")),
        false,
        "must leave zero .vibecode/ in caller cwd"
      );
      assert.deepEqual(listFilesSorted(spawnCwd), [], "must leave zero residue in caller cwd");
    } finally {
      cleanupDir(spawnCwd);
    }
  }
);

test(
  "dogfood CLI: --mode structural, invalid --mode exit 2 (CONFIG_INVALID), and --cache isolation across modes",
  { timeout: 60000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-reskin-cli-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-reskin-cli-canary-8204";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const env = { ...process.env, VIBECODE_VAULT_DIR: vaultDir };
    const { refLightPath, candDarkAccessiblePath } = writeCardFixtures(path.join(tempRoot, "fixtures"));

    try {
      const ingestRes = await runCliAsync<{ ok: boolean; invariants: number }>(
        ["ingest", "--domain", "image", "--source", refLightPath, "--name", "cli-reskin-card", "--force"],
        workDir,
        env
      );
      assert.equal(ingestRes.status, 0, ingestRes.stderr + ingestRes.stdout);
      assert.equal(ingestRes.json?.invariants, 3);

      // 1. Invalid --mode rejects cleanly with exit 2 and CONFIG_INVALID
      const badMode = await runCliAsync<{ ok: boolean; error?: { code?: string; message?: string } }>(
        ["verify", "--target", candDarkAccessiblePath, "--mode", "bogus"],
        workDir,
        env
      );
      assert.equal(badMode.status, 2, `expected exit 2 for --mode bogus, got ${badMode.status}\n${badMode.stdout}\n${badMode.stderr}`);
      const badModeText = badMode.stdout + "\n" + badMode.stderr;
      assert.match(badModeText, /CONFIG_INVALID/);
      assert.match(badModeText, /bogus/);

      // 2. --mode structural --strict skips image_perceptual without ADAPTER_MISSING and passes dark reskin layout IoU
      const structuralRes = await runCliAsync<ParityReport>(
        ["verify", "--target", candDarkAccessiblePath, "--mode", "structural", "--strict"],
        workDir,
        env
      );
      assert.equal(structuralRes.status, 0, structuralRes.stderr + structuralRes.stdout);
      assert.equal(structuralRes.json?.gate.passed, true);
      const stPerc = structuralRes.json?.results.find((r) => r.id === "inv-img-perceptual");
      assert.ok(stPerc);
      assert.equal(stPerc.status, "skipped");
      assert.equal(stPerc.diagnostic, undefined);
      assert.match(stPerc.reason ?? "", /structural/i);
      const stLayout = structuralRes.json?.results.find((r) => r.id === "inv-img-layout");
      assert.ok(stLayout && stLayout.status === "pass");
      assert.equal(stLayout.metrics?.paletteSimilarity, undefined);

      // 3. Replay cache isolation: --mode reskin with --cache must never read or poison default --mode exact cache
      const exact1 = await runCliAsync<ParityReport>(
        ["verify", "--target", refLightPath, "--mode", "exact", "--strict", "--cache"],
        workDir,
        env
      );
      assert.equal(exact1.status, 0, exact1.stderr + exact1.stdout);

      const exact2 = await runCliAsync<ParityReport>(
        ["verify", "--target", refLightPath, "--mode", "exact", "--strict", "--cache"],
        workDir,
        env
      );
      assert.equal(exact2.status, 0, exact2.stderr + exact2.stdout);
      assert.equal(exact2.json?.results.some((r) => r.metrics?.cached === true), true);

      const reskinCached = await runCliAsync<ParityReport>(
        ["verify", "--target", refLightPath, "--mode", "reskin", "--strict", "--cache"],
        workDir,
        env
      );
      assert.equal(reskinCached.status, 0, reskinCached.stderr + reskinCached.stdout);
      assert.equal(reskinCached.json?.results.some((r) => r.metrics?.cached === true), false);
      assert.equal(reskinCached.json?.results.some((r) => r.metrics?.wcagAudit !== undefined), true);

      assertNoLeaks(
        [
          { label: "badMode output", content: badModeText },
          { label: "structural stdout", content: structuralRes.stdout },
          { label: "reskinCached stdout", content: reskinCached.stdout },
          { label: "last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") },
          { label: "report.html", content: fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8") }
        ],
        [vaultCanary, ".vibecode-vault", "holdouts.json"]
      );
    } finally {
      cleanupDir(tempRoot);
    }
  }
);

test(
  "dogfood MCP: dist/cli.js mcp stdio JSON-RPC 2.0 exercises vibecode_verify mode (exact/reskin/functional/bogus), responsiveViewports, and vibecode_diagnose COLOR_CONTRAST_FAIL",
  { timeout: 60000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vca-reskin-mcp-e2e-"));
    const workDir = path.join(tempRoot, "workspace");
    const vaultCanary = "vault-reskin-mcp-canary-9351";
    const vaultDir = path.join(tempRoot, vaultCanary);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const { refLightPath, candDarkAccessiblePath, candDarkBadContrastPath } = writeCardFixtures(
      path.join(tempRoot, "fixtures")
    );
    const server = await startLocalWebServer();
    const mcp = startMcp({ cwd: workDir, env: { VIBECODE_VAULT_DIR: vaultDir } });

    try {
      // 1. JSON-RPC 2.0 initialize handshake + tools/list mode enum check
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "reskin-responsive-e2e", version: "1.0.0" }
      })) as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string; version: string };
          capabilities: { tools: unknown };
        };
      };
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "vibecode-anything");
      assert.ok(init.result.capabilities.tools);
      mcp.notify("notifications/initialized");

      const listRes = (await mcp.request("tools/list")) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { enum?: string[] }> } }> };
      };
      const verifyTool = listRes.result.tools.find((t) => t.name === "vibecode_verify");
      assert.ok(verifyTool, "expected vibecode_verify tool in tools/list");
      assert.deepEqual(verifyTool.inputSchema.properties?.mode?.enum, ["exact", "structural", "functional", "reskin"]);

      // 2. Ingest ref-light.png via MCP vibecode_ingest
      const ingestRes = (await mcp.request("tools/call", {
        name: "vibecode_ingest",
        arguments: { domain: "image", source: refLightPath, name: "mcp-reskin-card", force: true }
      })) as { result: { isError?: boolean; structuredContent: { ok: boolean; domain: string; invariants: number } } };
      assert.equal(ingestRes.result.isError, undefined, `MCP ingest failed: ${JSON.stringify(ingestRes)}`);
      assert.equal(ingestRes.result.structuredContent.ok, true);
      assert.equal(ingestRes.result.structuredContent.domain, "image");
      assert.equal(ingestRes.result.structuredContent.invariants, 3);

      // 3. vibecode_verify with mode: "exact" (strict: true) fails on dark-mode reskin
      const exactVerify = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: candDarkAccessiblePath, mode: "exact", strict: true }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(exactVerify.result.isError, undefined);
      assert.equal(exactVerify.result.structuredContent.gate.passed, false);
      assert.equal(exactVerify.result.structuredContent.gate.status, "fail");
      const exactPerc = exactVerify.result.structuredContent.results.find((r) => r.id === "inv-img-perceptual");
      assert.ok(exactPerc && exactPerc.status === "fail");

      // 4. vibecode_verify with mode: "reskin" (strict: true) passes accessible dark-mode reskin
      const reskinPass = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: candDarkAccessiblePath, mode: "reskin", strict: true }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(reskinPass.result.isError, undefined);
      assert.equal(reskinPass.result.structuredContent.gate.passed, true);
      assert.equal(reskinPass.result.structuredContent.gate.status, "pass");

      // 5. vibecode_verify with mode: "reskin" (strict: true) fails low-contrast dark-mode reskin
      const reskinFail = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: candDarkBadContrastPath, mode: "reskin", strict: true }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(reskinFail.result.isError, undefined);
      assert.equal(reskinFail.result.structuredContent.gate.passed, false);
      const badPerc = reskinFail.result.structuredContent.results.find((r) => r.id === "inv-img-perceptual");
      assert.ok(badPerc && badPerc.status === "fail");
      assert.ok((badPerc.failures ?? []).some((f) => /WCAG\s+AA\s+contrast/i.test(f)));
      assert.match(badPerc.repro ?? "", /--mode reskin/);

      // 6. vibecode_diagnose (full & briefOnly) classifies COLOR_CONTRAST_FAIL
      const diagFull = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: false }
      })) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: DiagnosisReport & { tool: string };
        };
      };
      assert.equal(diagFull.result.isError, undefined);
      const diagData = diagFull.result.structuredContent;
      assert.equal(diagData.tool, "vibecode_diagnose");
      assert.equal(diagData.ok, false);
      assert.ok(diagData.totalDiagnosed >= 1);
      assert.ok((diagData.categoryCounts.COLOR_CONTRAST_FAIL ?? 0) >= 1);
      assert.equal(
        diagData.items.every((i) => i.category === "COLOR_CONTRAST_FAIL"),
        true,
        `expected COLOR_CONTRAST_FAIL items, got ${JSON.stringify(diagData.items.map((i) => i.category))}`
      );
      assert.deepEqual(JSON.parse(diagFull.result.content[0]?.text ?? "{}"), diagData);

      const diagBrief = (await mcp.request("tools/call", {
        name: "vibecode_diagnose",
        arguments: { briefOnly: true, maxBriefChars: 900 }
      })) as {
        result: {
          isError?: boolean;
          structuredContent: { ok: boolean; tool: string; repairBrief: string; items?: unknown };
        };
      };
      assert.equal(diagBrief.result.isError, undefined);
      assert.equal(diagBrief.result.structuredContent.ok, false);
      assert.equal(diagBrief.result.structuredContent.items, undefined);
      assert.match(diagBrief.result.structuredContent.repairBrief, /COLOR_CONTRAST_FAIL/);
      assert.ok(diagBrief.result.structuredContent.repairBrief.length <= 900);

      // 7. Reject invalid mode: "bogus" cleanly with CONFIG_INVALID
      const invalidMode = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: { target: candDarkAccessiblePath, mode: "bogus", noReport: true }
      })) as {
        result: { isError?: boolean; structuredContent: { error?: { code?: string; message?: string } } };
      };
      assert.equal(invalidMode.result.isError, true);
      assert.equal(invalidMode.result.structuredContent.error?.code, "CONFIG_INVALID");
      assert.match(invalidMode.result.structuredContent.error?.message ?? "", /bogus/);

      // 8. Expand contract with web_route responsiveViewports + http health and verify mode: "functional" & responsiveViewports over MCP
      const contractPath = path.join(workDir, ".vibecode", "contract.json");
      const baseImageContract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as ContractV02;
      fs.writeFileSync(
        contractPath,
        JSON.stringify(buildMixedVisualBehavioralContract(baseImageContract), null, 2) + "\n",
        "utf8"
      );

      // 8a. /broken-mobile fails responsiveViewports over MCP
      const mcpBrokenMobile = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          target: server.url,
          mode: "functional",
          strict: true,
          invariantIds: ["inv-img-dimensions", "inv-img-perceptual", "inv-web-broken-mobile"]
        }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(mcpBrokenMobile.result.isError, undefined);
      assert.equal(mcpBrokenMobile.result.structuredContent.gate.passed, false);
      const brokenMobileResult = mcpBrokenMobile.result.structuredContent.results.find(
        (r) => r.id === "inv-web-broken-mobile"
      );
      assert.ok(brokenMobileResult && brokenMobileResult.status === "fail");
      assert.ok((brokenMobileResult.failures ?? []).some((f) => /responsive \[mobile\] HORIZONTAL_OVERFLOW:/i.test(f)));
      assert.ok((brokenMobileResult.failures ?? []).some((f) => /responsive \[mobile\] MISSING_VIEWPORT_META:/i.test(f)));

      // 8b. mode: "functional" skips all 3 visual image invariants while passing /responsive + /api/health
      const mcpFunctionalPass = (await mcp.request("tools/call", {
        name: "vibecode_verify",
        arguments: {
          target: server.url,
          mode: "functional",
          strict: true,
          invariantIds: [
            "inv-img-dimensions",
            "inv-img-layout",
            "inv-img-perceptual",
            "inv-web-responsive",
            "inv-api-health"
          ]
        }
      })) as { result: { isError?: boolean; structuredContent: ParityReport } };
      assert.equal(mcpFunctionalPass.result.isError, undefined);
      assert.equal(mcpFunctionalPass.result.structuredContent.gate.passed, true);
      assert.equal(mcpFunctionalPass.result.structuredContent.gate.status, "pass");
      const skippedVisuals = mcpFunctionalPass.result.structuredContent.results.filter(
        (r) => r.type === "image_layout" || r.type === "image_perceptual"
      );
      const passedBehavioral = mcpFunctionalPass.result.structuredContent.results.filter(
        (r) => r.type === "web_route" || r.type === "http"
      );
      assert.equal(skippedVisuals.length, 3);
      assert.equal(
        skippedVisuals.every(
          (r) => r.status === "skipped" && r.reason === "Skipped in functional verification mode"
        ),
        true
      );
      assert.equal(passedBehavioral.length, 2);
      assert.equal(passedBehavioral.every((r) => r.status === "pass"), true);

      // 9. Confirm zero vault path leaks across MCP stdout/stderr & generated artifacts
      assertNoLeaks(
        [
          { label: "MCP stdout JSON-RPC transcript", content: mcp.rawTranscript() },
          { label: "MCP stderr", content: mcp.stderr() },
          { label: ".vibecode/last-report.json", content: fs.readFileSync(path.join(workDir, ".vibecode", "last-report.json"), "utf8") },
          { label: ".vibecode/report.html", content: fs.readFileSync(path.join(workDir, ".vibecode", "report.html"), "utf8") }
        ],
        [vaultCanary, ".vibecode-vault", "holdouts.json"]
      );
    } finally {
      await mcp.close();
      await server.close();
      cleanupDir(tempRoot);
    }
  }
);
