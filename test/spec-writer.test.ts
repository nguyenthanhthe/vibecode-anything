import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildSpecMarkdown, writeSpecFile } from "../dist/core/spec-writer.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { ContractV02 } from "../dist/core/types.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildMultiModalContract(createdAt: string): ContractV02 {
  const c = makeDefaultContract({ name: "omni-app", domain: "cli", source: "node ./ref.js" });
  c.createdAt = createdAt;
  c.target.domains = ["cli", "web", "api", "image", "video", "repo"];
  c.target.sources = [
    { id: "src-1", kind: "cli", ref: "node ./ref.js", meta: {} },
    { id: "src-2", kind: "web", ref: "http://127.0.0.1:3000", meta: {} }
  ];
  c.slices = [
    { id: "slice-cli", title: "CLI Core", invariantIds: ["inv-cmd"], status: "pending" },
    { id: "slice-web", title: "Web UI", dependsOn: ["slice-cli"], invariantIds: ["inv-web-route"], status: "pending" }
  ];
  c.invariants = [
    {
      id: "inv-cmd",
      domain: "cli",
      type: "command",
      severity: "hard",
      description: "Prints version",
      tags: ["cli"],
      input: { args: ["--version"], stdin: "" },
      expected: {
        exitCode: 0,
        stdoutContains: ["1.0.0"],
        jsonSchema: { type: "object", properties: { version: { type: "string" } } },
        goldenStdout: "```sh\necho hi\n```\n" + "x".repeat(4200)
      },
      tolerance: {}
    },
    {
      id: "inv-holdout-secret",
      domain: "cli",
      type: "command",
      severity: "hard",
      holdout: true,
      holdoutHint: "Missing flag value",
      description: "Secret holdout check",
      tags: ["holdout"],
      input: { args: ["--secret-flag"], stdin: "" },
      expected: { exitCode: 2, stderrContains: ["SECRET_EXPECTED_TOKEN"] },
      tolerance: {}
    },
    {
      id: "inv-web-route",
      domain: "web",
      type: "web_route",
      severity: "hard",
      description: "Home page",
      tags: ["web"],
      input: { path: "/" },
      expected: { status: 200, titleContains: "Omni", landmarks: [{ tag: "h1", required: true }] },
      tolerance: {}
    },
    {
      id: "inv-web-flow",
      domain: "web",
      type: "web_flow",
      severity: "hard",
      description: "Login flow",
      tags: ["web"],
      input: { startPath: "/login", steps: [{ action: "click", selector: "button" }] },
      expected: { status: 200 },
      tolerance: {}
    },
    {
      id: "inv-web-net",
      domain: "web",
      type: "web_network",
      severity: "hard",
      description: "Fetches items",
      tags: ["web"],
      input: { triggerPath: "/" },
      expected: { networkCalls: [{ method: "GET", pathPattern: "/api/items", status: 200 }] },
      tolerance: {}
    },
    {
      id: "inv-http",
      domain: "api",
      type: "http",
      severity: "hard",
      description: "Health endpoint",
      tags: ["api"],
      input: { method: "GET", path: "/health", query: { full: "1" } },
      expected: { status: 200, jsonSubset: { ok: true }, jsonSchema: { type: "object" } },
      tolerance: {}
    },
    {
      id: "inv-img-layout",
      domain: "image",
      type: "image_layout",
      severity: "hard",
      description: "Layout regions",
      tags: ["image"],
      input: { referenceArtifact: "ref-png" },
      expected: { dimensions: { width: 1280, height: 720 }, regions: [{ id: "r1", bbox: { x: 0, y: 0, w: 1, h: 0.2 } }] },
      tolerance: { minLayoutIoU: 0.75 }
    },
    {
      id: "inv-img-perc",
      domain: "image",
      type: "image_perceptual",
      severity: "soft",
      description: "Visual parity",
      tags: ["image"],
      input: { referenceArtifact: "ref-png" },
      expected: { dimensions: { width: 1280, height: 720 }, palette: [{ hex: "#ffffff", weight: 0.8 }] },
      tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.1 }
    },
    {
      id: "inv-video",
      domain: "video",
      type: "video_timeline",
      severity: "hard",
      description: "Video states",
      tags: ["video"],
      input: {},
      expected: {
        states: [{ id: "s0", timestampMs: 0, keyframeArtifact: "frames/000.png", dHash: "0000" }],
        transitions: [{ from: "s0", to: "s1", subtitleCue: "Intro" }]
      },
      tolerance: { stateMatchFloor: 0.7 }
    },
    {
      id: "inv-repo",
      domain: "repo",
      type: "repo_exports",
      severity: "hard",
      description: "Exports check",
      tags: ["repo"],
      input: {},
      expected: { filesPresent: ["src/index.ts"], exports: [{ name: "run", kind: "function" }] },
      tolerance: {}
    }
  ];
  return c;
}

test("spec-writer: deterministic byte-for-byte output across all InvariantTypes", () => {
  const c1 = buildMultiModalContract("2026-01-01T00:00:00.000Z");
  const c2 = buildMultiModalContract("2026-12-31T23:59:59.000Z");

  const md1 = buildSpecMarkdown(c1);
  const md2 = buildSpecMarkdown(c2);
  assert.equal(md1, md2);

  assert.match(md1, /# omni-app — Re-Implementation Specification/);
  assert.match(md1, /cli: node \.\/ref\.js; web: http:\/\/127\.0\.0\.1:3000/);
  assert.match(md1, /\| slice-cli \| CLI Core \| — \| inv-cmd \|/);
  for (const typeName of [
    "command",
    "web_route",
    "web_flow",
    "web_network",
    "http",
    "image_layout",
    "image_perceptual",
    "video_timeline",
    "repo_exports"
  ]) {
    assert.ok(md1.includes(`### ${typeName}`), `Missing section for ${typeName}`);
  }
});

test("spec-writer: redacts holdout invariants, escapes backticks, and truncates goldenStdout at 4096 chars", () => {
  const dir = tempDir("vibecode-spec-");
  try {
    const contract = buildMultiModalContract("2026-01-01T00:00:00.000Z");
    const specPath = writeSpecFile(dir, { contract });
    const md = fs.readFileSync(specPath, "utf8");

    assert.equal(md.includes("inv-holdout-secret"), false);
    assert.equal(md.includes("--secret-flag"), false);
    assert.equal(md.includes("SECRET_EXPECTED_TOKEN"), false);
    assert.match(md, /1 unseen holdout invariants/);

    assert.ok(md.includes("` ` `sh"));
    assert.match(md, /\.\.\. \[truncated \d+ chars\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
