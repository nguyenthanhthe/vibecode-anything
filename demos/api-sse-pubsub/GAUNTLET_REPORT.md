# Gauntlet Report: `api-sse-pubsub`

- **Upstream:** [`triblondon/node-sse-pubsub`](https://github.com/triblondon/node-sse-pubsub) (`249b2c71989eabd692c6f73edb082a557bea2e85`, `v1.4.5`, MIT, 72 stars, JavaScript/Node `demo/server.js` using `express@4.17.1`)
- **Target:** `demos/api-sse-pubsub/target/server.py` (zero-dependency Python 3 `http.server.ThreadingHTTPServer`, 260 lines, 9,205 bytes)
- **Repro command:** `node demos/api-sse-pubsub/reproduce.mjs` (pass) · `node demos/api-sse-pubsub/reproduce.mjs --cheat` (anti-cheat proof)
- **Environment:** Windows, Node `v24.14.1`, Python `3.14.4`, `vibecode-anything` `0.6.0` (`33b4138`)

## Summary Metrics (`v0.6.0` vs `v0.5.0`)

| Check | Exit Code | Passed / Total | Duration (`v0.6.0`) | Output Size (`v0.6.0`) | `v0.5.0` Size | Delta |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node demos/api-sse-pubsub/reproduce.mjs` (full clone + express install + 2 phases) | `0` | `8 / 8` | `10,013 ms` (`4,991 ms` setup) | `1,378 B` (~345 tok) | `7,326 B` | `-81.2%` |
| Phase A — `ingest --domain stream --probes probes.json` (`ch1` first, 2 visible + 2 holdouts) | `0` | — | `1,344 ms` | vault `1,892 B` | vault `1,853 B` | `+2.1%` |
| Phase A — `verify` (compact stdout, no `--no-report`, 2 redacted holdouts) | `0` | `4 / 4` | `1,804 ms` | `336 B` (`last-report.json`: `2,178 B`) | `2,717 B` | `-87.6%` |
| Phase B — `compare --domain api` (`/`, `/nonexistent`, `/stream/unknown` + 404 holdout) | `0` | `4 / 4` | `209 ms` | `435 B` | `1,958 B` | `-77.8%` |
| `node demos/api-sse-pubsub/reproduce.mjs --cheat` | `0` (verified catch) | — | `9,346 ms` (`2,894 ms` setup) | `1,027 B` (~257 tok) | `6,204 B` | `-83.4%` |
| Anti-Cheat — wildcard SSE stub (`verify`, compact failing `results[]` = 1) | `1` | `3 / 4` | `1,264 ms` | `593 B` | `2,606 B` | `-77.2%` |
| Generated `report.html` files (default, without `--no-report`) | — | — | — | **`0`** | — | removed |

> Total parity increased from `7/7` (`v0.5.0`) to **`8/8`** (`v0.6.0`) because `compare --domain api` now automatically synthesizes a negative 404 holdout (`inv-api-holdout-404`).

## Verbatim Parity Output (`node demos/api-sse-pubsub/reproduce.mjs`, exit `0`)

```text
[setup] cloned triblondon/node-sse-pubsub@249b2c71989e in 4991ms
[ingest] exit=0 invariants=4 holdouts=2 vault=C:\Users\Admin\.vibecode-vault\c3726869162d8330\holdouts.json (1892B) ms=1344

--- PHASE A: verify SSE stream contract + vault holdouts (exit=0, 1804ms, 336B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:44:13.757Z","passed":4,"total":4,"parity":1,"compositeScore":1,"hard":{"passed":4,"failed":0,"skipped":0,"evaluated":4,"total":4,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[]}
[holdouts] passing redacted=2/2 (last-report.json=2178B)

--- PHASE B: live HTTP compare (exit=0, 209ms, 435B) ---
{"ok":true,"command":"compare","domain":"api","ref":"http://127.0.0.1:49181","target":"http://127.0.0.1:62345","saved":false,"normalize":[],"durationMs":73,"summary":{"total":4,"visible":3,"holdouts":1,"passed":4,"failed":0,"warned":0,"skipped":0,"parity":1,"compositeScore":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"warnings":[],"results":[]}
[wire-check] 404 cache-control="private, no-store" body="Not found" matches upstream
[report-html] count=0

[PARITY OK] 8/8 invariants passed (stream+vault=4/4 [holdouts=2], http-compare=4/4 [holdouts=1])
```

## Verbatim Anti-Cheat Proof (`node demos/api-sse-pubsub/reproduce.mjs --cheat`, exit `0`)

A wildcard stub server emitting `200 text/event-stream` (`event: myEvent`, `data: {"newVal":1}`) on every path passes **2/2 visible SSE probes** (`/stream/ch1`, `/stream/ch2`, verified via `.vibecode/last-report.json`) plus **1 redacted passing stream holdout**, and is caught by the negative boundary vault holdout (`inv-stream-holdout-neg`, redacted, `exit=1`). In `v0.6.0`, compact default stdout prints only the 1 failing invariant (`593 B` vs `2,606 B` in `v0.5.0`):

```text
--- ANTI-CHEAT: wildcard SSE stub (exit=1, 1264ms, 593B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:44:23.328Z","passed":3,"total":4,"parity":0.75,"compositeScore":0.75,"hard":{"passed":3,"failed":1,"skipped":0,"evaluated":4,"total":4,"parity":0.75},"gate":{"passed":false,"status":"fail","exitCode":1,"reasons":["Hard behavioral parity 75.0% < required 100.0%"]},"nextAction":"fix_hard_invariants_first","antiCheat":{"status":"clean","reasons":[]},"results":[{"id":"inv-stream-holdout-neg","type":"http","severity":"hard","status":"fail","score":0,"failures":["Holdout stream boundary probe"],"metrics":{"redacted":true},"durationMs":12}]}

[report-html] count=0
[ANTI-CHEAT VERIFIED] Wildcard stub passed 2/2 visible SSE probes (+1 redacted passing holdout) but was caught by 1 redacted vault holdout(s) (exit 1).
```

## Wave 1 Bug Status in `v0.6.0`

- **FIXED — SSE keepalive `data: \n\n` flake (`src/ingestors/stream.ts:878-885, 2197-2199`):** Bare SSE keepalive frames without an explicit `event:` header are skipped and `ignoreEmptyKeepalives: true` is set automatically. Removed the Phase 1 workaround ordering `ch2` before `ch1` (`ch1` with 3s ping interval is now probed first).
- **FIXED — `--domain api` incremental SSE probing (`src/ingestors/api-repo.ts:1440-1474`):** Probing `GET /stream/ch2` with `format: "sse", maxEvents: 1, timeoutMs: 6000` under `--domain api` now exits `0` (`invariants: 2, visibleInvariants: 1, holdouts: 1`) instead of aborting.
- **FIXED — Plain-text `404` `bodyExact` (`src/ingestors/api-repo.ts`):** `ingest`/`compare --domain api` on `/nonexistent` now emits `{"status":404,"bodyExact":"Not found"}`.
- **FIXED — Passing holdout URL leak (`src/core/parity.ts`):** Both passing vault holdouts in Phase A `.vibecode/last-report.json` (and the 1 passing holdout in `--cheat`) emit strictly `{"redacted":true}`.
- **PARTIALLY FIXED / OPEN (P1) — SSE 2-sample volatility diff caps 2nd probe timeout at `1500 ms` (`src/ingestors/stream.ts:2212, 2239`):**
  - Auto-probing SSE without explicit `expected.orderedEvents` strips volatile `newVal` in 6/8 trials (`{"event":"myEvent","jsonSchema":{"type":"object","required":["newVal"],"properties":{"newVal":{"type":"integer"}}}}`).
  - However, line `2212` runs the 2nd stability sample `obs2` with `Math.min(timeoutMs, 1500)` even when the probe specifies `timeoutMs: 6000`. On `node-sse-pubsub` (random publisher every `150–549 ms` split 50/50 across `ch1`/`ch2`, mean `700 ms`/channel), **2 of 8 trials (25%)** timed out `obs2` with 0 events, hit `if (!e2) continue;` (`src/ingestors/stream.ts:2239`) silently with zero warnings, and froze random `jsonSubset` values:
    ```text
    SSE trial 2 KEPT jsonSubset: [["inv-sse-ch2",{"newVal":383}]]
    SSE trial 3 KEPT jsonSubset: [["inv-sse-ch1",{"newVal":475}]]
    SSE auto-probe summary: stripped=6 keptSubset=2
    ```
  - Explicit schema-only `expected.orderedEvents` is retained in `reproduce.mjs` solely to avoid this 25% upstream-timeout flake until `src/ingestors/stream.ts:2212` honors `timeoutMs` (and warns/strips when `obs2` returns empty on an infinite stream).
- **OPEN (low) — Identical hash across schema-only SSE probes (`src/core/anti-cheat.ts`):** On the wildcard stub, `antiCheat.status` remains `"clean"` (though `gate` properly fails with `exit=1` due to `inv-stream-holdout-neg`) because both explicit schema-only SSE probes lack distinct `referenceOutputHash` values and share the same signature.
