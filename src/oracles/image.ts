import fs from "node:fs";
import path from "node:path";
import { VibecodeError } from "../core/errors.js";
import { artifactPath, ensureDir } from "../core/store.js";
import { readImageDimensions } from "../core/png.js";
import {
  decodeImage,
  computeSSIM,
  computePixelDiff,
  computeDHash,
  hammingDistanceHex,
  extractPalette,
  comparePalettes,
  extractLayoutRegions,
  compareRegionsIoU,
  writeDiffPng
} from "../core/visual.js";
import { loadPlaywright } from "../core/adapters.js";
import type {
  DecodedImage,
  ImageDimensionsExpected,
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  RgbaImage,
  VerifyDeps
} from "../core/types.js";

function assertValidPngHeaderIfPng(filePath: string): void {
  if (path.extname(filePath).toLowerCase() !== ".png") return;
  const dims = readImageDimensions(fs.readFileSync(filePath));
  if (!dims || dims.format !== "png" || !(dims.width > 0 && dims.height > 0)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Corrupt or invalid PNG image: ${path.basename(filePath)}`);
  }
}

function resolveReference(invariant: Invariant, ctx: OracleContext): { refKey: string; rel: string; abs: string } {
  const refKey = invariant.input?.referenceArtifact;
  if (!refKey) throw new VibecodeError("CONTRACT_INVALID", `Invariant ${invariant.id} missing input.referenceArtifact`);
  const files = ctx.contract?.artifacts?.files || {};
  const rel = files[refKey];
  if (!rel) throw new VibecodeError("CONTRACT_INVALID", `Reference artifact ${refKey} not found in contract.artifacts.files`);
  const abs = artifactPath(rel, ctx.cwd);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Reference artifact missing on disk: ${rel}`);
  }
  return { refKey, rel, abs };
}

async function captureUrlScreenshot(url: string, ctx: OracleContext, deps: VerifyDeps): Promise<string> {
  const explicitPw = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  const pw = explicitPw === null ? null : (explicitPw || (await loadPlaywright(deps)));
  if (!pw) {
    throw new VibecodeError(
      "ADAPTER_MISSING",
      "Cannot capture URL target as image without Playwright",
      {
        adapter: "playwright",
        installHint: "npm install -D playwright && npx playwright install chromium",
        fallbackHint: "Provide a PNG screenshot path as --target instead of a URL."
      }
    );
  }
  const browser = await pw.chromium.launch({ headless: true });
  try {
    const viewport = ctx.viewport || { width: 1280, height: 720 };
    const page = await browser.newPage({ viewport });
    await page.goto(url, { waitUntil: "networkidle", timeout: 15000 });
    const outDir = path.join(ctx.cacheDir || path.join(ctx.cwd || process.cwd(), ".vibecode", "cache"), "captures");
    ensureDir(outDir);
    const outPath = path.join(outDir, `${invariantSafeName(ctx.currentInvariantId || "capture")}.png`);
    await page.screenshot({ path: outPath, fullPage: false });
    return outPath;
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
  }
}

function invariantSafeName(id: string): string {
  return String(id).replace(/[^A-Za-z0-9_.-]+/g, "-");
}

async function resolveCandidatePath(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<string> {
  const target = ctx.target;
  if (!target) throw new VibecodeError("TARGET_MISSING", "Missing --target <image-path-or-url> for image verification.");
  if (/^https?:\/\//i.test(target)) {
    const resolvedUrl =
      typeof invariant.input?.urlPath === "string"
        ? new URL(invariant.input.urlPath, target).toString()
        : target;
    return captureUrlScreenshot(resolvedUrl, { ...ctx, currentInvariantId: invariant.id }, deps);
  }
  const abs = path.resolve(ctx.cwd || process.cwd(), target);
  if (!fs.existsSync(abs)) throw new VibecodeError("TARGET_MISSING", `Target image not found: ${target}`);
  if (fs.statSync(abs).isDirectory()) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Target image path is a directory: ${target}`);
  }
  return abs;
}

function writeDiffArtifact(diffMask: RgbaImage, invariant: Invariant, ctx: OracleContext): string {
  const cacheDir = ctx.cacheDir || path.join(ctx.cwd || process.cwd(), ".vibecode", "cache");
  const diffDir = path.join(cacheDir, "diffs");
  ensureDir(diffDir);
  const file = path.join(diffDir, `${invariantSafeName(invariant.id)}.png`);
  writeDiffPng(diffMask, file);
  return path.relative(ctx.cwd || process.cwd(), file).replace(/\\/g, "/");
}

function checkDimensions(
  expectedDims: ImageDimensionsExpected | undefined,
  actualDims: { width: number; height: number } | null | undefined
): string[] {
  if (!expectedDims) return [];
  const failures: string[] = [];
  if (!actualDims || !(actualDims.width > 0 && actualDims.height > 0)) {
    failures.push(`invalid image dimensions ${actualDims?.width}x${actualDims?.height}`);
    return failures;
  }
  if (typeof expectedDims.width === "number" && expectedDims.width !== actualDims.width) {
    failures.push(`width expected ${expectedDims.width}, got ${actualDims.width}`);
  }
  if (typeof expectedDims.height === "number" && expectedDims.height !== actualDims.height) {
    failures.push(`height expected ${expectedDims.height}, got ${actualDims.height}`);
  }
  if (typeof expectedDims.aspectRatioTolerance === "number") {
    const expectedRatio =
      typeof expectedDims.aspectRatio === "number" && expectedDims.aspectRatio > 0
        ? expectedDims.aspectRatio
        : typeof expectedDims.width === "number" &&
            expectedDims.width > 0 &&
            typeof expectedDims.height === "number" &&
            expectedDims.height > 0
          ? expectedDims.width / expectedDims.height
          : null;
    if (expectedRatio !== null) {
      const actualRatio = actualDims.width / actualDims.height;
      if (Math.abs(expectedRatio - actualRatio) > expectedDims.aspectRatioTolerance) {
        failures.push(`aspectRatio delta ${Math.abs(expectedRatio - actualRatio).toFixed(4)} > ${expectedDims.aspectRatioTolerance}`);
      }
    }
  }
  return failures;
}

async function decodeCached(filePath: string, ctx: OracleContext, deps: VerifyDeps): Promise<DecodedImage> {
  if (!ctx?.runtimeCache || Object.keys(deps || {}).length > 0) {
    return decodeImage(filePath, deps);
  }
  const st = fs.statSync(filePath);
  const key = `img:${filePath}:${st.size}:${st.mtimeMs}`;
  const cached = ctx.runtimeCache[key] as DecodedImage | undefined;
  if (!cached) {
    const decoded = await decodeImage(filePath, deps);
    ctx.runtimeCache[key] = decoded;
    return decoded;
  }
  return cached;
}

function toRelativeArtifactPath(filePath: string, ctx: OracleContext): string {
  return path.relative(ctx.cwd || process.cwd(), filePath).replace(/\\/g, "/");
}

async function verifyLayout(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  const { abs: refPath } = resolveReference(invariant, ctx);
  const candPath = await resolveCandidatePath(invariant, ctx, deps);
  const referencePath = toRelativeArtifactPath(refPath, ctx);
  const candidatePath = toRelativeArtifactPath(candPath, ctx);
  assertValidPngHeaderIfPng(refPath);
  assertValidPngHeaderIfPng(candPath);
  const expected = invariant.expected || {};
  const tolerance = invariant.tolerance || {};

  const expectedPalette = Array.isArray(expected.palette) ? expected.palette : [];
  const expectedRegions = Array.isArray(expected.regions) ? expected.regions : [];
  const hasPalette = expectedPalette.length > 0;
  const hasRegions = expectedRegions.length > 0;
  const needsPixels = Boolean(expected.nonBlank) || hasPalette || hasRegions;

  if (!needsPixels) {
    const refDims = readImageDimensions(fs.readFileSync(refPath));
    const candDims = readImageDimensions(fs.readFileSync(candPath));
    if (refDims && candDims && candDims.width > 0 && candDims.height > 0) {
      const failures = checkDimensions(expected.dimensions, { width: candDims.width, height: candDims.height });
      const metrics: Record<string, unknown> = {
        reference: { width: refDims.width, height: refDims.height },
        candidate: { width: candDims.width, height: candDims.height },
        referencePath,
        candidatePath,
        ...(failures.length ? { dimensionMismatch: true } : {})
      };
      return { status: failures.length ? "fail" : "pass", score: failures.length ? 0 : 1, failures, metrics };
    }
  }

  // Let decode errors (notably ADAPTER_MISSING) propagate so the dispatcher can mark skipped.
  const refImg = await decodeCached(refPath, ctx, deps);
  const candImg = await decodeCached(candPath, ctx, deps);

  const failures: string[] = [];
  const metrics: Record<string, unknown> = {
    reference: { width: refImg.width, height: refImg.height },
    candidate: { width: candImg.width, height: candImg.height },
    referencePath,
    candidatePath
  };

  const dimFailures = checkDimensions(expected.dimensions, { width: candImg.width, height: candImg.height });
  if (dimFailures.length) {
    failures.push(...dimFailures);
    metrics.dimensionMismatch = true;
  }

  if (expected.nonBlank === true) {
    const data = candImg.data;
    if (!data || data.length < 4) {
      failures.push("candidate image is blank (empty pixel buffer)");
    } else {
      let uniform = true;
      let allTransparent = data[3] === 0;
      const r0 = data[0], g0 = data[1], b0 = data[2], a0 = data[3];
      for (let i = 4; i < data.length; i += 4) {
        if (data[i + 3] !== 0) allTransparent = false;
        if (data[i] !== r0 || data[i + 1] !== g0 || data[i + 2] !== b0 || data[i + 3] !== a0) {
          uniform = false;
        }
        if (!uniform && !allTransparent) break;
      }
      if (allTransparent) failures.push("candidate image is blank (fully transparent)");
      else if (uniform) failures.push("candidate image is blank (uniform color)");
    }
    metrics.nonBlank = !failures.some((f) => f.includes("blank"));
  }

  // Soft metrics: palette/regions
  let paletteSimilarity = 1;
  let regionIoU = 1;

  if (hasPalette) {
    const candPalette = extractPalette(candImg, expectedPalette.length);
    paletteSimilarity = comparePalettes(expectedPalette, candPalette);
    metrics.paletteSimilarity = paletteSimilarity;
    const minPalette = typeof tolerance.minPaletteSimilarity === "number" ? tolerance.minPaletteSimilarity : 0.8;
    if (paletteSimilarity < minPalette) failures.push(`paletteSimilarity ${paletteSimilarity.toFixed(3)} < ${minPalette}`);
  }
  if (hasRegions) {
    const candRegions = extractLayoutRegions(candImg, { maxDepth: 3 });
    const cmp = compareRegionsIoU(expectedRegions, candRegions);
    regionIoU = cmp.meanIoU;
    metrics.regionIoU = regionIoU;
    metrics.matchedRegions = cmp.matched;
    const minIoU = typeof tolerance.minLayoutIoU === "number" ? tolerance.minLayoutIoU : 0.75;
    if (regionIoU < minIoU) failures.push(`regionIoU ${regionIoU.toFixed(3)} < ${minIoU}`);
  }

  if (failures.length > 0) {
    // Hard dimension mismatch should fail; soft palette/region also fail when invoked as soft invariant under strict gate handled by scorer.
    // Status here is pass/fail; scorer applies severity/gate.
    return { status: "fail", score: invariant.severity === "hard" ? 0 : Math.min(paletteSimilarity, regionIoU), failures, metrics };
  }

  const score = invariant.severity === "hard" ? 1 : Math.min(paletteSimilarity, regionIoU);
  return { status: "pass", score, failures: [], metrics };
}

async function verifyPerceptual(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  const { abs: refPath } = resolveReference(invariant, ctx);
  const candPath = await resolveCandidatePath(invariant, ctx, deps);
  assertValidPngHeaderIfPng(refPath);
  assertValidPngHeaderIfPng(candPath);
  const tolerance = invariant.tolerance || {};

  const refImg = await decodeCached(refPath, ctx, deps);
  const candImg = await decodeCached(candPath, ctx, deps);

  const minSSIM = typeof tolerance.minSSIM === "number" ? tolerance.minSSIM : 0.85;
  const maxPixelDiffRatio = typeof tolerance.maxPixelDiffRatio === "number" ? tolerance.maxPixelDiffRatio : 0.1;
  const colorDelta = typeof tolerance.colorDelta === "number" ? tolerance.colorDelta : 0.1;

  const ssimRes = computeSSIM(refImg, candImg);
  const diffRes = computePixelDiff(refImg, candImg, { colorDelta });
  const refHash = computeDHash(refImg);
  const candHash = computeDHash(candImg);
  const hamming = hammingDistanceHex(refHash, candHash);

  const failures: string[] = [];
  if (ssimRes.ssim < minSSIM) failures.push(`ssim ${ssimRes.ssim.toFixed(4)} < ${minSSIM}`);
  if (diffRes.diffRatio > maxPixelDiffRatio) failures.push(`diffRatio ${diffRes.diffRatio.toFixed(4)} > ${maxPixelDiffRatio}`);

  const metrics: Record<string, unknown> = {
    ssim: ssimRes.ssim,
    diffRatio: diffRes.diffRatio,
    diffPixels: diffRes.diffPixels,
    totalPixels: diffRes.totalPixels,
    hammingDistance: hamming,
    referenceHash: refHash,
    candidateHash: candHash,
    dimensionMismatch: ssimRes.dimensionMismatch || diffRes.dimensionMismatch,
    referencePath: toRelativeArtifactPath(refPath, ctx),
    candidatePath: toRelativeArtifactPath(candPath, ctx)
  };

  let diffArtifact: string | null = null;
  if (failures.length > 0) {
    try {
      diffArtifact = writeDiffArtifact(diffRes.diffMask, invariant, ctx);
      metrics.diffPng = diffArtifact;
    } catch {
      // ignore diff write failures
    }
  }

  // Continuous score for soft perceptual: blend ssim and pixel match
  const score = Math.max(0, Math.min(1, (ssimRes.ssim * 0.7) + ((1 - diffRes.diffRatio) * 0.3)));
  return {
    status: failures.length > 0 ? "fail" : "pass",
    score,
    failures,
    metrics,
    ...(diffArtifact ? { diff: { diffPng: diffArtifact } } : {})
  };
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (invariant.type === "image_layout") return verifyLayout(invariant, ctx, deps);
  if (invariant.type === "image_perceptual") return verifyPerceptual(invariant, ctx, deps);
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported image invariant type: ${invariant.type}`);
}
