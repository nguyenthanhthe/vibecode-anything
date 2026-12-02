import fs from "node:fs";
import path from "node:path";
import { VibecodeError, toDiagnostic } from "../core/errors.js";
import { readImageDimensions } from "../core/png.js";
import {
  decodeImage,
  extractPalette,
  extractLayoutRegions,
  estimateTypographyBands,
  computeDHash
} from "../core/visual.js";
import { saveArtifact, ensureDir, resolveWorkspace } from "../core/store.js";
import type {
  DecodedImage,
  Diagnostic,
  IngestDeps,
  IngestOptions,
  IngestResult,
  Invariant,
  RgbaImage
} from "../core/types.js";

function isNonBlank(img: RgbaImage): boolean {
  const data = img.data;
  if (!data || data.length < 4) return false;
  const r0 = data[0], g0 = data[1], b0 = data[2], a0 = data[3];
  for (let i = 4; i < data.length; i += 4) {
    if (data[i] !== r0 || data[i + 1] !== g0 || data[i + 2] !== b0 || data[i + 3] !== a0) return true;
  }
  return false;
}

function artifactRelForSource(source: string): string {
  const base = path.basename(source).replace(/[^A-Za-z0-9._-]+/g, "-") || "reference.png";
  const ext = path.extname(base);
  return ext ? base : `${base}.png`;
}

export async function ingest(options: IngestOptions = {}, deps: IngestDeps = {}): Promise<IngestResult> {
  const source = options.source;
  if (!source || typeof source !== "string") {
    throw new VibecodeError("TARGET_MISSING", "Image ingestor requires --source <image-path>");
  }
  const absSource = path.resolve(options.cwd || process.cwd(), source);
  if (!fs.existsSync(absSource)) {
    throw new VibecodeError("TARGET_MISSING", `Image source not found: ${source}`);
  }

  const cwd = options.cwd || process.cwd();
  const { artifactsDir } = resolveWorkspace(cwd);
  ensureDir(artifactsDir);

  const warnings: Diagnostic[] = [];
  const buf = fs.readFileSync(absSource);
  const headerDims = readImageDimensions(buf);

  let img: DecodedImage | null = null;
  let decodeDiagnostic: Diagnostic | null = null;
  try {
    img = await decodeImage(absSource, deps);
  } catch (err: unknown) {
    const diag = toDiagnostic(err);
    if (diag.code === "ADAPTER_MISSING") {
      decodeDiagnostic = diag;
      warnings.push(diag);
    } else {
      throw err;
    }
  }

  // Copy reference artifact. If we decoded (or it's a PNG), save original bytes as-is.
  const refKey = "ref-image";
  const relName = artifactRelForSource(absSource);
  const savedRel = saveArtifact(buf, relName, cwd);

  const dims = img
    ? { width: img.width, height: img.height }
    : headerDims
      ? { width: headerDims.width, height: headerDims.height }
      : null;

  if (!dims) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "Unable to read image dimensions");
  }

  const nonBlank = img ? isNonBlank(img) : null;
  const palette = img ? extractPalette(img, 6) : [];
  const regions = img ? extractLayoutRegions(img, { maxDepth: 3 }) : [];
  const typography = img ? estimateTypographyBands(img) : [];
  const dHash = img ? computeDHash(img) : null;

  const invariants: Invariant[] = [];

  invariants.push({
    id: "inv-img-dimensions",
    domain: "image",
    type: "image_layout",
    severity: "hard",
    description: "Image dimensions and non-blank content match reference",
    tags: ["image", "layout", "hard"],
    sourceId: "src-1",
    input: { referenceArtifact: refKey },
    expected: {
      dimensions: { width: dims.width, height: dims.height, aspectRatioTolerance: 0.01 },
      ...(nonBlank === true ? { nonBlank: true } : {})
    },
    tolerance: {}
  });

  if (img) {
    invariants.push({
      id: "inv-img-layout",
      domain: "image",
      type: "image_layout",
      severity: "soft",
      description: "Layout regions and palette similarity match reference",
      tags: ["image", "layout", "soft"],
      sourceId: "src-1",
      input: { referenceArtifact: refKey },
      expected: {
        palette,
        regions,
        ...(typography.length ? { typographyHierarchy: typography } : {})
      },
      tolerance: { minLayoutIoU: 0.75, minPaletteSimilarity: 0.8 }
    });

    invariants.push({
      id: "inv-img-perceptual",
      domain: "image",
      type: "image_perceptual",
      severity: "soft",
      description: "Perceptual similarity (SSIM/pixel-diff/dHash) matches reference",
      tags: ["image", "perceptual", "soft"],
      sourceId: "src-1",
      input: { referenceArtifact: refKey },
      expected: {
        referenceHash: dHash,
        dimensions: { width: dims.width, height: dims.height }
      },
      tolerance: { minSSIM: 0.85, maxPixelDiffRatio: 0.1, colorDelta: 0.1 }
    });
  } else if (decodeDiagnostic) {
    // For non-decodable formats without sharp, keep a soft perceptual placeholder as skipped info? No:
    // spec says "catch ADAPTER_MISSING for non-PNG and still emit dimension invariant with warning".
    // We emit only the hard dimension invariant and surface warning.
  }

  return {
    domain: "image",
    sources: [
      {
        id: "src-1",
        kind: "image",
        ref: source,
        meta: {
          width: dims.width,
          height: dims.height,
          format: headerDims?.format || img?.format || "unknown",
          decoded: Boolean(img),
          ...(typography.length ? { typographyHierarchy: typography } : {})
        }
      }
    ],
    artifacts: {
      root: ".vibecode/artifacts",
      files: { [refKey]: savedRel }
    },
    invariants,
    warnings
  };
}
