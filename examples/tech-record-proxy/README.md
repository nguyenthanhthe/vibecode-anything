# Example — Live HTTP/API Traffic Recording Proxy (`record`)

Demonstrates an end-to-end offline live HTTP/API capture and verification workflow with zero external npm dependencies:

1. Starts an ephemeral offline JSON API server (`GET /v1/health`, `POST /v1/orders`, `GET /v1/orders/ord-1`) and launches `vibecode-anything record --upstream <url> --port 0 --max-requests 3 --pretty`, discovering the bound proxy URL from `stderr`.
2. Sends 3 live HTTP requests (including `Authorization` and `X-API-Key` headers), proving upstream receives the real headers while `.vibecode/recorded.har`, `.vibecode/contract.json`, `.vibecode/SPEC.md`, and vault holdouts strip all secrets.
3. Verifies the recorded contract against the live upstream (`verify --strict`, exit `0`, 100% parity), exports a standalone `node:test` suite (`export-tests --format node-test`), and exercises `vibecode-anything mcp` over stdio JSON-RPC 2.0 (`initialize`, `vibecode_status`, `vibecode_verify`).

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, closing all servers/subprocesses and removing temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/tech-record-proxy/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex-record-proxy`):

```bash
# 1. Start the recording proxy in front of an existing HTTP/API server (auto-stops after 3 requests)
vibecode-anything record --upstream "http://127.0.0.1:4000/v1" --port 0 --max-requests 3 --pretty

# 2. Verify the recorded contract against a candidate build target
vibecode-anything verify --target "http://127.0.0.1:4000" --strict

# 3. Export standalone node:test checks or run the stdio MCP server
vibecode-anything export-tests --format node-test --out /tmp/recorded-api.test.mjs --target "http://127.0.0.1:4000"
vibecode-anything mcp
```
