import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { ContractV02, PlaywrightLike } from "../dist/core/types.js";
import { ingest as ingestWeb } from "../dist/ingestors/web.js";
import { verifyInvariant as verifyWebInvariant } from "../dist/oracles/web.js";
import { ingestApi, ingestRepo } from "../dist/ingestors/api-repo.js";
import { verifyInvariant as verifyApiRepoInvariant } from "../dist/oracles/api-repo.js";
import { importRea, importCliAnything } from "../dist/ingestors/bridges.js";
import { verifyContract } from "../dist/oracles/index.js";
import { validateContract } from "../dist/core/schema.js";

type PageNetworkCall = { method: string; pathPattern: string; status: number; contentType?: string };
type PageLandmark = { tag: string; text?: string };
type PageBox = { x: number; y: number; width: number; height: number };
type PageBoxes = Record<string, PageBox>;
type MockPage = {
  on: (...args: never[]) => void;
  __networkCalls: PageNetworkCall[];
  __consoleErrors: string[];
  __pageErrors: string[];
  __bodyText?: string;
  goto: (url: string) => Promise<{ status: () => number }>;
  title: () => Promise<string>;
  $$eval: (...args: never[]) => Promise<unknown>;
  $eval: (...args: never[]) => Promise<unknown>;
  screenshot: () => Promise<Buffer>;
  fill: (...args: never[]) => Promise<void>;
  click: (...args: never[]) => Promise<void>;
  press: (...args: never[]) => Promise<void>;
  waitForFunction: (...args: never[]) => Promise<void>;
  waitForSelector: (...args: never[]) => Promise<unknown>;
  url: () => string;
  evaluate: (fn: () => unknown) => Promise<unknown>;
  close: () => Promise<void>;
};
type MockContext = {
  network: PageNetworkCall[];
  consoleErrors: string[];
  pageErrors: string[];
  title?: string;
  bodyText?: string;
  landmarks?: PageLandmark[];
  boxes?: PageBoxes;
  filled?: string;
};
type MockPlaywright = PlaywrightLike & { _context: MockContext };

function startServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}
async function stopServer(server: http.Server) { await new Promise<void>((r) => server.close(r as () => void)); }

function createMockPlaywright({ flowNetwork = [], consoleErrors = [], pageErrors = [] }: {
  flowNetwork?: PageNetworkCall[];
  consoleErrors?: string[];
  pageErrors?: string[];
} = {}) {
  function makePage({ url = "http://localhost/", title = "App", bodyText = "", landmarks = [], boxes = {}, network = [] }: {
    url?: string;
    title?: string;
    bodyText?: string;
    landmarks?: PageLandmark[];
    boxes?: PageBoxes;
    network?: PageNetworkCall[];
  } = {}) {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const on = (ev: string, fn: (...args: never[]) => void) => { (handlers[ev] ||= []).push(fn as (...args: unknown[]) => void); };
    const emit = (ev: string, ...args: unknown[]) => { for (const fn of handlers[ev] || []) fn(...args); };
    const page = {
      on,
      __networkCalls: network,
      __consoleErrors: consoleErrors,
      __pageErrors: pageErrors,
      async goto(u: string) { url = u; for (const n of network) emit("response", { url: new URL(n.pathPattern, u).toString(), status: () => n.status, request: () => ({ method: () => n.method }), headers: () => ({ "content-type": n.contentType || "application/json" }) }); return { status: () => 200 }; },
      async title() { return title; },
      async $$eval(_sel: string, fn: (els: Array<{ tagName: string; textContent: string }>) => unknown) { return fn(landmarks.map((l) => ({ tagName: l.tag.toUpperCase(), textContent: l.text || "" }))); },
      async $eval(sel: string, fn: (el: { getBoundingClientRect: () => PageBox }) => unknown) {
        const box = boxes[sel] || { x: 0, y: 0, width: 1280, height: 100 };
        const prevWin = global.window;
        global.window = { innerWidth: 1280, innerHeight: 720 } as unknown as Window & typeof globalThis;
        try { return fn({ getBoundingClientRect: () => box }); } finally { global.window = prevWin; }
      },
      async screenshot() { return Buffer.from([137,80,78,71,13,10,26,10]); },
      async fill() {},
      async click() {},
      async press() {},
      async waitForFunction(_fn: (arg: unknown) => unknown, _arg: unknown, _opts?: { timeout?: number }) { return; },
      async waitForSelector() {},
      url() { return url; },
      async evaluate(fn: () => unknown) { return fn(); },
      async close() {}
    } as unknown as MockPage;
    // Provide DOM-like globals for evaluate when needed
    const origDoc = global.document;
    page.evaluate = async (fn: () => unknown) => {
      global.document = { body: { innerText: bodyText } } as unknown as Document;
      try { return fn(); } finally { global.document = origDoc; }
    };
    return page;
  }

  const context: MockContext = {
    network: flowNetwork,
    consoleErrors,
    pageErrors
  };

  return {
    chromium: {
      async launch() {
        return {
          async newPage({ viewport }: { viewport?: { width: number; height: number } } = {}) {
            // Return a page; tests will configure by scenario via context hooks
            const page = makePage({
              title: context.title || "Dashboard",
              bodyText: context.bodyText || "No tasks yet",
              landmarks: context.landmarks || [{ tag: "header", text: "" }, { tag: "nav", text: "" }, { tag: "main", text: "Tasks" }],
              boxes: context.boxes || { header: { x: 0, y: 0, width: 1280, height: 64 } },
              network: context.network || []
            });
            // capture fill/click effects
            page.fill = async (_sel: string, val: string) => { context.filled = val; };
            page.click = async (_sel: string) => { context.bodyText = `Tasks\n${context.filled || ""}`; page.__bodyText = context.bodyText; };
            page.evaluate = async (fn: () => unknown) => {
              const origDoc = global.document;
              global.document = { body: { innerText: context.bodyText } } as unknown as Document;
              try { return fn(); } finally { global.document = origDoc; }
            };
            page.waitForFunction = async (fn: (arg: unknown) => unknown, arg: unknown) => {
              const origDoc = global.document;
              global.document = { body: { innerText: context.bodyText } } as unknown as Document;
              try { const ok = fn(arg); if (!ok) throw new Error("waitFor timeout"); } finally { global.document = origDoc; }
            };
            page.$$eval = async (_sel: string, fn: (els: unknown[]) => unknown) => {
              if (_sel.includes("header,nav")) return fn((context.landmarks || [{ tag: "header", text: "" }, { tag: "nav", text: "" }, { tag: "main", text: "Tasks" }]).map((l) => ({ tagName: l.tag.toUpperCase(), textContent: l.text || "" })));
              if (_sel === "li.task-item") return fn(context.bodyText!.includes("Ship v0.2") ? [{}] : []);
              return fn([]);
            };
            return page;
          },
          async close() {}
        };
      }
    },
    _context: context
  } as unknown as MockPlaywright;
}

test("M3: HTTP fallback ingests routes + HTML landmarks without Playwright and verifies matching vs broken target", async () => {
  const good = await startServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Home</title></head><body><header>H</header><nav>N</nav><main><h1>Tasks</h1></main></body></html>");
    } else { res.writeHead(404); res.end("no"); }
  });
  const broken = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Broken</title></head><body><main>Empty</main></body></html>");
  });
  try {
    const result = await ingestWeb({ source: good.baseUrl, routes: ["/"], cwd: process.cwd() }, { playwright: null });
    assert.equal(result.domain, "web");
    assert.ok(result.invariants.length >= 1);
    assert.equal(result.invariants[0].type, "web_route");
    assert.ok(result.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    const inv = result.invariants[0];
    const pass = await verifyWebInvariant(inv, { target: good.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const fail = await verifyWebInvariant(inv, { target: broken.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures!.some((f) => f.includes("missing landmark") || f.includes("title")));
  } finally {
    await stopServer(good.server);
    await stopServer(broken.server);
  }
});

test("M3: mocked Playwright ingests & replays web_flow, networkCalls, and boundingBoxes; fails on console error/missing POST", async () => {
  const pw = createMockPlaywright({
    flowNetwork: [{ method: "POST", pathPattern: "/api/tasks", status: 201, contentType: "application/json" }]
  });
  pw._context.title = "Dashboard";
  pw._context.bodyText = "No tasks yet";
  pw._context.landmarks = [{ tag: "header", text: "" }, { tag: "nav", text: "" }, { tag: "main", text: "Tasks" }];
  pw._context.boxes = { header: { x: 0, y: 0, width: 1280, height: 64 } };

  const flow = {
    id: "inv-web-create-task",
    startPath: "/",
    viewport: { width: 1280, height: 720 },
    steps: [
      { action: "fill", selector: "[data-testid='task-input']", value: "Ship v0.2" },
      { action: "click", selector: "button[type='submit']" },
      { action: "waitFor", text: "Ship v0.2", timeoutMs: 3000 }
    ],
    expected: {
      finalUrlIncludes: "/",
      visibleText: ["Ship v0.2"],
      hiddenText: ["No tasks yet"],
      domAssertions: [{ selector: "li.task-item", minCount: 1 }],
      networkCalls: [{ method: "POST", pathPattern: "^/api/tasks$", status: 201 }],
      noConsoleErrors: true,
      noUncaughtExceptions: true
    }
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m3-web-"));
  try {
    const result = await ingestWeb({ source: "http://localhost:3000", routes: ["/"], flow, cwd: tmpDir }, { playwright: pw });
    assert.ok(result.invariants.some((i) => i.type === "web_flow"));
    const flowInv = result.invariants.find((i) => i.type === "web_flow")!;
    const pass = await verifyWebInvariant(flowInv, { target: "http://localhost:3000", cwd: tmpDir }, { playwright: pw });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    // Failing case: console error + missing POST
    const pwFail = createMockPlaywright({ flowNetwork: [], consoleErrors: ["boom"], pageErrors: [] });
    pwFail._context.title = "Dashboard";
    pwFail._context.bodyText = "No tasks yet";
    pwFail._context.landmarks = [{ tag: "header", text: "" }, { tag: "nav", text: "" }, { tag: "main", text: "Tasks" }];
    pwFail._context.boxes = { header: { x: 0, y: 0, width: 1280, height: 64 } };
    const fail = await verifyWebInvariant(flowInv, { target: "http://localhost:3000", cwd: tmpDir }, { playwright: pwFail });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures!.some((f) => f.includes("console error") || f.includes("missing network call")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M3: missing Playwright skips web_flow with ADAPTER_MISSING and sets incomplete when no other checks run", async () => {
  const contract = {
    schemaVersion: "0.2.0",
    target: { name: "web", domains: ["web"], sources: [{ id: "src-1", kind: "web", ref: "http://localhost" }] },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
    invariants: [
      {
        id: "inv-web-flow-only",
        domain: "web",
        type: "web_flow",
        severity: "hard",
        description: "flow",
        input: { startPath: "/", steps: [] },
        expected: {},
        tolerance: {}
      }
    ]
  } as unknown as ContractV02;
  const report = await verifyContract(contract, { target: "http://localhost:3000", cwd: process.cwd(), strict: false }, { playwright: null });
  assert.equal(report.gate.status, "incomplete");
  assert.equal(report.gate.exitCode, 2);
  assert.equal(report.results[0].status, "skipped");
  assert.equal(report.results[0].diagnostic!.code, "ADAPTER_MISSING");
});

test("M3: native http API oracle verifies JSON subset/schema", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "1.0.0" }));
      return;
    }
    res.writeHead(404); res.end();
  });
  try {
    const ingest = await ingestApi({ source: server.baseUrl, endpoints: [{ method: "GET", path: "/health" }] });
    assert.ok(ingest.invariants.length >= 1);
    const inv = ingest.invariants[0];
    const pass = await verifyApiRepoInvariant(inv, { target: server.baseUrl, cwd: process.cwd() });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const badInv = { ...inv, expected: { ...inv.expected, jsonSubset: { ok: false } } };
    const fail = await verifyApiRepoInvariant(badInv, { target: server.baseUrl, cwd: process.cwd() });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures!.some((f) => f.includes("jsonSubset")));
  } finally {
    await stopServer(server.server);
  }
});

test("M3: repo_exports catches missing exported function", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m3-repo-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "index.mjs"), "export function parse(){}\nexport function format(){}\n", "utf8");
    const ingest = await ingestRepo({ source: tmpDir, cwd: process.cwd() });
    assert.equal(ingest.invariants.length, 1);
    const inv = ingest.invariants[0];
    assert.ok(inv.expected.exports!.some((e) => e.name === "parse"));

    const pass = await verifyApiRepoInvariant(inv, { target: tmpDir, cwd: process.cwd() });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    fs.writeFileSync(path.join(tmpDir, "src", "index.mjs"), "export function parse(){}\n", "utf8");
    const fail = await verifyApiRepoInvariant(inv, { target: tmpDir, cwd: process.cwd() });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures!.some((f) => f.includes("missing export format")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M3: rea & CLI-Anything bridge fixtures import cleanly into valid v0.2 contracts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m3-bridge-"));
  try {
    const reaFile = path.join(tmpDir, "rea.json");
    const cliAnythingFile = path.join(tmpDir, "cli-anything.json");
    fs.writeFileSync(reaFile, JSON.stringify({
      contract: {
        invariants: [
          { id: "inv-rea-1", domain: "cli", type: "command", severity: "hard", input: { args: ["--help"] }, expected: { exitCode: 0 } }
        ]
      }
    }), "utf8");
    fs.writeFileSync(cliAnythingFile, JSON.stringify({
      invariants: [
        { id: "inv-cli-any-1", domain: "cli", type: "command", severity: "hard", input: { args: ["--version"] }, expected: { exitCode: 0 } }
      ]
    }), "utf8");

    const rea = await importRea(reaFile, { cwd: tmpDir });
    assert.equal(rea.sources[0].kind, "rea");
    assert.equal(rea.invariants.length, 1);
    const reaContract = { schemaVersion: "0.2.0", target: { name: "rea", domains: ["cli"], sources: rea.sources }, artifacts: rea.artifacts, thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} }, invariants: rea.invariants };
    assert.equal(validateContract(reaContract).ok, true);

    const ca = await importCliAnything(cliAnythingFile, { cwd: tmpDir });
    assert.equal(ca.sources[0].kind, "cli-anything");
    const caContract = { schemaVersion: "0.2.0", target: { name: "ca", domains: ["cli"], sources: ca.sources }, artifacts: ca.artifacts, thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} }, invariants: ca.invariants };
    assert.equal(validateContract(caContract).ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M3 regression: HTTP fallback checks title & h1 text, boundingBoxes without Playwright skips, http query params forward", async () => {
  const refApp = await startServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (u.pathname === "/items") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ filter: u.searchParams.get("status") }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Real Title</title></head><body><header>H</header><main><h1>Real Heading</h1></main></body></html>");
  });
  const badTitleAndH1 = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Wrong Title</title></head><body><header>H</header><main><h1>Wrong Heading</h1></main></body></html>");
  });

  try {
    const ing = await ingestWeb({ source: refApp.baseUrl, routes: ["/"], cwd: process.cwd() }, { playwright: null });
    const inv = ing.invariants[0];
    assert.equal(inv.expected.titleContains, "Real Title");
    assert.equal(inv.expected.landmarks!.find((l) => l.tag === "h1")?.textContains, "Real Heading");

    const pass = await verifyWebInvariant(inv, { target: refApp.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const fail = await verifyWebInvariant(inv, { target: badTitleAndH1.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures!.some((f) => f.includes("title missing")));
    assert.ok(fail.failures!.some((f) => f.includes("landmark <h1> missing text")));

    // boundingBoxes without Playwright must skip via dispatcher, NOT falsely pass
    const boxContract = {
      schemaVersion: "0.2.0",
      target: { name: "box", domains: ["web"], sources: [{ id: "src-1", kind: "web", ref: refApp.baseUrl }] },
      artifacts: { root: ".vibecode/artifacts", files: {} },
      thresholds: { hardBehavioralParity: 1, softPerceptualParity: 0.85, softGateMode: "warn", defaults: {} },
      invariants: [
        {
          id: "inv-web-box-only",
          domain: "web",
          type: "web_route",
          severity: "soft",
          description: "box layout",
          input: { path: "/" },
          expected: { status: 200, boundingBoxes: [{ selector: "header", bbox: { x: 0, y: 0, w: 1, h: 0.1 } }] },
          tolerance: { minLayoutIoU: 0.75 }
        }
      ]
    } as ContractV02;
    const boxReport = await verifyContract(boxContract, { target: refApp.baseUrl, cwd: process.cwd(), strict: false }, { playwright: null });
    assert.equal(boxReport.results[0].status, "skipped");
    assert.equal(boxReport.results[0].diagnostic?.code, "ADAPTER_MISSING");
    assert.equal(boxReport.gate.status, "incomplete");

    // HTTP query params forwarding
    const apiIng = await ingestApi({ source: refApp.baseUrl, endpoints: [{ method: "GET", path: "/items", query: { status: "done" } }] });
    assert.equal((apiIng.invariants[0].expected.jsonSubset as { filter: string }).filter, "done");
    const apiPass = await verifyApiRepoInvariant(apiIng.invariants[0], { target: refApp.baseUrl, cwd: process.cwd() });
    assert.equal(apiPass.status, "pass");
  } finally {
    await stopServer(refApp.server);
    await stopServer(badTitleAndH1.server);
  }
});

test("Minimal paragraph-only pages (like example.com) extract <p> landmark fallback and catch fake body text", async () => {
  const refMinimal = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><html><head><title>Example Domain</title></head><body><p>This domain is for use in documentation examples.</p></body></html>");
  });
  const fakeBody = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><html><head><title>Example Domain</title></head><body><p>Hello</p></body></html>");
  });

  try {
    const ing = await ingestWeb({ source: refMinimal.baseUrl, routes: ["/"], cwd: process.cwd() }, { playwright: null });
    const inv = ing.invariants[0];
    assert.equal(inv.expected.landmarks?.length, 1);
    assert.equal(inv.expected.landmarks?.[0].tag, "p");
    assert.ok(inv.expected.landmarks?.[0].textContains?.includes("This domain is for use in documentation"));

    const pass = await verifyWebInvariant(inv, { target: refMinimal.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const fail = await verifyWebInvariant(inv, { target: fakeBody.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures?.some((f) => f.includes("landmark <p> missing text")));
  } finally {
    await stopServer(refMinimal.server);
    await stopServer(fakeBody.server);
  }
});
