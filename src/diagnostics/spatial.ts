/**
 * Zero-dependency spatial visual diagnostics: 3x3 quadrant pixel-diff heatmaps
 * and bounding-box shift vector extraction.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bboxIoU, compareRegionsIoU, decodeImage, resizeRgba } from "../core/visual.js";
import type { BBox, LayoutRegion, MatchedRegion, RgbaImage } from "../core/types.js";

export type SpatialQuadrantId =
  | "top-left"
  | "top-center"
  | "top-right"
  | "middle-left"
  | "middle-center"
  | "middle-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export interface SpatialCell {
  id: SpatialQuadrantId;
  row: 0 | 1 | 2;
  col: 0 | 1 | 2;
  diffRatio: number;
  meanColorDelta: number;
  changedPixels: number;
  totalPixels: number;
}

export interface SpatialHeatmapResult {
  width: number;
  height: number;
  cells: SpatialCell[];
  hottestQuadrants: SpatialQuadrantId[];
  overallDiffRatio: number;
  asciiGrid: string;
  summary: string;
}

export interface SpatialHeatmapOptions {
  channelDeltaThreshold?: number;
  maxEdge?: number;
}

export interface BBoxShiftVector {
  refId: string;
  candId: string;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  magnitudePx: number;
  iou: number;
  direction: string;
}

const DEFAULT_CHANNEL_DELTA_THRESHOLD = 16;
const DEFAULT_MAX_EDGE = 512;
const MAX_ALLOWED_EDGE = 4096;
const MAX_INPUT_PIXELS = 64 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_BBOX_REGIONS = 256;
const GENERIC_REGION_ID_RE = /^r-\d+$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;
const DRIVE_RELATIVE_PATH_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const HOLDOUT_FILE_RE = /(?:^|[\\/_])holdouts?(?:-[a-z0-9._-]+)?\.json(?:$|[?#:,;])|\bholdouts?(?:-[a-z0-9._-]+)?\.json\b/i;

const QUADRANTS: ReadonlyArray<{ id: SpatialQuadrantId; short: string; row: 0 | 1 | 2; col: 0 | 1 | 2 }> = [
  { id: "top-left", short: "TL", row: 0, col: 0 },
  { id: "top-center", short: "TC", row: 0, col: 1 },
  { id: "top-right", short: "TR", row: 0, col: 2 },
  { id: "middle-left", short: "ML", row: 1, col: 0 },
  { id: "middle-center", short: "MC", row: 1, col: 1 },
  { id: "middle-right", short: "MR", row: 1, col: 2 },
  { id: "bottom-left", short: "BL", row: 2, col: 0 },
  { id: "bottom-center", short: "BC", row: 2, col: 1 },
  { id: "bottom-right", short: "BR", row: 2, col: 2 }
];

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 10000) / 10000;
  return r === 0 ? 0 : r;
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const r = Math.round(value * 100) / 100;
  return r === 0 ? 0 : r;
}

function formatDeltaNum(value: number): string {
  const abs = Math.abs(round2(value));
  return Number.isInteger(abs) ? String(abs) : String(abs);
}

function buildAsciiGrid(cells: readonly SpatialCell[]): string {
  const rows: string[] = [];
  for (let row = 0; row < 3; row++) {
    const cols: string[] = [];
    for (let col = 0; col < 3; col++) {
      const idx = row * 3 + col;
      const pct = `${(cells[idx].diffRatio * 100).toFixed(1)}%`.padStart(5, " ");
      cols.push(`[${QUADRANTS[idx].short} ${pct}]`);
    }
    rows.push(cols.join(" "));
  }
  return rows.join("\n");
}

function buildSummary(cells: readonly SpatialCell[], hottest: readonly SpatialQuadrantId[], overallDiffRatio: number): string {
  if (hottest.length === 0 || overallDiffRatio <= 0) {
    return "No pixel differences detected across 3x3 quadrants.";
  }
  const byId = new Map<SpatialQuadrantId, SpatialCell>();
  for (const c of cells) byId.set(c.id, c);
  const topDesc = hottest
    .map((id) => {
      const cell = byId.get(id);
      const pct = cell ? (cell.diffRatio * 100).toFixed(1) : "0.0";
      return `${id} (${pct}%)`;
    })
    .join(", ");
  return `Overall diff ${(overallDiffRatio * 100).toFixed(1)}%; hottest quadrants: ${topDesc}.`;
}

function isSameOrInsideDir(baseDir: string, targetPath: string): boolean {
  const normBase = process.platform === "win32" ? baseDir.toLowerCase() : baseDir;
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const rel = path.relative(normBase, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel));
}

function isVaultOrHoldoutPath(rawOrReal: string): boolean {
  if (rawOrReal.toLowerCase().includes(".vibecode-vault") || HOLDOUT_FILE_RE.test(rawOrReal)) {
    return true;
  }
  const defaultVault = path.join(os.homedir(), ".vibecode-vault");
  if (isSameOrInsideDir(defaultVault, rawOrReal)) return true;
  try {
    if (fs.existsSync(defaultVault) && isSameOrInsideDir(fs.realpathSync(defaultVault), rawOrReal)) {
      return true;
    }
  } catch {
    // ignore inaccessible default vault
  }
  const envVault = process.env.VIBECODE_VAULT_DIR?.trim();
  if (envVault) {
    const vaultAbs = path.resolve(envVault);
    if (isSameOrInsideDir(vaultAbs, rawOrReal)) return true;
    try {
      if (fs.existsSync(vaultAbs) && isSameOrInsideDir(fs.realpathSync(vaultAbs), rawOrReal)) {
        return true;
      }
    } catch {
      // ignore inaccessible env vault
    }
  }
  return false;
}

function isSafeDirectImagePath(filePath: unknown): filePath is string {
  if (typeof filePath !== "string") return false;
  if (UNSAFE_PATH_CHARS_RE.test(filePath)) return false;
  const raw = filePath.trim();
  if (!raw) return false;
  if (UNC_OR_DEVICE_PATH_RE.test(raw) || DRIVE_RELATIVE_PATH_RE.test(raw)) return false;
  if (process.platform !== "win32" && (WINDOWS_DRIVE_PATH_RE.test(raw) || raw.startsWith("\\"))) return false;
  if (raw.includes("\\")) {
    const posixNorm = path.posix.normalize(raw.replace(/\\/g, "/"));
    if (posixNorm === ".." || posixNorm.startsWith("../")) return false;
  }
  if (isVaultOrHoldoutPath(raw)) return false;
  return true;
}

function isValidRgbaImage(img: RgbaImage | null | undefined): img is RgbaImage {
  if (!img || typeof img !== "object") return false;
  if (!Number.isSafeInteger(img.width) || !Number.isSafeInteger(img.height)) return false;
  if (img.width <= 0 || img.height <= 0) return false;
  if (img.width * img.height > MAX_INPUT_PIXELS) return false;
  if (!(img.data instanceof Uint8Array)) return false;
  return img.data.length >= img.width * img.height * 4;
}

export function computeSpatialQuadrantHeatmap(
  refImg: RgbaImage,
  candImg: RgbaImage,
  options: SpatialHeatmapOptions = {}
): SpatialHeatmapResult {
  const opts = options && typeof options === "object" ? options : {};
  const threshold =
    typeof opts.channelDeltaThreshold === "number" &&
    Number.isFinite(opts.channelDeltaThreshold) &&
    opts.channelDeltaThreshold >= 0
      ? opts.channelDeltaThreshold
      : DEFAULT_CHANNEL_DELTA_THRESHOLD;
  const maxEdge =
    typeof opts.maxEdge === "number" && Number.isFinite(opts.maxEdge) && opts.maxEdge >= 3
      ? Math.min(MAX_ALLOWED_EDGE, Math.floor(opts.maxEdge))
      : DEFAULT_MAX_EDGE;

  if (!isValidRgbaImage(refImg) || !isValidRgbaImage(candImg)) {
    const emptyCells: SpatialCell[] = QUADRANTS.map((q) => ({
      id: q.id,
      row: q.row,
      col: q.col,
      diffRatio: 0,
      meanColorDelta: 0,
      changedPixels: 0,
      totalPixels: 0
    }));
    return {
      width: 0,
      height: 0,
      cells: emptyCells,
      hottestQuadrants: [],
      overallDiffRatio: 0,
      asciiGrid: buildAsciiGrid(emptyCells),
      summary: "No pixel differences detected across 3x3 quadrants."
    };
  }

  let w = refImg.width;
  let h = refImg.height;
  const edge = Math.max(w, h);
  if (edge > maxEdge) {
    const scale = maxEdge / edge;
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }

  const ref = refImg.width === w && refImg.height === h ? refImg : resizeRgba(refImg, w, h);
  const cand = candImg.width === w && candImg.height === h ? candImg : resizeRgba(candImg, w, h);

  const changedCounts = new Uint32Array(9);
  const totalCounts = new Uint32Array(9);
  const deltaSums = new Float64Array(9);
  let totalChanged = 0;
  const totalPixels = w * h;

  const refData = ref.data;
  const candData = cand.data;

  for (let y = 0; y < h; y++) {
    const row = Math.min(2, Math.floor((y * 3) / h));
    const rowOffset = row * 3;
    const pixelRow = y * w;
    for (let x = 0; x < w; x++) {
      const col = Math.min(2, Math.floor((x * 3) / w));
      const idx = rowOffset + col;
      const p = (pixelRow + x) * 4;

      const dr = Math.abs(refData[p] - candData[p]);
      const dg = Math.abs(refData[p + 1] - candData[p + 1]);
      const db = Math.abs(refData[p + 2] - candData[p + 2]);
      const da = Math.abs(refData[p + 3] - candData[p + 3]);

      const maxChannelDelta = Math.max(dr, dg, db, da);
      const rgbAvg = (dr + dg + db) / 3;
      const normDelta = (da > 0 ? Math.max(rgbAvg, da) : rgbAvg) / 255;

      totalCounts[idx]++;
      deltaSums[idx] += normDelta;
      if (maxChannelDelta > threshold) {
        changedCounts[idx]++;
        totalChanged++;
      }
    }
  }

  const cells: SpatialCell[] = QUADRANTS.map((q, idx) => {
    const total = totalCounts[idx];
    const changed = changedCounts[idx];
    return {
      id: q.id,
      row: q.row,
      col: q.col,
      diffRatio: total > 0 ? round4(changed / total) : 0,
      meanColorDelta: total > 0 ? round4(deltaSums[idx] / total) : 0,
      changedPixels: changed,
      totalPixels: total
    };
  });

  const hottestQuadrants = cells
    .filter((c) => c.changedPixels > 0)
    .sort((a, b) => {
      if (b.diffRatio !== a.diffRatio) return b.diffRatio - a.diffRatio;
      if (b.meanColorDelta !== a.meanColorDelta) return b.meanColorDelta - a.meanColorDelta;
      return a.row * 3 + a.col - (b.row * 3 + b.col);
    })
    .slice(0, 3)
    .map((c) => c.id);

  const overallDiffRatio = totalPixels > 0 ? round4(totalChanged / totalPixels) : 0;
  const asciiGrid = buildAsciiGrid(cells);
  const summary = buildSummary(cells, hottestQuadrants, overallDiffRatio);

  return {
    width: w,
    height: h,
    cells,
    hottestQuadrants,
    overallDiffRatio,
    asciiGrid,
    summary
  };
}

export async function computeSpatialHeatmapFromFiles(
  refPath: string,
  candPath: string,
  options: SpatialHeatmapOptions = {}
): Promise<SpatialHeatmapResult | null> {
  if (!isSafeDirectImagePath(refPath) || !isSafeDirectImagePath(candPath)) return null;
  try {
    const refResolved = path.resolve(refPath.trim());
    const candResolved = path.resolve(candPath.trim());
    const refStat = fs.statSync(refResolved);
    const candStat = fs.statSync(candResolved);
    if (!refStat.isFile() || !candStat.isFile()) return null;
    if (refStat.size <= 0 || refStat.size > MAX_IMAGE_FILE_BYTES) return null;
    if (candStat.size <= 0 || candStat.size > MAX_IMAGE_FILE_BYTES) return null;
    const realRef = fs.realpathSync(refResolved);
    const realCand = fs.realpathSync(candResolved);
    if (isVaultOrHoldoutPath(realRef) || isVaultOrHoldoutPath(realCand)) return null;
    const [refImg, candImg] = await Promise.all([decodeImage(realRef), decodeImage(realCand)]);
    return computeSpatialQuadrantHeatmap(refImg, candImg, options);
  } catch {
    return null;
  }
}

function formatShiftDirection(dx: number, dy: number, dw: number, dh: number): string {
  const parts: string[] = [];
  const eps = 1e-6;
  if (dx > eps) parts.push(`right +${formatDeltaNum(dx)}px`);
  else if (dx < -eps) parts.push(`left -${formatDeltaNum(dx)}px`);

  if (dy > eps) parts.push(`down +${formatDeltaNum(dy)}px`);
  else if (dy < -eps) parts.push(`up -${formatDeltaNum(dy)}px`);

  if (dw > eps) parts.push(`wider +${formatDeltaNum(dw)}px`);
  else if (dw < -eps) parts.push(`narrower -${formatDeltaNum(dw)}px`);

  if (dh > eps) parts.push(`taller +${formatDeltaNum(dh)}px`);
  else if (dh < -eps) parts.push(`shorter -${formatDeltaNum(dh)}px`);

  return parts.length > 0 ? parts.join(", ") : "unchanged";
}

function isValidBBox(box: BBox | null | undefined): box is BBox {
  return (
    box !== null &&
    typeof box === "object" &&
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.w) &&
    Number.isFinite(box.h) &&
    box.w >= 0 &&
    box.h >= 0
  );
}

function buildAutoMatches(
  refRegions: readonly LayoutRegion[],
  candRegions: readonly LayoutRegion[]
): MatchedRegion[] {
  const matched: MatchedRegion[] = [];
  const usedRef = new Set<string>();
  const usedCand = new Set<string>();
  const candById = new Map<string, LayoutRegion>();
  for (const c of candRegions) {
    if (!candById.has(c.id)) candById.set(c.id, c);
  }

  // Prefer semantic ID matching when IDs are not generic auto-generated r-<n> labels.
  for (const r of refRegions) {
    if (GENERIC_REGION_ID_RE.test(r.id)) continue;
    const c = candById.get(r.id);
    if (!c || usedCand.has(c.id)) continue;
    usedRef.add(r.id);
    usedCand.add(c.id);
    matched.push({ refId: r.id, candId: c.id, iou: bboxIoU(r.bbox, c.bbox) });
  }

  const remRef = refRegions.filter((r) => !usedRef.has(r.id));
  const remCand = candRegions.filter((c) => !usedCand.has(c.id));
  if (remRef.length > 0 && remCand.length > 0) {
    const cmp = compareRegionsIoU(remRef, remCand);
    matched.push(...cmp.matched);
  }
  return matched;
}

export function computeBBoxShiftVectors(
  refRegions: readonly LayoutRegion[],
  candRegions: readonly LayoutRegion[],
  matches?: readonly MatchedRegion[]
): BBoxShiftVector[] {
  if (!Array.isArray(refRegions) || !Array.isArray(candRegions)) return [];
  if (refRegions.length === 0 || candRegions.length === 0) return [];

  const refById = new Map<string, LayoutRegion>();
  for (const r of refRegions) {
    if (refById.size >= MAX_BBOX_REGIONS) break;
    if (r && typeof r === "object" && typeof r.id === "string" && r.id.length > 0 && isValidBBox(r.bbox)) {
      refById.set(r.id, r);
    }
  }
  const candById = new Map<string, LayoutRegion>();
  for (const c of candRegions) {
    if (candById.size >= MAX_BBOX_REGIONS) break;
    if (c && typeof c === "object" && typeof c.id === "string" && c.id.length > 0 && isValidBBox(c.bbox)) {
      candById.set(c.id, c);
    }
  }
  if (refById.size === 0 || candById.size === 0) return [];

  const pairs =
    Array.isArray(matches) && matches.length > 0
      ? matches
      : buildAutoMatches([...refById.values()], [...candById.values()]);

  const vectors: BBoxShiftVector[] = [];
  for (const pair of pairs) {
    if (!pair || typeof pair !== "object" || typeof pair.refId !== "string" || typeof pair.candId !== "string") {
      continue;
    }
    const ref = refById.get(pair.refId);
    const cand = candById.get(pair.candId);
    if (!ref || !cand) continue;

    const dx = round2(cand.bbox.x - ref.bbox.x);
    const dy = round2(cand.bbox.y - ref.bbox.y);
    const dw = round2(cand.bbox.w - ref.bbox.w);
    const dh = round2(cand.bbox.h - ref.bbox.h);
    const magnitudePx = round2(Math.hypot(dx, dy));
    const rawIou = typeof pair.iou === "number" && Number.isFinite(pair.iou) ? pair.iou : bboxIoU(ref.bbox, cand.bbox);
    const iou = round4(Math.max(0, Math.min(1, Number.isFinite(rawIou) ? rawIou : 0)));
    const direction = formatShiftDirection(dx, dy, dw, dh);

    vectors.push({
      refId: ref.id,
      candId: cand.id,
      dx,
      dy,
      dw,
      dh,
      magnitudePx,
      iou,
      direction
    });
  }

  vectors.sort((a, b) => {
    if (b.magnitudePx !== a.magnitudePx) return b.magnitudePx - a.magnitudePx;
    const sizeDeltaDiff = Math.abs(b.dw) + Math.abs(b.dh) - (Math.abs(a.dw) + Math.abs(a.dh));
    if (sizeDeltaDiff !== 0) return sizeDeltaDiff;
    return a.iou - b.iou;
  });

  return vectors;
}
