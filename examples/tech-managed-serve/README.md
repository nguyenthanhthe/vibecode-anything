# Example — Managed Server Lifecycle (`--serve`, `--wait-on`, `.vibecode/config.json`)

Demonstrates an end-to-end offline managed candidate server workflow with zero external npm dependencies:

1. Boots an ephemeral local Node HTTP server on demand using `--serve`, `--wait-on`, and `--serve-timeout` during `ingest` and `verify --strict`, automatically tearing down the server process tree when the command completes.
2. Persists `serve`, `waitOn`, `serveTimeoutMs`, and `targets` in `.vibecode/config.json` so `verify --strict` and `flake --runs 2 --strict` run without repeating server flags.
3. Exercises `record --upstream <url> --serve ... --wait-on ... --port 0 --max-requests 2` and stdio JSON-RPC 2.0 `vibecode_status` + `vibecode_verify` against the recorded contract.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, closing all servers/subprocesses and removing temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/tech-managed-serve/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex-managed-serve`):

```bash
# 1. Ingest a live web server managed via --serve and --wait-on
vibecode-anything ingest --domain web --source "http://127.0.0.1:4100/" --route / --serve "node ./server.mjs 4100" --wait-on "http://127.0.0.1:4100/health" --serve-timeout 8000

# 2. Verify or flake-check using .vibecode/config.json (`serve`, `waitOn`, `serveTimeoutMs`, `targets`)
vibecode-anything verify --strict
vibecode-anything flake --runs 2 --strict

# 3. Record live traffic through a managed upstream server or verify via stdio MCP
vibecode-anything record --upstream "http://127.0.0.1:4100" --serve "node ./server.mjs 4100" --wait-on "http://127.0.0.1:4100/health" --port 0 --max-requests 2
vibecode-anything mcp
```
