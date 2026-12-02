# Example 01 — CLI Rebuild (`invoice-cli`)

Rebuilds a zero-dependency invoice CLI (`summary`, `filter`, `format`) and demonstrates how `vibecode-anything` catches subtle calculation bugs that naive "exits 0 + valid JSON" smoke checks miss.

- [reference-cli.mjs](reference-cli.mjs) — golden CLI (`qty * unitPrice` line totals, aligned text table, strict exit codes)
- [broken-cli.mjs](broken-cli.mjs) — subtle bug: drops the `qty` multiplier while still exiting `0` with valid JSON keys
- [fixed-cli.mjs](fixed-cli.mjs) — corrected rebuild matching 100% of probes
- [probes.json](probes.json) — explicit stdin/arg golden probes for `summary`, `filter`, `format`, and invalid JSON

## Run the automated walkthrough

```bash
node examples/01-cli-rebuild/run.mjs
```

`run.mjs` executes inside a temporary directory via `os.tmpdir()` and cleans up on exit, so `.vibecode/` is never left in `examples/`.

## Step-by-step manual walkthrough

Run these inside a temporary working directory (e.g. `mkdir /tmp/ex01 && cd /tmp/ex01`, or `New-Item -ItemType Directory $env:TEMP\ex01; Set-Location $env:TEMP\ex01`) so `.vibecode/` stays out of the repo:

```bash
# 1. Ingest the reference CLI and explicit stdin probes into .vibecode/contract.json
vibecode-anything ingest --domain cli --source "node /path/to/examples/01-cli-rebuild/reference-cli.mjs" --probes /path/to/examples/01-cli-rebuild/probes.json --name invoice-cli --force

# 2. Verify the broken rebuild (exits 1: summary & format golden stdout mismatch)
vibecode-anything verify --target "node /path/to/examples/01-cli-rebuild/broken-cli.mjs"

# 3. Inspect the exact line diff for the failing summary probe
vibecode-anything diff --invariant inv-cli-summary-tax-0-1

# 4. Verify the fixed rebuild (exits 0, hard parity 1.0)
vibecode-anything verify --target "node /path/to/examples/01-cli-rebuild/fixed-cli.mjs"

# 5. Inspect contract metadata and last parity summary
vibecode-anything status
```
