import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";

import { VibecodeError } from "../dist/core/errors.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import {
  exportPlaywrightTests,
  writePlaywrightTests
} from "../dist/core/playwright-exporter.js";
import type { ContractV02, Invariant } from "../dist/core/types.js";

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPE_ROOTS = path.join(REPO_ROOT, "node_modules", "@types");

const PLAYWRIGHT_AMBIENT_STUB = `
declare module "@playwright/test" {
  export interface Locator {
    count(): Promise<number>;
    innerText(): Promise<string>;
    allInnerTexts(): Promise<string[]>;
    evaluateAll<R>(fn: (elements: Element[]) => R): Promise<R>;
  }

  export interface PlaywrightResponse {
    url(): string;
    status(): number;
    request(): { method(): string };
    headers(): Record<string, string>;
    json(): Promise<unknown>;
  }

  export interface ConsoleMessage {
    type(): string;
    text(): string;
  }

  export interface Page {
    setViewportSize(size: { width: number; height: number }): Promise<void>;
    setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
    goto(
      url: string,
      options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"; timeout?: number }
    ): Promise<PlaywrightResponse | null>;
    title(): Promise<string>;
    url(): string;
    locator(selector: string): Locator;
    fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
    click(selector: string, options?: { timeout?: number }): Promise<void>;
    press(selector: string, key: string, options?: { timeout?: number }): Promise<void>;
    selectOption(selector: string, value: string, options?: { timeout?: number }): Promise<string[]>;
    waitForFunction<R, Arg>(
      pageFunction: (arg: Arg) => R,
      arg: Arg,
      options?: { timeout?: number }
    ): Promise<unknown>;
    waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
    on(event: "console", listener: (msg: ConsoleMessage) => void): this;
    on(event: "pageerror", listener: (err: Error) => void): this;
    on(event: "response", listener: (res: PlaywrightResponse) => void): this;
  }

  export interface APIResponse {
    status(): number;
    headers(): Record<string, string>;
    text(): Promise<string>;
    json(): Promise<unknown>;
  }

  export interface APIRequestContext {
    fetch(
      url: string,
      options?: {
        method?: string;
        headers?: Record<string, string>;
        data?: unknown;
        timeout?: number;
      }
    ): Promise<APIResponse>;
  }

  export interface TestFixtures {
    page: Page;
    request: APIRequestContext;
  }

  export interface TestFn {
    (title: string, fn: (fixtures: TestFixtures) => Promise<void> | void): void;
    describe(title: string, fn: () => void): void;
    use(options: { storageState?: string; extraHTTPHeaders?: Record<string, string> }): void;
  }

  export interface Matchers<T> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toBeDefined(): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toMatch(expected: RegExp | string): void;
    not: Matchers<T>;
  }

  export const test: TestFn;
  export function expect<T>(actual: T): Matchers<T>;
}
`;

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  }
}

async function startServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async (): Promise<void> => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { server, baseUrl, close };
}

function typecheckGeneratedSpec(dir: string, specCode: string, filename = "generated.spec.ts"): void {
  const stubPath = path.join(dir, "playwright-stub.d.ts");
  const specPath = path.join(dir, filename);
  const tsconfigPath = path.join(dir, "tsconfig.json");

  fs.writeFileSync(stubPath, PLAYWRIGHT_AMBIENT_STUB, "utf8");
  fs.writeFileSync(specPath, specCode, "utf8");
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          erasableSyntaxOnly: true,
          typeRoots: [TYPE_ROOTS],
          types: ["node"]
        },
        include: [filename, "playwright-stub.d.ts"]
      },
      null,
      2
    ),
    "utf8"
  );

  const res = spawnSync(process.execPath, [TSC_BIN, "-p", tsconfigPath], {
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(
    res.status,
    0,
    `Generated Playwright spec failed strict TypeScript check:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
}

async function runNodeScript(
  scriptPath: string,
  extraEnv: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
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
    child.once("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out running ${scriptPath}`));
    }, 20000);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

function makeFullPlaywrightContract(baseUrl = "http://127.0.0.1:4173"): ContractV02 {
  const base = makeDefaultContract({
    name: "acme-web-suite",
    domain: "web",
    source: baseUrl
  });
  const invariants: Invariant[] = [
    {
      id: "inv-web-home",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Home route renders landmarks, controls, and clean telemetry",
      tags: ["web", "route"],
      sourceId: "src-web",
      input: {
        path: "/home",
        viewport: { width: 1440, height: 900 },
        waitUntil: "networkidle",
        timeoutMs: 12000,
        headers: { "X-Region": "us-east" }
      },
      expected: {
        status: [200, 304],
        titleContains: "Acme Portal",
        landmarks: [
          { tag: "header", required: true },
          { tag: "h1", required: true, textContains: "Welcome" },
          { tag: "aside", required: false }
        ],
        interactiveLandmarks: [
          { role: "button", tag: "button", name: "Get Started" },
          { role: "navigation", tag: "nav" }
        ],
        visibleText: ["Operational Status"],
        hiddenText: ["Fatal Stack Trace"],
        domAssertions: [
          { selector: ".metric-card", count: 3 },
          { selector: "nav a", minCount: 2 }
        ],
        noConsoleErrors: true,
        noPageErrors: true,
        noServerErrors: true
      },
      tolerance: {}
    },
    {
      id: "inv-web-checkout-flow",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "Checkout flow exercises all 7 actions and verifies state",
      tags: ["web", "flow"],
      sourceId: "src-web",
      input: {
        startPath: "/shop",
        viewport: { width: 1280, height: 800 },
        waitUntil: "domcontentloaded",
        timeoutMs: 15000,
        steps: [
          { action: "fill", selector: "#search-input", value: "widget", timeoutMs: 4000 },
          { action: "press", selector: "#search-input", key: "Enter", timeoutMs: 3000 },
          { action: "waitForSelector", selector: ".product-row", timeoutMs: 5000 },
          { action: "select", selector: "#shipping-select", value: "express", timeoutMs: 3000 },
          { action: "click", selector: "button#buy-now", timeoutMs: 4000 },
          { action: "waitFor", text: "Order Confirmed", timeoutMs: 6000 },
          { action: "goto", path: "/orders/latest", waitUntil: "load", timeoutMs: 8000 }
        ]
      },
      expected: {
        finalUrlIncludes: "/orders/latest",
        visibleText: ["Order Confirmed", "express"],
        hiddenText: ["Payment Declined"],
        domAssertions: [{ selector: ".order-item", minCount: 1 }],
        networkCalls: [
          {
            method: "POST",
            pathPattern: "^/api/orders$",
            status: 201,
            contentType: "application/json"
          }
        ],
        noConsoleErrors: true,
        noUncaughtExceptions: true,
        noServerErrors: true
      },
      tolerance: {}
    },
    {
      id: "inv-web-network-feed",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "Dashboard triggers feed API matching schema",
      tags: ["web", "network"],
      sourceId: "src-web",
      input: {
        triggerPath: "/feed",
        waitUntil: "networkidle",
        timeoutMs: 10000
      },
      expected: {
        networkCalls: [
          {
            method: "GET",
            pathPattern: "^/api/v1/feed",
            status: 200,
            contentType: "application/json",
            jsonSchema: {
              type: "object",
              required: ["items", "nextCursor"],
              properties: {
                items: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    required: ["id", "title"],
                    properties: {
                      id: { type: "integer", minimum: 1 },
                      title: { type: "string", minLength: 1 }
                    }
                  }
                },
                nextCursor: { type: "string", nullable: true }
              }
            }
          },
          {
            method: "GET",
            path: "/api/v1/health",
            status: 200
          }
        ]
      },
      tolerance: {}
    },
    {
      id: "inv-http-orders-create",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "POST /api/orders creates order with schema, subset, and jsonPaths",
      tags: ["api", "http"],
      sourceId: "src-api",
      input: {
        method: "POST",
        path: "/api/orders",
        query: { dryRun: "false", limit: 10 },
        headers: { Accept: "application/json", "X-Client": "playwright-suite" },
        body: { sku: "WIDGET-1", qty: 2 },
        timeoutMs: 8000
      },
      expected: {
        status: 201,
        maxLatencyMs: 5000,
        headers: {
          "content-type": "application/json",
          "x-api-version": "3.0"
        },
        bodyContains: ["WIDGET-1"],
        jsonSubset: {
          ok: true,
          order: { sku: "WIDGET-1", qty: 2 }
        },
        jsonPaths: [
          { path: "$.order.sku", equals: "WIDGET-1" },
          { path: "$.order.id", matches: "^ord-[0-9]+$" }
        ],
        jsonSchema: {
          type: "object",
          required: ["ok", "order", "tier", "note"],
          properties: {
            ok: { type: "boolean", const: true },
            tier: { type: "string", enum: ["standard", "express"] },
            note: { type: "string", nullable: true },
            order: {
              type: "object",
              required: ["id", "sku", "qty"],
              properties: {
                id: { type: "string", minLength: 5, maxLength: 32 },
                sku: { type: "string" },
                qty: { type: "integer", minimum: 1, maximum: 100 }
              }
            }
          }
        }
      },
      tolerance: {}
    }
  ];

  return {
    ...base,
    target: {
      name: "acme-web-suite",
      domains: ["web", "api"],
      sources: [
        { id: "src-web", kind: "web", ref: baseUrl, meta: {} },
        { id: "src-api", kind: "api", ref: baseUrl, meta: {} }
      ]
    },
    invariants
  };
}

test("generates all 4 invariant types (web_route, web_flow with 7 steps, web_network, http)", () => {
  const contract = makeFullPlaywrightContract();
  const res = exportPlaywrightTests(contract, { contractPath: ".vibecode/contract.json" });

  assert.equal(res.format, "playwright");
  assert.equal(res.suggestedFilename, "vibecode-contract.spec.ts");
  assert.equal(res.exportedCount, 4);
  assert.equal(res.skippedCount, 0);
  assert.deepEqual(res.skippedIds, []);
  assert.equal(res.excludedHoldoutCount, 0);

  // Single Playwright import, zero vibecode-anything runtime dependency
  assert.match(res.code, /^import \{ test, expect \} from "@playwright\/test";$/m);
  assert.equal(/from\s+["']vibecode-anything/.test(res.code), false);

  // Runtime environment hooks
  assert.equal(res.code.includes("process.env.VIBECODE_TARGET"), true);
  assert.equal(res.code.includes("process.env.VIBECODE_AUTH_HEADER"), true);
  assert.equal(res.code.includes("process.env.VIBECODE_STORAGE_STATE"), true);
  assert.match(res.code, /test\.use\(\{ storageState: process\.env\.VIBECODE_STORAGE_STATE \}\);/);

  // Shared helpers
  assert.equal(res.code.includes("function resolveUrl("), true);
  assert.equal(res.code.includes("function queryJsonPath("), true);
  assert.equal(res.code.includes("function matchesJsonSubset("), true);
  assert.equal(res.code.includes("function validateSchema("), true);
  assert.equal(res.code.includes("function attachPageTelemetry("), true);

  // web_route assertions
  assert.equal(res.code.includes("setViewportSize({ width: 1440, height: 900 })"), true);
  assert.equal(res.code.includes("expect(await page.title()).toContain(\"Acme Portal\")"), true);
  assert.equal(res.code.includes("page.locator(\"header\")"), true);
  assert.equal(res.code.includes("page.locator(\"h1\")"), true);
  assert.equal(res.code.includes("page.locator(\"aside\")"), false); // required: false skipped
  assert.equal(res.code.includes("[role=\\\"button\\\"], button"), true);
  assert.equal(res.code.includes("expect(bodyText).toContain(\"Operational Status\")"), true);
  assert.equal(res.code.includes("expect(bodyText).not.toContain(\"Fatal Stack Trace\")"), true);
  assert.equal(res.code.includes("expect(telemetry.consoleErrors).toEqual([])"), true);
  assert.equal(res.code.includes("expect(telemetry.pageErrors).toEqual([])"), true);
  assert.equal(res.code.includes("expect(telemetry.serverErrors).toEqual([])"), true);

  // web_flow all 7 step actions
  assert.equal(res.code.includes("await page.fill(\"#search-input\", \"widget\""), true);
  assert.equal(res.code.includes("await page.press(\"#search-input\", \"Enter\""), true);
  assert.equal(res.code.includes("await page.waitForSelector(\".product-row\""), true);
  assert.equal(res.code.includes("await page.selectOption(\"#shipping-select\", \"express\""), true);
  assert.equal(res.code.includes("await page.click(\"button#buy-now\""), true);
  assert.equal(res.code.includes("await page.waitForFunction("), true);
  assert.equal(res.code.includes("resolveUrl(baseTarget, \"/orders/latest\")"), true);
  assert.equal(res.code.includes("expect(page.url()).toContain(\"/orders/latest\")"), true);

  // web_network & http
  assert.equal(res.code.includes("async ({ request }) =>"), true);
  assert.equal(res.code.includes("await request.fetch(url,"), true);
  assert.equal(res.code.includes("validateSchema("), true);
  assert.equal(res.code.includes("matchesJsonSubset("), true);
  assert.equal(res.code.includes("queryJsonPath("), true);
});

test("generated .spec.ts compiles cleanly under TypeScript strict mode with ambient Playwright stub", async () => {
  await withTempDir("vibecode-pw-tsc-", (dir) => {
    const base = makeFullPlaywrightContract();
    const contract: ContractV02 = {
      ...base,
      invariants: [
        ...base.invariants,
        {
          id: "inv-web-flow-expected-500",
          domain: "web",
          type: "web_flow",
          severity: "hard",
          description: "Flow allowing an expected 500 API error response",
          tags: ["web", "flow"],
          input: {
            startPath: "/error-boundary",
            steps: [{ action: "click", selector: "#trigger-error" }]
          },
          expected: {
            networkCalls: [{ method: "POST", path: "/api/fail", status: 500 }],
            noServerErrors: true
          },
          tolerance: {}
        }
      ]
    };
    const res = exportPlaywrightTests(contract);
    typecheckGeneratedSpec(dir, res.code, "vibecode-contract.spec.ts");
  });
});

test("live execution of generated http test passes against conformant server and fails against mutated server", async () => {
  await withTempDir("vibecode-pw-live-http-", async (dir) => {
    let mode: "pass" | "bad-schema" | "bad-status" = "pass";
    const srv = await startServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.headers.authorization !== "Bearer live-playwright-token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (u.pathname === "/api/orders" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            sku?: string;
            qty?: number;
          };
          if (mode === "bad-status") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "internal" }));
            return;
          }
          if (mode === "bad-schema") {
            res.writeHead(201, {
              "Content-Type": "application/json; charset=utf-8",
              "X-Api-Version": "3.0"
            });
            res.end(
              JSON.stringify({
                ok: true,
                tier: "invalid-tier-not-in-enum",
                note: null,
                order: { id: "ord-42", sku: parsed.sku, qty: parsed.qty }
              })
            );
            return;
          }
          res.writeHead(201, {
            "Content-Type": "application/json; charset=utf-8",
            "X-Api-Version": "3.0"
          });
          res.end(
            JSON.stringify({
              ok: true,
              tier: "express",
              note: null,
              order: {
                id: "ord-42",
                sku: parsed.sku,
                qty: parsed.qty,
                dryRun: u.searchParams.get("dryRun")
              }
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    try {
      const full = makeFullPlaywrightContract(srv.baseUrl);
      const httpOnlyContract: ContractV02 = {
        ...full,
        invariants: full.invariants.filter((inv) => inv.type === "http")
      };
      const exported = exportPlaywrightTests(httpOnlyContract);
      assert.equal(exported.exportedCount, 1);

      // Tiny mock for @playwright/test backed by Node fetch + assert
      const mockPath = path.join(dir, "mock-playwright.ts");
      fs.writeFileSync(
        mockPath,
        [
          'import assert from "node:assert/strict";',
          "",
          "type TestEntry = { title: string; fn: (fixtures: { request: unknown }) => Promise<void> | void };",
          "const queue: TestEntry[] = [];",
          "",
          "const request = {",
          "  async fetch(url: string, opts: { method?: string; headers?: Record<string, string>; data?: unknown; timeout?: number } = {}) {",
          "    const ctrl = new AbortController();",
          "    const timer = setTimeout(() => ctrl.abort(), opts.timeout ?? 10000);",
          "    try {",
          '      const body = opts.data === undefined ? undefined : (typeof opts.data === "string" ? opts.data : JSON.stringify(opts.data));',
          '      const res = await fetch(url, { method: opts.method || "GET", headers: opts.headers, body, signal: ctrl.signal });',
          "      const text = await res.text();",
          "      const hdrs: Record<string, string> = {};",
          "      res.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });",
          "      return {",
          "        status: () => res.status,",
          "        headers: () => hdrs,",
          "        text: async () => text,",
          "        json: async () => JSON.parse(text)",
          "      };",
          "    } finally {",
          "      clearTimeout(timer);",
          "    }",
          "  }",
          "};",
          "",
          "export const test = Object.assign(",
          "  (title: string, fn: (fixtures: { request: unknown }) => Promise<void> | void) => { queue.push({ title, fn }); },",
          "  {",
          "    describe: (_title: string, fn: () => void) => { fn(); },",
          "    use: (_opts: unknown) => {}",
          "  }",
          ");",
          "",
          "function makeMatchers(actual: unknown, negated: boolean) {",
          "  const check = (cond: boolean, msg: string) => {",
          "    if (negated ? cond : !cond) throw new Error(msg);",
          "  };",
          "  return {",
          "    toBe(expected: unknown) { check(Object.is(actual, expected), `expected ${JSON.stringify(actual)} toBe ${JSON.stringify(expected)}`); },",
          "    toEqual(expected: unknown) {",
          "      let eq = false;",
          "      try { assert.deepStrictEqual(actual, expected); eq = true; } catch { eq = false; }",
          "      check(eq, `expected ${JSON.stringify(actual)} toEqual ${JSON.stringify(expected)}`);",
          "    },",
          "    toContain(expected: unknown) {",
          "      const ok = Array.isArray(actual) ? actual.includes(expected) : String(actual).includes(String(expected));",
          "      check(ok, `expected ${JSON.stringify(actual)} toContain ${JSON.stringify(expected)}`);",
          "    },",
          "    toBeDefined() { check(actual !== undefined, `expected value to be defined`); },",
          "    toBeGreaterThan(n: number) { check(Number(actual) > n, `expected ${actual} > ${n}`); },",
          "    toBeGreaterThanOrEqual(n: number) { check(Number(actual) >= n, `expected ${actual} >= ${n}`); },",
          "    toBeLessThan(n: number) { check(Number(actual) < n, `expected ${actual} < ${n}`); },",
          "    toBeLessThanOrEqual(n: number) { check(Number(actual) <= n, `expected ${actual} <= ${n}`); },",
          "    toMatch(re: RegExp | string) {",
          "      const rx = re instanceof RegExp ? re : new RegExp(re);",
          "      check(rx.test(String(actual)), `expected ${JSON.stringify(actual)} to match ${rx}`);",
          "    }",
          "  };",
          "}",
          "",
          "export function expect(actual: unknown) {",
          "  return { ...makeMatchers(actual, false), not: makeMatchers(actual, true) };",
          "}",
          "",
          "export async function runAll() {",
          "  for (const item of queue) {",
          "    await item.fn({ request });",
          "  }",
          "}"
        ].join("\n"),
        "utf8"
      );

      // Replace ONLY the single @playwright/test import line
      const replaced = exported.code.replace(
        'import { test, expect } from "@playwright/test";',
        'import { test, expect, runAll } from "./mock-playwright.ts";'
      );
      assert.notEqual(replaced, exported.code);

      const runnerPath = path.join(dir, "live-http.spec.ts");
      fs.writeFileSync(
        runnerPath,
        `${replaced}\nrunAll().catch((err) => { console.error(err); process.exit(1); });\n`,
        "utf8"
      );

      // 1. Conformant server + valid auth header -> PASS (exit 0)
      const passRes = await runNodeScript(runnerPath, {
        VIBECODE_TARGET: srv.baseUrl,
        VIBECODE_AUTH_HEADER: "Authorization: Bearer live-playwright-token"
      });
      assert.equal(
        passRes.status,
        0,
        `Expected generated http test to pass.\nstdout:\n${passRes.stdout}\nstderr:\n${passRes.stderr}`
      );

      // 2. Missing auth header -> 401 -> FAIL (exit 1)
      const unauthRes = await runNodeScript(runnerPath, {
        VIBECODE_TARGET: srv.baseUrl,
        VIBECODE_AUTH_HEADER: ""
      });
      assert.notEqual(unauthRes.status, 0, "Expected 401 failure when VIBECODE_AUTH_HEADER is omitted");

      // 3. Mutated server returning invalid enum value (jsonSchema failure) -> FAIL (exit 1)
      mode = "bad-schema";
      const schemaFailRes = await runNodeScript(runnerPath, {
        VIBECODE_TARGET: srv.baseUrl,
        VIBECODE_AUTH_HEADER: "Authorization: Bearer live-playwright-token"
      });
      assert.notEqual(schemaFailRes.status, 0, "Expected schema validation failure on mutated server");

      // 4. Mutated server returning HTTP 500 -> FAIL (exit 1)
      mode = "bad-status";
      const statusFailRes = await runNodeScript(runnerPath, {
        VIBECODE_TARGET: srv.baseUrl,
        VIBECODE_AUTH_HEADER: "Authorization: Bearer live-playwright-token"
      });
      assert.notEqual(statusFailRes.status, 0, "Expected status failure on 500 server");
    } finally {
      await srv.close();
    }
  });
});

test("holdout zero-leakage across web_route, web_flow, web_network, and http", () => {
  const base = makeFullPlaywrightContract();
  const holdoutInvariants: Invariant[] = [
    {
      id: "inv-holdout-route-canary",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "HOLDOUT_ROUTE_DESC_SECRET",
      tags: ["holdout"],
      holdout: true,
      holdoutHint: "HOLDOUT_ROUTE_HINT_SECRET",
      input: { path: "/secret-admin-panel-999" },
      expected: { status: 200, titleContains: "HOLDOUT_TITLE_CANARY" },
      tolerance: {}
    },
    {
      id: "inv-holdout-flow-canary",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "HOLDOUT_FLOW_DESC_SECRET",
      tags: ["holdout"],
      holdout: true,
      input: {
        startPath: "/secret-checkout",
        steps: [{ action: "fill", selector: "#secret-code", value: "HOLDOUT_COUPON_777" }]
      },
      expected: { visibleText: ["HOLDOUT_FLOW_VISIBLE"] },
      tolerance: {}
    },
    {
      id: "inv-holdout-net-canary",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "HOLDOUT_NET_DESC_SECRET",
      tags: ["holdout"],
      holdout: true,
      input: { triggerPath: "/secret-telemetry" },
      expected: { networkCalls: [{ method: "POST", pathPattern: "/secret-beacon", status: 204 }] },
      tolerance: {}
    },
    {
      id: "inv-holdout-http-canary",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "HOLDOUT_HTTP_DESC_SECRET",
      tags: ["holdout"],
      holdout: true,
      input: { method: "GET", path: "/api/secret-internal-audit" },
      expected: { status: 200, bodyContains: ["HOLDOUT_HTTP_BODY_CANARY"] },
      tolerance: {}
    }
  ];

  const contract: ContractV02 = {
    ...base,
    invariants: [...base.invariants, ...holdoutInvariants]
  };
  const res = exportPlaywrightTests(contract);

  assert.equal(res.exportedCount, 4);
  assert.equal(res.excludedHoldoutCount, 4);
  assert.equal(res.skippedCount, 0);
  assert.deepEqual(res.skippedIds, []);

  const forbiddenCanaries = [
    "inv-holdout-route-canary",
    "HOLDOUT_ROUTE_DESC_SECRET",
    "HOLDOUT_ROUTE_HINT_SECRET",
    "/secret-admin-panel-999",
    "HOLDOUT_TITLE_CANARY",
    "inv-holdout-flow-canary",
    "HOLDOUT_FLOW_DESC_SECRET",
    "/secret-checkout",
    "HOLDOUT_COUPON_777",
    "HOLDOUT_FLOW_VISIBLE",
    "inv-holdout-net-canary",
    "HOLDOUT_NET_DESC_SECRET",
    "/secret-telemetry",
    "/secret-beacon",
    "inv-holdout-http-canary",
    "HOLDOUT_HTTP_DESC_SECRET",
    "/api/secret-internal-audit",
    "HOLDOUT_HTTP_BODY_CANARY"
  ];
  for (const canary of forbiddenCanaries) {
    assert.equal(res.code.includes(canary), false, `Holdout canary leaked into Playwright spec: ${canary}`);
  }
});

test("secret redaction across headers, URL userinfo, query params, storageState paths, and .vibecode-vault", () => {
  const base = makeDefaultContract({
    name: "secret-redaction-suite",
    domain: "web",
    source: "https://admin:hunter2@app.internal:8443/?api_key=TOP_SECRET_KEY&keep=yes"
  });
  const contract: ContractV02 = {
    ...base,
    invariants: [
      {
        id: "inv-route-secrets",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Route referencing Bearer INLINE_BEARER_SECRET_12345 and C:\\Users\\Admin\\.vibecode-vault\\vault-secret.json",
        tags: ["web"],
        input: {
          path: "/dashboard?token=QUERY_TOK_111&access_token=AT_222&sig=SIG_333&tab=overview",
          storageState: "C:\\Users\\Admin\\.vibecode-vault\\storage-state-secret.json",
          headers: {
            Authorization: "Bearer HEADER_AUTH_SECRET_999",
            Cookie: "session=COOKIE_VAL_888",
            "X-API-Key": "XAPIKEY_VAL_777",
            "X-Auth-Token": "XAUTH_VAL_666",
            "X-Custom-Token": "Basic QWRtaW46U2VjcmV0MTIz",
            "X-Trace-Id": "safe-trace-42"
          }
        },
        expected: {
          status: 200,
          visibleText: ["Overview"]
        },
        tolerance: {}
      },
      {
        id: "inv-flow-storage-state",
        domain: "web",
        type: "web_flow",
        severity: "hard",
        description: "Flow with literal storageState path",
        tags: ["web"],
        input: {
          startPath: "/login?password=RAW_PASSWORD_444&next=/app",
          storageState: "/home/ci/secrets/my-private-storage-state.json",
          steps: [
            {
              action: "goto",
              url: "https://ops:superpass@app.internal/account?jwt=JWT_SECRET_555&view=profile"
            }
          ]
        },
        expected: {
          finalUrlIncludes: "/account"
        },
        tolerance: {}
      },
      {
        id: "inv-http-secrets",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "API call with sensitive query and headers",
        tags: ["api"],
        input: {
          method: "GET",
          path: "/v1/me?apikey=URL_APIKEY_123&secret=URL_SEC_456&page=1",
          query: {
            api_key: "Q_APIKEY_1",
            session_id: "Q_SID_2",
            auth: "Q_AUTH_3",
            visible_param: "preserved_ok"
          },
          headers: {
            "Proxy-Authorization": "Basic PROXY_SECRET_999",
            "X-Secret": "XSECRET_VAL_111",
            "X-Safe": "safe-header-val"
          }
        },
        expected: {
          status: 200,
          headers: {
            "Set-Cookie": "sid=RESP_COOKIE_SECRET_999",
            "Content-Type": "application/json"
          }
        },
        tolerance: {}
      }
    ]
  };

  const res = exportPlaywrightTests(contract, {
    contractPath: "C:\\Users\\Admin\\.vibecode-vault\\deadbeef\\contract.json"
  });

  const forbidden = [
    "hunter2",
    "admin:hunter2",
    "superpass",
    "ops:superpass",
    "TOP_SECRET_KEY",
    "INLINE_BEARER_SECRET_12345",
    "QUERY_TOK_111",
    "AT_222",
    "SIG_333",
    "HEADER_AUTH_SECRET_999",
    "COOKIE_VAL_888",
    "XAPIKEY_VAL_777",
    "XAUTH_VAL_666",
    "QWRtaW46U2VjcmV0MTIz",
    "RAW_PASSWORD_444",
    "my-private-storage-state.json",
    "storage-state-secret.json",
    "JWT_SECRET_555",
    "URL_APIKEY_123",
    "URL_SEC_456",
    "Q_APIKEY_1",
    "Q_SID_2",
    "Q_AUTH_3",
    "PROXY_SECRET_999",
    "XSECRET_VAL_111",
    "RESP_COOKIE_SECRET_999",
    ".vibecode-vault"
  ];
  for (const secret of forbidden) {
    assert.equal(res.code.includes(secret), false, `Secret leaked into Playwright spec: ${secret}`);
  }

  // Safe values and env hooks preserved
  assert.equal(res.code.includes("safe-trace-42"), true);
  assert.equal(res.code.includes("safe-header-val"), true);
  assert.equal(res.code.includes("preserved_ok"), true);
  assert.equal(res.code.includes("tab=overview"), true);
  assert.equal(res.code.includes("VIBECODE_STORAGE_STATE"), true);
  assert.equal(res.code.includes("VIBECODE_AUTH_HEADER"), true);
});

test("code-injection immunity with adversarial payloads still typechecks cleanly under strict mode", async () => {
  const payloads = [
    "`; process.exit(1); //",
    "${process.exit(1)}",
    "*/ process.exit(1); /*",
    "\n// injected line\r\n",
    "\u2028\u2029",
    "</script><script>alert(1)</script>",
    '"; console.log("pwned"); //',
    "^(?:/api/v[0-9]+)/items\\?q=(foo|bar)$"
  ];

  const base = makeDefaultContract({
    name: `evil-suite-${payloads.join(" ")}`,
    domain: "web",
    source: "http://127.0.0.1:4173"
  });
  const contract: ContractV02 = {
    ...base,
    invariants: [
      {
        id: `inv-inj-${payloads[0]}`,
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: `Desc ${payloads.join(" | ")}`,
        tags: [],
        input: { path: "/inject" },
        expected: {
          status: 200,
          titleContains: payloads[5],
          visibleText: [payloads[0], payloads[1], payloads[2], payloads[3], payloads[4]],
          hiddenText: [payloads[6]],
          domAssertions: [{ selector: `div[data-x=${JSON.stringify(payloads[1])}]`, minCount: 1 }]
        },
        tolerance: {}
      },
      {
        id: `inv-flow-inj-${payloads[2]}`,
        domain: "web",
        type: "web_flow",
        severity: "hard",
        description: `Flow ${payloads[3]} ${payloads[2]}`,
        tags: [],
        input: {
          startPath: "/form",
          steps: [
            { action: "fill", selector: `input[name="${payloads[0]}"]`, value: payloads.join(" ") },
            { action: "click", selector: `button[data-id="${payloads[1]}"]` },
            { action: "waitFor", text: payloads[5] }
          ]
        },
        expected: {
          finalUrlIncludes: "/done",
          networkCalls: [{ method: "POST", pathPattern: payloads[7], status: 200 }]
        },
        tolerance: {}
      },
      {
        id: "inv-net-inj",
        domain: "web",
        type: "web_network",
        severity: "hard",
        description: "Network regex meta injection test",
        tags: [],
        input: { triggerPath: "/net" },
        expected: {
          networkCalls: [{ method: "GET", pathPattern: payloads[7], status: 200 }]
        },
        tolerance: {}
      }
    ]
  };

  const res = exportPlaywrightTests(contract);
  assert.equal(res.code.includes("\u2028"), false);
  assert.equal(res.code.includes("\u2029"), false);
  assert.equal(res.code.includes("</script>"), false);
  assert.equal(/^\/\/ injected line/m.test(res.code), false);
  // Comment header must not contain raw block-comment closer
  const headerBlock = res.code.split('import { test, expect }')[0] ?? "";
  assert.equal(headerBlock.includes("*/"), false);

  await withTempDir("vibecode-pw-inject-tsc-", (dir) => {
    typecheckGeneratedSpec(dir, res.code, "adversarial.spec.ts");
  });
});

test("unsupported invariants counted in skippedIds/skippedCount and includeSkippedComments toggle works", async () => {
  const base = makeFullPlaywrightContract();
  const extraUnsupported: Invariant[] = [
    {
      id: "inv-cli-help",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "CLI --help exits 0",
      tags: ["cli"],
      input: { args: ["--help"] },
      expected: { exitCode: 0 },
      tolerance: {}
    },
    {
      id: "inv-img-hero",
      domain: "image",
      type: "image_layout",
      severity: "soft",
      description: "Hero image layout",
      tags: ["image"],
      input: {},
      expected: { nonBlank: true },
      tolerance: {}
    },
    {
      id: "inv-video-intro",
      domain: "video",
      type: "video_timeline",
      severity: "soft",
      description: "Video timeline",
      tags: ["video"],
      input: {},
      expected: {},
      tolerance: {}
    },
    {
      id: "inv-repo-api",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Repo exports",
      tags: ["repo"],
      input: { modulePath: "index.js" },
      expected: { exports: [{ name: "main", kind: "function" }] },
      tolerance: {}
    }
  ];

  const contract: ContractV02 = {
    ...base,
    invariants: [...base.invariants, ...extraUnsupported]
  };

  const withComments = exportPlaywrightTests(contract);
  assert.equal(withComments.exportedCount, 4);
  assert.equal(withComments.skippedCount, 4);
  assert.deepEqual(withComments.skippedIds, [
    "inv-cli-help",
    "inv-img-hero",
    "inv-video-intro",
    "inv-repo-api"
  ]);
  assert.equal(withComments.code.includes("inv-cli-help"), true);
  assert.equal(withComments.code.includes("inv-img-hero"), true);

  const withoutComments = exportPlaywrightTests(contract, { includeSkippedComments: false });
  assert.equal(withoutComments.skippedCount, 4);
  assert.deepEqual(withoutComments.skippedIds, withComments.skippedIds);
  assert.equal(withoutComments.code.includes("inv-cli-help"), false);
  assert.equal(withoutComments.code.includes("inv-img-hero"), false);

  // Contract with zero exportable Playwright invariants still compiles cleanly
  const onlySkippedContract: ContractV02 = {
    ...base,
    invariants: extraUnsupported
  };
  const emptyRes = exportPlaywrightTests(onlySkippedContract);
  assert.equal(emptyRes.exportedCount, 0);
  assert.equal(emptyRes.skippedCount, 4);
  await withTempDir("vibecode-pw-empty-tsc-", (dir) => {
    typecheckGeneratedSpec(dir, emptyRes.code, "empty.spec.ts");
  });
});

test("writePlaywrightTests performs atomic write and validates outPath and contract inputs", async () => {
  const contract = makeFullPlaywrightContract();

  await withTempDir("vibecode-pw-write-", (dir) => {
    const outPath = path.join(dir, "nested", "e2e", "vibecode-contract.spec.ts");
    const written = writePlaywrightTests(contract, {
      outPath,
      target: "http://127.0.0.1:9999"
    });

    assert.equal(written.format, "playwright");
    assert.equal(written.suggestedFilename, "vibecode-contract.spec.ts");
    assert.equal(written.outPath, path.resolve(outPath));
    assert.equal(written.exportedCount, 4);
    assert.equal(fs.existsSync(written.outPath), true);
    assert.equal(fs.readFileSync(written.outPath, "utf8"), written.code);
    assert.equal(written.code.includes("http://127.0.0.1:9999"), true);

    // Ensure no leftover .tmp files remain in output directory
    const files = fs.readdirSync(path.dirname(written.outPath));
    assert.deepEqual(files, ["vibecode-contract.spec.ts"]);
  });

  // Invalid outPath errors
  assert.throws(
    () => writePlaywrightTests(contract, { outPath: "" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writePlaywrightTests(contract, { outPath: "   " }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => writePlaywrightTests(contract, { outPath: "bad\0name.spec.ts" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );

  // Invalid contract errors
  assert.throws(
    () => exportPlaywrightTests(null as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportPlaywrightTests({ invariants: "not-an-array" } as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportPlaywrightTests({ invariants: [{ id: 123, type: "web_route" }] } as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => exportPlaywrightTests({ target: "bad", invariants: [] } as unknown as ContractV02),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("live execution of generated web_route, web_flow, and web_network tests against mock Playwright page", async () => {
  await withTempDir("vibecode-pw-live-web-", async (dir) => {
    const full = makeFullPlaywrightContract("http://127.0.0.1:4173");
    const webOnly: ContractV02 = {
      ...full,
      invariants: full.invariants.filter((inv) => inv.type !== "http")
    };
    const exported = exportPlaywrightTests(webOnly);
    assert.equal(exported.exportedCount, 3);

    const mockPath = path.join(dir, "mock-web-pw.ts");
    fs.writeFileSync(
      mockPath,
      [
        'import assert from "node:assert/strict";',
        "",
        "type TestEntry = { title: string; fn: (fixtures: { page: unknown }) => Promise<void> | void };",
        "const queue: TestEntry[] = [];",
        "const actionLog: string[] = [];",
        "",
        "function createMockPage() {",
        "  let currentUrl = 'http://127.0.0.1:4173/';",
        "  const listeners: Record<string, Array<(arg: unknown) => void>> = { console: [], pageerror: [], response: [] };",
        "  const emit = (ev: string, payload: unknown) => { for (const fn of listeners[ev] || []) fn(payload); };",
        "  const page = {",
        "    on(event: string, listener: (arg: unknown) => void) { (listeners[event] ||= []).push(listener); return page; },",
        "    async setViewportSize(size: { width: number; height: number }) { actionLog.push(`viewport:${size.width}x${size.height}`); },",
        "    async setExtraHTTPHeaders(headers: Record<string, string>) { actionLog.push(`headers:${Object.keys(headers).join(',')}`); },",
        "    async goto(url: string) {",
        "      currentUrl = url;",
        "      actionLog.push(`goto:${new URL(url).pathname}`);",
        "      if (url.includes('/feed')) {",
        "        emit('response', {",
        "          url: () => 'http://127.0.0.1:4173/api/v1/feed?page=1',",
        "          status: () => 200,",
        "          request: () => ({ method: () => 'GET' }),",
        "          headers: () => ({ 'content-type': 'application/json' }),",
        "          json: async () => ({ items: [{ id: 1, title: 'Hello' }], nextCursor: null })",
        "        });",
        "        emit('response', {",
        "          url: () => 'http://127.0.0.1:4173/api/v1/health',",
        "          status: () => 200,",
        "          request: () => ({ method: () => 'GET' }),",
        "          headers: () => ({ 'content-type': 'application/json' }),",
        "          json: async () => ({ ok: true })",
        "        });",
        "      }",
        "      return { status: () => 200 };",
        "    },",
        "    async title() { return 'Acme Portal - Home'; },",
        "    url() { return currentUrl; },",
        "    async fill(sel: string, val: string) { actionLog.push(`fill:${sel}=${val}`); },",
        "    async press(sel: string, key: string) { actionLog.push(`press:${sel}=${key}`); },",
        "    async waitForSelector(sel: string) { actionLog.push(`waitForSelector:${sel}`); },",
        "    async selectOption(sel: string, val: string) { actionLog.push(`select:${sel}=${val}`); return [val]; },",
        "    async click(sel: string) {",
        "      actionLog.push(`click:${sel}`);",
        "      emit('response', {",
        "        url: () => 'http://127.0.0.1:4173/api/orders',",
        "        status: () => 201,",
        "        request: () => ({ method: () => 'POST' }),",
        "        headers: () => ({ 'content-type': 'application/json' }),",
        "        json: async () => ({ ok: true })",
        "      });",
        "    },",
        "    async waitForFunction(fn: (arg: string) => boolean, arg: string) {",
        "      (globalThis as unknown as { document?: unknown }).document = { body: { innerText: 'Order Confirmed express' } };",
        "      assert.equal(fn(arg), true);",
        "      actionLog.push(`waitFor:${arg}`);",
        "    },",
        "    locator(selector: string) {",
        "      return {",
        "        async count() {",
        "          if (selector === '.metric-card') return 3;",
        "          if (selector === 'nav a') return 4;",
        "          return 1;",
        "        },",
        "        async innerText() {",
        "          return currentUrl.includes('/orders') ? 'Order Confirmed express' : 'Welcome Operational Status';",
        "        },",
        "        async allInnerTexts() {",
        "          return ['Welcome to Acme'];",
        "        },",
        "        async evaluateAll(fn: (els: Array<{ getAttribute(k: string): string | null; textContent: string }>) => unknown) {",
        "          return fn([{ getAttribute: (k: string) => (k === 'aria-label' ? 'Get Started Now' : null), textContent: 'Get Started' }]);",
        "        }",
        "      };",
        "    }",
        "  };",
        "  return page;",
        "}",
        "",
        "export const test = Object.assign(",
        "  (title: string, fn: (fixtures: { page: unknown }) => Promise<void> | void) => { queue.push({ title, fn }); },",
        "  { describe: (_title: string, fn: () => void) => { fn(); }, use: (_opts: unknown) => {} }",
        ");",
        "",
        "function makeMatchers(actual: unknown, negated: boolean) {",
        "  const check = (cond: boolean, msg: string) => { if (negated ? cond : !cond) throw new Error(msg); };",
        "  return {",
        "    toBe(expected: unknown) { check(Object.is(actual, expected), `expected ${JSON.stringify(actual)} toBe ${JSON.stringify(expected)}`); },",
        "    toEqual(expected: unknown) { let eq = false; try { assert.deepStrictEqual(actual, expected); eq = true; } catch { eq = false; } check(eq, `expected ${JSON.stringify(actual)} toEqual ${JSON.stringify(expected)}`); },",
        "    toContain(expected: unknown) { const ok = Array.isArray(actual) ? actual.includes(expected) : String(actual).includes(String(expected)); check(ok, `expected ${JSON.stringify(actual)} toContain ${JSON.stringify(expected)}`); },",
        "    toBeDefined() { check(actual !== undefined, 'expected defined'); },",
        "    toBeGreaterThan(n: number) { check(Number(actual) > n, `expected ${actual} > ${n}`); },",
        "    toBeGreaterThanOrEqual(n: number) { check(Number(actual) >= n, `expected ${actual} >= ${n}`); },",
        "    toBeLessThan(n: number) { check(Number(actual) < n, `expected ${actual} < ${n}`); },",
        "    toBeLessThanOrEqual(n: number) { check(Number(actual) <= n, `expected ${actual} <= ${n}`); },",
        "    toMatch(re: RegExp | string) { const rx = re instanceof RegExp ? re : new RegExp(re); check(rx.test(String(actual)), `expected match`); }",
        "  };",
        "}",
        "export function expect(actual: unknown) { return { ...makeMatchers(actual, false), not: makeMatchers(actual, true) }; }",
        "export async function runAll() {",
        "  for (const item of queue) {",
        "    await item.fn({ page: createMockPage() });",
        "  }",
        "  process.stdout.write(JSON.stringify(actionLog));",
        "}"
      ].join("\n"),
      "utf8"
    );

    const replaced = exported.code.replace(
      'import { test, expect } from "@playwright/test";',
      'import { test, expect, runAll } from "./mock-web-pw.ts";'
    );
    const runnerPath = path.join(dir, "live-web.spec.ts");
    fs.writeFileSync(
      runnerPath,
      `${replaced}\nrunAll().catch((err) => { console.error(err); process.exit(1); });\n`,
      "utf8"
    );

    const res = await runNodeScript(runnerPath, {});
    assert.equal(
      res.status,
      0,
      `Expected live web mock tests to pass.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    const executed = JSON.parse(res.stdout) as string[];
    assert.equal(executed.includes("fill:#search-input=widget"), true);
    assert.equal(executed.includes("press:#search-input=Enter"), true);
    assert.equal(executed.includes("waitForSelector:.product-row"), true);
    assert.equal(executed.includes("select:#shipping-select=express"), true);
    assert.equal(executed.includes("click:button#buy-now"), true);
    assert.equal(executed.includes("waitFor:Order Confirmed"), true);
    assert.equal(executed.includes("goto:/orders/latest"), true);
  });
});
