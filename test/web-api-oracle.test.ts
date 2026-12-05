import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { ContractV02, Invariant, PlaywrightLike } from "../dist/core/types.js";
import { VibecodeError } from "../dist/core/errors.js";
import { ingest as ingestWeb } from "../dist/ingestors/web.js";
import { verifyInvariant as verifyWebInvariant } from "../dist/oracles/web.js";
import { ingestApi, ingestRepo } from "../dist/ingestors/api-repo.js";
import { verifyInvariant as verifyApiRepoInvariant } from "../dist/oracles/api-repo.js";
import { importRea, importCliAnything } from "../dist/ingestors/bridges.js";
import {
  SENSITIVE_HEADER_NAMES,
  applyHoldoutPartition,
  ingestFromCommands,
  ingestFromHar,
  isSensitiveHeader,
  redactHeaders
} from "../dist/ingestors/trace.js";
import { verifyContract } from "../dist/oracles/index.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-web-m3-"));
  try {
    const result = await ingestWeb({ source: good.baseUrl, routes: ["/"], cwd: tmpDir }, { playwright: null });
    assert.equal(result.domain, "web");
    assert.ok(result.invariants.length >= 1);
    assert.equal(result.invariants[0].type, "web_route");
    assert.ok(result.warnings.some((w) => w.code === "ADAPTER_DEGRADED"));

    const inv = result.invariants[0];
    const pass = await verifyWebInvariant(inv, { target: good.baseUrl, cwd: tmpDir }, { playwright: null });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const fail = await verifyWebInvariant(inv, { target: broken.baseUrl, cwd: tmpDir }, { playwright: null });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures!.some((f) => f.includes("missing landmark") || f.includes("title")));
  } finally {
    await stopServer(good.server);
    await stopServer(broken.server);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-web-reg-"));
  try {
    const ing = await ingestWeb({ source: refApp.baseUrl, routes: ["/"], cwd: tmpDir }, { playwright: null });
    const inv = ing.invariants[0];
    assert.equal(inv.expected.titleContains, "Real Title");
    assert.equal(inv.expected.landmarks!.find((l) => l.tag === "h1")?.textContains, "Real Heading");

    const pass = await verifyWebInvariant(inv, { target: refApp.baseUrl, cwd: tmpDir }, { playwright: null });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const fail = await verifyWebInvariant(inv, { target: badTitleAndH1.baseUrl, cwd: tmpDir }, { playwright: null });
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
    const boxReport = await verifyContract(boxContract, { target: refApp.baseUrl, cwd: tmpDir, strict: false }, { playwright: null });
    assert.equal(boxReport.results[0].status, "skipped");
    assert.equal(boxReport.results[0].diagnostic?.code, "ADAPTER_MISSING");
    assert.equal(boxReport.gate.status, "incomplete");

    // HTTP query params forwarding
    const apiIng = await ingestApi({ source: refApp.baseUrl, endpoints: [{ method: "GET", path: "/items", query: { status: "done" } }] });
    assert.equal((apiIng.invariants[0].expected.jsonSubset as { filter: string }).filter, "done");
    const apiPass = await verifyApiRepoInvariant(apiIng.invariants[0], { target: refApp.baseUrl, cwd: tmpDir });
    assert.equal(apiPass.status, "pass");
  } finally {
    await stopServer(refApp.server);
    await stopServer(badTitleAndH1.server);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-web-min-"));
  try {
    const ing = await ingestWeb({ source: refMinimal.baseUrl, routes: ["/"], cwd: tmpDir }, { playwright: null });
    const inv = ing.invariants[0];
    assert.equal(inv.expected.landmarks?.length, 1);
    assert.equal(inv.expected.landmarks?.[0].tag, "p");
    assert.ok(inv.expected.landmarks?.[0].textContains?.includes("This domain is for use in documentation"));

    const pass = await verifyWebInvariant(inv, { target: refMinimal.baseUrl, cwd: tmpDir }, { playwright: null });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));

    const fail = await verifyWebInvariant(inv, { target: fakeBody.baseUrl, cwd: tmpDir }, { playwright: null });
    assert.equal(fail.status, "fail");
    assert.ok(fail.failures?.some((f) => f.includes("landmark <p> missing text")));
  } finally {
    await stopServer(refMinimal.server);
    await stopServer(fakeBody.server);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("ingestApi with a non-root endpoint URL probes that exact path instead of stripping it to /health and /", async () => {
  const apiSrv = await startServer((req, res) => {
    if (req.url === "/posts/1?expand=author") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 1, title: "Hello API" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  try {
    const ing = await ingestApi({ source: `${apiSrv.baseUrl}/posts/1?expand=author` });
    assert.equal(ing.invariants.length, 1);
    assert.equal(ing.invariants[0].input.path, "/posts/1");
    assert.equal(ing.invariants[0].input.query?.expand, "author");
    assert.equal(ing.invariants[0].expected.status, 200);
    assert.equal((ing.invariants[0].expected.jsonSubset as { id: number }).id, 1);

    const pass = await verifyApiRepoInvariant(ing.invariants[0], { target: apiSrv.baseUrl, cwd: process.cwd() });
    assert.equal(pass.status, "pass", JSON.stringify(pass.failures));
  } finally {
    await stopServer(apiSrv.server);
  }
});

test("WS-2C: API auth header forwarding, secret stripping, [REDACTED] skip, and candidateOutputHash", async () => {
  const server = await startServer((req, res) => {
    if (req.url === "/secure") {
      if (req.headers.authorization !== "Bearer api-secret" || req.headers["x-api-key"] !== "key-123") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, tenant: req.headers["x-tenant"] || null }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const ing = await ingestApi({
      source: server.baseUrl,
      headers: { Authorization: "Bearer api-secret", "X-Tenant": "acme" },
      endpoints: [
        {
          method: "GET",
          path: "/secure",
          headers: { "X-Api-Key": "key-123", Cookie: "session=xyz", "X-Custom": "safe" }
        }
      ]
    });

    const serialized = JSON.stringify(ing);
    assert.equal(serialized.includes("api-secret"), false);
    assert.equal(serialized.includes("key-123"), false);
    assert.equal(serialized.includes("session=xyz"), false);

    const inv = ing.invariants[0];
    assert.ok(inv);
    assert.equal(inv.type, "http");
    assert.equal(inv.expected.status, 200);
    assert.equal((inv.expected.jsonSubset as { tenant: string }).tenant, "acme");
    assert.deepEqual(inv.input.headers, { "X-Custom": "safe", "X-Tenant": "acme" });

    // Missing live auth headers -> 401 fail
    const failNoAuth = await verifyApiRepoInvariant(inv, { target: server.baseUrl, cwd: process.cwd() });
    assert.equal(failNoAuth.status, "fail");
    assert.ok(failNoAuth.failures?.some((f) => f.includes("401")));

    // Placeholder [REDACTED] in input.headers must not override or leak, and ctx.headers provides live auth
    const invWithRedacted: Invariant = {
      ...inv,
      input: {
        ...inv.input,
        headers: {
          ...inv.input.headers,
          Authorization: "[REDACTED]",
          "X-Api-Key": "[REDACTED]"
        }
      }
    };
    const passAuth = await verifyApiRepoInvariant(invWithRedacted, {
      target: server.baseUrl,
      cwd: process.cwd(),
      headers: { Authorization: "Bearer api-secret", "X-Api-Key": "key-123" }
    });
    assert.equal(passAuth.status, "pass", JSON.stringify(passAuth.failures));
    const expectedBody = JSON.stringify({ ok: true, tenant: "acme" });
    const expectedHash = crypto.createHash("sha256").update(expectedBody, "utf8").digest("hex");
    assert.equal(passAuth.metrics?.candidateOutputHash, expectedHash);
  } finally {
    await stopServer(server.server);
  }
});

test("WS-2C: trace helpers, ingestFromCommands, and ingestFromHar filter, partition holdouts, and redact secrets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-trace-"));
  try {
    // 1. Header redaction helpers
    for (const h of ["Authorization", "Cookie", "Set-Cookie", "X-Api-Key", "Proxy-Authorization", "X-Auth-Token"]) {
      assert.equal(SENSITIVE_HEADER_NAMES.has(h.toLowerCase()), true);
      assert.equal(isSensitiveHeader(` ${h} `), true);
    }
    assert.equal(isSensitiveHeader("X-Trace-Id"), false);

    const sampleHeaders = {
      Authorization: "Bearer tok",
      Cookie: "c=1",
      "X-Trace": "t1"
    };
    assert.deepEqual(redactHeaders(sampleHeaders, "strip"), { "X-Trace": "t1" });
    assert.deepEqual(redactHeaders(sampleHeaders, "mask"), {
      Authorization: "[REDACTED]",
      Cookie: "[REDACTED]",
      "X-Trace": "t1"
    });

    // 2. applyHoldoutPartition across sizes
    const makeInv = (idx: number): Invariant => ({
      id: `inv-p-${idx}`,
      domain: "cli",
      type: "command",
      severity: "hard",
      description: `Probe ${idx}`,
      tags: ["cli"],
      input: { args: [`--arg-${idx}`] },
      expected: { exitCode: 0 },
      tolerance: {}
    });
    assert.equal(applyHoldoutPartition([makeInv(1)], "Hint").some((i) => i.holdout), false);
    const p2 = applyHoldoutPartition([makeInv(1), makeInv(2)], "Hint");
    assert.equal(p2[0].holdout, undefined);
    assert.equal(p2[1].holdout, true);
    assert.equal(p2[1].holdoutHint, "Hint probe #1");

    const p10 = applyHoldoutPartition(Array.from({ length: 10 }, (_, i) => makeInv(i)), "Holdout CLI trace");
    assert.equal(p10.filter((i) => i.holdout === true).length, 2);
    assert.equal(p10[0].holdout, undefined);

    // 3. ingestFromCommands validation errors + end-to-end execution
    await assert.rejects(
      () => ingestFromCommands({ fromCommands: "missing.txt", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    const emptyCmdFile = path.join(tmpDir, "empty-cmds.txt");
    fs.writeFileSync(emptyCmdFile, "# comment only\n\n   # another comment\n", "utf8");
    await assert.rejects(
      () => ingestFromCommands({ fromCommands: emptyCmdFile, cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const cliScript = path.join(tmpDir, "trace-cli.mjs");
    fs.writeFileSync(
      cliScript,
      [
        'const args = process.argv.slice(2);',
        'if (args[0] === "--help" || args[0] === "-h") { console.log("Usage: trace-cli <cmd>"); process.exit(0); }',
        'if (args[0] === "--version") { console.log("1.0.0"); process.exit(0); }',
        'if (args[0] === "echo") { console.log(JSON.stringify({ mode: args[1] || "none", env: process.env.TRACE_ENV || "" })); process.exit(0); }',
        'if (args[0] === "sum") { console.log(String(Number(args[1] || 0) + Number(args[2] || 0))); process.exit(0); }',
        'console.error("unknown command"); process.exit(2);'
      ].join("\n"),
      "utf8"
    );

    const cmdTraceFile = path.join(tmpDir, "commands.txt");
    const relScript = "./trace-cli.mjs";
    fs.writeFileSync(
      cmdTraceFile,
      [
        "# recorded CLI trace",
        "",
        `"${process.execPath}" ${relScript} echo alpha`,
        `"${process.execPath}" ${relScript} echo beta`,
        `"${process.execPath}" ${relScript} sum 2 3`,
        `"${process.execPath}" ${relScript} sum 10 20`,
        `"${process.execPath}" ${relScript} echo gamma`
      ].join("\n"),
      "utf8"
    );

    const cmdIng = await ingestFromCommands({
      fromCommands: "commands.txt",
      cwd: tmpDir,
      env: { TRACE_ENV: "ok" }
    });
    assert.equal(cmdIng.domain, "cli");
    assert.equal(cmdIng.sources[0]?.meta?.traceCommandCount, 5);
    assert.ok(cmdIng.invariants.some((i) => i.holdout === true));
    assert.ok(cmdIng.invariants.filter((i) => i.holdout === true).length >= Math.floor(cmdIng.invariants.length * 0.2));
    assert.equal(cmdIng.invariants[0]?.holdout, undefined);

    const cmdContract = makeDefaultContract({
      name: "trace-cli-test",
      domain: "cli",
      source: String(cmdIng.sources[0]?.ref || "")
    });
    cmdContract.target.sources = cmdIng.sources;
    cmdContract.invariants = cmdIng.invariants;
    assert.equal(validateContract(cmdContract).ok, true);

    const cmdReport = await verifyContract(cmdContract, {
      target: String(cmdIng.sources[0]?.ref || ""),
      cwd: tmpDir,
      strict: true
    });
    assert.equal(cmdReport.gate.status, "pass", JSON.stringify(cmdReport.results));

    // Also verify explicit options.source stripping
    const explicitCmdFile = path.join(tmpDir, "explicit-cmds.txt");
    fs.writeFileSync(explicitCmdFile, "echo alpha\nsum 4 5\n", "utf8");
    const explicitIng = await ingestFromCommands({
      source: `"${process.execPath}" ${relScript}`,
      fromCommands: "explicit-cmds.txt",
      cwd: tmpDir
    });
    assert.ok(explicitIng.invariants.some((i) => JSON.stringify(i.input.args) === JSON.stringify(["echo", "alpha"])));

    // 4. ingestFromHar validation, filtering, deduplication, schema extraction, holdout partition, and secret stripping
    await assert.rejects(
      () => ingestFromHar({ fromHar: "missing.har", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "TARGET_MISSING"
    );

    const badHarFile = path.join(tmpDir, "bad.har");
    fs.writeFileSync(badHarFile, JSON.stringify({ log: {} }), "utf8");
    await assert.rejects(
      () => ingestFromHar({ fromHar: "bad.har", cwd: tmpDir }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );

    const harSecretValues = [
      "Bearer har-jwt-secret",
      "session=har-cookie-secret",
      "set=har-set-cookie",
      "har-api-key-secret",
      "Basic proxy-secret",
      "har-x-auth-token-secret"
    ];

    const harDoc = {
      log: {
        version: "1.2",
        entries: [
          // Filtered out: non-HTTP & static assets
          { request: { method: "GET", url: "data:text/plain,hello" }, response: { status: 200, content: { mimeType: "text/plain", text: "hello" } } },
          { request: { method: "GET", url: "https://app.example.com/app.css" }, response: { status: 200, content: { mimeType: "text/css", text: "body{}" } } },
          { request: { method: "GET", url: "https://app.example.com/bundle.js" }, response: { status: 200, content: { mimeType: "application/javascript", text: "" } } },
          { request: { method: "GET", url: "https://app.example.com/logo.png" }, response: { status: 200, content: { mimeType: "image/png", text: "" } } },
          { request: { method: "GET", url: "https://app.example.com/font.woff2" }, response: { status: 200, content: { mimeType: "font/woff2", text: "" } } },
          { request: { method: "GET", url: "https://app.example.com/favicon.ico" }, response: { status: 404, content: { mimeType: "image/x-icon", text: "" } } },
          // Entry 1: HTML web_route
          {
            request: {
              method: "GET",
              url: "https://app.example.com/dashboard?tab=overview",
              headers: [
                { name: "Authorization", value: harSecretValues[0] },
                { name: "Cookie", value: harSecretValues[1] },
                { name: "X-Trace-Id", value: "trace-html" }
              ]
            },
            response: {
              status: 200,
              headers: [{ name: "Set-Cookie", value: harSecretValues[2] }],
              content: {
                mimeType: "text/html; charset=utf-8",
                text: "<html><head><title>App Dashboard</title></head><body><nav>Nav</nav><main><h1>Overview</h1></main></body></html>"
              }
            }
          },
          // Entry 2: GET JSON API + duplicate of same request (must be deduped)
          {
            request: {
              method: "GET",
              url: "https://app.example.com/api/items?limit=10",
              headers: [
                { name: "X-Api-Key", value: harSecretValues[3] },
                { name: "Proxy-Authorization", value: harSecretValues[4] },
                { name: "X-Auth-Token", value: harSecretValues[5] },
                { name: "X-Client", value: "web" }
              ]
            },
            response: {
              status: 200,
              content: {
                mimeType: "application/json",
                text: JSON.stringify({ ok: true, items: [{ id: 1, name: "Item 1" }] })
              }
            }
          },
          {
            request: { method: "GET", url: "https://app.example.com/api/items?limit=10", headers: [] },
            response: { status: 200, content: { mimeType: "application/json", text: JSON.stringify({ ok: true }) } }
          },
          // Entry 3: POST JSON API
          {
            request: {
              method: "POST",
              url: "https://app.example.com/api/items",
              headers: [{ name: "Content-Type", value: "application/json" }],
              postData: { text: JSON.stringify({ title: "New Item" }) }
            },
            response: {
              status: 201,
              content: {
                mimeType: "application/json",
                text: JSON.stringify({ id: 2, title: "New Item" })
              }
            }
          },
          // Entry 4: GET health
          {
            request: { method: "GET", url: "https://app.example.com/api/health", headers: [] },
            response: { status: 200, content: { mimeType: "application/json", text: JSON.stringify({ status: "healthy" }) } }
          },
          // Entry 5: GET user
          {
            request: { method: "GET", url: "https://app.example.com/api/me", headers: [] },
            response: { status: 200, content: { mimeType: "application/json", text: JSON.stringify({ id: 99, role: "member" }) } }
          }
        ]
      }
    };

    const harFile = path.join(tmpDir, "session.har");
    fs.writeFileSync(harFile, JSON.stringify(harDoc), "utf8");

    const harIng = await ingestFromHar({ fromHar: "session.har", cwd: tmpDir });
    assert.equal(harIng.invariants.length, 5);
    assert.equal(harIng.invariants.some((i) => (i.type as string) === "api_endpoint"), false);

    const webInv = harIng.invariants.find((i) => i.type === "web_route");
    assert.ok(webInv);
    assert.equal(webInv.domain, "web");
    assert.equal(webInv.input.path, "/dashboard?tab=overview");
    assert.deepEqual(webInv.input.headers, { "X-Trace-Id": "trace-html" });
    assert.equal(webInv.expected.titleContains, "App Dashboard");
    assert.equal(webInv.expected.noPageErrors, true);
    assert.equal(webInv.expected.noServerErrors, true);

    const apiInvs = harIng.invariants.filter((i) => i.type === "http");
    assert.equal(apiInvs.length, 4);
    assert.ok(apiInvs.every((i) => i.domain === "api"));
    assert.deepEqual(apiInvs[0].input.query, { limit: "10" });
    assert.deepEqual(apiInvs[0].input.headers, { "X-Client": "web" });
    assert.deepEqual(apiInvs[1].input.body, { title: "New Item" });
    assert.equal(apiInvs[1].expected.status, 201);

    // Holdout partition (~20% of 5 = 1 holdout) with non-leaking hint
    const harHoldouts = harIng.invariants.filter((i) => i.holdout === true);
    assert.equal(harHoldouts.length, 1);
    assert.match(harHoldouts[0].holdoutHint || "", /^Holdout trace request probe #\d+$/);

    // Zero raw secrets anywhere in emitted HAR result
    const harJson = JSON.stringify(harIng);
    for (const secret of harSecretValues) {
      assert.equal(harJson.includes(secret), false, `Secret leaked in HAR output: ${secret}`);
    }

    const harContract = makeDefaultContract({
      name: "har-trace",
      domain: harIng.domain,
      source: String(harIng.sources[0]?.ref || "")
    });
    harContract.target.domains = [...new Set(harIng.invariants.map((i) => i.domain))];
    harContract.target.sources = harIng.sources;
    harContract.invariants = harIng.invariants;
    const harVal = validateContract(harContract);
    assert.equal(harVal.ok, true, JSON.stringify(harVal.errors));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cycle 5: web_route responsiveViewports runs multi-viewport audits in HTTP fallback and Playwright modes", async () => {
  const responsiveHtml = [
    "<!doctype html><html><head>",
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    "<title>Responsive App</title>",
    "<style>.container { width: 1200px; max-width: 100%; }</style>",
    "</head><body><main class='container'><h1>Clean</h1></main></body></html>"
  ].join("");

  const brokenHtml = [
    "<!doctype html><html><head>",
    "<title>Broken Mobile</title>",
    "<style>.hero { width: 1200px; }</style>",
    "</head><body><main><h1>Overflow</h1><div id='wide-card' style='min-width: 900px'>Wide</div></main></body></html>"
  ].join("");

  const cleanSrv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(responsiveHtml);
  });
  const brokenSrv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(brokenHtml);
  });

  const viewports = [
    { name: "mobile", width: 390, height: 844 },
    { name: "desktop", width: 1440, height: 900 }
  ];

  const routeInv: Invariant = {
    id: "inv-web-responsive",
    domain: "web",
    type: "web_route",
    severity: "hard",
    description: "Responsive multi-viewport check",
    tags: ["web", "responsive"],
    input: { path: "/" },
    expected: {
      status: 200,
      landmarks: [{ tag: "main", required: true }],
      responsiveViewports: viewports
    },
    tolerance: {}
  };

  try {
    // 1. HTTP fallback passes clean responsive HTML
    const fetchPass = await verifyWebInvariant(routeInv, { target: cleanSrv.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(fetchPass.status, "pass", JSON.stringify(fetchPass.failures));
    const passResp = fetchPass.metrics?.responsive as { passed: boolean; viewportsChecked: number; failedViewports: string[] };
    assert.ok(passResp);
    assert.equal(passResp.passed, true);
    assert.equal(passResp.viewportsChecked, 2);
    assert.deepEqual(passResp.failedViewports, []);
    assert.equal(fetchPass.diff, undefined);

    // 2. HTTP fallback fails fixed-width overflow + missing viewport meta on mobile
    const fetchFail = await verifyWebInvariant(routeInv, { target: brokenSrv.baseUrl, cwd: process.cwd() }, { playwright: null });
    assert.equal(fetchFail.status, "fail");
    assert.ok((fetchFail.failures ?? []).some((f) => f.startsWith("responsive [mobile] MISSING_VIEWPORT_META:")));
    assert.ok((fetchFail.failures ?? []).some((f) => f.startsWith("responsive [mobile] HORIZONTAL_OVERFLOW:")));
    const failResp = fetchFail.metrics?.responsive as { passed: boolean; failedViewports: string[] };
    assert.equal(failResp.passed, false);
    assert.deepEqual(failResp.failedViewports, ["mobile"]);
    assert.ok(Array.isArray(fetchFail.diff?.responsiveIssues) && (fetchFail.diff?.responsiveIssues as unknown[]).length >= 2);

    // 3. Playwright mode with setViewportSize captures live viewport DOM measurements and restores viewport
    const seenViewports: Array<{ width: number; height: number }> = [];
    let currentWidth = 1280;
    const makePwForResponsive = (overflowOnMobile: boolean): PlaywrightLike => ({
      chromium: {
        async launch() {
          return {
            async newPage() {
              return {
                async goto() { return { status: () => 200, url: () => "http://localhost/", request: () => ({ method: () => "GET" }), headers: () => ({}) }; },
                async title() { return "Playwright App"; },
                async $$eval<R>(_sel: string, fn: (els: Element[]) => R): Promise<R> {
                  return fn([{ tagName: "MAIN", textContent: "OK" } as unknown as Element]);
                },
                async $eval() { return null as never; },
                async screenshot() { return Buffer.alloc(0); },
                async fill() {},
                async click() {},
                async press() {},
                async selectOption() { return []; },
                async waitForSelector() { return null; },
                async setViewportSize(vp: { width: number; height: number }) {
                  seenViewports.push(vp);
                  currentWidth = vp.width;
                },
                async evaluate<R>(fn: () => R): Promise<R> {
                  const origDoc = global.document;
                  const isNarrow = currentWidth <= 400;
                  const mockEls =
                    isNarrow && overflowOnMobile
                      ? [
                          {
                            tagName: "BUTTON",
                            id: "btn-a",
                            getAttribute: (k: string) => (k === "id" ? "btn-a" : null),
                            getBoundingClientRect: () => ({ x: 10, y: 10, width: 100, height: 40 })
                          },
                          {
                            tagName: "BUTTON",
                            id: "btn-b",
                            getAttribute: (k: string) => (k === "id" ? "btn-b" : null),
                            getBoundingClientRect: () => ({ x: 60, y: 10, width: 100, height: 40 })
                          }
                        ]
                      : [
                          {
                            tagName: "MAIN",
                            id: "content",
                            getAttribute: (k: string) => (k === "id" ? "content" : null),
                            getBoundingClientRect: () => ({ x: 16, y: 16, width: currentWidth - 32, height: 200 })
                          }
                        ];
                  global.document = {
                    documentElement: {
                      scrollWidth: isNarrow && overflowOnMobile ? 540 : currentWidth,
                      scrollHeight: 900
                    },
                    body: {
                      innerText: "OK",
                      scrollWidth: isNarrow && overflowOnMobile ? 540 : currentWidth,
                      scrollHeight: 900
                    },
                    querySelectorAll: (sel: string) =>
                      sel === "meta"
                        ? [{ getAttribute: (k: string) => (k === "name" ? "viewport" : null) }]
                        : mockEls
                  } as unknown as Document;
                  try {
                    return fn();
                  } finally {
                    global.document = origDoc;
                  }
                },
                async close() {}
              };
            },
            async close() {}
          };
        }
      }
    });

    const pwFail = await verifyWebInvariant(
      routeInv,
      { target: "http://localhost:3000", cwd: process.cwd() },
      { playwright: makePwForResponsive(true) }
    );
    assert.equal(pwFail.status, "fail");
    assert.ok((pwFail.failures ?? []).some((f) => f.startsWith("responsive [mobile] HORIZONTAL_OVERFLOW:")));
    assert.ok((pwFail.failures ?? []).some((f) => f.startsWith("responsive [mobile] ELEMENT_OVERLAP:")));
    assert.ok(Array.isArray(pwFail.diff?.responsiveIssues) && (pwFail.diff?.responsiveIssues as unknown[]).length >= 2);
    assert.deepEqual(seenViewports, [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
      { width: 1280, height: 720 }
    ]);

    const pwPass = await verifyWebInvariant(
      routeInv,
      { target: "http://localhost:3000", cwd: process.cwd() },
      { playwright: makePwForResponsive(false) }
    );
    assert.equal(pwPass.status, "pass", JSON.stringify(pwPass.failures));
    assert.equal((pwPass.metrics?.responsive as { passed?: boolean })?.passed, true);

    // 4. Playwright mock page WITHOUT setViewportSize falls back cleanly to extractResponsiveSnapshotFromHtml
    const pwNoResize: PlaywrightLike = {
      chromium: {
        async launch() {
          return {
            async newPage() {
              return {
                async goto() { return { status: () => 200, url: () => "http://localhost/", request: () => ({ method: () => "GET" }), headers: () => ({}) }; },
                async title() { return "Fallback Page"; },
                async $$eval<R>(_sel: string, fn: (els: Element[]) => R): Promise<R> {
                  return fn([{ tagName: "MAIN", textContent: "OK" } as unknown as Element]);
                },
                async $eval() { return null as never; },
                async screenshot() { return Buffer.alloc(0); },
                async fill() {},
                async click() {},
                async press() {},
                async selectOption() { return []; },
                async waitForSelector() { return null; },
                async content() { return brokenHtml; },
                async evaluate<R>(fn: () => R): Promise<R> {
                  const origDoc = global.document;
                  global.document = { body: { innerText: "Overflow" } } as unknown as Document;
                  try { return fn(); } finally { global.document = origDoc; }
                },
                async close() {}
              };
            },
            async close() {}
          };
        }
      }
    };
    const pwFallbackFail = await verifyWebInvariant(
      routeInv,
      { target: "http://localhost:3000", cwd: process.cwd() },
      { playwright: pwNoResize }
    );
    assert.equal(pwFallbackFail.status, "fail");
    assert.ok((pwFallbackFail.failures ?? []).some((f) => f.startsWith("responsive [mobile] HORIZONTAL_OVERFLOW:")));
    assert.equal((pwFallbackFail.metrics?.responsive as { viewportsChecked?: number })?.viewportsChecked, 2);
  } finally {
    await stopServer(cleanSrv.server);
    await stopServer(brokenSrv.server);
  }
});

test("security hardening: api-repo and web oracles reject file:// / cross-origin SSRF / vault escapes and scrub URL secrets", async () => {
  // 1. api-repo http: blocks file://, protocol-relative, and cross-origin paths + scrubs credentials
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls++;
    return { status: 200, headers: {}, text: '{"ok":true}', json: { ok: true } };
  };
  for (const hostilePath of ["file:///etc/passwd", "https://evil.test/steal", "//169.254.169.254/latest"]) {
    const out = await verifyApiRepoInvariant(
      {
        id: "http-ssrf",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "ssrf",
        tags: [],
        input: { path: hostilePath, headers: { Authorization: "Bearer API_SECRET_TOKEN_XYZ9" } },
        expected: { status: 200 },
        tolerance: {}
      },
      { target: "http://admin:SuperSecretUrlPass99@127.0.0.1:9999" },
      { fetchWithTimeout: mockFetch }
    );
    assert.equal(out.status, "fail", `must reject ${hostilePath}`);
    const serialized = JSON.stringify(out);
    assert.equal(serialized.includes("SuperSecretUrlPass99"), false);
    assert.equal(serialized.includes("API_SECRET_TOKEN_XYZ9"), false);
  }
  assert.equal(fetchCalls, 0);

  // 2. api-repo repo_exports: blocks vault target and traversal filesPresent
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-repo-sec-"));
  const outsideFile = path.join(os.tmpdir(), "outside-secret.js");
  fs.writeFileSync(outsideFile, "export const leaked = true;\n", "utf8");
  try {
    await assert.rejects(
      () =>
        verifyApiRepoInvariant(
          {
            id: "repo-vault",
            domain: "repo",
            type: "repo_exports",
            severity: "hard",
            description: "vault",
            tags: [],
            input: {},
            expected: { filesPresent: ["a.js"] },
            tolerance: {}
          },
          { target: ".vibecode-vault", cwd: tmpRepo }
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    const traversalOut = await verifyApiRepoInvariant(
      {
        id: "repo-trav",
        domain: "repo",
        type: "repo_exports",
        severity: "hard",
        description: "trav",
        tags: [],
        input: { modulePath: "../outside-secret.js" },
        expected: { filesPresent: ["../outside-secret.js"], exports: [{ name: "leaked", kind: "const" }] },
        tolerance: {}
      },
      { target: tmpRepo, cwd: tmpRepo }
    );
    assert.equal(traversalOut.status, "fail");
    assert.ok((traversalOut.failures ?? []).some((f) => f.includes("missing file")));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }

  // 3. web_route, web_flow, web_network reject cross-origin & file:// SSRF cleanly
  let webFetchCalls = 0;
  const routeSsrf = await verifyWebInvariant(
    {
      id: "web-ssrf",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "web ssrf",
      tags: [],
      input: { path: "https://evil.test/steal" },
      expected: { status: 200 },
      tolerance: {}
    },
    { target: "http://127.0.0.1:9999" },
    {
      playwright: null,
      fetchRoute: async () => {
        webFetchCalls++;
        return { status: 200, title: "x", landmarks: [], html: "" };
      }
    }
  );
  assert.equal(routeSsrf.status, "fail");
  assert.equal(webFetchCalls, 0);
  assert.match((routeSsrf.failures ?? []).join("\n"), /invalid URL|different origin/i);

  const mockFlowPw = createMockPlaywright();
  const flowSsrf = await verifyWebInvariant(
    {
      id: "flow-ssrf",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "flow ssrf",
      tags: [],
      input: { startPath: "file:///etc/passwd", steps: [] },
      expected: {},
      tolerance: {}
    },
    { target: "http://127.0.0.1:9999" },
    { playwright: mockFlowPw }
  );
  assert.equal(flowSsrf.status, "fail");
  assert.match((flowSsrf.failures ?? []).join("\n"), /invalid startPath URL|Unsupported URL protocol/i);

  const netSsrf = await verifyWebInvariant(
    {
      id: "net-ssrf",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "net ssrf",
      tags: [],
      input: { triggerPath: "//evil.test/api" },
      expected: {},
      tolerance: {}
    },
    { target: "http://127.0.0.1:9999" },
    { playwright: mockFlowPw }
  );
  assert.equal(netSsrf.status, "fail");
  assert.match((netSsrf.failures ?? []).join("\n"), /invalid URL|protocol-relative/i);
});

