import fs from "node:fs";
import { VibecodeError, errorMessage } from "./errors.js";
import { PNG_SIG, decodePng, readImageDimensions, encodePng } from "./png.js";
import { loadSharp } from "./adapters.js";
import type {
  BBox,
  DecodedImage,
  LayoutRegion,
  MatchedRegion,
  PaletteEntry,
  RgbaImage,
  SharpLike,
  TypographyBand
} from "./types.js";

const MAX_SSIM_EDGE = 512;

export async function decodeImage(
  filePath: string,
  deps: { sharp?: SharpLike | null } = {}
): Promise<DecodedImage> {
  const buf = fs.readFileSync(filePath);
  const dims = readImageDimensions(buf);
  const hasPngSig = buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG);
  const looksLikePng = dims?.format === "png" || hasPngSig || /\.png$/i.test(filePath);
  let pngErr: unknown = null;
  if (dims?.format === "png" || hasPngSig) {
    try {
      const decoded = decodePng(buf);
      return { ...decoded, format: "png", backend: "png-native" };
    } catch (err: unknown) {
      pngErr = err;
    }
  }

  const explicitSharp = Object.prototype.hasOwnProperty.call(deps, "sharp") ? deps.sharp : undefined;
  const sharp = explicitSharp === null ? null : (explicitSharp || (await loadSharp(deps)));
  if (sharp) {
    try {
      const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return {
        width: info.width,
        height: info.height,
        data: new Uint8Array(data),
        format: dims?.format || "unknown",
        backend: "sharp"
      };
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      throw new VibecodeError("UNSUPPORTED_FORMAT", `Failed to decode image ${filePath}: ${errorMessage(err)}`);
    }
  }

  if (pngErr) throw pngErr;
  if (!dims) {
    throw new VibecodeError(
      "UNSUPPORTED_FORMAT",
      looksLikePng ? `Not a valid PNG image: ${filePath}` : `Unrecognized or corrupt image format: ${filePath}`
    );
  }

  throw new VibecodeError(
    "ADAPTER_MISSING",
    `Cannot decode ${dims.format} image without the optional 'sharp' adapter`,
    {
      adapter: "sharp",
      installHint: "npm install sharp",
      fallbackHint: "Convert the image to a non-interlaced 8-bit PNG to use the zero-dependency decoder.",
      details: dims
    }
  );
}

export function resizeRgba(img: RgbaImage, targetW: number, targetH: number): RgbaImage {
  const w = Math.max(1, Math.round(targetW));
  const h = Math.max(1, Math.round(targetH));
  if (w === img.width && h === img.height) {
    return { width: w, height: h, data: new Uint8Array(img.data) };
  }
  const out = new Uint8Array(w * h * 4);
  const scaleX = img.width / w;
  const scaleY = img.height / h;
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(img.height - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(img.height - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, fy - y0));
    for (let x = 0; x < w; x++) {
      const fx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(img.width - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(img.width - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, fx - x0));
      const o = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) {
        const p00 = img.data[(y0 * img.width + x0) * 4 + c];
        const p10 = img.data[(y0 * img.width + x1) * 4 + c];
        const p01 = img.data[(y1 * img.width + x0) * 4 + c];
        const p11 = img.data[(y1 * img.width + x1) * 4 + c];
        const top = p00 + (p10 - p00) * wx;
        const bottom = p01 + (p11 - p01) * wx;
        out[o + c] = Math.round(top + (bottom - top) * wy);
      }
    }
  }
  return { width: w, height: h, data: out };
}

export function toGray(img: RgbaImage): Uint8Array {
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    // Composite partially transparent pixels over white for stable luminance.
    const a = img.data[p + 3] / 255;
    const r = img.data[p] * a + 255 * (1 - a);
    const g = img.data[p + 1] * a + 255 * (1 - a);
    const b = img.data[p + 2] * a + 255 * (1 - a);
    out[i] = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
  }
  return out;
}

export function computeDHash(img: RgbaImage): string {
  const small = resizeRgba(img, 9, 8);
  const gray = toGray(small);
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = gray[y * 9 + x];
      const right = gray[y * 9 + x + 1];
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export function hammingDistanceHex(a: string, b: string): number {
  try {
    let x = BigInt("0x" + a) ^ BigInt("0x" + b);
    let count = 0;
    while (x > 0n) { count += Number(x & 1n); x >>= 1n; }
    return count;
  } catch {
    return 64;
  }
}

export function computeSSIM(imgA: RgbaImage, imgB: RgbaImage): { ssim: number; dimensionMismatch: boolean } {
  const dimensionMismatch = imgA.width !== imgB.width || imgA.height !== imgB.height;
  let a = imgA;
  let b = dimensionMismatch ? resizeRgba(imgB, imgA.width, imgA.height) : imgB;
  let w = a.width;
  let h = a.height;
  const maxEdge = Math.max(w, h);
  if (maxEdge > MAX_SSIM_EDGE) {
    const scale = MAX_SSIM_EDGE / maxEdge;
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
    a = resizeRgba(a, w, h);
    b = resizeRgba(b, w, h);
  }
  const ga = toGray(a);
  const gb = toGray(b);
  const C1 = 6.5025;
  const C2 = 58.5225;
  let total = 0;
  let weight = 0;
  for (let y = 0; y < h; y += 8) {
    for (let x = 0; x < w; x += 8) {
      const bw = Math.min(8, w - x);
      const bh = Math.min(8, h - y);
      const n = bw * bh;
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let yy = 0; yy < bh; yy++) {
        for (let xx = 0; xx < bw; xx++) {
          const va = ga[(y + yy) * w + x + xx];
          const vb = gb[(y + yy) * w + x + xx];
          sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb;
        }
      }
      const ma = sa / n;
      const mb = sb / n;
      const va = Math.max(0, saa / n - ma * ma);
      const vb = Math.max(0, sbb / n - mb * mb);
      const cov = sab / n - ma * mb;
      const ssim = ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      total += Math.max(0, Math.min(1, ssim)) * n;
      weight += n;
    }
  }
  return { ssim: Math.max(0, Math.min(1, weight > 0 ? total / weight : 1)), dimensionMismatch };
}

function rgbToYiq(r: number, g: number, b: number): { y: number; i: number; q: number } {
  return {
    y: 0.299 * r + 0.587 * g + 0.114 * b,
    i: 0.596 * r - 0.274 * g - 0.322 * b,
    q: 0.211 * r - 0.523 * g + 0.312 * b
  };
}

export function computePixelDiff(
  imgA: RgbaImage,
  imgB: RgbaImage,
  { colorDelta = 0.1 }: { colorDelta?: number } = {}
): {
  diffPixels: number;
  totalPixels: number;
  diffRatio: number;
  matchScore: number;
  dimensionMismatch: boolean;
  diffMask: RgbaImage;
} {
  const dimensionMismatch = imgA.width !== imgB.width || imgA.height !== imgB.height;
  const b = dimensionMismatch ? resizeRgba(imgB, imgA.width, imgA.height) : imgB;
  const totalPixels = imgA.width * imgA.height;
  const mask = new Uint8Array(totalPixels * 4);
  let diffPixels = 0;
  for (let i = 0, p = 0; i < totalPixels; i++, p += 4) {
    const ya = rgbToYiq(imgA.data[p], imgA.data[p + 1], imgA.data[p + 2]);
    const yb = rgbToYiq(b.data[p], b.data[p + 1], b.data[p + 2]);
    const dy = ya.y - yb.y;
    const di = ya.i - yb.i;
    const dq = ya.q - yb.q;
    const delta = Math.sqrt(dy * dy + di * di + dq * dq) / 255;
    if (delta > colorDelta) {
      diffPixels++;
      mask[p] = 255; mask[p + 1] = 0; mask[p + 2] = 0; mask[p + 3] = 255;
    } else {
      // lightweight grayscale of the reference for visual context
      const g = Math.round(ya.y);
      mask[p] = g; mask[p + 1] = g; mask[p + 2] = g; mask[p + 3] = 255;
    }
  }
  const diffRatio = totalPixels > 0 ? diffPixels / totalPixels : 0;
  return {
    diffPixels,
    totalPixels,
    diffRatio,
    matchScore: 1 - diffRatio,
    dimensionMismatch,
    diffMask: { width: imgA.width, height: imgA.height, data: mask }
  };
}

export function extractPalette(img: RgbaImage, k = 6): PaletteEntry[] {
  const counts = new Map<number, { count: number; r: number; g: number; b: number }>();
  const total = img.width * img.height;
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    if (img.data[p + 3] === 0) continue;
    const r = img.data[p], g = img.data[p + 1], b = img.data[p + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let entry = counts.get(key);
    if (!entry) { entry = { count: 0, r: 0, g: 0, b: 0 }; counts.set(key, entry); }
    entry.count++;
    entry.r += r; entry.g += g; entry.b += b;
  }
  const entries = [...counts.values()].sort((a, b) => b.count - a.count).slice(0, Math.max(1, k));
  const denom = entries.reduce((sum, e) => sum + e.count, 0) || 1;
  return entries.map((e) => {
    const r = Math.round(e.r / e.count);
    const g = Math.round(e.g / e.count);
    const b = Math.round(e.b / e.count);
    const hex = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
    return { hex, weight: e.count / denom };
  });
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return { r: 0, g: 0, b: 0 };
  const v = parseInt(m[1], 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

const MAX_COLOR_DIST = Math.sqrt(3 * 255 * 255);

export function comparePalettes(
  palA: readonly PaletteEntry[] | null | undefined,
  palB: readonly PaletteEntry[] | null | undefined
): number {
  if (!palA?.length && !palB?.length) return 1;
  if (!palA?.length || !palB?.length) return 0;
  const oneWay = (from: readonly PaletteEntry[], to: readonly PaletteEntry[]): number => {
    let score = 0;
    for (const a of from) {
      const ca = hexToRgb(a.hex);
      let best = 0;
      for (const b of to) {
        const cb = hexToRgb(b.hex);
        const d = Math.sqrt((ca.r - cb.r) ** 2 + (ca.g - cb.g) ** 2 + (ca.b - cb.b) ** 2);
        best = Math.max(best, 1 - d / MAX_COLOR_DIST);
      }
      score += a.weight * best;
    }
    return score;
  };
  return Math.max(0, Math.min(1, (oneWay(palA, palB) + oneWay(palB, palA)) / 2));
}

function edgeProfiles(
  gray: Uint8Array,
  W: number,
  _H: number,
  x0: number,
  y0: number,
  w: number,
  h: number
): { v: Float64Array; h: Float64Array } {
  const v = new Float64Array(w);
  const hprof = new Float64Array(h);
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const dx = x + 1 < x0 + w ? Math.abs(gray[y * W + x] - gray[y * W + x + 1]) : 0;
      const dy = y + 1 < y0 + h ? Math.abs(gray[y * W + x] - gray[(y + 1) * W + x]) : 0;
      const e = dx + dy;
      v[x - x0] += e;
      hprof[y - y0] += e;
    }
  }
  return { v, h: hprof };
}

function splitByGaps(profile: Float64Array, minSegFrac = 0.06): Array<[number, number]> {
  const n = profile.length;
  if (n < 4) return [[0, n]];
  let max = 0;
  for (const v of profile) if (v > max) max = v;
  if (max <= 0) return [[0, n]];
  const threshold = max * 0.08;
  const minGap = Math.max(2, Math.round(n * 0.02));
  const minSeg = Math.max(4, Math.round(n * minSegFrac));
  const segs: Array<[number, number]> = [];
  let start = 0;
  let i = 0;
  while (i < n) {
    if (profile[i] < threshold) {
      let j = i;
      while (j < n && profile[j] < threshold) j++;
      if (j - i >= minGap) {
        const end = i;
        if (end - start >= minSeg) segs.push([start, end]);
        start = j;
      }
      i = j;
    } else {
      i++;
    }
  }
  if (n - start >= minSeg) segs.push([start, n]);
  return segs.length > 1 ? segs : [[0, n]];
}

function classifyLayoutRegion(
  gray: Uint8Array,
  W: number,
  H: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  bbox: BBox
): NonNullable<LayoutRegion["kind"]> {
  const rx0 = Math.max(0, Math.min(W, Math.floor(x0)));
  const ry0 = Math.max(0, Math.min(H, Math.floor(y0)));
  const rx1 = Math.max(rx0, Math.min(W, Math.round(x0 + rw)));
  const ry1 = Math.max(ry0, Math.min(H, Math.round(y0 + rh)));

  let edgeH = 0;
  let edgeV = 0;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      const val = gray[y * W + x];
      sum += val;
      sumSq += val * val;
      count++;
      if (y + 1 < ry1) edgeH += Math.abs(val - gray[(y + 1) * W + x]);
      if (x + 1 < rx1) edgeV += Math.abs(val - gray[y * W + x + 1]);
    }
  }
  const mean = count > 0 ? sum / count : 0;
  const variance = count > 0 ? Math.max(0, sumSq / count - mean * mean) : 0;

  const { y, w, h } = bbox;
  const aspect = w / Math.max(h, 1e-4);

  if (((y <= 0.14 || y + h >= 0.86) && h <= 0.18 && w >= 0.4) || (w <= 0.2 && h >= 0.5)) {
    return "ui_chrome";
  }
  if ((aspect >= 2.2 && h <= 0.35) || (variance > 0 && edgeV > 0 && edgeH / edgeV >= 1.25 && h <= 0.4 && w >= 0.25)) {
    return "text_band";
  }
  return "media_block";
}

export function extractLayoutRegions(img: RgbaImage, { maxDepth = 3 }: { maxDepth?: number } = {}): LayoutRegion[] {
  const maxEdge = 96;
  const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
  const small = scale < 1 ? resizeRgba(img, Math.round(img.width * scale), Math.round(img.height * scale)) : img;
  const gray = toGray(small);
  const regions: Array<{ bbox: BBox; kind: NonNullable<LayoutRegion["kind"]> }> = [];
  const W = small.width;
  const H = small.height;

  const push = (x: number, y: number, w: number, h: number): void => {
    if (regions.length >= 12) return;
    const bbox: BBox = { x: x / W, y: y / H, w: w / W, h: h / H };
    regions.push({ bbox, kind: classifyLayoutRegion(gray, W, H, x, y, w, h, bbox) });
  };

  const recurse = (x: number, y: number, w: number, h: number, depth: number): void => {
    if (regions.length >= 12) return;
    if (depth >= maxDepth || w < W * 0.08 || h < H * 0.08) { push(x, y, w, h); return; }
    const prof = edgeProfiles(gray, W, H, x, y, w, h);
    const hSegs = splitByGaps(prof.h);
    const vSegs = splitByGaps(prof.v);
    if (hSegs.length > 1) {
      for (const [sy, ey] of hSegs) recurse(x, y + sy, w, ey - sy, depth + 1);
      return;
    }
    if (vSegs.length > 1) {
      for (const [sx, ex] of vSegs) recurse(x + sx, y, ex - sx, h, depth + 1);
      return;
    }
    push(x, y, w, h);
  };

  recurse(0, 0, W, H, 0);
  if (regions.length === 0) {
    const bbox: BBox = { x: 0, y: 0, w: 1, h: 1 };
    regions.push({ bbox, kind: classifyLayoutRegion(gray, W, H, 0, 0, W, H, bbox) });
  }
  return regions.map((r, i) => ({ id: `r-${i}`, bbox: r.bbox, kind: r.kind }));
}

export function compareRegionsIoU(
  regA: readonly LayoutRegion[] | null | undefined,
  regB: readonly LayoutRegion[] | null | undefined
): { meanIoU: number; matched: MatchedRegion[] } {
  const a = regA || [];
  const b = regB || [];
  if (a.length === 0 && b.length === 0) return { meanIoU: 1, matched: [] };
  const pairs: Array<{ ra: LayoutRegion; rb: LayoutRegion; iou: number }> = [];
  for (const ra of a) {
    for (const rb of b) pairs.push({ ra, rb, iou: bboxIoU(ra.bbox, rb.bbox) });
  }
  pairs.sort((x, y) => y.iou - x.iou);
  const usedA = new Set<string>();
  const usedB = new Set<string>();
  const matched: MatchedRegion[] = [];
  let sum = 0;
  for (const p of pairs) {
    if (usedA.has(p.ra.id) || usedB.has(p.rb.id)) continue;
    usedA.add(p.ra.id);
    usedB.add(p.rb.id);
    matched.push({ refId: p.ra.id, candId: p.rb.id, iou: p.iou });
    sum += p.iou;
  }
  const denom = Math.max(a.length, b.length);
  return { meanIoU: denom > 0 ? sum / denom : 1, matched };
}

export function bboxIoU(a: BBox | null | undefined, b: BBox | null | undefined): number {
  if (!a || !b) return 0;
  const ax2 = a.x + a.w, ay2 = a.y + a.h;
  const bx2 = b.x + b.w, by2 = b.y + b.h;
  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export function estimateTypographyBands(img: RgbaImage): TypographyBand[] {
  const maxW = 240;
  const scale = Math.min(1, maxW / img.width);
  const small = scale < 1 ? resizeRgba(img, Math.round(img.width * scale), img.height ? Math.round(img.height * scale) : img.height) : img;
  const gray = toGray(small);
  const W = small.width, H = small.height;
  const energy = new Float64Array(H);
  for (let y = 0; y < H; y++) {
    let sum = 0;
    for (let x = 0; x < W - 1; x++) sum += Math.abs(gray[y * W + x] - gray[y * W + x + 1]);
    energy[y] = sum;
  }
  let mean = 0;
  for (const e of energy) mean += e;
  mean /= H || 1;
  let variance = 0;
  for (const e of energy) variance += (e - mean) ** 2;
  variance /= H || 1;
  const std = Math.sqrt(variance);
  const threshold = mean + std * 0.25;
  const bands: Array<[number, number]> = [];
  let start = -1;
  for (let y = 0; y < H; y++) {
    const active = energy[y] > threshold;
    if (active && start < 0) start = y;
    if (!active && start >= 0) {
      if (y - start >= 2) bands.push([start, y]);
      start = -1;
    }
  }
  if (start >= 0 && H - start >= 2) bands.push([start, H]);
  const groups = new Map<TypographyBand["level"], { total: number; count: number }>();
  const pxScale = scale < 1 ? 1 / scale : 1;
  for (const [s, e] of bands) {
    const heightPx = Math.round((e - s) * pxScale);
    let level: TypographyBand["level"];
    if (heightPx >= 36) level = "display";
    else if (heightPx >= 20) level = "heading";
    else if (heightPx >= 11) level = "body";
    else level = "caption";
    const g = groups.get(level) || { total: 0, count: 0 };
    g.total += heightPx;
    g.count++;
    groups.set(level, g);
  }
  const order: TypographyBand["level"][] = ["display", "heading", "body", "caption"];
  return order
    .filter((level) => groups.has(level))
    .map((level) => {
      const g = groups.get(level)!;
      return { level, estimatedHeightPx: Math.round(g.total / g.count), bandCount: g.count };
    });
}

export function writeDiffPng(diffMask: RgbaImage, filePath: string): Buffer {
  const png = encodePng(diffMask);
  fs.writeFileSync(filePath, png);
  return png;
}
