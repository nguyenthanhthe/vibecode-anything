/**
 * Pure-Node WCAG 2.1 AA/AAA contrast audit, design-token extractor,
 * and semantic verification modes (`exact`, `structural`, `functional`, `reskin`).
 *
 * Zero runtime dependencies; reuses `extractLayoutRegions` from `./visual.js`.
 */

import { VibecodeError } from "./errors.js";
import { ANSI, isForbiddenObjectKey, stripTerminalEscapes, styleAnsi } from "./security.js";
import { extractLayoutRegions } from "./visual.js";
import type { BBox, Invariant, LayoutRegion, PaletteEntry, RgbaImage } from "./types.js";

export type VerifyMode = "exact" | "structural" | "functional" | "reskin";
export const VALID_VERIFY_MODES: ReadonlySet<string> = new Set(["exact", "structural", "functional", "reskin"]);
export type WcagLevel = "AA" | "AAA";
export const VALID_WCAG_LEVELS: ReadonlySet<string> = new Set(["AA", "AAA"]);

export function normalizeWcagLevel(value: unknown): WcagLevel {
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (upper === "AA" || upper === "AAA") return upper;
  }
  throw new VibecodeError(
    "CONFIG_INVALID",
    `Invalid WCAG level: ${JSON.stringify(safeDescribe(value))} (expected "aa" or "aaa")`
  );
}

export interface RgbColor { r: number; g: number; b: number; }

export interface DesignTokenReport {
  background: string;
  surface: string;
  foreground: string;
  accent: string | null;
  muted: string | null;
  theme: "light" | "dark";
  foregroundContrast: number;
  accentContrast: number | null;
  palette: PaletteEntry[];
}

export interface WcagContrastViolation {
  regionId: string;
  bbox: BBox;
  foregroundHex: string;
  backgroundHex: string;
  contrastRatio: number;
  requiredRatio: number;
  level: WcagLevel;
  isLargeText: boolean;
}

export interface WcagContrastAuditReport {
  passed: boolean;
  level: WcagLevel;
  minRequiredRatio: number;
  checkedRegions: number;
  worstContrastRatio: number;
  designTokens: DesignTokenReport;
  violations: WcagContrastViolation[];
}

export interface SemanticModeDecision {
  mode: VerifyMode;
  shouldRun: boolean;
  skipReason?: string;
  enforceWcagAudit: boolean;
  relaxColorChecks: boolean;
  adjustedInvariant: Invariant;
}

const MAX_IMAGE_DIM = 16_384;
const MAX_IMAGE_PIXELS = 33_554_432;
const DEFAULT_MAX_REGIONS = 32;
const MAX_REGIONS_CAP = 128;
const MAX_CLONE_DEPTH = 32;
const PERCEPTUAL_TOLERANCE_KEYS = [
  "minSSIM", "maxPixelDiffRatio", "colorDelta", "minPaletteSimilarity", "maxHammingDistance", "minKeyframeSSIM"
] as const;

function cleanTerminal(value: unknown): string {
  return typeof value === "string" ? stripTerminalEscapes(value).replace(/[\r\n]+/g, " ").trim() : "";
}

function safeDescribe(value: unknown): string {
  if (typeof value === "string") {
    const clean = cleanTerminal(value);
    return clean.length > 64 ? `${clean.slice(0, 64)}...` : clean;
  }
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "symbol") return value.description ? `Symbol(${value.description})` : "Symbol()";
  return typeof value;
}

function safeFixed(value: unknown, digits: number): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : (0).toFixed(digits);
}

function safeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
}

type RegionKind = NonNullable<LayoutRegion["kind"]>;
interface Bucket { count: number; borderCount: number; r: number; g: number; b: number; }
interface ColorCluster {
  rgb: RgbColor; hex: string; count: number; borderCount: number;
  weight: number; luminance: number; chroma: number; saturation: number;
}

function clampChannel(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(255, Math.round(v))) : 0;
}

export function parseHexColor(hex: string): RgbColor | null {
  if (typeof hex !== "string" || (hex.length !== 4 && hex.length !== 7)) return null;
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!match) return null;
  const d = match[1];
  if (d.length === 3) {
    return { r: parseInt(d[0], 16) * 17, g: parseInt(d[1], 16) * 17, b: parseInt(d[2], 16) * 17 };
  }
  const v = parseInt(d, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

export function rgbToHex(rgb: RgbColor): string {
  const hex = (c: number): string => clampChannel(c).toString(16).padStart(2, "0");
  return `#${hex(rgb?.r)}${hex(rgb?.g)}${hex(rgb?.b)}`;
}

function linearizeChannel(channel: number): number {
  const srgb = (Number.isFinite(channel) ? Math.max(0, Math.min(255, channel)) : 0) / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

export function computeRelativeLuminance(rgb: RgbColor): number {
  if (!rgb || typeof rgb !== "object") return 0;
  return 0.2126 * linearizeChannel(rgb.r) + 0.7152 * linearizeChannel(rgb.g) + 0.0722 * linearizeChannel(rgb.b);
}

function resolveColorInput(color: RgbColor | string, label: string): RgbColor {
  if (typeof color === "string") {
    const parsed = parseHexColor(color);
    if (!parsed) throw new VibecodeError("CONTRACT_INVALID", `Invalid ${label} hex color: ${JSON.stringify(safeDescribe(color))}`);
    return parsed;
  }
  if (!color || typeof color !== "object" || Array.isArray(color) || !Number.isFinite(color.r) || !Number.isFinite(color.g) || !Number.isFinite(color.b)) {
    throw new VibecodeError("CONTRACT_INVALID", `Invalid ${label} RGB color: channels must be finite numbers`);
  }
  return { r: Math.max(0, Math.min(255, color.r)), g: Math.max(0, Math.min(255, color.g)), b: Math.max(0, Math.min(255, color.b)) };
}

export function computeContrastRatio(fg: RgbColor | string, bg: RgbColor | string): number {
  const l1 = computeRelativeLuminance(resolveColorInput(fg, "foreground"));
  const l2 = computeRelativeLuminance(resolveColorInput(bg, "background"));
  return Math.max(1, Math.min(21, (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)));
}

function rgbDist(a: RgbColor, b: RgbColor): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function computeChromaAndSat(rgb: RgbColor): { chroma: number; saturation: number } {
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min;
  if (chroma === 0) return { chroma: 0, saturation: 0 };
  const lum = (max + min) / 2;
  return { chroma, saturation: lum > 0.5 ? chroma / (2 - max - min) : chroma / (max + min) };
}

function isChromatic(c: ColorCluster): boolean {
  return c.chroma >= 0.22 && c.saturation >= 0.35;
}

function assertValidRgbaImage(img: RgbaImage): void {
  if (!img || typeof img !== "object") throw new VibecodeError("UNSUPPORTED_FORMAT", "Invalid RGBA image: expected an object");
  if (!Number.isSafeInteger(img.width) || !Number.isSafeInteger(img.height) || img.width <= 0 || img.height <= 0) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Invalid RGBA image dimensions: ${safeDescribe(img.width)}x${safeDescribe(img.height)}`);
  }
  if (img.width > MAX_IMAGE_DIM || img.height > MAX_IMAGE_DIM || img.width * img.height > MAX_IMAGE_PIXELS) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `RGBA image dimensions exceed safe cap: ${img.width}x${img.height}`);
  }
  if (!(img.data instanceof Uint8Array)) throw new VibecodeError("UNSUPPORTED_FORMAT", "Invalid RGBA image: data must be a Uint8Array");
  const requiredBytes = img.width * img.height * 4;
  if (img.data.length < requiredBytes) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Truncated RGBA pixel buffer: expected ${requiredBytes} bytes, got ${img.data.length}`);
  }
}

function readCompositedRgb(data: Uint8Array, p: number): RgbColor {
  const a = data[p + 3];
  if (a >= 255) return { r: data[p], g: data[p + 1], b: data[p + 2] };
  if (a <= 0) return { r: 255, g: 255, b: 255 };
  const alpha = a / 255, inv = 255 * (1 - alpha);
  return { r: Math.round(data[p] * alpha + inv), g: Math.round(data[p + 1] * alpha + inv), b: Math.round(data[p + 2] * alpha + inv) };
}

function addSampleRgb(buckets: Map<number, Bucket>, r: number, g: number, b: number, isBorder = false): void {
  const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
  let entry = buckets.get(key);
  if (!entry) { entry = { count: 0, borderCount: 0, r: 0, g: 0, b: 0 }; buckets.set(key, entry); }
  entry.count++; entry.r += r; entry.g += g; entry.b += b;
  if (isBorder) entry.borderCount++;
}

function addCompositedSample(buckets: Map<number, Bucket>, data: Uint8Array, p: number, isBorder = false): void {
  const a = data[p + 3];
  if (a >= 255) {
    addSampleRgb(buckets, data[p], data[p + 1], data[p + 2], isBorder);
  } else if (a <= 0) {
    addSampleRgb(buckets, 255, 255, 255, isBorder);
  } else {
    const alpha = a / 255, inv = 255 * (1 - alpha);
    addSampleRgb(buckets, Math.round(data[p] * alpha + inv), Math.round(data[p + 1] * alpha + inv), Math.round(data[p + 2] * alpha + inv), isBorder);
  }
}

function bucketToRgb(e: Bucket): RgbColor {
  return { r: Math.round(e.r / e.count), g: Math.round(e.g / e.count), b: Math.round(e.b / e.count) };
}

function bucketToCluster(e: Bucket, totalSamples: number): ColorCluster {
  const rgb = bucketToRgb(e);
  const { chroma, saturation } = computeChromaAndSat(rgb);
  return {
    rgb, hex: rgbToHex(rgb), count: e.count, borderCount: e.borderCount,
    weight: e.count / (totalSamples || 1), luminance: computeRelativeLuminance(rgb), chroma, saturation
  };
}

export function extractDesignTokens(img: RgbaImage): DesignTokenReport {
  assertValidRgbaImage(img);
  const { width, height, data } = img;
  const totalPixels = width * height;
  const stride = totalPixels <= 120_000 ? 1 : Math.ceil(Math.sqrt(totalPixels / 80_000));
  const borderBand = Math.max(1, Math.min(8, Math.round(Math.min(width, height) * 0.04)));

  const buckets = new Map<number, Bucket>();
  let totalSamples = 0, totalBorder = 0;
  for (let y = 0; y < height; y += stride) {
    const isBorderY = y < borderBand || y >= height - borderBand;
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += stride) {
      const isBorder = isBorderY || x < borderBand || x >= width - borderBand;
      addCompositedSample(buckets, data, rowOff + x * 4, isBorder);
      totalSamples++;
      if (isBorder) totalBorder++;
    }
  }

  const sortedBuckets = [...buckets.values()].sort((a, b) => b.count - a.count);
  let topBorderBucket = sortedBuckets[0];
  for (let i = 1; i < sortedBuckets.length; i++) {
    if (sortedBuckets[i].borderCount > topBorderBucket.borderCount) topBorderBucket = sortedBuckets[i];
  }

  const minSig = totalSamples < 400 ? 1 : Math.max(2, Math.floor(totalSamples * 0.0005));
  let sigEnd = 0;
  while (sigEnd < sortedBuckets.length && sortedBuckets[sigEnd].count >= minSig) sigEnd++;
  const keepCount = Math.min(sortedBuckets.length, Math.max(256, sigEnd));
  const clusters: ColorCluster[] = new Array(keepCount);
  let topBorder: ColorCluster | null = null;
  for (let i = 0; i < keepCount; i++) {
    const c = bucketToCluster(sortedBuckets[i], totalSamples);
    clusters[i] = c;
    if (sortedBuckets[i] === topBorderBucket) topBorder = c;
  }
  if (!topBorder) topBorder = bucketToCluster(topBorderBucket, totalSamples);

  const bg = topBorder && totalBorder > 0 && topBorder.borderCount / totalBorder >= 0.4 && topBorder.weight >= 0.12
    ? topBorder : clusters[0];
  const theme: "light" | "dark" = bg.luminance < 0.35 ? "dark" : "light";
  const significant = sigEnd > 0 ? clusters.slice(0, sigEnd) : [];
  const pool = significant.length > 1 ? significant : clusters;

  const distinctFromBg = pool.filter((c) => rgbDist(c.rgb, bg.rgb) >= 16);
  let fg = bg;
  if (distinctFromBg.length > 0) {
    const scored = distinctFromBg
      .map((cluster) => ({ cluster, contrast: computeContrastRatio(cluster.rgb, bg.rgb) }))
      .sort((a, b) => b.contrast - a.contrast || b.cluster.count - a.cluster.count);
    const bestNeutral = scored.find((s) => !isChromatic(s.cluster));
    fg = bestNeutral && bestNeutral.contrast >= 3.0 && bestNeutral.contrast >= scored[0].contrast * 0.85
      ? bestNeutral.cluster : scored[0].cluster;
  }

  const surfaceCluster = pool.find(
    (c) => !isChromatic(c) && rgbDist(c.rgb, bg.rgb) >= 8 && rgbDist(c.rgb, fg.rgb) >= 24 && c.weight >= 0.02 && computeContrastRatio(c.rgb, bg.rgb) < 2.2
  ) ?? bg;

  const minAccent = totalSamples < 400 ? 1 : Math.max(2, Math.floor(totalSamples * 0.002));
  const chromaticAll = pool.filter((c) => isChromatic(c) && rgbDist(c.rgb, bg.rgb) >= 24 && rgbDist(c.rgb, fg.rgb) >= 24);
  const chromaticStrong = chromaticAll.filter((c) => c.count >= minAccent);
  const accentCluster = (chromaticStrong.length > 0 ? chromaticStrong : chromaticAll)
    .sort((a, b) => b.saturation - a.saturation || b.chroma - a.chroma || b.count - a.count)[0] ?? null;

  const fgContrast = computeContrastRatio(fg.rgb, bg.rgb);
  const mutedCluster = pool
    .filter((c) => !isChromatic(c) && rgbDist(c.rgb, bg.rgb) >= 16 && rgbDist(c.rgb, fg.rgb) >= 16 && rgbDist(c.rgb, surfaceCluster.rgb) >= 12)
    .map((cluster) => ({ cluster, contrast: computeContrastRatio(cluster.rgb, bg.rgb) }))
    .filter((x) => x.contrast >= 1.5 && x.contrast < fgContrast)
    .sort((a, b) => b.cluster.count - a.cluster.count || b.contrast - a.contrast)[0]?.cluster ?? null;

  const topPalette = clusters.slice(0, 6);
  const paletteTotal = topPalette.reduce((sum, c) => sum + c.count, 0) || 1;
  return {
    background: bg.hex, surface: surfaceCluster.hex, foreground: fg.hex,
    accent: accentCluster ? accentCluster.hex : null, muted: mutedCluster ? mutedCluster.hex : null,
    theme, foregroundContrast: fgContrast,
    accentContrast: accentCluster ? computeContrastRatio(accentCluster.rgb, bg.rgb) : null,
    palette: topPalette.map((c) => ({ hex: c.hex, weight: c.count / paletteTotal }))
  };
}

function getRequiredContrast(level: WcagLevel, isLargeText: boolean): number {
  return level === "AAA" ? (isLargeText ? 4.5 : 7.0) : (isLargeText ? 3.0 : 4.5);
}

function sampleRectClusters(
  img: RgbaImage, x0: number, y0: number, x1: number, y1: number, ringOnly: boolean
): { dominant: RgbColor; dominance: number; clusters: Array<{ rgb: RgbColor; count: number }>; total: number } {
  const { width, data } = img;
  const rw = Math.max(1, x1 - x0), rh = Math.max(1, y1 - y0);
  const step = ringOnly ? Math.max(1, Math.floor((rw + rh) / 400)) : Math.max(1, Math.floor(Math.sqrt((rw * rh) / 16_000)));
  const buckets = new Map<number, Bucket>();
  let total = 0;
  const add = (x: number, y: number): void => { addCompositedSample(buckets, data, (y * width + x) * 4); total++; };
  if (ringOnly) {
    for (let x = x0; x < x1; x += step) { add(x, y0); if (y1 - 1 > y0) add(x, y1 - 1); }
    for (let y = y0 + 1; y < y1 - 1; y += step) { add(x0, y); if (x1 - 1 > x0) add(x1 - 1, y); }
  } else {
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) add(x, y);
  }
  const clusters = [...buckets.values()].sort((a, b) => b.count - a.count).map((e) => ({ rgb: bucketToRgb(e), count: e.count }));
  return {
    dominant: clusters[0]?.rgb ?? { r: 255, g: 255, b: 255 },
    dominance: total > 0 && clusters[0] ? clusters[0].count / total : 0,
    clusters, total
  };
}

function sampleOuterRingBg(img: RgbaImage, box: BBox): RgbColor {
  const { width, height, data } = img;
  const x0 = box.x, y0 = box.y, x1 = box.x + box.w, y1 = box.y + box.h;
  const step = Math.max(1, Math.floor((box.w + box.h) / 300));
  const buckets = new Map<number, Bucket>();
  const add = (x: number, y: number): void => {
    if (x >= 0 && x < width && y >= 0 && y < height) addCompositedSample(buckets, data, (y * width + x) * 4);
  };
  for (let d = 1; d <= 2; d++) {
    for (let x = x0 - d; x < x1 + d; x += step) { add(x, y0 - d); add(x, y1 - 1 + d); }
    for (let y = y0; y < y1; y += step) { add(x0 - d, y); add(x1 - 1 + d, y); }
  }
  const best = [...buckets.values()].sort((a, b) => b.count - a.count)[0];
  return best ? bucketToRgb(best) : sampleRectClusters(img, x0, y0, x1, y1, true).dominant;
}

function findActiveRuns(active: Uint8Array, minGap: number): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let i = 0;
  while (i < active.length) {
    while (i < active.length && !active[i]) i++;
    if (i >= active.length) break;
    const start = i;
    let end = i;
    while (i < active.length) {
      if (active[i]) { end = i + 1; i++; continue; }
      let gapEnd = i;
      while (gapEnd < active.length && !active[gapEnd]) gapEnd++;
      if (gapEnd - i >= minGap || gapEnd >= active.length) { i = gapEnd; break; }
      i = gapEnd;
    }
    if (end - start >= 4) runs.push([start, end]);
  }
  return runs;
}

function scanNonBg(img: RgbaImage, box: BBox, bg: RgbColor): { tight: BBox; rowActive: Uint8Array; colActive: Uint8Array; step: number } | null {
  if (box.w <= 0 || box.h <= 0) return null;
  const { width, data } = img;
  const x0 = box.x, y0 = box.y, x1 = box.x + box.w, y1 = box.y + box.h;
  const step = Math.max(1, Math.floor(Math.sqrt((box.w * box.h) / 32_000)));
  const rows = new Uint8Array(box.h);
  const cols = new Uint8Array(box.w);
  let minX = x1, minY = y1, maxX = -1, maxY = -1;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      if (rgbDist(readCompositedRgb(data, (y * width + x) * 4), bg) >= 12) {
        rows[y - y0] = 1; cols[x - x0] = 1;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const nx = Math.max(x0, minX - (step - 1)), ny = Math.max(y0, minY - (step - 1));
  const nx1 = Math.min(x1, maxX + step), ny1 = Math.min(y1, maxY + step);
  if (nx1 - nx < 4 || ny1 - ny < 4) return null;
  return {
    tight: { x: nx, y: ny, w: nx1 - nx, h: ny1 - ny },
    rowActive: rows.subarray(ny - y0, ny1 - y0),
    colActive: cols.subarray(nx - x0, nx1 - x0),
    step
  };
}

function splitSubRegions(
  img: RgbaImage, box: BBox, outerBg: RgbColor | null, fallbackKind: RegionKind,
  depth: number, out: Array<{ bbox: BBox; kind: RegionKind }>, limit: number, budget: { remaining: number }
): void {
  if (out.length >= limit || budget.remaining <= 0 || box.w < 4 || box.h < 4) return;
  budget.remaining--;
  const push = (b: BBox): void => {
    if (out.length >= limit) return;
    const kind: RegionKind =
      fallbackKind === "media_block" && b.w / b.h >= 2.2 && b.h / img.height <= 0.45 ? "text_band" : fallbackKind;
    out.push({ bbox: b, kind });
  };
  if (depth >= 4) { push(box); return; }

  const x0 = box.x, y0 = box.y, x1 = box.x + box.w, y1 = box.y + box.h;
  const ring = sampleRectClusters(img, x0, y0, x1, y1, true);
  if (ring.dominance < (depth === 0 ? 0.5 : 0.8)) { push(box); return; }

  const bg = ring.dominant;
  const scan = scanNonBg(img, box, bg);
  if (!scan) { if (outerBg) push(box); return; }
  const { tight, rowActive, colActive, step } = scan;

  const isThinBorder = tight.x - x0 <= 2 && x1 - (tight.x + tight.w) <= 2 && tight.y - y0 <= 2 && y1 - (tight.y + tight.h) <= 2;
  if (outerBg && isThinBorder) {
    const inner = sampleRectClusters(img, tight.x, tight.y, tight.x + tight.w, tight.y + tight.h, false);
    if (inner.clusters.every((c) => rgbDist(c.rgb, inner.dominant) < 12) && rgbDist(inner.dominant, outerBg) < 12) {
      push(box); return;
    }
  }

  const hRuns = findActiveRuns(rowActive, Math.max(2, step + 1, Math.round(tight.h * 0.02)));
  if (hRuns.length > 1) {
    for (const [sy, ey] of hRuns) {
      if (out.length >= limit || budget.remaining <= 0) break;
      const sub = scanNonBg(img, { x: tight.x, y: tight.y + sy, w: tight.w, h: ey - sy }, bg);
      if (sub) splitSubRegions(img, sub.tight, bg, fallbackKind, depth + 1, out, limit, budget);
    }
    return;
  }

  const vRuns = findActiveRuns(colActive, Math.max(6, step + 1, Math.round(tight.w * 0.04)));
  if (vRuns.length > 1) {
    for (const [sx, ex] of vRuns) {
      if (out.length >= limit || budget.remaining <= 0) break;
      const sub = scanNonBg(img, { x: tight.x + sx, y: tight.y, w: ex - sx, h: tight.h }, bg);
      if (sub) splitSubRegions(img, sub.tight, bg, fallbackKind, depth + 1, out, limit, budget);
    }
    return;
  }

  if (tight.w === box.w && tight.h === box.h) { push(box); return; }
  splitSubRegions(img, tight, bg, fallbackKind, depth + 1, out, limit, budget);
}

function downsampleForLayout(img: RgbaImage, maxEdge = 640): RgbaImage {
  const longest = Math.max(img.width, img.height);
  if (longest <= maxEdge) return img;
  const scale = Math.ceil(longest / maxEdge);
  const w = Math.max(1, Math.floor(img.width / scale));
  const h = Math.max(1, Math.floor(img.height / scale));
  const out = new Uint8Array(w * h * 4);
  const srcW = img.width;
  const src = img.data;
  for (let y = 0; y < h; y++) {
    const sy = y * scale * srcW;
    const dy = y * w;
    for (let x = 0; x < w; x++) {
      const sp = (sy + x * scale) * 4;
      const dp = (dy + x) * 4;
      out[dp] = src[sp];
      out[dp + 1] = src[sp + 1];
      out[dp + 2] = src[sp + 2];
      out[dp + 3] = src[sp + 3];
    }
  }
  return { width: w, height: h, data: out };
}

export function auditWcagContrast(
  img: RgbaImage,
  options?: { level?: WcagLevel; largeText?: boolean; maxRegions?: number }
): WcagContrastAuditReport {
  assertValidRgbaImage(img);
  if (options?.level !== undefined && options.level !== "AA" && options.level !== "AAA") {
    throw new VibecodeError("CONFIG_INVALID", `Invalid WCAG level: ${safeDescribe(options.level)} (expected "AA" or "AAA")`);
  }
  const designTokens = extractDesignTokens(img);
  const level: WcagLevel = options?.level ?? "AA";
  const forceLarge = options?.largeText === true;
  const maxRegions =
    typeof options?.maxRegions === "number" && Number.isFinite(options.maxRegions)
      ? Math.max(1, Math.min(MAX_REGIONS_CAP, Math.floor(options.maxRegions)))
      : DEFAULT_MAX_REGIONS;

  const pad = Math.min(3, Math.max(1, Math.ceil(Math.max(img.width, img.height) / 192)));
  const seenBoxes = new Set<string>();
  const detected: Array<{ id: string; bbox: BBox; kind: RegionKind }> = [];
  const splitBudget = { remaining: Math.max(128, maxRegions * 8) };

  for (const region of extractLayoutRegions(downsampleForLayout(img), { maxDepth: 3 })) {
    if (detected.length >= maxRegions || splitBudget.remaining <= 0) break;
    const ex0 = Math.max(0, Math.min(img.width - 1, Math.round(region.bbox.x * img.width)));
    const ey0 = Math.max(0, Math.min(img.height - 1, Math.round(region.bbox.y * img.height)));
    const ex1 = Math.max(ex0, Math.min(img.width, Math.round((region.bbox.x + region.bbox.w) * img.width)));
    const ey1 = Math.max(ey0, Math.min(img.height, Math.round((region.bbox.y + region.bbox.h) * img.height)));
    const useExact = ex1 - ex0 >= 4 && ey1 - ey0 >= 4 && sampleRectClusters(img, ex0, ey0, ex1, ey1, true).dominance >= 0.8;
    const startBox: BBox = useExact
      ? { x: ex0, y: ey0, w: ex1 - ex0, h: ey1 - ey0 }
      : { x: Math.max(0, ex0 - pad), y: Math.max(0, ey0 - pad), w: Math.min(img.width, ex1 + pad) - Math.max(0, ex0 - pad), h: Math.min(img.height, ey1 + pad) - Math.max(0, ey0 - pad) };
    const expanded: Array<{ bbox: BBox; kind: RegionKind }> = [];
    splitSubRegions(img, startBox, null, region.kind ?? "media_block", 0, expanded, maxRegions - detected.length, splitBudget);
    for (let i = 0; i < expanded.length; i++) {
      const b = expanded[i].bbox;
      const key = `${b.x},${b.y},${b.w},${b.h}`;
      if (b.w < 4 || b.h < 4 || seenBoxes.has(key)) continue;
      seenBoxes.add(key);
      detected.push({ id: expanded.length === 1 ? region.id : `${region.id}.${i}`, bbox: b, kind: expanded[i].kind });
    }
  }

  const focused = detected.filter((r) => r.kind === "text_band" || r.kind === "ui_chrome");
  const candidates = detected.length > 8 && focused.length > 0 ? focused : detected;
  const violations: WcagContrastViolation[] = [];
  let checkedRegions = 0;
  let worstContrastRatio = 21;

  for (const region of candidates) {
    const { bbox } = region;
    const localBg = sampleOuterRingBg(img, bbox);
    const interior = sampleRectClusters(img, bbox.x, bbox.y, bbox.x + bbox.w, bbox.y + bbox.h, false);
    const minInkCount = Math.max(1, Math.floor(interior.total * 0.01));
    const distinctInk = interior.clusters.filter((c) => c.count >= minInkCount && rgbDist(c.rgb, localBg) >= 12);
    if (distinctInk.length === 0) continue;

    let bestInk = distinctInk[0].rgb, bestContrast = computeContrastRatio(bestInk, localBg);
    for (let i = 1; i < distinctInk.length; i++) {
      const ratio = computeContrastRatio(distinctInk[i].rgb, localBg);
      if (ratio > bestContrast) { bestContrast = ratio; bestInk = distinctInk[i].rgb; }
    }

    checkedRegions++;
    if (bestContrast < worstContrastRatio) worstContrastRatio = bestContrast;
    const isLargeText = forceLarge || (region.kind === "text_band" && bbox.h >= 24);
    const requiredRatio = getRequiredContrast(level, isLargeText);
    if (bestContrast < requiredRatio) {
      violations.push({
        regionId: region.id, bbox, foregroundHex: rgbToHex(bestInk), backgroundHex: rgbToHex(localBg),
        contrastRatio: bestContrast, requiredRatio, level, isLargeText
      });
    }
  }

  if (checkedRegions === 0 && designTokens.palette.length >= 2 && designTokens.foreground !== designTokens.background) {
    checkedRegions = 1;
    worstContrastRatio = designTokens.foregroundContrast;
    const requiredRatio = getRequiredContrast(level, forceLarge);
    if (worstContrastRatio < requiredRatio) {
      violations.push({
        regionId: "canvas", bbox: { x: 0, y: 0, w: img.width, h: img.height },
        foregroundHex: designTokens.foreground, backgroundHex: designTokens.background,
        contrastRatio: worstContrastRatio, requiredRatio, level, isLargeText: forceLarge
      });
    }
  }

  return {
    passed: violations.length === 0, level, minRequiredRatio: getRequiredContrast(level, forceLarge),
    checkedRegions, worstContrastRatio, designTokens, violations
  };
}

function deepCloneSafe<T>(value: T, seen: WeakMap<object, unknown> = new WeakMap(), depth = 0): T {
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_CLONE_DEPTH) return (Array.isArray(value) ? [] : {}) as T;
  const cached = seen.get(value as object);
  if (cached !== undefined) return cached as T;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as T;
  if (value instanceof Uint8Array) return new Uint8Array(value) as T;
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    seen.set(value, arr);
    for (let i = 0; i < value.length; i++) arr.push(deepCloneSafe(value[i], seen, depth + 1));
    return arr as T;
  }
  const out: Record<string, unknown> = {};
  seen.set(value as object, out);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (isForbiddenObjectKey(key)) continue;
    const cloned = deepCloneSafe((value as Record<string, unknown>)[key], seen, depth + 1);
    Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
  }
  return out as T;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripPerceptualTolerances(tolerance: Invariant["tolerance"]): Invariant["tolerance"] {
  const next: Invariant["tolerance"] = isPlainRecord(tolerance) ? deepCloneSafe(tolerance) : {};
  for (const key of PERCEPTUAL_TOLERANCE_KEYS) delete next[key];
  return next;
}

export function applyVerifyModeToInvariant(invariant: Invariant, mode: VerifyMode): SemanticModeDecision {
  if (typeof mode !== "string" || !VALID_VERIFY_MODES.has(mode)) {
    throw new VibecodeError("CONFIG_INVALID", `Invalid verify mode: ${safeDescribe(mode)} (expected one of ${[...VALID_VERIFY_MODES].join(", ")})`);
  }
  if (!invariant || typeof invariant !== "object" || Array.isArray(invariant)) {
    throw new VibecodeError("CONTRACT_INVALID", "Invalid invariant: expected a non-null object");
  }
  const base = deepCloneSafe(invariant) as Invariant;
  const adjusted: Invariant = {
    ...base,
    tags: Array.isArray(base.tags) ? base.tags : [],
    input: isPlainRecord(base.input) ? (base.input as Invariant["input"]) : {},
    expected: isPlainRecord(base.expected) ? (base.expected as Invariant["expected"]) : {},
    tolerance: isPlainRecord(base.tolerance) ? (base.tolerance as Invariant["tolerance"]) : {}
  };
  const decide = (shouldRun: boolean, enforceWcagAudit: boolean, relaxColorChecks: boolean, skipReason?: string): SemanticModeDecision => ({
    mode, shouldRun, ...(skipReason ? { skipReason } : {}), enforceWcagAudit, relaxColorChecks, adjustedInvariant: adjusted
  });

  if (mode === "exact") return decide(true, false, false);
  if (mode === "functional") {
    if (invariant.type === "image_layout" || invariant.type === "image_perceptual" || invariant.type === "video_timeline") {
      return decide(false, false, false, "Skipped in functional verification mode");
    }
    if (invariant.type === "web_network" && invariant.tags?.includes("auto-inferred")) {
      return decide(false, false, false, "Skipped auto-inferred static/network trace in functional mode");
    }
    if (invariant.type === "web_route") {
      if (invariant.severity === "soft" && Array.isArray(adjusted.expected.boundingBoxes) && adjusted.expected.boundingBoxes.length > 0 && !adjusted.expected.landmarks?.length && !adjusted.expected.interactiveLandmarks?.length) {
        return decide(false, false, true, "Skipped soft layout check in functional verification mode");
      }
      adjusted.tolerance = stripPerceptualTolerances(adjusted.tolerance);
      return decide(true, false, true);
    }
    return decide(true, false, false);
  }

  const enforceWcag = mode === "reskin";
  if (invariant.type === "image_perceptual") {
    if (!enforceWcag) return decide(false, false, true, "Skipped raw pixel/color check in structural verification mode");
    adjusted.tolerance = { ...adjusted.tolerance, minSSIM: 0, maxPixelDiffRatio: 1, minPaletteSimilarity: 0 };
    return decide(true, true, true);
  }
  if (invariant.type === "image_layout" || invariant.type === "video_timeline") {
    adjusted.tolerance = { ...adjusted.tolerance, minPaletteSimilarity: 0 };
    return decide(true, enforceWcag, true);
  }
  if (invariant.type === "web_route") {
    adjusted.tolerance = stripPerceptualTolerances(adjusted.tolerance);
    return decide(true, enforceWcag, true);
  }
  if (mode === "structural") {
    if (invariant.type === "http") {
      delete adjusted.expected.jsonSubset;
      delete adjusted.expected.bodyExact;
      return decide(true, false, false);
    }
    if (invariant.type === "http_stream") {
      delete adjusted.expected.bodyExact;
      if (Array.isArray(adjusted.expected.orderedEvents)) {
        adjusted.expected.orderedEvents = adjusted.expected.orderedEvents.map((ev) => {
          const copy = { ...ev };
          delete copy.jsonSubset;
          delete copy.dataExact;
          return copy;
        });
      }
      if (isPlainRecord(adjusted.expected.terminalEvent)) {
        const copy = { ...adjusted.expected.terminalEvent };
        delete copy.jsonSubset;
        delete copy.dataExact;
        adjusted.expected.terminalEvent = copy;
      }
      return decide(true, false, false);
    }
    if (invariant.type === "ws_protocol" && Array.isArray(adjusted.input.steps)) {
      adjusted.input.steps = adjusted.input.steps.map((step) => {
        if (!isPlainRecord(step) || step.action !== "expect") return step;
        const copy = { ...step };
        delete copy.jsonSubset;
        delete copy.textExact;
        return copy as typeof step;
      });
      return decide(true, false, false);
    }
  }
  return decide(true, false, false);
}

export function formatPrettyWcagAudit(report: WcagContrastAuditReport, options?: { color?: boolean }): string {
  const color = Boolean(options?.color);
  const badge = report?.passed ? styleAnsi("PASS", `${ANSI.bold}${ANSI.green}`, color) : styleAnsi("FAIL", `${ANSI.bold}${ANSI.red}`, color);
  const levelLabel = cleanTerminal(report?.level) || "AA";
  const checked = safeInt(report?.checkedRegions);
  const tokens = report?.designTokens;
  const violations = Array.isArray(report?.violations) ? report.violations : [];
  const lines = [
    `${styleAnsi(`WCAG 2.1 ${levelLabel} Contrast Audit`, ANSI.bold, color)}: ${badge} (min ${safeFixed(report?.minRequiredRatio, 1)}:1, worst ${safeFixed(report?.worstContrastRatio, 2)}:1, checked ${checked} ${checked === 1 ? "region" : "regions"})`
  ];
  const bgHex = cleanTerminal(tokens?.background) || "#000000";
  const surfaceHex = cleanTerminal(tokens?.surface) || bgHex;
  const fgHex = cleanTerminal(tokens?.foreground) || bgHex;
  const themeLabel = cleanTerminal(tokens?.theme) || "light";
  const tokenParts = [`bg=${bgHex}`, `surface=${surfaceHex}`, `fg=${fgHex} (${safeFixed(tokens?.foregroundContrast, 2)}:1)`];
  const accentHex = cleanTerminal(tokens?.accent);
  if (accentHex) tokenParts.push(`accent=${accentHex}${tokens?.accentContrast !== null && tokens?.accentContrast !== undefined ? ` (${safeFixed(tokens.accentContrast, 2)}:1)` : ""}`);
  const mutedHex = cleanTerminal(tokens?.muted);
  if (mutedHex) tokenParts.push(`muted=${mutedHex}`);
  lines.push(`  ${styleAnsi(`Design Tokens [${themeLabel}]`, ANSI.cyan, color)}: ${tokenParts.join("  ")}`);

  if (violations.length === 0) {
    lines.push(`  ${styleAnsi("No contrast violations detected.", ANSI.dim, color)}`);
  } else {
    lines.push(`  ${styleAnsi(`Violations (${violations.length})`, ANSI.yellow, color)}:`);
    for (const v of violations) {
      const regionId = cleanTerminal(v?.regionId) || "region";
      const fg = cleanTerminal(v?.foregroundHex) || "#000000";
      const bg = cleanTerminal(v?.backgroundHex) || "#000000";
      const vLevel = cleanTerminal(v?.level) || levelLabel;
      const bx = safeInt(v?.bbox?.x), by = safeInt(v?.bbox?.y), bw = safeInt(v?.bbox?.w), bh = safeInt(v?.bbox?.h);
      lines.push(
        `  - [${regionId}] ${fg} on ${bg} -> ${styleAnsi(`${safeFixed(v?.contrastRatio, 2)}:1`, ANSI.red, color)} < ${safeFixed(v?.requiredRatio, 1)}:1 (${vLevel} ${v?.isLargeText ? "large" : "normal"}) @ (${bx},${by} ${bw}x${bh})`
      );
    }
  }
  return lines.join("\n");
}
