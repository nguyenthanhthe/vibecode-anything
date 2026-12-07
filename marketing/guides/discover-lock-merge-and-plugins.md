# Guide: Discover, Refactor Lock, Contract Merge & Custom `--plugin` SDK (`v0.5.0`)

Reproduce codebase discovery, SHA-256 baseline locking, multi-domain contract merging, and confined parallel `--plugin` verification directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/10-discover-refactor-lock/run.ts
node examples/10-export-tests-bruno-merge/run.ts
node examples/plugins-parallel-gauntlet/run.ts
```

![Discover, Lock, Merge & Plugin SDK architecture](../../assets/discover-lock-plugin-pipeline.svg)

---

## 1. Codebase Discovery & DAG Slice Partitioning (`discover` & `--slice`)

`vibecode-anything discover` inspects a legacy repository (`DEFAULT_MAX_DEPTH = 6`, `MAX_ALLOWED_DEPTH = 12`, `DEFAULT_MAX_FILES = 500`, `MAX_ALLOWED_FILES = 2000`, `MAX_ALLOWED_FILE_BYTES = 1 MiB`) without reading or leaking `.env` secrets:

```bash
# Scan frameworks, routes, CLI entrypoints, API specs, and inferred ports
vibecode-anything discover --dir . --pretty

# Verify a single slice in the contract's dependency DAG
vibecode-anything verify --slice auth-core --target "node ./dist/app.js" --strict --pretty
```

- **Detected Signals (`discoverProject`):** Maps manifests, web frameworks, CLI entrypoints, API specifications (`openapi`, `asyncapi`, `openrpc`, `proto`, `graphql`, `postman`, `insomnia`, `bruno`, `http-file`, `har`), and ready-to-run `lock` / `ingest` commands (`formatPrettyDiscovery`).
- **Slice Partitioning (`deriveDefaultSlices`):** Groups invariants into a validated DAG; `lint` catches `SLICE_UNKNOWN_INVARIANT`, `SLICE_CYCLE`, and `SLICE_ORPHAN_INVARIANT` before `verify --slice <id>` runs.

---

## 2. SHA-256 Refactor Lock & Tamper Verification (`lock` & `lock --check`)

Before refactoring or rewriting a service, `vibecode-anything lock` snapshots `.vibecode/contract.json`, `.vibecode/SPEC.md` (unless `--no-spec` is passed), external `~/.vibecode-vault/` holdouts, and `.vibecode/lock.json` (`contractSha256`, `canonicalContractSha256`, `sourceFingerprint`, `fingerprintedFiles`, `baselineGate`, `verifyCommand`):

```bash
# Capture a strict baseline lock before starting a refactor
vibecode-anything lock --strict --pretty

# Fast baseline lock without writing SPEC.md or running an initial verify pass
vibecode-anything lock --no-spec --no-verify --force --pretty

# Verify lock integrity in CI or after manual/agent edits
vibecode-anything lock --check --pretty
```

- **Clean Refactor vs. Contract Tampering (`checkLockStatus`):** `lock --check` hashes `.vibecode/contract.json` (`lockedContractSha256`) and inspects canonical contract parity, exiting `0` when the contract is intact—even when `sourceChanged: true` during clean code refactors (external `~/.vibecode-vault/` holdouts are evaluated during `verify --strict`). Modifying `.vibecode/contract.json` or loosening gates returns `[TAMPERED]` and exits `1` (missing lock exits `2`).
- **Programmatic SDK (`src/index.ts`):** `lockProject`, `checkLockStatus`, `readLockManifest`, `formatPrettyLock`, `formatPrettyLockCheck`, and `computeWorkspaceFingerprint`.

---

## 3. Contract Composition & Structural Drift (`merge` & `diffContracts`)

`vibecode-anything` composes multi-domain contracts with `vibecode-anything merge` (pass `--dry-run` for structural drift without writing `.vibecode/contract.json`) and compares verification runs with `vibecode-anything diff --baseline`:

```bash
# Preview structural contract drift without writing .vibecode/contract.json
vibecode-anything merge --with ./insomnia-contract.json --prefix insomnia --on-conflict prefix --dry-run --pretty

# Merge API and web/CLI contracts into one unified verification gate
vibecode-anything merge --with ./insomnia-contract.json --prefix insomnia --on-conflict prefix --no-spec --pretty

# Compare current verification output against a saved baseline report
vibecode-anything diff --baseline ./reports/baseline-report.json --strict --pretty
```

- **CLI `merge` Flags:** `--with <file>`, `--prefix <id>`, `--on-conflict <prefix|overwrite|skip>`, `--out <file>`, `--dry-run`, `--no-spec`, and `--pretty`.
- **TypeScript SDK (`src/index.ts`):**

```ts
import {
  diffContracts,
  formatPrettyContractDiff,
  mergeContracts,
  renderContractDiffMarkdown,
  writeHtmlReport,
} from "vibecode-anything";

const merged = mergeContracts(baseContract, incomingContract, {
  prefix: "insomnia",
  onConflict: "prefix",
});
const diff = diffContracts(baseContract, merged.contract);
const summary = formatPrettyContractDiff(diff);
const markdown = renderContractDiffMarkdown(diff);
writeHtmlReport(process.cwd(), { contract: merged.contract, report });
```

`writeHtmlReport(process.cwd(), { contract, report })` requires `(workspaceDir, options)` as two separate arguments, and `renderContractDiffMarkdown(diff)` accepts a single `ContractDiffResult` argument.

---

## 4. Custom `--plugin` Oracles & Bounded Parallelism (`--concurrency`)

Extend verification without adding runtime dependencies via local ESM plugins (`.mjs`/`.js`) or the TypeScript SDK:

```bash
# Run custom ESM oracle plugins with deterministic 4-worker parallel verification and warm caching
vibecode-anything verify --target "node ./cli.mjs" --concurrency 4 --plugin ./plugins/custom-header-check.mjs --strict --cache --pretty
```

- **Workspace Containment & Timeouts:** `loadLocalPlugins(cwd, paths, { registry })` rejects workspace escapes (`--plugin ../../evil.mjs` exits `2` `CONFIG_INVALID`), reserves core domains (`RESERVED_CORE_DOMAINS`) and core invariant types (`RESERVED_CORE_INVARIANT_TYPES`), enforces `DEFAULT_PLUGIN_TIMEOUT_MS = 10_000` (`50..60_000` ms via `runWithPluginTimeout`), and deep-redacts plugin metrics and errors.
- **Built-In Plugins (`createDefaultPluginRegistry()`):** `svgA11yOraclePlugin` (`plugin_svg_a11y`), `stateFileDiffOraclePlugin` (`plugin_state_file`), and `ndjsonSummaryReporterPlugin` (`ndjson-summary`).
- **Bounded Parallelism (`--concurrency 1-8`):** `runBoundedParallel` (`MAX_VERIFY_CONCURRENCY = 8`) preserves deterministic `contract.invariants` order (`--concurrency 1` matches `--concurrency 4`).
- **SDK Verification (`verifyContract`):**

```ts
import {
  createDefaultPluginRegistry,
  loadLocalPlugins,
  verifyContract,
  writeHtmlReport,
} from "vibecode-anything";

const registry = createDefaultPluginRegistry();
await loadLocalPlugins(process.cwd(), ["./plugins/semver-check.mjs"], { registry });
const report = await verifyContract(contract, {
  target: "node ./cli.mjs",
  cwd: process.cwd(),
  pluginRegistry: registry,
});
writeHtmlReport(process.cwd(), { contract, report });
```

- **Verified `origin/master` `v0.5.0` Footprint:** `31` CLI subcommands, `10` stdio MCP tools, `8` core domains, `12` zero-dep exporters, `128 / 128` mutants caught vs `0 / 128` naive baseline (`node benchmarks/run.ts`), and `0 runtime dependencies` (`Node.js >= 20`).

See also: [vs. Hand-Rolled Rewrite Scripts](../comparisons/vs-handrolled-rewrite-scripts.md) · [Legacy Rewrite & Migration Launch Kit](../launches/legacy-rewrite-migration-kit.md) · [CI Parity Gates & Exporters Playbook](ci-parity-and-exporters-playbook.md) · [Marketing & Distribution Index](../README.md).
