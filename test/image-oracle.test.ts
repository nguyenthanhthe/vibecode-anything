import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";

import { decodePng, encodePng, readImageDimensions } from "../dist/core/png.js";
import {
  decodeImage,
  computeSSIM,
  computePixelDiff,
  extractPalette,
  comparePalettes,
  extractLayoutRegions,
  compareRegionsIoU
} from "../dist/core/visual.js";
import { verifyInvariant as verifyImageInvariant } from "../dist/oracles/image.js";
import { ingest as ingestImage } from "../dist/ingestors/image.js";
import { verifyContract } from "../dist/oracles/index.js";
import { classifyFailure } from "../dist/diagnostics/diagnose.js";
import { parseHexColor } from "../dist/core/visual-semantic.js";
import { makeDefaultContract } from "../dist/core/schema.js";
import type { ContractV02, Invariant, RgbaImage } from "../dist/core/types.js";
import { VibecodeError } from "../dist/core/errors.js";

type RgbaTuple = [number, number, number, number];
type RgbTuple = [number, number, number];

const CLI = path.resolve("dist/cli.js");

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
}

function makeRgbaImage(width: number, height: number, paint: (x: number, y: number) => RgbaTuple): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const [r, g, b, a] = paint(x, y);
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
    }
  }
  return { width, height, data };
}

function solid(width: number, height: number, rgba: RgbaTuple): RgbaImage {
  return makeRgbaImage(width, height, () => rgba);
}

function writePng(file: string, img: RgbaImage) {
  fs.writeFileSync(file, encodePng(img));
}

function crc32(buf: Buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function u32(n: number) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function chunk(type: string, data: Buffer) {
  const t = Buffer.from(type, "ascii");
  const len = u32(data.length);
  const crc = u32(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
function makeIndexedPng(width: number, height: number, paletteRgb: readonly RgbTuple[], indexAt: (x: number, y: number) => number): Buffer {
  // paletteRgb: [[r,g,b], ...] length <=256
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 3; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const plte = Buffer.alloc(paletteRgb.length * 3);
  paletteRgb.forEach((c, i) => { plte[i * 3] = c[0]; plte[i * 3 + 1] = c[1]; plte[i * 3 + 2] = c[2]; });
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter 0
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = indexAt(x, y);
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk("IHDR", ihdr),
    chunk("PLTE", plte),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

function makeRgbPngBuffer(width: number, height: number, paint: (x: number, y: number) => RgbTuple): Buffer {
  // Build RGB (color type 2) manually
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 3 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const o = rowOff + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

test("M2: pure-node PNG round-trip encode/decode across RGB/RGBA/indexed fixtures", () => {
  const rgba = makeRgbaImage(4, 3, (x, y) => [x * 20, y * 40, 100, 200]);
  const encRgba = encodePng(rgba);
  const decRgba = decodePng(encRgba);
  assert.equal(decRgba.width, 4);
  assert.equal(decRgba.height, 3);
  assert.deepEqual(Array.from(decRgba.data), Array.from(rgba.data));

  const rgbBuf = makeRgbPngBuffer(3, 2, (x, y) => [x * 50, y * 80, 150]);
  const decRgb = decodePng(rgbBuf);
  assert.equal(decRgb.width, 3);
  assert.equal(decRgb.height, 2);
  // RGB decoded to RGBA with alpha 255
  assert.equal(decRgb.data[3], 255);
  assert.equal(decRgb.data[0], 0);
  assert.equal(decRgb.data[1], 0);
  assert.equal(decRgb.data[2], 150);

  const idxBuf = makeIndexedPng(2, 2, [[255, 0, 0], [0, 255, 0], [0, 0, 255]], (x, y) => (y * 2 + x) % 3);
  const decIdx = decodePng(idxBuf);
  assert.equal(decIdx.width, 2);
  assert.equal(decIdx.height, 2);
  assert.deepEqual(Array.from(decIdx.data.slice(0, 4)), [255, 0, 0, 255]);
  assert.deepEqual(Array.from(decIdx.data.slice(4, 8)), [0, 255, 0, 255]);
  assert.deepEqual(Array.from(decIdx.data.slice(8, 12)), [0, 0, 255, 255]);
});

test("M2: identical image scores ssim 1.0, diffRatio 0, IoU 1.0, palette 1.0", async () => {
  const img = makeRgbaImage(64, 48, (x, y) => {
    if (y < 10) return [20, 30, 40, 255];
    if (x < 20) return [200, 50, 50, 255];
    if (x < 44) return [50, 200, 50, 255];
    return [50, 50, 200, 255];
  });
  const ssim = computeSSIM(img, img);
  assert.equal(ssim.ssim, 1);
  assert.equal(ssim.dimensionMismatch, false);
  const diff = computePixelDiff(img, img, { colorDelta: 0.1 });
  assert.equal(diff.diffRatio, 0);
  assert.equal(diff.diffPixels, 0);
  const pal = extractPalette(img, 6);
  assert.equal(comparePalettes(pal, pal), 1);
  const regs = extractLayoutRegions(img, { maxDepth: 3 });
  const iou = compareRegionsIoU(regs, regs);
  assert.equal(iou.meanIoU, 1);
});

test("M2: minor 2px tweak passes soft thresholds", async () => {
  const base = makeRgbaImage(80, 60, (x, y) => (y < 20 ? [240, 240, 240, 255] : [30, 60, 200, 255]));
  const tweaked = makeRgbaImage(80, 60, (x, y) => {
    if ((x === 10 && y === 10) || (x === 11 && y === 10)) return [235, 235, 235, 255];
    return (y < 20 ? [240, 240, 240, 255] : [30, 60, 200, 255]);
  });
  const ssim = computeSSIM(base, tweaked);
  assert.ok(ssim.ssim >= 0.85, `ssim too low: ${ssim.ssim}`);
  const diff = computePixelDiff(base, tweaked, { colorDelta: 0.1 });
  assert.ok(diff.diffRatio <= 0.1, `diffRatio too high: ${diff.diffRatio}`);
});

test("M2: major break warns (exit 0) by default and strict fails (exit 1) with diff PNG", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m2-major-"));
  try {
    const ref = path.join(tmpDir, "ref.png");
    const cand = path.join(tmpDir, "cand.png");
    writePng(ref, makeRgbaImage(64, 64, (x, y) => (y < 32 ? [250, 250, 250, 255] : [20, 40, 220, 255])));
    writePng(cand, makeRgbaImage(64, 64, (x, y) => (y < 32 ? [10, 120, 10, 255] : [220, 30, 30, 255])));

    const ingestRes = runCli(["ingest", "--domain", "image", "--source", ref, "--name", "img", "--force"], tmpDir);
    assert.equal(ingestRes.status, 0, ingestRes.stderr + ingestRes.stdout);
    const contract = JSON.parse(fs.readFileSync(path.join(tmpDir, ".vibecode", "contract.json"), "utf8")) as { invariants: Invariant[] };
    const ids = contract.invariants.map((i) => i.id);
    assert.ok(ids.includes("inv-img-dimensions"));
    assert.ok(ids.includes("inv-img-layout"));
    assert.ok(ids.includes("inv-img-perceptual"));

    const warnRes = runCli(["verify", "--target", cand], tmpDir);
    assert.equal(warnRes.status, 0, warnRes.stdout + warnRes.stderr);
    const warnReport = JSON.parse(warnRes.stdout);
    assert.equal(warnReport.gate.status, "pass_with_warnings");
    assert.equal(warnReport.gate.exitCode, 0);
    assert.ok(warnReport.soft.meanScore < 0.85, `expected soft mean < 0.85, got ${warnReport.soft.meanScore}`);

    const strictRes = runCli(["verify", "--target", cand, "--strict"], tmpDir);
    assert.equal(strictRes.status, 1, strictRes.stdout + strictRes.stderr);
    const strictReport = JSON.parse(strictRes.stdout);
    assert.equal(strictReport.gate.status, "fail");
    assert.equal(strictReport.gate.exitCode, 1);

    const diffFile = path.join(tmpDir, ".vibecode", "cache", "diffs", "inv-img-perceptual.png");
    assert.ok(fs.existsSync(diffFile), "expected diff PNG to be written");
    const diffBuf = fs.readFileSync(diffFile);
    const dims = readImageDimensions(diffBuf);
    assert.deepEqual(dims, { format: "png", width: 64, height: 64 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M2: mismatched dimensions trigger dimensionMismatch without crash", async () => {
  const ref = solid(32, 32, [255, 255, 255, 255]);
  const cand = solid(16, 16, [255, 255, 255, 255]);
  const ssim = computeSSIM(ref, cand);
  assert.equal(ssim.dimensionMismatch, true);
  assert.ok(ssim.ssim >= 0 && ssim.ssim <= 1);
  const diff = computePixelDiff(ref, cand, { colorDelta: 0.1 });
  assert.equal(diff.dimensionMismatch, true);
  assert.equal(diff.totalPixels, ref.width * ref.height);
});

test("M2: non-PNG without sharp returns exact header dims + ADAPTER_MISSING", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m2-jpeg-"));
  try {
    // Minimal JPEG SOI + SOF0 with dimensions 123x45
    const sof = Buffer.alloc(19);
    sof[0] = 0xff; sof[1] = 0xc0;
    sof.writeUInt16BE(17, 2); // length
    sof[4] = 8; // precision
    sof.writeUInt16BE(45, 5); // height
    sof.writeUInt16BE(123, 7); // width
    sof[9] = 3; // components
    // fill component specs
    sof[10] = 1; sof[11] = 0x22; sof[12] = 0;
    sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
    sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
    const file = path.join(tmpDir, "ref.jpg");
    fs.writeFileSync(file, jpeg);

    const dims = readImageDimensions(jpeg);
    assert.deepEqual(dims, { format: "jpeg", width: 123, height: 45 });

    await assert.rejects(
      () => decodeImage(file, { sharp: null }),
      (err) => {
        assert.equal((err as VibecodeError).code, "ADAPTER_MISSING");
        assert.deepEqual((err as VibecodeError).details, { format: "jpeg", width: 123, height: 45 });
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeMinimalBaselineJpeg(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00
  ]);
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00
  ]);
  const dhtDc = Buffer.from([
    0xff, 0xc4, 0x00, 0x14, 0x00,
    1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x00
  ]);
  const dhtAc = Buffer.from([
    0xff, 0xc4, 0x00, 0x14, 0x10,
    1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x00
  ]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const scanData = Buffer.alloc(Math.max(1, Math.ceil((blocks * 2) / 8)), 0);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, dqt, sof0, dhtDc, dhtAc, sos, scanData, eoi]);
}

test("M2 regression: extractLayoutRegions segments 3-tier pricing card and header-only JPEG verify works without sharp", async () => {
  const { renderFrame } = await import("../benchmarks/tasks/03-image-pricing-card/render.ts");
  const card = renderFrame();
  const regions = extractLayoutRegions(card, { maxDepth: 3 });
  assert.ok(regions.length >= 3, `expected >= 3 layout regions, got ${regions.length}`);

  // Part A: valid minimal baseline 123x45 JPEG passes CLI ingest + verify whether sharp is installed or absent.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m2-hdr-"));
  try {
    const validJpg = makeMinimalBaselineJpeg(123, 45);
    assert.deepEqual(readImageDimensions(validJpg), { format: "jpeg", width: 123, height: 45 });
    const refJpg = path.join(tmpDir, "ref.jpg");
    fs.writeFileSync(refJpg, validJpg);

    const ingestRes = runCli(["ingest", "--domain", "image", "--source", refJpg, "--force"], tmpDir);
    assert.equal(ingestRes.status, 0, ingestRes.stderr + ingestRes.stdout);
    const verifyRes = runCli(["verify", "--target", refJpg], tmpDir);
    assert.equal(verifyRes.status, 0, verifyRes.stderr + verifyRes.stdout);
    const report = JSON.parse(verifyRes.stdout);
    assert.equal(report.gate.status, "pass");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Part B: 23-byte header-only JPEG explicitly exercises the sharp-absent dimension-only path via DI.
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-m2-hdr-nosharp-"));
  try {
    const sof = Buffer.alloc(19);
    sof[0] = 0xff; sof[1] = 0xc0;
    sof.writeUInt16BE(17, 2);
    sof[4] = 8;
    sof.writeUInt16BE(45, 5);
    sof.writeUInt16BE(123, 7);
    sof[9] = 3;
    const headerOnlyJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
    const hdrJpg = path.join(tmpDir2, "hdr.jpg");
    fs.writeFileSync(hdrJpg, headerOnlyJpeg);

    const ingested = await ingestImage({ domain: "image", source: hdrJpg, cwd: tmpDir2 }, { sharp: null });
    assert.ok(
      ingested.warnings.some((w) => w.code === "ADAPTER_MISSING"),
      `expected ADAPTER_MISSING warning, got ${JSON.stringify(ingested.warnings)}`
    );
    assert.equal(ingested.invariants.length, 1);
    assert.equal(ingested.invariants[0].id, "inv-img-dimensions");

    const contract = makeDefaultContract({ name: "hdr-jpg", domain: "image", source: hdrJpg });
    contract.artifacts = ingested.artifacts;
    contract.invariants = ingested.invariants;

    const outcome = await verifyImageInvariant(
      ingested.invariants[0],
      { target: hdrJpg, cwd: tmpDir2, contract },
      { sharp: null }
    );
    assert.equal(outcome.status, "pass");
    assert.equal(outcome.score, 1);
    assert.deepEqual(outcome.metrics?.candidate, { width: 123, height: 45 });
  } finally {
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }
});

test("image URL capture uses launchBrowser (passes executablePath via VIBECODE_CHROME_PATH for playwright-core)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-img-url-"));
  const origChrome = process.env.VIBECODE_CHROME_PATH;
  try {
    const fakeChrome = path.join(tmpDir, "chrome-stub.exe");
    fs.writeFileSync(fakeChrome, "stub", "utf8");
    process.env.VIBECODE_CHROME_PATH = fakeChrome;

    const ref = path.join(tmpDir, "ref.png");
    writePng(ref, solid(64, 64, [240, 240, 240, 255]));
    const ingestRes = runCli(["ingest", "--domain", "image", "--source", ref, "--force"], tmpDir);
    assert.equal(ingestRes.status, 0, ingestRes.stderr + ingestRes.stdout);

    const { verifyInvariant } = await import("../dist/oracles/image.js");
    const contract = JSON.parse(fs.readFileSync(path.join(tmpDir, ".vibecode", "contract.json"), "utf8")) as { invariants: Invariant[] };
    const perceptualInv = contract.invariants.find((i) => i.id === "inv-img-perceptual")!;

    let seenExecutablePath: string | undefined;
    const mockPw = {
      chromium: {
        async launch(opts?: { executablePath?: string }) {
          seenExecutablePath = opts?.executablePath;
          return {
            async newPage() {
              return {
                async goto() { return null; },
                async screenshot(shotOpts?: { path?: string }) {
                  if (shotOpts?.path) writePng(shotOpts.path, solid(64, 64, [240, 240, 240, 255]));
                  return Buffer.alloc(0);
                },
                async close() {}
              };
            },
            async close() {}
          };
        }
      }
    };

    const outcome = await verifyInvariant(
      perceptualInv,
      { target: "http://127.0.0.1:4321", cwd: tmpDir, contract: contract as never },
      { playwright: mockPw as never }
    );
    assert.equal(outcome.status, "pass", JSON.stringify(outcome.failures));
    assert.equal(seenExecutablePath, fakeChrome);
    assert.equal(typeof outcome.metrics?.referencePath, "string");
    assert.equal(typeof outcome.metrics?.candidatePath, "string");
    assert.ok(fs.existsSync(String(outcome.metrics?.candidatePath)));
  } finally {
    if (origChrome === undefined) delete process.env.VIBECODE_CHROME_PATH;
    else process.env.VIBECODE_CHROME_PATH = origChrome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function paintCard(
  width: number,
  height: number,
  bgHex: string,
  blocks: Array<{ x: number; y: number; w: number; h: number; hex: string }>
): RgbaImage {
  const bg = parseHexColor(bgHex)!;
  const img = solid(width, height, [bg.r, bg.g, bg.b, 255]);
  for (const b of blocks) {
    const c = parseHexColor(b.hex)!;
    for (let y = b.y; y < Math.min(height, b.y + b.h); y++) {
      for (let x = b.x; x < Math.min(width, b.x + b.w); x++) {
        const p = (y * width + x) * 4;
        img.data[p] = c.r;
        img.data[p + 1] = c.g;
        img.data[p + 2] = c.b;
        img.data[p + 3] = 255;
      }
    }
  }
  return img;
}

test("Cycle 5: semantic verify modes (exact, structural, functional, reskin), WCAG AA/AAA, diagnose COLOR_CONTRAST_FAIL, and replay cache isolation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-c5-modes-"));
  try {
    const refPath = path.join(tmpDir, "ref-light.png");
    const darkReskinPath = path.join(tmpDir, "cand-dark-reskin.png");
    const lowContrastPath = path.join(tmpDir, "cand-low-contrast.png");
    const midContrastPath = path.join(tmpDir, "cand-mid-contrast.png");

    // Light-theme card reference (#ffffff bg, #111827 heading & body, #2563eb CTA)
    writePng(
      refPath,
      paintCard(240, 160, "#ffffff", [
        { x: 20, y: 18, w: 200, h: 18, hex: "#111827" },
        { x: 20, y: 60, w: 180, h: 14, hex: "#111827" },
        { x: 20, y: 102, w: 110, h: 32, hex: "#2563eb" }
      ])
    );

    // High-contrast dark-theme reskin with identical geometry (#0f172a bg, #f8fafc text, #22c55e CTA)
    writePng(
      darkReskinPath,
      paintCard(240, 160, "#0f172a", [
        { x: 20, y: 18, w: 200, h: 18, hex: "#f8fafc" },
        { x: 20, y: 60, w: 180, h: 14, hex: "#f8fafc" },
        { x: 20, y: 102, w: 110, h: 32, hex: "#22c55e" }
      ])
    );

    // Low-contrast broken reskin (#d8d8d8 bg, #a0a0a0 text ~1.83:1 < 4.5:1 AA)
    writePng(
      lowContrastPath,
      paintCard(240, 160, "#d8d8d8", [
        { x: 20, y: 18, w: 200, h: 18, hex: "#a0a0a0" },
        { x: 20, y: 60, w: 180, h: 14, hex: "#a0a0a0" },
        { x: 20, y: 102, w: 110, h: 32, hex: "#a0a0a0" }
      ])
    );

    // Mid-contrast card (#ffffff bg, #666666 text ~5.74:1: passes AA 4.5, fails AAA 7.0)
    writePng(
      midContrastPath,
      paintCard(240, 160, "#ffffff", [
        { x: 20, y: 50, w: 180, h: 14, hex: "#666666" }
      ])
    );

    const ingestRes = runCli(["ingest", "--domain", "image", "--source", refPath, "--name", "card", "--force"], tmpDir);
    assert.equal(ingestRes.status, 0, ingestRes.stderr + ingestRes.stdout);
    const contract = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".vibecode", "contract.json"), "utf8")
    ) as ContractV02;

    // 1. Default exact mode + strict fails dark reskin (SSIM/pixel-diff/palette mismatch)
    const exactDark = await verifyContract(contract, { target: darkReskinPath, cwd: tmpDir, contract, strict: true });
    assert.equal(exactDark.gate.status, "fail");
    assert.equal(exactDark.gate.exitCode, 1);

    // 2. structural mode skips image_perceptual (without ADAPTER_MISSING), skips palette check on image_layout, passes IoU
    const structuralDark = await verifyContract(contract, {
      target: darkReskinPath,
      cwd: tmpDir,
      contract,
      strict: true,
      mode: "structural"
    });
    assert.equal(structuralDark.gate.status, "pass", JSON.stringify(structuralDark.results));
    const stPerc = structuralDark.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(stPerc);
    assert.equal(stPerc.status, "skipped");
    assert.equal(stPerc.diagnostic, undefined);
    assert.match(stPerc.reason ?? "", /structural/i);
    const stLayout = structuralDark.results.find((r) => r.id === "inv-img-layout");
    assert.ok(stLayout && stLayout.status === "pass");
    assert.equal(stLayout.metrics?.paletteSimilarity, undefined);
    assert.equal(typeof stLayout.metrics?.regionIoU, "number");

    // 3. reskin mode passes high-contrast dark reskin (skips SSIM/pixel-diff/palette, enforces WCAG AA + layout IoU)
    const reskinDark = await verifyContract(contract, {
      target: darkReskinPath,
      cwd: tmpDir,
      contract,
      strict: true,
      mode: "reskin"
    });
    assert.equal(reskinDark.gate.status, "pass", JSON.stringify(reskinDark.results));
    const rsPerc = reskinDark.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(rsPerc && rsPerc.status === "pass");
    assert.equal(rsPerc.metrics?.ssim, undefined);
    const rsWcag = rsPerc.metrics?.wcagAudit as {
      passed: boolean;
      level: string;
      worstContrastRatio: number;
      violationsCount: number;
      designTokens: { theme: string };
    };
    assert.ok(rsWcag);
    assert.equal(rsWcag.passed, true);
    assert.equal(rsWcag.level, "AA");
    assert.equal(rsWcag.violationsCount, 0);
    assert.equal(rsWcag.designTokens.theme, "dark");

    // 4. reskin mode FAILS low-contrast candidate and diagnose classifies it as COLOR_CONTRAST_FAIL
    const reskinLow = await verifyContract(contract, {
      target: lowContrastPath,
      cwd: tmpDir,
      contract,
      strict: true,
      mode: "reskin"
    });
    assert.equal(reskinLow.gate.status, "fail");
    const lowPerc = reskinLow.results.find((r) => r.id === "inv-img-perceptual");
    assert.ok(lowPerc && lowPerc.status === "fail");
    assert.ok((lowPerc.failures ?? []).some((f) => /WCAG/i.test(f) && /contrast/i.test(f)));
    assert.ok(Array.isArray(lowPerc.diff?.wcagViolations) && (lowPerc.diff?.wcagViolations as unknown[]).length >= 1);
    const cls = classifyFailure(lowPerc, contract.invariants.find((i) => i.id === "inv-img-perceptual"));
    assert.equal(cls.category, "COLOR_CONTRAST_FAIL");

    // 5. functional mode skips all visual invariants cleanly without ADAPTER_MISSING
    const functionalOnlyVisual = await verifyContract(contract, {
      target: darkReskinPath,
      cwd: tmpDir,
      contract,
      mode: "functional"
    });
    assert.equal(functionalOnlyVisual.results.every((r) => r.status === "skipped" && r.diagnostic === undefined), true);
    assert.equal(functionalOnlyVisual.results[0].reason, "Skipped in functional verification mode");

    // 6. Opt-in expected.wcagLevel="AAA" works even in default exact mode
    const percInv = contract.invariants.find((i) => i.id === "inv-img-perceptual")!;
    const exactWcagAaaInv: Invariant = {
      ...percInv,
      expected: { ...percInv.expected, wcagLevel: "AAA" }
    };
    const exactAaaFail = await verifyImageInvariant(
      exactWcagAaaInv,
      { target: midContrastPath, cwd: tmpDir, contract, mode: "exact" }
    );
    assert.equal(exactAaaFail.status, "fail");
    assert.ok((exactAaaFail.failures ?? []).some((f) => /WCAG AAA contrast/i.test(f)));
    assert.equal((exactAaaFail.metrics?.wcagAudit as { level?: string })?.level, "AAA");

    // 7. Replay cache isolation: non-exact modes NEVER read or poison default exact cache
    const exactCached1 = await verifyContract(contract, {
      target: refPath,
      cwd: tmpDir,
      contract,
      strict: true,
      useCache: true,
      mode: "exact"
    });
    assert.equal(exactCached1.gate.status, "pass");
    const exactCached2 = await verifyContract(contract, {
      target: refPath,
      cwd: tmpDir,
      contract,
      strict: true,
      useCache: true,
      mode: "exact"
    });
    assert.equal(exactCached2.results.some((r) => r.metrics?.cached === true), true);

    const reskinNoCache = await verifyContract(contract, {
      target: refPath,
      cwd: tmpDir,
      contract,
      strict: true,
      useCache: true,
      mode: "reskin"
    });
    assert.equal(reskinNoCache.gate.status, "pass");
    assert.equal(reskinNoCache.results.some((r) => r.metrics?.cached === true), false);
    assert.ok(reskinNoCache.results.some((r) => r.metrics?.wcagAudit !== undefined));

    const exactStillClean = await verifyContract(contract, {
      target: refPath,
      cwd: tmpDir,
      contract,
      strict: true,
      useCache: true,
      mode: "exact"
    });
    assert.equal(exactStillClean.results.some((r) => r.metrics?.cached === true), true);
    assert.equal(exactStillClean.results.some((r) => r.metrics?.wcagAudit !== undefined), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("image oracle rejects file:// schemes, cross-origin urlPath, and vault targets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-img-sec-"));
  const artifactsDir = path.join(tmpDir, ".vibecode", "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const refPath = path.join(artifactsDir, "ref.png");
  fs.writeFileSync(refPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]));
  const contract = makeDefaultContract({ name: "img-sec", domain: "image", source: "ref.png" });
  contract.artifacts.files.ref = "ref.png";
  const baseInv: Invariant = {
    id: "img-ssrf",
    domain: "image",
    type: "image_layout",
    severity: "hard",
    description: "img ssrf",
    tags: [],
    input: { referenceArtifact: "ref" },
    expected: {},
    tolerance: {}
  };
  try {
    await assert.rejects(
      () => verifyImageInvariant(baseInv, { target: "file:///etc/passwd", cwd: tmpDir, contract }, { playwright: null }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () =>
        verifyImageInvariant(
          { ...baseInv, input: { referenceArtifact: "ref", urlPath: "https://evil.test/x" } },
          { target: "http://127.0.0.1:9999", cwd: tmpDir, contract },
          { playwright: null }
        ),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
    await assert.rejects(
      () => verifyImageInvariant(baseInv, { target: ".vibecode-vault/holdouts.json", cwd: tmpDir, contract }, { playwright: null }),
      (err: unknown) => err instanceof VibecodeError && err.code === "CONFIG_INVALID"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

