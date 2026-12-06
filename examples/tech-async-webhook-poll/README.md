# Example — Async Job Polling, Loopback Webhooks, HMAC & Contract Diff

Self-contained offline walkthrough demonstrating Cycle 8 features across CLI (`dist/cli.js`) and stdio MCP (`vibecode-anything mcp`) inside `os.tmpdir()` with zero `.vibecode/` residue:

1. **Zero-source `ingest --domain api --flow`:** Ingests an `http_workflow` JSON file without `--source`, writing `.vibecode/contract.json` and `.vibecode/SPEC.md` with `[poll]`, `[callback]`, and `[hmacSign]` step summaries and redacted secrets.
2. **Async `poll` + Stripe `callback` HMAC + GitHub `hmacSign` + `finallySteps`:** Runs `verify --var WEBHOOK_SECRET=... --var GITHUB_SECRET=... --strict`, polling `GET /jobs/{{steps.create.extracted.jobId}}` until `status === "completed"`, verifying a Stripe-signed callback on an ephemeral `127.0.0.1:0` loopback receiver, sending a GitHub-signed outbound webhook (`X-Hub-Signature-256`), and cleaning up with `finallySteps`.
3. **`mock` poll-ready routes + live `export-tests`:** Serves the poll-ready `http_workflow` route via `vibecode-anything mock --port 0` and exports + executes standalone `node --test` tests (`VIBECODE_VAR_*` secret injection, zero literal secret leaks).
4. **`verify --fs-diff` + `diff --with`:** Catches an uncontracted filesystem side-effect (`exit 1`) vs clean run (`exit 0`), and compares contracts via `diff --with <contract.json>` (`exit 0` non-breaking vs `exit 1` breaking).
5. **Stdio MCP `vibecode_ingest` + `vibecode_verify`:** Ingests a `flow` array without `source` and verifies via `targets` (omitted `target`) with `fsDiff: true`.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, cleaning up all servers and temp files in `finally`.

## Run the automated walkthrough

```bash
node examples/tech-async-webhook-poll/run.ts
```

## Expected output

```text
1. ingest --domain api --flow (without --source) -> ok (contract.json + SPEC.md)
2. verify --var WEBHOOK_SECRET=... --strict -> exit 0 (pollAttempts=3, callbackHmac=stripe, hmacSign=github, finallyCleanup=true)
3. mock (poll-ready route) + export-tests (node --test live) -> exit 0 (parity=1)
4. verify --fs-diff (dirty=exit 1, clean=exit 0) + diff --with (non-breaking=exit 0, breaking=exit 1) -> ok
5. mcp stdio vibecode_ingest (flow array) + vibecode_verify (targets + fsDiff) -> ok (gate.passed=true)
```

## Step-by-step manual walkthrough

```bash
# 1. Ingest API workflow without --source
vibecode-anything ingest --domain api --flow async-flow.json --force

# 2. Verify async polling, loopback callback HMAC, and outbound hmacSign
vibecode-anything verify --target http://127.0.0.1:4000 --var WEBHOOK_SECRET=whsec_... --strict

# 3. Serve poll-ready mock routes and export standalone node-test regression suite
vibecode-anything mock --port 0
vibecode-anything export-tests --format node-test --out workflow.test.mjs --target http://127.0.0.1:4000

# 4. Run runtime fs-diff guard and structural contract diff
vibecode-anything verify --target "node ./cli.mjs" --fs-diff
vibecode-anything diff --with next.contract.json --pretty
```
