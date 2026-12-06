# Example — Cycle 6 End-to-End Dogfood Walkthrough

Demonstrates the complete Cycle 6 engineering workflow 100% offline inside isolated `os.tmpdir()` workspaces with zero `.vibecode/` residue:

1. **`run --config .vibecode/config.json` (`[REQ-M2T-007]`):** Executes the autonomous Goldfish loop with `string[]` `source` and `target` argv arrays containing spaces and embedded quotes (never flattened on Windows PowerShell), converging from a failing iteration to `100%` parity.
2. **`verify --affected --config .vibecode/config.json` (`[REQ-M2T-008]`):** Runs git-diff impact analysis in an isolated temp git repository, verifying selective invariant targeting on a single-module edit and fail-closed full fallback when `package.json` changes.
3. **`compare --domain mcp` self-dogfooding:** Compares `node dist/cli.js mcp` against itself (`exit 0`, `parity=1`) and against a mutated broken MCP server (`exit 1`) with zero `.vibecode/` residue.
4. **`record` -> `mock` -> `verify --strict` -> `lint --strength` -> `diagnose --brief` -> `export-mcp` -> `report`:** Records live HTTP traffic, diagnoses a broken build, boots `mock --port 0` and passes strict parity, audits contract strength, exports and runs a standalone MCP server, and generates HTML, SVG, Markdown, SARIF, and JUnit reports.
5. **Stdio MCP `structuredContent` stability:** Drives `vibecode-anything mcp` over JSON-RPC 2.0 and asserts `structuredContent` schemas on `vibecode_status`, `vibecode_verify`, and `vibecode_compare`.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, removing all temporary files in `finally` with zero `.vibecode/` residue.

## Run the automated walkthrough

```bash
node examples/tech-cycle6-dogfood/run.ts
```

## Step-by-step manual walkthrough

```bash
# 1. Autonomous run loop reading string[] argv from .vibecode/config.json
vibecode-anything run --config .vibecode/config.json --agent mock:./mock-agent.mjs

# 2. Diff-driven affected verification with config.json fallback
vibecode-anything verify --affected --config .vibecode/config.json

# 3. Ephemeral MCP protocol A/B comparison
vibecode-anything compare --domain mcp --ref "node ./ref-mcp.mjs" --target "node ./cand-mcp.mjs"

# 4. Full pipeline: record -> mock -> verify -> lint -> diagnose -> export-mcp -> report
vibecode-anything record --upstream "http://127.0.0.1:4100" --max-requests 3
vibecode-anything mock --port 0
vibecode-anything verify --target "http://127.0.0.1:4100" --strict
vibecode-anything lint --strength
vibecode-anything diagnose --brief
vibecode-anything export-mcp --format node-mjs --out /tmp/exported-mcp.mjs
vibecode-anything report --out /tmp/report.html --badge /tmp/parity.svg --markdown /tmp/summary.md --sarif /tmp/report.sarif --junit /tmp/report.xml
```
