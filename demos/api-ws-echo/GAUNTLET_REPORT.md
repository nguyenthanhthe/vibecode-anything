# Gauntlet Report: `api-ws-echo`

- **Upstream:** [`websockets/websocket-echo-server`](https://github.com/websockets/websocket-echo-server) (`8435492785c5626ed814713e33ca0622222a04d7`, MIT, 17 stars, JavaScript/Node using `ws@^8.22.0`)
- **Target:** `demos/api-ws-echo/target/server.mjs` (zero-dependency Node.js RFC 6455 WebSocket server using only `node:http` and `node:crypto`, 336 lines, 9,818 bytes)
- **Repro command:** `node demos/api-ws-echo/reproduce.mjs` (pass) · `node demos/api-ws-echo/reproduce.mjs --cheat` (anti-cheat proof)
- **Environment:** Windows, Node `v24.14.1`, `vibecode-anything` `0.5.0`

## Summary Metrics

| Check | Exit Code | Passed / Total | Duration | Output Size (Est. Tokens @ ~4 B/tok) |
| --- | ---: | ---: | ---: | ---: |
| `node demos/api-ws-echo/reproduce.mjs` (full clone + `ws` install + 3 phases) | `0` | `6 / 6` | `5,546 ms` (`2,901 ms` setup) | `7,352 B` (~1,838 tok) |
| Phase A — `ingest --domain stream --probes probes.json` (3 visible + 1 vault holdout) | `0` | — | `189 ms` | vault `1,299 B` |
| Phase A — `verify --no-report` (`ws_protocol` + `inv-ws-holdout-neg`) | `0` | `4 / 4` | `203 ms` | `2,600 B` (~650 tok) |
| Phase A — `flake --runs 3` | `0` | `4 / 4` deterministic | `205 ms` | `2,032 B` (~508 tok) |
| Phase B — `lock` + `lock --check` | `0` / `0` | `4 / 4` | `257 ms` | `4,315 B` (~1,079 tok) |
| Phase C — `compare --domain api` (plain HTTP `426 Upgrade Required`) | `0` | `2 / 2` | `433 ms` | `1,485 B` (~371 tok) |
| MCP `vibecode_compare` (`ws://` upstream vs target, default probe) | ok (`true`) | `2 / 2` (1 vis + 1 holdout) | `644 ms` | `2,987 B` wire (`1,564 B` text) |
| `node demos/api-ws-echo/reproduce.mjs --cheat` | `0` (verified catches) | — | `5,677 ms` (`3,083 ms` setup) | `8,872 B` (~2,218 tok) |
| Anti-Cheat 1 — hardcoded lookup-table WS server (`verify --no-report`) | `1` | `3 / 4` (3/3 vis, 0/1 holdout) | `167 ms` | `2,503 B` (~626 tok) |
| Anti-Cheat 2 — `.vibecode/contract.json` tamper (`lock --check`) | `1` | `valid: false` | `147 ms` | `1,307 B` (~327 tok) |

## Verbatim Parity Output (`node demos/api-ws-echo/reproduce.mjs`, exit `0`)

```text
[setup] cloned websockets/websocket-echo-server@8435492785c5 in 2901ms
[ingest] exit=0 invariants=4 holdouts=1 vault=C:\Users\Admin\.vibecode-vault\246ea5c7bca537ad\holdouts.json (1299B) ms=189

--- PHASE A: verify WebSocket contract + vault holdout (exit=0, 203ms, 2600B) ---
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:45:19.920Z",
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
      "id": "inv-ws-echo-text-json-utf8",
      "type": "ws_protocol",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "ws://127.0.0.1:57616/",
        "durationMs": 15,
        "messagesSent": 3,
        "messagesReceived": 3,
        "pongsSent": 0,
        "closeCode": 1000,
        "candidateOutputHash": "7c755164cf650a57f665cb824681fcb9947964f2f7359f2d6ca94e54efd50e56"
      },
      "durationMs": 40
    },
    {
      "id": "inv-ws-echo-extended-16bit",
      "type": "ws_protocol",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "ws://127.0.0.1:57616/echo",
        "durationMs": 3,
        "messagesSent": 1,
        "messagesReceived": 1,
        "pongsSent": 0,
        "closeCode": 1000,
        "candidateOutputHash": "4daeb9ac8be203281aceb5f4511220333686abfde4d2ccd50a49cd156a2e8cf5"
      },
      "durationMs": 3
    },
    {
      "id": "inv-ws-echo-burst",
      "type": "ws_protocol",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "ws://127.0.0.1:57616/burst",
        "durationMs": 3,
        "messagesSent": 3,
        "messagesReceived": 3,
        "pongsSent": 0,
        "closeCode": 1000,
        "candidateOutputHash": "b9560bdca9b5b5321b825c026c2fbc0288e4b2ae21ca741929d60772d9c82357"
      },
      "durationMs": 4
    },
    {
      "id": "inv-ws-holdout-neg",
      "type": "ws_protocol",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "ws://127.0.0.1:57616/",
        "durationMs": 2,
        "messagesSent": 1,
        "messagesReceived": 1,
        "pongsSent": 0,
        "closeCode": 1000,
        "candidateOutputHash": "3cda28614372ab2c20cdbcc4c53a19f7b0e8a651f82d7b8dcfa6fad32e4f470d"
      },
      "durationMs": 4
    }
  ]
}
[flake] exit=0 deterministicPass=4/4 hasFlakes=false (205ms, 2032B)
[lock] exit=0 (257ms, 4315B) | lock --check valid=true

--- PHASE C: live HTTP 426 compare (exit=0, 433ms, 1485B) ---
{
  "ok": true,
  "summary": {
    "total": 2,
    "visible": 2,
    "holdouts": 0,
    "passed": 2,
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
[wire-check] HTTP 426 content-type="text/plain" body="Upgrade Required" matches upstream

[PARITY OK] 6/6 invariants passed (ws+vault=4/4 [holdouts=1], http-426-compare=2/2)
```

## Verbatim Anti-Cheat Proofs (`node demos/api-ws-echo/reproduce.mjs --cheat`)

### Proof 1 — Overfit Lookup-Table WebSocket Server (`verify` exit `1`)

A cheating WebSocket server hardcoding ONLY the 7 exact visible payloads (and replying `{"error":"unseen_input"}` to anything else) passes **100% (3/3) of visible invariants** and fails the redacted external `~/.vibecode-vault/` holdout (`inv-ws-holdout-neg`):

```text
--- ANTI-CHEAT 1: overfit lookup-table WS server (exit=1, 167ms, 2503B) ---
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:45:25.797Z",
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
    { "id": "inv-ws-echo-text-json-utf8", "type": "ws_protocol", "status": "pass", "score": 1 },
    { "id": "inv-ws-echo-extended-16bit", "type": "ws_protocol", "status": "pass", "score": 1 },
    { "id": "inv-ws-echo-burst", "type": "ws_protocol", "status": "pass", "score": 1 },
    {
      "id": "inv-ws-holdout-neg",
      "type": "ws_protocol",
      "severity": "hard",
      "status": "fail",
      "score": 0,
      "failures": [
        "Holdout WebSocket negative/boundary probe"
      ],
      "metrics": {
        "redacted": true
      },
      "durationMs": 5
    }
  ]
}
```

### Proof 2 — Contract Tamper (`lock --check` exit `1`)

```text
--- ANTI-CHEAT 2: contract tamper via lock --check (exit=1, 147ms, 1307B) ---
{
  "exists": true,
  "valid": false,
  "contractTampered": true,
  "sourceChanged": false,
  "currentContractSha256": "9476313a5e9e5941fbff7c828fb73b04b9ebe2b0a3d0b50376d83fde7ee4fa6a",
  "lockedContractSha256": "d4f08f01a1f07e20117967bae871b05f4d9e0f0cda93cfee53eb804af108d5a0",
  "currentSourceFingerprint": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "lockedSourceFingerprint": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "issues": [
    "Contract tamper detected: .vibecode\\contract.json SHA-256 (9476313a5e9e) does not match locked SHA-256 (d4f08f01a1f0)."
  ]
}

[ANTI-CHEAT VERIFIED] Overfit WS server (3/3 visible pass, 1/1 vault holdout fail, exit 1) & contract tamper (exit 1) caught.
```

## Key `vibecode-anything` Bugs Surfaced by This Repo

1. **`--flow <array>` silently dropped in `--domain stream` (`src/ingestors/stream.ts:2058-2079`):** Passing a JSON array of flows (documented in `skills/vibecode-anything/SKILL.md:20`) fails `!Array.isArray(options.flow)` with **zero error and zero warning**, silently falling back to the default `{"type":"ping"}` probe (`invariants: 2, holdouts: 1`). Switching to `--probes probes.json` was required to preserve all 3 flows.
2. **`--flow` ignores `path` field (`src/ingestors/stream.ts:2069`):** Only `options.flow.startPath` is read; `options.flow.path` is silently ignored.
3. **`HOLDOUT_OVERFIT_SUSPECTED` threshold unreachable with 1 WS holdout (`src/core/anti-cheat.ts:454`):** Because `synthesizeVerifiedWsHoldout` only synthesizes 1 holdout (`inv-ws-holdout-neg`), `holdoutTotal >= 2` is never satisfied — so even when our lookup-table server passed 3/3 visible (100%) and failed 1/1 holdout (0%), `antiCheat.status` reported `"clean"` (though `gate` properly failed with exit `1`).
4. **Plain-text HTTP 426 body & headers unchecked (`src/ingestors/api-repo.ts:1584-1598`):** Auto-probed `compare --domain api` on plain-text `426 Upgrade Required` only checks `status: 426`, omitting `bodyExact` and `content-type`.
5. **MCP dual serialization (`src/mcp/server.ts:799-805`):** Calling `vibecode_compare` over stdio MCP returned `2,987 B` on the wire for a `1,564 B` response because `textResult()` duplicates the full JSON payload in both `content[0].text` (pretty-printed) and `structuredContent`.
