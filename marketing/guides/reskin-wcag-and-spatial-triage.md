# Guide: Visual Reskin, WCAG 2.1 Contrast, Responsive Breakpoints & `3x3` Spatial Triage (`v0.5.0`)

Reproduce `--mode exact` vs. `--mode reskin`, pure-Node WCAG 2.1 AA/AAA contrast audits, multi-viewport responsive layout checks (`390x844` / `768x1024` / `1440x900`), `--mode functional`, and `3x3` spatial heatmap triage (`diagnose --brief`) directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/reskin-wcag-responsive/run.ts
node examples/02-web-image-rebuild/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![Visual Reskin, WCAG 2.1, Responsive & 3x3 Spatial Triage](../../assets/reskin-wcag-spatial-proof.svg)

---

## 1. Semantic Verification Modes (`--mode exact|reskin|structural|functional`)

Pixel-exact SSIM and palette similarity break whenever an engineering team intentionally re-themes an interface (for example, migrating a light UI to dark mode). `applyVerifyModeToInvariant()` (`src/core/visual-semantic.ts`) and `src/oracles/image.ts` adapt each invariant cleanly via `--mode`:

```bash
# 1. Ingest a light-mode reference card into .vibecode/contract.json (domain: image)
vibecode-anything ingest --domain image --source ./ref-light.png --name ui-card --force

# 2. Exact mode fails on a dark reskin because SSIM and palette similarity drop
vibecode-anything verify --target ./cand-dark-accessible.png --mode exact --strict

# 3. Reskin mode relaxes palette/SSIM identity, preserves regionIoU >= 0.75, and enforces WCAG 2.1 AA
vibecode-anything verify --target ./cand-dark-accessible.png --mode reskin --strict --pretty

# 4. Structural mode keeps layout geometry (regionIoU) while skipping raw pixel diffs and WCAG
vibecode-anything verify --target ./cand-dark-accessible.png --mode structural --strict

# 5. Functional mode skips visual image/video checks while keeping web_route & API checks strict
vibecode-anything verify --target http://127.0.0.1:4100 --mode functional --strict
```

| Mode | `image_perceptual` | `image_layout` | `web_route` Perceptual Tolerances | WCAG 2.1 Contrast Gate | Verified Offline Result (`examples/reskin-wcag-responsive/run.ts`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`exact`** (default) | Runs full `minSSIM` (`0.85`), `maxPixelDiffRatio` (`0.1`), `colorDelta` (`0.1`), `dHash` | Runs `minLayoutIoU` (`0.75`) + `minPaletteSimilarity` (`0.8`) | Preserved as configured | Only if `expected.wcagLevel` is set | `cand-dark-accessible.png` fails (`exit 1`, `ssim=0.225`, `diffRatio=1.00`) |
| **`reskin`** | Sets `minSSIM: 0`, `maxPixelDiffRatio: 1`, `minPaletteSimilarity: 0`; runs `auditWcagContrast` | Relaxes `minPaletteSimilarity: 0`; keeps `minLayoutIoU` (`0.75`) + typography bands | Stripped (`stripPerceptualTolerances`); enforces WCAG if audited | **Enforced** (`AA` default, or `expected.wcagLevel`) | `cand-dark-accessible.png` passes (`exit 0`, `theme="dark"`, `regionIoU=1.00`, `wcagAA=7.83:1`, `violationsCount=0`) |
| **`structural`** | **Skipped** (`"Skipped raw pixel/color check in structural verification mode"`) | Relaxes `minPaletteSimilarity: 0`; keeps `minLayoutIoU` (`0.75`) | Stripped (`stripPerceptualTolerances`) | Only if `expected.wcagLevel` is set | Verifies spatial wireframe geometry without color or contrast locks |
| **`functional`** | **Skipped** (`"Skipped in functional verification mode"`) | **Skipped** (`"Skipped in functional verification mode"`) | Stripped (`stripPerceptualTolerances`) | Off | Mixed `image` + `web` + `api` contract passes (`exit 0`, `visualSkipped=3`, `behavioralPassed=2/2`) |

---

## 2. Pure-Node WCAG 2.1 AA/AAA Contrast & Design Tokens (`src/core/visual-semantic.ts`)

`auditWcagContrast(img, options?)` requires zero external binaries (`0 runtime dependencies`) and works directly on decoded PNG pixel buffers (`RgbaImage`):

1. **Design Token Extraction (`extractDesignTokens`):** Samples border rings and interior color clusters to identify `background`, `surface`, `foreground`, `accent`, `muted`, `theme` (`"dark"` when `luminance < 0.35` else `"light"`), `foregroundContrast`, `accentContrast`, and top-6 `palette` entries.
2. **XY-Cut Region Segmentation:** Uses `extractLayoutRegions()` + recursive sub-region splitting (`splitSubRegions`) to isolate `text_band` and `ui_chrome` components, then samples each component's outer ring (`sampleOuterRingBg`) against its interior ink clusters (`computeContrastRatio`).
3. **WCAG 2.1 AA & AAA Thresholds:**
   - **`AA` (default in `--mode reskin`):** **`4.5:1`** normal text, **`3.0:1`** large text (`text_band` with `bbox.h >= 24` or `largeText: true`).
   - **`AAA`:** **`7.0:1`** normal text, **`4.5:1`** large text.
   - Configured per invariant via `expected.wcagLevel: "AA" | "AAA"` in `.vibecode/contract.json` (there is no `--wcag-level` CLI flag).
4. **Low-Contrast Trap (`examples/reskin-wcag-responsive/run.ts` Step 3):** Evaluating `cand-dark-bad-contrast.png` (`#334155` text on `#1e293b` background) under `--mode reskin --strict` exits `1` with `worstContrast=1.41:1` (`< 4.5:1`), `violations=2` (`diff.wcagViolations` populated), and `WCAG AA contrast ratio` failure lines.

---

## 3. Multi-Viewport Responsive Layout Audit (`src/core/responsive.ts`)

Attach `expected.responsiveViewports` to any `web_route` invariant to check breakpoints automatically during `verify`:

```json
{
  "id": "inv-web-responsive",
  "domain": "web",
  "type": "web_route",
  "severity": "hard",
  "input": { "path": "/responsive", "timeoutMs": 5000 },
  "expected": {
    "status": 200,
    "landmarks": [{ "tag": "main", "required": true }],
    "responsiveViewports": [
      { "name": "mobile", "width": 390, "height": 844 },
      { "name": "tablet", "width": 768, "height": 1024 },
      { "name": "desktop", "width": 1440, "height": 900 }
    ]
  }
}
```

- **`DEFAULT_RESPONSIVE_VIEWPORTS`:** `mobile` (`390x844`), `tablet` (`768x1024`), `desktop` (`1440x900`).
- **Two Execution Paths:** When optional `playwright` is available, `web_route` measures live computed DOM bounding boxes and `scrollWidth` at each viewport; when Playwright is absent, `extractResponsiveSnapshotFromHtml()` runs an `O(N)` ReDoS-free static HTML/CSS fallback.
- **All `6` `ResponsiveIssueKind` Codes:**
  1. `HORIZONTAL_OVERFLOW` (`error`) — `scrollWidth` or fixed CSS widths exceed viewport width (`overflowTolerancePx = 1`).
  2. `ELEMENT_OVERFLOW` (`error`) — visible element `x < -1` or `x + w > viewportWidth + 1`.
  3. `ELEMENT_OVERLAP` (`error` / `warn`) — X-axis sweep-and-prune intersection `ratio >= 0.15` (`minOverlapRatio = 0.15`), ignoring non-interactive container nesting (`>= 0.95`).
  4. `CLIPPED_OR_COLLAPSED` (`error`) — zero-area (`w <= 0 || h <= 0`) or off-canvas visible elements.
  5. `INTERACTIVE_TARGET_TOO_SMALL` (`warn`) — interactive controls (`a`, `button`, `input`, `select`, `textarea`) smaller than `24x24px` (`minTouchTargetPx = 24`) on viewports `<= 768px`.
  6. `MISSING_VIEWPORT_META` (`error`) — absent `<meta name="viewport">` on narrow viewports (`<= 768px`).
- **Verified Repro (`examples/reskin-wcag-responsive/run.ts` Step 4):** `/broken-mobile` (a `1200px` fixed `<div>` without viewport meta) exits `1` with `HORIZONTAL_OVERFLOW`, `MISSING_VIEWPORT_META`, and `failedViewports: ["mobile", "tablet"]` while `desktop` (`1440px`) passes; `/responsive` (`meta[name=viewport]`, fluid `.shell`, `48x44px` CTA) exits `0` with `viewportsChecked=3`, `failedViewports=[]`, `totalErrors=0`.

---

## 4. `3x3` Spatial Heatmap, BBox Shift Vectors & `diagnose --brief` (`src/diagnostics/`)

Instead of dumping base64 PNGs into an LLM context window, `vibecode-anything diagnose` translates visual and layout failures into compact text diagnostics:

```bash
# Run after a failed verify to classify root causes & compute 3x3 spatial diff grids
vibecode-anything diagnose --brief
vibecode-anything diagnose --strict --pretty
```

- **`3x3` Spatial Quadrant Heatmap (`computeSpatialQuadrantHeatmap`):** Divides compared frames into 9 quadrants (`top-left`, `top-center`, `top-right`, `middle-left`, `middle-center`, `middle-right`, `bottom-left`, `bottom-center`, `bottom-right`), reporting per-cell `diffRatio`, `meanColorDelta`, `hottestQuadrants` (top 3), and an `asciiGrid` (`[TL 0.0%] [TC 42.1%] ...`). Paths inside `~/.vibecode-vault/` or outside the workspace are rejected before disk access (`computeSpatialHeatmapFromFiles`).
- **Bounding-Box Shift Vectors (`computeBBoxShiftVectors`):** Emits `dx`, `dy`, `dw`, `dh`, `magnitudePx`, `iou`, and human-readable `direction` (`down +18px, narrower -12px`) sorted by shift magnitude.
- **Root-Cause Triage (`diagnose --brief`):** Maps every failing invariant into one of `13` `FailureCategory` values—including `COLOR_CONTRAST_FAIL` (`cand-dark-bad-contrast.png` -> `exit 1`) and `LAYOUT_SHIFT`—and compresses the repair plan into `repairBrief` (`<= 2400` chars).

---

## 5. TypeScript SDK Example (`tsc --strict` Verified)

All symbols below are exported directly from `"vibecode-anything"` (`src/index.ts`, `0 runtime dependencies`):

```ts
import {
  DEFAULT_RESPONSIVE_VIEWPORTS,
  auditResponsiveViewports,
  auditWcagContrast,
  computeSpatialQuadrantHeatmap,
  diagnoseReport,
  extractResponsiveSnapshotFromHtml,
  readContract,
  readLastReport,
  type RgbaImage,
} from "vibecode-anything";

function solidCard(w: number, h: number, bg: [number, number, number], fg: [number, number, number]): RgbaImage {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const isTextBand = x >= 24 && x < 180 && y >= 24 && y < 44;
      const [r, g, b] = isTextBand ? fg : bg;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

const refImg = solidCard(240, 160, [255, 255, 255], [17, 24, 39]);
const candImg = solidCard(240, 160, [15, 23, 42], [248, 250, 252]);

const wcag = auditWcagContrast(candImg, { level: "AA" });
const heatmap = computeSpatialQuadrantHeatmap(refImg, candImg);

const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main><button style="width:48px;height:44px">OK</button></main></body></html>';
const snapshots = DEFAULT_RESPONSIVE_VIEWPORTS.map((vp) => extractResponsiveSnapshotFromHtml(html, vp));
const responsive = auditResponsiveViewports(snapshots);

const lastReport = readLastReport(process.cwd());
if (lastReport !== null) {
  const contract = readContract(process.cwd());
  const diagnosis = await diagnoseReport(lastReport, { contract, cwd: process.cwd() });
  console.log(wcag.passed, wcag.worstContrastRatio, heatmap.hottestQuadrants, responsive.passed, diagnosis.repairBrief);
}
```

- **Footprint & Benchmark:** `31` CLI subcommands, `77` CLI flags, `10` stdio MCP tools, `8` core domains, `12` zero-dep exporters, `Node.js >= 20`, `0 runtime dependencies`, and **`128 / 128` (`100.0%`)** mutants caught vs **`0 / 128` (`0.0%`)** naive baseline (`node benchmarks/run.ts`).

See also: [Visual Reskin, WCAG & Responsive Launch Kit](../launches/visual-reskin-wcag-kit.md) · [vs. Chromatic, Percy, BackstopJS, axe-core & Playwright](../comparisons/vs-visual-regression-and-a11y.md) · [Visual Image & Video Parity Guide](visual-image-video-parity.md) · [Marketing & Distribution Index](../README.md).
