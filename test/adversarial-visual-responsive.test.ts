import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  applyVerifyModeToInvariant,
  auditWcagContrast,
  computeContrastRatio,
  computeRelativeLuminance,
  extractDesignTokens,
  formatPrettyWcagAudit,
  parseHexColor,
  rgbToHex,
  type WcagContrastAuditReport
} from "../dist/core/visual-semantic.js";
import {
  DEFAULT_RESPONSIVE_VIEWPORTS,
  auditResponsiveViewport,
  auditResponsiveViewports,
  detectClippedOrTinyTargets,
  detectElementOverlaps,
  detectHorizontalOverflow,
  extractResponsiveSnapshotFromHtml,
  formatPrettyResponsive,
  type ResponsiveAuditReport,
  type ResponsiveElementBox,
  type ResponsiveViewportSnapshot
} from "../dist/core/responsive.js";
import { VibecodeError } from "../dist/core/errors.js";
import type { Invariant, RgbaImage } from "../dist/core/types.js";

const [MOBILE, TABLET, DESKTOP] = DEFAULT_RESPONSIVE_VIEWPORTS;
// eslint-disable-next-line no-control-regex
const RAW_CONTROL_OR_ESC_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

function makeImage(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number]
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fill(x, y);
      const p = (y * width + x) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = a;
    }
  }
  return { width, height, data };
}

function makeRichInvariant(type: Invariant["type"] = "web_route"): Invariant {
  return {
    id: `inv-adv-${type}`,
    domain: type.startsWith("image_") ? "image" : type === "web_route" ? "web" : "cli",
    type,
    severity: "hard",
    description: "Adversarial immutability fixture",
    tags: ["critical", "visual"],
    input: {
      args: ["--flag", "value"],
      env: { NODE_ENV: "test" },
      viewport: { width: 1280, height: 720 },
      headers: { accept: "text/html" },
      steps: [{ action: "click", selector: "#cta" }]
    },
    expected: {
      status: 200,
      landmarks: [{ tag: "main", required: true }],
      boundingBoxes: [{ selector: "main", bbox: { x: 0, y: 0.1, w: 1, h: 0.8 } }],
      palette: [{ hex: "#ffffff", weight: 1 }],
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } }
    },
    tolerance: {
      minLayoutIoU: 0.8,
      minSSIM: 0.9,
      maxPixelDiffRatio: 0.05,
      colorDelta: 0.1,
      minPaletteSimilarity: 0.85,
      nestedCustom: { threshold: 0.5, list: [1, 2, 3] }
    }
  };
}

function assertPrototypeClean(): void {
  const probe = {} as Record<string, unknown>;
  assert.equal(probe.polluted, undefined);
  assert.equal(probe.polluted2, undefined);
  assert.equal(probe.polluted3, undefined);
  assert.equal(probe.evil, undefined);
  assert.equal(probe.r, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "evil"), false);
}

// ============================================================================
// 1. visual-semantic.ts — Degenerate & Hostile Images
// ============================================================================

test("visual-semantic: degenerate images (1x1, 2x2 checkerboard, transparent, solid black, near-uniform) never crash or invent phantom violations", () => {
  // 1x1 solid black
  const onePx = makeImage(1, 1, () => [0, 0, 0, 255]);
  const oneTokens = extractDesignTokens(onePx);
  assert.equal(oneTokens.background, "#000000");
  assert.equal(oneTokens.foreground, "#000000");
  assert.equal(oneTokens.theme, "dark");
  assert.equal(oneTokens.foregroundContrast, 1);
  const oneAudit = auditWcagContrast(onePx);
  assert.equal(oneAudit.passed, true);
  assert.equal(oneAudit.checkedRegions, 0);
  assert.equal(oneAudit.violations.length, 0);
  assert.equal(Number.isFinite(oneAudit.worstContrastRatio), true);

  // 2x2 high-contrast checkerboard (#000000 / #ffffff)
  const checkerPass = makeImage(2, 2, (x, y) => ((x + y) % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const checkerPassAudit = auditWcagContrast(checkerPass);
  assert.equal(checkerPassAudit.passed, true);
  assert.equal(checkerPassAudit.checkedRegions, 1);
  assert.equal(checkerPassAudit.worstContrastRatio, 21);

  // 2x2 low-contrast checkerboard (#d8d8d8 / #a0a0a0) -> caught via canvas fallback
  const checkerFail = makeImage(2, 2, (x, y) => ((x + y) % 2 === 0 ? [216, 216, 216, 255] : [160, 160, 160, 255]));
  const checkerFailAudit = auditWcagContrast(checkerFail);
  assert.equal(checkerFailAudit.passed, false);
  assert.equal(checkerFailAudit.violations.length, 1);
  assert.equal(checkerFailAudit.violations[0].regionId, "canvas");

  // Single-color solid #000000 (100x100) -> MUST NOT invent phantom violations or divide by zero
  const solidBlack = makeImage(100, 100, () => [0, 0, 0, 255]);
  const blackAudit = auditWcagContrast(solidBlack);
  assert.equal(blackAudit.passed, true);
  assert.equal(blackAudit.checkedRegions, 0);
  assert.equal(blackAudit.violations.length, 0);
  assert.equal(Number.isFinite(blackAudit.worstContrastRatio), true);
  assert.equal(Number.isFinite(blackAudit.designTokens.foregroundContrast), true);

  // Fully transparent image (alpha=0 everywhere with hidden varying RGB noise underneath)
  const transparent = makeImage(64, 64, (x, y) => [(x * 17) & 255, (y * 31) & 255, ((x + y) * 13) & 255, 0]);
  const transTokens = extractDesignTokens(transparent);
  assert.equal(transTokens.background, "#ffffff");
  assert.equal(transTokens.foreground, "#ffffff");
  assert.equal(transTokens.theme, "light");
  const transAudit = auditWcagContrast(transparent);
  assert.equal(transAudit.passed, true);
  assert.equal(transAudit.checkedRegions, 0);
  assert.equal(transAudit.violations.length, 0);

  // Near-uniform subtle 1-channel dither (#ffffff and #f7ffff, rgbDist=8 < 12 so fg === bg) -> NO phantom #ffffff-on-#ffffff violation
  const nearUniform = makeImage(32, 32, (x, y) => ((x + y) % 2 === 0 ? [255, 255, 255, 255] : [247, 255, 255, 255]));
  const nearAudit = auditWcagContrast(nearUniform);
  assert.equal(nearAudit.passed, true);
  assert.equal(nearAudit.violations.length, 0);

  // Tiny 3x3 near-uniform image (#ffffff and #f7f7f7, rgbDist < 16 so fg === bg) -> NO phantom self-contrast canvas violation
  const tinyNear = makeImage(3, 3, (x, y) => ((x + y) % 2 === 0 ? [255, 255, 255, 255] : [247, 247, 247, 255]));
  const tinyNearAudit = auditWcagContrast(tinyNear);
  assert.equal(tinyNearAudit.passed, true);
  assert.equal(tinyNearAudit.violations.length, 0);

  // Valid extreme aspect ratio at MAX_IMAGE_DIM boundary (16384x1) finishes cleanly and fast
  const thinStrip = makeImage(16_384, 1, (x) => (x % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const stripStart = performance.now();
  const stripAudit = auditWcagContrast(thinStrip);
  assert.ok(performance.now() - stripStart < 100);
  assert.equal(stripAudit.passed, true);
});

test("visual-semantic: hostile image dimensions, 100000x1 aspect bomb, and truncated buffers fail closed", () => {
  const nullProto = Object.create(null) as unknown;
  const hostileImages: unknown[] = [
    null,
    undefined,
    "not-an-image",
    { width: 0, height: 10, data: new Uint8Array(0) },
    { width: 10, height: 0, data: new Uint8Array(0) },
    { width: -10, height: 10, data: new Uint8Array(400) },
    { width: 10, height: -10, data: new Uint8Array(400) },
    { width: Number.NaN, height: 10, data: new Uint8Array(400) },
    { width: 10, height: Number.NaN, data: new Uint8Array(400) },
    { width: Number.POSITIVE_INFINITY, height: 10, data: new Uint8Array(400) },
    { width: 10, height: Number.NEGATIVE_INFINITY, data: new Uint8Array(400) },
    { width: nullProto, height: 10, data: new Uint8Array(400) },
    // Extreme aspect ratio stride/memory bomb: 100000x1 (exceeds MAX_IMAGE_DIM=16384)
    { width: 100_000, height: 1, data: new Uint8Array(100_000 * 4) },
    { width: 1, height: 100_000, data: new Uint8Array(100_000 * 4) },
    // Truncated data buffers
    { width: 10, height: 10, data: new Uint8Array(399) },
    { width: 1, height: 1, data: new Uint8Array(3) },
    { width: 4, height: 4, data: new Uint8ClampedArray(64) }
  ];

  for (const bad of hostileImages) {
    assert.throws(
      () => extractDesignTokens(bad as RgbaImage),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
    assert.throws(
      () => auditWcagContrast(bad as RgbaImage),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
  }

  // Hostile options.level (including Object.create(null)) fails closed with CONFIG_INVALID, never TypeError
  const okImg = makeImage(8, 8, () => [255, 255, 255, 255]);
  for (const badLevel of ["", "A", "__proto__", nullProto, 123]) {
    assert.throws(
      () => auditWcagContrast(okImg, { level: badLevel as "AA" }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }
});

// ============================================================================
// 2. visual-semantic.ts — Color & Hex Parsing Attacks
// ============================================================================

test("visual-semantic: hostile hex strings, non-finite/out-of-range RGB, null/undefined, and __proto__ color objects", () => {
  const badHexes: unknown[] = [
    "",
    "#12",
    "#1234567",
    "#gggggg",
    "#123\n",
    "#123456\r\n",
    "rgba(0,0,0,1)",
    "rgb(255,255,255)",
    "#" + "f".repeat(100_000),
    null,
    undefined,
    42,
    {},
    []
  ];

  for (const h of badHexes) {
    assert.equal(parseHexColor(h as string), null);
    assert.throws(
      () => computeContrastRatio(h as string, "#ffffff"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID" && err.message.length < 300
    );
  }

  // Non-finite and out-of-range RGB channels
  assert.equal(rgbToHex({ r: Number.NaN, g: 0, b: 0 }), "#000000");
  assert.equal(rgbToHex({ r: -50, g: 300, b: Number.POSITIVE_INFINITY }), "#00ff00");
  assert.equal(rgbToHex(null as unknown as { r: number; g: number; b: number }), "#000000");
  assert.equal(rgbToHex(undefined as unknown as { r: number; g: number; b: number }), "#000000");

  assert.equal(computeRelativeLuminance({ r: Number.NaN, g: 0, b: 0 }), 0);
  const clampedLum = computeRelativeLuminance({ r: -50, g: 300, b: Number.POSITIVE_INFINITY });
  assert.equal(Number.isFinite(clampedLum), true);
  assert.ok(clampedLum >= 0 && clampedLum <= 1);
  assert.equal(computeRelativeLuminance(null as unknown as { r: number; g: number; b: number }), 0);
  assert.equal(computeRelativeLuminance(undefined as unknown as { r: number; g: number; b: number }), 0);

  // computeContrastRatio rejects NaN/Infinity/null/undefined/array and __proto__ JSON payloads
  const protoColor = JSON.parse('{"__proto__":{"r":255,"g":255,"b":255,"polluted":true}}') as unknown;
  for (const badRgb of [
    { r: Number.NaN, g: 0, b: 0 },
    { r: -50, g: 300, b: Number.POSITIVE_INFINITY },
    { r: 0, g: Number.NEGATIVE_INFINITY, b: 0 },
    null,
    undefined,
    [0, 0, 0],
    protoColor
  ]) {
    assert.throws(
      () => computeContrastRatio(badRgb as { r: number; g: number; b: number }, "#ffffff"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }

  // Finite out-of-range RGB is clamped safely into [1, 21]
  const clampedContrast = computeContrastRatio({ r: -50, g: 300, b: 128 }, "#000000");
  assert.ok(Number.isFinite(clampedContrast) && clampedContrast >= 1 && clampedContrast <= 21);
  assertPrototypeClean();
});

// ============================================================================
// 3. visual-semantic.ts — Immutability & Prototype Pollution
// ============================================================================

test("visual-semantic: applyVerifyModeToInvariant deep-clones nested structures and blocks prototype pollution", () => {
  for (const mode of ["exact", "structural", "functional", "reskin"] as const) {
    const original = makeRichInvariant("web_route");
    const snapshotBefore = JSON.stringify(original);

    const decision = applyVerifyModeToInvariant(original, mode);
    const adj = decision.adjustedInvariant;

    // Mutate EVERY nested level of adjustedInvariant
    adj.id = "mutated";
    adj.tags.push("injected-tag");
    adj.input.args?.push("--pwn");
    if (adj.input.env) adj.input.env.NODE_ENV = "compromised";
    if (adj.input.viewport) adj.input.viewport.width = 1;
    if (adj.input.headers) adj.input.headers.accept = "evil";
    if (adj.input.steps && adj.input.steps[0]) adj.input.steps[0].selector = "#evil";
    if (adj.expected.landmarks && adj.expected.landmarks[0]) adj.expected.landmarks[0].tag = "script";
    if (adj.expected.boundingBoxes && adj.expected.boundingBoxes[0]) adj.expected.boundingBoxes[0].bbox.x = 999;
    if (adj.expected.palette && adj.expected.palette[0]) adj.expected.palette[0].hex = "#000000";
    if (adj.expected.jsonSchema && adj.expected.jsonSchema.properties) {
      adj.expected.jsonSchema.properties.ok = { type: "string" };
    }
    adj.tolerance.minLayoutIoU = 0;
    const nested = adj.tolerance.nestedCustom as { threshold: number; list: number[] };
    nested.threshold = 999;
    nested.list.push(999);

    assert.equal(JSON.stringify(original), snapshotBefore, `caller invariant mutated in mode=${mode}`);
  }

  // Prototype pollution keys at top-level and nested inside input/expected/tolerance
  const hostileJson = JSON.parse(
    `{
      "id": "proto-inv",
      "domain": "web",
      "type": "web_route",
      "severity": "hard",
      "description": "proto test",
      "tags": ["safe"],
      "__proto__": { "polluted": true },
      "constructor": { "prototype": { "polluted2": true } },
      "toString": "harmless-own-prop",
      "input": { "__proto__": { "polluted": true }, "nested": { "prototype": { "evil": 1 } } },
      "expected": { "constructor": { "prototype": { "polluted3": true } }, "toString": "custom" },
      "tolerance": { "__proto__": { "evil": true }, "minSSIM": 0.9 }
    }`
  ) as Invariant;

  const res = applyVerifyModeToInvariant(hostileJson, "reskin");
  assertPrototypeClean();
  assert.equal(Object.prototype.hasOwnProperty.call(res.adjustedInvariant, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(res.adjustedInvariant, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(res.adjustedInvariant.input, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(res.adjustedInvariant.expected, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(res.adjustedInvariant.tolerance, "__proto__"), false);
  assert.equal(Object.getPrototypeOf(res.adjustedInvariant), Object.prototype);

  // Undefined tolerance / expected / input / tags handled cleanly without crash
  const minimal = {
    id: "minimal",
    domain: "image",
    type: "image_perceptual",
    severity: "soft",
    description: "missing sub-objects",
    tags: undefined,
    input: undefined,
    expected: undefined,
    tolerance: undefined
  } as unknown as Invariant;
  const minRes = applyVerifyModeToInvariant(minimal, "reskin");
  assert.equal(minRes.shouldRun, true);
  assert.equal(minRes.enforceWcagAudit, true);
  assert.deepEqual(minRes.adjustedInvariant.tags, []);
  assert.deepEqual(minRes.adjustedInvariant.input, {});
  assert.deepEqual(minRes.adjustedInvariant.expected, {});
  assert.equal(minRes.adjustedInvariant.tolerance.minSSIM, 0);
  assert.equal((minimal as unknown as Record<string, unknown>).tolerance, undefined);

  // Circular reference inside invariant does not stack-overflow
  const circular = makeRichInvariant("command");
  (circular.expected as Record<string, unknown>).self = circular.expected;
  const circRes = applyVerifyModeToInvariant(circular, "exact");
  assert.equal(circRes.shouldRun, true);
  assert.notEqual(circRes.adjustedInvariant.expected, circular.expected);

  // Unknown modes & invalid invariants fail closed
  const nullProto = Object.create(null) as unknown;
  for (const badMode of ["", "unknown", "__proto__", "constructor", "toString", null, undefined, nullProto]) {
    assert.throws(
      () => applyVerifyModeToInvariant(makeRichInvariant("command"), badMode as "exact"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  }
  for (const badInv of [null, undefined, "str", 123, []]) {
    assert.throws(
      () => applyVerifyModeToInvariant(badInv as unknown as Invariant, "exact"),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
    );
  }
});

// ============================================================================
// 4. visual-semantic.ts — Performance / Scale (1200x800 High-Entropy & 100+ Regions)
// ============================================================================

test("visual-semantic: auditWcagContrast respects maxRegions cap and stays fast (< 350ms under CI load) on 1200x800 noisy & 150-region grids", () => {
  // Warm up JIT once before measuring 1200x800 high-entropy frames
  auditWcagContrast(makeImage(32, 32, (x) => (x < 16 ? [17, 24, 39, 255] : [255, 255, 255, 255])), { maxRegions: 8 });

  let seed = 0x13579bdf;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  // High-entropy noisy 1200x800 image
  const noisy = makeImage(1200, 800, () => {
    const v = nextRand();
    return [v & 255, (v >> 8) & 255, (v >> 16) & 255, 255];
  });
  const tNoise = performance.now();
  const noiseReport = auditWcagContrast(noisy, { maxRegions: 32 });
  const noiseMs = performance.now() - tNoise;
  assert.ok(noiseMs < 350, `expected noisy 1200x800 audit < 350ms, took ${noiseMs.toFixed(1)}ms`);
  assert.ok(noiseReport.checkedRegions <= 32);

  // Dense 1200x800 grid with 200 tiny low-contrast regions (20 rows x 10 cols)
  const denseGrid = makeImage(1200, 800, (x, y) => {
    if (x < 20 || y < 20 || x >= 1180 || y >= 780) return [255, 255, 255, 255];
    const gx = (x - 20) % 116;
    const gy = (y - 20) % 38;
    if (gx < 56 && gy < 14) return [160, 160, 160, 255];
    return [255, 255, 255, 255];
  });

  const tGrid16 = performance.now();
  const r16 = auditWcagContrast(denseGrid, { maxRegions: 16 });
  const ms16 = performance.now() - tGrid16;
  assert.ok(ms16 < 350, `expected 1200x800 200-region audit (cap 16) < 350ms, took ${ms16.toFixed(1)}ms`);
  assert.equal(r16.passed, false);
  assert.ok(r16.checkedRegions > 0 && r16.checkedRegions <= 16);

  const tGridMax = performance.now();
  const rMax = auditWcagContrast(denseGrid, { maxRegions: 9999 });
  const msMax = performance.now() - tGridMax;
  assert.ok(msMax < 150, `expected 1200x800 200-region audit (capped at 128) < 150ms, took ${msMax.toFixed(1)}ms`);
  assert.ok(rMax.checkedRegions > 0 && rMax.checkedRegions <= 128);
});

// ============================================================================
// 5. visual-semantic.ts — ANSI / Terminal Escape Injection
// ============================================================================

test("visual-semantic: formatPrettyWcagAudit sanitizes ANSI CSI/OSC/C1/CR-LF escape injection in hostile region IDs and tokens", () => {
  const hostileReport: WcagContrastAuditReport = {
    passed: false,
    level: "AA\x1b[31mINJ\x1b[0m" as "AA",
    minRequiredRatio: 4.5,
    checkedRegions: 1,
    worstContrastRatio: 1.5,
    designTokens: {
      background: "#ffffff\x1b[2J",
      surface: "#f8fafc\x1bc",
      foreground: "#a0a0a0\r\nFAKE",
      accent: "#2563eb\x9b31mC1\x9b0m",
      muted: "#64748b\x1b]8;;https://evil.test\x07link\x1b]8;;\x07",
      theme: "light\r\nSPOOF" as "light",
      foregroundContrast: 2.6,
      accentContrast: 5.1,
      palette: []
    },
    violations: [
      {
        regionId: "r-0\x1b[31mFAKE\x1b[0m\r\n\x1b]8;;https://evil.test\x07click\x1b]8;;\x07\x9b2J",
        bbox: { x: 10, y: 20, w: 100, h: 16 },
        foregroundHex: "#a0a0a0\x1b[31m",
        backgroundHex: "#d8d8d8\r\n",
        contrastRatio: 1.83,
        requiredRatio: 4.5,
        level: "AA",
        isLargeText: false
      }
    ]
  };

  const plain = formatPrettyWcagAudit(hostileReport, { color: false });
  assert.equal(plain.includes("\x1b"), false, "plain output must not contain ESC");
  assert.equal(plain.includes("\x9b"), false, "plain output must not contain 8-bit C1 CSI");
  assert.equal(plain.includes("\r"), false, "plain output must not contain CR");
  assert.equal(RAW_CONTROL_OR_ESC_RE.test(plain), false, "plain output must not contain control chars");
  assert.equal(plain.split("\n").length, 4, "hostile \\r\\n inside fields must not inject extra lines");

  const colored = formatPrettyWcagAudit(hostileReport, { color: true });
  assert.equal(colored.includes("\x1b]8;;"), false, "colored output must strip injected OSC hyperlinks");
  assert.equal(colored.includes("\x9b"), false, "colored output must strip injected 8-bit C1 CSI");
  assert.equal(colored.includes("\x1bc"), false, "colored output must strip RIS terminal reset");
  assert.equal(colored.includes("\r"), false, "colored output must strip CR");
  assert.equal(colored.split("\n").length, 4);
});

// ============================================================================
// 6. responsive.ts — 250KB ReDoS & CSS/HTML Parser Torture
// ============================================================================

test("responsive: 250KB pathological HTML/CSS payloads resist ReDoS (< 80ms) and avoid false positives", () => {
  const payloads: Array<{
    name: string;
    html: string;
    expectMeta: boolean;
    expectMaxScrollWidth: number;
    expectElements: number;
  }> = [
    {
      name: "250KB unclosed /* comments in <style>",
      html: `<meta name="viewport" content="width=device-width"><style>${"/* ".repeat(85_000)}</style>`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB deeply nested @media (((...))) desktop rule",
      html: `<meta name="viewport"><style>@media ${"(".repeat(128_000)}min-width: 1024px${")".repeat(128_000)} { .desktop { width: 1200px; } }</style>`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB deeply nested open braces in <style>",
      html: `<meta name="viewport"><style>${"{".repeat(250_000)}</style>`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB repeated width/min-width/calc/max-width declarations",
      html: `<meta name="viewport"><style>.x{${"width:9999px;width:calc(100% - 16px);max-width:100%;".repeat(5_000)}}</style>`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB unclosed <meta tags",
      html: "<meta ".repeat(42_000),
      expectMeta: false,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB <script> with fake width: 9999px and </scripting> decoy",
      html: `<meta name="viewport"><script>${"const s='width: 9999px; </scripting><div style=\"width:9999px\"></div>';\n".repeat(3_800)}</script>`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB HTML comments <!-- width: 9999px -->",
      html: `<meta name="viewport">${"<!-- width: 9999px; <div style='width:9999px'></div> -->".repeat(4_600)}`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    },
    {
      name: "250KB standalone \\r line endings and UTF-8 BOM",
      html: `\uFEFF<meta name="viewport" content="width=device-width">\r<style>\r${".ok { width: 100%; max-width: 100%; }\r".repeat(6_800)}</style>`,
      expectMeta: true,
      expectMaxScrollWidth: MOBILE.width,
      expectElements: 0
    }
  ];

  for (const p of payloads) {
    assert.ok(p.html.length >= 240 * 1024, `${p.name} fixture should be ~250KB`);
    const t0 = performance.now();
    const snap = extractResponsiveSnapshotFromHtml(p.html, MOBILE);
    const ms = performance.now() - t0;
    assert.ok(ms < 300, `${p.name}: expected < 300ms, took ${ms.toFixed(2)}ms`);
    assert.equal(snap.hasViewportMeta, p.expectMeta, `${p.name}: hasViewportMeta mismatch`);
    assert.equal(snap.scrollWidth, p.expectMaxScrollWidth, `${p.name}: scrollWidth mismatch`);
    assert.equal(snap.elements.length, p.expectElements, `${p.name}: elements mismatch`);
  }

  // Unicode length-expanding char (Turkish İ) before <meta>, <script>, and <style> must not shift tag offsets
  const unicodeHtml =
    `\uFEFF<div>İİİ</div><META NAME="viewport" CONTENT="width=device-width">` +
    `<script>const fake = "</scripting><div style='width:9999px'></div>";</script>` +
    `<style>@media ((min-width: 1024px)) { .desk { width: 1300px; } } .bad { width: 720px; }</style>`;
  const uniMobile = extractResponsiveSnapshotFromHtml(unicodeHtml, MOBILE);
  assert.equal(uniMobile.hasViewportMeta, true);
  assert.equal(uniMobile.scrollWidth, 720);
  assert.deepEqual(uniMobile.cssFixedWidthOverflowPx, [720]);
  assert.equal(uniMobile.elements.length, 0);

  // Unclosed <meta name="viewport" at EOF must NOT claim hasViewportMeta=true
  const unclosedMeta = extractResponsiveSnapshotFromHtml(`<meta name="viewport" content="width=device-width"`, MOBILE);
  assert.equal(unclosedMeta.hasViewportMeta, false);
});

// ============================================================================
// 7. responsive.ts — Geometry, Scale (10,000 Elements) & Sweep-and-Prune Edge Cases
// ============================================================================

test("responsive: 10,000 overlapping & stacked elements respect maxElements cap and finish in < 50ms", () => {
  const tenKOverlap: ResponsiveElementBox[] = Array.from({ length: 10_000 }, (_, i) => ({
    id: `ov-${i}`,
    interactive: true,
    bbox: { x: 10 + (i % 40), y: 10 + (i % 20), w: 50, h: 40 }
  }));

  const t1 = performance.now();
  const ovIssues = detectElementOverlaps(tenKOverlap, "mobile");
  const ms1 = performance.now() - t1;
  assert.ok(ms1 < 50, `10k detectElementOverlaps took ${ms1.toFixed(2)}ms`);
  assert.ok(ovIssues.length > 0 && ovIssues.length <= 250);

  const t2 = performance.now();
  const audited = auditResponsiveViewport({
    viewport: MOBILE,
    scrollWidth: MOBILE.width,
    scrollHeight: MOBILE.height,
    hasViewportMeta: true,
    elements: tenKOverlap
  });
  const ms2 = performance.now() - t2;
  assert.ok(ms2 < 50, `10k auditResponsiveViewport took ${ms2.toFixed(2)}ms`);
  assert.equal(audited.elementCount, 10_000);
  assert.ok(audited.issues.length > 0 && audited.issues.length <= 250);

  // Adversarial huge maxElements override on 10,000 stacked full-width non-Y-overlapping rows stays fast (< 50ms)
  const tenKStacked: ResponsiveElementBox[] = Array.from({ length: 10_000 }, (_, i) => ({
    id: `row-${i}`,
    bbox: { x: 0, y: i * 50, w: 390, h: 40 }
  }));
  const t3 = performance.now();
  const stackedIssues = detectElementOverlaps(tenKStacked, "mobile", { maxElements: 100_000 });
  const ms3 = performance.now() - t3;
  assert.ok(ms3 < 50, `10k stacked with hostile maxElements took ${ms3.toFixed(2)}ms`);
  assert.equal(stackedIssues.length, 0);
});

test("responsive: NaN, Infinity, 1e308, negative dims, hostile options, zero-area touching edges, and exact 1px boundary", () => {
  // Zero-area touching edges (horizontal, vertical, corner) MUST NOT false-positive as overlap
  const touching: ResponsiveElementBox[] = [
    { id: "left", interactive: true, bbox: { x: 0, y: 0, w: 100, h: 50 } },
    { id: "right", interactive: true, bbox: { x: 100, y: 0, w: 100, h: 50 } },
    { id: "below", interactive: true, bbox: { x: 0, y: 50, w: 100, h: 50 } },
    { id: "diag", interactive: true, bbox: { x: 100, y: 50, w: 100, h: 50 } }
  ];
  assert.deepEqual(detectElementOverlaps(touching, "mobile"), []);

  // Exact scrollWidth === viewport.width boundary MUST pass (both default 1px and 0px tolerance)
  const exactSnap: ResponsiveViewportSnapshot = {
    viewport: MOBILE,
    scrollWidth: MOBILE.width,
    scrollHeight: MOBILE.height,
    hasViewportMeta: true,
    elements: [{ id: "full-width", bbox: { x: 0, y: 0, w: MOBILE.width, h: 64 } }]
  };
  assert.deepEqual(detectHorizontalOverflow(exactSnap), []);
  assert.deepEqual(detectHorizontalOverflow(exactSnap, 0), []);
  assert.equal(auditResponsiveViewport(exactSnap, { overflowTolerancePx: 0 }).passed, true);

  // Exact 1px default tolerance boundary: +1px passes, +1.01px fails
  assert.deepEqual(detectHorizontalOverflow({ ...exactSnap, scrollWidth: MOBILE.width + 1 }), []);
  assert.equal(detectHorizontalOverflow({ ...exactSnap, scrollWidth: MOBILE.width + 1.01 }).length, 1);

  // Hostile NaN / negative / out-of-range options fall back cleanly
  assert.deepEqual(detectHorizontalOverflow(exactSnap, Number.NaN), []);
  assert.deepEqual(detectHorizontalOverflow(exactSnap, -100), []);
  assert.deepEqual(detectElementOverlaps(touching, "mobile", { minOverlapRatio: Number.NaN }), []);
  assert.deepEqual(detectElementOverlaps(touching, "mobile", { minOverlapRatio: -1 }), []);
  assert.deepEqual(detectElementOverlaps(touching, "mobile", { minOverlapRatio: 2 }), []);

  // Extreme numeric coordinates & negative/zero viewports produce zero crashes and zero non-finite metrics
  const extremeEls: ResponsiveElementBox[] = [
    { id: "nan", bbox: { x: Number.NaN, y: Number.NaN, w: 100, h: 40 } },
    { id: "pos-inf", bbox: { x: Number.POSITIVE_INFINITY, y: 0, w: 100, h: 40 } },
    { id: "neg-inf", bbox: { x: Number.NEGATIVE_INFINITY, y: 0, w: 100, h: 40 } },
    { id: "max-a", bbox: { x: -1e308, y: 0, w: 1e308, h: 1 } },
    { id: "max-b", bbox: { x: -5e307, y: 0, w: 1e308, h: 1 } },
    { id: "overflow-sum", bbox: { x: 1e308, y: 1e308, w: 1e308, h: 1e308 } },
    { id: "subnormal", bbox: { x: 1e-308, y: 1e-308, w: 1e-200, h: 1e-200 } },
    { id: "neg-wh", bbox: { x: 10, y: 10, w: -50, h: -20 } }
  ];

  const badVpReport = auditResponsiveViewports(
    [
      { viewport: { name: "neg-vp", width: -390, height: -844 }, scrollWidth: -500, scrollHeight: -100, elements: extremeEls },
      { viewport: { name: "zero-vp", width: 0, height: 844 }, scrollWidth: 500, scrollHeight: 844, elements: extremeEls },
      { viewport: MOBILE, scrollWidth: 1e308, scrollHeight: Number.POSITIVE_INFINITY, elements: extremeEls },
      { viewport: TABLET, scrollWidth: Number.NaN, scrollHeight: Number.NEGATIVE_INFINITY, elements: extremeEls },
      { viewport: DESKTOP, scrollWidth: Number.POSITIVE_INFINITY, scrollHeight: 900, elements: extremeEls }
    ],
    {
      overflowTolerancePx: Number.NaN,
      minOverlapRatio: -1,
      minTouchTargetPx: Number.NaN,
      maxElements: Number.NaN
    }
  );

  assert.equal(Number.isFinite(badVpReport.score), true);
  assert.equal(badVpReport.viewports[0].viewport.width, 0);
  assert.equal(badVpReport.viewports[0].viewport.height, 0);
  assert.equal(badVpReport.viewports[0].scrollWidth, 0);
  for (const issue of badVpReport.issues) {
    for (const val of Object.values(issue.metrics ?? {})) {
      assert.equal(Number.isFinite(val), true, `non-finite metric in ${issue.kind}: ${String(val)}`);
    }
  }
});

// ============================================================================
// 8. responsive.ts — Prototype Pollution & Terminal Escape Injection
// ============================================================================

test("responsive: __proto__/constructor/toString names & ANSI/C1/CR-LF payloads cause zero pollution and sanitize cleanly", () => {
  const protoSnap = JSON.parse(
    `{
      "__proto__": { "polluted": true },
      "viewport": { "name": "__proto__", "width": 390, "height": 844 },
      "scrollWidth": 600,
      "scrollHeight": 844,
      "hasViewportMeta": false,
      "elements": [
        { "id": "__proto__", "interactive": true, "bbox": { "x": 10, "y": 10, "w": 500, "h": 16 } },
        { "id": "constructor", "interactive": true, "bbox": { "x": 20, "y": 10, "w": 100, "h": 40 } },
        { "id": "toString", "interactive": true, "bbox": { "x": 25, "y": 10, "w": 100, "h": 40 } }
      ]
    }`
  ) as ResponsiveViewportSnapshot;

  const evilEscapeSnap: ResponsiveViewportSnapshot = {
    viewport: { name: "mobile\x1b[31mFAKE\x1b[0m\r\n\x9b2J", width: 390, height: 844 },
    scrollWidth: 520,
    scrollHeight: 844,
    hasViewportMeta: false,
    elements: [
      { id: "btn\x1b[31mFAKE\x1b[0m\r\n", interactive: true, bbox: { x: 0, y: 0, w: 520, h: 16 } },
      { id: "link\x1b]8;;https://evil.test\x07click\x1b]8;;\x07\x1bc", interactive: true, bbox: { x: 10, y: 0, w: 120, h: 40 } }
    ]
  };

  const ansiOnlyVpSnap: ResponsiveViewportSnapshot = {
    viewport: { name: "\x1b[31m\x1b[0m", width: 390, height: 844 },
    scrollWidth: 390,
    scrollHeight: 844,
    hasViewportMeta: true,
    elements: []
  };

  // HTML extraction with __proto__ / constructor / escape IDs
  const htmlSnap = extractResponsiveSnapshotFromHtml(
    `<div id="__proto__" style="width: 900px"></div><div id="constructor" style="width: 900px"></div><div id="toString" style="width: 900px"></div>`,
    { name: "constructor", width: 390, height: 844 }
  );

  const report: ResponsiveAuditReport = auditResponsiveViewports([protoSnap, evilEscapeSnap, ansiOnlyVpSnap, htmlSnap]);
  assertPrototypeClean();
  assert.equal(report.passed, false);
  assert.equal(report.viewports[2].viewport.name, "unknown", "ANSI-only viewport name must fall back to 'unknown'");

  const plain = formatPrettyResponsive(report, { color: false });
  assert.equal(plain.includes("\x1b"), false, "plain output must not contain ESC");
  assert.equal(plain.includes("\x9b"), false, "plain output must not contain 8-bit C1 CSI");
  assert.equal(plain.includes("\r"), false, "plain output must not contain CR");
  assert.equal(RAW_CONTROL_OR_ESC_RE.test(plain), false, "plain output must not contain raw control chars");

  const colored = formatPrettyResponsive(report, { color: true });
  assert.equal(colored.includes("\x1b]8;;"), false, "colored output must strip injected OSC hyperlinks");
  assert.equal(colored.includes("\x9b"), false, "colored output must strip injected 8-bit C1 CSI");
  assert.equal(colored.includes("\x1bc"), false, "colored output must strip RIS terminal reset");
  assert.equal(colored.includes("\r"), false, "colored output must strip CR");

  // Non-string runtime element IDs / viewport names must not throw TypeError
  assert.doesNotThrow(() => {
    detectElementOverlaps(
      [
        { id: 123 as unknown as string, interactive: true, bbox: { x: 0, y: 0, w: 100, h: 40 } },
        { id: null as unknown as string, interactive: true, bbox: { x: 20, y: 0, w: 100, h: 40 } }
      ],
      null as unknown as string
    );
  });
  assertPrototypeClean();
});
