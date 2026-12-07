# Example — Live Streaming & WebSocket Differential (`--domain stream`)

Self-contained offline walkthrough demonstrating zero-dependency SSE/NDJSON/WebSocket differential verification across ephemeral `compare --domain stream`, `ws://` auto-detection, bounded streaming `record` -> `mock --strict-query` -> `verify --strict` -> `export-tests`, project `discover`, and stdio MCP `vibecode_compare`:

1. **Ephemeral `compare --domain stream` (SSE):** Normalizes `timestamps,trim`, catches broken SSE payload drift (`exit 1`), and passes fixed SSE (`exit 0`) with zero `.vibecode/` residue.
2. **Ephemeral `compare` on `ws://`:** Auto-detects `"stream"` from `ws://` URLs, normalizes `crlf,ansi,timestamps,trim`, and verifies RFC 6455 frame parity (`exit 0`) with zero `.vibecode/` residue.
3. **Streaming `record` -> `mock --strict-query` -> `verify --strict` -> `export-tests`:** Records live SSE traffic to HAR 1.2 + contract, serves strict-query mock routes (returning `404` on mismatched query strings), passes `verify --strict`, and runs exported `node --test` tests (`exit 0`).
4. **Streaming `discover`:** Scans an offline SSE/WebSocket project and detects `stream` domain/hints/slices with zero `.vibecode/` residue.
5. **Stdio MCP `vibecode_compare`:** Exercises `vibecode_compare` (`domain: "stream"`) over JSON-RPC 2.0 (`vibecode-anything mcp`) with zero `.vibecode/` residue.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, cleaning up all servers and temp files in `finally` with zero `.vibecode/` residue.

## Run the automated walkthrough

```bash
node examples/tech-stream-differential/run.ts
```

## Expected output

```text
1. compare --domain stream SSE (--normalize timestamps,trim) -> broken=exit 1, fixed=exit 0 (parity=1, zero .vibecode/ residue)
2. compare ws:// auto-detected stream (--normalize crlf,ansi,timestamps,trim) -> exit 0 (parity=1, zero .vibecode/ residue)
3. record -> mock --strict-query -> verify --strict -> export-tests (node --test) -> exit 0 (strictQuery404=true, parity=1)
4. discover (stream/WS workspace) -> ok (streamHints=..., slice-stream=true, zero .vibecode/ residue)
5. mcp stdio vibecode_compare (domain=stream) -> ok (parity=1, zero .vibecode/ residue)
```

## Step-by-step manual walkthrough

```bash
# 1. Instant ephemeral SSE / WebSocket A/B diff (zero .vibecode/ residue)
vibecode-anything compare --domain stream --ref http://127.0.0.1:4000/events --target http://127.0.0.1:4001/events --normalize timestamps,trim
vibecode-anything compare --ref ws://127.0.0.1:4000/ws --target ws://127.0.0.1:4001/ws --normalize crlf,ansi,timestamps,trim

# 2. Record live SSE stream, serve strict-query mock, verify, and export tests
vibecode-anything record --upstream http://127.0.0.1:4000 --max-requests 1
vibecode-anything mock --port 0 --strict-query
vibecode-anything verify --target http://127.0.0.1:4010 --strict
vibecode-anything export-tests --format node-test --out stream.test.mjs
```
