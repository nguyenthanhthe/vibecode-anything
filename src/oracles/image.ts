import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import {
  STRICT_CONTROL_CHARS_RE,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  parseSafeHttpBaseUrl,
  redactSensitiveText,
  resolveSafeTargetUrl
} from "../core/security.js";
import { ensureDir, resolveWorkspace } from "../core/store.js";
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
  estimateTypographyBands,
  writeDiffPng
} from "../core/visual.js";
import { auditWcagContrast, normalizeWcagLevel, type WcagContrastAuditReport } from "../core/visual-semantic.js";
import { loadPlaywright, launchBrowser } from "../core/adapters.js";
import type {
  DecodedImage,
  ImageDimensionsExpected,
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  RgbaImage,
  VerifyDeps,
  VerifyMode
} from "../core/types.js";

function applyWcagAudit(
  candImg: RgbaImage,
  level: "AA" | "AAA",
  failures: string[],
  metrics: Record<string, unknown>,
  diff: Record<string, unknown>
): WcagContrastAuditReport {
  const wcag = auditWcagContrast(candImg, { level });
  metrics.wcagAudit = {
    passed: wcag.passed,
    level: wcag.level,
    worstContrastRatio: wcag.worstContrastRatio,
    violationsCount: wcag.violations.length,
    checkedRegions: wcag.checkedRegions,
    minRequiredRatio: wcag.minRequiredRatio,
    designTokens: wcag.designTokens
  };
  if (!wcag.passed) {
    for (const v of wcag.violations.slice(0, 10)) {
      failures.push(
        `WCAG ${v.level} contrast ratio ${v.contrastRatio.toFixed(2)}:1 < ${v.requiredRatio.toFixed(1)}:1 ` +
          `in region ${v.regionId} (${v.foregroundHex} on ${v.backgroundHex})`
      );
    }
    if (wcag.violations.length > 10) {
      failures.push(`WCAG ${wcag.level} contrast audit found ${wcag.violations.length} total contrast violations`);
    }
    diff.wcagViolations = wcag.violations;
  }
  return wcag;
}

function wcagAuditScore(wcag: WcagContrastAuditReport | null): number {
  if (!wcag || wcag.passed) return 1;
  const req = wcag.minRequiredRatio > 0 ? wcag.minRequiredRatio : 4.5;
  return Math.max(0, Math.min(0.99, wcag.worstContrastRatio / req));
}

function assertValidPngHeaderIfPng(filePath: string): void {
  if (path.extname(filePath).toLowerCase() !== ".png") return;
  const dims = readImageDimensions(fs.readFileSync(filePath));
  if (!dims || dims.format !== "png" || !(dims.width > 0 && dims.height > 0)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Corrupt or invalid PNG image: ${path.basename(filePath)}`);
  }
}

function resolveSafeArtifactsDir(ctx: OracleContext): string {
  const raw = ctx.artifactsDir;
  if (typeof raw === "string" && raw.trim().length > 0) {
    if (STRICT_CONTROL_CHARS_RE.test(raw) || isInsideVaultDirectory(raw)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Artifacts directory must remain inside workspace and outside vault directories."
      );
    }
    return path.resolve(raw);
  }
  return resolveWorkspace(ctx.cwd).artifactsDir;
}

function resolveSafeCacheDir(ctx: OracleContext): string {
  const raw = ctx.cacheDir;
  if (typeof raw === "string" && raw.trim().length > 0) {
    if (STRICT_CONTROL_CHARS_RE.test(raw) || isInsideVaultDirectory(raw)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Cache directory must remain outside vault directories and contain no control characters."
      );
    }
    return path.resolve(raw);
  }
  return resolveWorkspace(ctx.cwd).cacheDir;
}

function resolveReference(invariant: Invariant, ctx: OracleContext): { refKey: string; rel: string; abs: string } {
  const refKey = invariant.input?.referenceArtifact;
  if (!refKey || typeof refKey !== "string" || isForbiddenObjectKey(refKey)) {
    throw new VibecodeError("CONTRACT_INVALID", `Invariant ${invariant.id} missing input.referenceArtifact`);
  }
  const files = ctx.contract?.artifacts?.files || {};
  const rel = Object.prototype.hasOwnProperty.call(files, refKey) ? files[refKey] : undefined;
  if (!rel || typeof rel !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", `Reference artifact ${refKey} not found in contract.artifacts.files`);
  }
  if (
    STRICT_CONTROL_CHARS_RE.test(rel) ||
    path.isAbsolute(rel) ||
    /^[A-Za-z]:/.test(rel) ||
    isInsideVaultDirectory(rel)
  ) {
    throw new VibecodeError("CONFIG_INVALID", "Reference artifact path must remain inside .vibecode/artifacts and outside vault directories.");
  }
  const artifactsDir = resolveSafeArtifactsDir(ctx);
  const abs = path.join(artifactsDir, ...rel.replace(/\\/g, "/").split("/"));
  if (!isPathWithinDir(abs, artifactsDir, { allowEqual: false }) || isInsideVaultDirectory(abs)) {
    throw new VibecodeError("CONFIG_INVALID", "Reference artifact path must remain inside .vibecode/artifacts and outside vault directories.");
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Reference artifact missing on disk: ${redactSensitiveText(rel)}`);
  }
  try {
    const realArtifacts = fs.realpathSync(artifactsDir);
    const realAbs = fs.realpathSync(abs);
    if (
      !isPathWithinDir(realAbs, realArtifacts, { allowEqual: false }) ||
      isInsideVaultDirectory(realArtifacts) ||
      isInsideVaultDirectory(realAbs)
    ) {
      throw new VibecodeError("CONFIG_INVALID", "Reference artifact symlink must remain inside .vibecode/artifacts and outside vault directories.");
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONFIG_INVALID", "Reference artifact path could not be verified safely.");
  }
  return { refKey, rel, abs };
}

async function captureUrlScreenshot(url: string, ctx: OracleContext, deps: VerifyDeps): Promise<string> {
  const explicitPw = Object.prototype.hasOwnProperty.call(deps, "playwright") ? deps.playwright : undefined;
  const pw = explicitPw === null ? null : (explicitPw || (await loadPlaywright({ ...deps, cwd: ctx.cwd })));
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
  const usesShared = Boolean(deps.getSharedBrowser);
  const browser = usesShared
    ? await deps.getSharedBrowser!(pw, "Image URL capture")
    : await launchBrowser(pw, { featureName: "Image URL capture" });
  try {
    const viewport = ctx.viewport || { width: 1280, height: 720 };
    const page = await browser.newPage({ viewport });
    try {
      await page.goto(url, { waitUntil: "networkidle", timeout: 15000 });
      const outDir = path.join(resolveSafeCacheDir(ctx), "captures");
      ensureDir(outDir);
      const outPath = path.join(outDir, `${invariantSafeName(ctx.currentInvariantId || "capture")}.png`);
      await page.screenshot({ path: outPath, fullPage: false });
      return outPath;
    } finally {
      try { await page.close?.(); } catch { /* ignore */ }
    }
  } finally {
    if (!usesShared) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }
}

function invariantSafeName(id: string): string {
  return String(id).replace(/[^A-Za-z0-9_.-]+/g, "-");
}

async function resolveCandidatePath(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<string> {
  const target = ctx.target;
  if (!target) throw new VibecodeError("TARGET_MISSING", "Missing --target <image-path-or-url> for image verification.");
  const trimmed = target.trim();
  const looksLikeUriScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed);
  if (/^https?:\/\//i.test(trimmed) || looksLikeUriScheme || trimmed.startsWith("//")) {
    let targetUrl: string;
    try {
      const baseUrl = parseSafeHttpBaseUrl(trimmed);
      if (typeof invariant.input?.urlPath === "string" && invariant.input.urlPath) {
        targetUrl = resolveSafeTargetUrl(invariant.input.urlPath, baseUrl.toString()).toString();
      } else {
        targetUrl = /^https?:\/\//i.test(trimmed) ? trimmed : baseUrl.toString();
      }
    } catch (err: unknown) {
      throw new VibecodeError("CONFIG_INVALID", redactSensitiveText(`Invalid image target URL: ${errorMessage(err)}`));
    }
    return captureUrlScreenshot(targetUrl, { ...ctx, currentInvariantId: invariant.id }, deps);
  }
  const abs = path.resolve(ctx.cwd || process.cwd(), target);
  if (isInsideVaultDirectory(abs)) {
    throw new VibecodeError("CONFIG_INVALID", "Target image path must not point inside a holdout vault directory.");
  }
  if (!fs.existsSync(abs)) throw new VibecodeError("TARGET_MISSING", `Target image not found: ${redactSensitiveText(target)}`);
  if (fs.statSync(abs).isDirectory()) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Target image path is a directory: ${redactSensitiveText(target)}`);
  }
  return abs;
}

function writeDiffArtifact(diffMask: RgbaImage, invariant: Invariant, ctx: OracleContext): string {
  const cacheDir = resolveSafeCacheDir(ctx);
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

async function verifyLayout(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  const { abs: refPath } = resolveReference(invariant, ctx);
  const candPath = await resolveCandidatePath(invariant, ctx, deps);
  assertValidPngHeaderIfPng(refPath);
  assertValidPngHeaderIfPng(candPath);
  const expected = invariant.expected || {};
  const tolerance = invariant.tolerance || {};
  const mode: VerifyMode = ctx.mode ?? "exact";
  const skipPalette = mode === "reskin" || mode === "structural";
  const effectiveWcagLevel =
    ctx.wcagLevel !== undefined ? normalizeWcagLevel(ctx.wcagLevel) : expected.wcagLevel;
  const runWcag = mode === "reskin" || effectiveWcagLevel !== undefined;

  const expectedPalette = Array.isArray(expected.palette) ? expected.palette : [];
  const expectedRegions = Array.isArray(expected.regions) ? expected.regions : [];
  const expectedTypography = Array.isArray(expected.typographyHierarchy) ? expected.typographyHierarchy : [];
  const hasPalette = expectedPalette.length > 0;
  const hasRegions = expectedRegions.length > 0;
  const hasTypography = expectedTypography.length > 0;
  const needsPixels = Boolean(expected.nonBlank) || (hasPalette && !skipPalette) || hasRegions || runWcag;

  if (!needsPixels) {
    const refDims = readImageDimensions(fs.readFileSync(refPath));
    const candDims = readImageDimensions(fs.readFileSync(candPath));
    if (refDims && candDims && candDims.width > 0 && candDims.height > 0) {
      const failures = checkDimensions(expected.dimensions, { width: candDims.width, height: candDims.height });
      const metrics: Record<string, unknown> = {
        referencePath: refPath,
        candidatePath: candPath,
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

  const failures: string[] = [];
  const diff: Record<string, unknown> = {};
  const metrics: Record<string, unknown> = {
    referencePath: refPath,
    candidatePath: candPath,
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

  // Soft metrics: palette/regions/typography/WCAG
  let paletteSimilarity = 1;
  let regionIoU = 1;

  if (hasPalette && !skipPalette) {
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
  if (mode === "reskin" && hasTypography) {
    const candTypography = estimateTypographyBands(candImg);
    metrics.typographyHierarchy = candTypography;
    if (candTypography.length === 0) {
      failures.push("typography structure missing (expected typography bands, found 0)");
    }
  }

  const wcag = runWcag
    ? applyWcagAudit(candImg, effectiveWcagLevel ?? "AA", failures, metrics, diff)
    : null;
  const wcagScore = wcagAuditScore(wcag);
  const hasDiff = Object.keys(diff).length > 0;

  if (failures.length > 0) {
    // Hard dimension mismatch should fail; soft palette/region/WCAG also fail when invoked as soft invariant under strict gate handled by scorer.
    // Status here is pass/fail; scorer applies severity/gate.
    return {
      status: "fail",
      score: invariant.severity === "hard" ? 0 : Math.min(paletteSimilarity, regionIoU, wcagScore),
      failures,
      metrics,
      ...(hasDiff ? { diff } : {})
    };
  }

  const score = invariant.severity === "hard" ? 1 : Math.min(paletteSimilarity, regionIoU, wcagScore);
  return { status: "pass", score, failures: [], metrics };
}

async function verifyPerceptual(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  const { abs: refPath } = resolveReference(invariant, ctx);
  const candPath = await resolveCandidatePath(invariant, ctx, deps);
  assertValidPngHeaderIfPng(refPath);
  assertValidPngHeaderIfPng(candPath);
  const expected = invariant.expected || {};
  const tolerance = invariant.tolerance || {};
  const mode: VerifyMode = ctx.mode ?? "exact";
  const effectiveWcagLevel =
    ctx.wcagLevel !== undefined ? normalizeWcagLevel(ctx.wcagLevel) : expected.wcagLevel;

  if (mode === "reskin") {
    const candImg = await decodeCached(candPath, ctx, deps);
    const failures: string[] = [];
    const diff: Record<string, unknown> = {};
    const metrics: Record<string, unknown> = {
      referencePath: refPath,
      candidatePath: candPath,
      candidate: { width: candImg.width, height: candImg.height },
      mode: "reskin"
    };
    const dimFailures = checkDimensions(expected.dimensions, { width: candImg.width, height: candImg.height });
    if (dimFailures.length > 0) {
      failures.push(...dimFailures);
      metrics.dimensionMismatch = true;
    }
    const wcag = applyWcagAudit(candImg, effectiveWcagLevel ?? "AA", failures, metrics, diff);
    const hasDiff = Object.keys(diff).length > 0;
    const score =
      failures.length === 0
        ? 1
        : dimFailures.length > 0 || invariant.severity === "hard"
          ? 0
          : wcagAuditScore(wcag);
    return {
      status: failures.length > 0 ? "fail" : "pass",
      score,
      failures,
      metrics,
      ...(hasDiff ? { diff } : {})
    };
  }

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
    referencePath: refPath,
    candidatePath: candPath,
    ssim: ssimRes.ssim,
    diffRatio: diffRes.diffRatio,
    diffPixels: diffRes.diffPixels,
    totalPixels: diffRes.totalPixels,
    hammingDistance: hamming,
    referenceHash: refHash,
    candidateHash: candHash,
    dimensionMismatch: ssimRes.dimensionMismatch || diffRes.dimensionMismatch
  };

  const diff: Record<string, unknown> = {};
  const wcag = effectiveWcagLevel !== undefined
    ? applyWcagAudit(candImg, effectiveWcagLevel, failures, metrics, diff)
    : null;

  let diffArtifact: string | null = null;
  if (failures.length > 0) {
    try {
      diffArtifact = writeDiffArtifact(diffRes.diffMask, invariant, ctx);
      metrics.diffPng = diffArtifact;
      diff.diffPng = diffArtifact;
    } catch {
      // ignore diff write failures
    }
  }

  // Continuous score for soft perceptual: blend ssim and pixel match
  const baseScore = Math.max(0, Math.min(1, (ssimRes.ssim * 0.7) + ((1 - diffRes.diffRatio) * 0.3)));
  const score = wcag && !wcag.passed ? Math.min(baseScore, wcagAuditScore(wcag)) : baseScore;
  const hasDiff = Object.keys(diff).length > 0;
  return {
    status: failures.length > 0 ? "fail" : "pass",
    score,
    failures,
    metrics,
    ...(hasDiff ? { diff } : {})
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
