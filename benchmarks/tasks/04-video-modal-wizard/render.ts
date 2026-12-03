import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "../../../dist/core/png.js";

/**
 * 04 — 4-state onboarding modal wizard frame sequence + sidecar captions.
 * Pure-Node PNG output: no ffmpeg required.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
type Rgb = [number, number, number];

const W = 640;
const H = 400;

export const id = "04-video-modal-wizard";
export const title = "Video-to-Flow: 4-state onboarding modal";
export const deps = {};

const CAPTIONS = `1
00:00:00,000 --> 00:00:01,500
Welcome

2
00:00:01,500 --> 00:00:03,000
Create your account

3
00:00:03,000 --> 00:00:04,500
Pick your preferences

4
00:00:04,500 --> 00:00:06,000
You're all set
`;

function fill(data: Uint8Array, x0: number, y0: number, w: number, h: number, [r, g, b, a = 255]: [number, number, number, number?]): void {
  const xs = Math.max(0, Math.floor(x0));
  const ys = Math.max(0, Math.floor(y0));
  const xe = Math.min(W, Math.floor(x0 + w));
  const ye = Math.min(H, Math.floor(y0 + h));
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const i = (y * W + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
}

function frame(state: number): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(W * H * 4);
  const BG: Rgb = [245, 247, 250];
  const SHEET: Rgb = [255, 255, 255];
  const INK: Rgb = [15, 23, 42];
  const LINE: Rgb = [203, 213, 225];
  const ACCENT: Rgb = [59, 130, 246];
  const OK: Rgb = [16, 185, 129];

  fill(data, 0, 0, W, H, BG);
  fill(data, 0, 0, W, 48, [30, 41, 59]);
  fill(data, 24, 18, 160, 10, [148, 163, 184]);

  // progress track + step fill
  fill(data, 40, 58, 560, 8, [226, 232, 240]);
  fill(data, 40, 58, Math.round((560 * (state + 1)) / 4), 8, ACCENT);

  if (state === 0) {
    fill(data, 170, 120, 300, 210, SHEET);
    fill(data, 290, 140, 60, 60, ACCENT);
    fill(data, 220, 220, 200, 18, INK);
    fill(data, 240, 250, 160, 10, LINE);
    fill(data, 230, 286, 180, 32, ACCENT);
  } else if (state === 1) {
    fill(data, 80, 108, 480, 240, SHEET);
    fill(data, 100, 128, 180, 16, INK);
    fill(data, 100, 168, 400, 36, [241, 245, 249]);
    fill(data, 100, 168, 400, 2, LINE);
    fill(data, 100, 220, 400, 36, [241, 245, 249]);
    fill(data, 100, 220, 400, 2, LINE);
    fill(data, 340, 288, 160, 38, ACCENT);
  } else if (state === 2) {
    fill(data, 80, 100, 480, 250, SHEET);
    fill(data, 100, 120, 200, 16, INK);
    for (let row = 0; row < 3; row++) {
      const y = 164 + row * 52;
      fill(data, 100, y, 18, 18, ACCENT);
      fill(data, 132, y + 3, 180, 12, LINE);
      fill(data, 440, y - 2, 76, 26, row === 1 ? ACCENT : ([226, 232, 240] as Rgb));
    }
    fill(data, 340, 300, 160, 34, ACCENT);
  } else {
    fill(data, 80, 100, 480, 240, SHEET);
    fill(data, 280, 128, 80, 80, OK);
    fill(data, 240, 228, 160, 18, INK);
    fill(data, 200, 260, 240, 10, LINE);
    fill(data, 220, 292, 200, 38, ACCENT);
  }

  return { width: W, height: H, data };
}

export function render({ dir = path.join(HERE, "frames") }: { dir?: string } = {}): string {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (let state = 0; state < 4; state++) {
    const name = `frame-${String(state).padStart(3, "0")}.png`;
    fs.writeFileSync(path.join(dir, name), encodePng(frame(state)));
  }
  fs.writeFileSync(path.join(dir, "captions.srt"), CAPTIONS, "utf8");
  return dir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = render();
  process.stdout.write(`wrote ${out}\n`);
}
