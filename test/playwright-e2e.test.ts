import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type {
  ContractV02,
  Invariant,
  PlaywrightBrowserLike,
  PlaywrightConsoleMessageLike,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike,
  WebFlowOption
} from "../dist/core/types.js";
import { ingest as ingestWeb } from "../dist/ingestors/web.js";
import { verifyInvariant as verifyWebInvariant } from "../dist/oracles/web.js";
import { verifyContract } from "../dist/oracles/index.js";
import { validateContract } from "../dist/core/schema.js";
import { VibecodeError } from "../dist/core/errors.js";
import { findSystemBrowser, launchBrowser, loadPlaywright, probeAdapters } from "../dist/core/adapters.js";

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-pw-e2e-"));
}

function buildWebContract(name: string, ref: string, invariants: Invariant[]): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: new Date().toISOString(),
    generator: { name: "vibecode-anything", version: "0.3.0", adapter: "web" },
    target: {
      name,
      domains: ["web"],
      sources: [{ id: "src-1", kind: "web", ref, meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants
  };
}

interface RecordedActionCall {
  action: string;
  args: unknown[];
}

interface MockBehavior {
  onGoto?: (url: string, opts?: { waitUntil?: string; timeout?: number }) => Promise<PlaywrightResponseLike | null> | PlaywrightResponseLike | null;
  onTitle?: () => Promise<string> | string;
  landmarks?: Array<{ tag: string; text: string }>;
  boxes?: Record<string, { x: number; y: number; width: number; height: number }>;
  emittedResponses?: Array<{ url: string; method: string; status: number; contentType?: string }>;
  networkCallsProp?: Array<{ method: string; pathPattern: string; status: number; contentType?: string }>;
  consoleErrors?: string[];
  pageErrors?: string[];
  bodyText?: string;
  onClick?: (selector: string, opts?: { timeout?: number }) => Promise<void> | void;
  events?: string[];
  gotoCalls?: Array<{ url: string; options?: { waitUntil?: string; timeout?: number } }>;
  actionCalls?: RecordedActionCall[];
}

function createConfigurableMockPlaywright(behavior: MockBehavior = {}): PlaywrightLike {
  const events = behavior.events || [];
  const gotoCalls = behavior.gotoCalls || [];
  const actionCalls = behavior.actionCalls || [];

  const mockBrowser: PlaywrightBrowserLike = {
    async newPage() {
      const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      let currentUrl = "http://127.0.0.1/";
      let currentBodyText = behavior.bodyText ?? "Ready";

      const emit = (ev: string, ...args: unknown[]): void => {
        for (const fn of handlers[ev] || []) fn(...args);
      };

      const page: PlaywrightPageLike = {
        on(event: string, listener: (...args: never[]) => void) {
          (handlers[event] ||= []).push(listener as (...args: unknown[]) => void);
        },
        ...(behavior.networkCallsProp !== undefined ? { __networkCalls: behavior.networkCallsProp } : {}),
        ...(behavior.consoleErrors !== undefined ? { __consoleErrors: behavior.consoleErrors } : {}),
        ...(behavior.pageErrors !== undefined ? { __pageErrors: behavior.pageErrors } : {}),
        async goto(url: string, options?: { waitUntil?: string; timeout?: number }) {
          currentUrl = url;
          gotoCalls.push({ url, options });
          if (behavior.onGoto) {
            return await behavior.onGoto(url, options);
          }
          for (const res of behavior.emittedResponses || []) {
            const fakeRes: PlaywrightResponseLike = {
              url: () => res.url,
              status: () => res.status,
              request: () => ({ method: () => res.method }),
              headers: () => {
                const h: Record<string, string> = {};
                if (res.contentType) h["content-type"] = res.contentType;
                return h;
              }
            };
            emit("response", fakeRes);
          }
          for (const errText of behavior.consoleErrors || []) {
            const fakeMsg: PlaywrightConsoleMessageLike = { type: () => "error", text: () => errText };
            emit("console", fakeMsg);
          }
          for (const errText of behavior.pageErrors || []) {
            emit("pageerror", new Error(errText));
          }
          return {
            url: () => url,
            status: () => 200,
            request: () => ({ method: () => "GET" }),
            headers: () => ({ "content-type": "text/html" })
          };
        },
        async title() {
          if (behavior.onTitle) return await behavior.onTitle();
          return "Mock Title";
        },
        async $$eval(sel: string, fn: (elements: Element[]) => unknown) {
          if (sel.includes("header")) {
            const list = behavior.landmarks || [{ tag: "header", text: "" }, { tag: "main", text: "Hello" }];
            return fn(
              list.map((l) => ({ tagName: l.tag.toUpperCase(), textContent: l.text }) as unknown as Element)
            ) as never;
          }
          return fn([{ tagName: "LI", textContent: "Item 1" } as unknown as Element]) as never;
        },
        async $eval(sel: string, fn: (element: Element) => unknown) {
          const box = behavior.boxes?.[sel] ?? { x: 0, y: 0, width: 640, height: 64 };
          const prevWin = globalThis.window;
          globalThis.window = { innerWidth: 1280, innerHeight: 720 } as unknown as Window & typeof globalThis;
          try {
            return fn({ getBoundingClientRect: () => box } as unknown as Element) as never;
          } finally {
            globalThis.window = prevWin;
          }
        },
        async screenshot() {
          return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        },
        async close() {
          events.push("page.close");
        },
        async fill(selector: string, value: string, options?: { timeout?: number }) {
          actionCalls.push({ action: "fill", args: [selector, value, options] });
          currentBodyText = `${currentBodyText}\n${value}`;
        },
        async click(selector: string, options?: { timeout?: number }) {
          actionCalls.push({ action: "click", args: [selector, options] });
          if (behavior.onClick) await behavior.onClick(selector, options);
        },
        async press(selector: string, key: string, options?: { timeout?: number }) {
          actionCalls.push({ action: "press", args: [selector, key, options] });
        },
        async selectOption(selector: string, value: unknown, options?: { timeout?: number }) {
          actionCalls.push({ action: "selectOption", args: [selector, value, options] });
          return [String(value)];
        },
        async waitForFunction<Arg>(fn: (arg: Arg) => unknown, arg: Arg, options?: { timeout?: number }) {
          actionCalls.push({ action: "waitForFunction", args: [arg, options] });
          const prevDoc = globalThis.document;
          globalThis.document = { body: { innerText: currentBodyText } } as unknown as Document;
          try {
            const ok = fn(arg);
            if (!ok) throw new Error(`waitForFunction condition failed for ${String(arg)}`);
          } finally {
            globalThis.document = prevDoc;
          }
        },
        async waitForSelector(selector: string, options?: { timeout?: number }) {
          actionCalls.push({ action: "waitForSelector", args: [selector, options] });
          return {};
        },
        url() {
          return currentUrl;
        },
        async evaluate(fn: () => unknown) {
          const prevDoc = globalThis.document;
          globalThis.document = { body: { innerText: currentBodyText } } as unknown as Document;
          try {
            return fn() as never;
          } finally {
            globalThis.document = prevDoc;
          }
        }
      };
      return page;
    },
    async close() {
      events.push("browser.close");
    }
  };

  return {
    version: "mock-1.0.0",
    chromium: {
      async launch() {
        return mockBrowser;
      }
    }
  };
}

function createFailingLaunchPlaywright(message = "Executable doesn't exist at /ms-playwright/chromium"): PlaywrightLike {
  return {
    version: "mock-1.0.0",
    chromium: {
      async launch() {
        throw new Error(message);
      }
    }
  };
}

async function probeLiveChromium(): Promise<PlaywrightLike | null> {
  const raw = await loadPlaywright();
  const candidate = raw as (Partial<PlaywrightLike> & { default?: Partial<PlaywrightLike> }) | null;
  const pw = candidate?.chromium?.launch
    ? (candidate as PlaywrightLike)
    : candidate?.default?.chromium?.launch
      ? (candidate.default as PlaywrightLike)
      : null;
  if (!pw) return null;

  let browser: PlaywrightBrowserLike | null = null;
  try {
    browser = await pw.chromium.launch({ headless: true });
    return pw;
  } catch {
    return null;
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }
}

test("ingest gracefully degrades to HTTP fetch when browser launch fails", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Fallback App</title></head><body><header>Top</header><main><h1>Tasks</h1></main></body></html>");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const tmpDir = makeTempDir();
  try {
    const pw = createFailingLaunchPlaywright("Executable doesn't exist at /cache/chromium");
    const flow: WebFlowOption = {
      startPath: "/",
      steps: [{ action: "click", selector: "#go" }],
      expected: { visibleText: ["Done"] }
    };
    const res = await ingestWeb({ source: server.baseUrl, routes: ["/"], flow, allowDegraded: true, cwd: tmpDir }, { playwright: pw });

    assert.equal(res.sources[0]?.meta?.playwright, false);
    assert.ok(
      res.warnings.some(
        (w) =>
          w.code === "ADAPTER_DEGRADED" &&
          w.adapter === "playwright" &&
          w.message.includes("Executable doesn't exist") &&
          Boolean(w.installHint)
      )
    );
    assert.ok(
      res.warnings.some(
        (w) =>
          w.code === "ADAPTER_MISSING" &&
          w.adapter === "playwright" &&
          w.message.includes("web_flow") &&
          Boolean(w.installHint)
      )
    );
    assert.ok(res.invariants.some((inv) => inv.type === "web_route"));
    assert.equal(res.invariants.some((inv) => inv.type === "web_flow"), false);
    assert.equal(res.invariants[0]?.expected.titleContains, "Fallback App");
  } finally {
    await stopServer(server.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verifyFlow/verifyNetwork/boundingBoxes throw ADAPTER_MISSING while verifyRoute falls back on launch failure", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Web Target</title></head><body><header>Header</header><main><h1>Ready</h1></main></body></html>");
  });
  const tmpDir = makeTempDir();
  try {
    const pw = createFailingLaunchPlaywright("browser binary missing");

    const routeInv: Invariant = {
      id: "inv-route",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "route",
      tags: ["web"],
      input: { path: "/" },
      expected: { status: 200, titleContains: "Web Target", landmarks: [{ tag: "header", required: true }] },
      tolerance: {}
    };
    const routeOutcome = await verifyWebInvariant(routeInv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw });
    assert.equal(routeOutcome.status, "pass");
    assert.equal(routeOutcome.metrics?.backend, "fetch");

    const boxInv: Invariant = {
      id: "inv-box",
      domain: "web",
      type: "web_route",
      severity: "soft",
      description: "box",
      tags: ["web"],
      input: { path: "/" },
      expected: { status: 200, boundingBoxes: [{ selector: "header", bbox: { x: 0, y: 0, w: 1, h: 0.1 } }] },
      tolerance: { minLayoutIoU: 0.75 }
    };
    await assert.rejects(
      () => verifyWebInvariant(boxInv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw }),
      (err: unknown) =>
        err instanceof VibecodeError &&
        err.code === "ADAPTER_MISSING" &&
        err.adapter === "playwright" &&
        err.message.includes("browser binary missing") &&
        Boolean(err.installHint)
    );

    const flowInv: Invariant = {
      id: "inv-flow",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "flow",
      tags: ["web"],
      input: { startPath: "/", steps: [] },
      expected: {},
      tolerance: {}
    };
    await assert.rejects(
      () => verifyWebInvariant(flowInv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw }),
      (err: unknown) =>
        err instanceof VibecodeError &&
        err.code === "ADAPTER_MISSING" &&
        err.adapter === "playwright" &&
        err.message.includes("browser binary missing") &&
        Boolean(err.installHint)
    );

    const networkInv: Invariant = {
      id: "inv-net",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "network",
      tags: ["web"],
      input: { triggerPath: "/" },
      expected: { networkCalls: [] },
      tolerance: {}
    };
    await assert.rejects(
      () => verifyWebInvariant(networkInv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw }),
      (err: unknown) =>
        err instanceof VibecodeError &&
        err.code === "ADAPTER_MISSING" &&
        err.adapter === "playwright" &&
        err.message.includes("browser binary missing") &&
        Boolean(err.installHint)
    );

    const contract = buildWebContract("missing-browser", server.baseUrl, [flowInv, networkInv, boxInv]);
    const report = await verifyContract(contract, { target: server.baseUrl, cwd: tmpDir, strict: false }, { playwright: pw });
    assert.equal(report.gate.status, "incomplete");
    assert.equal(report.gate.exitCode, 2);
    assert.equal(report.results.length, 3);
    for (const r of report.results) {
      assert.equal(r.status, "skipped");
      assert.equal(r.diagnostic?.code, "ADAPTER_MISSING");
    }
  } finally {
    await stopServer(server.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("defensive ESM/CJS default interop resolves wrapped Playwright exports in ingestor and oracle", async () => {
  const tmpDir = makeTempDir();
  try {
    const innerPw = createConfigurableMockPlaywright({
      emittedResponses: [
        { url: "http://127.0.0.1:4000/", method: "GET", status: 200, contentType: "text/html" },
        { url: "http://127.0.0.1:4000/api/ping", method: "GET", status: 200, contentType: "application/json" }
      ],
      boxes: { header: { x: 0, y: 0, width: 1280, height: 64 }, main: { x: 0, y: 64, width: 1280, height: 400 } },
      bodyText: "Initial"
    });
    const defaultWrappedPw = { default: innerPw } as unknown as PlaywrightLike;

    const flow: WebFlowOption = {
      startPath: "/",
      steps: [{ action: "fill", selector: "#q", value: "Updated" }],
      expected: {
        visibleText: ["Updated"],
        networkCalls: [{ method: "GET", pathPattern: "^/api/ping$", status: 200 }]
      }
    };
    const ing = await ingestWeb(
      { source: "http://127.0.0.1:4000", routes: ["/"], flow, cwd: tmpDir },
      { playwright: defaultWrappedPw }
    );
    assert.equal(ing.sources[0]?.meta?.playwright, true);
    const routeInv = ing.invariants.find((i) => i.type === "web_route" && i.severity === "hard")!;
    const flowInv = ing.invariants.find((i) => i.type === "web_flow")!;
    const netInv = ing.invariants.find((i) => i.type === "web_network")!;
    assert.ok(routeInv && flowInv && netInv);

    for (const inv of [routeInv, flowInv, netInv]) {
      const outcome = await verifyWebInvariant(inv, { target: "http://127.0.0.1:4000", cwd: tmpDir }, { playwright: defaultWrappedPw });
      assert.equal(outcome.status, "pass", JSON.stringify(outcome.failures));
      assert.equal(outcome.metrics?.backend, "playwright");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("page.close() always executes before browser.close() on navigation and step failures", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Mock Title</title></head><body><header>H</header><main>M</main></body></html>");
  });
  const tmpDir = makeTempDir();
  try {
    // 1. ingestWeb when page.goto throws
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onGoto: async () => { throw new Error("ERR_CONNECTION_REFUSED"); }
      });
      const res = await ingestWeb({ source: server.baseUrl, routes: ["/"], cwd: tmpDir }, { playwright: pw });
      assert.ok(res.warnings.some((w) => w.code === "EXEC_ERROR" && w.message.includes("ERR_CONNECTION_REFUSED")));
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }

    // 2. ingestWeb when page.title throws
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onTitle: async () => { throw new Error("target crashed"); }
      });
      await assert.rejects(
        () => ingestWeb({ source: server.baseUrl, routes: ["/"], cwd: tmpDir }, { playwright: pw }),
        /target crashed/
      );
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }

    // 3. verifyRoute when page.goto throws
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onGoto: async () => { throw new Error("goto timeout"); }
      });
      const inv: Invariant = {
        id: "inv-route-fail",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "route",
        tags: [],
        input: { path: "/" },
        expected: { status: 200 },
        tolerance: {}
      };
      const out = await verifyWebInvariant(inv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw });
      assert.equal(out.status, "fail");
      assert.equal(out.score, 0);
      assert.deepEqual(out.failures, ["navigation failed: goto timeout"]);
      assert.equal(out.metrics?.backend, "playwright");
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }

    // 4. verifyRoute when page.title throws (closes page before browser, then falls back cleanly)
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onTitle: async () => { throw new Error("title crashed"); }
      });
      const inv: Invariant = {
        id: "inv-route-title-throw",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "route",
        tags: [],
        input: { path: "/" },
        expected: { status: 200, titleContains: "Mock Title" },
        tolerance: {}
      };
      const out = await verifyWebInvariant(inv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw });
      assert.equal(out.status, "pass");
      assert.equal(out.metrics?.backend, "fetch");
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }

    // 5. verifyFlow when page.goto throws
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onGoto: async () => { throw new Error("flow nav failed"); }
      });
      const inv: Invariant = {
        id: "inv-flow-nav",
        domain: "web",
        type: "web_flow",
        severity: "hard",
        description: "flow",
        tags: [],
        input: { startPath: "/", steps: [] },
        expected: {},
        tolerance: {}
      };
      const out = await verifyWebInvariant(inv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw });
      assert.equal(out.status, "fail");
      assert.equal(out.score, 0);
      assert.deepEqual(out.failures, ["navigation failed: flow nav failed"]);
      assert.equal(out.metrics?.backend, "playwright");
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }

    // 6. verifyFlow when step click throws
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onClick: async () => { throw new Error("element detached"); }
      });
      const inv: Invariant = {
        id: "inv-flow-step",
        domain: "web",
        type: "web_flow",
        severity: "hard",
        description: "flow",
        tags: [],
        input: { startPath: "/", steps: [{ action: "click", selector: "#btn" }] },
        expected: {},
        tolerance: {}
      };
      const out = await verifyWebInvariant(inv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw });
      assert.equal(out.status, "fail");
      assert.ok(out.failures?.some((f) => f.includes("step click failed: element detached")));
      assert.equal(out.metrics?.backend, "playwright");
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }

    // 7. verifyNetwork when page.goto throws
    {
      const events: string[] = [];
      const pw = createConfigurableMockPlaywright({
        events,
        onGoto: async () => { throw new Error("network nav failed"); }
      });
      const inv: Invariant = {
        id: "inv-net-nav",
        domain: "web",
        type: "web_network",
        severity: "hard",
        description: "net",
        tags: [],
        input: { triggerPath: "/" },
        expected: { networkCalls: [] },
        tolerance: {}
      };
      const out = await verifyWebInvariant(inv, { target: server.baseUrl, cwd: tmpDir }, { playwright: pw });
      assert.equal(out.status, "fail");
      assert.equal(out.score, 0);
      assert.deepEqual(out.failures, ["navigation failed: network nav failed"]);
      assert.equal(out.metrics?.backend, "playwright");
      assert.deepEqual(events, ["page.close", "browser.close"]);
    }
  } finally {
    await stopServer(server.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("filters zero-area/non-finite bboxes, ignores /favicon.ico, coerces select/waitFor, and honors timeoutMs", async () => {
  const tmpDir = makeTempDir();
  try {
    // Part A: ingestor filtering & timeoutMs
    const gotoCalls: Array<{ url: string; options?: { waitUntil?: string; timeout?: number } }> = [];
    const pwIngest = createConfigurableMockPlaywright({
      gotoCalls,
      emittedResponses: [
        { url: "http://127.0.0.1:4100/", method: "GET", status: 200, contentType: "text/html" },
        { url: "http://127.0.0.1:4100/favicon.ico", method: "GET", status: 404, contentType: "image/x-icon" },
        { url: "http://127.0.0.1:4100/api/items", method: "GET", status: 200, contentType: "application/json" }
      ],
      landmarks: [
        { tag: "header", text: "Top" },
        { tag: "nav", text: "Nav" },
        { tag: "main", text: "Main" },
        { tag: "footer", text: "Foot" },
        { tag: "h1", text: "Title" }
      ],
      boxes: {
        header: { x: 0, y: 0, width: 1280, height: 64 },
        nav: { x: 0, y: 64, width: 0, height: 40 },
        main: { x: 0, y: 104, width: 1280, height: 0 },
        footer: { x: Number.NaN, y: 600, width: 1280, height: 50 },
        h1: { x: 10, y: 120, width: Number.POSITIVE_INFINITY, height: 32 }
      }
    });

    const ing = await ingestWeb(
      {
        source: "http://127.0.0.1:4100",
        routes: [{ path: "/", timeoutMs: 4321 }, { path: "/other" }],
        timeoutMs: 7654,
        cwd: tmpDir
      },
      { playwright: pwIngest }
    );

    assert.equal(gotoCalls.length, 2);
    assert.equal(gotoCalls[0]?.options?.timeout, 4321);
    assert.equal(gotoCalls[1]?.options?.timeout, 7654);

    const layoutInv = ing.invariants.find((i) => i.id === "inv-web-root-layout" || (i.type === "web_route" && i.severity === "soft"));
    assert.ok(layoutInv);
    assert.equal(layoutInv.expected.boundingBoxes?.length, 1);
    assert.equal(layoutInv.expected.boundingBoxes?.[0]?.selector, "header");

    const netInv = ing.invariants.find((i) => i.id === "inv-web-root-network" || (i.type === "web_network" && i.input.triggerPath === "/"));
    assert.ok(netInv);
    const paths = (netInv.expected.networkCalls || []).map((c) => c.pathPattern);
    assert.deepEqual(paths, ["^/api/items$"]);
    assert.equal(paths.includes("/favicon.ico"), false);

    // Part B: oracle step options, coercions, and timeouts
    const oracleGotoCalls: Array<{ url: string; options?: { waitUntil?: string; timeout?: number } }> = [];
    const actionCalls: RecordedActionCall[] = [];
    const pwOracle = createConfigurableMockPlaywright({
      gotoCalls: oracleGotoCalls,
      actionCalls,
      bodyText: "Count 0"
    });

    const flowInv: Invariant = {
      id: "inv-flow-options",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "flow options",
      tags: [],
      input: {
        startPath: "/",
        timeoutMs: 8888,
        steps: [
          { action: "fill", selector: "#name", value: "Alpha", timeoutMs: 1234 },
          { action: "select", selector: "#priority", value: 2 },
          { action: "press", selector: "#name", key: "Enter" },
          { action: "click", selector: "#save", timeoutMs: 2222 },
          { action: "waitFor", value: 0, timeoutMs: 1500 },
          { action: "waitForSelector", selector: ".item", timeoutMs: 1600 }
        ]
      },
      expected: { visibleText: ["Alpha"] },
      tolerance: {}
    };

    const flowRes = await verifyWebInvariant(flowInv, { target: "http://127.0.0.1:4100", cwd: tmpDir }, { playwright: pwOracle });
    assert.equal(flowRes.status, "pass", JSON.stringify(flowRes.failures));
    assert.equal(oracleGotoCalls[0]?.options?.timeout, 8888);
    assert.deepEqual(actionCalls, [
      { action: "fill", args: ["#name", "Alpha", { timeout: 1234 }] },
      { action: "selectOption", args: ["#priority", "2", { timeout: 8888 }] },
      { action: "press", args: ["#name", "Enter", { timeout: 8888 }] },
      { action: "click", args: ["#save", { timeout: 2222 }] },
      { action: "waitForFunction", args: ["0", { timeout: 1500 }] },
      { action: "waitForSelector", args: [".item", { timeout: 1600 }] }
    ]);

    const netCheckInv: Invariant = {
      id: "inv-net-timeout",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "net timeout",
      tags: [],
      input: { triggerPath: "/", timeoutMs: 6789 },
      expected: { networkCalls: [] },
      tolerance: {}
    };
    const netRes = await verifyWebInvariant(netCheckInv, { target: "http://127.0.0.1:4100", cwd: tmpDir }, { playwright: pwOracle });
    assert.equal(netRes.status, "pass");
    assert.equal(netRes.metrics?.backend, "playwright");
    assert.equal(oracleGotoCalls[1]?.options?.timeout, 6789);

    const routeCheckInv: Invariant = {
      id: "inv-route-timeout",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "route timeout",
      tags: [],
      input: { path: "/", timeoutMs: 5432 },
      expected: { status: 200 },
      tolerance: {}
    };
    const routeRes = await verifyWebInvariant(routeCheckInv, { target: "http://127.0.0.1:4100", cwd: tmpDir }, { playwright: pwOracle });
    assert.equal(routeRes.status, "pass");
    assert.equal(routeRes.metrics?.backend, "playwright");
    assert.equal(oracleGotoCalls[2]?.options?.timeout, 5432);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live real-Chromium E2E: ingests, validates contract, passes good server, and detects broken clone", async (t) => {
  const livePw = await probeLiveChromium();
  if (!livePw) {
    t.skip("Playwright/Chromium not available");
    return;
  }

  const goodHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Live Todo Board</title>
  <style>
    body { margin: 0; font-family: sans-serif; }
    header { height: 60px; background: #1e293b; color: #fff; padding: 12px; }
    nav { height: 40px; background: #334155; color: #fff; padding: 8px; }
    main { padding: 16px; min-height: 240px; }
    h1 { margin: 0 0 12px 0; height: 36px; }
    form { display: flex; gap: 8px; margin-bottom: 12px; height: 36px; }
    ul { min-height: 40px; padding-left: 20px; }
  </style>
</head>
<body>
  <header>Workspace Header</header>
  <nav>Board Navigation</nav>
  <main>
    <h1>Live Todo Board</h1>
    <p id="empty-state">No new items added</p>
    <form id="add-form">
      <input id="item-input" type="text" placeholder="Item title" />
      <select id="item-priority">
        <option value="normal">Normal</option>
        <option value="high">High</option>
      </select>
      <button id="submit-btn" type="submit">Add Item</button>
    </form>
    <ul id="items"></ul>
  </main>
  <script>
    document.addEventListener("DOMContentLoaded", async () => {
      const res = await fetch("/api/items");
      if (res.ok) {
        const data = await res.json();
        const ul = document.getElementById("items");
        for (const item of data.items || []) {
          const li = document.createElement("li");
          li.className = "item";
          li.textContent = item.title;
          ul.appendChild(li);
        }
      }
    });
    document.getElementById("add-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = document.getElementById("item-input");
      const priority = document.getElementById("item-priority");
      const res = await fetch("/api/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: input.value, priority: priority.value })
      });
      if (res.status === 201) {
        const created = await res.json();
        const li = document.createElement("li");
        li.className = "item";
        li.textContent = created.title + " (" + created.priority + ")";
        document.getElementById("items").appendChild(li);
        const empty = document.getElementById("empty-state");
        if (empty) empty.remove();
      }
    });
  </script>
</body>
</html>`;

  const brokenHtml = `<!doctype html>
<html>
<head><title>Broken Clone</title></head>
<body>
  <main>
    <h1>Wrong Heading</h1>
    <p id="empty-state">No new items added</p>
  </main>
</body>
</html>`;

  const goodServer = await startServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/favicon.ico") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (urlPath === "/api/items" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ id: 1, title: "Seed item" }] }));
      return;
    }
    if (urlPath === "/api/items" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { title?: string; priority?: string };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 2, title: body.title || "", priority: body.priority || "normal" }));
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(goodHtml);
  });

  const brokenServer = await startServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/favicon.ico") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (urlPath === "/api/items") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "broken" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(brokenHtml);
  });

  const tmpDir = makeTempDir();
  try {
    const flow: WebFlowOption = {
      id: "inv-web-flow",
      description: "Submit todo form against live server",
      startPath: "/",
      steps: [
        { action: "waitForSelector", selector: "#item-input", timeoutMs: 5000 },
        { action: "fill", selector: "#item-input", value: "Ship Playwright E2E" },
        { action: "select", selector: "#item-priority", value: "high" },
        { action: "click", selector: "#submit-btn" },
        { action: "waitFor", text: "Ship Playwright E2E (high)", timeoutMs: 5000 }
      ],
      expected: {
        finalUrlIncludes: "/",
        visibleText: ["Seed item", "Ship Playwright E2E (high)"],
        hiddenText: ["No new items added"],
        domAssertions: [{ selector: "li.item", minCount: 2 }],
        networkCalls: [{ method: "POST", pathPattern: "^/api/items$", status: 201 }],
        noConsoleErrors: true,
        noUncaughtExceptions: true
      }
    };

    const ing = await ingestWeb({ source: goodServer.baseUrl, routes: ["/"], flow, cwd: tmpDir });
    assert.equal(ing.sources[0]?.meta?.playwright, true);
    assert.ok(ing.invariants.some((i) => i.type === "web_route" && i.severity === "hard"));
    assert.ok(ing.invariants.some((i) => i.type === "web_route" && Array.isArray(i.expected.boundingBoxes) && i.expected.boundingBoxes.length > 0));
    assert.ok(ing.invariants.some((i) => i.type === "web_flow"));

    const netInv = ing.invariants.find((i) => i.type === "web_network");
    assert.ok(netInv);
    assert.equal(
      (netInv.expected.networkCalls || []).some((c) => c.pathPattern === "/favicon.ico"),
      false
    );

    const contract = buildWebContract("live-chromium-e2e", goodServer.baseUrl, ing.invariants);
    contract.artifacts = ing.artifacts;
    const validation = validateContract(contract);
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));

    const passReport = await verifyContract(contract, { target: goodServer.baseUrl, cwd: tmpDir, strict: true });
    assert.equal(passReport.gate.status, "pass", JSON.stringify(passReport.results));
    for (const r of passReport.results) {
      assert.equal(r.status, "pass", JSON.stringify(r));
    }

    const failReport = await verifyContract(contract, { target: brokenServer.baseUrl, cwd: tmpDir, strict: true });
    assert.equal(failReport.gate.status, "fail");
    assert.ok(failReport.results.some((r) => r.status === "fail" && (r.failures?.length ?? 0) > 0));
  } finally {
    await stopServer(goodServer.server);
    await stopServer(brokenServer.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

interface StubPlaywrightPackageOptions {
  version?: string;
  jsVersion?: string;
  versionAsFunction?: boolean;
  defaultExport?: boolean;
  launchBehavior?: "ok" | "missing-exe" | "fatal";
}

function writeStubPlaywrightPackage(
  baseDir: string,
  spec: "playwright" | "playwright-core",
  options: StubPlaywrightPackageOptions = {}
): string {
  const pkgDir = path.join(baseDir, spec);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: spec,
      version: options.version ?? "1.99.0",
      type: "module",
      exports: { ".": { import: "./index.mjs" } }
    }),
    "utf8"
  );

  const versionLine = options.jsVersion
    ? options.versionAsFunction
      ? `const version = () => ${JSON.stringify(options.jsVersion)};`
      : `const version = ${JSON.stringify(options.jsVersion)};`
    : "";

  const launchBody =
    options.launchBehavior === "fatal"
      ? `throw new Error("fatal launch crash");`
      : options.launchBehavior === "missing-exe"
        ? `if (!opts.executablePath) throw new Error("Executable doesn't exist at /ms-playwright/chromium/chrome");`
        : "";

  const modSource = `
${versionLine}
export const recordedLaunches = [];
const chromiumObj = {
  async launch(opts = {}) {
    recordedLaunches.push(opts);
    ${launchBody}
    return {
      async newPage() { throw new Error("stub page"); },
      async close() {}
    };
  }
};
${
  options.defaultExport
    ? `export default { ${options.jsVersion ? "version, " : ""}chromium: chromiumObj };`
    : `${options.jsVersion ? "export { version };\n" : ""}export const chromium = chromiumObj;`
}
`;
  const entryPath = path.join(pkgDir, "index.mjs");
  fs.writeFileSync(entryPath, modSource, "utf8");
  return entryPath;
}

test("findSystemBrowser prefers VIBECODE_CHROME_PATH and resolves platform standards cleanly", () => {
  const customExe = "D:\\Custom\\chrome.exe";
  const foundCustom = findSystemBrowser({
    env: { VIBECODE_CHROME_PATH: customExe, ProgramFiles: "C:\\Program Files" },
    platform: "win32",
    existsSync: (p) => p === customExe || p === "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  });
  assert.deepEqual(foundCustom, { path: customExe, name: "VIBECODE_CHROME_PATH" });

  const fallbackWin = findSystemBrowser({
    env: {
      VIBECODE_CHROME_PATH: "D:\\Missing\\chrome.exe",
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\Dev\\AppData\\Local"
    },
    platform: "win32",
    existsSync: (p) => p === "C:\\Users\\Dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"
  });
  assert.deepEqual(fallbackWin, {
    path: "C:\\Users\\Dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
    name: "Google Chrome"
  });

  const foundMac = findSystemBrowser({
    env: {},
    platform: "darwin",
    existsSync: (p) => p === "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
  });
  assert.deepEqual(foundMac, {
    path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    name: "Microsoft Edge"
  });

  const foundLinux = findSystemBrowser({
    env: {},
    platform: "linux",
    existsSync: (p) => p === "/usr/bin/chromium"
  });
  assert.deepEqual(foundLinux, { path: "/usr/bin/chromium", name: "Chromium" });

  const noneFound = findSystemBrowser({
    env: {},
    platform: "linux",
    existsSync: () => false
  });
  assert.equal(noneFound, null);
});

test("probeAdapters and loadPlaywright resolve workspace playwright-core, NODE_PATH, and globalRoot", async () => {
  const wsDir = makeTempDir();
  const nodePathDir = makeTempDir();
  const globalDir = makeTempDir();
  const browserDir = makeTempDir();
  try {
    const fakeBrowser = path.join(browserDir, "chrome.exe");
    fs.writeFileSync(fakeBrowser, "stub", "utf8");

    const wsEntry = writeStubPlaywrightPackage(path.join(wsDir, "node_modules"), "playwright-core", {
      version: "1.99.0",
      defaultExport: true,
      launchBehavior: "missing-exe"
    });

    const probeWithBrowser = await probeAdapters({
      cwd: wsDir,
      env: { VIBECODE_CHROME_PATH: fakeBrowser },
      globalRoot: null
    });
    assert.equal(probeWithBrowser.playwright.available, true);
    assert.equal(probeWithBrowser.playwright.source, "playwright-core");
    assert.equal(probeWithBrowser.playwright.version, "1.99.0");
    assert.equal(probeWithBrowser.playwright.packagePath, wsEntry);
    assert.equal(probeWithBrowser.playwright.browserPath, fakeBrowser);
    assert.equal(probeWithBrowser.playwright.browserName, "VIBECODE_CHROME_PATH");

    const probeWithoutBrowser = await probeAdapters({
      cwd: wsDir,
      env: {},
      globalRoot: null,
      findSystemBrowser: () => null
    });
    assert.equal(probeWithoutBrowser.playwright.available, false);
    assert.equal(probeWithoutBrowser.playwright.source, "playwright-core");
    assert.equal(probeWithoutBrowser.playwright.version, "1.99.0");
    assert.equal(probeWithoutBrowser.playwright.browserPath, undefined);
    assert.match(probeWithoutBrowser.playwright.installHint, /VIBECODE_CHROME_PATH/);
    assert.match(probeWithoutBrowser.playwright.installHint, /npm install -D playwright/);

    const loadedWsPw = await loadPlaywright({ cwd: wsDir, env: {}, globalRoot: null });
    assert.ok(loadedWsPw, "workspace playwright-core should load regardless of process.cwd()");
    const browser = await launchBrowser(loadedWsPw, {
      env: { VIBECODE_CHROME_PATH: fakeBrowser },
      args: ["--no-sandbox"]
    });
    await browser.close();

    const importedWs = (await import(pathToFileURL(wsEntry).href)) as {
      recordedLaunches: Array<{ headless?: boolean; executablePath?: string; args?: string[] }>;
    };
    assert.deepEqual(importedWs.recordedLaunches, [
      { headless: true, args: ["--no-sandbox"], executablePath: fakeBrowser }
    ]);

    const priorityWsDir = makeTempDir();
    try {
      const pwEntry = writeStubPlaywrightPackage(path.join(priorityWsDir, "node_modules"), "playwright", {
        version: "1.98.0"
      });
      writeStubPlaywrightPackage(path.join(priorityWsDir, "node_modules"), "playwright-core", {
        version: "1.99.0"
      });
      const probePriority = await probeAdapters({
        cwd: priorityWsDir,
        env: {},
        globalRoot: null,
        findSystemBrowser: () => null
      });
      assert.equal(probePriority.playwright.available, true);
      assert.equal(probePriority.playwright.source, "playwright");
      assert.equal(probePriority.playwright.version, "1.98.0");
      assert.equal(probePriority.playwright.packagePath, pwEntry);
    } finally {
      fs.rmSync(priorityWsDir, { recursive: true, force: true });
    }

    const nodePathEntry = writeStubPlaywrightPackage(nodePathDir, "playwright-core", {
      version: "1.70.0",
      jsVersion: "1.88.0",
      versionAsFunction: true
    });
    const probeNodePath = await probeAdapters({
      cwd: browserDir,
      env: { NODE_PATH: nodePathDir },
      globalRoot: null,
      findSystemBrowser: () => ({ path: fakeBrowser, name: "Google Chrome" })
    });
    assert.equal(probeNodePath.playwright.available, true);
    assert.equal(probeNodePath.playwright.source, "playwright-core");
    assert.equal(probeNodePath.playwright.version, "1.88.0");
    assert.equal(probeNodePath.playwright.packagePath, nodePathEntry);

    const globalEntry = writeStubPlaywrightPackage(globalDir, "playwright", { version: "1.60.0" });
    const probeGlobal = await probeAdapters({
      cwd: browserDir,
      env: {},
      globalRoot: globalDir,
      findSystemBrowser: () => null
    });
    assert.equal(probeGlobal.playwright.available, true);
    assert.equal(probeGlobal.playwright.source, "playwright");
    assert.equal(probeGlobal.playwright.version, "1.60.0");
    assert.equal(probeGlobal.playwright.packagePath, globalEntry);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(nodePathDir, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
    fs.rmSync(browserDir, { recursive: true, force: true });
  }
});

test("launchBrowser handles playwright-core errors, missing-executable retries, and explicit executablePath", async () => {
  const wsDir = makeTempDir();
  try {
    const wsCoreEntry = writeStubPlaywrightPackage(path.join(wsDir, "node_modules"), "playwright-core", {
      launchBehavior: "missing-exe"
    });
    const corePw = await loadPlaywright({ cwd: wsDir, env: {}, globalRoot: null });
    assert.ok(corePw);

    await assert.rejects(
      () =>
        launchBrowser(corePw, {
          featureName: "web_route capture",
          env: {},
          findSystemBrowser: () => null
        }),
      (err: unknown) => {
        assert.ok(err instanceof VibecodeError);
        assert.equal(err.code, "ADAPTER_MISSING");
        assert.equal(err.adapter, "playwright");
        assert.match(err.message, /web_route capture/);
        assert.match(err.installHint ?? "", /VIBECODE_CHROME_PATH/);
        return true;
      }
    );

    const explicitExe = path.join(wsDir, "custom-chrome.exe");
    await launchBrowser(corePw, { executablePath: explicitExe, env: {} });
    const coreMod = (await import(pathToFileURL(wsCoreEntry).href)) as {
      recordedLaunches: Array<{ executablePath?: string }>;
    };
    assert.deepEqual(coreMod.recordedLaunches, [{ headless: true, executablePath: explicitExe }]);

    const pwCalls: Array<{ executablePath?: string }> = [];
    const retryPw: PlaywrightLike = {
      chromium: {
        async launch(opts = {}) {
          pwCalls.push(opts);
          if (!opts.executablePath) {
            throw new Error("Executable doesn't exist at /ms-playwright/chromium");
          }
          return {
            async newPage() { throw new Error("unused"); },
            async close() {}
          };
        }
      }
    };
    await launchBrowser(retryPw, {
      source: "playwright",
      env: {},
      findSystemBrowser: () => ({ path: "/usr/bin/google-chrome", name: "Google Chrome" })
    });
    assert.deepEqual(pwCalls, [{ headless: true }, { headless: true, executablePath: "/usr/bin/google-chrome" }]);

    await assert.rejects(
      () =>
        launchBrowser(retryPw, {
          source: "playwright",
          featureName: "web_flow verification",
          env: {},
          findSystemBrowser: () => null
        }),
      (err: unknown) => {
        assert.ok(err instanceof VibecodeError);
        assert.equal(err.code, "ADAPTER_MISSING");
        assert.equal(err.adapter, "playwright");
        assert.match(err.message, /web_flow verification requires Playwright Chromium/);
        return true;
      }
    );
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
