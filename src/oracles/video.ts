import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VibecodeError, errorMessage } from "../core/errors.js";
import {
  STRICT_CONTROL_CHARS_RE,
  isForbiddenObjectKey,
  isInsideVaultDirectory,
  isPathWithinDir,
  parseSafeHttpBaseUrl,
  redactSensitiveText
} from "../core/security.js";
import { loadPlaywright, launchBrowser } from "../core/adapters.js";
import { ensureDir, resolveWorkspace } from "../core/store.js";
import { readImageDimensions } from "../core/png.js";
import { decodeImage, computeSSIM, computeDHash, hammingDistanceHex, comparePalettes, bboxIoU } from "../core/visual.js";
import {
  VIDEO_EXTS,
  IMAGE_EXTS,
  listFrameFiles,
  resolveFfmpegAdapter,
  extractVideoFrames,
  ffmpegMissingError,
  extractStates,
  changedRegionBetween
} from "../ingestors/video.js";
import type {
  DecodedImage,
  ExtractedVideoState,
  FfmpegFrame,
  Invariant,
  OracleContext,
  OracleInvariantOutcome,
  PlaywrightBrowserLike,
  PlaywrightLike,
  PlaywrightPageLike,
  VerifyDeps,
  VideoStateExpected
} from "../core/types.js";

interface DecodedRefState extends VideoStateExpected {
  abs: string;
  img: DecodedImage;
}

interface AlignmentEntry {
  stateIndex: number;
  candidateIndex: number;
  similarity: number;
}

const depObjectIds = new WeakMap<object, number>();
let nextDepObjectId = 1;

function shortHash(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 12);
}

function depValueToken(value: unknown): string {
  if (value === undefined) return "u";
  if (value === null) return "n";
  if (typeof value === "object" || typeof value === "function") {
    let id = depObjectIds.get(value);
    if (id === undefined) {
      id = nextDepObjectId++;
      depObjectIds.set(value, id);
    }
    return `o${id}`;
  }
  return `v:${String(value)}`;
}

function depsCacheToken(deps: VerifyDeps | undefined): string {
  if (!deps) return "none";
  const keys = Object.keys(deps).sort();
  if (keys.length === 0) return "empty";
  const rec = deps as Record<string, unknown>;
  return keys.map((k) => `${k}=${depValueToken(rec[k])}`).join(",");
}

function targetCacheToken(absTarget: string): string {
  try {
    const st = fs.statSync(absTarget);
    if (st.isDirectory()) {
      const files = listFrameFiles(absTarget);
      const sig = files
        .map((f) => {
          const fst = fs.statSync(f);
          return `${path.basename(f)}:${fst.size}:${fst.mtimeMs}`;
        })
        .join("|");
      return `dir:${absTarget}:${shortHash(sig)}`;
    }
    return `file:${absTarget}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `missing:${absTarget}`;
  }
}

function assertValidDecodedImage(img: DecodedImage | null | undefined, filePath: string): void {
  if (!img || !(img.width > 0 && img.height > 0) || !(img.data instanceof Uint8Array) || img.data.length < img.width * img.height * 4) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Invalid decoded frame image: ${path.basename(filePath)}`);
  }
}

function listCandidateFrames(dir: string): FfmpegFrame[] {
  return listFrameFiles(dir).map((p, i) => ({ path: p, timestampMs: i * 1000 }));
}

const PLAYWRIGHT_INSTALL_HINT = "npm install -D playwright && npx playwright install chromium";
const VIDEO_URL_FALLBACK_HINT = "Pass a video file or directory of PNG keyframes with --target ./frames/";

function resolvePlaywright(candidate: unknown): PlaywrightLike | null {
  if (!candidate || typeof candidate !== "object") return null;
  const mod = candidate as Partial<PlaywrightLike> & { default?: Partial<PlaywrightLike> };
  if (mod.chromium && typeof mod.chromium.launch === "function") {
    return mod as PlaywrightLike;
  }
  if (mod.default?.chromium && typeof mod.default.chromium.launch === "function") {
    return mod.default as PlaywrightLike;
  }
  return null;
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

async function launchVideoBrowser(pw: PlaywrightLike): Promise<PlaywrightBrowserLike> {
  try {
    return await launchBrowser(pw, {
      headless: true,
      featureName: "Verifying a video contract against an HTTP/HTTPS URL"
    });
  } catch (err: unknown) {
    if (err instanceof VibecodeError && err.code === "ADAPTER_MISSING") throw err;
    throw new VibecodeError(
      "ADAPTER_MISSING",
      `Verifying a video contract against an HTTP/HTTPS URL requires Playwright Chromium (${err instanceof Error ? err.message : String(err)}).`,
      {
        adapter: "playwright",
        installHint: PLAYWRIGHT_INSTALL_HINT,
        fallbackHint: VIDEO_URL_FALLBACK_HINT
      }
    );
  }
}

async function captureUrlCandidateFrames(
  targetUrl: string,
  ctx: OracleContext,
  deps: VerifyDeps
): Promise<FfmpegFrame[]> {
  const hasExplicitPw = Object.prototype.hasOwnProperty.call(deps, "playwright");
  const rawPw = hasExplicitPw ? deps.playwright : await loadPlaywright({ cwd: ctx.cwd });
  const pw = resolvePlaywright(rawPw);
  if (!pw) {
    throw new VibecodeError(
      "ADAPTER_MISSING",
      "Verifying a video contract against an HTTP/HTTPS URL requires Playwright.",
      {
        adapter: "playwright",
        installHint: PLAYWRIGHT_INSTALL_HINT,
        fallbackHint: VIDEO_URL_FALLBACK_HINT
      }
    );
  }

  const invariants = ctx.contract?.invariants || [];
  const matchedInv = ctx.currentInvariantId
    ? invariants.find((inv) => inv.id === ctx.currentInvariantId)
    : undefined;
  const stateCount =
    matchedInv?.expected?.states?.length ??
    invariants.find((inv) => Array.isArray(inv.expected?.states) && inv.expected.states.length > 0)?.expected?.states?.length ??
    0;
  const captureCount = Math.max(stateCount, 8);

  const cacheDir = resolveSafeCacheDir(ctx);
  const outDir = path.join(cacheDir, "video-url-frames", shortHash(targetUrl));
  ensureDir(outDir);
  for (const entry of fs.readdirSync(outDir)) {
    if (/^frame-\d+\.png$/i.test(entry)) {
      fs.rmSync(path.join(outDir, entry), { force: true });
    }
  }

  const viewport = { width: 1440, height: 900 };
  const browser = await launchVideoBrowser(pw);
  let page: PlaywrightPageLike | null = null;
  try {
    page = await browser.newPage({ viewport });
    try {
      await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 15000 });
    } catch {
      try {
        await page.goto(targetUrl, { waitUntil: "load", timeout: 15000 });
      } catch {
        // Bounded fallback: proceed if DOM is already rendered
      }
    }

    const rawMetrics = await page.evaluate(() => ({
      scrollHeight:
        typeof document !== "undefined"
          ? document.documentElement?.scrollHeight ||
            document.body?.scrollHeight ||
            (typeof window !== "undefined" ? window.innerHeight : 900) ||
            900
          : 900,
      innerHeight: typeof window !== "undefined" ? window.innerHeight || 900 : 900
    }));
    const innerHeight =
      typeof rawMetrics?.innerHeight === "number" && Number.isFinite(rawMetrics.innerHeight) && rawMetrics.innerHeight > 0
        ? rawMetrics.innerHeight
        : viewport.height;
    const scrollHeight =
      typeof rawMetrics?.scrollHeight === "number" && Number.isFinite(rawMetrics.scrollHeight) && rawMetrics.scrollHeight > 0
        ? rawMetrics.scrollHeight
        : innerHeight;
    const maxScroll = scrollHeight - innerHeight;
    const scrollable = maxScroll > 10;

    const evalWithArg = page as unknown as {
      evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
    };
    const frames: FfmpegFrame[] = [];
    for (let i = 0; i < captureCount; i++) {
      if (scrollable) {
        const frac = captureCount > 1 ? i / (captureCount - 1) : 0;
        const scrollY = Math.round(frac * maxScroll);
        await evalWithArg.evaluate((y: number) => {
          if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
            window.scrollTo(0, y);
          }
        }, scrollY);
        await page.waitForTimeout?.(100);
      } else if (i > 0) {
        await page.waitForTimeout?.(150);
      }

      const framePath = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
      const buf = await page.screenshot({ path: framePath });
      if (!fs.existsSync(framePath) && buf instanceof Uint8Array) {
        fs.writeFileSync(framePath, buf);
      }
      frames.push({ path: framePath, timestampMs: i * (scrollable ? 100 : 150) });
    }
    return frames;
  } finally {
    try { await page?.close?.(); } catch { /* ignore */ }
    try { await browser.close(); } catch { /* ignore */ }
  }
}

/** Load ordered candidate frames from a frame directory, video file, or HTTP/HTTPS URL. */
export async function loadCandidateFrames(
  target: string | undefined,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<FfmpegFrame[]> {
  if (!target) throw new VibecodeError("TARGET_MISSING", "Missing --target <frames-dir-or-video> for video verification.");
  const trimmed = target.trim();
  const looksLikeUriScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed);
  if (/^https?:\/\//i.test(trimmed) || looksLikeUriScheme || trimmed.startsWith("//")) {
    let targetUrl: string;
    try {
      const baseUrl = parseSafeHttpBaseUrl(trimmed);
      targetUrl = /^https?:\/\//i.test(trimmed) ? trimmed : baseUrl.toString();
    } catch (err: unknown) {
      throw new VibecodeError("CONFIG_INVALID", redactSensitiveText(`Invalid video target URL: ${errorMessage(err)}`));
    }
    return captureUrlCandidateFrames(targetUrl, ctx, deps);
  }
  if (STRICT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new VibecodeError("CONFIG_INVALID", "Video target path contains control characters.");
  }
  const abs = path.resolve(ctx.cwd || process.cwd(), trimmed);
  if (isInsideVaultDirectory(trimmed) || isInsideVaultDirectory(abs)) {
    throw new VibecodeError("CONFIG_INVALID", "Target video path must not point inside a holdout vault directory.");
  }
  if (!fs.existsSync(abs)) throw new VibecodeError("TARGET_MISSING", `Target not found: ${redactSensitiveText(target)}`);

  if (fs.statSync(abs).isDirectory()) {
    const files = listFrameFiles(abs);
    if (files.length === 0) throw new VibecodeError("UNSUPPORTED_FORMAT", `No frames found in directory: ${redactSensitiveText(target)}`);
    for (const f of files) {
      if (isInsideVaultDirectory(f)) {
        throw new VibecodeError("CONFIG_INVALID", "Target video frame path must not point inside a holdout vault directory.");
      }
    }
    return listCandidateFrames(abs);
  }

  const ext = path.extname(abs).toLowerCase();
  if (VIDEO_EXTS.has(ext)) {
    const adapter = resolveFfmpegAdapter(deps);
    if (!adapter) throw ffmpegMissingError();
    try {
      const cacheDir = resolveSafeCacheDir(ctx);
      const { frames } = extractVideoFrames(
        abs,
        {
          cwd: ctx.cwd,
          cacheDir,
          sceneThreshold: 0.18,
          maxFrames: 48,
          cacheKey: `verify-${ctx.currentInvariantId || "video"}-${shortHash(abs)}`
        },
        adapter
      );
      for (const frame of frames) {
        if (frame?.path && isInsideVaultDirectory(frame.path)) {
          throw new VibecodeError("CONFIG_INVALID", "Extracted video frame path must not point inside a holdout vault directory.");
        }
      }
      return frames;
    } catch (err: unknown) {
      if (err instanceof VibecodeError) throw err;
      throw new VibecodeError(
        "EXEC_ERROR",
        redactSensitiveText(
          `Failed to extract candidate frames from ${path.basename(abs)}: ${err instanceof Error ? err.message : String(err)}`
        ),
        {
          adapter: "ffmpeg",
          fallbackHint: "Pass a directory of PNG keyframes with --target ./frames/",
          details: { source: redactSensitiveText(abs) }
        }
      );
    }
  }
  if (IMAGE_EXTS.has(ext)) return [{ path: abs, timestampMs: 0 }];
  throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported video target: ${ext || "(none)"}`, {
    fallbackHint: "Pass a directory of PNG keyframes with --target ./frames/"
  });
}

function assertValidPngHeaderIfPng(filePath: string): void {
  if (path.extname(filePath).toLowerCase() !== ".png") return;
  const dims = readImageDimensions(fs.readFileSync(filePath));
  if (!dims || dims.format !== "png" || !(dims.width > 0 && dims.height > 0)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Corrupt or invalid PNG frame: ${path.basename(filePath)}`);
  }
}

function resolveReferenceState(state: VideoStateExpected, ctx: OracleContext): string {
  if (!state || !state.keyframeArtifact || typeof state.keyframeArtifact !== "string" || isForbiddenObjectKey(state.keyframeArtifact)) {
    throw new VibecodeError("CONTRACT_INVALID", "Video state missing keyframeArtifact");
  }
  const files = ctx.contract?.artifacts?.files || {};
  const rel = Object.prototype.hasOwnProperty.call(files, state.keyframeArtifact) ? files[state.keyframeArtifact] : undefined;
  if (!rel || typeof rel !== "string") {
    throw new VibecodeError(
      "CONTRACT_INVALID",
      `Keyframe artifact ${state.keyframeArtifact} not found in contract.artifacts.files`
    );
  }
  if (
    STRICT_CONTROL_CHARS_RE.test(rel) ||
    path.isAbsolute(rel) ||
    /^[A-Za-z]:/.test(rel) ||
    isInsideVaultDirectory(rel)
  ) {
    throw new VibecodeError("CONFIG_INVALID", "Keyframe artifact path must remain inside .vibecode/artifacts and outside vault directories.");
  }
  const artifactsDir = resolveSafeArtifactsDir(ctx);
  const abs = path.join(artifactsDir, ...rel.replace(/\\/g, "/").split("/"));
  if (!isPathWithinDir(abs, artifactsDir, { allowEqual: false }) || isInsideVaultDirectory(abs)) {
    throw new VibecodeError("CONFIG_INVALID", "Keyframe artifact path must remain inside .vibecode/artifacts and outside vault directories.");
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new VibecodeError("CONTRACT_NOT_FOUND", `Keyframe artifact missing on disk: ${redactSensitiveText(rel)}`);
  }
  try {
    const realArtifacts = fs.realpathSync(artifactsDir);
    const realAbs = fs.realpathSync(abs);
    if (
      !isPathWithinDir(realAbs, realArtifacts, { allowEqual: false }) ||
      isInsideVaultDirectory(realArtifacts) ||
      isInsideVaultDirectory(realAbs)
    ) {
      throw new VibecodeError("CONFIG_INVALID", "Keyframe artifact symlink must remain inside .vibecode/artifacts and outside vault directories.");
    }
  } catch (err: unknown) {
    if (err instanceof VibecodeError) throw err;
    throw new VibecodeError("CONFIG_INVALID", "Keyframe artifact path could not be verified safely.");
  }
  return abs;
}

function dHashSimilarity(a: string, b: string): number {
  return Math.max(0, 1 - hammingDistanceHex(a, b) / 64);
}

/**
 * Strictly monotone (j_0 < j_1 < ... < j_{K-1}) maximum-score alignment.
 * O(K * M) via running prefix maximum, exactly as specified for the video oracle.
 *
 * @returns {{ score: number, alignment: Array<{ stateIndex: number, candidateIndex: number, similarity: number }>, complete: boolean }}
 */
export function alignMonotone(
  similarity: readonly (readonly number[])[],
  floor = 0.7
): { score: number; alignment: AlignmentEntry[]; complete: boolean } {
  if (!Array.isArray(similarity) || similarity.length === 0) {
    return { score: 0, alignment: [], complete: true };
  }
  const K = similarity.length;
  const M = Array.isArray(similarity[0]) ? similarity[0].length : 0;
  if (M === 0 || K > M) return { score: 0, alignment: [], complete: false };

  const NEG = -Infinity;
  let prev = new Array<number>(M).fill(NEG);
  const parents: number[][] = [];

  for (let k = 0; k < K; k++) {
    const cur = new Array<number>(M).fill(NEG);
    const parentsK = new Array<number>(M).fill(-1);
    let bestPrefix = k === 0 ? 0 : NEG; // score of best alignment ending before j
    let bestPrefixIdx = -1;
    const row = Array.isArray(similarity[k]) ? similarity[k] : [];

    for (let j = 0; j < M; j++) {
      const sim = row[j];
      if (typeof sim === "number" && sim >= floor && bestPrefix > NEG) {
        cur[j] = bestPrefix + sim;
        parentsK[j] = bestPrefixIdx;
      }
      if (prev[j] > bestPrefix) {
        bestPrefix = prev[j];
        bestPrefixIdx = j;
      }
    }
    parents.push(parentsK);
    prev = cur;
  }

  let endIdx = -1;
  let bestScore = NEG;
  for (let j = 0; j < M; j++) {
    if (prev[j] > bestScore) {
      bestScore = prev[j];
      endIdx = j;
    }
  }

  if (endIdx < 0 || bestScore === NEG) {
    return { score: 0, alignment: [], complete: false };
  }

  const alignment: AlignmentEntry[] = [];
  let j = endIdx;
  for (let k = K - 1; k >= 0; k--) {
    alignment.push({ stateIndex: k, candidateIndex: j, similarity: similarity[k][j] });
    j = parents[k][j];
  }
  alignment.reverse();
  return { score: bestScore, alignment, complete: alignment.length === K };
}

/** First required state that cannot be reached after the greedy prefix (diagnostics only). */
function describeBlockedState(similarity: readonly (readonly number[])[], floor: number): {
  stateIndex: number;
  bestSimilarity: number;
  bestCandidateIndex: number;
  afterCandidateIndex: number;
} | null {
  const K = Array.isArray(similarity) ? similarity.length : 0;
  const M = K > 0 && Array.isArray(similarity[0]) ? similarity[0].length : 0;
  let last = -1;
  for (let k = 0; k < K; k++) {
    const row = Array.isArray(similarity[k]) ? similarity[k] : [];
    let found = -1;
    for (let j = last + 1; j < M; j++) {
      if (row[j] >= floor) {
        found = j;
        break;
      }
    }
    if (found < 0) {
      let bestSim = -Infinity;
      let bestAt = -1;
      for (let j = 0; j < M; j++) {
        if (typeof row[j] === "number" && row[j] > bestSim) {
          bestSim = row[j];
          bestAt = j;
        }
      }
      return {
        stateIndex: k,
        bestSimilarity: bestAt >= 0 ? bestSim : 0,
        bestCandidateIndex: bestAt,
        afterCandidateIndex: last
      };
    }
    last = found;
  }
  return null;
}

async function decodeCached(filePath: string, ctx: OracleContext, deps: VerifyDeps): Promise<DecodedImage> {
  if (!ctx?.runtimeCache) {
    const decoded = await decodeImage(filePath, deps);
    assertValidDecodedImage(decoded, filePath);
    return decoded;
  }
  const st = fs.statSync(filePath);
  const key = `vidimg:${filePath}:${st.size}:${st.mtimeMs}:${depValueToken(deps?.sharp)}`;
  const cached = ctx.runtimeCache[key] as DecodedImage | undefined;
  if (!cached) {
    const decoded = await decodeImage(filePath, deps);
    assertValidDecodedImage(decoded, filePath);
    ctx.runtimeCache[key] = decoded;
    return decoded;
  }
  assertValidDecodedImage(cached, filePath);
  return cached;
}

async function buildReferenceStates(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<DecodedRefState[]> {
  const states: DecodedRefState[] = [];
  for (const state of invariant.expected?.states || []) {
    const file = resolveReferenceState(state, ctx);
    assertValidPngHeaderIfPng(file);
    states.push({ ...state, abs: file, img: await decodeCached(file, ctx, deps) });
  }
  return states;
}

async function computeSimilarityMatrix(refStates: readonly DecodedRefState[], candStates: readonly ExtractedVideoState[]): Promise<number[][]> {
  const matrix: number[][] = [];
  for (const ref of refStates) {
    const row: number[] = [];
    for (const cand of candStates) {
      const ssim = computeSSIM(ref.img, cand.img).ssim;
      const hashSim = dHashSimilarity(ref.dHash || computeDHash(ref.img), cand.dHash);
      row.push(0.7 * ssim + 0.3 * hashSim);
    }
    matrix.push(row);
  }
  return matrix;
}

async function verifyTimeline(invariant: Invariant, ctx: OracleContext, deps: VerifyDeps): Promise<OracleInvariantOutcome> {
  const tolerance = invariant.tolerance || {};
  const floor = typeof tolerance.stateMatchFloor === "number" ? tolerance.stateMatchFloor : 0.7;
  const expected = invariant.expected || {};
  const perceptualOnly = invariant.input?.perceptualOnly === true;

  const refStates = await buildReferenceStates(invariant, ctx, deps);
  if (refStates.length === 0) {
    throw new VibecodeError("CONTRACT_INVALID", `Invariant ${invariant.id} has no expected.states`);
  }

  let candStates: ExtractedVideoState[];
  const trimmedTarget = ctx.target ? ctx.target.trim() : "";
  const looksLikeUriScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmedTarget) && !/^[a-z]:[\\/]/i.test(trimmedTarget);
  const targetIsUri = Boolean(trimmedTarget && (/^https?:\/\//i.test(trimmedTarget) || looksLikeUriScheme || trimmedTarget.startsWith("//")));
  let targetIsUrl = false;
  let normalizedTarget: string | null = null;
  if (trimmedTarget) {
    if (targetIsUri) {
      try {
        const baseUrl = parseSafeHttpBaseUrl(trimmedTarget);
        targetIsUrl = true;
        normalizedTarget = /^https?:\/\//i.test(trimmedTarget) ? trimmedTarget : baseUrl.toString();
      } catch (err: unknown) {
        throw new VibecodeError("CONFIG_INVALID", redactSensitiveText(`Invalid video target URL: ${errorMessage(err)}`));
      }
    } else {
      if (STRICT_CONTROL_CHARS_RE.test(trimmedTarget)) {
        throw new VibecodeError("CONFIG_INVALID", "Video target path contains control characters.");
      }
      normalizedTarget = path.resolve(ctx.cwd || process.cwd(), trimmedTarget);
      if (isInsideVaultDirectory(trimmedTarget) || isInsideVaultDirectory(normalizedTarget)) {
        throw new VibecodeError("CONFIG_INVALID", "Target video path must not point inside a holdout vault directory.");
      }
    }
  }
  const cacheToken = !normalizedTarget
    ? null
    : targetIsUrl
      ? `url:${normalizedTarget}`
      : targetCacheToken(normalizedTarget);
  const cacheKey = cacheToken ? `video:${cacheToken}:${depsCacheToken(deps)}` : null;
  if (ctx.runtimeCache && cacheKey && Array.isArray(ctx.runtimeCache[cacheKey])) {
    candStates = ctx.runtimeCache[cacheKey] as ExtractedVideoState[];
  } else {
    const frames = await loadCandidateFrames(ctx.target, { ...ctx, currentInvariantId: invariant.id }, deps);
    for (const f of frames) {
      if (!f || typeof f.path !== "string" || !fs.existsSync(f.path)) {
        throw new VibecodeError(
          "EXEC_ERROR",
          `Extracted candidate frame missing on disk: ${f?.path ? path.basename(f.path) : "(unknown)"}`,
          {
            adapter: targetIsUrl ? "playwright" : "ffmpeg",
            fallbackHint: "Pass a directory of PNG keyframes with --target ./frames/",
            details: {
              source: normalizedTarget ? redactSensitiveText(normalizedTarget) : null,
              framePath: f?.path ? redactSensitiveText(f.path) : null
            }
          }
        );
      }
      if (isInsideVaultDirectory(f.path)) {
        throw new VibecodeError("CONFIG_INVALID", "Extracted video frame path must not point inside a holdout vault directory.");
      }
      assertValidPngHeaderIfPng(f.path);
    }
    const extracted = await extractStates(frames, { deps });
    for (const state of extracted.states) {
      assertValidDecodedImage(state.img, state.path);
    }
    candStates = extracted.states;
    if (ctx.runtimeCache && cacheKey) ctx.runtimeCache[cacheKey] = candStates;
  }

  if (candStates.length === 0) {
    return {
      status: "fail",
      score: 0,
      failures: ["candidate video produced no frames/states"],
      metrics: { stateCount: 0 }
    };
  }

  const simCacheKey =
    ctx.runtimeCache && cacheKey
      ? `vidsim:${refStates.map((s) => `${s.abs}:${s.dHash || ""}`).join("|")}:${cacheKey}`
      : null;
  let similarity: number[][];
  if (simCacheKey && Array.isArray(ctx.runtimeCache?.[simCacheKey])) {
    similarity = ctx.runtimeCache![simCacheKey] as number[][];
  } else {
    similarity = await computeSimilarityMatrix(refStates, candStates);
    if (simCacheKey && ctx.runtimeCache) ctx.runtimeCache[simCacheKey] = similarity;
  }
  const result = alignMonotone(similarity, floor);
  const failures: string[] = [];
  const metrics: Record<string, unknown> = {
    referenceStates: refStates.length,
    candidateStates: candStates.length,
    stateMatchFloor: floor,
    alignment: result.alignment.map((a) => ({
      stateId: refStates[a.stateIndex].id,
      candidateIndex: a.candidateIndex,
      similarity: Number(a.similarity.toFixed(4))
    }))
  };

  if (!result.complete) {
    const blocked = describeBlockedState(similarity, floor);
    const hardParity = result.alignment.length / refStates.length;
    metrics.hardParity = hardParity;
    if (blocked) {
      const ref = refStates[blocked.stateIndex];
      const where = blocked.bestCandidateIndex >= 0 ? `at candidate #${blocked.bestCandidateIndex}` : "no candidate frames";
      failures.push(
        `state ${ref.id} not reachable in monotonic order (best similarity ${blocked.bestSimilarity.toFixed(3)} ` +
          `${where}, floor ${floor})`
      );
    } else {
      failures.push("state sequence is not a strictly monotonic subsequence of the candidate timeline");
    }
    if (perceptualOnly) {
      // Soft invariant still reports the misalignment but scores any correctly aligned states.
      const alignedScore = result.alignment.length
        ? result.alignment.reduce((sum, a) => sum + a.similarity, 0) / result.alignment.length
        : 0;
      return { status: "fail", score: alignedScore, failures, metrics };
    }
    return { status: "fail", score: hardParity, failures, metrics };
  }

  metrics.hardParity = 1;

  if (!perceptualOnly) {
    return { status: "pass", score: 1, failures, metrics };
  }

  // Soft perceptual checks on aligned pairs.
  const minSSIM = typeof tolerance.minKeyframeSSIM === "number" ? tolerance.minKeyframeSSIM : 0.85;
  const maxHamming = typeof tolerance.maxHammingDistance === "number" ? tolerance.maxHammingDistance : 14;
  const minPalette = typeof tolerance.minPaletteSimilarity === "number" ? tolerance.minPaletteSimilarity : 0.8;
  const minMotionIoU = typeof tolerance.minMotionRegionIoU === "number" ? tolerance.minMotionRegionIoU : 0.55;

  const scores: number[] = [];
  const keyframes: Array<{
    stateId: string;
    candidateIndex: number;
    ssim: number;
    hammingDistance: number;
    paletteSimilarity: number;
  }> = [];
  for (const { stateIndex, candidateIndex } of result.alignment) {
    const ref = refStates[stateIndex];
    const cand = candStates[candidateIndex];
    const ssim = Math.max(0, Math.min(1, computeSSIM(ref.img, cand.img).ssim));
    const hamming = hammingDistanceHex(ref.dHash || computeDHash(ref.img), cand.dHash);
    const palette = comparePalettes(ref.palette || [], cand.palette || []);
    keyframes.push({
      stateId: ref.id,
      candidateIndex,
      ssim: Number(ssim.toFixed(4)),
      hammingDistance: hamming,
      paletteSimilarity: Number(palette.toFixed(4))
    });
    if (ssim < minSSIM) failures.push(`${ref.id}: ssim ${ssim.toFixed(4)} < ${minSSIM}`);
    if (hamming > maxHamming) failures.push(`${ref.id}: hammingDistance ${hamming} > ${maxHamming}`);
    if (palette < minPalette) failures.push(`${ref.id}: paletteSimilarity ${palette.toFixed(4)} < ${minPalette}`);
    scores.push(Math.max(0, Math.min(1, Math.min(ssim, palette))));
  }
  metrics.keyframes = keyframes;

  // Motion-region IoU across aligned transitions.
  const indexByStateId = new Map(result.alignment.map((a) => [refStates[a.stateIndex].id, a.candidateIndex]));
  const motion: Array<{ from: string; to: string; iou: number }> = [];
  for (const transition of expected.transitions || []) {
    const fromIdx = indexByStateId.get(transition.from);
    const toIdx = indexByStateId.get(transition.to);
    if (fromIdx == null || toIdx == null || !transition.changedRegion) continue;
    const { changedRegion } = changedRegionBetween(candStates[fromIdx].img, candStates[toIdx].img);
    const iou = bboxIoU(transition.changedRegion, changedRegion);
    motion.push({ from: transition.from, to: transition.to, iou: Number(iou.toFixed(4)) });
    if (iou < minMotionIoU) failures.push(`motion region ${transition.from}->${transition.to} IoU ${iou.toFixed(4)} < ${minMotionIoU}`);
    scores.push(iou);
  }
  metrics.motionRegions = motion;

  const score = scores.length ? Math.max(0, Math.min(1, scores.reduce((a, b) => a + b, 0) / scores.length)) : 1;
  return { status: failures.length ? "fail" : "pass", score, failures, metrics };
}

export async function verifyInvariant(
  invariant: Invariant,
  ctx: OracleContext,
  deps: VerifyDeps = {}
): Promise<OracleInvariantOutcome> {
  if (invariant.type !== "video_timeline") {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported video invariant type: ${invariant.type}`);
  }
  return verifyTimeline(invariant, ctx, deps);
}
