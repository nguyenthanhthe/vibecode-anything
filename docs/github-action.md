# GitHub Action Guide (`action.yml`)

Run `vibecode-anything` as an automated differential parity gate in GitHub Actions pull requests and pushes. The composite action executes `vibecode-anything verify`, generates a self-contained visual proof report (`.vibecode/report.html`), writes an optional flat-square parity SVG badge and PR Markdown summary, appends the summary to `$GITHUB_STEP_SUMMARY`, and enforces the parity gate exit code.

---

## Quick Start

Commit your `.vibecode/contract.json` (generated via `vibecode-anything ingest --source <reference>`) to your repository, then add the composite action to a workflow:

```yaml
name: Parity Gate

on:
  pull_request:
  push:
    branches: [main]

jobs:
  parity:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Verify differential parity
        id: parity
        uses: nguyenthanhthe/vibecode-anything@master
        with:
          target: "node ./dist/my-cli.js"
          badge: ".vibecode/parity.svg"
          markdown: ".vibecode/pr-summary.md"

      - name: Upload HTML proof & badge
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: vibecode-proof
          path: |
            ${{ steps.parity.outputs.report-html }}
            ${{ steps.parity.outputs.badge-path }}
            ${{ steps.parity.outputs.markdown-path }}
```

### How the Composite Action Works

1. **Setup Node.js** — Runs `actions/setup-node@v4` with `inputs.node-version` (default `22`).
2. **Build CLI (if needed)** — If `${{ github.action_path }}/dist/cli.js` is not prebuilt, installs dev dependencies and compiles `dist/cli.js` inside the action directory (`vibecode-anything` has zero runtime dependencies).
3. **Verify Parity (`steps.verify`)** — Runs `node "${ACTION_PATH}/dist/cli.js" verify --target <target> --pretty` with optional `--strict`, `--slice`, and `--cache` flags, records `.vibecode/last-report.json` and `.vibecode/report.html`, and captures `gate`, `hard-parity`, `soft-parity`, `report-html`, and `exit-code` in `$GITHUB_OUTPUT`.
4. **Report & Enforce Gate (`steps.report`)** — Runs `report --no-report` with `--badge`, `--markdown`, `--sarif`, and/or `--junit` when requested (preserving `.vibecode/report.html` untouched), optionally runs `diff --baseline <path>` (plus `--strict` when `strict: "true"`) to detect parity regressions against a saved baseline `ParityReport` JSON, writes `regressed` (`true`, `false`, or empty) to `$GITHUB_OUTPUT`, appends the PR Markdown summary and redacted regression comparison table to `$GITHUB_STEP_SUMMARY` when `post-summary` is `"true"`, and fails the step if `verify` failed or a regression was detected.

> **Security note:** All action inputs are passed via `env:` variables rather than interpolated directly into `run:` scripts to prevent shell injection. Holdout expected outputs, probe arguments, auth headers, and vault paths are redacted from CLI logs, `.vibecode/report.html`, SVG badges, and PR Markdown summaries.

---

## Inputs Reference

| Input | Required | Default | Description |
| --- | :---: | --- | --- |
| `target` | **Yes** | — | Candidate CLI command, URL, directory, or file to verify. |
| `cwd` | No | `"."` | Workspace directory containing `.vibecode/contract.json`. |
| `strict` | No | `"false"` | Fail on soft perceptual parity regressions (`--strict`). |
| `slice` | No | `""` | Optional vertical slice ID filter (`--slice`). |
| `cache` | No | `"false"` | Enable SHA-256 local replay cache (`--cache`). |
| `badge` | No | `""` | Optional output path for parity SVG badge (`--badge`). |
| `markdown` | No | `".vibecode/pr-summary.md"` | Output path for PR Markdown summary (`--markdown`). Set to `""` to skip generating Markdown. |
| `sarif` | No | `""` | Optional output path for SARIF 2.1.0 JSON report (`--sarif`, GitHub Code Scanning compatible). |
| `junit` | No | `""` | Optional output path for JUnit XML test report (`--junit`, GitLab CI / Jenkins / Azure DevOps compatible). |
| `baseline` | No | `""` | Optional path to a baseline `ParityReport` JSON for regression gating (`diff --baseline`). Skipped cleanly if empty or file does not exist yet. |
| `post-summary` | No | `"true"` | Append the generated Markdown summary (and regression comparison when `baseline` is active) to `$GITHUB_STEP_SUMMARY`. |
| `node-version` | No | `"22"` | Node.js version passed to `actions/setup-node@v4`. |

---

## Outputs Reference

| Output | Description |
| --- | --- |
| `gate` | Parity gate status: `pass`, `pass_with_warnings`, `fail`, or `incomplete`. |
| `hard-parity` | Hard behavioral parity score (`0..1`), or empty string if no report was written. |
| `soft-parity` | Soft perceptual parity score (`0..1`), or empty string if no report was written. |
| `report-html` | Resolved path to generated `.vibecode/report.html` (empty string if not created). |
| `badge-path` | Resolved path to generated parity SVG badge, if `badge` was requested and written. |
| `markdown-path` | Resolved path to generated PR Markdown summary, if `markdown` was requested and written. |
| `sarif-path` | Resolved path to generated SARIF 2.1.0 report, if `sarif` was requested and written. |
| `junit-path` | Resolved path to generated JUnit XML report, if `junit` was requested and written. |
| `regressed` | Whether a parity regression was detected against `baseline` (`"true"`, `"false"`, or `""` when no baseline report was compared). |
| `exit-code` | Exit code returned by `vibecode-anything verify` (`0` = pass / pass with warnings, `1` = gate failed, `2` = missing contract / target / adapter / incomplete). |

---

## PR Markdown Summary (`$GITHUB_STEP_SUMMARY`) & Parity SVG Badge Recipes

### 1. Automatic Job Summary (Built-In)

By default, `markdown` is `.vibecode/pr-summary.md` and `post-summary` is `"true"`. Every workflow run automatically renders a structured parity table—including Hard Parity, Soft Perceptual score, Composite Score, Anti-Cheat status, Slices Progress, visible failure repro commands, and redacted holdout failure counts—directly inside the GitHub Actions Job Summary tab.

### 2. Post or Update a Sticky Pull Request Comment

Use `steps.parity.outputs.markdown-path` with `actions/github-script@v7` and `if: always()` so reviewers see parity diffs even when the gate fails:

```yaml
permissions:
  contents: read
  pull-requests: write

jobs:
  parity-comment:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Run Parity Gate
        id: parity
        uses: nguyenthanhthe/vibecode-anything@master
        with:
          target: "node ./dist/app.js"
          badge: ".vibecode/parity.svg"
          markdown: ".vibecode/pr-summary.md"

      - name: Post PR Parity Comment
        if: always() && github.event_name == 'pull_request' && steps.parity.outputs.markdown-path != ''
        uses: actions/github-script@v7
        with:
          script: |
            const fs = require("node:fs");
            const marker = "<!-- vibecode-parity-comment -->";
            const summary = fs.readFileSync(process.env.MD_PATH, "utf8");
            const body = `${marker}\n${summary}`;
            const { owner, repo } = context.repo;
            const issue_number = context.issue.number;
            const comments = await github.rest.issues.listComments({ owner, repo, issue_number });
            const existing = comments.data.find((c) => c.body && c.body.includes(marker));
            if (existing) {
              await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
            } else {
              await github.rest.issues.createComment({ owner, repo, issue_number, body });
            }
        env:
          MD_PATH: ${{ steps.parity.outputs.markdown-path }}
```

### 3. Persist the Flat-Square Parity SVG Badge

Set `badge: "assets/parity-badge.svg"` to emit a zero-dependency flat-square SVG badge (`100% PASS` in `#16a34a`, `WARN` in `#d97706`, `FAIL` in `#dc2626`, or `INCOMPLETE` in `#64748b`). Upload it as a workflow artifact or publish it to a dedicated badge branch/GitHub Pages artifact from your default branch workflow.

You can also regenerate the badge and Markdown summary locally from the last verification run:

```bash
vibecode-anything report --badge .vibecode/parity.svg --markdown .vibecode/pr-summary.md --sarif .vibecode/parity.sarif --junit .vibecode/junit.xml
```

Upload `.vibecode/parity.sarif` directly to `github/codeql-action/upload-sarif@v3` or publish `.vibecode/junit.xml` in CI test tabs.

---

## Baseline Regression Gating on Pull Requests

Pass `baseline` pointing to a previously saved `ParityReport` JSON (for example, a committed `.vibecode/baseline-report.json` or a report restored from your default branch via `actions/cache@v4` or artifacts) to block pull requests that regress parity — even if `verify` alone passes with warnings:

```yaml
name: PR Baseline Regression Gate

on:
  pull_request:
  push:
    branches: [main]

jobs:
  parity-regression:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Restore main branch baseline report
        uses: actions/cache@v4
        with:
          path: .vibecode/baseline-report.json
          key: vibecode-baseline-${{ github.ref_name }}-${{ github.sha }}
          restore-keys: |
            vibecode-baseline-main-

      - name: Verify parity & check regressions
        id: parity
        uses: nguyenthanhthe/vibecode-anything@master
        with:
          target: "node ./dist/app.js"
          baseline: ".vibecode/baseline-report.json"
          strict: "false"
          post-summary: "true"

      - name: Refresh baseline on main
        if: github.ref == 'refs/heads/main' && steps.parity.outputs.gate == 'pass'
        run: cp .vibecode/last-report.json .vibecode/baseline-report.json
```

- When `baseline` is empty or the file does not exist yet (such as on the first run), regression comparison is skipped and `steps.parity.outputs.regressed` is `""`.
- When the baseline file exists, the action runs `vibecode-anything diff --baseline <path>` (adding `--strict` when `strict: "true"`), sets `steps.parity.outputs.regressed` to `"true"` or `"false"`, appends a redacted regression comparison table (`Newly Broken`, `Newly Fixed`, `Still Failing`, score deltas) to `$GITHUB_STEP_SUMMARY`, and fails with exit code `1` if a regression is detected.

---

## Running Under `--strict`, `--cache`, and `--slice`

Combine strict perceptual gating, SHA-256 replay caching, and vertical slice isolation for fast, deterministic PR checks:

```yaml
jobs:
  verify-slices:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        slice: ["cli-core", "api-routes", "visual-layout"]
    steps:
      - uses: actions/checkout@v4

      - name: Restore SHA-256 replay cache
        uses: actions/cache@v4
        with:
          path: .vibecode/cache
          key: vibecode-cache-${{ runner.os }}-${{ matrix.slice }}-${{ hashFiles('.vibecode/contract.json') }}
          restore-keys: |
            vibecode-cache-${{ runner.os }}-${{ matrix.slice }}-

      - name: Verify slice (${{ matrix.slice }})
        id: parity
        uses: nguyenthanhthe/vibecode-anything@master
        with:
          target: "node ./dist/app.js"
          strict: "true"
          cache: "true"
          slice: ${{ matrix.slice }}
          badge: ".vibecode/badge-${{ matrix.slice }}.svg"
          markdown: ".vibecode/summary-${{ matrix.slice }}.md"
```

- **`strict: "true"`** passes `--strict` to `vibecode-anything verify`, upgrading soft perceptual regressions (SSIM, pixel diff, layout IoU) from `pass_with_warnings` (exit `0`) to `fail` (exit `1`).
- **`cache: "true"`** passes `--cache` to `vibecode-anything verify`, enabling content-addressed SHA-256 replay caching under `.vibecode/cache/`.
- **`slice: "<id>"`** passes `--slice <id>` to `vibecode-anything verify`, verifying only invariants assigned to that vertical slice (comma-separated slice IDs are also accepted).

---

## Matrix Support (Node 20 / 22 / 24 · Ubuntu & Windows)

This repository's own CI pipeline (`.github/workflows/ci.yml`) continuously validates `vibecode-anything` across Node.js versions and operating systems:

| CI Job | Runner OS | Node.js | What Is Verified |
| --- | --- | :---: | --- |
| `verify` | `ubuntu-latest` | `22` | Zero runtime deps, `typecheck`, `typecheck:all`, `build`, `npm test`, `npm run bench`, `npm pack --dry-run` |
| `verify` | `ubuntu-latest` | `24` | Full suite + native TypeScript execution parity |
| `verify` | `windows-latest` | `22` | Full Windows path, shell, and cmd-shim verification |
| `node20-runtime` | `ubuntu-latest` | `20` | Zero runtime deps, `typecheck`, `build`, compiled `dist/cli.js` end-to-end smoke (`--help`, `doctor`, `ingest`, `verify`, `report`), `npm pack --dry-run` |

### Using the Action Across OS & Node Matrices

`action.yml` uses `shell: bash` (available out-of-the-box on `ubuntu-latest`, `macos-latest`, and `windows-latest` via Git Bash) and supports `node-version: "20"`, `"22"` (default), or `"24"`:

```yaml
strategy:
  fail-fast: false
  matrix:
    include:
      - os: ubuntu-latest
        node: "20"
      - os: ubuntu-latest
        node: "22"
      - os: ubuntu-latest
        node: "24"
      - os: windows-latest
        node: "22"

runs-on: ${{ matrix.os }}
steps:
  - uses: actions/checkout@v4
  - uses: nguyenthanhthe/vibecode-anything@master
    with:
      target: "node ./dist/app.js"
      node-version: ${{ matrix.node }}
```

> **Node 20 note:** Node 20 runs the compiled JavaScript CLI (`dist/cli.js`) and ESM SDK (`dist/index.js`). If your `--target` itself executes raw `.ts` files directly without a build step, use `node-version: "22"` or `"24"`.

---

## Troubleshooting

### Exit code `2` with empty `hard-parity` / `soft-parity`
- **Cause:** `.vibecode/contract.json` was not found in `cwd`, the contract is invalid, `--target` is missing, or required adapters are unavailable (`incomplete` gate).
- **Fix:** Ensure `.vibecode/contract.json` is committed in the directory specified by `cwd` (or run `vibecode-anything ingest --source <ref>` in a prior step). Run `vibecode-anything doctor` in a diagnostic step to inspect Node and optional adapter availability.

### Action passes locally but fails on `--strict` in CI
- **Cause:** Font rendering or anti-aliasing differs slightly between local macOS/Windows and Linux CI runners for visual/web soft invariants.
- **Fix:** Inspect the uploaded `.vibecode/report.html` (Before/After split and Pixel-Diff heatmap) using `if: always()` on `actions/upload-artifact@v4`, or keep `strict: "false"` (default) if soft perceptual checks should warn rather than block merges.

### Holdouts are not evaluated in CI
- **Cause:** Holdout invariants are intentionally stored outside the git repository in `~/.vibecode-vault/<workspace-hash>/holdouts.json` so coding agents cannot read or overfit them.
- **Fix:** Standard PR runs verify all visible invariants in `.vibecode/contract.json`. To include private holdouts in a trusted CI environment, supply them in a private directory and set `VIBECODE_VAULT_DIR` in the job's `env:`.

### `target` command cannot find files in a monorepo subdirectory
- **Cause:** Relative paths inside `target` are resolved from `cwd`.
- **Fix:** Set `cwd: "packages/my-app"` (where `.vibecode/contract.json` lives) and express `target` relative to that directory, e.g. `target: "node ./dist/cli.js"`.

### Optional adapters (`playwright`, `ffmpeg`, `sharp`) in CI
- `vibecode-anything` ships with **zero runtime dependencies** and offline fallbacks (native HTTP fetch for `web_route` landmarks, pure-Node PNG decoding/encoding, ordered PNG keyframe directories for video).
- If your contract requires full Chromium browser flows (`web_flow` / screenshots) or video decoding, install them before calling the action (for example, `npm install -D playwright && npx playwright install chromium`, or `sudo apt-get install -y ffmpeg`) and verify with `vibecode-anything doctor --strict`.
