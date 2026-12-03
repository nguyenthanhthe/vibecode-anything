import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "../../../dist/core/png.js";

/**
 * 03 — deterministic 3-tier pricing card mockup (no fonts, blocks only).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
type Rgb = [number, number, number];

const W = 900;
const H = 700;

export const id = "03-image-pricing-card";
export const title = "Image-to-UI: 3-tier pricing card";
export const deps = {};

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

export function renderFrame() {
  const data = new Uint8Array(W * H * 4);
  const BG: Rgb = [248, 250, 252];
  const INK: Rgb = [15, 23, 42];
  const HEADER: Rgb = [30, 41, 59];
  const LINE: Rgb = [203, 213, 225];
  const CARD: Rgb = [255, 255, 255];
  const BORDER: Rgb = [226, 232, 240];
  const ACCENTS: Rgb[] = [
    [59, 130, 246],
    [16, 185, 129],
    [139, 92, 246]
  ];

  fill(data, 0, 0, W, H, BG);
  fill(data, 0, 0, W, 96, HEADER);
  fill(data, 48, 34, 280, 16, [148, 163, 184]);
  fill(data, 48, 60, 460, 10, [100, 116, 139]);

  const cardW = 250;
  const gap = 35;
  const startX = (W - (cardW * 3 + gap * 2)) / 2;
  ACCENTS.forEach((accent, index) => {
    const x = startX + index * (cardW + gap);
    const y = 150;
    const h = 470;
    fill(data, x, y, cardW, h, BORDER);
    fill(data, x + 2, y + 2, cardW - 4, h - 4, CARD);
    fill(data, x + 2, y + 2, cardW - 4, 8, accent);
    fill(data, x + 24, y + 34, 110, 12, [100, 116, 139]);
    fill(data, x + 24, y + 62, 160, 26, INK);
    fill(data, x + 24, y + 100, 200, 8, LINE);
    for (let row = 0; row < 5; row++) {
      const lineW = row % 2 === 0 ? 180 : 150;
      fill(data, x + 24, y + 150 + row * 34, lineW, 10, LINE);
      fill(data, x + 24, y + 148 + row * 34, 12, 12, accent);
    }
    fill(data, x + 24, y + h - 92, cardW - 48, 44, accent);
    fill(data, x + 74, y + h - 74, 100, 10, CARD);
  });

  fill(data, 0, H - 46, W, 46, [241, 245, 249]);
  fill(data, 48, H - 30, 240, 10, [148, 163, 184]);
  return { width: W, height: H, data };
}

export function render({ out = path.join(HERE, "reference.png") }: { out?: string } = {}): string {
  fs.writeFileSync(out, encodePng(renderFrame()));
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = render();
  process.stdout.write(`wrote ${out}\n`);
}
