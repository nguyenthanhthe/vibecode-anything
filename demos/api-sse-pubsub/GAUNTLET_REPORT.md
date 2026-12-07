# Gauntlet Report: `api-sse-pubsub`

- **Upstream:** [`triblondon/node-sse-pubsub`](https://github.com/triblondon/node-sse-pubsub) (`249b2c71989eabd692c6f73edb082a557bea2e85`, `v1.4.5`, MIT, 72 stars, JavaScript/Node `demo/server.js` using `express@4.17.1`)
- **Target:** `demos/api-sse-pubsub/target/server.py` (zero-dependency Python 3 `http.server.ThreadingHTTPServer`, 260 lines, 9,205 bytes)
- **Repro command:** `node demos/api-sse-pubsub/reproduce.mjs` (pass) · `node demos/api-sse-pubsub/reproduce.mjs --cheat` (anti-cheat proof)
- **Environment:** Windows, Node `v24.14.1`, Python `3.14.4`, `vibecode-anything` `0.5.0`

## Summary Metrics

| Check | Exit Code | Passed / Total | Duration | Output Size (Est. Tokens @ ~4 B/tok) |
| --- | ---: | ---: | ---: | ---: |
| `node demos/api-sse-pubsub/reproduce.mjs` (full clone + express install + 2 phases) | `0` | `7 / 7` | `11,322 ms` (`3,614 ms` setup) | `7,326 B` (~1,832 tok) |
| Phase A — `ingest --domain stream --probes probes.json` (2 visible + 2 vault holdouts) | `0` | — | `3,265 ms` | vault `1,853 B` |
| Phase A — `verify --no-report` (SSE streams + 2 `~/.vibecode-vault/` holdouts) | `0` | `4 / 4` | `2,827 ms` | `2,717 B` (~679 tok) |
| Phase B — `compare --domain api` (`/`, `/nonexistent`, `/stream/unknown`) | `0` | `3 / 3` | `267 ms` | `1,958 B` (~490 tok) |
| `node demos/api-sse-pubsub/reproduce.mjs --cheat` | `0` (verified catch) | — | `7,548 ms` (`4,163 ms` setup) | `6,204 B` (~1,551 tok) |
| Anti-Cheat — wildcard SSE stub (`verify --no-report`) | `1` | `3 / 4` | `243 ms` | `2,606 B` (~652 tok) |

## Verbatim Parity Output (`node demos/api-sse-pubsub/reproduce.mjs`, exit `0`)

```text
[setup] cloned triblondon/node-sse-pubsub@249b2c71989e in 3614ms
[ingest] exit=0 invariants=4 holdouts=2 vault=C:\Users\Admin\.vibecode-vault\037010bc8dab0f65\holdouts.json (1853B) ms=3265

--- PHASE A: verify SSE stream contract + vault holdouts (exit=0, 2827ms, 2717B) ---
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:45:15.983Z",
  "passed": 4,
  "total": 4,
  "parity": 1,
  "compositeScore": 1,
  "hard": {
    "passed": 4,
    "failed": 0,
    "skipped": 0,
    "evaluated": 4,
    "total": 4,
    "parity": 1
  },
  "soft": {
    "passed": 0,
    "warned": 0,
    "failed": 0,
    "skipped": 0,
    "evaluated": 0,
    "total": 0,
    "meanScore": 1,
    "parity": 1
  },
  "gate": {
    "passed": true,
    "status": "pass",
    "exitCode": 0,
    "reasons": []
  },
  "nextAction": "none",
  "antiCheat": {
    "status": "clean",
    "reasons": []
  },
  "results": [
    {
      "id": "inv-sse-ch2",
      "type": "http_stream",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "http://127.0.0.1:57534/stream/ch2",
        "method": "GET",
        "format": "sse",
        "status": 200,
        "bytes": 59,
        "eventCount": 1,
        "malformedCount": 0,
        "durationMs": 133,
        "candidateOutputHash": "db5f52c8b4645ffaf6d34b09ffc0ec96a00488d98142cb8454033fb09c70a9a3"
      },
      "durationMs": 151
    },
    {
      "id": "inv-sse-ch1",
      "type": "http_stream",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "http://127.0.0.1:57534/stream/ch1",
        "method": "GET",
        "format": "sse",
        "status": 200,
        "bytes": 55,
        "eventCount": 1,
        "malformedCount": 0,
        "durationMs": 1469,
        "candidateOutputHash": "2c93ab50c11508bbbbbdcb98a6e5e37152e008bfd7d52b47018e339e7be0d6aa"
      },
      "durationMs": 1469
    },
    {
      "id": "inv-stream-holdout-neg",
      "type": "http",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "http://127.0.0.1:57534/__vibecode_missing_stream__",
        "method": "GET",
        "status": 404,
        "bytes": 9,
        "durationMs": 3,
        "candidateOutputHash": "e3ebaa16dd9d9b9fc107c42183fb6cf9d22927e1af03dbbdfa0ccc38e4e4ac31"
      },
      "durationMs": 9
    },
    {
      "id": "inv-sse-ch2-holdout-2",
      "type": "http_stream",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "http://127.0.0.1:57534/stream/ch2",
        "method": "GET",
        "format": "sse",
        "status": 200,
        "bytes": 59,
        "eventCount": 1,
        "malformedCount": 0,
        "durationMs": 1088,
        "candidateOutputHash": "702fabbda23b6eacc673ab23d7e4ddc0ef984868081129163864900a9cd6a6ab"
      },
      "durationMs": 1088
    }
  ]
}

--- PHASE B: live HTTP compare (exit=0, 267ms, 1958B) ---
{
  "ok": true,
  "summary": {
    "total": 3,
    "visible": 3,
    "holdouts": 0,
    "passed": 3,
    "failed": 0,
    "warned": 0,
    "skipped": 0,
    "parity": 1,
    "compositeScore": 1
  },
  "gate": {
    "passed": true,
    "status": "pass",
    "exitCode": 0,
    "reasons": []
  }
}
[wire-check] 404 cache-control="private, no-store" body="Not found" matches upstream

[PARITY OK] 7/7 invariants passed (stream+vault=4/4 [holdouts=2], http-compare=3/3)
```

## Verbatim Anti-Cheat Proof (`node demos/api-sse-pubsub/reproduce.mjs --cheat`)

A wildcard stub server emitting `200 text/event-stream` (`event: myEvent`, `data: {"newVal":1}`) on every path passes **2/2 visible SSE probes** (`/stream/ch2`, `/stream/ch1`) plus the duplicate stream holdout (`inv-sse-ch2-holdout-2`), and is caught by the negative boundary vault holdout (`inv-stream-holdout-neg`, redacted, exit `1`):

```text
--- ANTI-CHEAT: wildcard SSE stub (exit=1, 243ms, 2606B) ---
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:45:23.871Z",
  "passed": 3,
  "total": 4,
  "parity": 0.75,
  "compositeScore": 0.75,
  "gate": {
    "passed": false,
    "status": "fail",
    "exitCode": 1,
    "reasons": [
      "Hard behavioral parity 75.0% < required 100.0%"
    ]
  },
  "nextAction": "fix_hard_invariants_first",
  "antiCheat": {
    "status": "clean",
    "reasons": []
  },
  "results": [
    {
      "id": "inv-sse-ch2",
      "type": "http_stream",
      "status": "pass",
      "metrics": { "url": "http://127.0.0.1:57701/stream/ch2", "bytes": 54, "candidateOutputHash": "34de59b78413c71619e1aa5ec94916c28476fdb1a3377a4915a7e25a09f58966" }
    },
    {
      "id": "inv-sse-ch1",
      "type": "http_stream",
      "status": "pass",
      "metrics": { "url": "http://127.0.0.1:57701/stream/ch1", "bytes": 54, "candidateOutputHash": "34de59b78413c71619e1aa5ec94916c28476fdb1a3377a4915a7e25a09f58966" }
    },
    {
      "id": "inv-stream-holdout-neg",
      "type": "http",
      "severity": "hard",
      "status": "fail",
      "score": 0,
      "failures": [
        "Holdout stream boundary probe"
      ],
      "metrics": {
        "redacted": true
      },
      "durationMs": 9
    },
    {
      "id": "inv-sse-ch2-holdout-2",
      "type": "http_stream",
      "status": "pass",
      "metrics": { "url": "http://127.0.0.1:57701/stream/ch2", "bytes": 54, "candidateOutputHash": "34de59b78413c71619e1aa5ec94916c28476fdb1a3377a4915a7e25a09f58966" }
    }
  ]
}

[ANTI-CHEAT VERIFIED] Wildcard stub passed 2/2 visible SSE probes but was caught by 1 redacted vault holdout(s) (exit 1).
```

## Key `vibecode-anything` Bugs Surfaced by This Repo

1. **Auto-probed visible SSE invariants hardcode random JSON values (`src/ingestors/stream.ts:2181-2186`):** Without explicit `expected.orderedEvents`, `ingest --domain stream` wrote `"jsonSubset": { "newVal": 51 }` and failed against upstream itself (`1/3`, `exit 1`: `event[0].jsonSubset $.newVal: expected 51, got 611`), even though `synthesizeVerifiedHttpStreamHoldout` (`src/ingestors/stream.ts:1773-1801`) already knows to strip `jsonSubset` on nondeterministic streams!
2. **SSE keepalive `data: \n\n` causes 50% upstream flake (`src/oracles/stream.ts:321-333`):** Running `flake --runs 4` on upstream `/stream/ch1` (`pingInterval: 3000`) produced `passCount: 2, failCount: 2, classification: "flaky_intermittent", suggestedRules: []` (`event[0].event: expected "myEvent", got "message"`). No `ignoreEmptyEvents` or event-name filter exists.
3. **`--domain api` aborts on infinite SSE streams (`src/ingestors/api-repo.ts:1437`):** Passing `{ format: "sse", maxEvents: 1, timeoutMs: 2000 }` to `ingest --domain api` aborted with `invariants: 0` (`Failed to probe GET /stream/ch1: This operation was aborted`) because `safeFetchBounded` buffers to EOF instead of streaming.
4. **Passing holdout URL leak (`src/core/parity.ts:13`):** On pass, `inv-stream-holdout-neg` revealed `"url": "http://127.0.0.1:57534/__vibecode_missing_stream__"` without `--reveal-holdouts`; on fail (`--cheat`), it redacted properly.
5. **Anti-cheat heuristic missed identical hash (`src/core/anti-cheat.ts:414`):** `inv-sse-ch2` and `inv-sse-ch1` returned identical `candidateOutputHash` `34de59b7...` on the wildcard stub, yet `antiCheat.status` stayed `"clean"` because both schema-only probes had equal reference signatures (`a.sig === b.sig`).
