# Comparison: `vibecode-anything` vs. Chromatic, Percy, BackstopJS, `axe-core` & Playwright Screenshots

Reproduce `--mode exact` vs. `--mode reskin`, pure-Node WCAG 2.1 AA/AAA contrast audits, multi-viewport responsive checks (`390x844` / `768x1024` / `1440x900`), `3x3` spatial heatmap triage (`diagnose --brief`), and `128 / 128` mutant detection directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/reskin-wcag-responsive/run.ts
node examples/02-web-image-rebuild/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** injected mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![Visual Reskin, WCAG 2.1, Responsive & 3x3 Spatial Triage](../../assets/reskin-wcag-spatial-proof.svg)

---

## 1. Side-by-Side Comparison (`origin/master` `v0.5.0`)

| Engineering Axis | Chromatic & Percy | BackstopJS & Playwright `toHaveScreenshot()` | `axe-core` | `vibecode-anything` (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- | :--- | :--- |
| **Runtime & infrastructure** | Cloud SaaS visual review + Storybook / CI upload tokens | Local Chromium / Docker (BackstopJS) or Playwright browser binaries | Browser DOM runtime (`axe.run()` inside Playwright/Puppeteer/jsdom) | **`0 runtime dependencies`** (`Node.js >= 20`, `31` CLI subcommands, `10` stdio MCP tools, `12` exporters) |
| **Theme reskins (`light` -> `dark`)** | Flags entire re-themed screens as pixel diffs needing manual UI approval | Fails pixel threshold unless baselines are regenerated across every screen | Checks DOM contrast when rendered in browser, not layout IoU vs reference | **`--mode reskin`** skips palette/SSIM lock (`0.225`), keeps **`regionIoU` (`>= 0.75`)**, and gates **WCAG 2.1 AA/AAA** (`7.83:1` pass vs `1.41:1` fail) |
| **Zero-browser PNG & static HTML fallback** | Requires cloud capture / Storybook build | Requires headless Chromium for every screenshot | Requires live DOM (`document` / `getComputedStyle`) | **Pure-Node PNG codec** (`auditWcagContrast`, `computeSpatialQuadrantHeatmap`) + `O(N)` static HTML responsive audit; optional Playwright for live DOM |
| **Multi-viewport responsive audit** | Multiple Storybook/Percy widths in cloud SaaS | Configured per-scenario viewports (pixel diff only unless custom JS) | Does not detect horizontal overflow, element overlap, or touch-target size | **`DEFAULT_RESPONSIVE_VIEWPORTS`** (`390x844`, `768x1024`, `1440x900`) catching **`6` `ResponsiveIssueKind` codes** (`HORIZONTAL_OVERFLOW`, `ELEMENT_OVERFLOW`, `ELEMENT_OVERLAP`, `CLIPPED_OR_COLLAPSED`, `INTERACTIVE_TARGET_TOO_SMALL`, `MISSING_VIEWPORT_META`) |
| **Agent-ready failure triage** | Visual web diff UI for human reviewers | Raw PNG diff mask (requires human eye or sending base64 PNGs to an LLM) | Structured DOM rule violations JSON | **`3x3` spatial quadrant heatmap** (`top-left..bottom-right`), **`BBoxShiftVector`** (`dx`/`dy`), and **`diagnose --brief`** (`<= 2400` chars, `COLOR_CONTRAST_FAIL` / `LAYOUT_SHIFT`) |
| **Holdouts & multi-domain parity** | Visual UI snapshots only | Visual snapshots / E2E assertions only | DOM accessibility rules only | **`~/.vibecode-vault/` holdouts** + `8` domains (`cli`, `web`, `image`, `video`, `api`, `repo`, `test`, `android`), **`128 / 128`** vs **`0 / 128`** |

---

## 2. Four Concrete Gaps in Traditional Visual & A11y Tools

1. **Intentional Reskins Break Pixel-Lock Baselines:** Under Playwright `toHaveScreenshot()` or BackstopJS, re-theming a component library from light to dark (`examples/reskin-wcag-responsive/run.ts` Step 1: `ssim=0.225`, `diffRatio=1.00`) forces you either to turn off visual gates or to rubber-stamp hundreds of changed screenshots. `--mode reskin --strict` keeps `regionIoU` (`1.00`) and typography hierarchy locked while replacing pixel identity with pure-Node WCAG 2.1 AA/AAA contrast enforcement (`7.83:1` pass vs `1.41:1` fail).
2. **Raw Diff PNGs Waste Agent Context & Hide Root Cause:** Sending raw diff PNGs into a coding agent blows up token budgets and gives no directional coordinates. `diagnose --brief` computes a text-only `3x3` spatial heatmap (`computeSpatialQuadrantHeatmap`), bounding-box shift vectors (`computeBBoxShiftVectors`), and deterministic `FailureCategory` triage (`COLOR_CONTRAST_FAIL`, `LAYOUT_SHIFT`) in `<= 2400` characters.
3. **Pixel Diffs Miss Responsive Overflow Until Mobile Breaks:** A `1200px` fixed container passes `1440x900` desktop screenshots while breaking `390x844` mobile and `768x1024` tablet. `web_route` `responsiveViewports` checks all `3` breakpoints automatically and flags `HORIZONTAL_OVERFLOW` and `MISSING_VIEWPORT_META` before merge.
4. **Functional Mode Keeps Mixed Contracts Flowing During Early UI Work:** When a contract mixes `image`, `web_route`, and `api` invariants (`examples/reskin-wcag-responsive/run.ts` Step 5), `--mode functional --strict` cleanly skips visual image checks (`visualSkipped=3`) while still gating API and DOM behavior (`behavioralPassed=2/2`, `exit 0`).

---

## When vibecode-anything Does Not Fit (Prerequisites)

Do not replace Chromatic, Percy, BackstopJS, `axe-core`, or Playwright screenshots with `vibecode-anything` when:

1. **You need a full ARIA & DOM accessibility rule engine (`axe-core`):** `vibecode-anything` is **not** a complete WCAG 2.1 DOM/ARIA rule suite like `axe-core`. Its pure-Node `auditWcagContrast` + `responsive` modules verify pixel/region color contrast (`AA`/`AAA`), XY-cut layout geometry, horizontal/element overflow, overlap, collapsed elements, `<meta name="viewport">`, and `24x24px` touch targets—whereas `axe-core` evaluates ARIA attributes, landmark semantics, label associations, heading order, and screen-reader tree rules inside a live DOM. Use `axe-core` alongside Playwright for complete ARIA compliance.
2. **You rely on Storybook component matrices or cross-browser cloud rendering (Chromatic / Percy):** If your team requires cloud-hosted Safari/WebKit, Firefox, and Chrome visual diffs across hundreds of isolated Storybook stories with multi-reviewer PR approval threads, Chromatic or Percy is built specifically for that workflow.
3. **You want zero-setup multi-browser visual snapshot storage inside existing Playwright suites:** If you already run Playwright across Chromium/Firefox/WebKit and only want per-test `.png` snapshot comparisons (`toHaveScreenshot()`), Playwright's built-in matcher is simpler when you do not need `~/.vibecode-vault/` holdouts, `--mode reskin`, or multi-domain API/CLI parity.
4. **Runtime & optional adapter prerequisites:** `vibecode-anything` requires **`Node.js >= 20`** (`Node.js >= 20.0.0`) with **`0 runtime dependencies`** in `package.json`. Optional external adapters apply only when verifying those surfaces: **`Playwright`** / Chromium (for live URL screenshots, computed DOM bounding boxes, and live browser `axe-core`-style DOM checks beyond the pure-Node PNG and static HTML fallback), **`sharp`** (for JPEG/WebP/SVG decoding beyond the built-in PNG codec), **`ffmpeg`** (for video keyframe extraction), and **`adb`** (for `--domain android` device verification).

See also: [Guide: Visual Reskin, WCAG 2.1, Responsive & Spatial Triage](../guides/reskin-wcag-and-spatial-triage.md) · [Visual Reskin & WCAG Launch Kit](../launches/visual-reskin-wcag-kit.md) · [vs. Single-Domain Tools](vs-single-domain-tools.md) · [Marketing & Distribution Index](../README.md).
