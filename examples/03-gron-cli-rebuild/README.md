# Example 03 — Real-World `gron` CLI Rebuild (`gron-cli`)

Rebuilds a zero-dependency `gron`-compatible CLI (`json` assignment flattening and `--ungron` reconstruction) and showcases v0.4 holdout fuzzing & redaction, deterministic `.vibecode/SPEC.md` generation, and strict differential parity.

- [reference-gron.ts](reference-gron.ts) — complete golden `gron` CLI (sorted keys, bracket-escaped non-identifier keys, `--root <name>`, `--ungron`, strict error exits)
- [broken-gron.ts](broken-gron.ts) — plausible partial rebuild with visible bugs (unquoted non-identifier keys, flat `--ungron`) plus hidden holdout bugs (missing `--root` value falls back silently; empty/malformed stdin exits `0` instead of `2`)
- [fixed-gron.ts](fixed-gron.ts) — corrected rebuild matching 100% of visible probes and auto-synthesized holdouts
- [probes.json](probes.json) — explicit probes for nested objects/arrays, escaped non-identifier keys, custom root name, and `--ungron` round-tripping
- [run.ts](run.ts) — offline runner verifying external-vault holdout separation (`VIBECODE_VAULT_DIR` / `~/.vibecode-vault/`), byte-for-byte deterministic `.vibecode/SPEC.md` generation without holdout leakage, redacted holdout failure reporting on `broken-gron.ts`, and `--strict` parity `1.0` on `fixed-gron.ts`

## Run the automated walkthrough

```bash
node examples/03-gron-cli-rebuild/run.ts
```

`run.ts` executes inside isolated temporary directories via `os.tmpdir()` (for both the workspace and `VIBECODE_VAULT_DIR`) and cleans up on exit, so neither `.vibecode/` nor vault files are left behind.

## Step-by-step manual walkthrough

Run these inside a temporary working directory (e.g. `mkdir /tmp/ex03 && cd /tmp/ex03`, or `New-Item -ItemType Directory $env:TEMP\ex03; Set-Location $env:TEMP\ex03`) so `.vibecode/` stays out of the repo:

```bash
# 1. Ingest the reference gron CLI + probes into .vibecode/contract.json, .vibecode/SPEC.md, and the external holdout vault (~/.vibecode-vault/ or $VIBECODE_VAULT_DIR)
vibecode-anything ingest --domain cli --source "node /path/to/examples/03-gron-cli-rebuild/reference-gron.ts" --probes /path/to/examples/03-gron-cli-rebuild/probes.json --name gron-cli --force

# 2. Verify the broken rebuild (exits 1: fails visible probes AND redacted holdouts)
vibecode-anything verify --target "node /path/to/examples/03-gron-cli-rebuild/broken-gron.ts"

# 3. Diagnose a visible failure invariant
vibecode-anything diagnose --invariant inv-cli-noargs-escaped-keys

# 4. Strict-verify the fixed rebuild (exits 0, hard parity 1.0 across visible + holdout invariants)
vibecode-anything verify --target "node /path/to/examples/03-gron-cli-rebuild/fixed-gron.ts" --strict

# 5. Print a concise brief from .vibecode/last-report.json (or call MCP vibecode_status)
vibecode-anything diagnose --brief
```
