#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildHtmlReport,
  makeDefaultContract,
  redactHoldoutResult,
  saveArtifact,
  scoreReport
} from "../../dist/index.js";
import type {
  ContractSlice,
  ContractV02,
  Invariant,
  InvariantResult,
  RgbaImage,
  RunHistoryEntry
} from "../../dist/index.js";
import { diffLines } from "../../dist/core/diff.js";
import { encodePng } from "../../dist/core/png.js";
import {
  comparePalettes,
  compareRegionsIoU,
  computeDHash,
  computePixelDiff,
  computeSSIM,
  extractLayoutRegions,
  extractPalette,
  hammingDistanceHex,
  writeDiffPng
} from "../../dist/core/visual.js";

type Rgb = readonly [number, number, number] | readonly [number, number, number, number];

const IMG_WIDTH = 480;
const IMG_HEIGHT = 300;
const FIXED_TIMESTAMP = "2026-12-04T12:00:00.000Z";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_OUT_PATH = path.join(REPO_ROOT, "docs", "demo", "index.html");

interface Canvas2D {
  fillRect(x: number, y: number, w: number, h: number, color: Rgb): void;
  fillGradientRect(x: number, y: number, w: number, h: number, top: Rgb, bottom: Rgb): void;
  fillRoundedRect(x: number, y: number, w: number, h: number, radius: number, color: Rgb): void;
  strokeRect(x: number, y: number, w: number, h: number, thickness: number, color: Rgb): void;
  fillCircle(cx: number, cy: number, radius: number, color: Rgb): void;
  toImage(): RgbaImage;
}

function createCanvas(width: number, height: number, bg: Rgb): Canvas2D {
  const data = new Uint8Array(width * height * 4);

  const setPixel = (x: number, y: number, r: number, g: number, b: number, a: number): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = (y * width + x) * 4;
    if (a >= 255) {
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
      return;
    }
    const alpha = a / 255;
    const inv = 1 - alpha;
    data[idx] = Math.round(r * alpha + data[idx] * inv);
    data[idx + 1] = Math.round(g * alpha + data[idx + 1] * inv);
    data[idx + 2] = Math.round(b * alpha + data[idx + 2] * inv);
    data[idx + 3] = 255;
  };

  const fillRect = (x0: number, y0: number, w: number, h: number, color: Rgb): void => {
    const r = color[0];
    const g = color[1];
    const b = color[2];
    const a = color[3] ?? 255;
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(width, Math.floor(x0 + w));
    const ye = Math.min(height, Math.floor(y0 + h));
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        setPixel(x, y, r, g, b, a);
      }
    }
  };

  const fillGradientRect = (x0: number, y0: number, w: number, h: number, top: Rgb, bottom: Rgb): void => {
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(width, Math.floor(x0 + w));
    const ye = Math.min(height, Math.floor(y0 + h));
    const span = Math.max(1, ye - ys - 1);
    for (let y = ys; y < ye; y++) {
      const t = (y - ys) / span;
      const r = Math.round(top[0] + (bottom[0] - top[0]) * t);
      const g = Math.round(top[1] + (bottom[1] - top[1]) * t);
      const b = Math.round(top[2] + (bottom[2] - top[2]) * t);
      for (let x = xs; x < xe; x++) {
        setPixel(x, y, r, g, b, 255);
      }
    }
  };

  const fillRoundedRect = (x0: number, y0: number, w: number, h: number, radius: number, color: Rgb): void => {
    const r = Math.max(0, Math.min(radius, Math.floor(Math.min(w, h) / 2)));
    if (r === 0) {
      fillRect(x0, y0, w, h, color);
      return;
    }
    const cr = color[0];
    const cg = color[1];
    const cb = color[2];
    const ca = color[3] ?? 255;
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(width, Math.floor(x0 + w));
    const ye = Math.min(height, Math.floor(y0 + h));
    const rSq = r * r;
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        const lx = x - x0;
        const ly = y - y0;
        let dx = 0;
        let dy = 0;
        if (lx < r) dx = r - lx - 0.5;
        else if (lx >= w - r) dx = lx - (w - r) + 0.5;
        if (ly < r) dy = r - ly - 0.5;
        else if (ly >= h - r) dy = ly - (h - r) + 0.5;
        if (dx * dx + dy * dy <= rSq) {
          setPixel(x, y, cr, cg, cb, ca);
        }
      }
    }
  };

  const strokeRect = (x0: number, y0: number, w: number, h: number, thickness: number, color: Rgb): void => {
    const t = Math.max(1, Math.floor(thickness));
    fillRect(x0, y0, w, t, color);
    fillRect(x0, y0 + h - t, w, t, color);
    fillRect(x0, y0, t, h, color);
    fillRect(x0 + w - t, y0, t, h, color);
  };

  const fillCircle = (cx: number, cy: number, radius: number, color: Rgb): void => {
    const rSq = radius * radius;
    const xs = Math.max(0, Math.floor(cx - radius));
    const ys = Math.max(0, Math.floor(cy - radius));
    const xe = Math.min(width, Math.ceil(cx + radius));
    const ye = Math.min(height, Math.ceil(cy + radius));
    const cr = color[0];
    const cg = color[1];
    const cb = color[2];
    const ca = color[3] ?? 255;
    for (let y = ys; y <= ye; y++) {
      for (let x = xs; x <= xe; x++) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= rSq) {
          setPixel(x, y, cr, cg, cb, ca);
        }
      }
    }
  };

  fillRect(0, 0, width, height, bg);
  return {
    fillRect,
    fillGradientRect,
    fillRoundedRect,
    strokeRect,
    fillCircle,
    toImage: (): RgbaImage => ({ width, height, data })
  };
}

function paintDashboard(variant: "reference" | "candidate"): RgbaImage {
  const isCandidate = variant === "candidate";
  const c = createCanvas(IMG_WIDTH, IMG_HEIGHT, [248, 250, 252]);

  // Top navigation bar
  c.fillGradientRect(0, 0, IMG_WIDTH, 40, [15, 23, 42], [23, 33, 58]);
  c.fillCircle(24, 20, 9, [56, 189, 248]);
  c.fillCircle(24, 20, 4, [15, 23, 42]);
  c.fillRoundedRect(40, 15, 84, 10, 4, [241, 245, 249]);
  c.fillRoundedRect(236, 17, 42, 6, 3, [148, 163, 184]);
  c.fillRoundedRect(290, 17, 42, 6, 3, [148, 163, 184]);
  c.fillRoundedRect(344, 17, 42, 6, 3, [148, 163, 184]);
  c.fillRoundedRect(410, 12, 50, 16, 8, [22, 163, 74]);
  c.fillRoundedRect(422, 18, 26, 4, 2, [240, 253, 244]);

  // Hero summary strip
  c.fillRoundedRect(20, 50, 440, 56, 8, [226, 232, 240]);
  c.fillRoundedRect(21, 51, 438, 54, 7, [255, 255, 255]);
  c.fillRoundedRect(34, 62, 154, 11, 4, [15, 23, 42]);
  c.fillRoundedRect(34, 79, 204, 6, 3, [100, 116, 139]);
  c.fillRoundedRect(34, 90, 112, 5, 2, [148, 163, 184]);

  // Hero primary CTA button (candidate intentionally drifts in color & x-position)
  const heroBtnX = isCandidate ? 324 : 344;
  const heroBtnColor: Rgb = isCandidate ? [245, 158, 11] : [37, 99, 235];
  c.fillRoundedRect(heroBtnX, 64, 102, 28, 6, heroBtnColor);
  c.fillRoundedRect(heroBtnX + 20, 75, 62, 6, 3, [255, 255, 255]);

  // Card 1: Starter (identical between reference & candidate)
  const drawFeatureCard = (
    x: number,
    y: number,
    accent: Rgb,
    barFillWidth: number,
    barColor: Rgb,
    omitThirdBullet = false
  ): void => {
    const w = 138;
    const h = 148;
    c.fillRoundedRect(x, y, w, h, 8, [203, 213, 225]);
    c.fillRoundedRect(x + 1, y + 1, w - 2, h - 2, 7, [255, 255, 255]);
    c.fillRect(x + 1, y + 1, w - 2, 6, accent);
    c.fillRoundedRect(x + 14, y + 18, 58, 9, 3, [15, 23, 42]);
    c.fillRoundedRect(x + 14, y + 34, 82, 14, 4, [51, 65, 85]);
    c.fillRoundedRect(x + 14, y + 56, 110, 6, 3, [226, 232, 240]);
    c.fillRoundedRect(x + 14, y + 56, barFillWidth, 6, 3, barColor);
    for (let row = 0; row < 3; row++) {
      const ry = y + 72 + row * 15;
      if (!(omitThirdBullet && row === 2)) {
        c.fillCircle(x + 18, ry + 3, 4, accent);
      }
      c.fillRoundedRect(x + 28, ry, 86 - row * 10, 6, 3, [148, 163, 184]);
    }
    c.fillRoundedRect(x + 14, y + h - 28, w - 28, 18, 5, accent);
    c.fillRoundedRect(x + 42, y + h - 21, 54, 4, 2, [255, 255, 255]);
  };

  drawFeatureCard(20, 118, [37, 99, 235], 68, [56, 189, 248]);

  // Card 2: Pro Featured (candidate has missing POPULAR badge, chart bar drift, & wrong CTA hue)
  {
    const x = 171;
    const y = 118;
    const w = 138;
    const h = 148;
    const borderCol: Rgb = isCandidate ? [203, 213, 225] : [79, 70, 229];
    c.fillRoundedRect(x, y, w, h, 8, borderCol);
    c.fillRoundedRect(x + 2, y + 2, w - 4, h - 4, 6, [255, 255, 255]);
    c.fillRect(x + 2, y + 2, w - 4, 6, [79, 70, 229]);
    c.fillRect(x + 2, y + 8, w - 4, 44, [238, 242, 255]);

    c.fillRoundedRect(x + 14, y + 18, 44, 9, 3, [30, 27, 75]);
    if (!isCandidate) {
      c.fillRoundedRect(x + 82, y + 15, 44, 14, 7, [79, 70, 229]);
      c.fillRoundedRect(x + 90, y + 20, 28, 4, 2, [238, 242, 255]);
    }
    c.fillRoundedRect(x + 14, y + 33, 92, 13, 4, [49, 46, 129]);

    // Mini telemetry bar chart
    const barHeights = isCandidate ? [18, 26, 20, 24, 30] : [18, 26, 36, 44, 52];
    const barColors: Rgb[] = isCandidate
      ? [
          [129, 140, 248],
          [99, 102, 241],
          [244, 63, 94],
          [244, 63, 94],
          [56, 189, 248]
        ]
      : [
          [129, 140, 248],
          [99, 102, 241],
          [79, 70, 229],
          [67, 56, 202],
          [56, 189, 248]
        ];
    const chartBottom = y + 112;
    for (let i = 0; i < barHeights.length; i++) {
      const bh = barHeights[i];
      const bx = x + 16 + i * 22;
      c.fillRoundedRect(bx, chartBottom - bh, 15, bh, 3, barColors[i]);
    }

    const proBtnColor: Rgb = isCandidate ? [225, 29, 72] : [79, 70, 229];
    c.fillRoundedRect(x + 14, y + h - 28, w - 28, 18, 5, proBtnColor);
    c.fillRoundedRect(x + 40, y + h - 21, 58, 4, 2, [255, 255, 255]);
  }

  // Card 3: Enterprise (candidate shifts 6px down & drops 3rd bullet icon)
  drawFeatureCard(322, isCandidate ? 124 : 118, [13, 148, 136], 96, [20, 184, 166], isCandidate);

  // Footer strip
  c.fillRect(0, IMG_HEIGHT - 22, IMG_WIDTH, 22, [226, 232, 240]);
  c.fillCircle(24, IMG_HEIGHT - 11, 4, isCandidate ? [245, 158, 11] : [34, 197, 94]);
  c.fillRoundedRect(36, IMG_HEIGHT - 14, 142, 6, 3, [100, 116, 139]);
  c.fillRoundedRect(402, IMG_HEIGHT - 16, 58, 10, 5, [203, 213, 225]);

  return c.toImage();
}

function makeInvariant(
  id: string,
  domain: Invariant["domain"],
  type: Invariant["type"],
  severity: Invariant["severity"],
  partial: Partial<Invariant> = {}
): Invariant {
  return {
    id,
    domain,
    type,
    severity,
    description: partial.description ?? id,
    tags: partial.tags ?? [],
    sourceId: partial.sourceId ?? `src-${domain}`,
    input: partial.input ?? {},
    expected: partial.expected ?? {},
    tolerance: partial.tolerance ?? {},
    ...(partial.holdout !== undefined ? { holdout: partial.holdout } : {}),
    ...(partial.holdoutHint !== undefined ? { holdoutHint: partial.holdoutHint } : {})
  };
}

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function generateDemoHtml(): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-visual-demo-"));

  try {
    // 1. Render real 480x300 RGBA buffers & encode to PNGs inside isolated tmpdir
    const refImg = paintDashboard("reference");
    const candImg = paintDashboard("candidate");
    const refPngBuf = encodePng(refImg);
    const candPngBuf = encodePng(candImg);

    const refRel = saveArtifact(refPngBuf, "images/dashboard-reference.png", tmpDir);
    const candRel = ".vibecode/cache/captures/dashboard-candidate.png";
    const diffRel = ".vibecode/cache/diffs/dashboard-diff.png";
    const candAbs = path.join(tmpDir, candRel);
    const diffAbs = path.join(tmpDir, diffRel);
    fs.mkdirSync(path.dirname(candAbs), { recursive: true });
    fs.mkdirSync(path.dirname(diffAbs), { recursive: true });
    fs.writeFileSync(candAbs, candPngBuf);

    // 2. Compute real visual parity metrics & real diff heatmap PNG via vibecode-anything visual core
    const ssimRes = computeSSIM(refImg, candImg);
    const pixelDiff = computePixelDiff(refImg, candImg, { colorDelta: 0.1 });
    const refHash = computeDHash(refImg);
    const candHash = computeDHash(candImg);
    const hammingDistance = hammingDistanceHex(refHash, candHash);
    const refPalette = extractPalette(refImg, 6);
    const candPalette = extractPalette(candImg, 6);
    const paletteSimilarity = comparePalettes(refPalette, candPalette);
    const refRegions = extractLayoutRegions(refImg, { maxDepth: 3 });
    const candRegions = extractLayoutRegions(candImg, { maxDepth: 3 });
    const regionCmp = compareRegionsIoU(refRegions, candRegions);

    writeDiffPng(pixelDiff.diffMask, diffAbs);

    const perceptualScore = Math.max(
      0,
      Math.min(1, ssimRes.ssim * 0.7 + (1 - pixelDiff.diffRatio) * 0.3)
    );
    const layoutSoftScore = Math.min(paletteSimilarity, regionCmp.meanIoU);

    // 3. Build real unified CLI line diff via core diffLines()
    const expectedCliTable = [
      "PLAN        USERS   MRR         STATUS",
      "starter     142     $4,260.00   active",
      "pro         89      $8,811.00   active",
      "enterprise  14      $6,986.00   active",
      "TOTAL       245     $20,057.00  ok"
    ].join("\n");

    const actualCliTable = [
      "PLAN        USERS   MRR         STATUS",
      "starter     142     $4,260.00   active",
      "pro         89      $8,811.0    active",
      "enterprise  14      $6,986.00   active",
      "TOTAL       245     $20,057.0   ok"
    ].join("\n");

    const cliTableDiff = diffLines(expectedCliTable, actualCliTable, { context: 2, maxLines: 40 });

    // 4. Construct multi-domain contract (cli, web, api, image) + Holdout Vault Shield (4 passing + 1 redacted)
    const invCliHelp = makeInvariant("inv-cli-help", "cli", "command", "hard", {
      description: "CLI --help flag prints usage and subcommands with exit code 0",
      tags: ["cli", "core"],
      input: { args: ["--help"] },
      expected: { exitCode: 0, stdoutContains: ["Usage: pulseboard", "billing", "verify"] }
    });

    const invCliTableFormat = makeInvariant("inv-cli-table-format", "cli", "command", "soft", {
      description: "CLI billing summary table preserves two-decimal currency alignment",
      tags: ["cli", "formatting"],
      input: { args: ["billing", "summary", "--format", "table"] },
      expected: { exitCode: 0, goldenStdout: expectedCliTable }
    });

    const invApiMetrics = makeInvariant("inv-api-metrics-schema", "api", "http", "hard", {
      description: "GET /v1/metrics?range=7d returns 200 with valid telemetry JSON schema",
      tags: ["api", "schema"],
      input: {
        method: "GET",
        path: "/v1/metrics",
        query: { range: "7d" },
        headers: {
          Authorization: "Bearer demo_secret_token_do_not_leak",
          "X-API-Key": "sk_live_demo_secret_xyz",
          Accept: "application/json"
        }
      },
      expected: { status: 200 }
    });

    const invApiNotFound = makeInvariant("inv-api-invoice-404", "api", "http", "hard", {
      description: "GET /v1/invoices/missing-999 returns 404 structured error envelope",
      tags: ["api", "errors"],
      input: { method: "GET", path: "/v1/invoices/missing-999" },
      expected: { status: 404 }
    });

    const invWebDashboard = makeInvariant("inv-web-dashboard-route", "web", "web_route", "hard", {
      description: "GET /dashboard renders main landmarks, title, and zero console errors",
      tags: ["web", "route"],
      input: { path: "/dashboard", viewport: { width: 1280, height: 720 } },
      expected: { titleContains: "PulseBoard", noConsoleErrors: true, noUncaughtExceptions: true }
    });

    const invImgDimensions = makeInvariant("inv-img-viewport-dimensions", "image", "image_layout", "hard", {
      description: "Dashboard capture matches exact 480x300 viewport and non-blank invariant",
      tags: ["image", "dimensions"],
      input: { referenceArtifact: "ref-dashboard" },
      expected: { dimensions: { width: IMG_WIDTH, height: IMG_HEIGHT }, nonBlank: true }
    });

    const invImgPaletteLayout = makeInvariant("inv-img-palette-layout", "image", "image_layout", "soft", {
      description: "Dashboard color palette and structural layout regions match reference",
      tags: ["image", "layout"],
      input: { referenceArtifact: "ref-dashboard" },
      expected: { palette: refPalette, regions: refRegions },
      tolerance: { minPaletteSimilarity: 0.85, minLayoutIoU: 0.75 }
    });

    const invImgPerceptual = makeInvariant("inv-img-dashboard-perceptual", "image", "image_perceptual", "soft", {
      description: "Dashboard hero CTA, Pro chart bars, and card alignment perceptual fidelity",
      tags: ["image", "visual", "perceptual"],
      input: { referenceArtifact: "ref-dashboard" },
      tolerance: { minSSIM: 0.96, maxPixelDiffRatio: 0.02, colorDelta: 0.1 }
    });

    // Holdout Vault Shield: 4 passing holdout probes + 1 redacted failing holdout probe
    const invHoldoutCli = makeInvariant("inv-holdout-cli-escaping", "cli", "command", "hard", {
      holdout: true,
      holdoutHint: "Holdout Vault Shield: CLI UTF-8 quoting & escape boundary probe",
      description: "NEVER_LEAK_HOLDOUT_CLI_DESC",
      input: { args: ["--secret-holdout-arg=HOLDOUT_SECRET_CLI_CANARY"] },
      expected: { stdoutExact: "HOLDOUT_EXPECTED_CLI_CANARY_98765" }
    });

    const invHoldoutApi = makeInvariant("inv-holdout-api-pagination", "api", "http", "hard", {
      holdout: true,
      holdoutHint: "Holdout Vault Shield: API cursor pagination & burst limit contract",
      description: "NEVER_LEAK_HOLDOUT_API_DESC",
      input: { method: "GET", path: "/v1/metrics?cursor=HOLDOUT_CURSOR_SECRET_1122" },
      expected: { status: 200 }
    });

    const invHoldoutWeb = makeInvariant("inv-holdout-web-auth-guard", "web", "web_flow", "hard", {
      holdout: true,
      holdoutHint: "Holdout Vault Shield: Web unauthenticated admin redirect guard",
      description: "NEVER_LEAK_HOLDOUT_WEB_DESC",
      input: { startPath: "/admin/HOLDOUT_SECRET_ROUTE" },
      expected: { finalUrlIncludes: "/login" }
    });

    const invHoldoutImg = makeInvariant("inv-holdout-img-aspect-lock", "image", "image_layout", "hard", {
      holdout: true,
      holdoutHint: "Holdout Vault Shield: Responsive card grid aspect-ratio lock",
      description: "NEVER_LEAK_HOLDOUT_IMG_DESC",
      input: { referenceArtifact: "ref-dashboard" },
      expected: { dimensions: { width: IMG_WIDTH, height: IMG_HEIGHT, aspectRatioTolerance: 0.01 } }
    });

    const invHoldoutRedacted = makeInvariant("inv-holdout-api-edge-case", "api", "http", "soft", {
      holdout: true,
      holdoutHint: "Holdout Vault Shield: API malformed cursor fallback probe (details redacted)",
      description: "NEVER_LEAK_HOLDOUT_EDGE_DESC",
      input: { method: "GET", path: "/v1/metrics?cursor=HOLDOUT_SECRET_PAYLOAD_4499" },
      expected: { bodyExact: "HOLDOUT_EXPECTED_SECRET_BODY_4499" }
    });

    const allInvariants: Invariant[] = [
      invImgPerceptual,
      invCliTableFormat,
      invCliHelp,
      invApiMetrics,
      invApiNotFound,
      invWebDashboard,
      invImgDimensions,
      invImgPaletteLayout,
      invHoldoutCli,
      invHoldoutApi,
      invHoldoutWeb,
      invHoldoutImg,
      invHoldoutRedacted
    ];

    const slices: ContractSlice[] = [
      {
        id: "slice-1-cli-core",
        title: "CLI Core & Formatting",
        invariantIds: [invCliHelp.id, invCliTableFormat.id],
        status: "passed",
        lastVerifiedAt: FIXED_TIMESTAMP,
        lastScore: 0.94
      },
      {
        id: "slice-2-api-contract",
        title: "REST API & Secret Redaction",
        invariantIds: [invApiMetrics.id, invApiNotFound.id],
        status: "passed",
        lastVerifiedAt: FIXED_TIMESTAMP,
        lastScore: 1.0
      },
      {
        id: "slice-3-web-flows",
        title: "Web Dashboard Routes",
        invariantIds: [invWebDashboard.id],
        status: "passed",
        lastVerifiedAt: FIXED_TIMESTAMP,
        lastScore: 1.0
      },
      {
        id: "slice-4-visual-fidelity",
        title: "480x300 Visual & Perceptual Parity",
        invariantIds: [invImgDimensions.id, invImgPaletteLayout.id, invImgPerceptual.id],
        status: "in_progress",
        lastVerifiedAt: FIXED_TIMESTAMP,
        lastScore: Number(perceptualScore.toFixed(4))
      },
      {
        id: "slice-5-holdout-vault",
        title: "Holdout Vault Shield (4 passing, 1 redacted)",
        invariantIds: [
          invHoldoutCli.id,
          invHoldoutApi.id,
          invHoldoutWeb.id,
          invHoldoutImg.id,
          invHoldoutRedacted.id
        ],
        status: "passed",
        lastVerifiedAt: FIXED_TIMESTAMP,
        lastScore: 0.8
      }
    ];

    const baseContract = makeDefaultContract({
      name: "pulseboard-fullstack",
      domain: "web",
      source: "https://reference.pulseboard.local/dashboard"
    });

    const contract: ContractV02 = {
      ...baseContract,
      createdAt: FIXED_TIMESTAMP,
      target: {
        name: "pulseboard-fullstack",
        domains: ["cli", "web", "api", "image"],
        sources: [
          { id: "src-cli", kind: "cli", ref: "node ./dist/cli.js", meta: {} },
          { id: "src-api", kind: "openapi", ref: "openapi/pulseboard.yaml", meta: {} },
          { id: "src-web", kind: "web", ref: "https://reference.pulseboard.local/dashboard", meta: {} },
          { id: "src-image", kind: "image", ref: refRel, meta: { width: IMG_WIDTH, height: IMG_HEIGHT } }
        ]
      },
      artifacts: {
        root: ".vibecode/artifacts",
        files: {
          "ref-dashboard": refRel
        }
      },
      thresholds: {
        ...baseContract.thresholds,
        hardBehavioralParity: 1.0,
        softPerceptualParity: 0.85,
        softGateMode: "warn"
      },
      invariants: allInvariants,
      slices
    };

    // 5. Assemble realistic multi-domain verification results
    const perceptualFailures: string[] = [];
    if (ssimRes.ssim < 0.96) {
      perceptualFailures.push(`ssim ${ssimRes.ssim.toFixed(4)} < 0.96`);
    }
    if (pixelDiff.diffRatio > 0.02) {
      perceptualFailures.push(`diffRatio ${pixelDiff.diffRatio.toFixed(4)} > 0.02`);
    }

    // Raw holdout failure intentionally embeds vault paths & expected secrets to prove redactHoldoutResult + buildHtmlReport strip them
    const rawHoldoutFailure: InvariantResult = {
      id: invHoldoutRedacted.id,
      type: "http",
      severity: "soft",
      status: "fail",
      score: 0,
      durationMs: 47,
      failures: [
        "Expected HOLDOUT_EXPECTED_SECRET_BODY_4499 from C:\\Users\\demo\\.vibecode-vault\\a1b2c3d4\\holdouts.json"
      ],
      diff: {
        body: {
          unified: "--- expected\n+++ actual\n@@\n-HOLDOUT_EXPECTED_SECRET_BODY_4499\n+HOLDOUT_ACTUAL_LEAK_4499"
        }
      },
      repro: "curl https://api.pulseboard.local/v1/metrics?cursor=HOLDOUT_SECRET_PAYLOAD_4499"
    };

    const redactedHoldoutResult = redactHoldoutResult(invHoldoutRedacted, rawHoldoutFailure, false);

    const results: InvariantResult[] = [
      {
        id: invImgPerceptual.id,
        type: "image_perceptual",
        severity: "soft",
        status: "fail",
        score: perceptualScore,
        durationMs: 118,
        failures: perceptualFailures,
        reason:
          "Hero CTA shifted left in amber, Pro card badge/chart bars diverged, and Enterprise card shifted 6px down.",
        metrics: {
          referencePath: `.vibecode/artifacts/${refRel}`,
          candidatePath: candRel,
          diffPngPath: diffRel,
          ssim: ssimRes.ssim,
          diffRatio: pixelDiff.diffRatio,
          diffPixels: pixelDiff.diffPixels,
          totalPixels: pixelDiff.totalPixels,
          paletteSimilarity,
          regionIoU: regionCmp.meanIoU,
          hammingDistance,
          referenceHash: refHash,
          candidateHash: candHash,
          dimensionMismatch: ssimRes.dimensionMismatch || pixelDiff.dimensionMismatch
        },
        diff: {
          diffPng: diffRel
        },
        repro: "vibecode-anything verify --target ./captures/dashboard-candidate.png --only inv-img-dashboard-perceptual"
      },
      {
        id: invCliTableFormat.id,
        type: "command",
        severity: "soft",
        status: "fail",
        score: 0.88,
        durationMs: 46,
        failures: [
          `stdout differs from golden (${cliTableDiff.added} added, ${cliTableDiff.removed} removed)`
        ],
        reason: "Currency formatter dropped trailing fractional zero on Pro and TOTAL rows.",
        metrics: {
          exitCode: 0,
          addedLines: cliTableDiff.added,
          removedLines: cliTableDiff.removed
        },
        diff: {
          goldenStdout: cliTableDiff
        },
        repro: "node dist/cli.js billing summary --format table"
      },
      {
        id: invCliHelp.id,
        type: "command",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 32,
        metrics: { exitCode: 0, matchedTokens: 3 }
      },
      {
        id: invApiMetrics.id,
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 79,
        metrics: { status: 200, latencyMs: 79, schemaValid: true }
      },
      {
        id: invApiNotFound.id,
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 38,
        metrics: { status: 404, latencyMs: 38, errorCode: "INVOICE_NOT_FOUND" }
      },
      {
        id: invWebDashboard.id,
        type: "web_route",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 214,
        metrics: { status: 200, landmarksMatched: 5, consoleErrors: 0, pageErrors: 0 }
      },
      {
        id: invImgDimensions.id,
        type: "image_layout",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 18,
        metrics: {
          reference: { width: IMG_WIDTH, height: IMG_HEIGHT },
          candidate: { width: IMG_WIDTH, height: IMG_HEIGHT },
          nonBlank: true
        }
      },
      {
        id: invImgPaletteLayout.id,
        type: "image_layout",
        severity: "soft",
        status: layoutSoftScore >= 0.75 ? "pass" : "warn",
        score: layoutSoftScore,
        durationMs: 27,
        metrics: {
          paletteSimilarity,
          regionIoU: regionCmp.meanIoU,
          referenceRegions: refRegions.length,
          candidateRegions: candRegions.length
        }
      },
      {
        id: invHoldoutCli.id,
        type: "command",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 28,
        metrics: { redacted: true }
      },
      {
        id: invHoldoutApi.id,
        type: "http",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 54,
        metrics: { redacted: true }
      },
      {
        id: invHoldoutWeb.id,
        type: "web_flow",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 186,
        metrics: { redacted: true }
      },
      {
        id: invHoldoutImg.id,
        type: "image_layout",
        severity: "hard",
        status: "pass",
        score: 1,
        durationMs: 19,
        metrics: { redacted: true }
      },
      redactedHoldoutResult
    ];

    const report = scoreReport(contract, results, {
      antiCheat: { status: "clean", reasons: [] }
    });
    // Pin timestamp for 100% byte-for-byte deterministic output
    report.timestamp = FIXED_TIMESTAMP;

    // 6. Goldfish Fresh-Context 4-iteration convergence history (38% -> 69% -> 89% -> 100%)
    const history: RunHistoryEntry[] = [
      {
        iteration: 1,
        sliceId: "slice-1-cli-core",
        agent: "goldfish-claude",
        timestamp: "2026-12-04T11:45:00.000Z",
        durationMs: 1420,
        parity: 0.38,
        compositeScore: 0.44,
        hardPassed: 3,
        hardTotal: 9,
        gateStatus: "fail",
        failingInvariantIds: [
          "inv-api-metrics-schema",
          "inv-api-invoice-404",
          "inv-web-dashboard-route",
          "inv-img-viewport-dimensions",
          "inv-holdout-api-pagination",
          "inv-holdout-web-auth-guard"
        ]
      },
      {
        iteration: 2,
        sliceId: "slice-2-api-contract",
        agent: "goldfish-claude",
        timestamp: "2026-12-04T11:50:00.000Z",
        durationMs: 1180,
        parity: 0.69,
        compositeScore: 0.72,
        hardPassed: 6,
        hardTotal: 9,
        gateStatus: "fail",
        failingInvariantIds: [
          "inv-web-dashboard-route",
          "inv-holdout-web-auth-guard",
          "inv-holdout-img-aspect-lock"
        ]
      },
      {
        iteration: 3,
        sliceId: "slice-3-web-flows",
        agent: "goldfish-claude",
        timestamp: "2026-12-04T11:55:00.000Z",
        durationMs: 990,
        parity: 0.89,
        compositeScore: 0.88,
        hardPassed: 8,
        hardTotal: 9,
        gateStatus: "fail",
        failingInvariantIds: ["inv-holdout-web-auth-guard"]
      },
      {
        iteration: 4,
        sliceId: "slice-4-visual-fidelity",
        agent: "goldfish-claude",
        timestamp: FIXED_TIMESTAMP,
        durationMs: 896,
        parity: 1.0,
        compositeScore: Number(report.compositeScore.toFixed(4)),
        hardPassed: report.hard.passed,
        hardTotal: report.hard.total,
        gateStatus: report.gate.status,
        failingInvariantIds: []
      }
    ];

    let html = buildHtmlReport({
      contract,
      report,
      history,
      workspaceDir: tmpDir
    });

    // Guard against any ephemeral tmpdir string ever leaking into generated HTML
    const normalizedTmpPosix = tmpDir.replace(/\\/g, "/");
    html = html
      .replace(new RegExp(escapeRegExp(tmpDir), "g"), "<workspace>")
      .replace(new RegExp(escapeRegExp(normalizedTmpPosix), "g"), "<workspace>");

    return html;
  } finally {
    removeDirSafe(tmpDir);
  }
}

function parseCliArgs(argv: string[]): { outPath: string; check: boolean } {
  let outPath = DEFAULT_OUT_PATH;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--out requires a file path argument");
      }
      outPath = path.resolve(next);
      i++;
    } else if (arg.startsWith("--out=")) {
      outPath = path.resolve(arg.slice("--out=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outPath, check };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { outPath, check } = parseCliArgs(process.argv.slice(2));
  const html = await generateDemoHtml();

  if (check) {
    if (!fs.existsSync(outPath)) {
      process.stderr.write(`Missing demo HTML file: ${outPath}\n`);
      process.exit(1);
    }
    const existing = fs.readFileSync(outPath, "utf8").replace(/\r\n/g, "\n");
    const expected = html.replace(/\r\n/g, "\n");
    if (existing !== expected) {
      process.stderr.write(`Demo HTML is out of date: ${outPath}\nRun: node examples/06-visual-html-demo/generate.ts\n`);
      process.exit(1);
    }
    process.stdout.write(`OK: ${outPath} is up to date (${Buffer.byteLength(html, "utf8")} bytes)\n`);
  } else {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, html, "utf8");
    process.stdout.write(`Generated ${outPath} (${Buffer.byteLength(html, "utf8")} bytes)\n`);
  }
}
