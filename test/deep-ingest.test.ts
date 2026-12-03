import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ingest as ingestCli } from "../dist/ingestors/cli.js";
import { ingest as ingestWeb } from "../dist/ingestors/web.js";
import { verifyContract } from "../dist/oracles/index.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { encodePng } from "../dist/core/png.js";
import type { PlaywrightLike } from "../dist/core/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeDeepFixtureCli(dir: string, { failHoldouts = false }: { failHoldouts?: boolean } = {}): string {
  const file = path.join(dir, failHoldouts ? "broken-cli.mjs" : "ref-cli.mjs");
  const code = `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help") && !args.includes("parse")) {
  console.log("Usage: ref-cli [command] [options]\\n\\nCommands:\\n  parse  Read JSON from stdin\\n\\nOptions:\\n  --config <path>  Config path\\n  --format <fmt>   Output format\\n");
  process.exit(0);
}
if (args[0] === "parse" && args.includes("--help")) {
  console.log("Usage: ref-cli parse\\nReads JSON from stdin or pipe.");
  process.exit(0);
}
if (args[0] === "--config" && args.length === 1) {
  if (${failHoldouts}) { console.log("ok"); process.exit(0); }
  console.error("SECRET_MISSING_CONFIG_MSG");
  process.exit(2);
}
if (args[0] === "parse") {
  const input = fs.readFileSync(0, "utf8");
  if (!input.trim()) {
    if (${failHoldouts}) process.exit(0);
    console.error("Empty stdin rejected");
    process.exit(3);
  }
  try {
    JSON.parse(input);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  } catch {
    if (${failHoldouts}) process.exit(0);
    console.error("Invalid JSON stdin");
    process.exit(4);
  }
}
if (args[0] === "__vibecode_unknown_cmd__") {
  if (${failHoldouts}) process.exit(0);
  console.error("Unknown command");
  process.exit(2);
}
console.log("ok");
process.exit(0);
`;
  fs.writeFileSync(file, code, "utf8");
  return `node "${file}"`;
}

test("deep-ingest CLI: synthesizes holdout probes and redacts failures unless --reveal-holdouts", async () => {
  const dir = tempDir("vibecode-deep-cli-");
  try {
    const refCmd = writeDeepFixtureCli(dir, { failHoldouts: false });
    const brokenCmd = writeDeepFixtureCli(dir, { failHoldouts: true });

    const ing = await ingestCli({ source: refCmd, cwd: dir });
    const holdouts = ing.invariants.filter((i) => i.holdout === true);
    assert.ok(holdouts.some((i) => i.id.startsWith("inv-cli-holdout-missing-")));
    assert.ok(holdouts.some((i) => i.id.startsWith("inv-cli-holdout-stdin-")));
    assert.ok(holdouts.some((i) => i.id === "inv-cli-holdout-unknown-cmd"));
    assert.ok(holdouts.length <= 12);

    const contract = makeDefaultContract({ name: "deep-cli", domain: "cli", source: refCmd });
    contract.invariants = ing.invariants;

    // Redacted by default
    const redactedReport = await verifyContract(contract, { target: brokenCmd, cwd: dir, contract });
    const redactedHoldout = redactedReport.results.find((r) => r.id === "inv-cli-holdout-unknown-cmd");
    assert.ok(redactedHoldout);
    assert.equal(redactedHoldout.status, "fail");
    assert.equal(redactedHoldout.metrics?.redacted, true);
    assert.equal(redactedHoldout.diff, undefined);
    assert.deepEqual(redactedHoldout.failures, ["Unknown subcommand rejection"]);

    // Revealed when revealHoldouts=true
    const revealedReport = await verifyContract(contract, { target: brokenCmd, cwd: dir, contract, revealHoldouts: true });
    const revealedHoldout = revealedReport.results.find((r) => r.id === "inv-cli-holdout-unknown-cmd");
    assert.ok(revealedHoldout);
    assert.equal(revealedHoldout.status, "fail");
    assert.notEqual(revealedHoldout.metrics?.redacted, true);
    assert.ok(revealedHoldout.failures?.some((f) => f.includes("exitCode")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deep-ingest Web: --crawl-depth 2 crawls links up to 12, --holdout-route marks holdout, --crawl-depth 9 exits 2", async () => {
  const dir = tempDir("vibecode-deep-web-");
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/") {
      const links = Array.from({ length: 15 }, (_, i) => `<a href="/page-${i}">Page ${i}</a>`).join("");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><head><title>Home</title></head><body><h1>Home</h1>${links}<a href="https://external.example/out">Out</a><a href="/logo.png">Img</a></body></html>`);
      return;
    }
    if (urlPath.startsWith("/page-") || urlPath === "/secret-admin") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><head><title>${urlPath}</title></head><body><h1>${urlPath}</h1></body></html>`);
      return;
    }
    res.writeHead(404, { "content-type": "text/html" });
    res.end("<h1>Not Found</h1>");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  try {
    const ing = await ingestWeb(
      { source: baseUrl, crawlDepth: 2, holdoutRoutes: ["/secret-admin"], cwd: dir },
      { playwright: null }
    );
    const visibleRoutes = ing.invariants.filter((i) => i.type === "web_route" && i.holdout !== true);
    assert.equal(visibleRoutes.length, 12);
    assert.ok(ing.invariants.some((i) => i.id === "inv-web-holdout-secret-admin" && i.holdout === true));
    assert.ok(ing.invariants.some((i) => i.id === "inv-web-holdout-404" && i.holdout === true));

    // CLI --crawl-depth 9 exits 2
    const bad = spawnSync(process.execPath, [CLI_PATH, "ingest", "--domain", "web", "--source", baseUrl, "--crawl-depth", "9"], {
      cwd: dir,
      encoding: "utf8"
    });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /CONFIG_INVALID/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deep-ingest Web: mocked Playwright reuses web/<slug>.png to emit image_perceptual invariant", async () => {
  const dir = tempDir("vibecode-web-vis-");
  try {
    const pngBytes = encodePng({
      width: 4,
      height: 4,
      data: new Uint8Array(4 * 4 * 4).fill(200)
    });
    const mockPw = {
      chromium: {
        launch: async () => ({
          newPage: async () => ({
            goto: async () => ({
              status: () => 200,
              url: () => "http://127.0.0.1:9999/",
              request: () => ({ method: () => "GET" }),
              headers: () => ({})
            }),
            title: async () => "Visual Page",
            $$eval: async () => [],
            $eval: async () => null,
            evaluate: async () => undefined,
            fill: async () => {},
            click: async () => {},
            press: async () => {},
            selectOption: async () => [],
            waitForSelector: async () => null,
            waitForTimeout: async () => {},
            screenshot: async () => pngBytes,
            close: async () => {}
          }),
          close: async () => {}
        })
      }
    } as unknown as PlaywrightLike;

    const ing = await ingestWeb({ source: "http://127.0.0.1:9999", routes: ["/"], cwd: dir }, { playwright: mockPw });
    assert.equal(ing.artifacts.files["web-route"], "web/route.png");
    const vis = ing.invariants.find((i) => i.id === "inv-web-visual-route");
    assert.ok(vis);
    assert.equal(vis.type, "image_perceptual");
    assert.equal(vis.severity, "soft");
    assert.equal(vis.input.referenceArtifact, "web-route");
    assert.equal(vis.input.urlPath, "/");
    assert.deepEqual(vis.expected.dimensions, { width: 4, height: 4 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
