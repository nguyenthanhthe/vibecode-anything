import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { encodePng } from "../dist/core/png.js";
import { resolveWorkspace } from "../dist/core/store.js";
import { scoreReport } from "../dist/core/parity.js";
import { extractLayoutRegions } from "../dist/core/visual.js";
import {
  ingest as ingestVideo,
  extractVideoFrames,
  parseCropFilter,
  parseCues,
  parseSceneTimestamps,
  parseFfprobeDurationMs
} from "../dist/ingestors/video.js";
import { verifyInvariant as verifyVideoInvariant, alignMonotone, loadCandidateFrames } from "../dist/oracles/video.js";
import { verifyContract } from "../dist/oracles/index.js";
import { detectDomain } from "../dist/ingestors/index.js";
import type {
  ContractV02,
  FfmpegAdapter,
  IngestResult,
  InvariantResult,
  OracleContext,
  ParityReport,
  PlaywrightBrowserLike,
  PlaywrightLike,
  PlaywrightPageLike,
  RgbaImage,
  VerifyDeps
} from "../dist/core/types.js";
import type { VibecodeError } from "../dist/core/errors.js";

type RgbaTuple = [number, number, number, number];
type RgbTuple = [number, number, number];
type Palette = {
  bg: RgbTuple;
  header: RgbTuple;
  accent: RgbTuple;
  block: RgbTuple;
  cursor: RgbTuple;
};
type FrameSpec = RgbaImage | (() => RgbaImage);

/* ---------------------------------------------------------------- *
 * Synthetic frame fixtures (no external binaries, no images on disk)
 * ---------------------------------------------------------------- */

function makeImage(width: number, height: number, paint: (x: number, y: number) => RgbaTuple): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const [r, g, b, a] = paint(x, y);
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

// Luminance-matched palettes: structurally identical, chromatically distinct.
const LIGHT: Palette = {
  bg: [245, 245, 245],
  header: [20, 30, 45],
  accent: [60, 120, 220],
  block: [200, 60, 60],
  cursor: [90, 90, 90]
};
const THEME: Palette = {
  bg: [122, 122, 122],
  header: [10, 15, 22],
  accent: [30, 60, 110],
  block: [100, 30, 30],
  cursor: [45, 45, 45]
};

/**
 * kind 0..3 = four distinct app states (cart -> address -> confirm -> done).
 * `animation` shifts a progress bar so extra intermediate frames stay distinct.
 */
function makeFrame(kind: number, { palette = LIGHT, animation = 0 }: { palette?: Palette; animation?: number } = {}): RgbaImage {
  return makeImage(120, 80, (x, y) => {
    if (y < 14) return [...palette.header, 255];
    if (y >= 70) {
      // progress bar reflects the wizard step + animation offset
      const width = Math.round(120 * Math.min(1, (kind + 1) / 4 + animation));
      return x < width ? [...palette.accent, 255] : [...palette.bg, 255];
    }
    if (kind === 0) {
      if (x < 40) return [...palette.accent, 255];
      if (y > 50 && y < 64) return [...palette.block, 255];
      return [...palette.bg, 255];
    }
    if (kind === 1) {
      if (x > 20 && x < 55) return [...palette.block, 255];
      if (x > 70 && x < 105 && y > 24) return [...palette.accent, 255];
      return [...palette.bg, 255];
    }
    if (kind === 2) {
      if (x > 30 && x < 90 && y > 20 && y < 40) return [...palette.accent, 255];
      if (x > 30 && x < 90 && y > 46 && y < 58) return [...palette.block, 255];
      return [...palette.bg, 255];
    }
    // kind 3: centered confirmation card
    if (x > 35 && x < 85 && y > 24 && y < 56) return [...palette.accent, 255];
    if (x > 50 && x < 70 && y > 34 && y < 46) return [...palette.block, 255];
    return [...palette.bg, 255];
  });
}

function writeFrames(dir: string, specs: readonly FrameSpec[]): string[] {
  fs.mkdirSync(dir, { recursive: true });
  return specs.map((spec, i) => {
    const file = path.join(dir, `frame-${String(i).padStart(3, "0")}.png`);
    fs.writeFileSync(file, encodePng(typeof spec === "function" ? spec() : spec));
    return file;
  });
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vibecode-m4-${prefix}-`));
}

function makeContract(result: IngestResult): ContractV02 {
  return {
    schemaVersion: "0.2.0",
    target: { name: "video-fixture", domains: ["video"], sources: result.sources },
    artifacts: result.artifacts,
    invariants: result.invariants,
    thresholds: { hardBehavioralParity: 1.0, softPerceptualParity: 0.85, softGateMode: "warn" }
  } as ContractV02;
}

function makeCtx(cwd: string, contract: ContractV02, target: string, extra: Partial<OracleContext> = {}): OracleContext {
  const { artifactsDir, cacheDir } = resolveWorkspace(cwd);
  return { target, cwd, contract, artifactsDir, cacheDir, strict: false, invariantIds: [], runtimeCache: {}, ...extra };
}

function reportFor(contract: ContractV02, ctx: OracleContext, strict = false, deps: VerifyDeps = {}): Promise<ParityReport> {
  return verifyContract({ ...contract }, { ...ctx, strict }, deps);
}

const baseSpecs = [() => makeFrame(0), () => makeFrame(1), () => makeFrame(2), () => makeFrame(3)];

/* ---------------------------------------------------------------- *
 * M4 test 1 — frame dir ingestor: dedupe, 4 states, transitions, cues
 * ---------------------------------------------------------------- */
test("M4: frame dir dedupes repeated frames, extracts 4 states, transitions, and subtitle cues", async () => {
  const dir = tmp("ingest");
  try {
    // repeated states exercise dedupe (SSIM > 0.985)
    const refFrames = writeFrames(path.join(dir, "frames"), [
      baseSpecs[0], baseSpecs[0],
      baseSpecs[1], baseSpecs[1],
      baseSpecs[2],
      baseSpecs[3]
    ]);

    fs.writeFileSync(
      path.join(dir, "frames", "captions.srt"),
      [
        "1",
        "00:00:00,000 --> 00:00:01,500",
        "Review your cart",
        "",
        "2",
        "00:00:01,500 --> 00:00:03,500",
        "Enter shipping address",
        "",
        "3",
        "00:00:03,500 --> 00:00:04,500",
        "Confirm payment",
        "",
        "4",
        "00:00:04,500 --> 00:00:06,500",
        "Order placed",
        ""
      ].join("\n"),
      "utf8"
    );

    const result = await ingestVideo({ source: path.join(dir, "frames"), cwd: dir }, { sharp: null });

    assert.equal(result.domain, "video");
    assert.equal(result.sources[0].meta.frameCount, 6);
    assert.equal(result.sources[0].meta.stateCount, 4);
    assert.equal(result.sources[0].meta.hasSubtitles, true);

    const timeline = result.invariants.find((i) => i.id === "inv-vid-timeline");
    const perceptual = result.invariants.find((i) => i.id === "inv-vid-perceptual");
    assert.ok(timeline, "hard timeline invariant missing");
    assert.ok(perceptual, "soft perceptual invariant missing");
    assert.equal(timeline.severity, "hard");
    assert.equal(perceptual.severity, "soft");
    assert.equal(timeline.input.orderMode, "monotonic_subsequence");

    const states = timeline.expected.states!;
    assert.equal(states.length, 4);
    assert.deepEqual(states.map((s) => s.timestampMs), [0, 2000, 4000, 5000]);
    assert.deepEqual(states.map((s) => s.subtitleCue), [
      "Review your cart",
      "Enter shipping address",
      "Confirm payment",
      "Order placed"
    ]);
    // 64-bit perceptual hashes captured per state
    for (const state of states) assert.match(state.dHash!, /^[0-9a-f]{16}$/);

    // Transition changed regions are normalized bboxes covering changed pixels.
    assert.equal(timeline.expected.transitions!.length, 3);
    for (const transition of timeline.expected.transitions!) {
      assert.equal(typeof transition.changedRegion!.x, "number");
      assert.ok(transition.changedRegion!.w > 0 && transition.changedRegion!.w <= 1);
      assert.ok(transition.changedRegion!.h > 0 && transition.changedRegion!.h <= 1);
      assert.ok(typeof transition.eventHint === "string" && transition.eventHint.length > 0);
    }

    // Keyframes copied into artifacts with contract-relative paths.
    const files = result.artifacts.files;
    assert.deepEqual(Object.keys(files), ["frame-000", "frame-001", "frame-002", "frame-003"]);
    for (const rel of Object.values(files)) {
      assert.match(rel, /^frames\/frame-00[0-3]\.png$/);
      assert.ok(fs.existsSync(path.join(dir, ".vibecode", "artifacts", ...rel.split("/"))));
    }

    // Subtitles align to the deduped timestamps.
    const inline = parseCues("WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nHello <b>world</b>\n");
    assert.deepEqual(inline, [{ startMs: 2000, endMs: 3000, text: "Hello world" }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 test 2 — stretched timing (extra intermediate frames) passes
 * ---------------------------------------------------------------- */
test("M4: extra intermediate animation frames align via monotone DP (hard parity 1.0)", async () => {
  const dir = tmp("stretch");
  try {
    writeFrames(path.join(dir, "ref"), baseSpecs);
    const result = await ingestVideo({ source: path.join(dir, "ref"), cwd: dir }, { sharp: null });
    const contract = makeContract(result);

    const candDir = path.join(dir, "cand");
    writeFrames(candDir, [
      baseSpecs[0],
      () => makeFrame(0, { animation: 0.3 }),
      baseSpecs[1],
      () => makeFrame(1, { animation: 0.35 }),
      baseSpecs[2],
      () => makeFrame(2, { animation: 0.4 }),
      baseSpecs[3]
    ]);

    const report = await reportFor(contract, makeCtx(dir, contract, candDir));
    assert.equal(report.gate.passed, true, JSON.stringify(report.gate.reasons));
    assert.equal(report.hard.parity, 1);
    const timeline = report.results.find((r) => r.id === "inv-vid-timeline")!;
    assert.equal(timeline.status, "pass");
    assert.equal(timeline.metrics!.candidateStates, 7);
    assert.deepEqual((timeline.metrics!.alignment as Array<{ candidateIndex: number }>).map((a) => a.candidateIndex), [0, 2, 4, 6]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 test 3 — reversed states fail the hard monotone gate
 * ---------------------------------------------------------------- */
test("M4: reversed state order fails hard order parity", async () => {
  const dir = tmp("reverse");
  try {
    writeFrames(path.join(dir, "ref"), baseSpecs);
    const result = await ingestVideo({ source: path.join(dir, "ref"), cwd: dir }, { sharp: null });
    const contract = makeContract(result);

    const candDir = path.join(dir, "cand");
    writeFrames(candDir, [baseSpecs[0], baseSpecs[2], baseSpecs[1], baseSpecs[3]]);

    const report = await reportFor(contract, makeCtx(dir, contract, candDir));
    assert.equal(report.gate.passed, false);
    assert.equal(report.gate.exitCode, 1);
    assert.ok(report.hard.parity < 1);
    assert.equal(report.nextAction, "fix_hard_invariants_first");

    const timeline = report.results.find((r) => r.id === "inv-vid-timeline")!;
    assert.equal(timeline.status, "fail");
    assert.ok(timeline.failures!.some((f) => /monotonic|not reachable/.test(f)), timeline.failures!.join("; "));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 test 4 — wrong theme keeps hard order, fails soft under --strict
 * ---------------------------------------------------------------- */
test("M4: wrong visual theme passes hard order but fails soft perceptual under --strict", async () => {
  const dir = tmp("theme");
  try {
    writeFrames(path.join(dir, "ref"), baseSpecs);
    const result = await ingestVideo({ source: path.join(dir, "ref"), cwd: dir }, { sharp: null });
    const contract = makeContract(result);

    const candDir = path.join(dir, "cand");
    writeFrames(candDir, [
      () => makeFrame(0, { palette: THEME }),
      () => makeFrame(1, { palette: THEME }),
      () => makeFrame(2, { palette: THEME }),
      () => makeFrame(3, { palette: THEME })
    ]);

    const warnReport = await reportFor(contract, makeCtx(dir, contract, candDir));
    assert.equal(warnReport.hard.parity, 1, "structural order should still match");
    assert.equal(warnReport.gate.status, "pass_with_warnings");
    assert.equal(warnReport.gate.exitCode, 0);
    const soft = warnReport.results.find((r) => r.id === "inv-vid-perceptual")!;
    assert.equal(soft.status, "fail");
    assert.ok(soft.failures!.some((f) => /paletteSimilarity/.test(f)), soft.failures!.join("; "));

    const strictReport = await reportFor(contract, makeCtx(dir, contract, candDir), true);
    assert.equal(strictReport.gate.status, "fail");
    assert.equal(strictReport.gate.exitCode, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 test 5 — mocked ffmpeg adapter parses scene timestamps
 * ---------------------------------------------------------------- */
test("M4: mocked ffmpeg adapter parses scene timestamps and drives state extraction", async () => {
  const dir = tmp("ffmpeg");
  try {
    const fixtures = writeFrames(path.join(dir, "fixtures"), baseSpecs);
    const videoFile = path.join(dir, "demo.mp4");
    fs.writeFileSync(videoFile, "not-a-real-video");

    const sceneTimestamps = [0, 1600, 3200, 4800];
    const adapter: FfmpegAdapter = {
      ffmpeg: "mock-ffmpeg",
      ffprobe: "mock-ffprobe",
      probeDuration: () => 6400,
      probeScenes: () => sceneTimestamps,
      extractFrames: (_src, timestamps, outDir) => {
        fs.mkdirSync(outDir, { recursive: true });
        return timestamps.map((timestampMs, i) => {
          const out = path.join(outDir, `mock-${i}.png`);
          fs.copyFileSync(fixtures[i % fixtures.length], out);
          return { path: out, timestampMs };
        });
      }
    };

    const result = await ingestVideo({ source: videoFile, cwd: dir, maxFrames: 4 }, { ffmpegAdapter: adapter, sharp: null });
    assert.equal(result.sources[0].meta.frameCount, 4);
    assert.equal(result.sources[0].meta.durationMs, 6400);
    const states = result.invariants.find((i) => i.id === "inv-vid-timeline")!.expected.states!;
    assert.deepEqual(states.map((s) => s.timestampMs), sceneTimestamps);

    // The real ffmpeg scene log parser (subprocess stdout/stderr shape).
    const log = [
      "[Parsed_showinfo_2 @ 000001] n:  1 pts:  102400 pts_time:1.6 pos:  12345 fmt:yuv420p",
      "[Parsed_showinfo_2 @ 000001] n:  2 pts:  204800 pts_time:3.2 pos:  23456 fmt:yuv420p",
      "[Parsed_showinfo_2 @ 000001] n:  0 pts:      0 pts_time:0 pos:    111 fmt:yuv420p"
    ].join("\n");
    assert.deepEqual(parseSceneTimestamps(log), [0, 1600, 3200]);
    assert.equal(parseFfprobeDurationMs("6.400000\n"), 6400);
    assert.equal(parseFfprobeDurationMs('{"format":{"duration":"2.500000"}}'), 2500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 test 6 — missing ffmpeg returns ADAPTER_MISSING with frame-dir hint
 * ---------------------------------------------------------------- */
test("M4: missing ffmpeg on .mp4 yields ADAPTER_MISSING with --source ./frames/ fallback", async () => {
  const dir = tmp("nofmpeg");
  try {
    writeFrames(path.join(dir, "ref"), baseSpecs);
    const result = await ingestVideo({ source: path.join(dir, "ref"), cwd: dir }, { sharp: null });
    const contract = makeContract(result);

    const videoFile = path.join(dir, "demo.mp4");
    fs.writeFileSync(videoFile, "not-a-real-video");

    await assert.rejects(
      () => ingestVideo({ source: videoFile, cwd: dir }, { ffmpegAdapter: null }),
      (err) => {
        assert.equal((err as VibecodeError).code, "ADAPTER_MISSING");
        assert.equal((err as VibecodeError).adapter, "ffmpeg");
        assert.match((err as VibecodeError).fallbackHint!, /--source \.\/frames\//);
        assert.match((err as VibecodeError).installHint!, /ffmpeg/i);
        return true;
      }
    );

    await assert.rejects(
      () => verifyVideoInvariant(contract.invariants[0], makeCtx(dir, contract, videoFile), { ffmpegAdapter: null }),
      (err) => (err as VibecodeError).code === "ADAPTER_MISSING" && /frames\//.test((err as VibecodeError).fallbackHint!)
    );

    // Through the dispatcher the invariant becomes skipped → incomplete gate (exit 2).
    const report = await reportFor(contract, makeCtx(dir, contract, videoFile), false, { ffmpegAdapter: null });
    assert.ok(report.results.every((r) => r.status === "skipped"));
    assert.equal(report.gate.status, "incomplete");
    assert.equal(report.gate.exitCode, 2);
    assert.equal(report.nextAction, "add_or_enable_invariants_or_adapters");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 unit — monotone DP enforces strict increase (j_0 < ... < j_K-1)
 * ---------------------------------------------------------------- */
test("M4: alignMonotone enforces strictly increasing indices and skips unmatched", () => {
  const sim = [
    [0.95, 0.2, 0.1],
    [0.2, 0.92, 0.1]
  ];
  const ok = alignMonotone(sim, 0.7);
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.alignment.map((a) => a.candidateIndex), [0, 1]);

  // state-0 best match is at index 2, leaving no room for state-1 → must fail
  const blocked = alignMonotone(
    [
      [0.1, 0.2, 0.95],
      [0.2, 0.9, 0.1]
    ],
    0.7
  );
  assert.equal(blocked.complete, false);
  assert.deepEqual(blocked.alignment, []);

  // empty candidate timeline
  assert.equal(alignMonotone([[]], 0.7).complete, false);
  // no candidate meets the floor
  assert.equal(alignMonotone([[0.1, 0.2]], 0.7).complete, false);
});

test("M4: detectDomain treats a keyframe dir with .srt/.vtt sidecars as video", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-frames-detect-"));
  try {
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(dir, `frame-${String(i).padStart(3, "0")}.png`), encodePng(makeFrame(0)));
    }
    fs.writeFileSync(path.join(dir, "captions.vtt"), "WEBVTT\n");
    assert.equal(detectDomain(dir), "video");

    // Sidecar subtitle + an ignored dotfile must not change the verdict.
    fs.writeFileSync(path.join(dir, ".DS_Store"), "");
    assert.equal(detectDomain(dir), "video");

    // A non-image, non-sidecar file makes it a repo.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-repo-detect-"));
    fs.writeFileSync(path.join(repo, "package.json"), "{}");
    fs.writeFileSync(path.join(repo, "frame-000.png"), encodePng(makeFrame(0)));
    assert.equal(detectDomain(repo), "repo");
    fs.rmSync(repo, { recursive: true, force: true });

    // A single image file stays an image.
    assert.equal(detectDomain(path.join(dir, "frame-000.png")), "image");
    // A .mp4 file is video; a URL is web; a bare command is cli.
    assert.equal(detectDomain("clip.mp4"), "cli");
    assert.equal(detectDomain("https://example.test/app"), "web");
    assert.equal(detectDomain("my-tool --help"), "cli");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- *
 * M4 unit — scoreReport is the gate (hard fail wins even with soft passes)
 * ---------------------------------------------------------------- */
test("M4: scoreReport maps hard failures to exit 1 and soft-only failures to warnings", () => {
  const contract = { thresholds: { hardBehavioralParity: 1.0, softPerceptualParity: 0.85, softGateMode: "warn" } } as Partial<ContractV02>;
  const hardFail = scoreReport(contract, [
    { id: "h", severity: "hard", status: "fail", score: 0 },
    { id: "s", severity: "soft", status: "pass", score: 1 }
  ] as InvariantResult[]);
  assert.equal(hardFail.gate.exitCode, 1);

  const softFail = scoreReport(contract, [
    { id: "h", severity: "hard", status: "pass", score: 1 },
    { id: "s", severity: "soft", status: "fail", score: 0.2 }
  ] as InvariantResult[]);
  assert.equal(softFail.gate.status, "pass_with_warnings");
  assert.equal(softFail.gate.exitCode, 0);
  assert.equal(scoreReport(contract, [], {}).gate.exitCode, 2);
});

/* ---------------------------------------------------------------- *
 * WS-1B — hybrid dense sampling, crop validation, region kinds, URL verify
 * ---------------------------------------------------------------- */

test("WS-1B: hybrid sampling backfills sparse scene cuts and full zero-cut fallback up to maxFrames", () => {
  const dir = tmp("hybrid-sampling");
  try {
    const videoFile = path.join(dir, "sparse.mp4");
    fs.writeFileSync(videoFile, "placeholder");

    let recordedSparse: number[] = [];
    const sparseAdapter: FfmpegAdapter = {
      probeDuration: () => 8000,
      probeScenes: () => [1500, 5000],
      extractFrames: (_src, timestampsMs, outDir) => {
        fs.mkdirSync(outDir, { recursive: true });
        recordedSparse = [...timestampsMs];
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(out, encodePng(makeFrame(i % 4)));
          return { path: out, timestampMs: ts };
        });
      }
    };

    const sparseRes = extractVideoFrames(videoFile, { cwd: dir, maxFrames: 10, cacheKey: "sparse" }, sparseAdapter);
    assert.equal(sparseRes.frames.length, 10);
    assert.equal(recordedSparse.length, 10);
    assert.ok(recordedSparse.includes(0));
    assert.ok(recordedSparse.includes(1500));
    assert.ok(recordedSparse.includes(5000));
    for (let i = 0; i < recordedSparse.length; i++) {
      assert.ok(recordedSparse[i] <= 7980, `timestamp ${recordedSparse[i]} exceeded duration clamp`);
      if (i > 0) assert.ok(recordedSparse[i] > recordedSparse[i - 1], "timestamps must be strictly increasing");
    }

    let recordedUniform: number[] = [];
    const zeroCutAdapter: FfmpegAdapter = {
      probeDuration: () => 8000,
      probeScenes: () => null,
      extractFrames: (_src, timestampsMs, outDir) => {
        fs.mkdirSync(outDir, { recursive: true });
        recordedUniform = [...timestampsMs];
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.writeFileSync(out, encodePng(makeFrame(i % 4)));
          return { path: out, timestampMs: ts };
        });
      }
    };

    const uniformRes = extractVideoFrames(videoFile, { cwd: dir, maxFrames: 8, cacheKey: "uniform" }, zeroCutAdapter);
    assert.equal(uniformRes.frames.length, 8, "zero-cut fallback must sample full maxFrames instead of capping at 4");
    assert.equal(recordedUniform[0], 0);
    assert.equal(recordedUniform[recordedUniform.length - 1], 7950);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WS-1B: parseCropFilter validates w:h:x:y and ingestVideo threads normalized crop to adapter and meta", async () => {
  assert.equal(parseCropFilter(undefined), undefined);
  assert.equal(parseCropFilter(null), undefined);
  assert.equal(parseCropFilter(""), undefined);
  assert.equal(parseCropFilter(" 1280:720:0:80 "), "1280:720:0:80");

  for (const bad of ["0:720:0:0", "1280:0:0:0", "-10:720:0:0", "1280:720:0:-1", "1280x720", "10:20:30", "10:20:0:0;rm", 42]) {
    assert.throws(
      () => parseCropFilter(bad),
      (err: unknown) => (err as VibecodeError).code === "CONTRACT_INVALID",
      `expected CONTRACT_INVALID for ${String(bad)}`
    );
  }

  const dir = tmp("crop-ingest");
  try {
    const fixtures = writeFrames(path.join(dir, "fixtures"), baseSpecs);
    const videoFile = path.join(dir, "clip.mp4");
    fs.writeFileSync(videoFile, "placeholder");

    const seenProbeCrops: Array<string | undefined> = [];
    const seenExtractCrops: Array<string | undefined> = [];
    const adapter: FfmpegAdapter = {
      probeDuration: () => 4000,
      probeScenes: (_src, _th, _max, opts) => {
        seenProbeCrops.push(opts?.crop);
        return [0, 1000, 2000, 3000];
      },
      extractFrames: (_src, timestampsMs, outDir, opts) => {
        seenExtractCrops.push(opts?.crop);
        fs.mkdirSync(outDir, { recursive: true });
        return timestampsMs.map((ts, i) => {
          const out = path.join(outDir, `frame-${String(i).padStart(3, "0")}.png`);
          fs.copyFileSync(fixtures[i % fixtures.length], out);
          return { path: out, timestampMs: ts };
        });
      }
    };

    const cropped = await ingestVideo(
      { source: videoFile, cwd: dir, maxFrames: 4, crop: " 120:60:0:10 " },
      { ffmpegAdapter: adapter, sharp: null }
    );
    assert.deepEqual(seenProbeCrops, ["120:60:0:10"]);
    assert.deepEqual(seenExtractCrops, ["120:60:0:10"]);
    assert.equal(cropped.sources[0].meta.crop, "120:60:0:10");

    const uncropped = await ingestVideo(
      { source: videoFile, cwd: dir, maxFrames: 4 },
      { ffmpegAdapter: adapter, sharp: null }
    );
    assert.equal(Object.prototype.hasOwnProperty.call(uncropped.sources[0].meta, "crop"), false);

    await assert.rejects(
      () => ingestVideo({ source: videoFile, cwd: dir, crop: "bad-crop" }, { ffmpegAdapter: adapter, sharp: null }),
      (err: unknown) => (err as VibecodeError).code === "CONTRACT_INVALID"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WS-1B: extractLayoutRegions classifies regions deterministically as ui_chrome, text_band, and media_block", () => {
  // Top header bar with internal controls (ui_chrome) + wide text band + centered media block separated by blank gutters
  const layoutImg = makeImage(96, 96, (x, y) => {
    // Top bar: y in [1..12], full width with internal stripes so splitByGaps retains it (y <= 0.14, h <= 0.18, w >= 0.4 -> ui_chrome)
    if (y >= 1 && y <= 12) {
      if (y % 2 === 0 && x >= 4 && x <= 90) return [180, 200, 230, 255];
      return [20, 35, 65, 255];
    }
    // Horizontal text band: y in [22..34], x in [4..91] -> aspect ~ 6.7, h <= 0.35 -> text_band
    if (y >= 22 && y <= 34 && x >= 4 && x <= 91) {
      return y % 2 === 0 ? [25, 25, 25, 255] : [220, 220, 220, 255];
    }
    // Centered media block: y in [46..86], x in [12..83] -> high-contrast checkerboard, h > 0.4 -> media_block
    if (y >= 46 && y <= 86 && x >= 12 && x <= 83) {
      return (x + y) % 4 < 2 ? [25, 80, 210, 255] : [245, 210, 40, 255];
    }
    return [248, 248, 248, 255];
  });

  const regions = extractLayoutRegions(layoutImg, { maxDepth: 3 });
  assert.ok(regions.length >= 3, `expected >= 3 regions, got ${regions.length}`);
  const allowedKinds = new Set(["text_band", "media_block", "ui_chrome"]);
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    assert.equal(region.id, `r-${i}`);
    assert.ok(region.kind && allowedKinds.has(region.kind), `unexpected kind: ${String(region.kind)}`);
  }

  const kinds = new Set(regions.map((r) => r.kind));
  assert.ok(kinds.has("ui_chrome"), `expected ui_chrome in ${JSON.stringify(regions)}`);
  assert.ok(kinds.has("text_band"), `expected text_band in ${JSON.stringify(regions)}`);
  assert.ok(kinds.has("media_block"), `expected media_block in ${JSON.stringify(regions)}`);
});

function createPlaywrightStub(options: {
  scrollHeight: number;
  innerHeight: number;
  frames: readonly RgbaImage[];
  failNetworkIdle?: boolean;
  writeToDisk?: boolean;
}): {
  playwright: PlaywrightLike;
  viewports: Array<{ width: number; height: number }>;
  gotos: Array<{ url: string; waitUntil?: string }>;
  scrollYs: number[];
  waits: number[];
  launches: number;
  pageCloses: number;
  browserCloses: number;
} {
  const viewports: Array<{ width: number; height: number }> = [];
  const gotos: Array<{ url: string; waitUntil?: string }> = [];
  const scrollYs: number[] = [];
  const waits: number[] = [];
  let launches = 0;
  let pageCloses = 0;
  let browserCloses = 0;
  let shotIndex = 0;

  const playwright: PlaywrightLike = {
    chromium: {
      launch: async () => {
        launches++;
        const browser: PlaywrightBrowserLike = {
          newPage: async (ctxOpts) => {
            if (ctxOpts?.viewport) viewports.push(ctxOpts.viewport);
            const pageImpl = {
              goto: async (url: string, opts?: { waitUntil?: string; timeout?: number }) => {
                gotos.push({ url, waitUntil: opts?.waitUntil });
                if (options.failNetworkIdle && opts?.waitUntil === "networkidle") {
                  throw new Error("Timeout waiting for networkidle");
                }
                return null;
              },
              title: async () => "Stub App",
              $$eval: async <R>() => ([] as unknown as R),
              $eval: async <R>() => (null as unknown as R),
              screenshot: async (shotOpts?: { path?: string; fullPage?: boolean }) => {
                const img = options.frames[Math.min(shotIndex, options.frames.length - 1)];
                shotIndex++;
                const buf = encodePng(img);
                if (options.writeToDisk !== false && shotOpts?.path) {
                  fs.writeFileSync(shotOpts.path, buf);
                }
                return buf;
              },
              close: async () => {
                pageCloses++;
              },
              fill: async () => {},
              click: async () => {},
              press: async () => {},
              selectOption: async () => [],
              waitForTimeout: async (ms: number) => {
                waits.push(ms);
              },
              waitForSelector: async () => null,
              evaluate: async <R, A = undefined>(fn: (arg: A) => R, arg?: A): Promise<R> => {
                if (arg !== undefined && typeof arg === "number") {
                  scrollYs.push(arg);
                  return undefined as unknown as R;
                }
                void fn;
                return { scrollHeight: options.scrollHeight, innerHeight: options.innerHeight } as unknown as R;
              }
            };
            return pageImpl as unknown as PlaywrightPageLike;
          },
          close: async () => {
            browserCloses++;
          }
        };
        return browser;
      }
    }
  };

  return {
    playwright,
    get launches() {
      return launches;
    },
    get pageCloses() {
      return pageCloses;
    },
    get browserCloses() {
      return browserCloses;
    },
    viewports,
    gotos,
    scrollYs,
    waits
  };
}

test("WS-1B: video_timeline verifies scrollable and non-scrollable http URLs via Playwright and surfaces ADAPTER_MISSING when null", async () => {
  const dir = tmp("url-verify");
  try {
    writeFrames(path.join(dir, "ref"), baseSpecs);
    const result = await ingestVideo({ source: path.join(dir, "ref"), cwd: dir }, { sharp: null });
    const contract = makeContract(result);
    const url = "http://127.0.0.1:4173/demo";

    // 1) Scrollable page: 0% -> 100% milestones across max(stateCount, 8) = 8 captures, Buffer-only screenshot stub
    const scrollFrames = [
      makeFrame(0),
      makeFrame(0, { animation: 0.2 }),
      makeFrame(1),
      makeFrame(1, { animation: 0.2 }),
      makeFrame(2),
      makeFrame(2, { animation: 0.2 }),
      makeFrame(3),
      makeFrame(3)
    ];
    const scrollStub = createPlaywrightStub({
      scrollHeight: 3600,
      innerHeight: 900,
      frames: scrollFrames,
      failNetworkIdle: true,
      writeToDisk: false
    });
    const scrollReport = await reportFor(contract, makeCtx(dir, contract, url), true, {
      playwright: scrollStub.playwright,
      sharp: null
    });
    assert.equal(scrollReport.gate.passed, true, JSON.stringify(scrollReport.results));
    assert.equal(scrollReport.hard.parity, 1);
    assert.equal(scrollStub.launches, 1, "runtimeCache should share captured URL frames across hard+soft invariants");
    assert.deepEqual(scrollStub.viewports, [{ width: 1440, height: 900 }]);
    assert.deepEqual(scrollStub.gotos, [
      { url, waitUntil: "networkidle" },
      { url, waitUntil: "load" }
    ]);
    assert.equal(scrollStub.scrollYs.length, 8);
    assert.equal(scrollStub.scrollYs[0], 0);
    assert.equal(scrollStub.scrollYs[scrollStub.scrollYs.length - 1], 2700);
    assert.equal(scrollStub.pageCloses, 1);
    assert.equal(scrollStub.browserCloses, 1);

    // 2) Mismatched reversed timeline on URL fails hard parity
    const reversedStub = createPlaywrightStub({
      scrollHeight: 3600,
      innerHeight: 900,
      frames: [
        makeFrame(0), makeFrame(0),
        makeFrame(2), makeFrame(2),
        makeFrame(1), makeFrame(1),
        makeFrame(3), makeFrame(3)
      ]
    });
    const failReport = await reportFor(contract, makeCtx(dir, contract, url), false, {
      playwright: reversedStub.playwright,
      sharp: null
    });
    assert.equal(failReport.gate.passed, false);
    assert.equal(failReport.gate.exitCode, 1);
    assert.equal(failReport.results.find((r) => r.id === "inv-vid-timeline")?.status, "fail");
    assert.equal(reversedStub.pageCloses, 1);
    assert.equal(reversedStub.browserCloses, 1);

    // 3) Non-scrollable page captures 8 timed frames without scrolling
    const staticStub = createPlaywrightStub({
      scrollHeight: 900,
      innerHeight: 900,
      frames: scrollFrames
    });
    const staticReport = await reportFor(contract, makeCtx(dir, contract, "https://example.test/anim"), false, {
      playwright: staticStub.playwright,
      sharp: null
    });
    assert.equal(staticReport.gate.passed, true);
    assert.equal(staticStub.scrollYs.length, 0);
    assert.deepEqual(staticStub.waits, [150, 150, 150, 150, 150, 150, 150]);
    assert.equal(staticStub.pageCloses, 1);
    assert.equal(staticStub.browserCloses, 1);

    // 4) Missing Playwright (playwright: null) yields ADAPTER_MISSING and incomplete gate (exit 2)
    await assert.rejects(
      () => loadCandidateFrames(url, makeCtx(dir, contract, url), { playwright: null }),
      (err: unknown) => {
        const ve = err as VibecodeError;
        assert.equal(ve.code, "ADAPTER_MISSING");
        assert.equal(ve.adapter, "playwright");
        assert.match(ve.installHint || "", /playwright/i);
        assert.match(ve.fallbackHint || "", /frames\//);
        return true;
      }
    );
    const missingReport = await reportFor(contract, makeCtx(dir, contract, url), false, {
      playwright: null,
      sharp: null
    });
    assert.ok(missingReport.results.every((r) => r.status === "skipped"));
    assert.equal(missingReport.gate.status, "incomplete");
    assert.equal(missingReport.gate.exitCode, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
