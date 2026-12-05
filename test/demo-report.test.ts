import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decodePng } from "../dist/core/png.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEMO_HTML_PATH = path.join(ROOT, "docs", "demo", "index.html");
const GENERATOR_SCRIPT = path.join(ROOT, "examples", "06-visual-html-demo", "generate.ts");
const DEMO_EXAMPLE_DIR = path.join(ROOT, "examples", "06-visual-html-demo");

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOENT") {
      throw err;
    }
  }
}

test("docs/demo/index.html exists, stays compact (< 250 KB), and matches deterministic generator output", () => {
  assert.equal(fs.existsSync(DEMO_HTML_PATH), true, "expected docs/demo/index.html to exist on disk");
  const stat = fs.statSync(DEMO_HTML_PATH);
  assert.ok(stat.size > 0, "docs/demo/index.html must not be empty");
  assert.ok(
    stat.size < 250 * 1024,
    `docs/demo/index.html must be < 250 KB, got ${stat.size} bytes`
  );

  const committedHtml = fs.readFileSync(DEMO_HTML_PATH, "utf8");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-demo-test-"));
  const beforeExampleFiles = fs.readdirSync(DEMO_EXAMPLE_DIR).sort();

  try {
    const out1 = path.join(tmpDir, "demo-1.html");
    const out2 = path.join(tmpDir, "demo-2.html");

    const run1 = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--out", out1], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60000
    });
    assert.equal(run1.status, 0, `generate.ts --out failed:\nstdout:\n${run1.stdout}\nstderr:\n${run1.stderr}`);

    const run2 = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--out", out2], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60000
    });
    assert.equal(run2.status, 0, `second generate.ts --out failed:\nstdout:\n${run2.stdout}\nstderr:\n${run2.stderr}`);

    const generated1 = fs.readFileSync(out1, "utf8");
    const generated2 = fs.readFileSync(out2, "utf8");

    assert.equal(generated1, generated2, "generator must be 100% deterministic byte-for-byte across runs");
    assert.equal(
      committedHtml.replace(/\r\n/g, "\n"),
      generated1.replace(/\r\n/g, "\n"),
      "committed docs/demo/index.html is stale; re-run: node examples/06-visual-html-demo/generate.ts"
    );

    const checkRun = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60000
    });
    assert.equal(checkRun.status, 0, `generate.ts --check failed:\nstdout:\n${checkRun.stdout}\nstderr:\n${checkRun.stderr}`);

    // Generator must never leave .vibecode/ or stray PNG files inside the repository
    assert.equal(fs.existsSync(path.join(DEMO_EXAMPLE_DIR, ".vibecode")), false);
    assert.deepEqual(fs.readdirSync(DEMO_EXAMPLE_DIR).sort(), beforeExampleFiles);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("docs/demo/index.html embeds real 480x300 visual comparison PNGs, interactive slider, convergence SVG, diff view, Holdout Vault Shield, and zero external assets", () => {
  const html = fs.readFileSync(DEMO_HTML_PATH, "utf8");

  // 1. Valid HTML5 doctype & zero external network assets
  assert.match(html, /^<!doctype html>/i, "must start with <!doctype html>");
  assert.equal(/<script\b[^>]*\bsrc=/i.test(html), false, "must not load external scripts");
  assert.equal(/<link\b[^>]*\bhref=["']https?:/i.test(html), false, "must not load external stylesheets");
  assert.equal(/@import\s+url\(/i.test(html), false, "must not use CSS @import url()");

  // 2. >= 3 embedded base64 PNGs (Reference, Candidate, Diff Heatmap) — decode each to verify real 480x300 PNGs
  const pngMatches = [...html.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g)];
  assert.ok(pngMatches.length >= 3, `expected >= 3 embedded PNG data URIs, got ${pngMatches.length}`);
  const uniqueBase64 = new Set(pngMatches.map((m) => m[1]));
  assert.ok(
    uniqueBase64.size >= 3,
    `expected >= 3 distinct PNG images (Reference, Candidate, Diff Heatmap), got ${uniqueBase64.size}`
  );
  for (const b64 of uniqueBase64) {
    const decoded = decodePng(Buffer.from(b64, "base64"));
    assert.equal(decoded.width, 480, "embedded demo PNG width must be 480");
    assert.equal(decoded.height, 300, "embedded demo PNG height must be 300");
  }

  // 3. Interactive Before/After comparison slider + Diff Heatmap toggle
  assert.match(html, /<input\b[^>]*\btype="range"/i, "must contain interactive range slider");
  assert.match(html, /data-diff-toggle[^>]*>Diff Heatmap</, "must contain Diff Heatmap toggle button");
  assert.match(html, /class="compare-img compare-diff-layer"/, "must include diff heatmap image layer");
  assert.match(
    html,
    /\.compare-diff-layer\[hidden\]\s*\{\s*display\s*:\s*none\s*;?\s*\}/,
    "must hide .compare-diff-layer when [hidden] attribute is set (overrides .compare-img display: block)"
  );

  // 4. Goldfish 4-iteration convergence SVG chart (38% -> 69% -> 89% -> 100%)
  assert.match(html, /<svg\b[^>]*class="convergence-svg"/i, "must contain SVG iteration convergence chart");
  assert.match(html, /#1<\/text>/);
  assert.match(html, /#2<\/text>/);
  assert.match(html, /#3<\/text>/);
  assert.match(html, /#4<\/text>/);
  assert.match(html, /38\.0%/);
  assert.match(html, /69\.0%/);
  assert.match(html, /89\.0%/);
  assert.match(html, /100\.0%/);

  // 5. Unified CLI line diff view + multi-domain badges (cli, web, api, image)
  assert.match(html, /class="diff-block"/, "must contain unified diff block");
  assert.match(html, /class="diff-line diff-del"/, "must contain removed diff lines");
  assert.match(html, /class="diff-line diff-add"/, "must contain added diff lines");
  for (const domain of ["cli", "web", "api", "image"]) {
    assert.match(
      html,
      new RegExp(`<span class="pill pill-subtle">${domain}</span>`),
      `must display multi-domain badge for ${domain}`
    );
  }

  // 6. Holdout Vault Shield (4 passing + 1 redacted = 5 holdouts) with zero secret/vault leaks
  assert.match(html, /Holdout Vault Shield/, "must include Holdout Vault Shield section/probes");
  assert.match(html, /Redacted Holdout Invariant/, "must render Redacted Holdout Invariant notice");
  assert.match(html, /data-filter="holdout">Holdout \(5\)/, "must show 5 holdout invariants in filter bar");
  assert.ok(html.includes("[REDACTED]"), "must show [REDACTED] for sensitive API headers");

  const forbiddenStrings = [
    "holdouts.json",
    ".vibecode-vault",
    "HOLDOUT_SECRET_CLI_CANARY",
    "HOLDOUT_EXPECTED_CLI_CANARY_98765",
    "HOLDOUT_CURSOR_SECRET_1122",
    "HOLDOUT_SECRET_ROUTE",
    "HOLDOUT_SECRET_PAYLOAD_4499",
    "HOLDOUT_EXPECTED_SECRET_BODY_4499",
    "HOLDOUT_ACTUAL_LEAK_4499",
    "NEVER_LEAK_HOLDOUT_CLI_DESC",
    "NEVER_LEAK_HOLDOUT_API_DESC",
    "NEVER_LEAK_HOLDOUT_WEB_DESC",
    "NEVER_LEAK_HOLDOUT_IMG_DESC",
    "NEVER_LEAK_HOLDOUT_EDGE_DESC",
    "demo_secret_token_do_not_leak",
    "sk_live_demo_secret_xyz",
    "vibecode-visual-demo-"
  ];
  for (const secret of forbiddenStrings) {
    assert.equal(html.includes(secret), false, `docs/demo/index.html must NOT leak: ${secret}`);
  }

  // 7. Inline metadata JSON and inline JS script parse cleanly
  const metaMatch = html.match(/<script id="vibecode-report-meta" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(metaMatch, "must include inline metadata script");
  const meta = JSON.parse(metaMatch[1]) as {
    target: string;
    gate: string;
    hardParity: number;
    holdout: number;
    timestamp: string;
  };
  assert.equal(meta.target, "pulseboard-fullstack");
  assert.equal(meta.hardParity, 1);
  assert.equal(meta.holdout, 5);
  assert.equal(meta.timestamp, "2026-12-04T12:00:00.000Z");

  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, "must include exactly one inline logic script");
  assert.doesNotThrow(() => new Function(scriptMatches[0][1]), "inline JS must be syntactically valid");
});
