import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { VibecodeError } from "../dist/core/errors.js";
import { encodePng } from "../dist/core/png.js";
import { makeDefaultContract, validateContract } from "../dist/core/schema.js";
import type {
  ContractV02,
  Invariant,
  PlaywrightBrowserLike,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike,
  RgbaImage
} from "../dist/core/types.js";
import {
  extractHtmlHrefs,
  ingest as ingestWeb,
  normalizeSameOriginHref
} from "../dist/ingestors/web.js";
import { verifyInvariant as verifyImageInvariant } from "../dist/oracles/image.js";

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
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function makeTempDir(prefix = "vibecode-deep-web-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestPngBuffer(width = 16, height = 16): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const top = y < height / 2;
      data[i] = top ? 30 : 220;
      data[i + 1] = top ? 144 : 70;
      data[i + 2] = top ? 255 : 40;
      data[i + 3] = 255;
    }
  }
  const img: RgbaImage = { width, height, data };
  return encodePng(img);
}

function htmlPage(title: string, heading: string, links: string[]): string {
  const anchors = links.map((href) => `<a href="${href}">${href}</a>`).join(" ");
  return `<!doctype html><html><head><title>${title}</title></head><body><header>Site</header><nav>${anchors}</nav><main><h1>${heading}</h1></main></body></html>`;
}

function createGraphServer() {
  const pLinks = Array.from({ length: 15 }, (_, idx) => `/p${idx + 1}`);
  return startServer((req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        htmlPage("Home", "Welcome", [
          "/a",
          "/b",
          "https://evil.example/x",
          "/favicon.ico",
          "/app.css",
          "/logo.png"
        ])
      );
      return;
    }
    if (pathname === "/a") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(htmlPage("Page A", "Heading A", ["/c", "/"]));
      return;
    }
    if (pathname === "/b") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(htmlPage("Page B", "Heading B", pLinks));
      return;
    }
    if (pathname === "/c") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(htmlPage("Page C", "Heading C", []));
      return;
    }
    if (/^\/p([1-9]|1[0-5])$/.test(pathname)) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(htmlPage(`Page ${pathname}`, `Heading ${pathname}`, []));
      return;
    }
    if (pathname === "/secret-admin") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(htmlPage("Secret Admin", "Admin Console", []));
      return;
    }
    res.writeHead(404, { "content-type": "text/html" });
    res.end("<html><head><title>404</title></head><body><h1>Not Found</h1></body></html>");
  });
}

interface WebMockOptions {
  screenshotBuffer: Buffer;
  linksByPath?: Record<string, string[]>;
  selectorCalls?: string[];
  gotoUrls?: string[];
  events?: string[];
  throwOnGoto?: boolean;
}

function createMockPlaywright(opts: WebMockOptions): PlaywrightLike {
  const selectorCalls = opts.selectorCalls ?? [];
  const gotoUrls = opts.gotoUrls ?? [];
  const events = opts.events ?? [];

  const browser: PlaywrightBrowserLike = {
    async newPage() {
      let currentUrl = "http://127.0.0.1/";
      const page: PlaywrightPageLike = {
        on() {
          /* no-op */
        },
        async goto(url: string): Promise<PlaywrightResponseLike> {
          currentUrl = url;
          gotoUrls.push(url);
          if (opts.throwOnGoto) {
            throw new Error(`mock goto failed for ${url}`);
          }
          return {
            url: () => url,
            status: () => 200,
            request: () => ({ method: () => "GET" }),
            headers: () => ({ "content-type": "text/html" })
          };
        },
        async title() {
          const p = new URL(currentUrl).pathname;
          return `Title ${p}`;
        },
        async $$eval<R>(selector: string, fn: (elements: Element[]) => R): Promise<R> {
          selectorCalls.push(selector);
          const p = new URL(currentUrl).pathname;
          if (selector === "a[href]") {
            const hrefs = opts.linksByPath?.[p] ?? [];
            const fakeLinks = hrefs.map(
              (href) =>
                ({
                  getAttribute: (name: string) => (name === "href" ? href : null)
                }) as unknown as Element
            );
            return fn(fakeLinks);
          }
          const fakeLandmarks = [
            { tagName: "HEADER", textContent: "Top" },
            { tagName: "MAIN", textContent: `Body ${p}` },
            { tagName: "H1", textContent: `Heading ${p}` }
          ] as unknown as Element[];
          return fn(fakeLandmarks);
        },
        async $eval<R>(_selector: string, fn: (element: Element) => R): Promise<R> {
          const prevWin = globalThis.window;
          globalThis.window = { innerWidth: 1280, innerHeight: 720 } as unknown as Window & typeof globalThis;
          try {
            return fn({
              getBoundingClientRect: () => ({ x: 0, y: 0, width: 640, height: 80 })
            } as unknown as Element);
          } finally {
            globalThis.window = prevWin;
          }
        },
        async screenshot(shotOpts?: { path?: string; fullPage?: boolean }) {
          if (shotOpts?.path) {
            fs.mkdirSync(path.dirname(shotOpts.path), { recursive: true });
            fs.writeFileSync(shotOpts.path, opts.screenshotBuffer);
          }
          return opts.screenshotBuffer;
        },
        async close() {
          events.push("page.close");
        },
        async fill() {
          /* no-op */
        },
        async click() {
          /* no-op */
        },
        async press() {
          /* no-op */
        },
        async selectOption() {
          return [];
        },
        async waitForSelector() {
          return {};
        },
        async evaluate<R>(fn: () => R): Promise<R> {
          return fn();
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
        return browser;
      }
    }
  };
}

test("normalizeSameOriginHref and extractHtmlHrefs filter non-navigational and cross-origin links", () => {
  const base = "http://127.0.0.1:4000/docs/";
  assert.equal(normalizeSameOriginHref("/a", base), "/a");
  assert.equal(normalizeSameOriginHref("guide", base), "/docs/guide");
  assert.equal(normalizeSameOriginHref("http://127.0.0.1:4000/pricing?plan=pro", base), "/pricing");
  assert.equal(normalizeSameOriginHref("https://evil.example/x", base), null);
  assert.equal(normalizeSameOriginHref("#section", base), null);
  assert.equal(normalizeSameOriginHref("mailto:test@example.com", base), null);
  assert.equal(normalizeSameOriginHref("javascript:void(0)", base), null);
  assert.equal(normalizeSameOriginHref("tel:+123456", base), null);
  assert.equal(normalizeSameOriginHref("data:text/plain,hi", base), null);
  assert.equal(normalizeSameOriginHref("/favicon.ico", base), null);
  assert.equal(normalizeSameOriginHref("/app.css", base), null);
  assert.equal(normalizeSameOriginHref("/bundle.mjs", base), null);
  assert.equal(normalizeSameOriginHref("/logo.png", base), null);
  assert.equal(normalizeSameOriginHref("/font.woff2", base), null);
  assert.equal(normalizeSameOriginHref("/brochure.pdf", base), null);

  const html = `
    <a class="x" href="/a">A</a>
    <a href='/b'>B</a>
    <a href="#top">Top</a>
    <a href="https://evil.example/x">Evil</a>
  `;
  assert.deepEqual(extractHtmlHrefs(html), ["/a", "/b", "https://evil.example/x"]);
});

test("BFS crawlDepth 1..3 discovers same-origin routes up to 12 and validates crawlDepth bounds", async () => {
  const { server, baseUrl } = await createGraphServer();
  const tmpDir = makeTempDir();
  try {
    const d1 = await ingestWeb({ source: baseUrl, crawlDepth: 1, cwd: tmpDir }, { playwright: null });
    assert.deepEqual(d1.sources[0]?.meta?.routes, ["/"]);

    const d2 = await ingestWeb({ source: baseUrl, crawlDepth: 2, cwd: tmpDir }, { playwright: null });
    assert.deepEqual(d2.sources[0]?.meta?.routes, ["/", "/a", "/b"]);

    const d3 = await ingestWeb({ source: baseUrl, crawlDepth: 3, cwd: tmpDir }, { playwright: null });
    const d3Routes = d3.sources[0]?.meta?.routes as string[];
    assert.equal(d3Routes.length, 12);
    assert.equal(d3Routes.includes("/c"), true);
    assert.deepEqual(d3Routes.slice(0, 4), ["/", "/a", "/b", "/c"]);
    assert.equal(d3Routes.includes("https://evil.example/x"), false);
    assert.equal(d3Routes.includes("/favicon.ico"), false);
    assert.equal(d3Routes.includes("/app.css"), false);
    assert.equal(d3Routes.includes("/logo.png"), false);

    const contract = makeDefaultContract({ name: "bfs-web", domain: "web", source: baseUrl });
    contract.target.sources = d3.sources;
    contract.artifacts = d3.artifacts;
    contract.invariants = d3.invariants;
    const validation = validateContract(contract);
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));

    for (const badDepth of [9, 0, 1.5]) {
      await assert.rejects(
        () => ingestWeb({ source: baseUrl, crawlDepth: badDepth, cwd: tmpDir }, { playwright: null }),
        (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
      );
    }
  } finally {
    await stopServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("explicit holdoutRoutes and auto 404 probe emit holdout invariants cleanly", async () => {
  const { server, baseUrl } = await createGraphServer();
  const catchAll = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(htmlPage("Catch All", "Always 200", []));
  });
  const tmpDir = makeTempDir();
  try {
    const res = await ingestWeb(
      { source: baseUrl, routes: ["/"], holdoutRoutes: ["/secret-admin"], cwd: tmpDir },
      { playwright: null }
    );
    assert.deepEqual(res.sources[0]?.meta?.routes, ["/"]);

    const secretInv = res.invariants.find((i) => i.id === "inv-web-holdout-secret-admin");
    assert.ok(secretInv);
    assert.equal(secretInv.holdout, true);
    assert.equal(secretInv.holdoutHint, "Holdout route /secret-admin");
    assert.equal(secretInv.expected.status, 200);
    assert.equal(secretInv.expected.titleContains, "Secret Admin");
    assert.equal(secretInv.tags.includes("holdout"), true);

    const notFoundInv = res.invariants.find((i) => i.id === "inv-web-holdout-404");
    assert.ok(notFoundInv);
    assert.equal(notFoundInv.holdout, true);
    assert.equal(notFoundInv.holdoutHint, "404 Not Found status handling");
    assert.equal(notFoundInv.input.path, "/__vibecode_not_found_probe__");
    assert.equal(notFoundInv.expected.status, 404);
    assert.equal(notFoundInv.tags.includes("404"), true);

    // Server returning 200 for unknown paths should not emit inv-web-holdout-404
    const no404Res = await ingestWeb({ source: catchAll.baseUrl, routes: ["/"], cwd: tmpDir }, { playwright: null });
    assert.equal(no404Res.invariants.some((i) => i.id === "inv-web-holdout-404"), false);

    // Playwright active: holdoutRoutes emit ONLY web_route invariant (no layout/network/visual)
    const pngBuf = makeTestPngBuffer();
    const pw = createMockPlaywright({ screenshotBuffer: pngBuf });
    const pwRes = await ingestWeb(
      { source: baseUrl, routes: ["/"], holdoutRoutes: ["/secret-admin"], cwd: tmpDir },
      { playwright: pw }
    );
    const holdoutInvs = pwRes.invariants.filter(
      (i) => i.input.path === "/secret-admin" || i.input.triggerPath === "/secret-admin" || i.input.urlPath === "/secret-admin"
    );
    assert.equal(holdoutInvs.length, 1);
    assert.equal(holdoutInvs[0]?.id, "inv-web-holdout-secret-admin");
    assert.equal(holdoutInvs[0]?.type, "web_route");
    assert.equal(holdoutInvs[0]?.holdout, true);
  } finally {
    await stopServer(server);
    await stopServer(catchAll.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Playwright visual route reuse caps at 3 explicit routes, excludes BFS routes, skips dummy PNG, and avoids extra $$eval at depth 1", async () => {
  const tmpDir = makeTempDir();
  try {
    const pngBuf = makeTestPngBuffer();

    // 1. 4 explicit routes -> visual invariants ONLY for first 3 explicit routes
    {
      const selectorCalls: string[] = [];
      const pw = createMockPlaywright({ screenshotBuffer: pngBuf, selectorCalls });
      const res = await ingestWeb(
        { source: "http://127.0.0.1:4099", routes: ["/", "/a", "/b", "/c"], crawlDepth: 1, cwd: tmpDir },
        { playwright: pw }
      );
      const visualInvs = res.invariants.filter((i) => i.type === "image_perceptual");
      assert.deepEqual(
        visualInvs.map((i) => i.id),
        ["inv-web-visual-route", "inv-web-visual-a", "inv-web-visual-b"]
      );
      assert.deepEqual(
        visualInvs.map((i) => i.input.urlPath),
        ["/", "/a", "/b"]
      );
      assert.equal(visualInvs[0]?.domain, "web");
      assert.equal(visualInvs[0]?.severity, "soft");
      assert.equal(visualInvs[0]?.input.referenceArtifact, "web-route");
      assert.deepEqual(visualInvs[0]?.expected.dimensions, { width: 16, height: 16 });
      assert.equal(visualInvs[0]?.expected.nonBlank, true);
      assert.ok(Array.isArray(visualInvs[0]?.expected.palette) && visualInvs[0].expected.palette.length > 0);
      assert.deepEqual(visualInvs[0]?.tolerance, { minSSIM: 0.85, maxPixelDiffRatio: 0.25 });
      assert.equal(selectorCalls.includes("a[href]"), false);
    }

    // 2. crawlDepth 2 discovers /a, /b via Playwright $$eval("a[href]"), but emits visual invariant ONLY for /
    {
      const tmpBfsDir = makeTempDir("vibecode-pw-bfs-");
      try {
        const pw = createMockPlaywright({
          screenshotBuffer: pngBuf,
          linksByPath: {
            "/": ["/a", "/b", "https://evil.example/x", "/app.css"]
          }
        });
        const res = await ingestWeb(
          { source: "http://127.0.0.1:4099", crawlDepth: 2, cwd: tmpBfsDir },
          { playwright: pw }
        );
        assert.deepEqual(res.sources[0]?.meta?.routes, ["/", "/a", "/b"]);
        const visualInvs = res.invariants.filter((i) => i.type === "image_perceptual");
        assert.deepEqual(
          visualInvs.map((i) => i.id),
          ["inv-web-visual-route"]
        );
        assert.equal(visualInvs[0]?.input.urlPath, "/");
      } finally {
        fs.rmSync(tmpBfsDir, { recursive: true, force: true });
      }
    }

    // 3. Dummy 8-byte non-PNG mock buffer skips visual invariant cleanly without crashing
    {
      const tmpDummyDir = makeTempDir("vibecode-pw-dummy-");
      try {
        const pw = createMockPlaywright({
          screenshotBuffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
        });
        const res = await ingestWeb(
          { source: "http://127.0.0.1:4099", routes: ["/"], cwd: tmpDummyDir },
          { playwright: pw }
        );
        assert.equal(res.invariants.some((i) => i.type === "image_perceptual"), false);
        assert.equal(res.invariants.some((i) => i.type === "web_route"), true);
      } finally {
        fs.rmSync(tmpDummyDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("oracles/image verifyInvariant joins input.urlPath onto target URL and closes page before browser", async () => {
  const tmpDir = makeTempDir("vibecode-img-join-");
  try {
    const pngBuf = makeTestPngBuffer();
    const refDir = path.join(tmpDir, ".vibecode", "artifacts", "web");
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, "pricing.png"), pngBuf);

    const contract: ContractV02 = {
      schemaVersion: "0.2.0",
      createdAt: "2026-01-01T00:00:00.000Z",
      generator: { name: "vibecode-anything", version: "0.4.0", adapter: "web" },
      target: { name: "join-test", domains: ["web"], sources: [{ id: "src-1", kind: "web", ref: "http://127.0.0.1:4000", meta: {} }] },
      artifacts: { root: ".vibecode/artifacts", files: { "web-pricing": "web/pricing.png" } },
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
      invariants: []
    };

    const invWithPath: Invariant = {
      id: "inv-web-visual-pricing",
      domain: "web",
      type: "image_perceptual",
      severity: "soft",
      description: "Pricing screenshot parity",
      tags: ["web", "visual", "soft"],
      input: { referenceArtifact: "web-pricing", urlPath: "/pricing" },
      expected: {},
      tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.25 }
    };

    const gotoUrls: string[] = [];
    const events: string[] = [];
    const pwPass = createMockPlaywright({ screenshotBuffer: pngBuf, gotoUrls, events });
    const passOutcome = await verifyImageInvariant(
      invWithPath,
      { target: "http://127.0.0.1:4000", cwd: tmpDir, contract },
      { playwright: pwPass }
    );
    assert.equal(passOutcome.status, "pass", JSON.stringify(passOutcome.failures));
    assert.deepEqual(gotoUrls, ["http://127.0.0.1:4000/pricing"]);
    assert.deepEqual(events, ["page.close", "browser.close"]);

    // Without urlPath -> uses target directly
    const gotoNoPath: string[] = [];
    const pwNoPath = createMockPlaywright({ screenshotBuffer: pngBuf, gotoUrls: gotoNoPath });
    const invNoPath: Invariant = {
      ...invWithPath,
      id: "inv-web-visual-direct",
      input: { referenceArtifact: "web-pricing" }
    };
    const noPathOutcome = await verifyImageInvariant(
      invNoPath,
      { target: "http://127.0.0.1:4000", cwd: tmpDir, contract },
      { playwright: pwNoPath }
    );
    assert.equal(noPathOutcome.status, "pass");
    assert.deepEqual(gotoNoPath, ["http://127.0.0.1:4000"]);

    // Error on page.goto still closes page before browser
    const failEvents: string[] = [];
    const pwFail = createMockPlaywright({ screenshotBuffer: pngBuf, events: failEvents, throwOnGoto: true });
    await assert.rejects(
      () =>
        verifyImageInvariant(
          invWithPath,
          { target: "http://127.0.0.1:4000", cwd: tmpDir, contract },
          { playwright: pwFail }
        ),
      /mock goto failed/
    );
    assert.deepEqual(failEvents, ["page.close", "browser.close"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
