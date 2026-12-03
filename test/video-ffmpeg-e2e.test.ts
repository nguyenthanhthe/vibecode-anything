import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { findFfmpeg } from "../dist/core/adapters.js";
import { VibecodeError } from "../dist/core/errors.js";
import { encodePng, readImageDimensions } from "../dist/core/png.js";
import { validateContract } from "../dist/core/schema.js";
import { resolveWorkspace } from "../dist/core/store.js";
import {
  ingest as ingestVideo,
  parseSceneTimestamps,
  parseFfprobeDurationMs,
  extractVideoFrames,
  resolveFfmpegAdapter
} from "../dist/ingestors/video.js";
import { loadCandidateFrames, verifyInvariant as verifyVideoInvariant } from "../dist/oracles/video.js";
import { verifyContract } from "../dist/oracles/index.js";
import type {
  ContractV02,
  FfmpegAdapter,
  IngestResult,
  OracleContext,
  RgbaImage
} from "../dist/core/types.js";

type ScenePalette = {
  s0bg: string;
  s0a: string;
  s0b: string;
  s1bg: string;
  s1a: string;
  s1b: string;
  s2bg: string;
  s2a: string;
  s2b: string;
  s3bg: string;
  s3a: string;
  s3b: string;
};

const REF_PALETTE: ScenePalette = {
  s0bg: "#E8F4FF",
  s0a: "#1E3A8A",
  s0b: "#DC2626",
  s1bg: "#111827",
  s1a: "#FDE047",
  s1b: "#16A34A",
  s2bg: "#7C2D12",
  s2a: "#F8FAFC",
  s2b: "#2563EB",
  s3bg: "#DCFCE7",
  s3a: "#312E81",
  s3b: "#F97316"
};

// Hue-shifted palette with matched luminance: hard timeline matches cleanly while soft palette fails.
const TINTED_PALETTE: ScenePalette = {
  s0bg: "#FFE8F4",
  s0a: "#6B2118",
  s0b: "#15803D",
  s1bg: "#1F122B",
  s1a: "#67E8F9",
  s1b: "#C026D3",
  s2bg: "#134E4A",
  s2a: "#FEF08A",
  s2b: "#9333EA",
  s3bg: "#FFEDD5",
  s3a: "#14532D",
  s3b: "#06B6D4"
};

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vibecode-e2e-${prefix}-`));
}

function makeSolidImage(width: number, height: number, rgb: [number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgb[0];
    data[i + 1] = rgb[1];
    data[i + 2] = rgb[2];
    data[i + 3] = 255;
  }
  return { width, height, data };
}

function makeContract(result: IngestResult): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    createdAt: "2026-01-01T00:00:00.000Z",
    generator: { name: "vibecode-anything", version: "0.3.0", adapter: "video" },
    target: { name: "video-e2e", domains: ["video"], sources: result.sources },
    artifacts: result.artifacts,
    thresholds: {
      hardBehavioralParity: 1.0,
      softPerceptualParity: 0.85,
      softGateMode: "warn",
      defaults: {
        minSSIM: 0.85,
        maxPixelDiffRatio: 0.1,
        colorDelta: 0.1,
        minLayoutIoU: 0.75,
        minPaletteSimilarity: 0.8,
        stateMatchFloor: 0.7,
        minMotionRegionIoU: 0.55
      }
    },
    invariants: result.invariants
  };
}

function buildSceneFilters(p: ScenePalette): string[] {
  return [
    `color=c=${p.s0bg}:s=160x120:d=1:r=10,drawbox=x=0:y=0:w=64:h=120:c=${p.s0a}:t=fill,drawbox=x=72:y=72:w=80:h=40:c=${p.s0b}:t=fill`,
    `color=c=${p.s1bg}:s=160x120:d=1:r=10,drawbox=x=0:y=0:w=160:h=36:c=${p.s1a}:t=fill,drawbox=x=96:y=44:w=56:h=68:c=${p.s1b}:t=fill`,
    `color=c=${p.s2bg}:s=160x120:d=1:r=10,drawbox=x=12:y=14:w=136:h=34:c=${p.s2a}:t=fill,drawbox=x=12:y=66:w=136:h=38:c=${p.s2b}:t=fill`,
    `color=c=${p.s3bg}:s=160x120:d=1:r=10,drawbox=x=24:y=16:w=112:h=88:c=${p.s3a}:t=fill,drawbox=x=52:y=38:w=56:h=44:c=${p.s3b}:t=fill`
  ];
}

function synthMultiSceneMp4(
  ffmpegBin: string,
  outPath: string,
  palette: ScenePalette,
  order: readonly number[] = [0, 1, 2, 3]
): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const scenes = buildSceneFilters(palette);
  const parts = order.map((idx, i) => `${scenes[idx]}[v${i}]`);
  const inputs = order.map((_, i) => `[v${i}]`).join("");
  const lavfiGraph = [...parts, `${inputs}concat=n=${order.length}:v=1:a=0,format=yuv420p`].join(";");
  const res = spawnSync(
    ffmpegBin,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      lavfiGraph,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-r",
      "10",
      outPath
    ],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(res.error, undefined, `ffmpeg spawn error: ${res.error?.message}`);
  assert.equal(res.status, 0, `ffmpeg failed creating ${outPath}: ${res.stderr}`);
}

function synthStaticMp4(ffmpegBin: string, outPath: string, durationSec = 2): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const graph = `color=c=#3B82F6:s=160x120:d=${durationSec}:r=10,drawbox=x=24:y=24:w=112:h=72:c=#FACC15:t=fill,format=yuv420p`;
  const res = spawnSync(
    ffmpegBin,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      graph,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-r",
      "10",
      outPath
    ],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(res.error, undefined, `ffmpeg spawn error: ${res.error?.message}`);
  assert.equal(res.status, 0, `ffmpeg failed creating ${outPath}: ${res.stderr}`);
}

/* ---------------------------------------------------------------- *
 * Deterministic unit tests (no external binaries required)
 * ---------------------------------------------------------------- */

test("parseSceneTimestamps handles CRLF, whitespace, scientific notation, negative near-zero, N/A, and duplicates", () => {
  const log = [
    "[Parsed_showinfo_1 @ 0001] n:  3 pts:  125000 \t pts_time: 1.25e+01 , pos: 9000",
    "[Parsed_showinfo_1 @ 0001] n:  1 pts:     500   pts_time:5e-2   pos:  400",
    "[Parsed_showinfo_1 @ 0001] n:  0 pts:      -4   pts_time:-0.0004  pos:  100",
    "[Parsed_showinfo_1 @ 0001] n:  9 pts:   N/A     pts_time:N/A     pos:  200",
    "[Parsed_showinfo_1 @ 0001] n:  2 pts:   10000   pts_time:  0.050000; pos: 410",
    "[Parsed_showinfo_1 @ 0001] n:  4 pts:   15000   pts_time:  +2.345  pos: 500"
  ].join("\r\n");

  const parsed = parseSceneTimestamps(log);
  assert.deepEqual(parsed, [0, 50, 2345, 12500]);
  assert.equal(Object.is(parsed[0], 0), true, "clamped negative timestamp must be positive 0");
  assert.deepEqual(parseSceneTimestamps(null), []);
  assert.deepEqual(parseSceneTimestamps(undefined), []);
  assert.deepEqual(parseSceneTimestamps(""), []);
});

test("parseFfprobeDurationMs handles plain, CRLF, multi-line, N/A, negative, and JSON stream fallbacks", () => {
  assert.equal(parseFfprobeDurationMs("6.400000\n"), 6400);
  assert.equal(parseFfprobeDurationMs("2.500000\r\n"), 2500);
  assert.equal(parseFfprobeDurationMs("0\r\n"), 0);
  assert.equal(parseFfprobeDurationMs("N/A\r\n"), null);
  assert.equal(parseFfprobeDurationMs("n/a"), null);
  assert.equal(parseFfprobeDurationMs("-1.5\n"), null);
  assert.equal(parseFfprobeDurationMs("-0.001"), null);
  assert.equal(parseFfprobeDurationMs("NaN\n"), null);
  assert.equal(parseFfprobeDurationMs("Infinity\n"), null);
  assert.equal(parseFfprobeDurationMs("\r\nN/A\r\n   \n3.750000\r\n"), 3750);
  assert.equal(parseFfprobeDurationMs('{"format":{"duration":"4.100000"}}'), 4100);
  assert.equal(
    parseFfprobeDurationMs(
      '{"format":{"duration":"N/A"},"streams":[{"duration":"N/A"},{"duration":"5.250000"}]}'
    ),
    5250
  );
  assert.equal(
    parseFfprobeDurationMs('{"format":{"duration":null},"streams":[{"duration":false},{"duration":-2},{"duration":1.2}]}'),
    1200
  );
  assert.equal(parseFfprobeDurationMs('{"format":{"duration":null}}'), null);
  assert.equal(parseFfprobeDurationMs("{not-valid-json"), null);
  assert.equal(parseFfprobeDurationMs(null), null);
});

test("extractVideoFrames cleans stale frame-*.png files, clamps EOF seeks, and surfaces rich EXEC_ERROR diagnostics", async () => {
  const dir = tmpDir("unit-extract");
  try {
    const videoFile = path.join(dir, "sample video.mp4");
    fs.writeFileSync(videoFile, "placeholder");

    const { cacheDir } = resolveWorkspace(dir);
    const cacheKey = "stale-check";
    const expectedOutDir = path.join(cacheDir, "video-frames", cacheKey);
    fs.mkdirSync(expectedOutDir, { recursive: true });
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(expectedOutDir, `frame-00${i}.png`), "stale-png");
    }
    fs.writeFileSync(path.join(expectedOutDir, "keep-me.txt"), "keep");

    let recordedTimestamps: number[] = [];
    let staleRemainingAtCall: string[] = [];
    const adapter: FfmpegAdapter = {
      probeDuration: () => 4000,
      probeScenes: () => [1200, 4000, 4500],
      extractFrames: (_src, timestampsMs, outDir) => {
        staleRemainingAtCall = fs.readdirSync(outDir).filter((f) => /^frame-\d+\.png$/i.test(f));
        recordedTimestamps = [...timestampsMs];
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(out, encodePng(makeSolidImage(16, 16, [i * 40, 80, 120])));
          return { path: out, timestampMs: ts };
        });
      }
    };

    const res = extractVideoFrames(videoFile, { cwd: dir, cacheKey, maxFrames: 3 }, adapter);
    assert.deepEqual(staleRemainingAtCall, [], "stale frame-*.png files must be cleaned before extraction");
    assert.equal(fs.existsSync(path.join(expectedOutDir, "keep-me.txt")), true);
    assert.equal(fs.existsSync(path.join(expectedOutDir, "frame-004.png")), false);
    assert.deepEqual(recordedTimestamps, [0, 1200, 3980]);
    assert.equal(res.frames.length, 3);

    // Periodic fallback caps final timestamp at durationMs - 50 when durationMs > 100.
    let periodicTimestampsSeen: number[] = [];
    const periodicAdapter: FfmpegAdapter = {
      probeDuration: () => 4000,
      probeScenes: () => null,
      extractFrames: (_src, timestampsMs, outDir) => {
        periodicTimestampsSeen = [...timestampsMs];
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(out, encodePng(makeSolidImage(16, 16, [20, 40, 60])));
          return { path: out, timestampMs: ts };
        });
      }
    };
    extractVideoFrames(videoFile, { cwd: dir, cacheKey: "periodic-cap", maxFrames: 4 }, periodicAdapter);
    assert.equal(periodicTimestampsSeen[0], 0);
    assert.equal(periodicTimestampsSeen[periodicTimestampsSeen.length - 1], 3950);

    // Zero frames produced -> EXEC_ERROR with fallbackHint and details.source.
    const emptyAdapter: FfmpegAdapter = {
      probeDuration: () => 1000,
      probeScenes: () => [0],
      extractFrames: () => []
    };
    assert.throws(
      () => extractVideoFrames(videoFile, { cwd: dir, cacheKey: "empty-frames" }, emptyAdapter),
      (err: unknown) => {
        const ve = err as VibecodeError;
        assert.equal(ve.code, "EXEC_ERROR");
        assert.match(ve.fallbackHint || "", /--source \.\/frames\//);
        assert.equal((ve.details as { source?: string }).source, path.resolve(videoFile));
        return true;
      }
    );

    // Structured EXEC_ERROR thrown by adapter propagates intact through loadCandidateFrames.
    const failingAdapter: FfmpegAdapter = {
      probeDuration: () => null,
      probeScenes: () => {
        throw new VibecodeError("EXEC_ERROR", "mock ffmpeg failure", {
          adapter: "ffmpeg",
          fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/",
          details: { exitCode: 1, stderr: "moov atom not found", source: videoFile }
        });
      },
      extractFrames: () => []
    };
    await assert.rejects(
      () => loadCandidateFrames(videoFile, { target: videoFile, cwd: dir, currentInvariantId: "inv-vid-timeline" }, { ffmpegAdapter: failingAdapter }),
      (err: unknown) => {
        const ve = err as VibecodeError;
        assert.equal(ve.code, "EXEC_ERROR");
        assert.equal(ve.message, "mock ffmpeg failure");
        assert.equal((ve.details as { exitCode?: number; stderr?: string }).exitCode, 1);
        assert.equal((ve.details as { stderr?: string }).stderr, "moov atom not found");
        return true;
      }
    );

    // Also verify missing executable throws structured EXEC_ERROR via real resolveFfmpegAdapter if binary disappears
    assert.equal(resolveFfmpegAdapter({ ffmpegAdapter: null }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveFfmpegAdapter wires -vf crop into probeScenes, extractFrames, and retry capture, and rejects invalid crop", () => {
  const dir = tmpDir("unit-crop-args");
  const prevFfmpeg = process.env.VIBECODE_FFMPEG_PATH;
  const prevFfprobe = process.env.VIBECODE_FFPROBE_PATH;
  try {
    const logFile = path.join(dir, "invocations.jsonl");
    const driverMjs = path.join(dir, "mock-ffmpeg.mjs");
    const pngBytes = encodePng(makeSolidImage(16, 16, [40, 120, 200]));
    fs.writeFileSync(
      driverMjs,
      [
        'import fs from "node:fs";',
        `const logFile = ${JSON.stringify(logFile)};`,
        `const pngB64 = ${JSON.stringify(pngBytes.toString("base64"))};`,
        'const mode = process.argv[2];',
        'const args = process.argv.slice(3);',
        'fs.appendFileSync(logFile, JSON.stringify({ mode, args }) + "\\n");',
        'if (mode === "ffprobe") {',
        '  process.stdout.write("{\\"format\\":{\\"duration\\":\\"4.0\\"}}");',
        '  process.exit(0);',
        '}',
        'const ssIdx = args.indexOf("-ss");',
        'const outFile = args[args.length - 1];',
        'if (ssIdx >= 0) {',
        '  const ss = Number(args[ssIdx + 1]);',
        '  // Force retry on ts=1.0 (first call omits file, retry at 0.85 writes file)',
        '  if (ss !== 1) fs.writeFileSync(outFile, Buffer.from(pngB64, "base64"));',
        '} else {',
        '  process.stderr.write("pts_time:0\\npts_time:1.5\\n");',
        '}'
      ].join("\n"),
      "utf8"
    );

    const makeWrapper = (name: string, mode: string): string => {
      if (process.platform === "win32") {
        const p = path.join(dir, `${name}.cmd`);
        fs.writeFileSync(
          p,
          `@echo off\r\n"${process.execPath.replace(/"/g, "")}" "${driverMjs.replace(/"/g, "")}" ${mode} %*\r\n`,
          "utf8"
        );
        return p;
      }
      const p = path.join(dir, name);
      fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${driverMjs}" ${mode} "$@"\n`, "utf8");
      fs.chmodSync(p, 0o755);
      return p;
    };

    process.env.VIBECODE_FFMPEG_PATH = makeWrapper("wrap-ffmpeg", "ffmpeg");
    process.env.VIBECODE_FFPROBE_PATH = makeWrapper("wrap-ffprobe", "ffprobe");

    const adapter = resolveFfmpegAdapter();
    assert.ok(adapter);
    const videoFile = path.join(dir, "input.mp4");
    fs.writeFileSync(videoFile, "placeholder");
    const outDir = path.join(dir, "frames");

    const scenes = adapter.probeScenes(videoFile, 0.18, 8, { crop: "120:80:10:20" });
    assert.deepEqual(scenes, [0, 1500]);

    const extracted = adapter.extractFrames(videoFile, [0, 1000], outDir, { crop: "120:80:10:20" });
    assert.equal(extracted.length, 2);

    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { mode: string; args: string[] });

    const probeCall = calls.find((c) => c.args.includes("-f") && c.args.includes("null"));
    assert.ok(probeCall);
    const probeVfIdx = probeCall.args.indexOf("-vf");
    assert.ok(probeVfIdx >= 0);
    assert.equal(probeCall.args[probeVfIdx + 1], "crop=120:80:10:20,select='gt(scene\\,0.18)',showinfo");

    const extractCalls = calls.filter((c) => c.args.includes("-frames:v"));
    assert.equal(extractCalls.length, 3, "expected 1 call for t=0 and primary+retry calls for t=1000");
    for (const call of extractCalls) {
      const vfIdx = call.args.indexOf("-vf");
      const framesIdx = call.args.indexOf("-frames:v");
      assert.ok(vfIdx >= 0 && vfIdx < framesIdx, `expected -vf before -frames:v in ${JSON.stringify(call.args)}`);
      assert.equal(call.args[vfIdx + 1], "crop=120:80:10:20");
    }

    assert.throws(
      () => adapter.probeScenes(videoFile, 0.18, 8, { crop: "bad" }),
      (err: unknown) => (err as VibecodeError).code === "CONTRACT_INVALID"
    );
    assert.throws(
      () => adapter.extractFrames(videoFile, [0], outDir, { crop: "0:80:0:0" }),
      (err: unknown) => (err as VibecodeError).code === "CONTRACT_INVALID"
    );
  } finally {
    if (prevFfmpeg === undefined) delete process.env.VIBECODE_FFMPEG_PATH;
    else process.env.VIBECODE_FFMPEG_PATH = prevFfmpeg;
    if (prevFfprobe === undefined) delete process.env.VIBECODE_FFPROBE_PATH;
    else process.env.VIBECODE_FFPROBE_PATH = prevFfprobe;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("video oracle isolates cache directories by target hash and isolates runtimeCache by deps", async () => {
  const dir = tmpDir("oracle-cache");
  try {
    const refDir = path.join(dir, "ref");
    fs.mkdirSync(refDir, { recursive: true });
    const imgA = makeSolidImage(32, 24, [20, 60, 200]);
    const imgB = makeSolidImage(32, 24, [220, 200, 40]);
    fs.writeFileSync(path.join(refDir, "frame-000.png"), encodePng(imgA));
    fs.writeFileSync(path.join(refDir, "frame-001.png"), encodePng(imgB));

    const ing = await ingestVideo({ source: refDir, cwd: dir }, { sharp: null });
    const contract = makeContract(ing);
    const inv = contract.invariants[0];

    const vid1 = path.join(dir, "clip-one.mp4");
    const vid2 = path.join(dir, "clip-two.mp4");
    fs.writeFileSync(vid1, "v1");
    fs.writeFileSync(vid2, "v2");

    const seenOutDirs: string[] = [];
    const adapter1: FfmpegAdapter = {
      probeDuration: () => 2000,
      probeScenes: () => [0, 1000],
      extractFrames: (_src, timestampsMs, outDir) => {
        seenOutDirs.push(outDir);
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(out, encodePng(i === 0 ? imgA : imgB));
          return { path: out, timestampMs: ts };
        });
      }
    };

    const adapter2: FfmpegAdapter = {
      probeDuration: () => 2000,
      probeScenes: () => [0, 1000],
      extractFrames: (_src, timestampsMs, outDir) => {
        seenOutDirs.push(outDir);
        // Reversed frames -> should fail timeline when runtimeCache is shared across distinct adapters!
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(out, encodePng(i === 0 ? imgB : imgA));
          return { path: out, timestampMs: ts };
        });
      }
    };

    const sharedRuntimeCache: Record<string, unknown> = {};
    const ctx1: OracleContext = { target: vid1, cwd: dir, contract, runtimeCache: sharedRuntimeCache };
    const ctx2: OracleContext = { target: vid2, cwd: dir, contract, runtimeCache: sharedRuntimeCache };

    await loadCandidateFrames(vid1, { ...ctx1, currentInvariantId: inv.id }, { ffmpegAdapter: adapter1 });
    await loadCandidateFrames(vid2, { ...ctx2, currentInvariantId: inv.id }, { ffmpegAdapter: adapter1 });
    assert.equal(seenOutDirs.length, 2);
    assert.notEqual(seenOutDirs[0], seenOutDirs[1], "different target videos must use non-colliding cache dirs");

    const passOutcome = await verifyVideoInvariant(inv, ctx1, { ffmpegAdapter: adapter1, sharp: null });
    assert.equal(passOutcome.status, "pass");

    // Reusing same target and sharedRuntimeCache with adapter2 must not serve stale cached pass states.
    const failOutcome = await verifyVideoInvariant(inv, ctx1, { ffmpegAdapter: adapter2, sharp: null });
    assert.equal(failOutcome.status, "fail");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * Live real ffmpeg / ffprobe E2E tests
 * ---------------------------------------------------------------- */

const ffmpegBins = findFfmpeg();
const hasLiveFfmpeg = Boolean(ffmpegBins.ffmpeg && ffmpegBins.ffprobe);

test("live ffmpeg E2E: ingest, matching, reordered, tinted (warn vs strict), and corrupt .mp4", async (t) => {
  if (!hasLiveFfmpeg) {
    t.skip("ffmpeg/ffprobe binaries not available on this machine");
    return;
  }

  const ffmpegBin = ffmpegBins.ffmpeg!;
  const dir = tmpDir("live-mp4");

  try {
    const mediaDir = path.join(dir, "video fixtures");
    const refMp4 = path.join(mediaDir, "ref video.mp4");
    const matchMp4 = path.join(mediaDir, "target-match.mp4");
    const reorderedMp4 = path.join(mediaDir, "target-reordered.mp4");
    const tintedMp4 = path.join(mediaDir, "target-tinted.mp4");
    const corruptMp4 = path.join(mediaDir, "corrupt.mp4");

    synthMultiSceneMp4(ffmpegBin, refMp4, REF_PALETTE, [0, 1, 2, 3]);
    synthMultiSceneMp4(ffmpegBin, matchMp4, REF_PALETTE, [0, 1, 2, 3]);
    synthMultiSceneMp4(ffmpegBin, reorderedMp4, REF_PALETTE, [0, 2, 1, 3]);
    synthMultiSceneMp4(ffmpegBin, tintedMp4, TINTED_PALETTE, [0, 1, 2, 3]);
    fs.writeFileSync(corruptMp4, Buffer.from("corrupt-mp4-not-a-valid-container-payload-0123456789"));

    // 1. Reference ingest on path with spaces
    const ingestResult = await ingestVideo({ source: refMp4, cwd: dir }, { sharp: null });
    assert.equal(ingestResult.domain, "video");
    assert.equal(ingestResult.sources[0].meta.stateCount, 4);
    const durationMs = Number(ingestResult.sources[0].meta.durationMs);
    assert.ok(durationMs >= 3800 && durationMs <= 4200, `expected duration ~4000ms, got ${durationMs}`);
    assert.equal(Object.keys(ingestResult.artifacts.files).length, 4);
    for (const rel of Object.values(ingestResult.artifacts.files)) {
      const absArt = path.join(dir, ".vibecode", "artifacts", ...rel.split("/"));
      assert.equal(fs.existsSync(absArt), true, `missing artifact ${absArt}`);
      const dims = readImageDimensions(fs.readFileSync(absArt));
      assert.equal(dims?.format, "png");
      assert.equal(dims?.width, 160);
      assert.equal(dims?.height, 120);
    }

    const contract = makeContract(ingestResult);
    const validation = validateContract(contract);
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));

    const { artifactsDir, cacheDir } = resolveWorkspace(dir);

    // 2. Matching target passes both hard timeline and soft perceptual (including strict mode)
    const matchReport = await verifyContract(
      contract,
      { target: matchMp4, cwd: dir, contract, artifactsDir, cacheDir, strict: true, runtimeCache: {} },
      { sharp: null }
    );
    assert.equal(matchReport.gate.passed, true, JSON.stringify(matchReport.results));
    assert.equal(matchReport.gate.exitCode, 0);
    assert.equal(matchReport.hard.parity, 1);
    assert.equal(matchReport.results.find((r) => r.id === "inv-vid-timeline")?.status, "pass");
    assert.equal(matchReport.results.find((r) => r.id === "inv-vid-perceptual")?.status, "pass");

    // 3. Reordered target fails hard timeline invariant (exitCode 1)
    const reorderedReport = await verifyContract(
      contract,
      { target: reorderedMp4, cwd: dir, contract, artifactsDir, cacheDir, strict: false, runtimeCache: {} },
      { sharp: null }
    );
    assert.equal(reorderedReport.gate.passed, false);
    assert.equal(reorderedReport.gate.exitCode, 1);
    assert.ok(reorderedReport.hard.parity < 1, `expected hard.parity < 1, got ${reorderedReport.hard.parity}`);
    assert.equal(reorderedReport.results.find((r) => r.id === "inv-vid-timeline")?.status, "fail");

    // 4. Hue-tinted target passes hard order, warns under default, fails under strict: true
    const tintedWarn = await verifyContract(
      contract,
      { target: tintedMp4, cwd: dir, contract, artifactsDir, cacheDir, strict: false, runtimeCache: {} },
      { sharp: null }
    );
    assert.equal(tintedWarn.hard.parity, 1, JSON.stringify(tintedWarn.results));
    assert.equal(tintedWarn.gate.status, "pass_with_warnings");
    assert.equal(tintedWarn.gate.exitCode, 0);
    assert.equal(tintedWarn.results.find((r) => r.id === "inv-vid-perceptual")?.status, "fail");

    const tintedStrict = await verifyContract(
      contract,
      { target: tintedMp4, cwd: dir, contract, artifactsDir, cacheDir, strict: true, runtimeCache: {} },
      { sharp: null }
    );
    assert.equal(tintedStrict.gate.passed, false);
    assert.equal(tintedStrict.gate.exitCode, 1);
    assert.equal(tintedStrict.results.find((r) => r.id === "inv-vid-perceptual")?.status, "fail");

    // 5. Corrupt .mp4 throws structured EXEC_ERROR on ingest and fails cleanly on verify
    await assert.rejects(
      () => ingestVideo({ source: corruptMp4, cwd: dir }, { sharp: null }),
      (err: unknown) => {
        const ve = err as VibecodeError;
        assert.equal(ve.code, "EXEC_ERROR");
        assert.ok(ve.fallbackHint && ve.fallbackHint.length > 0);
        const details = ve.details as { exitCode?: number | null; stderr?: string; source?: string };
        assert.ok(details && details.exitCode !== 0);
        assert.ok(typeof details.stderr === "string" && details.stderr.length > 0);
        assert.equal(details.source, path.resolve(corruptMp4));
        return true;
      }
    );

    const corruptReport = await verifyContract(
      contract,
      { target: corruptMp4, cwd: dir, contract, artifactsDir, cacheDir, strict: true, runtimeCache: {} },
      { sharp: null }
    );
    assert.equal(corruptReport.gate.passed, false);
    assert.equal(corruptReport.gate.exitCode, 1);
    const failedTimeline = corruptReport.results.find((r) => r.id === "inv-vid-timeline");
    assert.equal(failedTimeline?.status, "fail");
    assert.equal(failedTimeline?.diagnostic?.code, "EXEC_ERROR");
    const diagDetails = failedTimeline?.diagnostic?.details as { stderr?: string } | undefined;
    assert.ok(diagDetails && typeof diagDetails.stderr === "string" && diagDetails.stderr.length > 0);

    // 6. Cropped ingest emits exact cropped PNG artifact dimensions and records meta.crop
    const cropDir = path.join(dir, "crop-workspace");
    const croppedIngest = await ingestVideo({ source: refMp4, cwd: cropDir, crop: "80:60:20:10" }, { sharp: null });
    assert.equal(croppedIngest.sources[0].meta.crop, "80:60:20:10");
    const cropArtFiles = Object.values(croppedIngest.artifacts.files);
    assert.ok(cropArtFiles.length >= 1);
    for (const rel of cropArtFiles) {
      const absArt = path.join(cropDir, ".vibecode", "artifacts", ...rel.split("/"));
      const dims = readImageDimensions(fs.readFileSync(absArt));
      assert.equal(dims?.format, "png");
      assert.equal(dims?.width, 80);
      assert.equal(dims?.height, 60);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("live ffmpeg E2E: static single-scene periodic fallback extracts near-EOF and corrupt extractFrames cleans stale frames", async (t) => {
  if (!hasLiveFfmpeg) {
    t.skip("ffmpeg/ffprobe binaries not available on this machine");
    return;
  }

  const ffmpegBin = ffmpegBins.ffmpeg!;
  const dir = tmpDir("live-fallback");

  try {
    const staticMp4 = path.join(dir, "static clip.mp4");
    synthStaticMp4(ffmpegBin, staticMp4, 2);

    const staticIngest = await ingestVideo({ source: staticMp4, cwd: dir }, { sharp: null });
    assert.equal(staticIngest.domain, "video");
    const dur = Number(staticIngest.sources[0].meta.durationMs);
    assert.ok(dur >= 1800 && dur <= 2200, `expected static duration ~2000ms, got ${dur}`);
    assert.ok(Number(staticIngest.sources[0].meta.stateCount) >= 1);

    const adapter = resolveFfmpegAdapter();
    assert.ok(adapter);
    const directOutDir = path.join(dir, "direct-periodic");
    const frames = adapter.extractFrames(staticMp4, [0, 650, 1300, 1950], directOutDir);
    assert.equal(frames.length, 4, "all periodic timestamps including near-EOF 1950ms must emit frames");
    for (const f of frames) {
      assert.equal(fs.existsSync(f.path), true);
    }

    // Corrupt file with pre-seeded stale frame-000.png must clean stale frame and throw EXEC_ERROR
    const corruptMp4 = path.join(dir, "broken.mp4");
    fs.writeFileSync(corruptMp4, "not-an-mp4");
    const corruptOutDir = path.join(dir, "corrupt-out");
    fs.mkdirSync(corruptOutDir, { recursive: true });
    const staleFile = path.join(corruptOutDir, "frame-000.png");
    fs.writeFileSync(staleFile, "stale-frame");

    assert.throws(
      () => adapter.extractFrames(corruptMp4, [0], corruptOutDir),
      (err: unknown) => {
        const ve = err as VibecodeError;
        assert.equal(ve.code, "EXEC_ERROR");
        const details = ve.details as { exitCode?: number | null; stderr?: string };
        assert.ok(details && details.exitCode !== 0);
        assert.ok(typeof details.stderr === "string" && details.stderr.length > 0);
        return true;
      }
    );
    assert.equal(fs.existsSync(staleFile), false, "stale frame-000.png must not survive failed extractFrames");

    // On Windows, verify .cmd wrapper paths safely execute probeDuration and extractFrames even with spaces in video/outDir.
    if (process.platform === "win32") {
      const cmdDir = path.join(dir, "cmd-wrappers");
      fs.mkdirSync(cmdDir, { recursive: true });
      const ffmpegCmd = path.join(cmdDir, "wrap-ffmpeg.cmd");
      const ffprobeCmd = path.join(cmdDir, "wrap-ffprobe.cmd");
      const q = (s: string) => `"${s.replace(/"/g, "")}"`;
      fs.writeFileSync(ffmpegCmd, `@echo off\r\n${q(ffmpegBins.ffmpeg!)} %*\r\n`, "utf8");
      fs.writeFileSync(ffprobeCmd, `@echo off\r\n${q(ffmpegBins.ffprobe!)} %*\r\n`, "utf8");

      const prevFfmpeg = process.env.VIBECODE_FFMPEG_PATH;
      const prevFfprobe = process.env.VIBECODE_FFPROBE_PATH;
      process.env.VIBECODE_FFMPEG_PATH = ffmpegCmd;
      process.env.VIBECODE_FFPROBE_PATH = ffprobeCmd;
      try {
        const cmdAdapter = resolveFfmpegAdapter();
        assert.ok(cmdAdapter);
        assert.equal(cmdAdapter.ffmpeg, ffmpegCmd);
        const cmdDuration = cmdAdapter.probeDuration(staticMp4);
        assert.ok(cmdDuration !== null && cmdDuration >= 1800 && cmdDuration <= 2200);
        const cmdOut = path.join(dir, "cmd out");
        const cmdFrames = cmdAdapter.extractFrames(staticMp4, [0, 1000], cmdOut);
        assert.equal(cmdFrames.length, 2);
      } finally {
        if (prevFfmpeg === undefined) delete process.env.VIBECODE_FFMPEG_PATH;
        else process.env.VIBECODE_FFMPEG_PATH = prevFfmpeg;
        if (prevFfprobe === undefined) delete process.env.VIBECODE_FFPROBE_PATH;
        else process.env.VIBECODE_FFPROBE_PATH = prevFfprobe;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
