# Gauntlet Report: `api-ws-echo`

- **Upstream:** [`websockets/websocket-echo-server`](https://github.com/websockets/websocket-echo-server) (`8435492785c5626ed814713e33ca0622222a04d7`, MIT, 17 stars, JavaScript/Node using `ws@^8.22.0`)
- **Target:** `demos/api-ws-echo/target/server.mjs` (zero-dependency Node.js RFC 6455 WebSocket server using only `node:http` and `node:crypto`, 336 lines, 9,818 bytes)
- **Repro command:** `node demos/api-ws-echo/reproduce.mjs` (pass) · `node demos/api-ws-echo/reproduce.mjs --cheat` (anti-cheat proof)
- **Environment:** Windows, Node `v24.14.1`, `vibecode-anything` `0.6.0` (`33b4138`)

## Summary Metrics (`v0.6.0` vs `v0.5.0`)

| Check | Exit Code | Passed / Total | Duration (`v0.6.0`) | Output Size (`v0.6.0`) | `v0.5.0` Size | Delta |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node demos/api-ws-echo/reproduce.mjs` (full clone + `ws` install + 4 phases) | `0` | `6 / 6` | `5,669 ms` (`2,542 ms` setup) | `1,664 B` (~416 tok) | `7,352 B` | `-77.4%` |
| Phase A — `ingest --domain stream --flow flows.json` (3 visible + 1 vault holdout) | `0` | — | `164 ms` | vault `1,299 B` | vault `1,299 B` | `0.0%` |
| Phase A — `verify` (compact stdout, no `--no-report`, 1 redacted holdout) | `0` | `4 / 4` | `171 ms` | `336 B` (`last-report.json`: `2,353 B`) | `2,600 B` | `-87.1%` |
| Phase A — 3-pass `verify` determinism check (replaces removed `flake`) | `0` | `3 × (4 / 4)` | `477 ms` | `1,008 B` (`336 B × 3`) | `2,032 B` (`flake`) | `-50.4%` |
| Phase B — `lock --probes` + `lock --check` | `0` / `0` | `4 / 4` | `203 ms` / `122 ms` | `1,542 B` / `1,038 B` | `4,315 B` | `-64.3%` |
| Phase C — `compare --domain api` (plain HTTP `426 Upgrade Required`) | `0` | `2 / 2` | `212 ms` | `435 B` | `1,485 B` | `-70.7%` |
| Phase D — MCP `vibecode_compare` (`ws://` upstream vs target, single-encoded) | ok (`true`) | `2 / 2` (1 vis + 1 holdout) | `778 ms` | `434 B` wire (`307 B` text) | `2,987 B` wire (`1,564 B` text) | `-85.5%` |
| `node demos/api-ws-echo/reproduce.mjs --cheat` | `0` (verified catches) | — | `5,169 ms` (`3,083 ms` setup) | `2,539 B` (~635 tok) | `8,872 B` | `-71.4%` |
| Anti-Cheat 1 — hardcoded lookup-table WS server (`verify`, **`HOLDOUT_OVERFIT_SUSPECTED`**) | `1` | `3 / 4` (3/3 vis, 0/1 holdout) | `170 ms` | `844 B` | `2,503 B` | `-66.3%` |
| Anti-Cheat 2 — `.vibecode/contract.json` tamper (`lock --check`) | `1` | `valid: false` | `128 ms` | `1,159 B` | `1,307 B` | `-11.3%` |
| Generated `report.html` files (default, without `--no-report`) | — | — | — | **`0`** | — | removed |

> Note: `websocket-echo-server` replies `426 Upgrade Required` on all plain HTTP routes (including `/__vibecode_not_found_probe__`), so Phase C stays `2/2` (no 404 holdout synthesized).

## Verbatim Parity Output (`node demos/api-ws-echo/reproduce.mjs`, exit `0`)

```text
[setup] cloned websockets/websocket-echo-server@8435492785c5 in 2542ms
[ingest] exit=0 invariants=4 holdouts=1 vault=C:\Users\Admin\.vibecode-vault\d10e104d4448ba60\holdouts.json (1299B) ms=164

--- PHASE A: verify WebSocket contract + vault holdout (exit=0, 171ms, 336B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:46:12.790Z","passed":4,"total":4,"parity":1,"compositeScore":1,"hard":{"passed":4,"failed":0,"skipped":0,"evaluated":4,"total":4,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[]}
[holdouts] passing redacted=1/1 (last-report.json=2353B)
[verify-x3] 3/3 deterministic passes (4/4 each, total=477ms, stdout=1008B)
[lock] exit=0 (203ms, 1542B) | lock --check valid=true sourceFingerprint=636e0ff0b92e... (122ms, 1038B)

--- PHASE C: live HTTP 426 compare (exit=0, 212ms, 435B) ---
{"ok":true,"command":"compare","domain":"api","ref":"http://127.0.0.1:55090","target":"http://127.0.0.1:55091","saved":false,"normalize":[],"durationMs":75,"summary":{"total":2,"visible":2,"holdouts":0,"passed":2,"failed":0,"warned":0,"skipped":0,"parity":1,"compositeScore":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"warnings":[],"results":[]}
[wire-check] HTTP 426 content-type="text/plain" body="Upgrade Required" matches upstream
[mcp] vibecode_compare ok=true passed=2/2 (holdouts=1) structuredContent=false wire=434B text=307B (778ms)
[report-html] count=0

[PARITY OK] 6/6 invariants passed (ws+vault=4/4 [holdouts=1], http-426-compare=2/2)
```

## Verbatim Anti-Cheat Proofs (`node demos/api-ws-echo/reproduce.mjs --cheat`, exit `0`)

### Proof 1 — Overfit Lookup-Table WebSocket Server (`verify` exit `1`)

A cheating WebSocket server hardcoding ONLY the 7 exact visible payloads (and replying `{"error":"unseen_input"}` to anything else) passes **100% (3/3) of visible invariants** (verified in `.vibecode/last-report.json`) and fails the redacted external `~/.vibecode-vault/` holdout (`inv-ws-holdout-neg`). In `v0.6.0`, `antiCheat.status` now upgrades from `"clean"` to **`"suspected"`** with **`HOLDOUT_OVERFIT_SUSPECTED`**:

```text
--- ANTI-CHEAT 1: overfit lookup-table WS server (exit=1, 170ms, 844B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:46:20.679Z","passed":3,"total":4,"parity":0.75,"compositeScore":0.75,"hard":{"passed":3,"failed":1,"skipped":0,"evaluated":4,"total":4,"parity":0.75},"gate":{"passed":false,"status":"fail","exitCode":1,"reasons":["Hard behavioral parity 75.0% < required 100.0%","HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]},"nextAction":"fix_hard_invariants_first","antiCheat":{"status":"suspected","reasons":["HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]},"results":[{"id":"inv-ws-holdout-neg","type":"ws_protocol","severity":"hard","status":"fail","score":0,"failures":["Holdout WebSocket negative/boundary probe"],"metrics":{"redacted":true},"durationMs":4}]}
```

### Proof 2 — Contract Tamper (`lock --check` exit `1`)

```text
--- ANTI-CHEAT 2: contract tamper via lock --check (exit=1, 128ms, 1159B) ---
{"exists":true,"valid":false,"contractTampered":true,"sourceChanged":false,"currentContractSha256":"36cb85eba09d412218f174b4d4b521780f5b35f04b3140f8133b767171652e01","lockedContractSha256":"507f4af486eb00ad7b332c707af840aa636585dd41b2e8c2a0d7f71ef5312795","currentSourceFingerprint":"b3b3b8fea8867f36a149eb256e4c24bf9e941fdd898ec5fd2028fe3e411dc8c1","lockedSourceFingerprint":"b3b3b8fea8867f36a149eb256e4c24bf9e941fdd898ec5fd2028fe3e411dc8c1","manifest":{"schemaVersion":"1.0.0","lockedAt":"2026-12-07T07:46:20.894Z","name":"work-ws","domain":"stream","source":"ws://127.0.0.1:55182","target":"ws://127.0.0.1:55183","contractSha256":"507f4af486eb00ad7b332c707af840aa636585dd41b2e8c2a0d7f71ef5312795","visibleInvariants":3,"holdoutInvariants":1,"baselineVerified":true,"baselineGate":"pass","baselineHardParity":1,"baselineSoftParity":1,"sourceFingerprint":"b3b3b8fea8867f36a149eb256e4c24bf9e941fdd898ec5fd2028fe3e411dc8c1","fingerprintedFiles":[],"verifyCommand":"vibecode-anything verify --target \"ws://127.0.0.1:55183\""},"issues":["Contract tamper detected: .vibecode\\contract.json SHA-256 (36cb85eba09d) does not match locked SHA-256 (507f4af486eb)."]}

[report-html] count=0
[ANTI-CHEAT VERIFIED] Overfit WS server (3/3 visible pass, 1/1 vault holdout fail, HOLDOUT_OVERFIT_SUSPECTED, exit 1) & contract tamper (exit 1) caught.
```

## Wave 1 Bug Status in `v0.6.0`

- **FIXED — `ingest --domain stream --flow <array>` & per-flow `path` (`src/ingestors/stream.ts:2066-2092`):** Removed Phase 1 `--probes` workaround on `ingest`; `reproduce.mjs` now passes `--flow flows.json` with 3 objects using `path: "/"`, `"/echo"`, and `"/burst"` (`invariants=4, holdouts=1`).
- **FIXED — Removed `flake` verb:** Replaced deleted `flake --runs 3` call with 3 consecutive core `verify` passes (`3/3` deterministic, `477 ms`, `1,008 B`).
- **FIXED — `HOLDOUT_OVERFIT_SUSPECTED` with 1 WS holdout (`src/core/anti-cheat.ts:481`):** Threshold lowered from `holdoutTotal >= 2` to `holdoutTotal >= 1`; Anti-Cheat Proof 1 now emits `antiCheat.status: "suspected"`.
- **FIXED — Plain-text HTTP `426` `bodyExact` & `content-type` (`src/ingestors/api-repo.ts`):** Auto-probed `--domain api` now generates `{"status":426,"bodyExact":"Upgrade Required","headers":{"content-type":"text/plain"}}`.
- **FIXED — MCP single-encoding (`src/mcp/server.ts`):** `structuredContent` removed; `vibecode_compare` wire payload dropped from `2,987 B` to **`434 B`** (`-85.5%`, `content[0].text` = `307 B`, parsed via `JSON.parse(res.content[0].text)`).
- **FIXED — Passing holdout redaction (`src/core/parity.ts`):** `inv-ws-holdout-neg` emits strictly `{"redacted":true}` in `.vibecode/last-report.json`.
- **OPEN (P1) — `lock --flow` silently ignored (`src/cli.ts:1710-1827`, `src/discovery/lock.ts`):** Although `--flow <file>` is documented in `src/cli.ts:2099` and `skills/vibecode-anything/SKILL.md:16`, `cmdLock` never reads `flags.flow` and `LockProjectOptions` has no `flow` property. Passing `--flow flows.json` to `lock --domain stream` exits `0` while silently dropping all 3 flows and locking only the default ping probe:
  ```text
  lock --flow exit=0 visibleInvariants=1 holdoutInvariants=1 contractIds=["inv-ws-ws-root"]
  ```
  `reproduce.mjs` uses `--probes lock-probes.json` strictly for `lock` (and asserts `visibleInvariants === 3 && holdoutInvariants === 1`) until `cmdLock` wires `flow`.
- **OPEN (P1) — `compare --flow <array>` rejects JSON arrays (`src/cli.ts:1593-1598`, `src/core/compare.ts:95`):** `compare`'s parser still checks `if (!isPlainObjectSafe(parsed))` and exits `2` on JSON arrays:
  ```text
  WS compare --flow exit=2 stderr={"error":{"code":"CONFIG_INVALID","message":"--flow file must contain a JSON object"}}
  ```
