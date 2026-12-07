# Example — Cycle 9 Dogfood Walkthrough (`--wcag-level`, `outPath`, `diff --with`, `stream`, `http_workflow`)

Self-contained offline walkthrough demonstrating Cycle 9 features across CLI (`dist/cli.js`), SDK (`dist/index.js`), and stdio MCP (`vibecode-anything mcp`) inside `os.tmpdir()` with zero `.vibecode/` residue:

1. **`--wcag-level aa` vs `--wcag-level aaa` + replay cache isolation:** Compares and verifies local pure-Node PNG fixtures in `--mode reskin` (`--wcag-level aa` passes `exit 0`; `--wcag-level aaa` fails `exit 1` without hitting AA's `--cache` entry).
2. **`export-load` & `export-har` `outPath` (`[REQ-M2T-013]`):** Runs CLI `export-load --format k6 --out` and `export-har --out` alongside SDK `writeLoadSuite` / `writeHarArchive` and verifies `outPath` + `formatPretty*` output fallback.
3. **`diff --with` + `lint --strength`:** Runs structural contract drift checks (`exit 0` non-breaking vs `exit 1` breaking) and mutation-strength audits (`lint --strength`).
4. **`--domain stream` (`ws://` + SSE):** Runs ephemeral `compare --domain stream` across local `node:http` SSE and RFC 6455 WebSocket servers with `--normalize crlf,timestamps,trim`.
5. **`http_workflow` (`poll` + `callback` + `hmacSign`) + stdio MCP:** Executes async job polling, Stripe-signed loopback webhook callback, GitHub-signed outbound webhook, and real stdio MCP `vibecode_verify` / `vibecode_compare`.
6. **Self-dogfooding `vibecode-anything`:** Exercises `--help`, `ingest --help`, and a combined `cli` + `api` contract verifying `vibecode-anything` itself via CLI and SDK `verifyContract`.

## Files

- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, cleaning up all servers and temp files in `finally`.

## Run the automated walkthrough

```bash
node examples/tech-cycle9-dogfood/run.ts
```

## Expected output

```text
1. wcag-level aa vs aaa (compare + verify --cache) -> ok (aa=exit 0, aaa=exit 1, cacheIsolated=true)
2. export-load + export-har outPath (CLI + SDK) -> ok (outPath populated)
3. diff --with (non-breaking=exit 0, breaking=exit 1) + lint --strength -> ok
4. --domain stream (SSE + ws://) -> ok (sse=exit 0, ws=exit 0)
5. http_workflow (poll + callback + hmacSign) + stdio MCP -> ok (gate.passed=true)
6. self-dogfood vibecode-anything (cli + api + --help) -> ok (parity=1, zero .vibecode/ residue)
```

## Step-by-step manual walkthrough

```bash
# 1. Compare and verify visual WCAG contrast levels
vibecode-anything compare --domain image --ref ref.png --target cand.png --mode reskin --wcag-level aaa --strict
vibecode-anything verify --target cand.png --mode reskin --wcag-level aa --cache --strict

# 2. Export load suite / HAR with outPath and audit contract drift & strength
vibecode-anything export-load --format k6 --out suite.k6.js --pretty
vibecode-anything export-har --out suite.har --pretty
vibecode-anything diff --with next.contract.json --pretty
vibecode-anything lint --strength --pretty

# 3. Compare SSE/WebSocket streams and verify async workflows
vibecode-anything compare --domain stream --ref http://127.0.0.1:4000/events --target http://127.0.0.1:4001/events --normalize timestamps,trim
vibecode-anything verify --target http://127.0.0.1:4000 --var WEBHOOK_SECRET=whsec_... --strict
```
