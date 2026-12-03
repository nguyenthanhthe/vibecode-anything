import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildHtmlReport, writeHtmlReport } from "../dist/core/html-report.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import { writeContract, writeLastReport, saveArtifact } from "../dist/core/store.js";
import { writeSpecFile } from "../dist/core/spec-writer.js";
import { encodePng } from "../dist/core/png.js";
import { createMcpServer } from "../dist/mcp/server.js";
import type { ParityReport } from "../dist/core/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleReport(extra: Partial<ParityReport> = {}): ParityReport {
  return {
    schemaVersion: "0.2.0",
    timestamp: "2026-01-01T00:00:00.000Z",
    passed: 1,
    total: 2,
    parity: 0.5,
    compositeScore: 0.5,
    hard: { passed: 1, failed: 1, skipped: 0, evaluated: 2, total: 2, parity: 0.5 },
    soft: { passed: 0, warned: 0, failed: 0, skipped: 0, evaluated: 0, total: 0, meanScore: 1, parity: 1 },
    gate: { passed: false, status: "fail", exitCode: 1, reasons: ["Hard parity < 100%"] },
    nextAction: "fix_hard_invariants_first",
    results: [],
    ...extra
  };
}

test("html-report: zero external requests, XSS escaping, and non-visual fallback", () => {
  const dir = tempDir("vibecode-html-xss-");
  try {
    const contract = makeDefaultContract({ name: "xss-<script>alert(1)</script>", domain: "cli", source: "node ref.js" });
    const report = makeSampleReport({
      results: [
        {
          id: "inv-cli-xss",
          type: "command",
          severity: "hard",
          status: "fail",
          score: 0,
          failures: ["<script>alert('xss')</script>"],
          diff: { goldenStdout: { unified: "- <img src=x onerror=alert(1)>\n+ ok" } },
          durationMs: 12
        }
      ]
    });

    const html = buildHtmlReport({ contract, report, workspaceDir: dir });
    assert.equal(/<(script|link|img)[^>]+https?:\/\//i.test(html), false);
    assert.equal(html.includes("<script>alert(1)</script>"), false);
    assert.equal(html.includes("<script>alert('xss')</script>"), false);
    assert.equal(html.includes("<img src=x onerror=alert(1)>"), false);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("inv-cli-xss"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("html-report: embeds base64 Before/After slider + diffPng heatmap toggle when PNGs exist", () => {
  const dir = tempDir("vibecode-html-img-");
  try {
    const png = encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(180) });
    saveArtifact(png, "ref.png", dir);
    saveArtifact(png, "cand.png", dir);
    saveArtifact(png, "diff.png", dir);

    const contract = makeDefaultContract({ name: "img-app", domain: "image", source: "ref.png" });
    const report = makeSampleReport({
      results: [
        {
          id: "inv-img-1",
          type: "image_perceptual",
          severity: "soft",
          status: "fail",
          score: 0.4,
          failures: ["ssim < 0.85"],
          metrics: {
            referencePath: ".vibecode/artifacts/ref.png",
            candidatePath: ".vibecode/artifacts/cand.png"
          },
          diff: { diffPng: ".vibecode/artifacts/diff.png" },
          durationMs: 25
        }
      ]
    });

    const outPath = writeHtmlReport({ contract, report, workspaceDir: dir });
    const html = fs.readFileSync(outPath, "utf8");
    assert.ok(html.includes("data:image/png;base64,"));
    assert.ok(html.includes('type="range"'));
    assert.ok(html.includes("data-heatmap-for"));
    assert.ok(html.includes("Pixel diff heatmap"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("html-report: CLI report command, MCP vibecode_report, and vibecode://spec + vibecode://report-html resources", async () => {
  const dir = tempDir("vibecode-report-cli-");
  try {
    const contract = makeDefaultContract({ name: "report-app", domain: "cli", source: "node ref.js" });
    writeContract(contract, dir, { force: true });
    writeSpecFile(dir, { contract });
    writeLastReport(makeSampleReport(), dir);

    const customOut = path.join(dir, "custom-report.html");
    const res = spawnSync(process.execPath, [CLI_PATH, "report", "--out", customOut], {
      cwd: dir,
      encoding: "utf8"
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; command: string; htmlReportPath: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, "report");
    assert.ok(fs.existsSync(customOut));

    // Test MCP tool + resources in-process
    const writes: string[] = [];
    const server = createMcpServer({
      cwd: dir,
      stdout: { write: (chunk: string) => { writes.push(chunk); return true; } } as unknown as NodeJS.WriteStream
    });

    const repRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "vibecode_report", arguments: {} }
    }) as { result: { structuredContent: { ok: boolean; htmlReportPath: string } } };
    assert.equal(repRes.result.structuredContent.ok, true);
    assert.ok(fs.existsSync(repRes.result.structuredContent.htmlReportPath));

    const specRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "vibecode://spec" }
    }) as { result: { contents: Array<{ mimeType: string; text: string }> } };
    assert.equal(specRes.result.contents[0].mimeType, "text/markdown");
    assert.match(specRes.result.contents[0].text, /report-app/);

    const htmlRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "vibecode://report-html" }
    }) as { result: { contents: Array<{ mimeType: string; text: string }> } };
    assert.equal(htmlRes.result.contents[0].mimeType, "text/html");
    assert.match(htmlRes.result.contents[0].text, /Parity Report/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
