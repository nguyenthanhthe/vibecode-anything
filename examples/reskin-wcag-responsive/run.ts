#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractLintReport } from "../../dist/core/lint.js";
import { encodePng } from "../../dist/core/png.js";
import type { ContractV02, ParityReport, RgbaImage } from "../../dist/core/types.js";
import { parseHexColor } from "../../dist/core/visual-semantic.js";
import type { DiagnosisReport } from "../../dist/diagnostics/diagnose.js";

interface CliRunResult<T = unknown> {
  status: number | null;
  stdout: string;
  stderr: string;
  json: T | null;
}

interface ResponsiveServerHandle {
  url: string;
  close(): Promise<void>;
}

const CLI_PATH = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const VAULT_CANARY = "vault-reskin-wcag-canary-7412";

const RESPONSIVE_VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1440, height: 900 }
] as const;

const CARD_WIDTH = 240;
const CARD_HEIGHT = 160;
const CARD_LAYOUT = {
  heading: { x: 24, y: 20, w: 192, h: 18 },
  body: { x: 24, y: 58, w: 168, h: 14 },
  cta: { x: 24, y: 102, w: 116, h: 34 }
} as const;

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) {
      return;
    }
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

function paintCardPng(colors: { bg: string; text: string; cta: string }): Buffer {
  const bg = parseHexColor(colors.bg);
  const text = parseHexColor(colors.text);
  const cta = parseHexColor(colors.cta);
  assert.ok(bg && text && cta, "expected valid card hex colors");

  const data = new Uint8Array(CARD_WIDTH * CARD_HEIGHT * 4);
  const fill = (
    x0: number,
    y0: number,
    w: number,
    h: number,
    rgb: { r: number; g: number; b: number }
  ): void => {
    const xs = Math.max(0, x0);
    const ys = Math.max(0, y0);
    const xe = Math.min(CARD_WIDTH, x0 + w);
    const ye = Math.min(CARD_HEIGHT, y0 + h);
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        const p = (y * CARD_WIDTH + x) * 4;
        data[p] = rgb.r;
        data[p + 1] = rgb.g;
        data[p + 2] = rgb.b;
        data[p + 3] = 255;
      }
    }
  };

  fill(0, 0, CARD_WIDTH, CARD_HEIGHT, bg);
  fill(CARD_LAYOUT.heading.x, CARD_LAYOUT.heading.y, CARD_LAYOUT.heading.w, CARD_LAYOUT.heading.h, text);
  fill(CARD_LAYOUT.body.x, CARD_LAYOUT.body.y, CARD_LAYOUT.body.w, CARD_LAYOUT.body.h, text);
  fill(CARD_LAYOUT.cta.x, CARD_LAYOUT.cta.y, CARD_LAYOUT.cta.w, CARD_LAYOUT.cta.h, cta);

  const img: RgbaImage = { width: CARD_WIDTH, height: CARD_HEIGHT, data };
  return encodePng(img);
}

async function startResponsiveDemoServer(): Promise<ResponsiveServerHandle> {
  const sockets = new Set<net.Socket>();

  const brokenMobileHtml = [
    "<!doctype html>",
    '<html lang="en"><head>',
    "<title>Broken Mobile Layout</title>",
    "</head><body>",
    "<header><h1>Pricing</h1></header>",
    '<main><div id="hero-banner" style="width: 1200px">Fixed-width 1200px hero overflows 390px mobile</div></main>',
    "</body></html>"
  ].join("");

  const responsiveHtml = [
    "<!doctype html>",
    '<html lang="en"><head>',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Responsive Layout</title>",
    "<style>",
    "* { box-sizing: border-box; }",
    "body { margin: 0; font-family: system-ui, sans-serif; }",
    ".shell { width: 100%; max-width: 1120px; margin: 0 auto; padding: 16px; }",
    "button { min-width: 48px; min-height: 44px; padding: 10px 16px; }",
    "</style>",
    "</head><body>",
    '<header class="shell"><h1>Pricing</h1></header>',
    '<main class="shell"><p>Adaptive layout passes mobile, tablet, and desktop breakpoints.</p><button id="cta">Continue</button></main>',
    "</body></html>"
  ].join("");

  const server = http.createServer((req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (method === "GET" && pathname === "/broken-mobile") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(brokenMobileHtml);
      return;
    }

    if (method === "GET" && pathname === "/responsive") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(responsiveHtml);
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "reskin-wcag-responsive" }));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  });

  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP AddressInfo from responsive demo HTTP server");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    async close(): Promise<void> {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function buildResponsiveContract(): ContractV02 {
  const viewports = RESPONSIVE_VIEWPORTS.map((v) => ({ ...v }));
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-12-04T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.4.0", adapter: "manual" },
    target: {
      name: "responsive-breakpoints-demo",
      domains: ["web"],
      sources: [{ id: "src-web-demo", kind: "web", ref: "local-responsive-demo", meta: {} }]
    },
    artifacts: { root: ".vibecode/artifacts", files: {} },
    thresholds: {
      hardBehavioralParity: 1.0,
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
    invariants: [
      {
        id: "inv-web-broken-mobile",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Multi-viewport responsive audit against /broken-mobile",
        tags: ["web", "responsive"],
        sourceId: "src-web-demo",
        input: { path: "/broken-mobile", timeoutMs: 5000 },
        expected: {
          status: 200,
          titleContains: "Broken Mobile Layout",
          landmarks: [{ tag: "main", required: true }],
          responsiveViewports: viewports
        },
        tolerance: {}
      },
      {
        id: "inv-web-responsive",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Multi-viewport responsive audit against /responsive",
        tags: ["web", "responsive"],
        sourceId: "src-web-demo",
        input: { path: "/responsive", timeoutMs: 5000 },
        expected: {
          status: 200,
          titleContains: "Responsive Layout",
          landmarks: [
            { tag: "header", required: true },
            { tag: "main", required: true }
          ],
          responsiveViewports: viewports
        },
        tolerance: {}
      }
    ]
  };
}

function buildMixedFunctionalContract(imageContract: ContractV02): ContractV02 {
  const viewports = RESPONSIVE_VIEWPORTS.map((v) => ({ ...v }));
  return {
    ...imageContract,
    target: {
      name: "mixed-visual-functional-demo",
      domains: ["image", "web", "api"],
      sources: [
        ...imageContract.target.sources,
        { id: "src-web-functional", kind: "web", ref: "local-responsive-demo", meta: {} }
      ]
    },
    invariants: [
      ...imageContract.invariants,
      {
        id: "inv-web-responsive",
        domain: "web",
        type: "web_route",
        severity: "hard",
        description: "Responsive route renders cleanly across breakpoints",
        tags: ["web", "functional"],
        sourceId: "src-web-functional",
        input: { path: "/responsive", timeoutMs: 5000 },
        expected: {
          status: 200,
          titleContains: "Responsive Layout",
          landmarks: [{ tag: "main", required: true }],
          responsiveViewports: viewports
        },
        tolerance: {}
      },
      {
        id: "inv-api-health",
        domain: "api",
        type: "http",
        severity: "hard",
        description: "Health endpoint returns service status JSON",
        tags: ["api", "functional"],
        sourceId: "src-web-functional",
        input: { method: "GET", path: "/api/health", timeoutMs: 5000 },
        expected: {
          status: 200,
          jsonSubset: { ok: true, service: "reskin-wcag-responsive" }
        },
        tolerance: {}
      }
    ]
  };
}

// Must use async spawn (never spawnSync) because the ephemeral HTTP server runs in this process.
function runVibecode<T = unknown>(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<CliRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out for: ${args.join(" ")}`));
    }, 60000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json: T | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as T) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function assertNoVaultLeaks(entries: Array<{ label: string; content: string }>): void {
  const forbidden = [VAULT_CANARY, ".vibecode-vault", "holdouts.json"] as const;
  for (const entry of entries) {
    for (const needle of forbidden) {
      assert.equal(
        entry.content.includes(needle),
        false,
        `${entry.label} must never contain "${needle}"`
      );
    }
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-reskin-wcag-responsive-"));
const fixturesDir = path.join(tempRoot, "fixtures");
const imageWorkDir = path.join(tempRoot, "image-workspace");
const webWorkDir = path.join(tempRoot, "web-workspace");
const mixedWorkDir = path.join(tempRoot, "mixed-workspace");
const vaultDir = path.join(tempRoot, VAULT_CANARY);

fs.mkdirSync(fixturesDir, { recursive: true });
fs.mkdirSync(imageWorkDir, { recursive: true });
fs.mkdirSync(path.join(webWorkDir, ".vibecode"), { recursive: true });
fs.mkdirSync(path.join(mixedWorkDir, ".vibecode"), { recursive: true });
fs.mkdirSync(vaultDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  VIBECODE_VAULT_DIR: vaultDir
};

try {
  // Generate 3 real PNG fixtures via encodePng
  const refLightPath = path.join(fixturesDir, "ref-light.png");
  const candDarkAccessiblePath = path.join(fixturesDir, "cand-dark-accessible.png");
  const candDarkBadContrastPath = path.join(fixturesDir, "cand-dark-bad-contrast.png");

  fs.writeFileSync(
    refLightPath,
    paintCardPng({ bg: "#ffffff", text: "#111827", cta: "#2563eb" })
  );
  fs.writeFileSync(
    candDarkAccessiblePath,
    paintCardPng({ bg: "#0f172a", text: "#f8fafc", cta: "#22c55e" })
  );
  fs.writeFileSync(
    candDarkBadContrastPath,
    paintCardPng({ bg: "#1e293b", text: "#334155", cta: "#22c55e" })
  );

  const server = await startResponsiveDemoServer();

  try {
    // 1. Ingest ref-light.png (domain: image) -> verify cand-dark-accessible.png with --mode exact --strict -> fails (exit 1)
    const ingestRes = await runVibecode<{ ok: boolean; domain: string; invariants: number }>(
      ["ingest", "--domain", "image", "--source", refLightPath, "--name", "ui-card", "--force"],
      imageWorkDir,
      env
    );
    assert.equal(
      ingestRes.status,
      0,
      `image ingest failed:\n${ingestRes.stdout}\n${ingestRes.stderr}`
    );
    assert.ok(ingestRes.json && ingestRes.json.ok === true);
    assert.equal(ingestRes.json.domain, "image");
    assert.equal(ingestRes.json.invariants, 3);

    const exactRes = await runVibecode<ParityReport>(
      ["verify", "--target", candDarkAccessiblePath, "--mode", "exact", "--strict"],
      imageWorkDir,
      env
    );
    assert.equal(
      exactRes.status,
      1,
      `expected --mode exact --strict to fail on dark reskin, got ${exactRes.status}\n${exactRes.stdout}\n${exactRes.stderr}`
    );
    assert.ok(exactRes.json, "expected JSON ParityReport from exact verify");
    assert.equal(exactRes.json.gate.passed, false);
    assert.equal(exactRes.json.gate.status, "fail");
    const exactLayout = exactRes.json.results.find((r) => r.id === "inv-img-layout");
    const exactPerceptual = exactRes.json.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(exactLayout, "expected inv-img-layout result in exact mode");
    assert.equal(
      typeof exactLayout.metrics?.paletteSimilarity,
      "number",
      "exact mode must compute paletteSimilarity on inv-img-layout"
    );
    assert.ok(exactPerceptual && exactPerceptual.status === "fail", "expected exact inv-img-perceptual pixel diff failure");
    assert.ok(
      exactPerceptual.failures?.some((f) => /ssim|diffRatio/i.test(f)),
      `expected ssim/diffRatio failure, got ${JSON.stringify(exactPerceptual.failures)}`
    );
    console.log(
      `1. ingest ref-light.png + verify dark reskin (--mode exact --strict) -> exit 1 (gate=fail, softFailed=${exactRes.json.soft.failed}, ssim=${(exactPerceptual.metrics?.ssim as number).toFixed(3)}, diffRatio=${(exactPerceptual.metrics?.diffRatio as number).toFixed(2)})`
    );

    // 2. Verify cand-dark-accessible.png with --mode reskin --strict -> PASSES (exit 0, layout + WCAG 2.1 AA contrast pass!)
    const reskinPass = await runVibecode<ParityReport>(
      ["verify", "--target", candDarkAccessiblePath, "--mode", "reskin", "--strict"],
      imageWorkDir,
      env
    );
    assert.equal(
      reskinPass.status,
      0,
      `expected --mode reskin --strict to pass accessible dark reskin, got ${reskinPass.status}\n${reskinPass.stdout}\n${reskinPass.stderr}`
    );
    assert.ok(reskinPass.json, "expected JSON ParityReport from reskin pass");
    assert.equal(reskinPass.json.gate.passed, true);
    assert.equal(reskinPass.json.gate.status, "pass");
    const reskinLayout = reskinPass.json.results.find((r) => r.id === "inv-img-layout");
    const reskinPerc = reskinPass.json.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(reskinLayout && reskinLayout.status === "pass");
    assert.equal(reskinLayout.metrics?.paletteSimilarity, undefined, "reskin mode must relax palette identity");
    assert.equal(typeof reskinLayout.metrics?.regionIoU, "number");
    assert.ok((reskinLayout.metrics?.regionIoU as number) >= 0.75);
    assert.ok(reskinPerc && reskinPerc.status === "pass");
    assert.equal(reskinPerc.metrics?.ssim, undefined, "reskin mode must skip raw SSIM identity check");
    const passWcag = reskinPerc.metrics?.wcagAudit as {
      passed: boolean;
      level: string;
      worstContrastRatio: number;
      violationsCount: number;
      designTokens: { theme: string; background: string; foreground: string; accent: string | null };
    };
    assert.ok(passWcag && passWcag.passed === true);
    assert.equal(passWcag.level, "AA");
    assert.equal(passWcag.violationsCount, 0);
    assert.ok(passWcag.worstContrastRatio >= 4.5, `expected worstContrastRatio >= 4.5, got ${passWcag.worstContrastRatio}`);
    assert.equal(passWcag.designTokens.theme, "dark");
    console.log(
      `2. verify dark reskin (--mode reskin --strict) -> exit 0 (gate=pass, theme=${passWcag.designTokens.theme}, regionIoU=${(reskinLayout.metrics?.regionIoU as number).toFixed(2)}, wcagAA=${passWcag.worstContrastRatio.toFixed(2)}:1)`
    );

    // 3. Verify cand-dark-bad-contrast.png with --mode reskin --strict -> FAILS (exit 1) + diagnose --brief classifies COLOR_CONTRAST_FAIL
    const reskinBad = await runVibecode<ParityReport>(
      ["verify", "--target", candDarkBadContrastPath, "--mode", "reskin", "--strict"],
      imageWorkDir,
      env
    );
    assert.equal(
      reskinBad.status,
      1,
      `expected --mode reskin --strict to fail low-contrast dark reskin, got ${reskinBad.status}\n${reskinBad.stdout}\n${reskinBad.stderr}`
    );
    assert.ok(reskinBad.json, "expected JSON ParityReport from bad-contrast reskin");
    assert.equal(reskinBad.json.gate.passed, false);
    const badPerc = reskinBad.json.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(badPerc && badPerc.status === "fail");
    assert.ok(
      badPerc.failures?.some((f) => /WCAG\s+AA\s+contrast/i.test(f)),
      `expected WCAG AA contrast failure, got ${JSON.stringify(badPerc.failures)}`
    );
    const badWcag = badPerc.metrics?.wcagAudit as {
      passed: boolean;
      worstContrastRatio: number;
      violationsCount: number;
    };
    assert.ok(badWcag && badWcag.passed === false);
    assert.ok(badWcag.violationsCount >= 1);
    assert.ok(badWcag.worstContrastRatio < 4.5, `expected worstContrastRatio < 4.5, got ${badWcag.worstContrastRatio}`);
    assert.ok(
      Array.isArray(badPerc.diff?.wcagViolations) && (badPerc.diff?.wcagViolations as unknown[]).length >= 1,
      "expected diff.wcagViolations entries"
    );

    const diagBriefRes = await runVibecode(["diagnose", "--brief"], imageWorkDir, env);
    assert.equal(
      diagBriefRes.status,
      1,
      `expected diagnose --brief exit 1, got ${diagBriefRes.status}\n${diagBriefRes.stdout}\n${diagBriefRes.stderr}`
    );
    assert.match(diagBriefRes.stdout, /COLOR_CONTRAST_FAIL/);

    const diagJsonRes = await runVibecode<DiagnosisReport & { command?: string }>(["diagnose"], imageWorkDir, env);
    assert.equal(diagJsonRes.status, 1);
    assert.ok(diagJsonRes.json && diagJsonRes.json.ok === false);
    assert.ok(
      (diagJsonRes.json.categoryCounts.COLOR_CONTRAST_FAIL ?? 0) >= 1,
      `expected COLOR_CONTRAST_FAIL count >= 1, got ${JSON.stringify(diagJsonRes.json.categoryCounts)}`
    );
    assert.equal(
      diagJsonRes.json.items.every((item) => item.category === "COLOR_CONTRAST_FAIL"),
      true,
      `expected all bad-contrast items to classify as COLOR_CONTRAST_FAIL, got ${JSON.stringify(diagJsonRes.json.items.map((i) => i.category))}`
    );
    console.log(
      `3. verify bad-contrast reskin (--mode reskin --strict) + diagnose --brief -> exit 1 (category=COLOR_CONTRAST_FAIL, worstContrast=${badWcag.worstContrastRatio.toFixed(2)}:1, violations=${badWcag.violationsCount})`
    );

    // 4. Verify web_route with responsiveViewports (mobile/tablet/desktop) against /broken-mobile -> FAILS (exit 1), then /responsive -> PASSES (exit 0)
    fs.writeFileSync(
      path.join(webWorkDir, ".vibecode", "contract.json"),
      JSON.stringify(buildResponsiveContract(), null, 2) + "\n",
      "utf8"
    );

    const webLint = await runVibecode<ContractLintReport>(["lint", "--strict"], webWorkDir, env);
    assert.equal(webLint.status, 0, `responsive contract lint --strict failed:\n${webLint.stdout}\n${webLint.stderr}`);

    const brokenMobileRes = await runVibecode<ParityReport>(
      ["verify", "--target", server.url, "--invariant", "inv-web-broken-mobile", "--strict"],
      webWorkDir,
      env
    );
    assert.equal(
      brokenMobileRes.status,
      1,
      `expected /broken-mobile verify exit 1, got ${brokenMobileRes.status}\n${brokenMobileRes.stdout}\n${brokenMobileRes.stderr}`
    );
    assert.ok(brokenMobileRes.json && brokenMobileRes.json.gate.passed === false);
    const brokenMobileInv = brokenMobileRes.json.results.find((r) => r.id === "inv-web-broken-mobile");
    assert.ok(brokenMobileInv && brokenMobileInv.status === "fail");
    assert.ok(
      brokenMobileInv.failures?.some((f) => /responsive \[mobile\] HORIZONTAL_OVERFLOW:/i.test(f)),
      `expected mobile HORIZONTAL_OVERFLOW failure, got ${JSON.stringify(brokenMobileInv.failures)}`
    );
    assert.ok(
      brokenMobileInv.failures?.some((f) => /responsive \[mobile\] MISSING_VIEWPORT_META:/i.test(f)),
      `expected mobile MISSING_VIEWPORT_META failure, got ${JSON.stringify(brokenMobileInv.failures)}`
    );
    const brokenRespMetrics = brokenMobileInv.metrics?.responsive as {
      passed: boolean;
      viewportsChecked: number;
      failedViewports: string[];
    };
    assert.ok(brokenRespMetrics && brokenRespMetrics.passed === false);
    assert.equal(brokenRespMetrics.viewportsChecked, 3);
    assert.ok(brokenRespMetrics.failedViewports.includes("mobile"));
    assert.equal(brokenRespMetrics.failedViewports.includes("desktop"), false, "1200px layout should pass 1440px desktop");

    const responsivePassRes = await runVibecode<ParityReport>(
      ["verify", "--target", server.url, "--invariant", "inv-web-responsive", "--strict"],
      webWorkDir,
      env
    );
    assert.equal(
      responsivePassRes.status,
      0,
      `expected /responsive verify exit 0, got ${responsivePassRes.status}\n${responsivePassRes.stdout}\n${responsivePassRes.stderr}`
    );
    assert.ok(responsivePassRes.json && responsivePassRes.json.gate.passed === true);
    const passRespInv = responsivePassRes.json.results.find((r) => r.id === "inv-web-responsive");
    assert.ok(passRespInv && passRespInv.status === "pass");
    const passRespMetrics = passRespInv.metrics?.responsive as {
      passed: boolean;
      viewportsChecked: number;
      failedViewports: string[];
      totalErrors: number;
    };
    assert.ok(passRespMetrics && passRespMetrics.passed === true);
    assert.equal(passRespMetrics.viewportsChecked, 3);
    assert.deepEqual(passRespMetrics.failedViewports, []);
    assert.equal(passRespMetrics.totalErrors, 0);
    console.log(
      `4. web_route responsiveViewports (mobile/tablet/desktop) -> /broken-mobile exit 1 (failed=${brokenRespMetrics.failedViewports.join(",")}, HORIZONTAL_OVERFLOW+MISSING_VIEWPORT_META), /responsive exit 0 (viewports=${passRespMetrics.viewportsChecked}/3)`
    );

    // 5. Verify --mode functional skips visual image invariants while running behavioral invariants cleanly
    const ingestedImageContract = JSON.parse(
      fs.readFileSync(path.join(imageWorkDir, ".vibecode", "contract.json"), "utf8")
    ) as ContractV02;
    fs.writeFileSync(
      path.join(mixedWorkDir, ".vibecode", "contract.json"),
      JSON.stringify(buildMixedFunctionalContract(ingestedImageContract), null, 2) + "\n",
      "utf8"
    );

    const functionalRes = await runVibecode<ParityReport>(
      ["verify", "--target", server.url, "--mode", "functional", "--strict"],
      mixedWorkDir,
      env
    );
    assert.equal(
      functionalRes.status,
      0,
      `expected --mode functional --strict exit 0, got ${functionalRes.status}\n${functionalRes.stdout}\n${functionalRes.stderr}`
    );
    assert.ok(functionalRes.json && functionalRes.json.gate.passed === true);
    assert.equal(functionalRes.json.gate.status, "pass");
    const visualResults = functionalRes.json.results.filter(
      (r) => r.type === "image_layout" || r.type === "image_perceptual"
    );
    const behavioralResults = functionalRes.json.results.filter(
      (r) => r.type === "web_route" || r.type === "http"
    );
    assert.equal(visualResults.length, 3);
    assert.equal(
      visualResults.every(
        (r) =>
          r.status === "skipped" &&
          r.reason === "Skipped in functional verification mode" &&
          r.diagnostic === undefined
      ),
      true,
      `expected all visual invariants cleanly skipped, got ${JSON.stringify(visualResults)}`
    );
    assert.equal(behavioralResults.length, 2);
    assert.equal(
      behavioralResults.every((r) => r.status === "pass"),
      true,
      `expected all behavioral invariants to pass, got ${JSON.stringify(behavioralResults)}`
    );
    console.log(
      `5. verify mixed contract (--mode functional --strict) -> exit 0 (gate=pass, visualSkipped=${visualResults.length}, behavioralPassed=${behavioralResults.length}/${behavioralResults.length})`
    );

    assertNoVaultLeaks([
      { label: "ingest stdout", content: ingestRes.stdout },
      { label: "exact stdout", content: exactRes.stdout },
      { label: "reskin pass stdout", content: reskinPass.stdout },
      { label: "reskin bad stdout", content: reskinBad.stdout },
      { label: "diagnose brief stdout", content: diagBriefRes.stdout },
      { label: "broken mobile stdout", content: brokenMobileRes.stdout },
      { label: "responsive pass stdout", content: responsivePassRes.stdout },
      { label: "functional stdout", content: functionalRes.stdout }
    ]);
  } finally {
    await server.close();
  }
} finally {
  removeDirSafe(tempRoot);
}
