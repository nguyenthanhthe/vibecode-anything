# Guide: GitHub Actions SARIF, JUnit, Parity Badges & Cache Restore (`v0.5.0`)

Verify differential parity locally or in CI, emit all five zero-dependency proof artifacts, and upload SARIF 2.1.0 + PR summaries against `origin/master` (`v0.5.0`, `0` runtime dependencies):

```bash
vibecode-anything verify --target "node ./dist/server.js" --strict --cache
vibecode-anything report --out .vibecode/report.html --sarif .vibecode/report.sarif --junit .vibecode/junit.xml --badge .vibecode/parity-badge.svg --markdown .vibecode/pr-summary.md
```

![Report and CI artifacts anatomy](../../assets/report-artifacts-anatomy.svg)

---

## 1. Complete GitHub Actions PR Workflow (`action.yml` + SARIF + Cache)

Pin [`action.yml`](../../action.yml) to `nguyenthanhthe/vibecode-anything@v0.4.0` while running `v0.5.0` verification, restoring `.vibecode/cache` across CI runs (`2.20x` warm `--cache` replay `14,729 ms -> 6,706 ms` while keeping external `~/.vibecode-vault/` holdouts live), uploading `.vibecode/report.sarif` to GitHub Code Scanning, and attaching the zero-CDN `.vibecode/report.html` + JUnit XML + parity badge:

```yaml
name: Differential Parity Gate
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  security-events: write

jobs:
  parity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"

      - run: npm ci && npm run build

      - name: Restore visible verification cache
        uses: actions/cache@v4
        with:
          path: .vibecode/cache
          key: vibecode-cache-${{ runner.os }}-${{ hashFiles('.vibecode/lock.json', 'package-lock.json') }}
          restore-keys: |
            vibecode-cache-${{ runner.os }}-

      - name: Run vibecode-anything parity gate
        uses: nguyenthanhthe/vibecode-anything@v0.4.0
        with:
          target: "node ./dist/server.js"
          strict: "true"
          cache: "true"
          badge: ".vibecode/parity-badge.svg"
          markdown: ".vibecode/pr-summary.md"
          sarif: ".vibecode/report.sarif"
          junit: ".vibecode/junit.xml"
          baseline: ".vibecode/baseline-report.json"
          post-summary: "true"

      - name: Upload SARIF 2.1.0 to GitHub Code Scanning
        if: always() && hashFiles('.vibecode/report.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: .vibecode/report.sarif

      - name: Archive offline HTML report, badge, and JUnit XML
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: vibecode-parity-artifacts
          path: |
            .vibecode/report.html
            .vibecode/parity-badge.svg
            .vibecode/junit.xml
            .vibecode/pr-summary.md
```

---

## 2. How Each Artifact Works (Secrets & Vault Holdouts Scrubbed)

`vibecode-anything report` reads `.vibecode/last-report.json` and `.vibecode/contract.json` without re-running the candidate build (`src/core/badge.ts` and `src/core/ci-formats.ts`), running `sanitizeReportForDisplay()` so secrets and `~/.vibecode-vault/` holdouts stay redacted (`[REDACTED_VAULT_PATH]`):

| Flag | Output File | CI Consumer |
| :--- | :--- | :--- |
| `--out <path>` | `.vibecode/report.html` | Zero-CDN offline visual proof report with Before/After PNG split slider and trend charts |
| `--sarif <path>` | `.vibecode/report.sarif` | SARIF 2.1.0 (`https://json.schemastore.org/sarif-2.1.0.json`) for GitHub Code Scanning / `upload-sarif@v3` |
| `--junit <path>` | `.vibecode/junit.xml` | JUnit XML `<testsuites>` for GitLab CI, Jenkins, Buildkite, and Azure DevOps |
| `--badge <path>` | `.vibecode/parity-badge.svg` | Flat-square parity status SVG badge (`PASS`, `WARN`, `FAIL`, `INCOMPLETE`) |
| `--markdown <path>` | `.vibecode/pr-summary.md` | PR summary table appended automatically to `$GITHUB_STEP_SUMMARY` |

Pass `--no-report` when you only want CI artifacts (`vibecode-anything report --no-report --sarif .vibecode/report.sarif --junit .vibecode/junit.xml`).

---

## 3. Baseline Regression Diffs & Failure Triage in CI

Before opening or merging a PR, verify baseline parity, inspect compact failure diagnostics, and check nondeterministic outputs without re-guessing assertions:

```bash
# Compare current .vibecode/last-report.json against a pinned main-branch baseline
vibecode-anything diff --baseline .vibecode/baseline-report.json --strict --pretty

# Emit a compact token-budgeted repair brief + 3x3 pixel-diff heatmap
vibecode-anything diagnose --brief --pretty

# Re-run multi-pass checks (cache bypassed) to detect timestamp/UUID/latency jitter
vibecode-anything flake --target "node ./dist/server.js" --runs 3 --strict
```

See the [CI Parity Gates & Exporters Playbook](./ci-parity-and-exporters-playbook.md) for all `12` zero-dependency exporters (`export-ci`, `export-tests`, `export-openapi`, `export-har`, etc.), or return to the [Marketing & Distribution Index](../README.md).
