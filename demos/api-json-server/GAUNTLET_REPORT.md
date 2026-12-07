# Gauntlet Report: `api-json-server`

- **Upstream:** [`typicode/json-server`](https://github.com/typicode/json-server) (`89a34a44b7a6a5311dc84f3b8a1b8b45c0905aea`, `v1.0.0-beta.15`, MIT, 75,744 stars, TypeScript/Node with 13 runtime deps / 42 installed packages)
- **Target:** `demos/api-json-server/target/server.py` (zero-dependency Python 3 `http.server.ThreadingHTTPServer`, 594 lines, 21,580 bytes)
- **Repro command:** `node demos/api-json-server/reproduce.mjs` (pass) · `node demos/api-json-server/reproduce.mjs --cheat` (anti-cheat proof)
- **Environment:** Windows, Node `v24.14.1`, Python `3.14.4`, `vibecode-anything` `0.6.0` (`33b4138`)

## Summary Metrics (`v0.6.0` vs `v0.5.0`)

| Check | Exit Code | Passed / Total | Duration (`v0.6.0`) | Output Size (`v0.6.0`) | `v0.5.0` Size | Delta |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node demos/api-json-server/reproduce.mjs` (full clone + npm install + 3 phases) | `0` | `17 / 17` | `17,785 ms` (`13,711 ms` setup) | `1,835 B` (~459 tok) | `18,738 B` | `-90.2%` |
| Phase A — `record` (10 reqs → 8 visible + 2 `~/.vibecode-vault/` holdouts) | `0` | — | — | `3,125 B` (vault `3,053 B`) | `4,099 B` | `-23.8%` |
| Phase A — `verify` (compact stdout, no `--no-report`, 2 redacted holdouts) | `0` | `10 / 10` | `261 ms` | `341 B` (`last-report.json`: `4,780 B`) | `5,227 B` | `-93.5%` |
| Phase B — `verify` (6-step stateful `http_workflow` CRUD w/ dynamic ID) | `0` | `1 / 1` | `368 ms` | `336 B` | `2,851 B` | `-88.2%` |
| Phase C — `compare --domain api` (5 visible + 1 auto-synthesized 404 holdout) | `0` | `6 / 6` | `304 ms` | `436 B` | `2,863 B` | `-84.8%` |
| Phase C — `lock` + `lock --check` | `0` / `0` | `6 / 6` | `434 ms` / `185 ms` | `1,567 B` / `1,043 B` | `4,660 B` | `-66.4%` |
| `node demos/api-json-server/reproduce.mjs --cheat` | `0` (verified catches) | — | `12,277 ms` (`6,315 ms` setup) | `8,842 B` (~2,211 tok) | `25,202 B` | `-64.9%` |
| Anti-Cheat 1 — constant-output stub (`verify`, compact failing `results[]` = 9) | `1` | `1 / 10` | `2,565 ms` | `7,194 B` | `10,408 B` | `-30.9%` |
| Anti-Cheat 2 — `.vibecode/contract.json` tamper (`lock --check`) | `1` | `valid: false` | `165 ms` | `1,164 B` | `1,312 B` | `-11.3%` |
| Generated `report.html` files (default, without `--no-report`) | — | — | — | **`0`** | `35,155 B` | removed |

> Total parity increased from `16/16` (`v0.5.0`) to **`17/17`** (`v0.6.0`) because `compare --domain api` now automatically synthesizes a negative 404 vault holdout (`inv-api-holdout-404`).

## Verbatim Parity Output (`node demos/api-json-server/reproduce.mjs`, exit `0`)

```text
[setup] cloned typicode/json-server@89a34a44b7a6 and installed deps in 13711ms
[record] exit=0 invariants=10 holdouts=2 vault=C:\Users\Admin\.vibecode-vault\06b6cbfd0d578aec\holdouts.json (3053B) stdout=3125B

--- PHASE A: verify recorded contract + vault holdouts (exit=0, 261ms, 341B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:43:58.354Z","passed":10,"total":10,"parity":1,"compositeScore":1,"hard":{"passed":10,"failed":0,"skipped":0,"evaluated":10,"total":10,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[]}
[holdouts] passing redacted=2/2 (last-report.json=4780B)

--- PHASE B: stateful CRUD http_workflow (exit=0, 368ms, 336B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:43:59.159Z","passed":1,"total":1,"parity":1,"compositeScore":1,"hard":{"passed":1,"failed":0,"skipped":0,"evaluated":1,"total":1,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[]}

--- PHASE C: live compare (exit=0, 304ms, 436B) ---
{"ok":true,"command":"compare","domain":"api","ref":"http://127.0.0.1:56150","target":"http://127.0.0.1:56151","saved":false,"normalize":[],"durationMs":115,"summary":{"total":6,"visible":5,"holdouts":1,"passed":6,"failed":0,"warned":0,"skipped":0,"parity":1,"compositeScore":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"warnings":[],"results":[]}
[lock] exit=0 (434ms, 1567B) | lock --check valid=true sourceFingerprint=48944d16ac41... (185ms, 1043B)
[report-html] count=0

[PARITY OK] 17/17 invariants passed (record+vault=10/10 [holdouts=2], workflow=1/1, compare=6/6 [holdouts=1])
```

## Verbatim Anti-Cheat Proofs (`node demos/api-json-server/reproduce.mjs --cheat`, exit `0`)

### Proof 1 — Constant-Output Stub Server (`verify` exit `1`)

A stub server returning `200 {"id":"1","title":"a title"}` on every route passes `inv-har-get-posts-1` (`1/10`, omitted from compact default stdout) and fails 9 invariants (`results.length === 9`, including top-level array `jsonSubset` checks on `GET /posts`, `GET /posts?_sort=-id`, and `GET /posts?title:contains=another`), with `STUB_CONSTANT_OUTPUT` and both failing vault holdouts redacted:

```text
--- ANTI-CHEAT 1: constant-output stub (exit=1, 2565ms, 7194B) ---
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:44:01.624Z","passed":1,"total":10,"parity":0.1,"compositeScore":0.1,"hard":{"passed":1,"failed":9,"skipped":0,"evaluated":10,"total":10,"parity":0.1},"gate":{"passed":false,"status":"fail","exitCode":1,"reasons":["Hard behavioral parity 10.0% < required 100.0%","STUB_CONSTANT_OUTPUT: 10 distinct http probes returned identical candidate output"]},"nextAction":"fix_hard_invariants_first","antiCheat":{"status":"suspected","reasons":["STUB_CONSTANT_OUTPUT: 10 distinct http probes returned identical candidate output"]},"results":[
  {"id":"inv-har-get-posts",...,"failures":["jsonSchema $: Expected type array, got object","jsonSubset $: expected [{\"id\":\"1\",\"title\":\"a title\"},{\"id\":\"2\",\"title\":\"another title\"}], got {\"id\":\"1\",\"title\":\"a title\"}"]},
  ... (6 more failing visible http invariants) ...
  {"id":"inv-har-get-comments-1","type":"http","severity":"hard","status":"fail","score":0,"failures":["Holdout trace request probe #1"],"metrics":{"redacted":true},"durationMs":2},
  {"id":"inv-har-post-posts","type":"http","severity":"hard","status":"fail","score":0,"failures":["Holdout trace request probe #2"],"metrics":{"redacted":true},"durationMs":4}
]}
```

### Proof 2 — Contract Tamper (`lock --check` exit `1`)

```text
--- ANTI-CHEAT 2: contract tamper via lock --check (exit=1, 165ms, 1164B) ---
{"exists":true,"valid":false,"contractTampered":true,"sourceChanged":false,"currentContractSha256":"b45da1b71ac071d2cf87d2a90adb8b731c745f24236e7046121d4335d5455566","lockedContractSha256":"46d43e0613f945169ff8c4bd80de181094da4dd0634ed88fbfb67e042b9ba066","currentSourceFingerprint":"0f54ff0738d599f57c45d2e368f66140cf258f4d8dc60e95484b65dae9c0eb63","lockedSourceFingerprint":"0f54ff0738d599f57c45d2e368f66140cf258f4d8dc60e95484b65dae9c0eb63","manifest":{"schemaVersion":"1.0.0","lockedAt":"2026-12-07T07:44:04.189Z","name":"work-lock","domain":"api","source":"http://127.0.0.1:56208","target":"http://127.0.0.1:56209","contractSha256":"46d43e0613f945169ff8c4bd80de181094da4dd0634ed88fbfb67e042b9ba066","visibleInvariants":5,"holdoutInvariants":1,"baselineVerified":true,"baselineGate":"pass","baselineHardParity":1,"baselineSoftParity":1,"sourceFingerprint":"0f54ff0738d599f57c45d2e368f66140cf258f4d8dc60e95484b65dae9c0eb63","fingerprintedFiles":[],"verifyCommand":"vibecode-anything verify --target \"http://127.0.0.1:56209\""},"issues":["Contract tamper detected: .vibecode\\contract.json SHA-256 (b45da1b71ac0) does not match locked SHA-256 (46d43e0613f9)."]}

[report-html] count=0
[ANTI-CHEAT VERIFIED] Both STUB_CONSTANT_OUTPUT (exit 1) and contractTampered (exit 1) caught.
```

## Wave 1 Bug Status in `v0.6.0`

- **FIXED — Dynamic `POST` ID false-positive (`src/ingestors/api-repo.ts`):** Direct `ingest --domain api` on `POST /posts` (`{"title":"dyn"}`) now emits `"jsonSchema":{"type":"object","required":["title","id"],...}` and `"jsonSubset":{"title":"dyn"}` (pruning random 11-char `id`), self-verifying with `exit=0` (`3/3`).
- **FIXED — Top-level JSON arrays (`src/ingestors/api-repo.ts`, `src/ingestors/trace.ts`):** `GET /posts` emits `minItems: 1` + full `jsonSubset` array in both `api` ingest and HAR `record`. An empty `[]` stub is rejected (`compare` `exit=1`, `0/2`).
- **FIXED — Passing holdout `metrics` leak (`src/core/parity.ts`):** Both passing vault holdouts in Phase A `.vibecode/last-report.json` emit strictly `{"redacted":true}` (zero URL, query, status, or byte leakage).
- **FIXED — Live `ingest`/`compare --domain api` holdouts (`src/ingestors/api-repo.ts:1750-1782`):** Automatically synthesizes `inv-api-holdout-404` (`visible: 5, holdouts: 1`).
- **FIXED — Empty `sourceFingerprint` (`src/discovery/lock.ts`):** `lock` emits a real non-empty SHA-256 (`48944d16ac41...` / `0f54ff0738d5...`) instead of `SHA-256("")` (`e3b0c442...`).
- **FIXED — Zero `report.html`:** Removed `--no-report` from `reproduce.mjs`; `0` `report.html` files generated across both runs.
- **OPEN (P2) — HAR `record` holdout IDs retain method+route slugs (`src/oracles/index.ts:261,415`, `src/ingestors/trace.ts:166-171`):** `redactHoldoutResult` (`src/core/parity.ts:13,16`) accepts an optional `opaqueId?: string`, but both call sites in `src/oracles/index.ts` omit it, and `applyHoldoutPartition` preserves slugified IDs (`inv-har-get-comments-1`, `inv-har-post-posts`), still leaking the holdout HTTP method and route slug without `--reveal-holdouts` (though `metrics` remain fully redacted).
