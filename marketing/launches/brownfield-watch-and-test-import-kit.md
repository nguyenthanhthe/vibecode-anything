# Launch & Playbook Kit: Brownfield Test Import, Fixtures, Smart Watch & Diagnostics (`v0.5.0`)

Adopt deterministic parity gates on an existing codebase in minutes—import Jest, Vitest, Supertest, Pytest, or `node:test` suites statically, seal vault holdouts, verify with stateful rollback and `watch --smart`, and triage flakes on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/test-import-and-fixtures/run.ts
node examples/impact-smart-watch-strength/run.ts
node examples/diagnose-and-flake/run.ts
node benchmarks/run.ts
```

![Brownfield Test Import, Fixtures, Smart Watch & Diagnostics](../../assets/test-import-watch-smart.svg)

---

## 1. Six-Step Brownfield Adoption Workflow (`origin/master` `v0.5.0`)

1. **Import existing tests statically without executing user code (`ingest --from-tests`):**
   ```bash
   vibecode-anything ingest --from-tests ./tests --name brownfield-orders --base-url http://127.0.0.1:4030 --pretty
   ```
   Parses `node-test`, `jest`, `vitest`, `supertest`, and `pytest` statically (`0` `eval`/`vm`/runner spawns), moves negative/boundary probes to external `~/.vibecode-vault/`, groups visible cases into `slices`, and scrubs secrets to `[REDACTED]`.
2. **Audit contract strength and secret hygiene before locking (`lint --strength --strict`):**
   ```bash
   vibecode-anything lint --strength --strict --pretty
   ```
   Scores contracts `0..100` (`A`–`F`), verifies `0` `SECRET_EXPOSED` findings, and flags `HTTP_STATUS_ONLY` or `ZERO_HOLDOUTS` weak checks.
3. **Run impact-selected verification with declarative fixture rollback (`verify --affected`):**
   ```bash
   vibecode-anything verify --affected --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --var ADMIN_KEY=dev-key --allow-fixture-commands --strict --pretty
   ```
   Walks the reverse-import graph (`1500` files max), skips unaffected invariants (`docsOnly` skips `100%` cleanly, `global_config` fails closed to full run), and restores `snapshotPaths` + `seedFiles` in `finally`.
4. **Keep smart selective watch running while iterating (`watch --smart`):**
   ```bash
   vibecode-anything watch --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --smart --watch-path ./src --debounce 200 --pretty
   ```
   Re-runs only impacted invariants + `previousFailedIds` (`300ms` default debounce), merges cached results in contract order, and emits `+newlyFixed` / `-newlyBroken` (`watch` requires `--target` or `--target-map`).
5. **Triage failures into a bounded repair brief (`diagnose --brief`):**
   ```bash
   vibecode-anything diagnose --brief --strict
   ```
   Maps `.vibecode/last-report.json` failures to `13` `FailureCategory` labels (`OFF_BY_ONE`, `MISSING_FLAG`, `SCHEMA_DRIFT`, etc.) inside a `<= 2400`-char Markdown brief with `[REDACTED_HOLDOUT]` isolation.
6. **Detect intermittent failures and timestamp/UUID drift (`flake`):**
   ```bash
   vibecode-anything flake --target "node ./dist/cli.mjs" --runs 3 --pretty
   ```
   Runs `2..10` uncached passes (`flake` requires `--target` or `--target-map`), separates `flaky_intermittent` from `nondeterministic_output`, and outputs `expected.normalize` hints (`timestamps`, `uuids_or_ids`, `paths_or_pids`, `line_or_array_order`, `latency_jitter`, `ansi_or_crlf`).

---

## 2. Copy-Ready Engineering Announcement & GitHub Actions Gate

> **Turn existing tests into tamper-resistant differential contracts (`vibecode-anything v0.5.0`)**
>
> Brownfield rewrites break when tests execute arbitrary setup side effects, leak fixture edits on crash, or re-run slow full suites for one-line module edits. `vibecode-anything v0.5.0` (`Node.js >= 20`, `0 runtime dependencies`, `31` CLI subcommands, `10` stdio MCP tools, `12` zero-dep exporters) brings brownfield teams online without rewriting suites by hand:
>
> - **`ingest --from-tests`** statically converts `node-test`, `jest`, `vitest`, `supertest`, and `pytest` suites (`0` execution) with `~/.vibecode-vault/` holdouts and `[REDACTED]` secret scrubbing.
> - **`ContractFixtures` + `--fs-diff`** enforce `finally` byte-exact rollback (`--no-fixtures` / `--allow-fixture-commands`) and `os.tmpdir()` CLI disk-effect diffing.
> - **`verify --affected` + `watch --target ... --smart`** cut redundant runs via transitive reverse-import selection while failing closed on global config edits.
> - **`diagnose --brief` + `flake --target ... --runs 3`** classify `13` root-cause categories and synthesize normalization rules.
>
> Verified on `origin/master` via `node benchmarks/run.ts`: **`128 / 128` (`100.0%`)** behavioral mutants caught vs **`0 / 128` (`0.0%`)** naive baseline.

```yaml
# .github/workflows/brownfield-parity.yml
name: Brownfield Parity & Flake Gate
on: [pull_request]
jobs:
  parity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npx vibecode-anything lint --strength --strict --pretty
      - uses: nguyenthanhthe/vibecode-anything@v0.4.0
        with:
          target: "node ./dist/cli.mjs"
          strict: "true"
          cache: "true"
          sarif: "./reports/parity.sarif"
          junit: "./reports/parity.xml"
      - run: npx vibecode-anything flake --target "node ./dist/cli.mjs" --runs 3 --pretty
```

See also: [Test Import, Fixtures & Smart Watch Guide](../guides/test-import-fixtures-and-smart-watch.md) · [vs. AI Eval Harnesses](../comparisons/vs-ai-eval-harnesses.md) · [GitHub Actions SARIF, JUnit & Badges Guide](../guides/github-actions-sarif-and-badges.md) · [Marketing & Distribution Index](../README.md).
