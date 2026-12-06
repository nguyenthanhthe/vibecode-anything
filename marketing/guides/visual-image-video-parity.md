# Guide: Visual Image & Video Differential Parity (`v0.5.0`)

Verify pixel dimensions, XY-cut layout geometry, SSIM perceptual parity, WCAG 2.1 contrast (`--mode reskin`), and monotonic video keyframe timelines with zero required native binaries (`origin/master` `v0.5.0`, `0` runtime dependencies):

```bash
node examples/02-web-image-rebuild/run.ts
vibecode-anything ingest --domain image --source ./cards/reference.png --name pricing-card --force
vibecode-anything ingest --domain video --source ./frames/ --scene-threshold 0.18 --max-frames 12 --force
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`, including `image: 5` and `video: 5` mutants), the `vibecode-anything` oracle catches **`128 / 128` (`100.0%`)** injected mutants vs **`0 / 128` (`0.0%`)** for the naive baseline.

---

## 1. Image Parity (`--domain image`, `src/ingestors/image.ts` & `src/oracles/image.ts`)

### Pure-Node PNG vs. Optional Adapters

- **PNG files:** Decoded in pure Node.js (`src/core/png.ts`) with `0` runtime dependencies.
- **JPEG / WebP / SVG files:** Require optional `sharp`; if absent, `ingest` emits `ADAPTER_MISSING` as a warning while still recording hard `inv-img-dimensions` from image headers.
- **HTTP/HTTPS URLs:** Captured headless at `1280x720` via optional `playwright`.

### Emitted Image Invariants & Default Thresholds

| Invariant ID | Severity | Default Thresholds & Metrics | Behavior on Mismatch |
| :--- | :--- | :--- | :--- |
| `inv-img-dimensions` | `hard` | Exact `width` / `height`, `aspectRatioTolerance: 0.01`, `nonBlank: true` | Fails immediately (`exit 1`) |
| `inv-img-layout` | `soft` | `minLayoutIoU: 0.75` (XY-cut layout regions), `minPaletteSimilarity: 0.8` | Warns by default (`exit 0`); fails under `--strict` (`exit 1`) |
| `inv-img-perceptual` | `soft` | `minSSIM: 0.85`, `maxPixelDiffRatio: 0.1`, `colorDelta: 0.1`, `dHash` | Writes `.vibecode/cache/diffs/inv-img-perceptual.png`; fails under `--strict` |

### Default Soft-Warn vs. `--strict` vs. `--mode reskin`

In `examples/02-web-image-rebuild/run.ts`, a `360x240` broken pricing card passes `inv-img-dimensions` while failing both soft perceptual checks (`ssim=0.2003`, `diffRatio=0.9972`):

```bash
# Default verify: hard dimensions pass, soft perceptual mismatches warn -> exit 0 (pass_with_warnings)
vibecode-anything verify --target ./cards/broken.png

# Strict verify: soft mismatches fail the gate -> exit 1 + .vibecode/cache/diffs/inv-img-perceptual.png
vibecode-anything verify --target ./cards/broken.png --strict
vibecode-anything diff --invariant inv-img-perceptual
```

When re-theming colors deliberately, pass `--mode reskin`:

```bash
vibecode-anything verify --target ./cards/rethemed.png --mode reskin --strict --pretty
```

`--mode reskin` skips the palette similarity lock, preserves `minLayoutIoU` (`0.75`) and typography band checks, and runs the pure-Node WCAG 2.1 contrast audit (`auditWcagContrast`: `4.5:1` normal / `3.0:1` large text for AA by default, or `7.0:1` normal / `4.5:1` large text when `wcagLevel: "AAA"` is configured).

---

## 2. Video & Flow Timeline Parity (`--domain video`, `src/ingestors/video.ts` & `src/oracles/video.ts`)

### `ingest --source` vs. `verify --target` Input Rules

| Command | Accepted Inputs | Optional Adapter |
| :--- | :--- | :--- |
| `ingest --domain video --source <ref>` | Local video file (`.mp4`, `.mov`, `.webm`, `.mkv`, `.gif`, `.avi`, `.m4v`) or ordered PNG/JPEG keyframe directory (`--source ./frames/`) | `ffmpeg` / `ffprobe` for video files; **zero external adapters** for `./frames/` |
| `verify --target <ref>` | Local video file, ordered keyframe directory (`--target ./frames/`), single image file, or HTTP/HTTPS URL (captured at `1440x900`) | `ffmpeg` for video files; `playwright` for URLs; **none** for image/frames dirs |

```bash
# Ingest with custom scene-change threshold, frame cap, and crop rectangle (w:h:x:y)
vibecode-anything ingest --domain video --source ./recordings/checkout.mp4 --scene-threshold 0.18 --max-frames 12 --crop 1280:720:0:0 --force

# Verify candidate frames directory without needing ffmpeg in CI
vibecode-anything verify --target ./candidate-frames/ --strict --pretty
```

Sidecar `.srt` and `.vtt` subtitle files adjacent to the source video (or inside the keyframe directory) are automatically parsed (`parseCues`) and attached as `subtitleCue` metadata on aligned states.

### Emitted Video Invariants & Alignment Math

1. **`inv-vid-timeline` (`hard`):** Checks that every reference keyframe state appears in **strictly monotonic order** inside the candidate sequence. Each candidate pair is scored with `0.7 * ssim + 0.3 * hashSim` against `stateMatchFloor` (adaptive `0.70..0.95`, raised automatically when reference states share UI chrome).
2. **`inv-vid-perceptual` (`soft`):** Evaluates aligned keyframe pairs against `minKeyframeSSIM: 0.85`, `maxHammingDistance: 14`, `minPaletteSimilarity: 0.8`, and `minMotionRegionIoU: 0.55` across state transitions.

---

## 3. Triage & Artifacts

When a visual invariant fails or warns, `.vibecode/last-report.json` and `.vibecode/report.html` expose:
- Before/after PNG comparison data and `.vibecode/cache/diffs/<invariant-id>.png` pixel-diff masks.
- `vibecode-anything diagnose --pretty` (or MCP `vibecode_diagnose` with `includeVisualHeatmap: true`), which computes a `3x3` spatial pixel-diff heatmap and layout bounding-box shift hints without sending raw PNGs into the agent's context window.

See also: [Example 02 — Web & Image Rebuild](../../examples/02-web-image-rebuild/README.md) · [Autonomous Goldfish Loop Guide](goldfish-autonomous-run-loop.md) · [MCP Agent Loop Playbook](mcp-agent-loop-playbook.md)
