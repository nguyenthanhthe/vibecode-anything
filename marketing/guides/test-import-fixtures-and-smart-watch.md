# Guide: Static `--from-tests` Import, Declarative Fixtures, `--fs-diff`, Smart Watch & `diagnose` / `flake` (`v0.5.0`)

Reproduce static brownfield test-suite importing, guaranteed fixture rollback, sandboxed `--fs-diff`, transitive `verify --affected` / `watch --smart`, and `diagnose --brief` / `flake` directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/test-import-and-fixtures/run.ts
node examples/impact-smart-watch-strength/run.ts
node examples/diagnose-and-flake/run.ts
```

![Brownfield Test Import, Fixtures, Smart Watch & Diagnostics](../../assets/test-import-watch-smart.svg)

---

## 1. Static Brownfield Test-Suite Importer (`ingest --from-tests`)

`vibecode-anything ingest --from-tests <path>` parses existing test files with a pure `O(N)` static tokenizer/parser—it never invokes `eval`, `vm`, `import()`, or child test runners against user code:

```bash
# Import an existing Supertest, Jest, Vitest, node:test, or Pytest suite into a contract
vibecode-anything ingest --from-tests ./tests --name brownfield-orders --base-url http://127.0.0.1:4030 --pretty

# Overwrite an existing contract and replace vault holdouts cleanly
vibecode-anything ingest --from-tests ./tests --name brownfield-orders --force --no-spec --pretty
```

- **Supported Frameworks (`TestFramework`):** `"node-test"`, `"jest"`, `"vitest"`, `"supertest"`, and `"pytest"` (plus `"unknown"` fallback).
- **Hard Bounds (`src/discovery/test-importer.ts`):** `MAX_IMPORT_TEST_FILES = 200`, `MAX_IMPORT_TEST_FILE_BYTES = 512 * 1024` (512 KiB), `MAX_IMPORT_INVARIANTS = 500`, `MAX_IMPORT_SCAN_DEPTH = 8`.
- **Vault Split, Slices & Secret Scrubbing:** Negative/boundary cases (`status >= 400`, `exitCode !== 0`, or holdout-titled probes) move to external `~/.vibecode-vault/<hash>/holdouts.json`, visible cases group into `slices` by suite/file, and sensitive headers, query params, bodies, and CLI secrets scrub to `[REDACTED]` (`0` `SECRET_EXPOSED` findings under `lint --strength --strict`).
- **Mutual Exclusivity:** `--from-tests <path>` accepts a file or directory and cannot be combined with `--from-commands` or `--from-har` (`CONTRACT_INVALID`).
- **Verified Repro (`examples/test-import-and-fixtures/run.ts`):** Scans `supertest` + `pytest` files into `5` invariants (`3` visible + `2` vault holdouts) while executing `0` TS/Python side-effect traps.

```ts
import {
  formatPrettyTestImport,
  ingestFromTests,
} from "vibecode-anything";

const imported = await ingestFromTests("./tests", {
  cwd: process.cwd(),
  name: "brownfield-orders",
  baseUrl: "http://127.0.0.1:4030",
  force: true,
});
console.log(formatPrettyTestImport(imported));
```

---

## 2. Declarative Stateful Fixtures & Sandbox `--fs-diff`

Stateful suites need predictable seed state, guaranteed cleanup even on verification failure, and deterministic filesystem side-effect verification.

### 2.1 `ContractFixtures` & Guaranteed Rollback (`runWithFixtures`)

`contract.fixtures` (`ContractFixtures`) supports `seedFiles` (`utf8` or `base64`), `snapshotPaths`, `httpSetup`, `httpTeardown`, `commandSetup`, and `commandTeardown`:

```bash
# Run verification with command setup/teardown hooks explicitly enabled
vibecode-anything verify --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --var ADMIN_KEY=dev-key --allow-fixture-commands --pretty

# Bypass seeding, hooks, and snapshot capture for read-only smoke checks
vibecode-anything verify --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --no-fixtures --pretty
```

- **Hard Bounds (`src/core/fixtures.ts`):** `MAX_FIXTURE_SEED_FILES = 50`, `MAX_FIXTURE_SEED_BYTES = 1 MiB`, `MAX_FIXTURE_SNAPSHOT_PATHS = 50`, `MAX_FIXTURE_SNAPSHOT_FILES = 200`, `MAX_FIXTURE_SNAPSHOT_TOTAL_BYTES = 10 MiB`, `MAX_FIXTURE_HOOKS = 20`, `DEFAULT_FIXTURE_HOOK_TIMEOUT_MS = 10_000` (max `30_000` ms).
- **Execution & `finally` Rollback Order:**
  1. Snapshot union of `snapshotPaths` + `seedFiles` before any disk write (rejects symlinks, vault paths, and `cwd` escapes).
  2. Write `seedFiles` atomically -> run `commandSetup` (requires `--allow-fixture-commands` / `allowCommandHooks: true`; always disabled over MCP) -> run `httpSetup` (SSRF-guarded, `{{vars.*}}` interpolated).
  3. Execute verification.
  4. In `finally` (even when verification fails): `httpTeardown` -> `commandTeardown` -> `restoreWorkspaceSnapshots` (byte-exact restore + deletion of newly seeded/leaked files), emitting `ParityReport.fixtureSummary` (`[FIXTURES] ROLLED BACK`).

### 2.2 Sandbox Filesystem Side-Effect Diffing (`--fs-diff`)

Capture and verify CLI disk mutations inside an isolated `os.tmpdir()` sandbox (`DETERMINISTIC_CLI_ENV = { TZ: "UTC", LC_ALL: "C" }`, deleted in `finally`):

```bash
# Capture filesystem side effects during CLI ingest or lock
vibecode-anything ingest --domain cli --source "node ./cli.mjs" --fs-diff --name cli-fs --pretty
vibecode-anything lock --fs-diff --strict --pretty

# Verify evaluates expected.fsEffects automatically when present in the contract
vibecode-anything verify --target "node ./dist/cli.mjs" --strict --pretty
```

`takeFsSnapshot` ignores `.git` and `node_modules`, hashing files up to `256 KiB` (`4096`-char preview); `diffFsSnapshots` produces sorted `FsEffectEntry[]` (`created`, `modified`, `deleted`), and `verifyFsEffects` checks status, SHA-256, byte size, and line diffs.

```ts
import {
  formatPrettyFixtureSummary,
  runWithFixtures,
  verifyContract,
  writeHtmlReport,
} from "vibecode-anything";

const { result: report, fixtureSummary } = await runWithFixtures(
  contract.fixtures,
  { cwd: process.cwd(), vars: { ADMIN_KEY: process.env.ADMIN_KEY ?? "" } },
  () => verifyContract(contract, { target: "node ./dist/cli.mjs", cwd: process.cwd() })
);
console.log(formatPrettyFixtureSummary(fixtureSummary));
writeHtmlReport(process.cwd(), { contract, report });
```

---

## 3. Transitive Impact Selection (`verify --affected`) & Smart Selective Watch (`watch --smart`)

Re-run only the invariants and slices touched by changed files—without silently skipping wide-blast changes:

```bash
# Run only invariants affected by git changes + prior failures
vibecode-anything verify --affected --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --pretty

# Watch ./src with selective re-runs (200ms debounce; default is 300ms)
vibecode-anything watch --target-map api=http://127.0.0.1:4030 --target-map cli="node ./cli.mjs" --smart --watch-path ./src --debounce 200 --pretty
```

- **Important Guardrail:** Every concrete `watch` CLI invocation on `origin/master` `v0.5.0` requires `--target` or `--target-map` (and `cmdWatch` does not take `--config`).
- **Reverse-Import Graph & Bounds (`src/core/impact.ts`):** `buildLocalImportGraph` walks up to `MAX_IMPACT_GRAPH_FILES = 1500` files (`MAX_IMPACT_FILE_BYTES = 256 KiB`, `MAX_IMPACT_FILES_INPUT = 500`). In `examples/impact-smart-watch-strength/run.ts`, editing `src/lib/price.mjs` follows the transitive importer `src/routes/orders.mjs` to select `1/3` (`inv-orders`, `reductionPct >= 66%`), editing `README.md` sets `docsOnly: true` (`0/3` run), and editing `package.json` fails closed (`fallbackReason: "global_config"`, `3/3`).
- **Fail-Closed `ImpactFallbackReason`:** `"none" | "global_config" | "shared_hub" | "unmapped_code_change" | "contract_changed" | "empty_selection_full"`.
- **Smart Watch Merge Order (`startWatch`):** Keeps cached results for skipped invariants in contract order, re-evaluates `previousFailedIds` even across doc edits, and reports `+newlyFixed` / `-newlyBroken` (`smart=1/3`, `smart=docs-only`, `smart=full(<reason>)`).

```ts
import {
  analyzeImpact,
  formatWatchEvent,
  getGitChangedFiles,
  startWatch,
} from "vibecode-anything";

const changed = getGitChangedFiles(process.cwd());
const impact = analyzeImpact(contract, changed, { cwd: process.cwd() });

const handle = await startWatch({
  smart: true,
  targets: { api: "http://127.0.0.1:4030", cli: "node ./cli.mjs" },
  cwd: process.cwd(),
  watchPaths: ["./src"],
  debounceMs: 200,
  onRun: (ev) => console.log(formatWatchEvent(ev)),
});
```

---

## 4. Root-Cause Triage (`diagnose --brief`) & Multi-Pass Flake Detection (`flake`)

When verification fails or outputs drift across runs, `diagnose` classifies root causes and `flake` isolates nondeterminism without touching the replay cache:

```bash
# Generate a compact <= 2400-char Markdown repair brief from .vibecode/last-report.json
vibecode-anything diagnose --brief --strict

# Run 3 uncached sequential passes to separate intermittent failures from timestamp/UUID drift
vibecode-anything flake --target "node ./dist/cli.mjs" --runs 3 --pretty
```

- **Important Guardrail:** `flake` requires `--target` or `--target-map` and `--runs <2-10>` (default `3`; invalid counts exit `2` `CONFIG_INVALID`). `cmdFlake` on `origin/master` does not accept `--config`.
- **`diagnose` (`13` `FailureCategory` Values):** `OFF_BY_ONE`, `MISSING_FLAG`, `SCHEMA_DRIFT`, `AUTH_FAILURE`, `LAYOUT_SHIFT`, `COLOR_CONTRAST_FAIL`, `STATE_ORDER_BROKEN`, `STREAM_TRUNCATED`, `FLAKY_NONDETERMINISM`, `PERFORMANCE_REGRESSION`, `ANTI_CHEAT_VIOLATION`, `ADAPTER_UNAVAILABLE`, `BEHAVIORAL_MISMATCH`. Exit code is `1` if `!diagnosis.ok || (strict && totalDiagnosed > 0)`, else `0`. Holdouts are redacted (`[REDACTED_HOLDOUT]`, `repro: undefined`).
- **`flake` (`5` Classifications & `6` `NondeterminismKind` Signals):** Classifies `deterministic_pass`, `deterministic_fail`, `flaky_intermittent`, `nondeterministic_output`, or `skipped`, and detects `timestamps`, `uuids_or_ids`, `paths_or_pids`, `line_or_array_order`, `latency_jitter`, and `ansi_or_crlf` to emit `synthesizeNormalizeRules` hints (`[holdout redacted]` for vault entries; exit `0` when `ok`, `1` on failures/flakes, `2` if all skipped).

```ts
import {
  analyzeFlakes,
  diagnoseReport,
  formatPrettyFlake,
} from "vibecode-anything";

const diagnosis = await diagnoseReport(lastReport, { contract, cwd: process.cwd() });
const flakeReport = await analyzeFlakes(contract, {
  target: "node ./dist/cli.mjs",
  runs: 3,
  cwd: process.cwd(),
});
console.log(diagnosis.repairBrief);
console.log(formatPrettyFlake(flakeReport));
```

---

## 5. Verified `origin/master` `v0.5.0` Numbers

- **Benchmark (`node benchmarks/run.ts`):** **`128 / 128` (`100.0%`)** behavioral mutants caught across `18` tasks and `9` categories vs **`0 / 128` (`0.0%`)** naive smoke baseline.
- **Footprint:** `31` CLI subcommands, `10` stdio MCP tools, `12` zero-dep exporters, `Node.js >= 20`, and `0 runtime dependencies`.

See also: [vs. AI Eval Harnesses & Regression Wrappers](../comparisons/vs-ai-eval-harnesses.md) · [Brownfield Watch & Test-Import Launch Kit](../launches/brownfield-watch-and-test-import-kit.md) · [Discover, Lock, Merge & Plugins Guide](discover-lock-merge-and-plugins.md) · [Marketing & Distribution Index](../README.md).
