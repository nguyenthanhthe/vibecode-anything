# Launch Teaser: Zero-Dep Streaming & WebSocket Differential Engine (`Preview · feat/team-technical @ 3f9767f`)

> [!IMPORTANT]
> **Preview Notice (`Preview · feat/team-technical @ 3f9767f`):** The `--domain stream` (`http_stream`, `ws_protocol`) differential engine and `mock --strict-query` (`[SHIP-T2M-C7]`) are live on `origin/feat/team-technical` (`3f9767f`) and are **not yet merged** into `master`. Try them directly on `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/tech-stream-differential/run.ts
vibecode-anything compare --domain stream --ref http://localhost:3001/events --target http://localhost:3002/events --normalize timestamps,trim --pretty
```

![Stream & WebSocket Differential Engine preview diagram](../../assets/stream-ws-differential-preview.svg)

---

## Changelog Spotlight (`[SHIP-T2M-C7]`)

> **Differential verification for SSE, NDJSON, and RFC 6455 WebSockets — zero runtime dependencies, bounded capture, and `mock --strict-query`.**

Streaming LLM tokens, live progress endpoints, and WebSocket feeds break in ways plain HTTP status checks miss: single-LF SSE truncation, missing terminal events, volatile timestamps masking payload drift, open-stream recording hangs, and unvalidated WebSocket close codes.

`vibecode-anything compare --domain stream` (`Preview · feat/team-technical @ 3f9767f`, `0` runtime dependencies) verifies live SSE (`text/event-stream`), NDJSON (`application/x-ndjson`), and auto-detected `ws://` / `wss://` endpoints in one pass:

```bash
vibecode-anything compare --ref ws://localhost:3001/ws --target ws://localhost:3002/ws --normalize crlf,ansi,timestamps,trim --pretty
vibecode-anything mock --port 0 --strict-query --pretty
```

1. **Bounded Stream Capture & Auto-Detection:** `ingest --domain stream --source ... --max-frames 10 --pretty` and `record --upstream ... --max-requests 1 --pretty` capture SSE/NDJSON and WebSocket frames under explicit bounds (`4000 ms`, `20` events, `1 MiB` SSE, `2 MiB` WS, `4096` fragments) without hanging.
2. **Deterministic Mock (`--strict-query`) & Export:** `mock --port 0 --strict-query --pretty` (`[REQ-M2T-010]` CLI parity) serves HTTP, SSE, NDJSON, and RFC 6455 WebSockets (`404` on query mismatch), while `export-tests --format node-test` emits standalone zero-dep `http_stream` tests and `discover` surfaces `streamHints` + `slice-stream`.
3. **20/20 Adversarial Stream & WS Red-Team Locks:** Covers SSRF/pinned-DNS guards, API key & `VIBECODE_VAULT_DIR` secret scrubbing, prototype-safe `queryJsonPath`, single-LF SSE truncation detection, and RFC 6455 close-code validation with fast socket teardown.

### Verified Proof (`feat/team-technical @ 3f9767f`)

- **`1303/1304` `npm test` (`0` failed, `0` cancelled, `1` skipped)**, including `20/20` `test/adversarial-cycle7-stream.test.ts`, `8/8` `test/stream-domain.test.ts`, and `5/5` Gate 2 verifier shards green.
- **`128/128` (`100.0%`)** benchmark mutants caught vs **`0/128` (`0.0%`)** Naive Baseline, with **`2.78x`** `--cache` replay speedup.
- **Offline walkthroughs:** All **`8/8`** `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue (`examples/tech-stream-differential/run.ts` in `2.94s`).
- **Surface & footprint:** `10` core domains (`+stream`), `33` CLI subcommands, `11` MCP tools, `77`-line `SKILL.md`, and `0 runtime dependencies` (`Node.js >= 20`).

---

## Ready-to-Post Social Snippet

Verifying an AI SSE stream, NDJSON feed, or WebSocket service rewrite? `vibecode-anything compare --domain stream` (`Preview · feat/team-technical @ 3f9767f`, not yet merged to `master`) A/B-compares live streams and RFC 6455 WebSockets with `0 runtime dependencies`:

- Auto-detects `ws://`/`wss://` + SSE `text/event-stream` & NDJSON (`--normalize crlf,ansi,timestamps,paths,trim`)
- Bounded `record --max-requests 1` stream capture + `mock --port 0 --strict-query` (`[REQ-M2T-010]`) + `export-tests` + `discover` `streamHints`
- `20/20` adversarial stream/WS red-team locks (SSRF/DNS pin, `VIBECODE_VAULT_DIR` scrubbing, single-LF SSE truncation, prototype-safe `queryJsonPath`)
- `1303/1304` `npm test` (`0` failed), `8/8` `examples/tech-*` (`2.94s`), and `128/128` vs `0/128` (`2.78x` `--cache`)

Full walkthrough: see [Stream & WebSocket Differential Preview Guide](../guides/stream-ws-differential-preview.md) and [Marketing & Distribution Index](../README.md).
