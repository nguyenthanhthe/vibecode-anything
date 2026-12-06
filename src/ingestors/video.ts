import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { VibecodeError } from "../core/errors.js";
import { STRICT_CONTROL_CHARS_RE, isInsideVaultDirectory } from "../core/security.js";
import { buildWindowsCmdSpawn, isWindowsCmdShim } from "../core/exec.js";
import { findFfmpeg } from "../core/adapters.js";
import {
  decodeImage,
  computeSSIM,
  computeDHash,
  hammingDistanceHex,
  computePixelDiff,
  extractPalette,
  extractLayoutRegions
} from "../core/visual.js";
import { ensureDir, saveArtifact, resolveWorkspace } from "../core/store.js";
import type {
  BBox,
  DecodedImage,
  Diagnostic,
  ExtractedVideoState,
  FfmpegAdapter,
  FfmpegFrame,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  RgbaImage,
  SubtitleCue,
  VerifyDeps,
  VideoStateExpected,
  VideoTransition
} from "../core/types.js";

export const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".gif", ".avi", ".m4v"]);
export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const DEDUPE_SSIM = 0.985;

/* ------------------------------------------------------------------ *
 * Subtitle parsing (.srt / .vtt)
 * ------------------------------------------------------------------ */

function parseTimestamp(ts: string): number | null {
  // HH:MM:SS.mmm | HH:MM:SS,mmm | MM:SS.mmm
  const m = String(ts).trim().match(/^(?:(\d{2,}):)?(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const hh = Number(m[1] || 0);
  const ms = Number(m[4].padEnd(3, "0"));
  return ((hh * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + ms;
}

export function parseCues(text: unknown): SubtitleCue[] {
  const body = String(text)
    .replace(/\r\n/g, "\n")
    .replace(/^\uFEFF/, "")
    .replace(/^WEBVTT[^\n]*\n+/, "");
  const cues: SubtitleCue[] = [];
  for (const block of body.split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
    if (lines.length < 2) continue;
    // Timing is on line 0, or line 1 when preceded by an SRT index / VTT cue id.
    const timingIndex = lines[0].includes("-->") ? 0 : lines[1]?.includes("-->") ? 1 : -1;
    if (timingIndex < 0) continue;
    const tm = lines[timingIndex].match(/^(.+?)\s+-->\s+(.+?)(?:\s+(?:align|position|line|size|region|vertical):.*)?$/);
    if (!tm) continue;
    const startMs = parseTimestamp(tm[1]);
    const endMs = parseTimestamp(tm[2]);
    if (startMs == null || endMs == null) continue;
    const textLines = lines
      .slice(timingIndex + 1)
      .map((l) => l.replace(/<[^>]+>/g, "").trim())
      .filter(Boolean);
    if (textLines.length === 0) continue;
    cues.push({ startMs, endMs, text: textLines.join(" ") });
  }
  return cues;
}

export const parseSrt = parseCues;
export const parseVtt = parseCues;

export function readSubtitles(filePath: string | null | undefined): SubtitleCue[] {
  if (!filePath || !fs.existsSync(filePath)) return [];
  return parseCues(fs.readFileSync(filePath, "utf8"));
}

function findSidecarSubtitles(sourcePath: string): string | null {
  const base = sourcePath.replace(/\.[^.\\/]+$/, "");
  for (const ext of [".srt", ".vtt"]) {
    if (fs.existsSync(base + ext)) return base + ext;
  }
  return null;
}

export function cueAt(cues: readonly SubtitleCue[], timestampMs: number): string | null {
  if (!Array.isArray(cues) || cues.length === 0) return null;
  const hit = cues.find((c) => timestampMs >= c.startMs && timestampMs <= c.endMs);
  if (hit) return hit.text;
  let best: SubtitleCue | null = null;
  let bestDist = Infinity;
  for (const c of cues) {
    const dist = timestampMs < c.startMs ? c.startMs - timestampMs : timestampMs - c.endMs;
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best && bestDist <= 1500 ? best.text : null;
}

/* ------------------------------------------------------------------ *
 * ffmpeg adapter (optional, injectable for tests)
 * ------------------------------------------------------------------ */

function tailDiagnostic(text: unknown, maxLen = 600): string {
  if (text == null) return "";
  const lines = String(text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const joined = lines.join("\n");
  return joined.length > maxLen ? joined.slice(-maxLen) : joined;
}

function cleanStaleFrames(outDir: string): void {
  ensureDir(outDir);
  for (const entry of fs.readdirSync(outDir)) {
    if (/^frame-\d+\.png$/i.test(entry)) {
      fs.rmSync(path.join(outDir, entry), { force: true });
    }
  }
}

function spawnCapture(cmd: string, args: readonly string[]) {
  const opts = {
    encoding: "utf8" as const,
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    shell: false as const
  };
  const res = isWindowsCmdShim(cmd)
    ? (() => {
        const spec = buildWindowsCmdSpawn(cmd, args);
        return spawnSync(spec.command, spec.args, {
          ...opts,
          windowsVerbatimArguments: spec.windowsVerbatimArguments
        });
      })()
    : spawnSync(cmd, args, opts);

  if (res.error) {
    const errCode = (res.error as NodeJS.ErrnoException).code;
    const stderr = tailDiagnostic(res.stderr);
    throw new VibecodeError(
      "EXEC_ERROR",
      `Failed to execute ${path.basename(cmd)}${errCode ? ` (${errCode})` : ""}: ${res.error.message}`,
      {
        adapter: "ffmpeg",
        fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/",
        details: {
          command: cmd,
          args: [...args],
          errorCode: errCode || null,
          signal: res.signal || null,
          stderr
        }
      }
    );
  }
  return res;
}

/** Parse `showinfo` scene timestamps from ffmpeg stderr/stdout. */
export function parseSceneTimestamps(logText: unknown): number[] {
  if (logText == null) return [];
  const normalized = String(logText).replace(/\r\n?/g, "\n");
  const times: number[] = [];
  const re = /pts_time:\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?=$|[\s,;])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized))) {
    const sec = Number(m[1]);
    if (!Number.isFinite(sec)) continue;
    const ms = sec <= 0 ? 0 : Math.round(sec * 1000);
    times.push(ms);
  }
  return [...new Set(times)].sort((a, b) => a - b);
}

function parseNonNegativeSecondsMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? (value === 0 ? 0 : Math.round(value * 1000)) : null;
  }
  if (typeof value !== "string") return null;
  const s = value.replace(/\r/g, "").trim();
  if (!s || /^n\/a$/i.test(s)) return null;
  const sec = Number(s);
  if (!Number.isFinite(sec) || sec < 0) return null;
  return sec === 0 ? 0 : Math.round(sec * 1000);
}

export function parseFfprobeDurationMs(stdout: unknown): number | null {
  if (stdout == null) return null;
  const text = String(stdout).replace(/\r/g, "").trim();
  if (!text) return null;
  // supports plain multi-line output and JSON `{"format":{"duration":"6.400000"},"streams":[...]}`
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as {
        format?: { duration?: unknown };
        streams?: Array<{ duration?: unknown }>;
      };
      const formatMs = parseNonNegativeSecondsMs(parsed?.format?.duration);
      if (formatMs !== null) return formatMs;
      if (Array.isArray(parsed?.streams)) {
        for (const stream of parsed.streams) {
          const streamMs = parseNonNegativeSecondsMs(stream?.duration);
          if (streamMs !== null) return streamMs;
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  for (const line of text.split("\n")) {
    const ms = parseNonNegativeSecondsMs(line);
    if (ms !== null) return ms;
  }
  return null;
}

function periodicTimestamps(durationMs: number, maxFrames: number): number[] {
  const hasDuration = Number.isFinite(durationMs) && durationMs > 0;
  const rawTotal = hasDuration ? durationMs : maxFrames * 1000;
  const count = Math.max(1, maxFrames);
  if (count === 1) return [0];
  const endMs = hasDuration && durationMs > 100 ? Math.max(0, durationMs - 50) : rawTotal;
  const step = endMs / (count - 1);
  const raw = Array.from({ length: count }, (_, i) => (i === count - 1 ? Math.round(endMs) : Math.round(i * step)));
  return [...new Set(raw)].sort((a, b) => a - b);
}

const INVALID_CROP_MESSAGE =
  "Invalid --crop value; expected w:h:x:y with positive width/height and non-negative offsets.";

/** Validate and normalize an ffmpeg `w:h:x:y` crop specification. */
export function parseCropFilter(crop: unknown): string | undefined {
  if (crop === undefined || crop === null || crop === "") return undefined;
  if (typeof crop !== "string") {
    throw new VibecodeError("CONTRACT_INVALID", INVALID_CROP_MESSAGE);
  }
  const match = crop.match(/^\s*(\d+):(\d+):(\d+):(\d+)\s*$/);
  if (!match) {
    throw new VibecodeError("CONTRACT_INVALID", INVALID_CROP_MESSAGE);
  }
  const w = Number(match[1]);
  const h = Number(match[2]);
  const x = Number(match[3]);
  const y = Number(match[4]);
  if (
    !Number.isSafeInteger(w) ||
    !Number.isSafeInteger(h) ||
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    w <= 0 ||
    h <= 0 ||
    x < 0 ||
    y < 0
  ) {
    throw new VibecodeError("CONTRACT_INVALID", INVALID_CROP_MESSAGE);
  }
  return `${w}:${h}:${x}:${y}`;
}

/**
 * Resolve the ffmpeg adapter.
 * - `deps.ffmpegAdapter` explicitly set (object or `null`) wins — `null` models "absent" in tests.
 * - Otherwise probe the real binaries.
 */
export function resolveFfmpegAdapter(deps: IngestDeps | VerifyDeps = {}): FfmpegAdapter | null {
  if (Object.prototype.hasOwnProperty.call(deps, "ffmpegAdapter")) return deps.ffmpegAdapter || null;
  const bins = findFfmpeg(deps);
  if (!bins.ffmpeg || !bins.ffprobe) return null;
  const ffmpegBin = bins.ffmpeg;
  const ffprobeBin = bins.ffprobe;
  return {
    ffmpeg: ffmpegBin,
    ffprobe: ffprobeBin,
    probeDuration: (src: string) => {
      const res = spawnCapture(ffprobeBin, [
        "-v", "error",
        "-show_entries", "format=duration:stream=duration",
        "-of", "json",
        src
      ]);
      return res.status === 0 ? parseFfprobeDurationMs(res.stdout) : null;
    },
    probeScenes: (src: string, sceneThreshold: number, maxFrames: number, options?: { crop?: string }) => {
      const crop = parseCropFilter(options?.crop);
      const vf = crop
        ? `crop=${crop},select='gt(scene\\,${sceneThreshold})',showinfo`
        : `select='gt(scene\\,${sceneThreshold})',showinfo`;
      const res = spawnCapture(ffmpegBin, [
        "-hide_banner", "-i", src,
        "-vf", vf,
        "-f", "null", "-"
      ]);
      const times = parseSceneTimestamps(`${res.stderr || ""}\n${res.stdout || ""}`);
      if (res.status !== 0 && times.length === 0) {
        const stderr = tailDiagnostic(res.stderr);
        throw new VibecodeError(
          "EXEC_ERROR",
          `ffmpeg scene detection failed (exit ${res.status ?? "unknown"})${stderr ? `: ${stderr}` : ""}`,
          {
            adapter: "ffmpeg",
            fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/",
            details: {
              exitCode: res.status,
              signal: res.signal || null,
              stderr,
              source: src
            }
          }
        );
      }
      return times.length ? times.slice(0, maxFrames) : null;
    },
    extractFrames: (src: string, timestampsMs: number[], outDir: string, options?: { crop?: string }) => {
      const crop = parseCropFilter(options?.crop);
      const cropArgs = crop ? ["-vf", `crop=${crop}`] : [];
      cleanStaleFrames(outDir);
      const out: FfmpegFrame[] = [];
      let lastExitCode: number | null = null;
      let lastStderr = "";
      for (let i = 0; i < timestampsMs.length; i++) {
        const tsMs = Math.max(0, timestampsMs[i]);
        const file = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
        const res = spawnCapture(ffmpegBin, [
          "-hide_banner", "-loglevel", "error", "-y",
          "-ss", String(tsMs / 1000),
          "-i", src, ...cropArgs, "-frames:v", "1", file
        ]);
        if (res.status !== 0) {
          lastExitCode = res.status;
          const diag = tailDiagnostic(res.stderr);
          if (diag) lastStderr = diag;
          break;
        }
        if (!fs.existsSync(file) && tsMs > 0) {
          const retryMs = Math.max(0, tsMs - 150);
          const retryRes = spawnCapture(ffmpegBin, [
            "-hide_banner", "-loglevel", "error", "-y",
            "-ss", String(retryMs / 1000),
            "-i", src, ...cropArgs, "-frames:v", "1", file
          ]);
          if (retryRes.status !== 0) {
            lastExitCode = retryRes.status;
            const diag = tailDiagnostic(retryRes.stderr);
            if (diag) lastStderr = diag;
            break;
          }
          const retryDiag = tailDiagnostic(retryRes.stderr);
          if (retryDiag) lastStderr = retryDiag;
        }
        if (fs.existsSync(file)) {
          out.push({ path: file, timestampMs: tsMs });
        } else {
          const diag = tailDiagnostic(res.stderr);
          if (diag) lastStderr = diag;
        }
      }
      if (out.length === 0) {
        throw new VibecodeError(
          "EXEC_ERROR",
          `ffmpeg did not produce any keyframe images${lastExitCode != null ? ` (exit ${lastExitCode})` : ""}${lastStderr ? `: ${lastStderr}` : "."}`,
          {
            adapter: "ffmpeg",
            fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/",
            details: { exitCode: lastExitCode, stderr: lastStderr, source: src }
          }
        );
      }
      return out;
    }
  };
}

export function ffmpegMissingError(): VibecodeError {
  return new VibecodeError("ADAPTER_MISSING", "ffmpeg/ffprobe are required to ingest video files.", {
    adapter: "ffmpeg",
    installHint:
      "Install ffmpeg and ensure ffmpeg/ffprobe are on PATH (or set VIBECODE_FFMPEG_PATH/VIBECODE_FFPROBE_PATH).",
    fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/"
  });
}

/** Extract ordered keyframe files + duration from a video file via the adapter. */
export function extractVideoFrames(
  absSource: string,
  {
    cwd,
    cacheDir,
    sceneThreshold = 0.18,
    maxFrames = 12,
    cacheKey = "ingest",
    crop
  }: { cwd?: string; cacheDir?: string; sceneThreshold?: number; maxFrames?: number; cacheKey?: string; crop?: string },
  adapter: FfmpegAdapter | null
): { frames: FfmpegFrame[]; durationMs: number } {
  const normalizedCrop = parseCropFilter(crop);
  if (!adapter) throw ffmpegMissingError();
  const effectiveMaxFrames = Math.max(1, Math.floor(maxFrames));
  const rawDuration = adapter.probeDuration(absSource);
  const durationMs = typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
  const maxTs = durationMs > 20 ? Math.max(0, durationMs - 20) : null;
  const normalizeTs = (t: number): number => {
    const nonNeg = Number.isFinite(t) ? Math.max(0, Math.round(t)) : 0;
    return maxTs !== null ? Math.min(maxTs, nonNeg) : nonNeg;
  };

  const rawScenes = adapter.probeScenes(absSource, sceneThreshold, effectiveMaxFrames, { crop: normalizedCrop });
  const sceneTs = Array.isArray(rawScenes) ? rawScenes : [];
  const normalizedSceneTs = [
    ...new Set((sceneTs.length > 0 ? [0, ...sceneTs] : []).map(normalizeTs))
  ].sort((a, b) => a - b);

  let timestamps: number[];
  if (sceneTs.length === 0 || normalizedSceneTs.length < effectiveMaxFrames) {
    const uniform = periodicTimestamps(durationMs, effectiveMaxFrames);
    const minGapMs = Math.min(
      100,
      Math.max(10, Math.floor((durationMs || effectiveMaxFrames * 1000) / (effectiveMaxFrames * 4)))
    );
    const kept: number[] = normalizedSceneTs.length > 0 ? [...normalizedSceneTs] : [normalizeTs(0)];
    for (const u of uniform) {
      if (kept.length >= effectiveMaxFrames) break;
      const nu = normalizeTs(u);
      if (kept.some((k) => Math.abs(k - nu) <= minGapMs)) continue;
      kept.push(nu);
    }
    timestamps = kept.sort((a, b) => a - b).slice(0, effectiveMaxFrames);
  } else {
    timestamps = normalizedSceneTs.slice(0, effectiveMaxFrames);
  }

  let effectiveCacheDir: string;
  if (typeof cacheDir === "string" && cacheDir.trim().length > 0) {
    if (STRICT_CONTROL_CHARS_RE.test(cacheDir) || isInsideVaultDirectory(cacheDir)) {
      throw new VibecodeError(
        "CONFIG_INVALID",
        "Cache directory must remain outside vault directories and contain no control characters."
      );
    }
    effectiveCacheDir = path.resolve(cacheDir);
  } else {
    effectiveCacheDir = resolveWorkspace(cwd).cacheDir;
  }
  const outDir = path.join(effectiveCacheDir, "video-frames", String(cacheKey).replace(/[^A-Za-z0-9_.-]+/g, "-"));
  cleanStaleFrames(outDir);
  const frames = adapter.extractFrames(absSource, timestamps, outDir, { crop: normalizedCrop }) || [];
  if (frames.length === 0) {
    throw new VibecodeError("EXEC_ERROR", "ffmpeg did not produce any keyframe images.", {
      adapter: "ffmpeg",
      fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/",
      details: { exitCode: null, stderr: "", source: absSource }
    });
  }
  return { frames, durationMs };
}

/* ------------------------------------------------------------------ *
 * Frame directory + state extraction
 * ------------------------------------------------------------------ */

export function listFrameFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))
    .map((f) => path.join(dir, f));
}

export function bboxFromDiffMask(diffMask: RgbaImage): BBox {
  const { width, height, data } = diffMask;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      // computePixelDiff paints changed pixels pure red
      if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 255) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return { x: 0, y: 0, w: 0, h: 0 };
  return {
    x: minX / width,
    y: minY / height,
    w: (maxX - minX + 1) / width,
    h: (maxY - minY + 1) / height
  };
}

export function changedRegionBetween(
  imgA: RgbaImage,
  imgB: RgbaImage,
  { colorDelta = 0.1 }: { colorDelta?: number } = {}
): { changedRegion: BBox; diffRatio: number } {
  const diff = computePixelDiff(imgA, imgB, { colorDelta });
  return { changedRegion: bboxFromDiffMask(diff.diffMask), diffRatio: diff.diffRatio };
}

/** Decode + dedupe frames (SSIM > 0.985) into an ordered state timeline. */
export async function extractStates(
  frames: readonly FfmpegFrame[],
  { cues = [], deps = {}, colorDelta = 0.1 }: { cues?: readonly SubtitleCue[]; deps?: IngestDeps | VerifyDeps; colorDelta?: number } = {}
): Promise<{ states: ExtractedVideoState[]; transitions: VideoTransition[] }> {
  const decoded: Array<FfmpegFrame & { img: DecodedImage }> = [];
  for (const frame of frames) {
    decoded.push({ ...frame, img: await decodeImage(frame.path, deps) });
  }
  if (decoded.length === 0) return { states: [], transitions: [] };

  const kept = [decoded[0]];
  for (let i = 1; i < decoded.length; i++) {
    const cur = decoded[i];
    if (computeSSIM(kept[kept.length - 1].img, cur.img).ssim > DEDUPE_SSIM) continue;
    kept.push(cur);
  }

  const states: ExtractedVideoState[] = kept.map((frame, i) => ({
    id: `state-${i}`,
    timestampMs: Number.isFinite(frame.timestampMs) ? frame.timestampMs : i * 1000,
    path: frame.path,
    img: frame.img,
    dHash: computeDHash(frame.img),
    palette: extractPalette(frame.img, 6),
    regions: extractLayoutRegions(frame.img, { maxDepth: 2 }),
    subtitleCue: cueAt(cues, Number.isFinite(frame.timestampMs) ? frame.timestampMs : i * 1000)
  }));

  const transitions: VideoTransition[] = [];
  for (let i = 0; i < states.length - 1; i++) {
    const a = states[i];
    const b = states[i + 1];
    const { changedRegion, diffRatio } = changedRegionBetween(a.img, b.img, { colorDelta });
    const ssimDelta = 1 - computeSSIM(a.img, b.img).ssim;
    transitions.push({
      from: a.id,
      to: b.id,
      changedRegion,
      minDeltaSSIM: Number(Math.max(0, ssimDelta).toFixed(4)),
      eventHint: diffRatio > 0.2 ? "screen_transition" : "minor_change",
      audioCue: null,
      subtitleCue: b.subtitleCue || null
    });
  }

  return { states, transitions };
}

/* ------------------------------------------------------------------ *
 * Ingestor entrypoint
 * ------------------------------------------------------------------ */

export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "Video ingestor requires --source <video-file-or-frames-dir>");
  }
  const cwd = options.cwd || process.cwd();
  const absSource = path.resolve(cwd, source);
  if (!fs.existsSync(absSource)) {
    throw new VibecodeError("TARGET_MISSING", `Video source not found: ${source}`);
  }

  const crop = parseCropFilter(options.crop);
  const sceneThreshold = typeof options.sceneThreshold === "number" ? options.sceneThreshold : 0.18;
  const maxFrames =
    typeof options.maxFrames === "number" && Number.isFinite(options.maxFrames) && options.maxFrames > 0
      ? Math.floor(options.maxFrames)
      : 12;

  let frames: FfmpegFrame[] = [];
  let cues: SubtitleCue[] = [];
  let durationMs = 0;
  const warnings: Diagnostic[] = [];

  if (fs.statSync(absSource).isDirectory()) {
    const files = listFrameFiles(absSource);
    if (files.length === 0) {
      throw new VibecodeError("UNSUPPORTED_FORMAT", `No PNG/JPEG frames found in directory: ${source}`, {
        fallbackHint: "Pass a directory of ordered PNG keyframes with --source ./frames/"
      });
    }
    frames = files.map((p, i) => ({ path: p, timestampMs: i * 1000 }));
    let sidecar = findSidecarSubtitles(path.join(absSource, "captions")) || findSidecarSubtitles(path.join(absSource, "subtitles"));
    if (!sidecar) {
      const anySub = fs
        .readdirSync(absSource)
        .filter((f) => /\.(srt|vtt)$/i.test(f))
        .sort()[0];
      if (anySub) sidecar = path.join(absSource, anySub);
    }
    if (sidecar) cues = readSubtitles(sidecar);
  } else {
    const ext = path.extname(absSource).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) {
      throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported video source format: ${ext || "(none)"}`, {
        fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/"
      });
    }
    const adapter = resolveFfmpegAdapter(deps);
    if (!adapter) throw ffmpegMissingError();
    const extracted = extractVideoFrames(absSource, { cwd, sceneThreshold, maxFrames, crop }, adapter);
    frames = extracted.frames;
    durationMs = extracted.durationMs;
    const sidecar = findSidecarSubtitles(absSource);
    if (sidecar) cues = readSubtitles(sidecar);
  }

  const { states, transitions } = await extractStates(frames, { cues, deps });
  if (states.length === 0) {
    warnings.push({ code: "ADAPTER_DEGRADED", message: "Video ingestor produced no states." });
  }
  if (!durationMs) durationMs = states.length ? states[states.length - 1].timestampMs : 0;

  const { artifactsDir } = resolveWorkspace(cwd);
  ensureDir(artifactsDir);
  const artifacts: Record<string, string> = {};
  const publicStates: VideoStateExpected[] = states.map((s, i) => {
    const artKey = `frame-${String(i).padStart(3, "0")}`;
    const ext = path.extname(s.path).toLowerCase() || ".png";
    artifacts[artKey] = saveArtifact(fs.readFileSync(s.path), `frames/${artKey}${ext}`, cwd);
    return {
      id: s.id,
      timestampMs: s.timestampMs,
      keyframeArtifact: artKey,
      dHash: s.dHash,
      palette: s.palette,
      regions: s.regions,
      subtitleCue: s.subtitleCue,
      required: true
    };
  });

  // Adaptive stateMatchFloor: prevent distinct states with shared UI backgrounds
  // (e.g. modals/dashboards) from masquerading as each other when reordered.
  let maxCrossSim = 0;
  for (let i = 0; i < states.length; i++) {
    for (let j = i + 1; j < states.length; j++) {
      const ssim = computeSSIM(states[i].img, states[j].img).ssim;
      const hashSim = Math.max(0, 1 - hammingDistanceHex(states[i].dHash, states[j].dHash) / 64);
      const sim = 0.7 * ssim + 0.3 * hashSim;
      if (sim > maxCrossSim) maxCrossSim = sim;
    }
  }
  const stateMatchFloor =
    maxCrossSim >= 0.68
      ? Math.min(0.95, Number((maxCrossSim + (1 - maxCrossSim) * 0.2).toFixed(4)))
      : 0.7;

  const tolerance = {
    stateMatchFloor,
    minKeyframeSSIM: 0.85,
    maxHammingDistance: 14,
    minMotionRegionIoU: 0.55
  };

  const invariants: Invariant[] = [];
  if (publicStates.length > 0) {
    invariants.push({
      id: "inv-vid-timeline",
      domain: "video",
      type: "video_timeline",
      severity: "hard",
      description: "Video state sequence matches the reference in strictly monotonic order",
      tags: ["video", "timeline", "hard"],
      sourceId: "src-1",
      input: { orderMode: "monotonic_subsequence" },
      expected: { durationMs, states: publicStates, transitions },
      tolerance
    });

    invariants.push({
      id: "inv-vid-perceptual",
      domain: "video",
      type: "video_timeline",
      severity: "soft",
      description: "Keyframe perceptual similarity (SSIM/palette) and motion regions match reference",
      tags: ["video", "perceptual", "soft"],
      sourceId: "src-1",
      input: { orderMode: "monotonic_subsequence", perceptualOnly: true },
      expected: {
        states: publicStates.map((s) => ({ id: s.id, keyframeArtifact: s.keyframeArtifact, dHash: s.dHash, palette: s.palette })),
        transitions
      },
      tolerance
    });
  }

  return {
    domain: "video",
    sources: [
      {
        id: "src-1",
        kind: "video",
        ref: source,
        meta: {
          frameCount: frames.length,
          stateCount: publicStates.length,
          durationMs,
          hasSubtitles: cues.length > 0,
          ...(crop ? { crop } : {})
        }
      }
    ],
    artifacts: { root: ".vibecode/artifacts", files: artifacts },
    invariants,
    warnings
  };
}
