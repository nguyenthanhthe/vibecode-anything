import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { evaluateAntiCheat } from "../dist/core/anti-cheat.js";
import { createCdpPlaywright } from "../dist/core/cdp-browser.js";
import { loadPlaywright } from "../dist/core/adapters.js";
import { isInsideVaultDirectory } from "../dist/core/security.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { ingest as ingestWeb, extractInteractiveLandmarks } from "../dist/ingestors/web.js";
import { ingest as ingestMcp } from "../dist/ingestors/mcp.js";
import { ingest as ingestStream } from "../dist/ingestors/stream.js";
import { ingestFromHar } from "../dist/ingestors/trace.js";
import { verifyInvariant as verifyWebInvariant } from "../dist/oracles/web.js";
import { verifyInvariant as verifyMcpInvariant } from "../dist/oracles/mcp.js";
import { verifyContract, verifyInvariant } from "../dist/oracles/index.js";
import { lockProject } from "../dist/discovery/lock.js";
import { readHoldouts } from "../dist/core/store.js";
import { createMcpServer } from "../dist/mcp/server.js";
import type {
  Invariant,
  InvariantResult,
  McpClient,
  PlaywrightLike,
  PlaywrightPageLike
} from "../dist/core/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliAsync(
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv }
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function startServer(
  handler: http.RequestListener
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

interface FakeEl {
  tagName: string;
  textContent: string;
  attrs: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
}

function makeFakePage(opts: {
  title?: string;
  bodyText?: string;
  status?: number;
  elements?: FakeEl[];
  landmarks?: Array<{ tag: string; text: string }>;
}): PlaywrightPageLike {
  const elements = (opts.elements || []).map((e) => ({
    tagName: e.tagName,
    textContent: e.textContent,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(e.attrs, name) ? e.attrs[name] : null;
    },
    getBoundingClientRect() {
      return e.rect;
    }
  }));
  const landmarks = opts.landmarks || [{ tag: "h1", text: opts.title || "App" }];
  return {
    async goto() {
      return { status: () => opts.status ?? 200, headers: () => ({ "content-type": "text/html" }) };
    },
    async title() {
      return opts.title ?? "App";
    },
    async $$eval(selector: string, fn: (nodes: unknown[]) => unknown) {
      if (selector.includes('a[class*="button"]')) {
        return fn(elements);
      }
      if (selector === "a[href]") {
        return [];
      }
      return fn(
        landmarks.map((l) => ({
          tagName: l.tag.toUpperCase(),
          textContent: l.text
        }))
      );
    },
    async $eval(_selector: string, fn: (node: unknown) => unknown) {
      const prevWin = (globalThis as { window?: unknown }).window;
      (globalThis as { window?: unknown }).window = { innerWidth: 1280, innerHeight: 720 };
      try {
        return fn({ getBoundingClientRect: () => ({ x: 10, y: 10, width: 200, height: 40 }) });
      } finally {
        if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
        else (globalThis as { window?: unknown }).window = prevWin;
      }
    },
    async evaluate<T>(fn: () => T): Promise<T> {
      const prevDoc = (globalThis as { document?: unknown }).document;
      (globalThis as { document?: unknown }).document = {
        body: { innerText: opts.bodyText ?? "", textContent: opts.bodyText ?? "" }
      };
      try {
        return fn();
      } finally {
        if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
        else (globalThis as { document?: unknown }).document = prevDoc;
      }
    },
    async screenshot() {
      return Buffer.alloc(0);
    },
    async close() {}
  } as unknown as PlaywrightPageLike;
}

function makeMockPw(pageFactory: (url?: string) => PlaywrightPageLike): PlaywrightLike {
  return {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() {
                return pageFactory();
              },
              async close() {}
            };
          },
          async newPage() {
            return pageFactory();
          },
          async close() {}
        };
      }
    }
  };
}

// 1. BUG-W1: href-less <a class="restart-button"> classified as button, matches <a role="button"> and <button>
test("BUG-W1: href-less button-styled <a> classifies as role=button and matches accessible button targets", async () => {
  const upstreamPage = makeFakePage({
    title: "2048",
    bodyText: "2048 New Game",
    elements: [
      {
        tagName: "A",
        textContent: "New Game",
        attrs: { class: "restart-button" },
        rect: { x: 10, y: 10, width: 100, height: 36 }
      },
      {
        tagName: "A",
        textContent: "How to play",
        attrs: { href: "#how-to-play" },
        rect: { x: 10, y: 60, width: 100, height: 24 }
      }
    ]
  });

  const extracted = await extractInteractiveLandmarks(upstreamPage);
  const newGame = extracted.find((l) => l.name === "New Game");
  const howTo = extracted.find((l) => l.name === "How to play");
  assert.ok(newGame, "expected New Game landmark");
  assert.equal(newGame.role, "button", "href-less <a> must not be classified as link");
  assert.equal(howTo?.role, "link", "<a> with href must remain link");

  const routeInv: Invariant = {
    id: "inv-web-route",
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: "root",
    tags: ["web"],
    sourceId: "src-1",
    input: { path: "/" },
    expected: { status: 200, titleContains: "2048", interactiveLandmarks: extracted },
    tolerance: {}
  };

  const targetAriaAnchor = makeMockPw(() =>
    makeFakePage({
      title: "2048",
      bodyText: "2048 New Game",
      elements: [
        {
          tagName: "A",
          textContent: "New Game",
          attrs: { class: "restart-button", role: "button", tabindex: "0" },
          rect: { x: 10, y: 10, width: 100, height: 36 }
        },
        {
          tagName: "A",
          textContent: "How to play",
          attrs: { href: "#how-to-play" },
          rect: { x: 10, y: 60, width: 100, height: 24 }
        }
      ]
    })
  );
  const resAnchor = await verifyWebInvariant(routeInv, { target: "http://127.0.0.1:4001" }, { playwright: targetAriaAnchor });
  assert.equal(resAnchor.status, "pass", `expected <a role=button> to pass: ${JSON.stringify(resAnchor.failures)}`);

  const targetNativeButton = makeMockPw(() =>
    makeFakePage({
      title: "2048",
      bodyText: "2048 New Game",
      elements: [
        {
          tagName: "BUTTON",
          textContent: "New Game",
          attrs: { class: "restart-button", type: "button" },
          rect: { x: 10, y: 10, width: 100, height: 36 }
        },
        {
          tagName: "A",
          textContent: "How to play",
          attrs: { href: "#how-to-play" },
          rect: { x: 10, y: 60, width: 100, height: 24 }
        }
      ]
    })
  );
  const resButton = await verifyWebInvariant(routeInv, { target: "http://127.0.0.1:4001" }, { playwright: targetNativeButton });
  assert.equal(resButton.status, "pass", `expected <button> to pass: ${JSON.stringify(resButton.failures)}`);
});

// 2. BUG-W2: web ingestor emits referenceOutputHash and anti-cheat never false-positives on / layout vs /index.html alias
test("BUG-W2: ingestWeb records referenceOutputHash and / layout vs /index.html alias does not false-trigger STUB_CONSTANT_OUTPUT", async () => {
  const srv = await startServer((req, res) => {
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Calc</title></head><body><h1>Calc</h1><p>0</p></body></html>");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found");
  });
  const dir = mkTmp("vc-p3-w2-");
  try {
    const mockPw = makeMockPw(() => makeFakePage({ title: "Calc", bodyText: "Calc\n0" }));
    const res = await ingestWeb(
      { source: srv.url, routes: ["/"], holdoutRoutes: ["/index.html"], cwd: dir },
      { playwright: mockPw }
    );
    const routeInv = res.invariants.find((i) => i.id === "inv-web-route");
    const layoutInv = res.invariants.find((i) => i.id === "inv-web-route-layout");
    const holdoutAlias = res.invariants.find((i) => i.holdout === true && i.input.path === "/index.html");
    const holdout404 = res.invariants.find((i) => i.id === "inv-web-holdout-404");

    assert.ok(routeInv?.expected.referenceOutputHash, "routeInv must record referenceOutputHash");
    assert.ok(layoutInv?.expected.referenceOutputHash, "layoutInv must record referenceOutputHash");
    assert.ok(holdoutAlias?.expected.referenceOutputHash, "holdout alias must record referenceOutputHash");
    assert.ok(holdout404?.expected.referenceOutputHash, "404 holdout must record referenceOutputHash");
    assert.equal(layoutInv.expected.referenceOutputHash, holdoutAlias.expected.referenceOutputHash);
    assert.notEqual(routeInv.expected.referenceOutputHash, holdout404.expected.referenceOutputHash);

    // Even if soft layout fails IoU on a clean rewrite, matching referenceOutputHash across alias must remain clean
    const sameCandHash = "a".repeat(64);
    const acSoftFail = evaluateAntiCheat(
      [layoutInv, holdoutAlias],
      [
        { id: layoutInv.id, type: "web_route", severity: "soft", status: "fail", score: 0.59, failures: ["layoutIoU"], metrics: { candidateOutputHash: sameCandHash } },
        { id: holdoutAlias.id, type: "web_route", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: sameCandHash } }
      ]
    );
    assert.equal(acSoftFail.status, "clean", `unexpected anti-cheat on soft layout fail: ${JSON.stringify(acSoftFail)}`);

    // Legacy contract (no referenceOutputHash): passing layout (with boundingBoxes) vs passing alias route must be subset-compatible
    const legacyLayout: Invariant = { ...layoutInv, expected: { status: 200, boundingBoxes: layoutInv.expected.boundingBoxes } };
    const legacyAlias: Invariant = { ...holdoutAlias, expected: { status: 200, titleContains: "Calc", landmarks: holdoutAlias.expected.landmarks } };
    const acLegacy = evaluateAntiCheat(
      [legacyLayout, legacyAlias],
      [
        { id: legacyLayout.id, type: "web_route", severity: "soft", status: "pass", score: 0.92, metrics: { candidateOutputHash: sameCandHash } },
        { id: legacyAlias.id, type: "web_route", severity: "hard", status: "pass", score: 1, metrics: { candidateOutputHash: sameCandHash } }
      ]
    );
    assert.equal(acLegacy.status, "clean", `unexpected legacy anti-cheat: ${JSON.stringify(acLegacy)}`);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 3. BUG-W3: createCdpPlaywright caches singleton per executablePath so browserPool hits 100%
test("BUG-W3: createCdpPlaywright and loadPlaywright return cached singleton for browserPool reuse", async () => {
  const dir = mkTmp("vc-p3-w3-");
  try {
    const fakeBrowserA = path.join(dir, "chrome-a.exe");
    const fakeBrowserB = path.join(dir, "chrome-b.exe");
    const a1 = createCdpPlaywright(fakeBrowserA);
    const a2 = createCdpPlaywright(path.join(dir, ".", "chrome-a.exe"));
    const b1 = createCdpPlaywright(fakeBrowserB);
    assert.strictEqual(a1, a2, "createCdpPlaywright must reuse singleton for same resolved path");
    assert.notStrictEqual(a1, b1, "different browser executable paths must use distinct singletons");

    const loaded1 = await loadPlaywright({
      cwd: dir,
      globalRoot: null,
      env: { ...process.env, VIBECODE_DISABLE_CDP: "0" },
      findSystemBrowser: () => ({ path: fakeBrowserA, name: "Chrome" })
    });
    const loaded2 = await loadPlaywright({
      cwd: dir,
      globalRoot: null,
      env: { ...process.env, VIBECODE_DISABLE_CDP: "0" },
      findSystemBrowser: () => ({ path: fakeBrowserA, name: "Chrome" })
    });
    assert.ok(loaded1);
    assert.strictEqual(loaded1, loaded2, "loadPlaywright must return same CDP object reference across calls");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 4. BUG-W4 + minor web polish: aligned fetch/CDP hash, backend="cdp", ADAPTER_MISSING hint, opaque web holdouts
test("BUG-W4: fetch fast-path vs browser hash match on constant-HTML stub, backend=cdp, updated hint, opaque web holdouts", async () => {
  const stubHtml = "<html><head><title>Stub</title></head><body><h1>Stub</h1><p>Hello</p></body></html>";
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(stubHtml);
  });
  const dir = mkTmp("vc-p3-w4-");
  try {
    const mockPw = makeMockPw(() => makeFakePage({ title: "Stub", bodyText: "Stub\nHello", status: 200 }));
    const rootInv: Invariant = {
      id: "inv-web-route",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "root",
      tags: ["web"],
      sourceId: "src-1",
      input: { path: "/" },
      expected: { status: 200, titleContains: "Real App" },
      tolerance: {}
    };
    const notFoundInv: Invariant = {
      id: "inv-web-holdout-404",
      domain: "web",
      type: "web_route",
      severity: "hard",
      holdout: true,
      holdoutHint: "404 Not Found status handling",
      description: "404",
      tags: ["web", "holdout"],
      sourceId: "src-1",
      input: { path: "/__vibecode_not_found_probe__" },
      expected: { status: 404 },
      tolerance: {}
    };
    const contract = makeDefaultContract({ name: "stub-web", domain: "web", source: srv.url });
    contract.invariants = [rootInv, notFoundInv];
    const report = await verifyContract(
      contract,
      { target: srv.url, cwd: dir, skipWorkspaceHoldouts: true },
      { playwright: mockPw }
    );
    assert.equal(report.antiCheat?.status, "suspected", `expected STUB_CONSTANT_OUTPUT, got ${JSON.stringify(report.antiCheat)}`);
    assert.ok(report.antiCheat?.reasons.some((r) => r.startsWith("STUB_CONSTANT_OUTPUT:")));

    // backend="cdp" when playwright instance came from createCdpPlaywright
    const cdpPw = createCdpPlaywright(path.join(dir, "fake-cdp-chrome.exe"));
    const cdpOutcome = await verifyWebInvariant(
      rootInv,
      { target: srv.url, cwd: dir },
      {
        playwright: cdpPw,
        getSharedBrowser: async () => await mockPw.chromium.launch()
      }
    );
    assert.equal(cdpOutcome.metrics?.backend, "cdp");

    // ADAPTER_MISSING hint mentions Chrome/Edge
    const flowInv: Invariant = {
      id: "inv-web-flow",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "flow",
      tags: ["web"],
      sourceId: "src-1",
      input: { startPath: "/", steps: [] },
      expected: {},
      tolerance: {}
    };
    await assert.rejects(
      () => verifyWebInvariant(flowInv, { target: srv.url, cwd: dir }, { playwright: null }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string; installHint?: string; details?: { installHint?: string } };
        assert.equal(e.code, "ADAPTER_MISSING");
        const hint = String(e.installHint ?? e.details?.installHint ?? "");
        assert.match(hint, /Chrome|Edge/i, `expected Chrome/Edge in installHint, got: ${hint}`);
        assert.match(String(e.message), /CDP|Chrome|Edge/i, `expected CDP/Chrome/Edge in message, got: ${e.message}`);
        return true;
      }
    );

    // Opaque web holdout IDs and hints (zero route path leakage)
    const ing = await ingestWeb(
      { source: srv.url, routes: ["/"], holdoutRoutes: ["/secret-admin", "/index.html"], cwd: dir },
      { playwright: null }
    );
    const explicitHoldouts = ing.invariants.filter((i) => i.holdout === true && i.id !== "inv-web-holdout-404");
    assert.equal(explicitHoldouts.length, 2);
    for (const h of explicitHoldouts) {
      assert.equal(h.id.includes("secret-admin"), false, `holdout id leaked path: ${h.id}`);
      assert.equal(h.id.includes("index-html"), false, `holdout id leaked path: ${h.id}`);
      assert.equal(String(h.holdoutHint || "").includes("/secret-admin"), false, `hint leaked path: ${h.holdoutHint}`);
      assert.equal(String(h.holdoutHint || "").includes("/index.html"), false, `hint leaked path: ${h.holdoutHint}`);
    }
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 5. MCP P0: Probe 8d preserves normal startup/ping timeout and applies 800ms ONLY to sendRawFrame + honors allowSilentDrop
test("MCP-P0: probe 8d uses rawTimeoutMs=800 without clamping initialize/ping and honors allowSilentDrop", async () => {
  const mkClient = (record?: {
    clientTimeoutMs?: number;
    rawTimeoutMs?: number;
    pingTimeoutMs?: number;
  }): McpClient => ({
    async initialize() {
      return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0" }, durationMs: 5 };
    },
    async ping(opts?: { timeoutMs?: number }) {
      if (record) record.pingTimeoutMs = opts?.timeoutMs;
      return { ok: true, durationMs: 2 };
    },
    async listTools() {
      return { tools: [], durationMs: 2 };
    },
    async listResources() {
      return { resources: [], durationMs: 2 };
    },
    async listPrompts() {
      return { prompts: [], durationMs: 2 };
    },
    async callTool() {
      return { error: { code: -32602, message: "unknown" }, durationMs: 2 };
    },
    async readResource() {
      return { error: { code: -32602, message: "none" }, durationMs: 2 };
    },
    async getPrompt() {
      return { error: { code: -32602, message: "none" }, durationMs: 2 };
    },
    async sendRequest() {
      return { error: { code: -32601, message: "not found" }, durationMs: 2 };
    },
    async sendRawFrame(_frame: string, opts?: { timeoutMs?: number }) {
      if (record) record.rawTimeoutMs = opts?.timeoutMs;
      return { closedEarly: false, timedOut: true, durationMs: 800 };
    },
    getStdoutHygiene() {
      return { clean: true, garbageLines: 0, garbageBytes: 0, samples: [], prototypePollutionAttempted: false };
    },
    getStderrTail() {
      return "";
    },
    getFraming() {
      return "ndjson";
    },
    isAlive() {
      return true;
    },
    async close() {}
  } as unknown as McpClient);

  const dir = mkTmp("vc-p3-mcp8d-");
  try {
    const ing = await ingestMcp(
      { source: `${JSON.stringify(process.execPath)} -e ""`, cwd: dir, timeoutMs: 7000 } as never,
      { mcpClientFactory: async () => mkClient(), timeoutMs: 7000 }
    );
    const inv8d = ing.invariants.find((i) => i.id === "inv-mcp-holdout-malformed-json");
    assert.ok(inv8d, "expected 8d invariant");
    assert.equal(inv8d.input.rawTimeoutMs, 800, "expected rawTimeoutMs=800");
    assert.notEqual(inv8d.input.timeoutMs, 800, "input.timeoutMs must NOT be clamped to 800ms");
    assert.equal(inv8d.expected.allowSilentDrop, true);

    const rec: { clientTimeoutMs?: number; rawTimeoutMs?: number; pingTimeoutMs?: number } = {};
    const passRes = await verifyMcpInvariant(
      inv8d,
      { target: `${JSON.stringify(process.execPath)} -e ""`, cwd: dir },
      {
        mcpClientFactory: async (opts) => {
          rec.clientTimeoutMs = opts.timeoutMs;
          return mkClient(rec);
        }
      }
    );
    assert.equal(passRes.status, "pass", JSON.stringify(passRes.failures));
    assert.equal(rec.rawTimeoutMs, 800, "sendRawFrame should receive 800ms");
    assert.ok(rec.clientTimeoutMs === undefined || rec.clientTimeoutMs >= 5000, `client timeout clamped: ${rec.clientTimeoutMs}`);

    // When allowSilentDrop is explicitly false and sendRawFrame times out, verify fails
    const strictRawInv: Invariant = {
      ...inv8d,
      expected: { allowSilentDrop: false, mustSurviveAfter: true, requireCleanStdout: false }
    };
    const failRes = await verifyMcpInvariant(
      strictRawInv,
      { target: `${JSON.stringify(process.execPath)} -e ""`, cwd: dir },
      { mcpClientFactory: async () => mkClient() }
    );
    assert.equal(failRes.status, "fail", "allowSilentDrop=false must fail when raw frame times out");

    // Legacy contract with input.timeoutMs=800 (no rawTimeoutMs) also must not clamp client startup timeout
    const legacyRec: { clientTimeoutMs?: number; rawTimeoutMs?: number } = {};
    const legacyInv: Invariant = {
      ...inv8d,
      input: { op: "raw", rawFrame: "{bad\n", timeoutMs: 800 }
    };
    const legacyRes = await verifyMcpInvariant(
      legacyInv,
      { target: `${JSON.stringify(process.execPath)} -e ""`, cwd: dir },
      {
        mcpClientFactory: async (opts) => {
          legacyRec.clientTimeoutMs = opts.timeoutMs;
          return mkClient(legacyRec);
        }
      }
    );
    assert.equal(legacyRes.status, "pass");
    assert.equal(legacyRec.rawTimeoutMs, 800);
    assert.ok(legacyRec.clientTimeoutMs === undefined || legacyRec.clientTimeoutMs >= 5000, `legacy client timeout clamped: ${legacyRec.clientTimeoutMs}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 6. MCP P1: --holdout-probes holdout-probes.json outside any vault succeeds; inside vault blocked
test("MCP-P1: isInsideVaultDirectory and CLI --holdout-probes allow holdout-probes.json outside vault but block inside vault", () => {
  const dir = mkTmp("vc-p3-vault-");
  const vaultDir = mkTmp("vc-p3-vroot-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    const externalProbes = path.join(dir, "holdout-probes.json");
    const insideVaultProbes = path.join(vaultDir, "ws1", "holdout-probes.json");
    const legacyWsHoldout = path.join(dir, ".vibecode", "holdouts.json");
    fs.mkdirSync(path.dirname(insideVaultProbes), { recursive: true });
    fs.writeFileSync(externalProbes, JSON.stringify([["--secret-ok"]]), "utf8");
    fs.writeFileSync(insideVaultProbes, JSON.stringify([["--secret-bad"]]), "utf8");

    assert.equal(isInsideVaultDirectory(externalProbes), false, "holdout-probes.json outside vault must be allowed");
    assert.equal(isInsideVaultDirectory(insideVaultProbes), true, "path inside VIBECODE_VAULT_DIR must be blocked");
    assert.equal(isInsideVaultDirectory(path.join(os.homedir(), ".vibecode-vault", "abc", "holdouts.json")), true);
    assert.equal(isInsideVaultDirectory(legacyWsHoldout), true, "legacy .vibecode/holdouts.json must stay blocked");

    const cliScript = path.join(dir, "tool.mjs");
    fs.writeFileSync(cliScript, 'console.log(process.argv.slice(2).join(" ") || "ok");\n', "utf8");
    const srcCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(cliScript)}`;

    const okRun = spawnSync(
      process.execPath,
      [CLI_PATH, "ingest", "--domain", "cli", "--source", srcCmd, "--holdout-probes", "holdout-probes.json", "--no-spec"],
      { cwd: dir, env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir }, encoding: "utf8" }
    );
    assert.equal(okRun.status, 0, `expected exit 0 for external holdout-probes.json: ${okRun.stdout}\n${okRun.stderr}`);

    const blockedRun = spawnSync(
      process.execPath,
      [CLI_PATH, "ingest", "--domain", "cli", "--source", srcCmd, "--holdout-probes", insideVaultProbes, "--force", "--no-spec"],
      { cwd: dir, env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir }, encoding: "utf8" }
    );
    assert.notEqual(blockedRun.status, 0, "expected inside-vault --holdout-probes to be rejected");
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

// 7 & 8. API/Stream P1: cmdLock honors --flow AND compare --flow accepts JSON arrays
test("API-P1: lock --flow persists workflow invariants and compare --flow accepts JSON arrays", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/ping") return res.end(JSON.stringify({ ok: true }));
    if (req.url === "/items") return res.end(JSON.stringify({ items: [1, 2] }));
    res.end(JSON.stringify({ route: req.url }));
  });
  const dir = mkTmp("vc-p3-flow-");
  const vaultDir = mkTmp("vc-p3-flow-vault-");
  try {
    const flowArray = [
      {
        id: "inv-wf-ping",
        description: "ping flow",
        steps: [{ id: "step-ping", method: "GET", path: "/ping", expect: { status: 200, jsonSubset: { ok: true } } }]
      },
      {
        id: "inv-wf-items",
        description: "items flow",
        steps: [{ id: "step-items", method: "GET", path: "/items", expect: { status: 200, jsonSubset: { items: [1, 2] } } }]
      }
    ];
    const flowFile = path.join(dir, "flows.json");
    fs.writeFileSync(flowFile, JSON.stringify(flowArray), "utf8");

    // 7a. Programmatic lockProject({ flow })
    const progDir = path.join(dir, "prog");
    fs.mkdirSync(progDir, { recursive: true });
    const lockRes = await lockProject({
      cwd: progDir,
      domain: "api",
      source: srv.url,
      flow: flowArray as never,
      noVerify: true,
      noSpec: true
    });
    assert.equal(lockRes.ok, true);
    const progContract = JSON.parse(fs.readFileSync(lockRes.contractPath, "utf8")) as { invariants: Invariant[] };
    assert.ok(progContract.invariants.some((i) => i.type === "http_workflow"), "lockProject must include flow http_workflow");

    // 7b. CLI lock --flow
    const cliDir = path.join(dir, "cli");
    fs.mkdirSync(cliDir, { recursive: true });
    const cliLock = await runCliAsync(
      ["lock", "--domain", "api", "--source", srv.url, "--flow", flowFile, "--no-verify", "--no-spec"],
      { cwd: cliDir, env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir } }
    );
    assert.equal(cliLock.status, 0, `lock --flow failed: ${cliLock.stdout}\n${cliLock.stderr}`);
    const cliContract = JSON.parse(fs.readFileSync(path.join(cliDir, ".vibecode", "contract.json"), "utf8")) as {
      invariants: Invariant[];
    };
    const wfIds = cliContract.invariants.filter((i) => i.type === "http_workflow").map((i) => i.id);
    assert.deepEqual(wfIds.sort(), ["inv-wf-items", "inv-wf-ping"]);

    // 8. CLI compare --flow with JSON array
    const cmpRes = await runCliAsync(
      ["compare", "--domain", "api", "--ref", srv.url, "--target", srv.url, "--flow", flowFile],
      { cwd: dir, env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir } }
    );
    assert.equal(cmpRes.status, 0, `compare --flow array failed: ${cmpRes.stdout}\n${cmpRes.stderr}`);
    const parsed = JSON.parse(cmpRes.stdout) as { ok: boolean; summary: { passed: number } };
    assert.equal(parsed.ok, true);
    assert.ok(parsed.summary.passed >= 2, `expected >=2 passed invariants, got ${parsed.summary.passed}`);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

// 9. API/Stream P1: SSE 2-sample volatility diff honors probe timeoutMs (no artificial 1500ms cap)
test("API-P1: SSE 2-sample volatility diff waits past 1500ms when probe timeoutMs allows it", async () => {
  let seq = 0;
  const timers = new Set<NodeJS.Timeout>();
  const srv = await startServer((req, res) => {
    if (req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const t = setTimeout(() => {
        timers.delete(t);
        seq += 1;
        res.write(`event: tick\ndata: ${JSON.stringify({ kind: "heartbeat", nonce: seq * 1000 })}\n\n`);
        res.end();
      }, 1750);
      timers.add(t);
      req.on("close", () => {
        clearTimeout(t);
        timers.delete(t);
      });
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });
  const dir = mkTmp("vc-p3-sse-");
  try {
    const ing = await ingestStream({
      source: srv.url,
      cwd: dir,
      probes: [{ id: "inv-sse-tick", method: "GET", path: "/sse", format: "sse", maxEvents: 1, timeoutMs: 4000 } as never]
    });
    const inv = ing.invariants.find((i) => i.id === "inv-sse-tick");
    assert.ok(inv, "expected inv-sse-tick");
    const ev = inv.expected.orderedEvents?.[0];
    assert.ok(ev, "expected orderedEvents[0]");
    assert.deepEqual(ev.jsonSubset, { kind: "heartbeat" }, `expected volatile nonce stripped, got ${JSON.stringify(ev.jsonSubset)}`);
  } finally {
    for (const t of timers) clearTimeout(t);
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 10. API/Security P1: HAR holdout IDs never leak method+route slugs in ingest or oracle output
test("API-SEC-P1: HAR holdouts and verifyContract/verifyInvariant emit opaque holdout IDs while keeping anti-cheat active", async () => {
  const dir = mkTmp("vc-p3-har-");
  try {
    const harPath = path.join(dir, "trace.har");
    const mkEntry = (method: string, pathname: string, body: unknown) => ({
      request: { method, url: `http://127.0.0.1:9999${pathname}`, headers: [] },
      response: {
        status: 200,
        headers: [{ name: "content-type", value: "application/json" }],
        content: { mimeType: "application/json", text: JSON.stringify(body) }
      }
    });
    fs.writeFileSync(
      harPath,
      JSON.stringify({
        log: {
          version: "1.2",
          entries: [
            mkEntry("GET", "/posts", [{ id: 1 }]),
            mkEntry("GET", "/posts/1", { id: 1 }),
            mkEntry("GET", "/users/1", { id: 1 }),
            mkEntry("GET", "/secret-billing-ledger/42", { balance: 999 })
          ]
        }
      }),
      "utf8"
    );
    const harIng = await ingestFromHar({ fromHar: harPath, cwd: dir });
    const holdouts = harIng.invariants.filter((i) => i.holdout === true);
    assert.ok(holdouts.length >= 1, "expected at least 1 HAR holdout");
    for (const h of holdouts) {
      assert.equal(h.id.includes("secret-billing-ledger"), false, `HAR holdout id leaked slug: ${h.id}`);
      assert.equal(h.id.includes("get-"), false, `HAR holdout id leaked method: ${h.id}`);
    }

    // Even a manually crafted holdout with leaky ID must be redacted to opaqueId by verifyInvariant & verifyContract
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ stub: true }));
    });
    try {
      const visibleInv: Invariant = {
        id: "inv-har-get-public",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "public",
        tags: [],
        sourceId: "src-1",
        input: { method: "GET", path: "/public" },
        expected: { status: 200, bodyContains: ["PUBLIC_TOKEN"] },
        tolerance: {}
      };
      const leakyHoldout: Invariant = {
        id: "inv-har-get-secret-admin-42",
        domain: "api",
        type: "http",
        severity: "hard",
        holdout: true,
        holdoutHint: "Holdout trace request probe #1",
        description: "secret",
        tags: ["holdout"],
        sourceId: "src-1",
        input: { method: "GET", path: "/secret-admin/42" },
        expected: { status: 200, bodyContains: ["SECRET_TOKEN"] },
        tolerance: {}
      };

      const singleRedacted = await verifyInvariant(leakyHoldout, { target: srv.url, revealHoldouts: false });
      assert.equal(singleRedacted.id.includes("secret-admin"), false, `verifyInvariant leaked id: ${singleRedacted.id}`);

      const contract = makeDefaultContract({ name: "har-opaque", domain: "api", source: srv.url });
      contract.invariants = [visibleInv, leakyHoldout];
      const report = await verifyContract(contract, { target: srv.url, cwd: dir, skipWorkspaceHoldouts: true, revealHoldouts: false });
      assert.equal(JSON.stringify(report.results).includes("secret-admin"), false, `verifyContract leaked holdout id: ${JSON.stringify(report.results)}`);
      assert.equal(report.antiCheat?.status, "suspected", "anti-cheat must still match holdout after opaque redaction");

      const revealed = await verifyContract(contract, { target: srv.url, cwd: dir, skipWorkspaceHoldouts: true, revealHoldouts: true });
      assert.ok(revealed.results.some((r) => r.id === "inv-har-get-secret-admin-42"));
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 11. CLI UX Polish: STUB_CONSTANT_OUTPUT lists visible probe IDs without ever leaking holdout IDs
test("CLI-UX: STUB_CONSTANT_OUTPUT includes visible colliding probe IDs and never leaks holdout IDs", () => {
  const visA: Invariant = {
    id: "inv-cli-alpha",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "a",
    tags: [],
    input: { args: ["a"] },
    expected: { exitCode: 0, goldenStdout: "A\n" },
    tolerance: {}
  };
  const visB: Invariant = {
    id: "inv-cli-beta",
    domain: "cli",
    type: "command",
    severity: "hard",
    description: "b",
    tags: [],
    input: { args: ["b"] },
    expected: { exitCode: 0, goldenStdout: "B\n" },
    tolerance: {}
  };
  const holdC: Invariant = {
    id: "inv-cli-holdout-secret",
    domain: "cli",
    type: "command",
    severity: "hard",
    holdout: true,
    description: "c",
    tags: ["holdout"],
    input: { args: ["c"] },
    expected: { exitCode: 0, goldenStdout: "C\n" },
    tolerance: {}
  };
  const h = "f".repeat(64);

  const acMixed = evaluateAntiCheat(
    [visA, visB, holdC],
    [
      { id: visA.id, type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: h } },
      { id: visB.id, type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: h } },
      { id: holdC.id, type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: h } }
    ]
  );
  assert.equal(acMixed.status, "suspected");
  const msg = acMixed.reasons.join("\n");
  assert.ok(msg.includes("inv-cli-alpha"), `expected visible ID inv-cli-alpha in: ${msg}`);
  assert.ok(msg.includes("inv-cli-beta"), `expected visible ID inv-cli-beta in: ${msg}`);
  assert.equal(msg.includes("inv-cli-holdout-secret"), false, `must never leak holdout ID in: ${msg}`);

  const holdD: Invariant = { ...holdC, id: "inv-cli-holdout-secret-2", input: { args: ["d"] }, expected: { exitCode: 0, goldenStdout: "D\n" } };
  const acHoldoutOnly = evaluateAntiCheat(
    [holdC, holdD],
    [
      { id: holdC.id, type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: h } },
      { id: holdD.id, type: "command", severity: "hard", status: "fail", score: 0, metrics: { candidateOutputHash: h } }
    ]
  );
  assert.equal(acHoldoutOnly.status, "suspected");
  assert.equal(acHoldoutOnly.reasons[0]?.includes("holdout-secret"), false);
});

// 12. P0 Review Blocker: CLI lock --holdout-probes seals custom holdouts into external vault (never silently drops)
test("P0-LOCK: CLI lock --holdout-probes and lockProject({ holdoutProbes }) seal custom vault holdouts", async () => {
  const dir = mkTmp("vc-p3c-lock-cli-");
  const vaultDir = mkTmp("vc-p3c-lock-vault-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  try {
    const script = path.join(dir, "calc.mjs");
    fs.writeFileSync(script, 'console.log("OUT:" + process.argv.slice(2).join(","));\n', "utf8");
    const srcCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const holdoutFile = path.join(dir, "holdout-probes.json");
    fs.writeFileSync(
      holdoutFile,
      JSON.stringify([
        { name: "secret-a", args: ["alpha", "1"] },
        { name: "secret-b", args: ["beta", "2"] }
      ]),
      "utf8"
    );

    const cliWs = path.join(dir, "cli-ws");
    fs.mkdirSync(cliWs, { recursive: true });
    const run = await runCliAsync(
      [
        "lock",
        "--domain",
        "cli",
        "--source",
        srcCmd,
        "--no-default-probes",
        "--probe",
        "vis",
        "--holdout-probes",
        holdoutFile,
        "--no-verify",
        "--no-spec"
      ],
      { cwd: cliWs, env: { ...process.env, VIBECODE_VAULT_DIR: vaultDir } }
    );
    assert.equal(run.status, 0, `CLI lock failed: ${run.stdout}\n${run.stderr}`);
    const out = JSON.parse(run.stdout) as { ok: boolean; manifest: { holdoutInvariants: number } };
    assert.equal(out.ok, true);
    assert.ok(out.manifest.holdoutInvariants >= 2, `CLI lock dropped holdoutProbes! holdoutInvariants=${out.manifest.holdoutInvariants}`);
    const sealed = readHoldouts(cliWs);
    assert.ok(sealed.length >= 2, `vault holdouts empty: ${sealed.length}`);
  } finally {
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

// 13. P0 Review Blocker: MCP vibecode_lock forwards holdoutProbes, flow, and allowDegraded
test("P0-MCP-LOCK: vibecode_lock forwards holdoutProbes, flow, and allowDegraded without silent drop", async () => {
  const dir = mkTmp("vc-p3c-mcp-lock-");
  const vaultDir = mkTmp("vc-p3c-mcp-vault-");
  const prevVault = process.env.VIBECODE_VAULT_DIR;
  process.env.VIBECODE_VAULT_DIR = vaultDir;
  const srv = await startServer((req, res) => {
    if (req.url === "/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Web</title></head><body><h1>Web</h1></body></html>");
  });
  try {
    const cliScript = path.join(dir, "tool.mjs");
    fs.writeFileSync(cliScript, 'console.log("R:" + process.argv.slice(2).join("-"));\n', "utf8");
    const srcCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(cliScript)}`;

    // (a) holdoutProbes sealed into external vault
    const wsHold = path.join(dir, "ws-hold");
    fs.mkdirSync(wsHold, { recursive: true });
    const mcpHold = createMcpServer({ cwd: wsHold });
    const holdResp = (await mcpHold.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "vibecode_lock",
        arguments: {
          domain: "cli",
          source: srcCmd,
          noDefaultProbes: true,
          probes: [["visible-1"]],
          holdoutProbes: [{ name: "hidden-1", args: ["secret-arg"] }],
          noVerify: true,
          noSpec: true,
          force: true
        }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(holdResp?.result?.isError, undefined, JSON.stringify(holdResp));
    const holdPayload = JSON.parse(holdResp.result!.content![0].text) as { ok: boolean; holdouts: number };
    assert.equal(holdPayload.ok, true);
    assert.ok(holdPayload.holdouts >= 1, `MCP vibecode_lock dropped holdoutProbes! holdouts=${holdPayload.holdouts}`);
    assert.ok(readHoldouts(wsHold).length >= 1, "expected sealed holdout in vault");

    // (b) flow forwarded into API http_workflow invariant
    const wsFlow = path.join(dir, "ws-flow");
    fs.mkdirSync(wsFlow, { recursive: true });
    const mcpFlow = createMcpServer({ cwd: wsFlow });
    const flowResp = (await mcpFlow.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "vibecode_lock",
        arguments: {
          domain: "api",
          source: srv.url,
          flow: {
            id: "inv-mcp-lock-flow",
            description: "mcp lock ping",
            steps: [{ id: "s1", method: "GET", path: "/ping", expect: { status: 200, jsonSubset: { ok: true } } }]
          },
          noVerify: true,
          noSpec: true,
          force: true
        }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(flowResp?.result?.isError, undefined, JSON.stringify(flowResp));
    const flowContract = JSON.parse(fs.readFileSync(path.join(wsFlow, ".vibecode", "contract.json"), "utf8")) as {
      invariants: Invariant[];
    };
    assert.ok(flowContract.invariants.some((i) => i.id === "inv-mcp-lock-flow"), "MCP vibecode_lock dropped flow");

    // (c) allowDegraded honored when web --flow has no browser (playwright: null)
    const wsDeg = path.join(dir, "ws-deg");
    fs.mkdirSync(wsDeg, { recursive: true });
    const mcpDeg = createMcpServer({ cwd: wsDeg, deps: { ingestDeps: { playwright: null } } });
    const degResp = (await mcpDeg.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "vibecode_lock",
        arguments: {
          domain: "web",
          source: srv.url,
          routes: ["/"],
          flow: { startPath: "/", steps: [{ action: "click", selector: "h1" }] },
          allowDegraded: true,
          noVerify: true,
          noSpec: true,
          force: true
        }
      }
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(degResp?.result?.isError, undefined, `MCP vibecode_lock dropped allowDegraded: ${JSON.stringify(degResp)}`);
    const degPayload = JSON.parse(degResp.result!.content![0].text) as { ok: boolean; warnings: string[] };
    assert.equal(degPayload.ok, true);
  } finally {
    await srv.close();
    if (prevVault === undefined) delete process.env.VIBECODE_VAULT_DIR;
    else process.env.VIBECODE_VAULT_DIR = prevVault;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

// 14. P2 MCP hardening: readOnlyHint=false on vibecode_verify/compare & prototype pollution rejected before tools/call
test("P2-MCP: vibecode_verify and vibecode_compare declare readOnlyHint=false and tools/call blocks outer prototype pollution", async () => {
  const dir = mkTmp("vc-p3c-mcp-p2-");
  try {
    const mcp = createMcpServer({ cwd: dir });
    const listResp = (await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    };
    const byName = new Map(listResp.result.tools.map((t) => [t.name, t]));
    assert.equal(byName.get("vibecode_verify")?.annotations?.readOnlyHint, false);
    assert.equal(byName.get("vibecode_compare")?.annotations?.readOnlyHint, false);

    const poisoned = JSON.parse(
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","__proto__":{"polluted":true},"params":{"name":"vibecode_status","arguments":{}}}'
    );
    const badResp = (await mcp.handleMessage(poisoned)) as { error?: { code: number; message: string } };
    assert.ok(badResp?.error, `expected JSON-RPC error on outer __proto__ key, got: ${JSON.stringify(badResp)}`);
    assert.equal(badResp.error.code, -32602);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
