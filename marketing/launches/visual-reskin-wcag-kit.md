# Launch & Playbook Kit: Visual Reskin (`--mode reskin`), WCAG 2.1 Contrast, Responsive Breakpoints & `3x3` Spatial Triage (`v0.5.0`)

Ship dark-mode reskins, WCAG 2.1 AA/AAA contrast gates, multi-viewport responsive breakpoint checks (`390x844` / `768x1024` / `1440x900`), and text-only `3x3` spatial triage (`diagnose --brief`) without breaking pixel locks or uploading raw PNGs to an LLM (`origin/master` `v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/reskin-wcag-responsive/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![Visual Reskin, WCAG 2.1, Responsive & 3x3 Spatial Triage](../../assets/reskin-wcag-spatial-proof.svg)

---

## 1. Five-Step Visual Reskin, WCAG & Responsive Workflow (`origin/master` `v0.5.0`)

1. **Ingest a light-mode reference UI and observe `--mode exact` fail on a dark reskin (`ingest` + `verify --mode exact`):**
   ```bash
   vibecode-anything ingest --domain image --source ./ref-light.png --name ui-card --force
   vibecode-anything verify --target ./cand-dark-accessible.png --mode exact --strict
   ```
   `examples/reskin-wcag-responsive/run.ts` Step 1 proves `cand-dark-accessible.png` exits `1` under `--mode exact --strict` (`ssim=0.225`, `diffRatio=1.00`) because raw pixel identity treats every dark-mode pixel as a regression.
2. **Switch to `--mode reskin --strict` to verify layout IoU + WCAG 2.1 AA contrast (`verify --mode reskin`):**
   ```bash
   vibecode-anything verify --target ./cand-dark-accessible.png --mode reskin --strict --pretty
   ```
   Step 2 exits `0` (`gate=pass`): `minSSIM` and `minPaletteSimilarity` are relaxed, `extractDesignTokens()` detects `theme="dark"`, `regionIoU=1.00` (`>= 0.75`), and `auditWcagContrast()` verifies `wcagAA=7.83:1` (`>= 4.5:1`, `violationsCount=0`) in pure Node.js.
3. **Catch low-contrast reskins and triage with `3x3` spatial heatmaps (`diagnose --brief`):**
   ```bash
   vibecode-anything verify --target ./cand-dark-bad-contrast.png --mode reskin --strict
   vibecode-anything diagnose --brief
   ```
   Step 3 verifies `cand-dark-bad-contrast.png` (`#334155` text on `#1e293b` surface): `verify` exits `1` with `worstContrast=1.41:1` (`< 4.5:1`) and `2` `diff.wcagViolations`, while `diagnose --brief` exits `1` and classifies every item as `COLOR_CONTRAST_FAIL` inside a `<= 2400`-character repair brief (plus `3x3` `TL..BR` spatial quadrant diffs and `BBoxShiftVector` hints for layout shifts).
4. **Gate `mobile` (`390x844`), `tablet` (`768x1024`), and `desktop` (`1440x900`) viewports (`web_route` `responsiveViewports`):**
   ```bash
   vibecode-anything verify --target http://127.0.0.1:4100 --invariant inv-web-broken-mobile --strict
   vibecode-anything verify --target http://127.0.0.1:4100 --invariant inv-web-responsive --strict
   ```
   Step 4 catches `HORIZONTAL_OVERFLOW` and `MISSING_VIEWPORT_META` on `/broken-mobile` (`failedViewports: ["mobile", "tablet"]`, `desktop` `1440px` passes -> `exit 1`) and passes `/responsive` (`viewportsChecked=3`, `failedViewports=[]`, `totalErrors=0` -> `exit 0`) across all `6` `ResponsiveIssueKind` detectors (`HORIZONTAL_OVERFLOW`, `ELEMENT_OVERFLOW`, `ELEMENT_OVERLAP`, `CLIPPED_OR_COLLAPSED`, `INTERACTIVE_TARGET_TOO_SMALL`, `MISSING_VIEWPORT_META`).
5. **Run behavioral checks on mixed visual + API contracts during layout iterations (`--mode functional`):**
   ```bash
   vibecode-anything verify --target http://127.0.0.1:4100 --mode functional --strict
   ```
   Step 5 cleanly skips visual image invariants (`visualSkipped=3`, `status="skipped"`, `reason="Skipped in functional verification mode"`) while passing `web_route` + `http` checks (`behavioralPassed=2/2`, `exit 0`).

---

## 2. Copy-Ready Engineering Announcement & GitHub Actions Gate

> **Ship dark-mode reskins without turning off visual tests (`vibecode-anything v0.5.0`)**
>
> Standard screenshot tests fail every pixel on a light-to-dark reskin (`ssim=0.225`, `diffRatio=1.00`), so teams disable visual checks—and silently ship `1.41:1` low-contrast text or `390x844` mobile overflow. `vibecode-anything v0.5.0` (`Node.js >= 20`, `0 runtime dependencies`, `31` CLI subcommands, `10` stdio MCP tools, `12` exporters) replaces brittle pixel locks with semantic visual verification:
>
> - **`--mode reskin --strict`**: relaxes palette/SSIM identity while preserving `regionIoU` (`1.00 >= 0.75`) and enforcing pure-Node WCAG 2.1 AA/AAA contrast (`7.83:1` pass vs `1.41:1` fail).
> - **`responsiveViewports`**: checks `mobile` (`390x844`), `tablet` (`768x1024`), and `desktop` (`1440x900`) for `HORIZONTAL_OVERFLOW`, `ELEMENT_OVERFLOW`, `ELEMENT_OVERLAP`, `CLIPPED_OR_COLLAPSED`, `INTERACTIVE_TARGET_TOO_SMALL`, and `MISSING_VIEWPORT_META`.
> - **`diagnose --brief`**: computes a text-only `3x3` spatial heatmap + `BBoxShiftVector` deltas and classifies `COLOR_CONTRAST_FAIL` / `LAYOUT_SHIFT` in `<= 2400` chars.
> - **`--mode functional --strict`**: skips visual invariants (`visualSkipped=3`) while still enforcing behavioral HTTP/DOM parity (`behavioralPassed=2/2`).
>
> Verified on `origin/master` via `node benchmarks/run.ts`: **`128 / 128` (`100.0%`)** mutants caught vs **`0 / 128` (`0.0%`)** naive baseline.

```yaml
# .github/workflows/reskin-wcag-responsive-parity.yml
name: Reskin, WCAG & Responsive Parity Gate
on: [pull_request]
jobs:
  visual-parity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npx vibecode-anything verify --target ./dist-screenshots/ui-card.png --mode reskin --strict --pretty
      - uses: nguyenthanhthe/vibecode-anything@v0.4.0
        with:
          target: "http://127.0.0.1:4100"
          strict: "true"
          cache: "true"
          sarif: "./reports/parity.sarif"
          junit: "./reports/parity.xml"
      - if: failure()
        run: npx vibecode-anything diagnose --brief
```

See also: [Guide: Visual Reskin, WCAG 2.1, Responsive & Spatial Triage](../guides/reskin-wcag-and-spatial-triage.md) · [vs. Chromatic, Percy, BackstopJS, axe-core & Playwright](../comparisons/vs-visual-regression-and-a11y.md) · [Visual Image & Video Parity Guide](../guides/visual-image-video-parity.md) · [Marketing & Distribution Index](../README.md).
