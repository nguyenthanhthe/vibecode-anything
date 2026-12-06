import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

import type {
  AdapterProbeResults,
  ContractArtifacts,
  ContractV02,
  Domain,
  Invariant,
  OracleContext,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike,
  RgbaImage,
} from "../dist/core/types.js";

import { createMcpServer } from "../dist/mcp/server.js";
import { verifyInvariant as verifyCliInvariant } from "../dist/oracles/cli.js";
import { verifyInvariant as verifyWebInvariant } from "../dist/oracles/web.js";
import { verifyInvariant as verifyImageInvariant } from "../dist/oracles/image.js";
import { verifyInvariant as verifyVideoInvariant, alignMonotone, loadCandidateFrames } from "../dist/oracles/video.js";
import { verifyContract } from "../dist/oracles/index.js";
import { ingest as ingestImage } from "../dist/ingestors/image.js";
import { ingest as ingestVideo } from "../dist/ingestors/video.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { encodePng } from "../dist/core/png.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const quote = (s: string) => `"${s}"`;

type ErrorLike = { code?: unknown; fallbackHint?: string };
type MockLandmark = { tag: string; text?: string };

interface RpcResponse {
  jsonrpc: string;
  id: unknown;
  error: { code: number; message?: string };
  result: {
    tools: Array<{
      name: string;
      inputSchema: { properties: Record<string, { type?: unknown; anyOf?: Array<{ type?: unknown }> }> };
    }>;
    isError?: boolean;
    structuredContent: {
      error: { code?: unknown };
      gate: { status?: unknown; exitCode?: unknown; passed?: unknown };
    };
  };
}

function makeTempDir(prefix = "vibecode-reg-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeImage(
  width: number,
  height: number,
  rgbaFn: (x: number, y: number) => readonly [number, number, number, number?]
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = rgbaFn(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

function makeContract({
  domain = "image",
  source = "ref",
  artifacts = { root: ".vibecode/artifacts", files: {} },
  invariants = [],
}: {
  domain?: Domain | string;
  source?: string;
  artifacts?: ContractArtifacts;
  invariants?: Invariant[];
}): ContractV02 {
  const c = makeDefaultContract({ name: "reg", domain, source });
  c.artifacts = artifacts;
  c.invariants = invariants;
  return c;
}

function makeMockPlaywright({
  statusCode = 200,
  title = "App",
  landmarks = [{ tag: "h1", text: "Hello World" }],
}: { statusCode?: number; title?: string; landmarks?: MockLandmark[] } = {}): PlaywrightLike {
  return {
    chromium: {
      async launch() {
        return {
          async newPage() {
            let currentUrl = "http://127.0.0.1/";
            return {
              on() {},
              async goto(u: string) {
                currentUrl = u;
                return { status: () => statusCode } as unknown as PlaywrightResponseLike;
              },
              async title() {
                return title;
              },
              async $$eval<R>(_sel: string, fn: (elements: Element[]) => R) {
                return fn(
                  landmarks.map((l) => ({ tagName: l.tag.toUpperCase(), textContent: l.text || "" })) as unknown as Element[]
                );
              },
              async $eval<R>(_sel: string, fn: (element: Element) => R) {
                const prev = global.window;
                (global as unknown as { window: unknown }).window = { innerWidth: 1280, innerHeight: 720 };
                try {
                  return fn({ getBoundingClientRect: () => ({ x: 0, y: 0, width: 1280, height: 80 }) } as unknown as Element);
                } finally {
                  (global as unknown as { window: unknown }).window = prev;
                }
              },
              async screenshot() {
                return encodePng(makeImage(16, 16, () => [10, 20, 30, 255]));
              },
              async fill() {},
              async click() {},
              async press() {},
              async waitForFunction() {},
              async waitForSelector() {},
              url() {
                return currentUrl;
              },
              async evaluate<R>(_pageFunction: () => R) {
                return "Hello World" as unknown as R;
              },
              async close() {}
            } as unknown as PlaywrightPageLike;
          },
          async close() {}
        };
      }
    }
  };
}

/* ---------------------------------------------------------------- *
 * 1. MCP server edge-case regression tests
 * ---------------------------------------------------------------- */

test("MCP: empty batch, invalid requests, non-object tools/call args, unknown method/tool, missing contract/diff/resource", async () => {
  const dir = makeTempDir("vc-mcp-reg-");
  try {
    const server = createMcpServer({
      cwd: dir,
      deps: {
        probeAdapters: async () => ({ playwright: false, ffmpeg: false, sharp: false } as unknown as AdapterProbeResults)
      }
    });

    // Empty batch [] -> -32600 with id: null
    const emptyBatch = (await server.handleMessage([])) as RpcResponse;
    assert.deepEqual(emptyBatch, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: empty batch" }
    });

    // Non-object or missing-method requests without id / with id: null -> -32600 with id: null
    for (const bad of [null, 42, "hello", {}, { jsonrpc: "2.0", id: null }, { jsonrpc: "1.0", method: "ping" }]) {
      const res = (await server.handleMessage(bad)) as RpcResponse;
      assert.equal(res.jsonrpc, "2.0");
      assert.equal(res.id, null);
      assert.equal(res.error.code, -32600);
    }

    // Invalid request preserving scalar id
    const badWithId = (await server.handleMessage({ jsonrpc: "2.0", id: 7 })) as RpcResponse;
    assert.equal(badWithId.id, 7);
    assert.equal(badWithId.error.code, -32600);

    // Valid notification (no id) -> null
    assert.equal(await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

    // Non-object tools/call arguments -> -32602 INVALID_PARAMS
    for (const badArgs of [[], "str", 123, null]) {
      const res = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "vibecode_status", arguments: badArgs }
      })) as RpcResponse;
      assert.equal(res.id, 10);
      assert.equal(res.error.code, -32602);
    }

    // Unknown method -> -32601
    const unknownMethod = (await server.handleMessage({ jsonrpc: "2.0", id: 11, method: "nope/method" })) as RpcResponse;
    assert.equal(unknownMethod.error.code, -32601);

    // Unknown tool -> isError: true
    const unknownTool = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "no_such_tool", arguments: {} }
    })) as RpcResponse;
    assert.equal(unknownTool.result.isError, true);
    assert.equal(unknownTool.result.structuredContent.error.code, "UNSUPPORTED_FORMAT");

    // vibecode_verify before contract exists -> CONTRACT_NOT_FOUND
    const verifyNoContract = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "vibecode_verify", arguments: { target: "echo hi" } }
    })) as RpcResponse;
    assert.equal(verifyNoContract.result.isError, true);
    assert.equal(verifyNoContract.result.structuredContent.error.code, "CONTRACT_NOT_FOUND");

    // vibecode_diff missing report -> CONTRACT_NOT_FOUND
    const diffNoReport = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "vibecode_diff", arguments: { invariantId: "inv-1" } }
    })) as RpcResponse;
    assert.equal(diffNoReport.result.isError, true);
    assert.equal(diffNoReport.result.structuredContent.error.code, "CONTRACT_NOT_FOUND");

    // resources/read missing contract, last-report, and unknown URI -> -32002
    for (const uri of ["vibecode://contract", "vibecode://last-report", "vibecode://unknown"]) {
      const res = (await server.handleMessage({
        jsonrpc: "2.0",
        id: 15,
        method: "resources/read",
        params: { uri }
      })) as RpcResponse;
      assert.equal(res.error.code, -32002, `expected -32002 for ${uri}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP: chunked/multi-line stdio parse-error recovery + invariantIds incomplete + vibecode_ingest flow", async () => {
  const dir = makeTempDir("vc-mcp-stdio-");
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>Flow App</title></head><body><h1>Hello World</h1></body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r as unknown as () => void));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outChunks: string[] = [];
    stdout.setEncoding("utf8");
    stdout.on("data", (d: string) => outChunks.push(d));

    const mockPw = makeMockPlaywright();
    const mcp = createMcpServer({
      cwd: dir,
      stdin,
      stdout,
      stderr,
      deps: {
        probeAdapters: async () => ({ playwright: true, ffmpeg: false, sharp: false } as unknown as AdapterProbeResults),
        ingestDeps: { playwright: mockPw },
        verifyDeps: { playwright: mockPw }
      }
    });
    mcp.start();

    // Send split-chunk valid JSON, invalid JSON line, two lines in one chunk, and empty batch []
    const firstMsg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    stdin.write(firstMsg.slice(0, 12));
    await new Promise((r) => setTimeout(r, 10));
    stdin.write(firstMsg.slice(12) + "\n");
    stdin.write("{broken json\n");
    stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
        "\n" +
        JSON.stringify([]) +
        "\n"
    );

    const flow = {
      id: "inv-custom-flow",
      startPath: "/",
      steps: [{ action: "click", selector: "button" }],
      expected: { visibleText: ["Hello World"] }
    };
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "vibecode_ingest",
          arguments: { domain: "web", source: baseUrl, flow, force: true }
        }
      }) + "\n"
    );
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "vibecode_verify",
          arguments: { target: baseUrl, invariantIds: ["does-not-match"] }
        }
      }) + "\n"
    );
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "vibecode_verify",
          arguments: { target: baseUrl }
        }
      }) + "\n"
    );
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "vibecode_diff",
          arguments: { invariantId: "missing-inv" }
        }
      }) + "\n"
    );

    // Wait until id 6 arrives
    for (let i = 0; i < 60; i++) {
      const lines = outChunks.join("").trim().split("\n").filter(Boolean);
      if (lines.length >= 8) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    stdin.end();

    const lines = outChunks.join("").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 8, `expected 8 clean JSON-RPC lines, got ${lines.length}: ${lines.join("\n")}`);
    const parsed = lines.map((l) => JSON.parse(l) as RpcResponse);

    assert.equal(parsed[0].id, 1);
    assert.deepEqual(parsed[0].result, {});
    assert.equal(parsed[1].id, null);
    assert.equal(parsed[1].error.code, -32700);
    assert.equal(parsed[2].id, 2);
    const ingestTool = parsed[2].result.tools.find((t) => t.name === "vibecode_ingest")!;
    const flowAnyOf = ingestTool.inputSchema.properties.flow.anyOf;
    assert.ok(Array.isArray(flowAnyOf), "vibecode_ingest.properties.flow.anyOf must be an array");
    assert.ok(flowAnyOf.some((branch) => branch.type === "object"), "flow.anyOf must allow object");
    assert.ok(flowAnyOf.some((branch) => branch.type === "array"), "flow.anyOf must allow array");

    assert.equal(parsed[3].id, null);
    assert.equal(parsed[3].error.code, -32600);

    // vibecode_ingest passed flow -> web_flow invariant emitted in contract.json
    assert.equal(parsed[4].id, 3);
    assert.equal(parsed[4].result.isError, undefined);
    const contract = JSON.parse(fs.readFileSync(path.join(dir, ".vibecode", "contract.json"), "utf8")) as ContractV02;
    assert.ok(contract.invariants.some((inv) => inv.id === "inv-custom-flow" && inv.type === "web_flow"));

    // invariantIds filter yielding incomplete gate
    assert.equal(parsed[5].id, 4);
    assert.equal(parsed[5].result.structuredContent.gate.status, "incomplete");
    assert.equal(parsed[5].result.structuredContent.gate.exitCode, 2);

    // Full verify populates last-report, then unknown invariant in vibecode_diff -> NOT_FOUND
    assert.equal(parsed[6].id, 5);
    assert.equal(parsed[6].result.structuredContent.gate.passed, true);
    assert.equal(parsed[7].id, 6);
    assert.equal(parsed[7].result.isError, true);
    assert.equal(parsed[7].result.structuredContent.error.code, "NOT_FOUND");
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP: real child process recovers from parse error and exits cleanly on stdin end", async () => {
  const dir = makeTempDir("vc-mcp-proc-");
  try {
    const child = spawn(process.execPath, [CLI, "mcp"], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write("not-json\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }) + "\n");
    child.stdin.end();
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const msgs = out.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].error.code, -32700);
    assert.equal(msgs[1].id, 99);
    assert.deepEqual(msgs[1].result, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * 2. CLI oracle edge-case regression tests
 * ---------------------------------------------------------------- */

test("CLI oracle: stderrExact null guard, invalid jsonPaths regex, absolute input.cwd, timeout, missing binary", async () => {
  const dir = makeTempDir("vc-cli-reg-");
  const absSub = path.join(dir, "abs-sub");
  fs.mkdirSync(absSub, { recursive: true });
  const script = path.join(dir, "fixture.mjs");
  fs.writeFileSync(
    script,
    `const mode = process.argv[2];
if (mode === "stderr") {
  process.stderr.write("diagnostic warning\\n");
  process.stdout.write(JSON.stringify({ status: "ok", cwd: process.cwd() }) + "\\n");
  process.exit(0);
}
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 2000);
}
`,
    "utf8"
  );
  const target = `${quote(process.execPath)} ${quote(script)}`;

  try {
    // 1. stderrExact: null must NOT fail when stderr has text; absolute input.cwd works
    const res1 = await verifyCliInvariant(
      {
        id: "cli-null-stderr",
        type: "command",
        severity: "hard",
        input: { args: ["stderr"], cwd: absSub },
        expected: {
          exitCode: 0,
          stderrExact: null,
          jsonPaths: [
            { path: "$.status", matches: "^ok$" },
            { path: "$.cwd", equals: fs.realpathSync(absSub) }
          ]
        }
      } as Invariant,
      { target, cwd: dir }
    );
    assert.equal(res1.status, "pass", `expected pass, got failures: ${JSON.stringify(res1.failures)}`);

    // 2. Invalid regex in jsonPaths[].matches returns structured failure without throwing
    const res2 = await verifyCliInvariant(
      {
        id: "cli-bad-regex",
        type: "command",
        severity: "hard",
        input: { args: ["stderr"] },
        expected: {
          exitCode: 0,
          jsonPaths: [{ path: "$.status", matches: "[unclosed(" }]
        }
      } as Invariant,
      { target, cwd: dir }
    );
    assert.equal(res2.status, "fail");
    assert.match(res2.failures![0], /invalid matches regex/);

    // 3. Command timeout produces TIMEOUT failure
    const res3 = await verifyCliInvariant(
      {
        id: "cli-timeout",
        type: "command",
        severity: "hard",
        input: { args: ["sleep"], timeoutMs: 80 },
        expected: {}
      } as Invariant,
      { target, cwd: dir }
    );
    assert.equal(res3.status, "fail");
    assert.ok(res3.failures!.some((f) => f.startsWith("TIMEOUT:")));

    // 4. Missing binary produces EXEC_ERROR failure
    const res4 = await verifyCliInvariant(
      {
        id: "cli-missing-bin",
        type: "command",
        severity: "hard",
        input: { args: [] },
        expected: {}
      } as unknown as Invariant,
      { target: "definitely-missing-vibecode-binary-xyz-123", cwd: dir }
    );
    assert.equal(res4.status, "fail");
    assert.ok(res4.failures!.some((f) => f.startsWith("EXEC_ERROR:")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * 3. Web oracle edge-case regression tests
 * ---------------------------------------------------------------- */

test("Web oracle: uppercase landmark H1 with textContains, array status [200, 304], fetch error, web_network skip", async () => {
  const pw304 = makeMockPlaywright({
    statusCode: 304,
    title: "Kanban",
    landmarks: [{ tag: "h1", text: "Mini Kanban Board" }]
  });

  const pwPass = await verifyWebInvariant(
    {
      id: "web-pw-upper",
      type: "web_route",
      severity: "hard",
      input: { path: "/" },
      expected: {
        status: [200, 304],
        titleContains: "Kanban",
        landmarks: [{ tag: "H1", required: true, textContains: "Mini Kanban" }]
      }
    } as Invariant,
    { target: "http://127.0.0.1:1" },
    { playwright: pw304 }
  );
  assert.equal(pwPass.status, "pass", JSON.stringify(pwPass.failures));

  const pwFailText = await verifyWebInvariant(
    {
      id: "web-pw-upper-fail",
      type: "web_route",
      severity: "hard",
      input: { path: "/" },
      expected: {
        status: [200, 304],
        landmarks: [{ tag: "H1", required: true, textContains: "Wrong Heading" }]
      }
    } as Invariant,
    { target: "http://127.0.0.1:1" },
    { playwright: pw304 }
  );
  assert.equal(pwFailText.status, "fail");
  assert.match(pwFailText.failures![0], /landmark <H1> missing text/);

  // Fetch path with array status [200, 304]
  const fetchStatusPass = await verifyWebInvariant(
    {
      id: "web-fetch-arr-status",
      type: "web_route",
      severity: "hard",
      input: { path: "/" },
      expected: { status: [200, 304], titleContains: "Kanban" }
    } as Invariant,
    { target: "http://127.0.0.1:1" },
    {
      playwright: null,
      fetchRoute: async () => ({ status: 304, title: "Kanban", landmarks: [], html: "" })
    }
  );
  assert.equal(fetchStatusPass.status, "pass");

  const fetchStatusFail = await verifyWebInvariant(
    {
      id: "web-fetch-arr-fail",
      type: "web_route",
      severity: "hard",
      input: { path: "/" },
      expected: { status: [200, 304] }
    } as Invariant,
    { target: "http://127.0.0.1:1" },
    {
      playwright: null,
      fetchRoute: async () => ({ status: 500, title: "", landmarks: [], html: "" })
    }
  );
  assert.equal(fetchStatusFail.status, "fail");
  assert.match(fetchStatusFail.failures![0], /status expected \[200,304\], got 500/);

  // Fetch network failure returns clean fail envelope
  const fetchErr = await verifyWebInvariant(
    {
      id: "web-fetch-err",
      type: "web_route",
      severity: "hard",
      input: { path: "/board" },
      expected: { status: 200 }
    } as Invariant,
    { target: "http://127.0.0.1:1" },
    {
      playwright: null,
      fetchRoute: async () => {
        throw new Error("connect ECONNREFUSED");
      }
    }
  );
  assert.equal(fetchErr.status, "fail");
  assert.equal(fetchErr.score, 0);
  assert.equal(fetchErr.metrics!.backend, "fetch");
  assert.equal(fetchErr.metrics!.url, "http://127.0.0.1:1/board");
  assert.match(fetchErr.failures![0], /request failed: connect ECONNREFUSED/);

  // web_network without Playwright skips cleanly via verifyContract -> incomplete (exit 2)
  await assert.rejects(
    () =>
      verifyWebInvariant(
        { id: "web-net", type: "web_network", severity: "hard", input: { triggerPath: "/" }, expected: { networkCalls: [] } } as unknown as Invariant,
        { target: "http://127.0.0.1:1" },
        { playwright: null }
      ),
    (err: unknown) => (err as ErrorLike).code === "ADAPTER_MISSING"
  );
  const netContract = makeContract({
    domain: "web",
    invariants: [
      { id: "web-net", domain: "web", type: "web_network", severity: "hard", input: { triggerPath: "/" }, expected: {} } as Invariant
    ]
  });
  const netReport = await verifyContract(netContract, { target: "http://127.0.0.1:1", contract: netContract }, { playwright: null });
  assert.equal(netReport.results[0].status, "skipped");
  assert.equal(netReport.gate.status, "incomplete");
  assert.equal(netReport.gate.exitCode, 2);
});

/* ---------------------------------------------------------------- *
 * 4. Image oracle edge-case regression tests
 * ---------------------------------------------------------------- */

test("Image oracle: missing ref/target, corrupt PNG, blank white/transparent, aspectRatioTolerance, URL skip", async () => {
  const dir = makeTempDir("vc-img-reg-");
  try {
    const refPng = path.join(dir, "ref.png");
    fs.writeFileSync(
      refPng,
      encodePng(makeImage(40, 20, (x, y) => (x < 20 ? [20, 40, 200, 255] : [240, 240, 240, 255])))
    );
    const ing = await ingestImage({ source: refPng, cwd: dir });
    const contract = makeContract({ domain: "image", source: refPng, artifacts: ing.artifacts, invariants: ing.invariants });
    const dimInv = contract.invariants.find((i) => i.id === "inv-img-dimensions")!;

    // Missing referenceArtifact key -> CONTRACT_INVALID
    await assert.rejects(
      () =>
        verifyImageInvariant(
          { id: "bad-1", type: "image_layout", severity: "hard", input: {}, expected: {} } as Invariant,
          { cwd: dir, target: refPng, contract }
        ),
      (e: unknown) => (e as ErrorLike).code === "CONTRACT_INVALID"
    );

    // Reference key absent from contract.artifacts.files -> CONTRACT_INVALID
    await assert.rejects(
      () =>
        verifyImageInvariant(
          { id: "bad-2", type: "image_layout", severity: "hard", input: { referenceArtifact: "nope" }, expected: {} } as Invariant,
          { cwd: dir, target: refPng, contract }
        ),
      (e: unknown) => (e as ErrorLike).code === "CONTRACT_INVALID"
    );

    // Missing target -> TARGET_MISSING
    await assert.rejects(
      () => verifyImageInvariant(dimInv, { cwd: dir, target: path.join(dir, "missing.png"), contract }),
      (e: unknown) => (e as ErrorLike).code === "TARGET_MISSING"
    );

    // Blank uniform white & blank fully transparent (with varying RGB behind alpha=0)
    const whitePng = path.join(dir, "white.png");
    fs.writeFileSync(whitePng, encodePng(makeImage(40, 20, () => [255, 255, 255, 255])));
    const whiteRes = await verifyImageInvariant(
      { ...dimInv, expected: { ...dimInv.expected, nonBlank: true } },
      { cwd: dir, target: whitePng, contract }
    );
    assert.equal(whiteRes.status, "fail");
    assert.match(whiteRes.failures![0], /uniform color/);

    const transPng = path.join(dir, "transparent.png");
    fs.writeFileSync(transPng, encodePng(makeImage(40, 20, (x) => [x % 255, 10, 20, 0])));
    const transRes = await verifyImageInvariant(
      { ...dimInv, expected: { ...dimInv.expected, nonBlank: true } },
      { cwd: dir, target: transPng, contract }
    );
    assert.equal(transRes.status, "fail");
    assert.match(transRes.failures![0], /fully transparent/);

    // aspectRatioTolerance violation (wrong aspect ratio 20x40 vs 40x20)
    const tallPng = path.join(dir, "tall.png");
    fs.writeFileSync(tallPng, encodePng(makeImage(20, 40, (x) => (x < 10 ? [20, 40, 200, 255] : [240, 240, 240, 255]))));
    const aspectRes = await verifyImageInvariant(
      {
        id: "img-ar",
        type: "image_layout",
        severity: "hard",
        input: { referenceArtifact: "ref-image" },
        expected: { dimensions: { aspectRatio: 2.0, aspectRatioTolerance: 0.05 } }
      } as Invariant,
      { cwd: dir, target: tallPng, contract }
    );
    assert.equal(aspectRes.status, "fail");
    assert.match(aspectRes.failures![0], /aspectRatio delta/);

    // Corrupt .png must throw UNSUPPORTED_FORMAT and fail (NOT skip as ADAPTER_MISSING)
    const corruptPng = path.join(dir, "corrupt.png");
    fs.writeFileSync(corruptPng, Buffer.from("not-a-valid-png"));
    await assert.rejects(
      () => verifyImageInvariant(dimInv, { cwd: dir, target: corruptPng, contract }),
      (e: unknown) => (e as ErrorLike).code === "UNSUPPORTED_FORMAT"
    );
    const corruptReport = await verifyContract(
      makeContract({ domain: "image", artifacts: contract.artifacts, invariants: [dimInv] }),
      { cwd: dir, target: corruptPng, contract }
    );
    assert.equal(corruptReport.results[0].status, "fail");
    assert.equal(corruptReport.gate.status, "fail");

    // URL target without Playwright -> ADAPTER_MISSING -> skipped in verifyContract
    await assert.rejects(
      () => verifyImageInvariant(dimInv, { cwd: dir, target: "http://127.0.0.1:1/shot", contract }, { playwright: null }),
      (e: unknown) => (e as ErrorLike).code === "ADAPTER_MISSING"
    );
    const urlReport = await verifyContract(
      makeContract({ domain: "image", artifacts: contract.artifacts, invariants: [dimInv] }),
      { cwd: dir, target: "http://127.0.0.1:1/shot", contract },
      { playwright: null }
    );
    assert.equal(urlReport.results[0].status, "skipped");
    assert.equal(urlReport.gate.status, "incomplete");

    // Missing artifact file on disk -> CONTRACT_NOT_FOUND
    const artFile = path.join(dir, ".vibecode", "artifacts", contract.artifacts.files["ref-image"]);
    fs.rmSync(artFile);
    await assert.rejects(
      () => verifyImageInvariant(dimInv, { cwd: dir, target: refPng, contract }),
      (e: unknown) => (e as ErrorLike).code === "CONTRACT_NOT_FOUND"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * 5. Video oracle edge-case regression tests
 * ---------------------------------------------------------------- */

test("Video oracle: empty dir, unsupported ext, missing target, corrupt PNG, single-state, alignMonotone boundaries", async () => {
  const dir = makeTempDir("vc-vid-reg-");
  try {
    // alignMonotone edge cases
    assert.deepEqual(alignMonotone([], 0.7), { score: 0, alignment: [], complete: true });
    assert.equal(alignMonotone([[]], 0.7).complete, false);
    assert.equal(alignMonotone([[0.95], [0.95]], 0.7).complete, false); // K > M
    const exactBoundary = alignMonotone([[0.7, 0.5], [0.2, 0.7]], 0.7);
    assert.equal(exactBoundary.complete, true);
    assert.deepEqual(exactBoundary.alignment.map((a) => a.candidateIndex), [0, 1]);
    assert.equal(alignMonotone([[0.6999, 0.5]], 0.7).complete, false);
    const single = alignMonotone([[0.75, 0.92, 0.81]], 0.7);
    assert.equal(single.complete, true);
    assert.equal(single.alignment[0].candidateIndex, 1);

    // loadCandidateFrames errors
    const emptyFramesDir = path.join(dir, "empty-frames");
    fs.mkdirSync(emptyFramesDir);
    await assert.rejects(
      () => loadCandidateFrames(emptyFramesDir, { cwd: dir } as OracleContext),
      (e: unknown) => (e as ErrorLike).code === "UNSUPPORTED_FORMAT"
    );

    const badExt = path.join(dir, "notes.txt");
    fs.writeFileSync(badExt, "hello");
    await assert.rejects(
      () => loadCandidateFrames(badExt, { cwd: dir } as OracleContext),
      (e: unknown) =>
        (e as ErrorLike).code === "UNSUPPORTED_FORMAT" && /frames\//.test((e as ErrorLike).fallbackHint as string)
    );

    await assert.rejects(
      () => loadCandidateFrames(path.join(dir, "missing-dir"), { cwd: dir } as OracleContext),
      (e: unknown) => (e as ErrorLike).code === "TARGET_MISSING"
    );

    // Single-state video ingest & verify
    const singleRefDir = path.join(dir, "single-ref");
    fs.mkdirSync(singleRefDir);
    fs.writeFileSync(
      path.join(singleRefDir, "frame-000.png"),
      encodePng(makeImage(64, 48, (x, y) => (y < 24 ? [30, 41, 59] : [59, 130, 246])))
    );
    const ing = await ingestVideo({ source: singleRefDir, cwd: dir });
    const contract = makeContract({ domain: "video", source: singleRefDir, artifacts: ing.artifacts, invariants: ing.invariants });
    const cleanReport = await verifyContract(contract, { target: singleRefDir, cwd: dir, contract, strict: true, runtimeCache: {} });
    assert.equal(cleanReport.gate.passed, true);
    assert.equal(cleanReport.gate.status, "pass");

    // Corrupt PNG candidate frame throws UNSUPPORTED_FORMAT (fails in verifyContract, NOT skipped)
    const corruptDir = path.join(dir, "corrupt-frames");
    fs.mkdirSync(corruptDir);
    fs.writeFileSync(path.join(corruptDir, "frame-000.png"), Buffer.from("bad-png-bytes"));
    await assert.rejects(
      () => verifyVideoInvariant(contract.invariants[0], { target: corruptDir, cwd: dir, contract }),
      (e: unknown) => (e as ErrorLike).code === "UNSUPPORTED_FORMAT"
    );
    const corruptReport = await verifyContract(contract, { target: corruptDir, cwd: dir, contract, strict: true, runtimeCache: {} });
    assert.equal(corruptReport.results[0].status, "fail");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
