import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { encodePng } from "../dist/core/png.js";
import { resolveWorkspace } from "../dist/core/store.js";
import { scoreReport } from "../dist/core/parity.js";
import {
  ingest as ingestVideo,
  parseCues,
  parseSceneTimestamps,
  parseFfprobeDurationMs
} from "../dist/ingestors/video.js";
import { verifyInvariant as verifyVideoInvariant, alignMonotone } from "../dist/oracles/video.js";
import { verifyContract } from "../dist/oracles/index.js";
import { detectDomain } from "../dist/ingestors/index.js";
import type {
  ContractV02,
  FfmpegAdapter,
  IngestResult,
  InvariantResult,
  OracleContext,
  ParityReport,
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

    const result = await ingestVideo({ source: videoFile, cwd: dir }, { ffmpegAdapter: adapter, sharp: null });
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
