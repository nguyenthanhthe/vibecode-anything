# GitHub Actions CI Parity Gate (`v0.6.0`)

Run `vibecode-anything` as an automated differential verification gate in GitHub Actions pull requests and pushes — either via the composite action (`action.yml`) or directly via `npx`.

`verify` emits compact single-line JSON on stdout (`results: []` on pass; failing results only on fail) and writes full details (with redacted holdouts) to `.vibecode/last-report.json`.

## Composite Action (`action.yml`)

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

      - name: Verify differential parity
        id: parity
        uses: nguyenthanhthe/vibecode-anything@v0.6.0
        with:
          target: "node ./dist/my-cli.js"
          concurrency: "4"
          check-lock: "true"
          strict: "true"

      - name: Upload last-report.json
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: vibecode-last-report
          path: ${{ steps.parity.outputs.last-report }}
```

### Inputs

| Input | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `target` | Yes | — | Candidate CLI command, URL, directory, or file to verify. |
| `cwd` | No | `"."` | Workspace directory containing `.vibecode/contract.json`. |
| `mode` | No | `""` | Optional verification mode (`exact`, `structural`, `functional`, `reskin`). |
| `concurrency` | No | `""` | Optional parallel invariant concurrency (`1-8`). |
| `strict` | No | `"false"` | Fail on soft perceptual parity regressions (`--strict`). |
| `slice` | No | `""` | Optional vertical slice ID filter (`--slice`). |
| `cache` | No | `"false"` | Enable SHA-256 local replay cache (`--cache`). |
| `check-lock` | No | `"false"` | Run `lock --check` before `verify` to detect contract tampering. |
| `post-summary` | No | `"true"` | Append compact parity summary table to `$GITHUB_STEP_SUMMARY`. |
| `node-version` | No | `"22"` | Node.js version passed to `actions/setup-node@v4`. |

### Outputs

| Output | Description |
| :--- | :--- |
| `gate` | Parity gate status (`pass`, `pass_with_warnings`, `fail`, `incomplete`). |
| `hard-parity` | Hard behavioral parity score (`0..1`). |
| `soft-parity` | Soft perceptual parity score (`0..1`). |
| `anti-cheat` | Anti-cheat verdict (`clean` or `suspected`). |
| `last-report` | Resolved path to `.vibecode/last-report.json`. |
| `exit-code` | Exit code returned by the gate (`0`, `1`, or `2`). |

## Direct CLI Usage (`npx`)

```yaml
      - uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Check refactor lock & verify parity
        run: |
          npx -y vibecode-anything@0.6.0 lock --check
          npx -y vibecode-anything@0.6.0 verify --target "node ./dist/my-cli.js" --concurrency 4 --strict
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

Mount external vault holdouts via `VIBECODE_VAULT_DIR` (outside the workspace checkout). Both passing and failing holdout results emit `metrics: { redacted: true }` and opaque IDs unless `--reveal-holdouts` is explicitly passed on the CLI. All composite action inputs are routed through `env:` variables to avoid shell injection.
