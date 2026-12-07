# Example — Instant Live A/B Differential Compare (`compare` & `vibecode_compare`)

Demonstrates zero-residue live A/B comparison across CLI, HTTP/API, `--save` contract graduation, and stdio MCP with zero external npm dependencies:

1. Runs an ephemeral CLI A/B check (`compare --ref ... --target ... --normalize crlf,ansi,timestamps,trim`) that normalizes timestamp, CRLF, ANSI color, and whitespace drift (`exit 0`, zero `.vibecode/` residue).
2. Runs an ephemeral CLI mismatch check (`exit 1`, `gate=fail`, zero `.vibecode/` residue).
3. Boots an ephemeral loopback candidate server with `--serve` + `--wait-on` and compares live JSON responses with `--normalize timestamps` (`exit 0`, `parity=1`, zero `.vibecode/` residue).
4. Graduates an ephemeral comparison into `.vibecode/contract.json`, `.vibecode/SPEC.md`, `.vibecode/last-report.json`, `.vibecode/report.html`, and external vault holdouts via `compare --save`, then runs `verify --strict`.
5. Invokes `vibecode_compare` over stdio JSON-RPC 2.0 (`vibecode-anything mcp`) with zero `.vibecode/` residue.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, removing all temporary files in `finally` with zero `.vibecode/` residue.

## Run the automated walkthrough

```bash
node examples/tech-live-compare/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex-live-compare`):

```bash
# 1. Ephemeral CLI A/B compare with drift normalization (zero .vibecode/ residue)
vibecode-anything compare --ref "node ./ref-cli.mjs" --target "node ./cand-cli.mjs" --probe "--summary" --normalize crlf,ansi,timestamps,trim --pretty

# 2. Live HTTP/API A/B compare with managed candidate server and timestamp pruning
vibecode-anything compare --domain api --ref "http://127.0.0.1:4100/invoice" --target "http://127.0.0.1:4200" --serve "node ./cand-server.mjs 4200" --wait-on "http://127.0.0.1:4200/health" --normalize timestamps

# 3. Graduate ephemeral compare into .vibecode/ artifacts + vault holdouts, then verify
vibecode-anything compare --ref "node ./ref-cli.mjs" --target "node ./cand-cli.mjs" --probe "--summary" --normalize crlf,ansi,timestamps,trim --save
vibecode-anything verify --target "node ./cand-cli.mjs" --strict

# 4. Start the stdio MCP server for agent-driven vibecode_compare calls
vibecode-anything mcp
```
