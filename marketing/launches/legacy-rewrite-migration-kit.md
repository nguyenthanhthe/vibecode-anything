# Launch & Playbook Kit: Legacy Rewrite & Stack Migration Gate (`v0.5.0`)

Lock legacy behavior before rewriting a single module, verify multi-domain parity across `8` domains with `0 runtime dependencies`, and reproduce the proof locally on `origin/master` (`v0.5.0`, `Node.js >= 20`):

```bash
node examples/10-discover-refactor-lock/run.ts
node examples/14-caught-ai-cheating/run.ts --pretty
node examples/plugins-parallel-gauntlet/run.ts
node benchmarks/run.ts
```

![Discover, Lock, Merge & Plugin SDK architecture](../../assets/discover-lock-plugin-pipeline.svg)

---

## 1. Six-Step Legacy Rewrite Workflow (`origin/master` `v0.5.0`)

1. **Discover entrypoints, specs, and slices:**
   ```bash
   vibecode-anything discover --dir . --pretty
   ```
   Maps frameworks, routes, CLI bins, and `10` API spec/trace formats within bounded traversal (`6` depth, `500` files, `1 MiB`; `ingest` supports `11` including `curl`) without reading `.env` secrets.
2. **Lock the legacy baseline before touching source files:**
   ```bash
   vibecode-anything lock --strict --pretty
   ```
   Writes `.vibecode/contract.json`, `.vibecode/SPEC.md`, external `~/.vibecode-vault/` holdouts, and `.vibecode/lock.json` (`contractSha256`, `canonicalContractSha256`, `sourceFingerprint`).
3. **Refactor or rebuild (manual or Goldfish `run` loop), then verify slice by slice:**
   ```bash
   vibecode-anything verify --slice auth-core --target "node ./dist/app.js" --concurrency 4 --plugin ./plugins/custom-header-check.mjs --strict --cache --pretty
   ```
   Combines core oracles with confined ESM `--plugin` checks (`10s` timeout, workspace-escape rejection) in deterministic order.
4. **Confirm zero contract tampering after source edits:**
   ```bash
   vibecode-anything lock --check --pretty
   ```
   Exits `0` when `sourceChanged: true` during clean refactors and exits `1` (`[TAMPERED]`) if `.vibecode/contract.json` or gates were weakened.
5. **Compose service contracts and preview structural drift:**
   ```bash
   vibecode-anything merge --with ./insomnia-contract.json --prefix insomnia --on-conflict prefix --dry-run --pretty
   vibecode-anything merge --with ./insomnia-contract.json --prefix insomnia --on-conflict prefix --pretty
   ```
6. **Export standalone regression tests and CI gates (`12` zero-dep exporters):**
   ```bash
   vibecode-anything export-tests --format node-test --out ./tests/parity.test.mjs --target "node ./dist/app.js"
   vibecode-anything export-ci --format github-actions --out ./.github/workflows/parity.yml
   vibecode-anything report --sarif ./reports/parity.sarif --junit ./reports/parity.xml --badge ./reports/badge.svg --markdown ./reports/pr-summary.md --out ./reports/parity.html
   ```

---

## 2. Copy-Ready Announcement & CI Gate Snippet

> **Shipping a legacy rewrite without silent regressions (`vibecode-anything v0.5.0`)**
>
> Rewrites fail when test suites get loosened alongside the code or smoke checks only assert HTTP 200 / exit 0. `vibecode-anything v0.5.0` (`Node.js >= 20`, `0 runtime dependencies`, `31` CLI subcommands, `10` stdio MCP tools, `12` exporters) separates the workflow cleanly:
>
> 1. `discover` maps entrypoints, routes, and API specs.
> 2. `lock --strict` seals external `~/.vibecode-vault/` holdouts and `.vibecode/lock.json` SHA-256 (`lock --check` catches contract tampering while allowing clean source refactors).
> 3. `merge --with --dry-run` + `diffContracts()` / `renderContractDiffMarkdown(diff)` compose contracts across domains, while `--plugin` + `--concurrency 1-8` run custom ESM checks in deterministic order.
> 4. Programmatic SDK runs stay type-safe (`verifyContract(contract, { target, cwd: process.cwd(), pluginRegistry: registry })` and `writeHtmlReport(process.cwd(), { contract, report })`).
>
> Verified locally via `node benchmarks/run.ts`: **`128 / 128` (`100.0%`)** behavioral mutants caught vs **`0 / 128` (`0.0%`)** naive baseline.

```yaml
# .github/workflows/rewrite-parity.yml
name: Legacy Rewrite Parity Gate
on: [pull_request]
jobs:
  parity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npx vibecode-anything lock --check --pretty
      - uses: nguyenthanhthe/vibecode-anything@v0.4.0
        with:
          target: "node ./dist/app.js"
          strict: "true"
          cache: "true"
          sarif: "./reports/parity.sarif"
          junit: "./reports/parity.xml"
```

See also: [Discover, Lock, Merge & Plugins Guide](../guides/discover-lock-merge-and-plugins.md) · [vs. Hand-Rolled Rewrite Scripts](../comparisons/vs-handrolled-rewrite-scripts.md) · [GitHub Actions SARIF, JUnit & Badges Guide](../guides/github-actions-sarif-and-badges.md) · [Marketing & Distribution Index](../README.md).
