import fs from "node:fs";
import path from "node:path";
import { VibecodeError, toDiagnostic } from "../core/errors.mjs";
import { artifactPath, ensureDir } from "../core/store.mjs";
import { readImageDimensions } from "../core/png.mjs";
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
} from "../core/visual.mjs";
import { loadPlaywright } from "../core/adapters.mjs";

function assertValidPngHeaderIfPng(filePath) {
  if (path.extname(filePath).toLowerCase() !== ".png") return;
  const dims = readImageDimensions(fs.readFileSync(filePath));
  if (!dims || dims.format !== "png" || !(dims.width > 0 && dims.height > 0)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Corrupt or invalid PNG image: ${path.basename(filePath)}`);
  }
}

function resolveReference(invariant, ctx) {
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

async function captureUrlScreenshot(url, ctx, deps) {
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

function invariantSafeName(id) {
  return String(id).replace(/[^A-Za-z0-9_.-]+/g, "-");
}

async function resolveCandidatePath(invariant, ctx, deps) {
  const target = ctx.target;
  if (!target) throw new VibecodeError("TARGET_MISSING", "Missing --target <image-path-or-url> for image verification.");
  if (/^https?:\/\//i.test(target)) {
    return captureUrlScreenshot(target, { ...ctx, currentInvariantId: invariant.id }, deps);
  }
  const abs = path.resolve(ctx.cwd || process.cwd(), target);
  if (!fs.existsSync(abs)) throw new VibecodeError("TARGET_MISSING", `Target image not found: ${target}`);
  if (fs.statSync(abs).isDirectory()) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Target image path is a directory: ${target}`);
  }
  return abs;
}

function writeDiffArtifact(diffMask, invariant, ctx) {
  const cacheDir = ctx.cacheDir || path.join(ctx.cwd || process.cwd(), ".vibecode", "cache");
  const diffDir = path.join(cacheDir, "diffs");
  ensureDir(diffDir);
  const file = path.join(diffDir, `${invariantSafeName(invariant.id)}.png`);
  writeDiffPng(diffMask, file);
  return path.relative(ctx.cwd || process.cwd(), file).replace(/\\/g, "/");
}

function checkDimensions(expectedDims, actualDims) {
  if (!expectedDims) return [];
  const failures = [];
  if (!(actualDims?.width > 0 && actualDims?.height > 0)) {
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
        : expectedDims.width > 0 && expectedDims.height > 0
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

async function decodeCached(filePath, ctx, deps) {
  if (!ctx?.runtimeCache || Object.keys(deps || {}).length > 0) {
    return decodeImage(filePath, deps);
  }
  const st = fs.statSync(filePath);
  const key = `img:${filePath}:${st.size}:${st.mtimeMs}`;
  if (!ctx.runtimeCache[key]) {
    ctx.runtimeCache[key] = await decodeImage(filePath, deps);
  }
  return ctx.runtimeCache[key];
}

async function verifyLayout(invariant, ctx, deps) {
  const { abs: refPath } = resolveReference(invariant, ctx);
  const candPath = await resolveCandidatePath(invariant, ctx, deps);
  assertValidPngHeaderIfPng(refPath);
  assertValidPngHeaderIfPng(candPath);
  const expected = invariant.expected || {};
  const tolerance = invariant.tolerance || {};

  const hasPalette = Array.isArray(expected.palette) && expected.palette.length > 0;
  const hasRegions = Array.isArray(expected.regions) && expected.regions.length > 0;
  const needsPixels = Boolean(expected.nonBlank) || hasPalette || hasRegions;

  if (!needsPixels) {
    const refDims = readImageDimensions(fs.readFileSync(refPath));
    const candDims = readImageDimensions(fs.readFileSync(candPath));
    if (refDims && candDims && candDims.width > 0 && candDims.height > 0) {
      const failures = checkDimensions(expected.dimensions, { width: candDims.width, height: candDims.height });
      const metrics = {
        reference: { width: refDims.width, height: refDims.height },
        candidate: { width: candDims.width, height: candDims.height },
        ...(failures.length ? { dimensionMismatch: true } : {})
      };
      return { status: failures.length ? "fail" : "pass", score: failures.length ? 0 : 1, failures, metrics };
    }
  }

  // Let decode errors (notably ADAPTER_MISSING) propagate so the dispatcher can mark skipped.
  const refImg = await decodeCached(refPath, ctx, deps);
  const candImg = await decodeCached(candPath, ctx, deps);

  const failures = [];
  const metrics = {
    reference: { width: refImg.width, height: refImg.height },
    candidate: { width: candImg.width, height: candImg.height }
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
    const candPalette = extractPalette(candImg, expected.palette.length);
    paletteSimilarity = comparePalettes(expected.palette, candPalette);
    metrics.paletteSimilarity = paletteSimilarity;
    const minPalette = typeof tolerance.minPaletteSimilarity === "number" ? tolerance.minPaletteSimilarity : 0.8;
    if (paletteSimilarity < minPalette) failures.push(`paletteSimilarity ${paletteSimilarity.toFixed(3)} < ${minPalette}`);
  }
  if (hasRegions) {
    const candRegions = extractLayoutRegions(candImg, { maxDepth: 3 });
    const cmp = compareRegionsIoU(expected.regions, candRegions);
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

async function verifyPerceptual(invariant, ctx, deps) {
  const { abs: refPath } = resolveReference(invariant, ctx);
  const candPath = await resolveCandidatePath(invariant, ctx, deps);
  assertValidPngHeaderIfPng(refPath);
  assertValidPngHeaderIfPng(candPath);
  const tolerance = invariant.tolerance || {};
  const expected = invariant.expected || {};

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

  const failures = [];
  if (ssimRes.ssim < minSSIM) failures.push(`ssim ${ssimRes.ssim.toFixed(4)} < ${minSSIM}`);
  if (diffRes.diffRatio > maxPixelDiffRatio) failures.push(`diffRatio ${diffRes.diffRatio.toFixed(4)} > ${maxPixelDiffRatio}`);

  const metrics = {
    ssim: ssimRes.ssim,
    diffRatio: diffRes.diffRatio,
    diffPixels: diffRes.diffPixels,
    totalPixels: diffRes.totalPixels,
    hammingDistance: hamming,
    referenceHash: refHash,
    candidateHash: candHash,
    dimensionMismatch: ssimRes.dimensionMismatch || diffRes.dimensionMismatch
  };

  let diffArtifact = null;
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

export async function verifyInvariant(invariant, ctx, deps = {}) {
  if (invariant.type === "image_layout") return verifyLayout(invariant, ctx, deps);
  if (invariant.type === "image_perceptual") return verifyPerceptual(invariant, ctx, deps);
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported image invariant type: ${invariant.type}`);
}
