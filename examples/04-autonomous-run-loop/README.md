# Example 04 — Autonomous Closed-Loop Run & Visual Proof (`kvfmt-cli`)

Demonstrates the complete v0.4.0 autonomous loop (`ingest` -> `run --agent mock:...` -> `.vibecode/report.html`) completely offline with zero external dependencies.

- [reference-app.ts](reference-app.ts) — reference `kvfmt` CLI (`format` with `--mode <json|env>` & `--strict`, `check` with `--strict`, deterministic JSON/exit-code contracts, strict boundary validation)
- [broken-app.ts](broken-app.ts) — initial partial AI draft that passes `--help` and basic JSON formatting, but fails visible behaviors (`format --mode env`, `format --strict`, `check --strict`) AND hidden vault holdouts (missing `--mode` value and empty/malformed stdin)
- [probes.json](probes.json) — explicit CLI probes for `format`, `format --mode env`, `format --strict`, `check`, and `check --strict`
- [mock-agent.mjs](mock-agent.mjs) — fresh-context offline agent invoked by `vibecode-anything run --agent mock:...`; reads the redacted Goldfish prompt (`VIBECODE_PROMPT_FILE` / stdin) and patches `candidate-app.ts` step-by-step across visible and holdout phases until 100% hard parity is reached
- [run.ts](run.ts) — isolated offline runner (`os.tmpdir()` workspace + `VIBECODE_VAULT_DIR`) asserting multi-iteration convergence, self-contained `.vibecode/report.html` with convergence `<svg>`, zero external assets, zero leaked holdout secrets, and clean teardown

## Run the automated walkthrough

```bash
node examples/04-autonomous-run-loop/run.ts
```

`run.ts` executes inside isolated temporary directories (workspace + holdout vault) and deletes them on exit, so no `.vibecode/` artifacts or modified files remain in the repository.

## Step-by-step manual walkthrough

Run these commands inside a temporary working directory (e.g. `mkdir /tmp/ex04 && cd /tmp/ex04`, or `New-Item -ItemType Directory $env:TEMP\ex04; Set-Location $env:TEMP\ex04`) after copying `broken-app.ts` to `./candidate-app.ts`:

```bash
# 1. Ingest the reference CLI + probes into .vibecode/contract.json, .vibecode/SPEC.md, and the external holdout vault
vibecode-anything ingest --domain cli --source "node /path/to/examples/04-autonomous-run-loop/reference-app.ts" --probes /path/to/examples/04-autonomous-run-loop/probes.json --name kvfmt-cli --force

# 2. Run the autonomous fresh-context closed loop until 100% hard parity across visible + holdout invariants
vibecode-anything run --target "node ./candidate-app.ts" --agent "mock:/path/to/examples/04-autonomous-run-loop/mock-agent.mjs" --max-iterations 4

# 3. Regenerate or export the self-contained visual convergence proof on demand
vibecode-anything report --out ./.vibecode/report.html

# 4. Inspect final contract summary, holdout count, and gate status
vibecode-anything status
```
