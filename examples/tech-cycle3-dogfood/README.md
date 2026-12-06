# Example — Cycle 3 End-to-End Dogfood Walkthrough

Demonstrates the complete Cycle 1 + Cycle 2 + Cycle 3 engineering workflow offline with zero external npm dependencies:

1. Boots an ephemeral local Node HTTP API server via `--serve` + `--wait-on` and records live traffic with `record --redact-header x-api-key --var API_TOKEN=dogfood-secret --max-requests 3`, proving upstream receives real headers while `.vibecode/recorded.har`, `.vibecode/contract.json`, `.vibecode/SPEC.md`, and vault holdouts have zero secret leaks.
2. Verifies the recorded contract against a freshly managed server with `verify --strict --serve ... --wait-on ...` (`parity=1`).
3. Audits oracle strength and runtime determinism with `lint --strength`, `diagnose`, and `flake --runs 2 --serve ... --wait-on ...`.
4. Exports standalone regression checks (`export-tests --format node-test`) and executes them with `node --test`, then generates CI deliverables (`report --sarif ... --junit ... --badge ... --markdown ...`).
5. Drives `vibecode-anything mcp` over stdio JSON-RPC 2.0 (`initialize`, `vibecode_status`, `vibecode_verify`, `vibecode_diagnose`).

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, removing all temporary files in `finally` with zero `.vibecode/` residue.

## Run the automated walkthrough

```bash
node examples/tech-cycle3-dogfood/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex-cycle3-dogfood`):

```bash
# 1. Record live traffic through a managed server with header + var redaction
vibecode-anything record --upstream "http://127.0.0.1:4100" --serve "node ./server.js 4100" --wait-on "http://127.0.0.1:4100/health" --redact-header x-api-key --var API_TOKEN=dogfood-secret --max-requests 3

# 2. Verify strictly against a managed server
vibecode-anything verify --target "http://127.0.0.1:4100" --serve "node ./server.js 4100" --wait-on "http://127.0.0.1:4100/health" --var API_TOKEN=dogfood-secret --strict

# 3. Audit contract strength, diagnose last report, and run flake checks
vibecode-anything lint --strength
vibecode-anything diagnose
vibecode-anything flake --runs 2 --target "http://127.0.0.1:4100" --serve "node ./server.js 4100" --wait-on "http://127.0.0.1:4100/health"

# 4. Export standalone node:test checks and CI reports
vibecode-anything export-tests --format node-test --out /tmp/dogfood.test.mjs --target "http://127.0.0.1:4100"
vibecode-anything report --sarif /tmp/report.sarif --junit /tmp/report.xml --badge /tmp/badge.svg --markdown /tmp/pr-summary.md

# 5. Start the stdio MCP server for agent-driven status/verify/diagnose
vibecode-anything mcp
```
