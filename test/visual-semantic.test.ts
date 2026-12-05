import test from "node:test";
import assert from "node:assert/strict";

import {
  VALID_VERIFY_MODES,
  applyVerifyModeToInvariant,
  auditWcagContrast,
  computeContrastRatio,
  computeRelativeLuminance,
  extractDesignTokens,
  formatPrettyWcagAudit,
  parseHexColor,
  rgbToHex
} from "../dist/core/visual-semantic.js";
import { VibecodeError } from "../dist/core/errors.js";
import type { Invariant, RgbaImage } from "../dist/core/types.js";

function hexRgba(hex: string, a = 255): [number, number, number, number] {
  const rgb = parseHexColor(hex);
  assert.ok(rgb, `expected valid fixture hex: ${hex}`);
  return [rgb.r, rgb.g, rgb.b, a];
}

function createCanvas(width: number, height: number, bgHex: string, alpha = 255): RgbaImage {
  const [r, g, b, a] = hexRgba(bgHex, alpha);
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

function fillRect(
  img: RgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
  hex: string,
  alpha = 255
): void {
  const [r, g, b, a] = hexRgba(hex, alpha);
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(img.width, x + w);
  const y1 = Math.min(img.height, y + h);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const p = (py * img.width + px) * 4;
      img.data[p] = r;
      img.data[p + 1] = g;
      img.data[p + 2] = b;
      img.data[p + 3] = a;
    }
  }
}

function makeInvariant(
  type: Invariant["type"],
  overrides: Partial<Invariant> = {}
): Invariant {
  return {
    id: `inv-${type}`,
    domain: type.startsWith("image_") ? "image" : type.startsWith("web_") ? "web" : type === "video_timeline" ? "video" : type === "http" ? "api" : "cli",
    type,
    severity: type === "image_perceptual" ? "soft" : "hard",
    description: `Fixture ${type}`,
    tags: ["fixture"],
    input: {},
    expected: {},
    tolerance: {},
    ...overrides
  };
}

test("parseHexColor, rgbToHex, and W3C WCAG 2.1 luminance & contrast math", () => {
  assert.deepEqual(parseHexColor("#000"), { r: 0, g: 0, b: 0 });
  assert.deepEqual(parseHexColor("#fff"), { r: 255, g: 255, b: 255 });
  assert.deepEqual(parseHexColor("#aBc"), { r: 170, g: 187, b: 204 });
  assert.deepEqual(parseHexColor("#0F172A"), { r: 15, g: 23, b: 42 });

  for (const bad of ["", "fff", "ffffff", "#12", "#1234", "#12345", "#1234567", "#gggggg", "rgb(0,0,0)", "#fff\n"]) {
    assert.equal(parseHexColor(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseHexColor(null as unknown as string), null);

  assert.equal(rgbToHex({ r: -10, g: 300, b: 15.6 }), "#00ff10");
  assert.equal(rgbToHex({ r: Number.NaN, g: Number.POSITIVE_INFINITY, b: 128 }), "#000080");

  assert.equal(computeRelativeLuminance({ r: 0, g: 0, b: 0 }), 0);
  assert.equal(computeRelativeLuminance({ r: 255, g: 255, b: 255 }), 1);
  // Check exact 0.04045 linear-to-gamma knee: 10/255 = 0.039215 <= 0.04045
  const lum10 = computeRelativeLuminance({ r: 10, g: 10, b: 10 });
  assert.ok(Math.abs(lum10 - (10 / 255) / 12.92) < 1e-12);
  assert.equal(computeRelativeLuminance({ r: Number.NaN, g: 0, b: 0 }), 0);

  assert.equal(computeContrastRatio("#000", "#fff"), 21);
  assert.equal(computeContrastRatio("#ffffff", "#000000"), 21);
  assert.equal(computeContrastRatio("#fff", "#fff"), 1);
  assert.equal(computeContrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }), 21);

  const ratio76 = computeContrastRatio("#767676", "#ffffff");
  assert.ok(ratio76 >= 4.54 && ratio76 < 4.55, `expected #767676 vs #fff >= 4.54, got ${ratio76}`);
  const ratio94 = computeContrastRatio("#949494", "#fff");
  assert.ok(ratio94 < 4.5 && ratio94 > 3.0, `expected #949494 vs #fff in (3.0, 4.5), got ${ratio94}`);

  assert.throws(
    () => computeContrastRatio("not-a-hex", "#fff"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => computeContrastRatio({ r: Number.NaN, g: 0, b: 0 }, "#fff"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
  assert.throws(
    () => computeContrastRatio("#000", { r: 0, g: Number.POSITIVE_INFINITY, b: 0 }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONTRACT_INVALID"
  );
});

test("extractDesignTokens identifies light-theme card and dark-theme reskin tokens accurately", () => {
  // Light-theme card: #ffffff bg, #f1f5f9 surface, #111827 text, #64748b muted, #2563eb accent
  const light = createCanvas(240, 160, "#ffffff");
  fillRect(light, 20, 16, 200, 128, "#f1f5f9");
  fillRect(light, 36, 30, 140, 16, "#111827");
  fillRect(light, 36, 56, 120, 10, "#64748b");
  fillRect(light, 36, 92, 88, 28, "#2563eb");

  const lightTokens = extractDesignTokens(light);
  assert.equal(lightTokens.theme, "light");
  assert.equal(lightTokens.background, "#ffffff");
  assert.equal(lightTokens.surface, "#f1f5f9");
  assert.equal(lightTokens.foreground, "#111827");
  assert.equal(lightTokens.accent, "#2563eb");
  assert.equal(lightTokens.muted, "#64748b");
  assert.ok(lightTokens.foregroundContrast > 15, `expected high light fg contrast, got ${lightTokens.foregroundContrast}`);
  assert.ok(lightTokens.accentContrast !== null && lightTokens.accentContrast > 4.5);
  assert.ok(lightTokens.palette.length >= 4);

  // Dark-theme reskin: #0f172a bg, #f8fafc text, #22c55e accent (no extra surface -> falls back to bg)
  const dark = createCanvas(240, 160, "#0f172a");
  fillRect(dark, 24, 24, 180, 18, "#f8fafc");
  fillRect(dark, 24, 64, 140, 12, "#f8fafc");
  fillRect(dark, 24, 100, 96, 32, "#22c55e");

  const darkTokens = extractDesignTokens(dark);
  assert.equal(darkTokens.theme, "dark");
  assert.equal(darkTokens.background, "#0f172a");
  assert.equal(darkTokens.surface, "#0f172a");
  assert.equal(darkTokens.foreground, "#f8fafc");
  assert.equal(darkTokens.accent, "#22c55e");
  assert.ok(darkTokens.foregroundContrast > 15, `expected high dark fg contrast, got ${darkTokens.foregroundContrast}`);
  assert.ok(darkTokens.accentContrast !== null && darkTokens.accentContrast > 7.0);
});

test("extractDesignTokens composites alpha over white and stays fast on 1920x1080", () => {
  // Transparent canvas composites to #ffffff; semi-transparent black (a=128) composites to ~#7f7f7f
  const semi = createCanvas(120, 80, "#000000", 0);
  fillRect(semi, 20, 24, 80, 16, "#000000", 128);
  const semiTokens = extractDesignTokens(semi);
  assert.equal(semiTokens.theme, "light");
  assert.equal(semiTokens.background, "#ffffff");
  assert.equal(semiTokens.foreground, "#7f7f7f");
  assert.ok(semiTokens.foregroundContrast < 4.5 && semiTokens.foregroundContrast > 3.5);

  const hd = createCanvas(1920, 1080, "#0f172a");
  fillRect(hd, 120, 120, 800, 64, "#f8fafc");
  fillRect(hd, 120, 260, 240, 72, "#22c55e");
  const start = performance.now();
  const hdTokens = extractDesignTokens(hd);
  const elapsedMs = performance.now() - start;
  assert.equal(hdTokens.theme, "dark");
  assert.equal(hdTokens.background, "#0f172a");
  assert.equal(hdTokens.foreground, "#f8fafc");
  assert.equal(hdTokens.accent, "#22c55e");
  assert.ok(elapsedMs < 200, `expected strided 1080p extraction fast, took ${elapsedMs.toFixed(1)}ms`);
});

test("auditWcagContrast catches low-contrast gray-on-light-gray block with exact bbox and passes dark reskin", () => {
  // Low-contrast text block: #a0a0a0 on #d8d8d8 (~1.83:1 < 4.5:1)
  const lowContrast = createCanvas(220, 120, "#d8d8d8");
  fillRect(lowContrast, 24, 48, 172, 16, "#a0a0a0");

  const failReport = auditWcagContrast(lowContrast, { level: "AA" });
  assert.equal(failReport.passed, false);
  assert.equal(failReport.level, "AA");
  assert.equal(failReport.minRequiredRatio, 4.5);
  assert.equal(failReport.checkedRegions, 1);
  assert.equal(failReport.violations.length, 1);
  const v = failReport.violations[0];
  assert.deepEqual(v.bbox, { x: 24, y: 48, w: 172, h: 16 });
  assert.equal(v.foregroundHex, "#a0a0a0");
  assert.equal(v.backgroundHex, "#d8d8d8");
  assert.ok(v.contrastRatio < 4.5 && v.contrastRatio > 1.7, `expected ~1.83:1, got ${v.contrastRatio}`);
  assert.equal(v.requiredRatio, 4.5);
  assert.equal(v.isLargeText, false);
  assert.equal(failReport.worstContrastRatio, v.contrastRatio);

  // Nested card: #a0a0a0 text inside #d8d8d8 card on #ffffff canvas (must audit against card bg, not outer white)
  const nestedCard = createCanvas(240, 160, "#ffffff");
  fillRect(nestedCard, 20, 20, 200, 120, "#d8d8d8");
  fillRect(nestedCard, 40, 72, 160, 16, "#a0a0a0");
  const nestedReport = auditWcagContrast(nestedCard);
  assert.equal(nestedReport.passed, false);
  assert.equal(nestedReport.violations[0].backgroundHex, "#d8d8d8");
  assert.equal(nestedReport.violations[0].foregroundHex, "#a0a0a0");
  assert.deepEqual(nestedReport.violations[0].bbox, { x: 40, y: 72, w: 160, h: 16 });

  // High-contrast dark-mode reskin: #f8fafc text + #22c55e button with #0f172a label on #0f172a canvas
  const darkReskin = createCanvas(240, 160, "#0f172a");
  fillRect(darkReskin, 20, 18, 200, 20, "#f8fafc");
  fillRect(darkReskin, 20, 60, 200, 14, "#f8fafc");
  fillRect(darkReskin, 20, 100, 110, 34, "#22c55e");
  fillRect(darkReskin, 38, 111, 74, 12, "#0f172a");

  const passAA = auditWcagContrast(darkReskin, { level: "AA" });
  assert.equal(passAA.passed, true);
  assert.equal(passAA.violations.length, 0);
  assert.ok(passAA.checkedRegions >= 2);
  assert.ok(passAA.worstContrastRatio >= 7.0);

  const passAAA = auditWcagContrast(darkReskin, { level: "AAA" });
  assert.equal(passAAA.passed, true);
  assert.equal(passAAA.level, "AAA");
  assert.equal(passAAA.minRequiredRatio, 7.0);
});

test("auditWcagContrast distinguishes AA (4.5), AAA (7.0), largeText (3.0/4.5), and canvas fallback", () => {
  // #666666 on #ffffff -> contrast ~5.74: passes AA (4.5), fails AAA (7.0), passes AAA largeText (4.5)
  const mid = createCanvas(200, 100, "#ffffff");
  fillRect(mid, 20, 42, 160, 14, "#666666");

  const midAA = auditWcagContrast(mid, { level: "AA" });
  assert.equal(midAA.passed, true);
  const midAAA = auditWcagContrast(mid, { level: "AAA" });
  assert.equal(midAAA.passed, false);
  assert.equal(midAAA.violations[0].requiredRatio, 7.0);
  const midAAALarge = auditWcagContrast(mid, { level: "AAA", largeText: true });
  assert.equal(midAAALarge.passed, true);
  assert.equal(midAAALarge.minRequiredRatio, 4.5);

  // #888888 on #ffffff -> contrast ~3.54: fails AA normal (4.5), passes AA largeText (3.0)
  const borderline = createCanvas(200, 100, "#ffffff");
  fillRect(borderline, 20, 42, 160, 14, "#888888");
  assert.equal(auditWcagContrast(borderline, { level: "AA" }).passed, false);
  const borderLarge = auditWcagContrast(borderline, { level: "AA", largeText: true });
  assert.equal(borderLarge.passed, true);
  assert.equal(borderLarge.minRequiredRatio, 3.0);

  // Auto-detected large text band (h >= 24, aspect >= 2.2) passes AA at ~3.54:1
  const largeBand = createCanvas(240, 120, "#ffffff");
  fillRect(largeBand, 20, 44, 200, 28, "#888888");
  assert.equal(auditWcagContrast(largeBand, { level: "AA" }).passed, true);

  // Canvas fallback when image is too small for >=4x4 regions but has 2 low-contrast colors
  const tiny = createCanvas(3, 3, "#d8d8d8");
  fillRect(tiny, 1, 1, 1, 1, "#a0a0a0");
  const tinyReport = auditWcagContrast(tiny);
  assert.equal(tinyReport.passed, false);
  assert.equal(tinyReport.checkedRegions, 1);
  assert.equal(tinyReport.violations[0].regionId, "canvas");

  // Single-color uniform image: no ink vs bg -> vacuously passes with 0 checked regions
  const uniform = createCanvas(32, 32, "#ffffff");
  const uniformReport = auditWcagContrast(uniform);
  assert.equal(uniformReport.passed, true);
  assert.equal(uniformReport.checkedRegions, 0);
  assert.equal(uniformReport.violations.length, 0);

  // 1x1 image and non-zero byteOffset Uint8Array subarray work cleanly
  const onePx = createCanvas(1, 1, "#0f172a");
  assert.equal(extractDesignTokens(onePx).theme, "dark");
  assert.equal(auditWcagContrast(onePx).passed, true);

  const paddedBuf = new Uint8Array(16 + 40 * 40 * 4);
  paddedBuf.set(createCanvas(40, 40, "#0f172a").data, 16);
  const subView: RgbaImage = { width: 40, height: 40, data: paddedBuf.subarray(16) };
  fillRect(subView, 6, 14, 28, 10, "#f8fafc");
  const subReport = auditWcagContrast(subView);
  assert.equal(subReport.passed, true);
  assert.equal(subReport.designTokens.theme, "dark");

  assert.throws(
    () => auditWcagContrast(mid, { level: "A" as "AA" }),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
});

test("auditWcagContrast handles mixed-contrast multi-region layouts, side-by-side controls, and nested cards", () => {
  // Mixed-contrast page: high-contrast heading + low-contrast caption on the same canvas
  const mixed = createCanvas(240, 160, "#ffffff");
  fillRect(mixed, 20, 16, 200, 18, "#111827");
  fillRect(mixed, 20, 84, 180, 14, "#a0a0a0");
  const mixedReport = auditWcagContrast(mixed);
  assert.equal(mixedReport.passed, false);
  assert.equal(mixedReport.checkedRegions, 2);
  assert.equal(mixedReport.violations.length, 1);
  assert.deepEqual(mixedReport.violations[0].bbox, { x: 20, y: 84, w: 180, h: 14 });
  assert.equal(mixedReport.violations[0].foregroundHex, "#a0a0a0");

  // Side-by-side buttons: left passes (#ffffff on #2563eb), right fails (#a0a0a0 on #d8d8d8)
  const buttons = createCanvas(260, 120, "#ffffff");
  fillRect(buttons, 20, 40, 96, 36, "#2563eb");
  fillRect(buttons, 34, 52, 68, 12, "#ffffff");
  fillRect(buttons, 144, 40, 96, 36, "#d8d8d8");
  fillRect(buttons, 158, 52, 68, 12, "#a0a0a0");
  const btnReport = auditWcagContrast(buttons);
  assert.equal(btnReport.passed, false);
  assert.equal(btnReport.checkedRegions, 2);
  assert.equal(btnReport.violations.length, 1);
  assert.deepEqual(btnReport.violations[0].bbox, { x: 158, y: 52, w: 68, h: 12 });
  assert.equal(btnReport.violations[0].backgroundHex, "#d8d8d8");
  assert.equal(btnReport.violations[0].foregroundHex, "#a0a0a0");

  // Nested card with BOTH passing dark title and failing low-contrast subtitle
  const card = createCanvas(240, 160, "#ffffff");
  fillRect(card, 16, 16, 208, 128, "#d8d8d8");
  fillRect(card, 32, 32, 160, 16, "#111827");
  fillRect(card, 32, 80, 160, 14, "#a0a0a0");
  const cardReport = auditWcagContrast(card);
  assert.equal(cardReport.passed, false);
  assert.equal(cardReport.checkedRegions, 2);
  assert.equal(cardReport.violations.length, 1);
  assert.deepEqual(cardReport.violations[0].bbox, { x: 32, y: 80, w: 160, h: 14 });
  assert.equal(cardReport.violations[0].backgroundHex, "#d8d8d8");

  // Full-bleed dark top navbar on a white page with low-contrast nav text (#334155 on #1e293b)
  const nav = createCanvas(240, 160, "#ffffff");
  fillRect(nav, 0, 0, 240, 36, "#1e293b");
  fillRect(nav, 16, 11, 120, 14, "#334155");
  fillRect(nav, 20, 70, 200, 16, "#111827");
  const navReport = auditWcagContrast(nav);
  assert.equal(navReport.passed, false);
  assert.equal(navReport.checkedRegions, 2);
  assert.equal(navReport.violations.length, 1);
  assert.deepEqual(navReport.violations[0].bbox, { x: 16, y: 11, w: 120, h: 14 });
  assert.equal(navReport.violations[0].backgroundHex, "#1e293b");
  assert.equal(navReport.violations[0].foregroundHex, "#334155");
});

test("applyVerifyModeToInvariant handles exact, functional, structural, and reskin across all invariant types", () => {
  assert.deepEqual([...VALID_VERIFY_MODES].sort(), ["exact", "functional", "reskin", "structural"]);

  const cmd = makeInvariant("command", { expected: { exitCode: 0 } });
  const http = makeInvariant("http", { expected: { status: 200 } });
  const layout = makeInvariant("image_layout", {
    expected: { nonBlank: true, palette: [{ hex: "#ffffff", weight: 1 }] },
    tolerance: { minLayoutIoU: 0.8, minPaletteSimilarity: 0.85 }
  });
  const perceptual = makeInvariant("image_perceptual", {
    tolerance: { minSSIM: 0.9, maxPixelDiffRatio: 0.05, colorDelta: 0.1 }
  });
  const video = makeInvariant("video_timeline", {
    tolerance: { minPaletteSimilarity: 0.75, minMotionRegionIoU: 0.6 }
  });
  const webRoute = makeInvariant("web_route", {
    expected: {
      status: 200,
      landmarks: [{ tag: "main", required: true }],
      boundingBoxes: [{ selector: "main", bbox: { x: 0, y: 0.1, w: 1, h: 0.8 } }]
    },
    tolerance: { minLayoutIoU: 0.75, minSSIM: 0.9, maxPixelDiffRatio: 0.08, colorDelta: 0.1, minPaletteSimilarity: 0.8 }
  });

  // exact: everything runs unchanged and original is not mutated
  for (const inv of [cmd, http, layout, perceptual, video, webRoute]) {
    const res = applyVerifyModeToInvariant(inv, "exact");
    assert.equal(res.shouldRun, true);
    assert.equal(res.enforceWcagAudit, false);
    assert.equal(res.relaxColorChecks, false);
    assert.equal(res.skipReason, undefined);
    assert.deepEqual(res.adjustedInvariant, inv);
  }

  // functional: skips visual media, keeps behavioral + strips perceptual overrides on web_route
  assert.equal(applyVerifyModeToInvariant(cmd, "functional").shouldRun, true);
  assert.equal(applyVerifyModeToInvariant(http, "functional").shouldRun, true);
  for (const visual of [layout, perceptual, video]) {
    const res = applyVerifyModeToInvariant(visual, "functional");
    assert.equal(res.shouldRun, false);
    assert.equal(res.skipReason, "Skipped in functional verification mode");
  }
  const fnWeb = applyVerifyModeToInvariant(webRoute, "functional");
  assert.equal(fnWeb.shouldRun, true);
  assert.equal(fnWeb.relaxColorChecks, true);
  assert.equal(fnWeb.adjustedInvariant.tolerance.minSSIM, undefined);
  assert.equal(fnWeb.adjustedInvariant.tolerance.maxPixelDiffRatio, undefined);
  assert.equal(fnWeb.adjustedInvariant.tolerance.colorDelta, undefined);
  assert.equal(fnWeb.adjustedInvariant.tolerance.minPaletteSimilarity, undefined);
  assert.deepEqual(fnWeb.adjustedInvariant.expected.landmarks, webRoute.expected.landmarks);
  // Ensure caller invariant was not mutated
  assert.equal(webRoute.tolerance.minSSIM, 0.9);

  // structural: skips image_perceptual, relaxes palette on image_layout, keeps web_route bounding boxes
  assert.equal(applyVerifyModeToInvariant(cmd, "structural").shouldRun, true);
  assert.equal(applyVerifyModeToInvariant(http, "structural").shouldRun, true);
  const stPerc = applyVerifyModeToInvariant(perceptual, "structural");
  assert.equal(stPerc.shouldRun, false);
  assert.equal(stPerc.skipReason, "Skipped raw pixel/color check in structural verification mode");
  const stLayout = applyVerifyModeToInvariant(layout, "structural");
  assert.equal(stLayout.shouldRun, true);
  assert.equal(stLayout.relaxColorChecks, true);
  assert.equal(stLayout.enforceWcagAudit, false);
  assert.equal(stLayout.adjustedInvariant.tolerance.minPaletteSimilarity, 0);
  assert.equal(stLayout.adjustedInvariant.tolerance.minLayoutIoU, 0.8);
  const stWeb = applyVerifyModeToInvariant(webRoute, "structural");
  assert.equal(stWeb.shouldRun, true);
  assert.equal(stWeb.adjustedInvariant.tolerance.minLayoutIoU, 0.75);
  assert.deepEqual(stWeb.adjustedInvariant.expected.boundingBoxes, webRoute.expected.boundingBoxes);
  assert.equal(stWeb.adjustedInvariant.tolerance.minSSIM, undefined);

  // reskin: keeps behavioral + structural + converts perceptual to WCAG accessibility check
  assert.equal(applyVerifyModeToInvariant(cmd, "reskin").enforceWcagAudit, false);
  assert.equal(applyVerifyModeToInvariant(http, "reskin").enforceWcagAudit, false);
  const rsLayout = applyVerifyModeToInvariant(layout, "reskin");
  assert.equal(rsLayout.shouldRun, true);
  assert.equal(rsLayout.relaxColorChecks, true);
  assert.equal(rsLayout.enforceWcagAudit, true);
  assert.equal(rsLayout.adjustedInvariant.tolerance.minPaletteSimilarity, 0);
  const rsPerc = applyVerifyModeToInvariant(perceptual, "reskin");
  assert.equal(rsPerc.shouldRun, true);
  assert.equal(rsPerc.enforceWcagAudit, true);
  assert.equal(rsPerc.relaxColorChecks, true);
  assert.equal(rsPerc.adjustedInvariant.tolerance.minSSIM, 0);
  assert.equal(rsPerc.adjustedInvariant.tolerance.maxPixelDiffRatio, 1);
  assert.equal(rsPerc.adjustedInvariant.tolerance.minPaletteSimilarity, 0);
  const rsVideo = applyVerifyModeToInvariant(video, "reskin");
  assert.equal(rsVideo.shouldRun, true);
  assert.equal(rsVideo.enforceWcagAudit, true);
  assert.equal(rsVideo.adjustedInvariant.tolerance.minPaletteSimilarity, 0);
  const rsWeb = applyVerifyModeToInvariant(webRoute, "reskin");
  assert.equal(rsWeb.shouldRun, true);
  assert.equal(rsWeb.enforceWcagAudit, true);
  assert.equal(rsWeb.relaxColorChecks, true);

  assert.throws(
    () => applyVerifyModeToInvariant(cmd, "bogus" as "exact"),
    (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
  );
});

test("image safety guards reject invalid, zero-dim, NaN, oversized, and truncated buffers", () => {
  const badImages: unknown[] = [
    null,
    undefined,
    { width: 0, height: 10, data: new Uint8Array(0) },
    { width: 10, height: -4, data: new Uint8Array(0) },
    { width: Number.NaN, height: 10, data: new Uint8Array(40) },
    { width: 10.5, height: 10, data: new Uint8Array(440) },
    { width: 20_000, height: 20_000, data: new Uint8Array(4) },
    { width: 4, height: 4, data: [255, 255, 255, 255] },
    { width: 10, height: 10, data: new Uint8Array(100) } // truncated: needs 400 bytes
  ];

  for (const bad of badImages) {
    assert.throws(
      () => extractDesignTokens(bad as RgbaImage),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
    assert.throws(
      () => auditWcagContrast(bad as RgbaImage),
      (err: unknown) => err instanceof VibecodeError && err.code === "UNSUPPORTED_FORMAT"
    );
  }
});

test("formatPrettyWcagAudit renders clean plain text and ANSI colored output", () => {
  const failImg = createCanvas(220, 120, "#d8d8d8");
  fillRect(failImg, 24, 48, 172, 16, "#a0a0a0");
  const failReport = auditWcagContrast(failImg);

  const plainFail = formatPrettyWcagAudit(failReport, { color: false });
  assert.equal(/\x1b\[/.test(plainFail), false, "plain output must not contain ANSI codes");
  assert.match(plainFail, /WCAG 2\.1 AA Contrast Audit: FAIL/);
  assert.match(plainFail, /Design Tokens \[light\]/);
  assert.match(plainFail, /#a0a0a0 on #d8d8d8/);
  assert.match(plainFail, /\(24,48 172x16\)/);

  const colorFail = formatPrettyWcagAudit(failReport, { color: true });
  assert.match(colorFail, /\x1b\[/);
  assert.match(colorFail, /FAIL/);
  assert.match(colorFail, /#a0a0a0 on #d8d8d8/);

  const passImg = createCanvas(200, 120, "#0f172a");
  fillRect(passImg, 20, 44, 160, 16, "#f8fafc");
  const passReport = auditWcagContrast(passImg);
  const plainPass = formatPrettyWcagAudit(passReport);
  assert.equal(/\x1b\[/.test(plainPass), false);
  assert.match(plainPass, /WCAG 2\.1 AA Contrast Audit: PASS/);
  assert.match(plainPass, /Design Tokens \[dark\]/);
  assert.match(plainPass, /No contrast violations detected\./);
});
