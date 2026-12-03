import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "../../dist/core/png.js";

type Rgb = [number, number, number] | [number, number, number, number];
type CardVariant = "reference" | "broken" | "fixed";

interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const WIDTH = 360;
const HEIGHT = 240;

function createCanvas(bg: Rgb) {
  const data = new Uint8Array(WIDTH * HEIGHT * 4);
  const fill = (x0: number, y0: number, w: number, h: number, [r, g, b, a = 255]: Rgb): void => {
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(WIDTH, Math.floor(x0 + w));
    const ye = Math.min(HEIGHT, Math.floor(y0 + h));
    for (let y = ys; y < ye; y++) {
      for (let x = xs; x < xe; x++) {
        const i = (y * WIDTH + x) * 4;
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = a;
      }
    }
  };
  fill(0, 0, WIDTH, HEIGHT, bg);
  return { fill, toImage: (): RgbaImage => ({ width: WIDTH, height: HEIGHT, data }) };
}

function paintReferenceCard(): RgbaImage {
  const { fill, toImage } = createCanvas([248, 250, 252]);
  // Top navigation bar
  fill(0, 0, WIDTH, 38, [15, 23, 42]);
  fill(18, 12, 84, 14, [56, 189, 248]);
  fill(250, 14, 40, 10, [148, 163, 184]);
  fill(302, 14, 40, 10, [148, 163, 184]);

  // 3 pricing cards
  const accents: Rgb[] = [
    [37, 99, 235],
    [79, 70, 229],
    [13, 148, 136]
  ];
  for (let idx = 0; idx < 3; idx++) {
    const x = 18 + idx * 112;
    const y = 54;
    const w = 100;
    const h = 152;
    fill(x, y, w, h, [203, 213, 225]);
    fill(x + 2, y + 2, w - 4, h - 4, [255, 255, 255]);
    fill(x + 2, y + 2, w - 4, 6, accents[idx]);
    fill(x + 14, y + 20, 48, 10, [15, 23, 42]);
    fill(x + 14, y + 38, 66, 16, [51, 65, 85]);
    for (let row = 0; row < 3; row++) {
      fill(x + 14, y + 70 + row * 16, 8, 8, accents[idx]);
      fill(x + 28, y + 71 + row * 16, 56, 6, [148, 163, 184]);
    }
    fill(x + 14, y + h - 30, w - 28, 18, accents[idx]);
  }

  // Footer
  fill(0, HEIGHT - 22, WIDTH, 22, [226, 232, 240]);
  fill(18, HEIGHT - 14, 110, 6, [100, 116, 139]);
  return toImage();
}

function paintBrokenCard(): RgbaImage {
  // Exact same 360x240 dimensions (hard dimension check passes),
  // but dark crimson palette + 2 misaligned cards (soft layout & perceptual checks fail).
  const { fill, toImage } = createCanvas([30, 16, 24]);
  fill(0, 0, WIDTH, 44, [88, 28, 135]);
  fill(18, 14, 120, 14, [251, 146, 60]);

  const accents: Rgb[] = [
    [234, 88, 12],
    [219, 39, 119]
  ];
  for (let idx = 0; idx < 2; idx++) {
    const x = 24 + idx * 168;
    const y = 66;
    const w = 144;
    const h = 128;
    fill(x, y, w, h, [55, 30, 45]);
    fill(x + 6, y + 6, w - 12, 10, accents[idx]);
    fill(x + 16, y + 30, 80, 18, [244, 114, 182]);
    fill(x + 16, y + 62, 104, 10, [190, 18, 60]);
  }
  return toImage();
}

export function renderCard(variant: CardVariant = "reference"): RgbaImage {
  if (variant === "reference" || variant === "fixed") return paintReferenceCard();
  if (variant === "broken") return paintBrokenCard();
  throw new Error(`Unknown card variant: ${String(variant)}`);
}

export function writeCardPngs(outDir: string): Record<CardVariant, string> {
  fs.mkdirSync(outDir, { recursive: true });
  const paths: Partial<Record<CardVariant, string>> = {};
  for (const variant of ["reference", "broken", "fixed"] as const) {
    const file = path.join(outDir, `${variant}.png`);
    fs.writeFileSync(file, encodePng(renderCard(variant)));
    paths[variant] = file;
  }
  return paths as Record<CardVariant, string>;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const outDir = process.argv[2];
  if (!outDir) {
    process.stderr.write("Usage: node examples/02-web-image-rebuild/render-card.ts <output-dir>\n");
    process.exit(2);
  }
  const written = writeCardPngs(path.resolve(outDir));
  process.stdout.write(JSON.stringify(written, null, 2) + "\n");
}
