# Example — MCP Protocol Differential Verification (`--domain mcp`)

Self-contained offline walkthrough demonstrating zero-dependency MCP protocol differential verification across instant `compare`, `ingest` + `verify --strict`, `diagnose --brief`, `lint --strength`, real-world self-dogfooding against `dist/cli.js mcp`, and stdio MCP `vibecode_compare`:

1. **Instant A/B `compare --domain mcp` (broken candidate vs reference):** Catches schema drift, stdout debug pollution, and malformed-JSON crash with zero `.vibecode/` residue (`exit 1`).
2. **Self-dogfooding (`dist/cli.js mcp` vs itself):** Runs `compare --domain mcp` against `vibecode-anything mcp` itself (`exit 0`, `parity=1`, 5 visible + 4 holdout invariants, zero `.vibecode/` residue).
3. **`ingest --domain mcp` + `verify --strict` (broken candidate):** Captures handshake, `ping`, `tools/list`, `resources/list`, explicit `--probe` calls, safe `readOnlyHint` auto-probes, and 4 negative protocol holdouts into `.vibecode/` and external vault, then fails on the broken candidate (`exit 1`).
4. **`diagnose --brief`:** Generates a compact root-cause repair brief with holdouts strictly redacted.
5. **`verify --strict` (fixed candidate) + `lint --strength`:** Passes `100%` behavioral parity (`exit 0`, `parity=1`) and passes static contract + mutation strength audit.
6. **Stdio MCP `vibecode_compare`:** Exercises `vibecode_compare` over JSON-RPC 2.0 (`vibecode-anything mcp`) with zero `.vibecode/` residue.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, removing all temporary files in `finally` with zero `.vibecode/` residue.

## Run the automated walkthrough

```bash
node examples/tech-mcp-differential/run.ts
```

## Expected output

```text
1. compare --domain mcp (broken candidate vs ref) -> exit 1 (failed=..., zero .vibecode/ residue)
2. compare --domain mcp self-dogfood (dist/cli.js mcp) -> exit 0 (parity=1, 5 visible + 4 holdouts, zero .vibecode/ residue)
3. ingest --domain mcp + verify broken --strict -> exit 1 (visible=..., holdouts=4, gate=fail)
4. diagnose --brief -> ok (triage brief generated, holdouts redacted)
5. verify fixed --strict + lint --strength -> exit 0 (hard=.../..., parity=1, strength=.../100)
6. mcp stdio vibecode_compare -> ok (parity=1, zero .vibecode/ residue)
```

## Step-by-step manual walkthrough

```bash
# 1. Instant ephemeral MCP A/B diff (zero .vibecode/ residue)
vibecode-anything compare --domain mcp --ref "node ./ref-mcp.mjs" --target "node ./cand-mcp.mjs" --pretty

# 2. Ingest reference MCP server and strictly verify candidate
vibecode-anything ingest --domain mcp --source "node ./ref-mcp.mjs" --probe 'tool:sum={"a":4,"b":5}' --force
vibecode-anything verify --target "node ./cand-mcp.mjs" --strict

# 3. Triage failures and audit contract strength
vibecode-anything diagnose --brief
vibecode-anything lint --strength
```
