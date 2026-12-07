# GitHub Actions CI Parity Gate (`v0.6.0`)

Run `vibecode-anything` as an automated differential verification gate in GitHub Actions pull requests and pushes.

> [!NOTE]
> Starting in `v0.6.0`, the agent-first slimdown removed legacy HTML report generation, SVG badges, PR markdown/SARIF/JUnit exporters, and the `report` / `diff` CLI subcommands. `verify` emits compact single-line JSON on stdout (`results: []` on pass; failing results only on fail) and writes full details (with redacted holdouts) to `.vibecode/last-report.json`.

## Quick Start

Commit `.vibecode/contract.json` (and optionally `.vibecode/lock.json` created via `vibecode-anything lock`) to your repository, then run the gate directly with `npx` or a pinned install:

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
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Check refactor lock integrity (optional)
        run: npx -y vibecode-anything@0.6.0 lock --check

      - name: Verify differential parity
        run: npx -y vibecode-anything@0.6.0 verify --target "node ./dist/my-cli.js" --concurrency 4 --strict

      - name: Upload last-report.json
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: vibecode-last-report
          path: .vibecode/last-report.json
```

## Live A/B Comparison Without Persisted Contracts

```yaml
      - name: Compare target against baseline
        run: |
          npx -y vibecode-anything@0.6.0 compare \
            --domain api \
            --ref "http://127.0.0.1:3000" \
            --target "http://127.0.0.1:4000" \
            --concurrency 4
```

## Exit Codes

| Exit Code | Meaning |
| :---: | :--- |
| `0` | Gate passed (`pass` or `pass_with_warnings` when `--strict` is off; `antiCheat: clean`). |
| `1` | Hard parity failure, `antiCheat` trigger (`STUB_CONSTANT_OUTPUT` / `HOLDOUT_OVERFIT_SUSPECTED`), contract tamper (`lock --check`), or `--strict` soft failure. |
| `2` | Incomplete gate (skipped hard invariant / missing browser driver), invalid flags, or missing contract/target. |

## Holdout Isolation in CI

Mount external vault holdouts via `VIBECODE_VAULT_DIR` (outside the workspace checkout). Both passing and failing holdout results emit `metrics: { redacted: true }` and opaque IDs unless `--reveal-holdouts` is explicitly passed on the CLI.
