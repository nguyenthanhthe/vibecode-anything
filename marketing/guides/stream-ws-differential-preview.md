# Guide: Zero-Dep Streaming & WebSocket Differential Engine (`--domain stream`, `Preview · feat/team-technical @ 3f9767f`)

> [!IMPORTANT]
> **Preview Notice (`Preview · feat/team-technical @ 3f9767f`):** The `--domain stream` (`http_stream`, `ws_protocol`) differential engine, streaming `record`, `mock --strict-query` (`[REQ-M2T-010]`), and `examples/tech-stream-differential/run.ts` are part of `[SHIP-T2M-C7]` on `origin/feat/team-technical` (`3f9767f`) and are **not yet merged** into `master`. Commands shown below run against `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`).

```bash
# Run the self-contained Cycle 7 offline walkthrough on feat/team-technical (2.94s, zero .vibecode/ residue)
node examples/tech-stream-differential/run.ts

# Instant zero-residue SSE/NDJSON live A/B comparison with timestamp normalization
vibecode-anything compare --domain stream --ref "http://localhost:3001/events" --target "http://localhost:3002/events" --normalize timestamps,trim --pretty
```

![Stream & WebSocket Differential Engine preview diagram](../../assets/stream-ws-differential-preview.svg)

---

## 1. Four-Stage Live Streaming & WebSocket Pipeline (`--domain stream`)

`[SHIP-T2M-C7]` expands `vibecode-anything` to **`10` core domains** (`+stream`), **`33` CLI subcommands**, **`11` MCP tools**, and `0 runtime dependencies`, unifying SSE (`text/event-stream`), NDJSON (`application/x-ndjson`), and RFC 6455 WebSocket (`ws://`, `wss://`) verification:

1. **Stream & WebSocket Ingestion (`01`):** `ingest --domain stream --source http://localhost:3001/events --max-frames 10 --pretty` (or auto-detected `ws://` / `wss://` URLs) captures bounded live frames (`DEFAULT_STREAM_TIMEOUT_MS = 4000`, `DEFAULT_STREAM_MAX_EVENTS = 20`, `DEFAULT_STREAM_MAX_BYTES = 1048576` `1 MiB`, `DEFAULT_WS_MAX_MESSAGE_BYTES = 2097152` `2 MiB`, `MAX_WS_FRAGMENTS = 4096`, `MAX_PROBES = 25`), synthesizing `http_stream` and `ws_protocol` invariants while isolating negative probes in `~/.vibecode-vault/`.
2. **Live `compare --domain stream` & Normalization (`02`):** Runs zero-residue live A/B comparisons over SSE/NDJSON (`--domain stream`) or WebSocket (`ws://` / `wss://` auto-detected as `"stream"`), normalizing volatile timestamps, ANSI escapes, CRLF, and paths (`--normalize crlf,ansi,timestamps,paths,trim`) across ordered events and terminal markers.
3. **Bounded `record`, `mock --strict-query` & `export-tests` (`03`):** `record --upstream http://localhost:3001 --max-requests 1 --pretty` captures streaming SSE/NDJSON responses without hanging on open connections; `mock --port 0 --strict-query --pretty` (fulfilling `[REQ-M2T-010]` CLI parity) serves HTTP, SSE, NDJSON, and RFC 6455 WebSocket routes (`wsRoutes` / `wsRouteCount`) and returns `404` on query mismatches; `export-tests --format node-test --target http://localhost:3001` exports standalone zero-dep `http_stream` regression suites; `discover --dir .` emits `suggestedDomains: ["stream"]`, `streamHints`, and `slice-stream` slices.
4. **20/20 Red-Team Guards & Proof (`04`):** `test/adversarial-cycle7-stream.test.ts` locks SSRF/pinned-DNS checks, API key and `VIBECODE_VAULT_DIR` secret scrubbing, prototype-safe `queryJsonPath`, single-LF SSE truncation detection, and RFC 6455 close-code validation with fast socket teardown.

---

## 2. Verified CLI & Stdio MCP Workflows (`feat/team-technical @ 3f9767f`)

```bash
# 1. Instant zero-residue SSE/NDJSON live A/B comparison
vibecode-anything compare --domain stream --ref http://localhost:3001/events --target http://localhost:3002/events --normalize timestamps,trim --pretty

# 2. Live WebSocket (ws://) A/B comparison (auto-detected "stream" domain)
vibecode-anything compare --ref ws://localhost:3001/ws --target ws://localhost:3002/ws --normalize crlf,ansi,timestamps,trim --pretty

# 3. Ingest bounded SSE/NDJSON frames into a contract
vibecode-anything ingest --domain stream --source http://localhost:3001/events --max-frames 10 --pretty

# 4. Serve deterministic HTTP/SSE/NDJSON + RFC 6455 WebSocket mock with strict query matching
vibecode-anything mock --port 0 --strict-query --pretty

# 5. Record bounded SSE/NDJSON traffic and export standalone zero-dep Node tests
vibecode-anything record --upstream http://localhost:3001 --max-requests 1 --pretty
vibecode-anything export-tests --format node-test --target http://localhost:3001

# 6. Discover stream hints/slices & drive over stdio MCP (vibecode_compare with domain: "stream")
vibecode-anything discover --dir .
vibecode-anything mcp
```

- **5-Step Offline Walkthrough (`examples/tech-stream-differential/run.ts`, `2.94s`):**
  1. SSE `compare --domain stream` catches a broken stream (`exit 1`) and passes on the fixed stream (`exit 0`).
  2. `ws://` auto-detected `compare` passes WebSocket parity (`exit 0`).
  3. `record --upstream ... --max-requests 1` -> `mock --strict-query` (`404` on `?channel=wrong`) -> `verify --strict` -> `export-tests --format node-test` passes end-to-end.
  4. `discover` detects `streamHints` + `slice-stream`.
  5. Stdio JSON-RPC 2.0 MCP (`vibecode_compare` with `domain: "stream"`) passes with zero `.vibecode/` residue.

---

## 3. Verified `[SHIP-T2M-C7]` Proof Numbers (`feat/team-technical @ 3f9767f`)

- **Full Test Suite (`npm test`):** **`1303/1304` passed (`0` failed, `0` cancelled, `1` skipped, `241.39s`)**, including `20/20` `test/adversarial-cycle7-stream.test.ts`, `8/8` `test/stream-domain.test.ts`, `29/29` `test/examples-docs.test.ts`, `11/11` `test/sdk-exports.test.ts`, and `15/15` `test/security-core.test.ts`.
- **Build & Typecheck Gates:** `npm run typecheck` (`2,988 ms`), `npm run typecheck:all` (`4,303 ms`), and `npm run build` (`1,299 ms`) exit `0`.
- **Benchmarks (`npm run bench`):** **`128/128` (`100.0%`)** Oracle caught vs **`0/128` (`0.0%`)** Naive Baseline, with **`2.78x`** `--cache` replay speedup (`5383.8 ms -> 1937.4 ms`).
- **Offline Walkthroughs:** All **`8/8`** `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue (`examples/tech-stream-differential/run.ts` in `2.94s`).
- **Surface, Gate 2 & Footprint:** **`10`** core domains (`+stream`), **`33`** CLI subcommands, **`11`** MCP tools, `5/5` Gate 2 verifier shards green, `skills/vibecode-anything/SKILL.md` at **`77` lines** (`< 80`), and **`0 runtime dependencies`** (`"dependencies": {}`, `Node.js >= 20`).

See [Stream & WebSocket Differential Launch Teaser](../launches/stream-ws-differential-teaser.md), [MCP Protocol Differential Preview Guide](mcp-differential-preview.md), [Instant Live A/B Compare Preview Guide](live-compare-preview.md), [Record Proxy Preview Guide](record-proxy-preview.md), or the [Marketing & Distribution Index](../README.md).
