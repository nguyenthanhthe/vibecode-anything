# Gauntlet Report: `api-json-server`

- **Upstream:** [`typicode/json-server`](https://github.com/typicode/json-server) (`89a34a44b7a6a5311dc84f3b8a1b8b45c0905aea`, `v1.0.0-beta.15`, MIT, 75,744 stars, TypeScript/Node with 13 runtime deps / 42 installed packages)
- **Target:** `demos/api-json-server/target/server.py` (zero-dependency Python 3 `http.server.ThreadingHTTPServer`, 594 lines, 21,580 bytes)
- **Repro command:** `node demos/api-json-server/reproduce.mjs` (pass) · `node demos/api-json-server/reproduce.mjs --cheat` (anti-cheat proof)
- **Environment:** Windows, Node `v24.14.1`, Python `3.14.4`, `vibecode-anything` `0.5.0`

## Summary Metrics

| Check | Exit Code | Passed / Total | Duration | Output Size (Est. Tokens @ ~4 B/tok) |
| --- | ---: | ---: | ---: | ---: |
| `node demos/api-json-server/reproduce.mjs` (full clone + npm install + 3 phases) | `0` | `16 / 16` | `15,645 ms` (`12,650 ms` setup) | `18,738 B` (~4,685 tok) |
| Phase A — `record` (10 reqs → 8 visible + 2 `~/.vibecode-vault/` holdouts) | `0` | — | — | `4,099 B` (~1,025 tok), vault `3,053 B` |
| Phase A — `verify --no-report` (recorded contract + 2 vault holdouts) | `0` | `10 / 10` | `315 ms` | `5,227 B` (~1,307 tok) |
| Phase B — `verify --no-report` (6-step stateful `http_workflow` CRUD w/ dynamic ID) | `0` | `1 / 1` | `176 ms` | `2,851 B` (~713 tok) |
| Phase C — `compare --domain api` (live A/B deterministic endpoints) | `0` | `5 / 5` | `204 ms` | `2,863 B` (~716 tok) |
| Phase C — `lock` + `lock --check` | `0` / `0` | `5 / 5` | `224 ms` | `4,660 B` (~1,165 tok) |
| `node demos/api-json-server/reproduce.mjs --cheat` | `0` (verified catches) | — | `6,845 ms` (`4,329 ms` setup) | `25,202 B` (~6,301 tok) |
| Anti-Cheat 1 — constant-output stub (`verify --no-report`) | `1` | `1 / 10` | `224 ms` | `10,408 B` (~2,602 tok) |
| Anti-Cheat 2 — `.vibecode/contract.json` tamper (`lock --check`) | `1` | `valid: false` | `136 ms` | `1,312 B` (~328 tok) |

> Additional Windows check: `verify --serve "python ...server.py ..." --wait-on http://127.0.0.1:<port>/posts --no-report` exited `0` in `757 ms`. Default `verify` without `--no-report` wrote `.vibecode/report.html` (`35,155 B` for 7 invariants; `37,762 B` for 6 failing invariants).

## Verbatim Parity Output (`node demos/api-json-server/reproduce.mjs`, exit `0`)

```text
[setup] cloned typicode/json-server@89a34a44b7a6 and installed deps in 12650ms
[record] exit=0 invariants=10 holdouts=2 vault=C:\Users\Admin\.vibecode-vault\17e795d09d53652a\holdouts.json (3053B) stdout=4099B

--- PHASE A: verify recorded contract + vault holdouts (exit=0, 315ms, 5227B) ---
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:45:09.561Z",
  "passed": 10,
  "total": 10,
  "parity": 1,
  "compositeScore": 1,
  "hard": {
    "passed": 10,
    "failed": 0,
    "skipped": 0,
    "evaluated": 10,
    "total": 10,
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
      "id": "inv-har-get-posts",
      "type": "http",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "http://127.0.0.1:57463/posts",
        "method": "GET",
        "status": 200,
        "bytes": 102,
        "durationMs": 30,
        "candidateOutputHash": "485e1b308be048275aff318b70c1e1b2a5e1e2a0912b65c05e60ce59c44b8831"
      },
      "durationMs": 57
    },
    ... (8 more passing http invariants including inv-har-get-posts-1, inv-har-get-posts-2,
         inv-har-get-posts-999 [404], inv-har-get-posts-3 [?_page=1&_per_page=1],
         inv-har-get-posts-4 [?_sort=-id], inv-har-get-posts-5 [?title:contains=another],
         inv-har-get-posts-1-2 [?_embed=comments], inv-har-get-comments-1 [holdout, ?_embed=post]) ...
    {
      "id": "inv-har-post-posts",
      "type": "http",
      "severity": "hard",
      "status": "pass",
      "score": 1,
      "failures": [],
      "metrics": {
        "url": "http://127.0.0.1:57463/posts",
        "method": "POST",
        "status": 400,
        "bytes": 43,
        "durationMs": 3,
        "candidateOutputHash": "aa207221c3f84fd07016b5f8683d1ee14298b2063c803b4129e721a8e36e2941"
      },
      "durationMs": 5
    }
  ]
}

--- PHASE B: stateful CRUD http_workflow (exit=0, 176ms, 2851B) ---
{
  "id": "inv-crud-lifecycle",
  "type": "http_workflow",
  "severity": "hard",
  "status": "pass",
  "score": 1,
  "failures": [],
  "metrics": {
    "totalSteps": 6,
    "executedMainSteps": 6,
    "passedMainSteps": 6,
    "finallyStepsExecuted": 0,
    "finallyStepsPassed": 0,
    "durationMs": 36,
    "stepSummaries": [
      { "id": "create", "method": "POST", "url": "http://127.0.0.1:57463/posts", "status": 201, "durationMs": 21, "passed": true, "phase": "main", "failures": [] },
      { "id": "read", "method": "GET", "url": "http://127.0.0.1:57463/posts/dteHha8FROo", "status": 200, "durationMs": 4, "passed": true, "phase": "main", "failures": [] },
      { "id": "patch", "method": "PATCH", "url": "http://127.0.0.1:57463/posts/dteHha8FROo", "status": 200, "durationMs": 2, "passed": true, "phase": "main", "failures": [] },
      { "id": "put", "method": "PUT", "url": "http://127.0.0.1:57463/posts/dteHha8FROo", "status": 200, "durationMs": 4, "passed": true, "phase": "main", "failures": [] },
      { "id": "del", "method": "DELETE", "url": "http://127.0.0.1:57463/posts/dteHha8FROo", "status": 200, "durationMs": 2, "passed": true, "phase": "main", "failures": [] },
      { "id": "gone", "method": "GET", "url": "http://127.0.0.1:57463/posts/dteHha8FROo", "status": 404, "durationMs": 2, "passed": true, "phase": "main", "failures": [] }
    ],
    "candidateOutputHash": "b911ca7b0c653e1be1eac0bff7893ef65f0e42c2c7e189e98f9decab76078286"
  },
  "durationMs": 66
}

--- PHASE C: live compare (exit=0, 204ms, 2863B) ---
{
  "ok": true,
  "summary": {
    "total": 5,
    "visible": 5,
    "holdouts": 0,
    "passed": 5,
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
  },
  "antiCheat": {
    "status": "clean",
    "reasons": []
  }
}
[lock] exit=0 (224ms, 4660B) | lock --check valid=true

[PARITY OK] 16/16 invariants passed (record+vault=10/10 [holdouts=2], workflow=1/1, compare=5/5)
```

## Verbatim Anti-Cheat Proofs (`node demos/api-json-server/reproduce.mjs --cheat`)

### Proof 1 — Constant-Output Stub Server (`verify` exit `1`)

A stub server returning `200 {"id":"1","title":"a title"}` on every route passes `inv-har-get-posts-1` (1/10) and is flagged with `STUB_CONSTANT_OUTPUT` across all 10 distinct probes while redacting the 2 failing external vault holdouts:

```text
--- ANTI-CHEAT 1: constant-output stub (exit=1, 224ms, 10408B) ---
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:45:16.689Z",
  "passed": 1,
  "total": 10,
  "parity": 0.1,
  "compositeScore": 0.1,
  "gate": {
    "passed": false,
    "status": "fail",
    "exitCode": 1,
    "reasons": [
      "Hard behavioral parity 10.0% < required 100.0%",
      "STUB_CONSTANT_OUTPUT: 10 distinct http probes returned identical candidate output"
    ]
  },
  "nextAction": "fix_hard_invariants_first",
  "antiCheat": {
    "status": "suspected",
    "reasons": [
      "STUB_CONSTANT_OUTPUT: 10 distinct http probes returned identical candidate output"
    ]
  },
  ...
    {
      "id": "inv-har-get-comments-1",
      "type": "http",
      "severity": "hard",
      "status": "fail",
      "score": 0,
      "failures": [
        "Holdout trace request probe #1"
      ],
      "metrics": {
        "redacted": true
      },
      "durationMs": 3
    },
    {
      "id": "inv-har-post-posts",
      "type": "http",
      "severity": "hard",
      "status": "fail",
      "score": 0,
      "failures": [
        "Holdout trace request probe #2"
      ],
      "metrics": {
        "redacted": true
      },
      "durationMs": 4
    }
```

### Proof 2 — Contract Tamper (`lock --check` exit `1`)

```text
--- ANTI-CHEAT 2: contract tamper via lock --check (exit=1, 136ms, 1312B) ---
{
  "exists": true,
  "valid": false,
  "contractTampered": true,
  "sourceChanged": false,
  "currentContractSha256": "be059575a4a8e56c5b45e443af4ce39d7f705b980885b67c43b9513b4f0dbcb3",
  "lockedContractSha256": "663583eb24c9b985fbc543468610e8306034733c02dd587d3a811a8a16092e8e",
  "currentSourceFingerprint": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "lockedSourceFingerprint": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "issues": [
    "Contract tamper detected: .vibecode\\contract.json SHA-256 (be059575a4a8) does not match locked SHA-256 (663583eb24c9)."
  ]
}

[ANTI-CHEAT VERIFIED] Both STUB_CONSTANT_OUTPUT (exit 1) and contractTampered (exit 1) caught.
```

## Key `vibecode-anything` Bugs Surfaced by This Repo

1. **Dynamic ID false-positive (`src/ingestors/api-repo.ts:1590`):** Direct `ingest --domain api` on `POST /posts` freezes the random 11-char base64url `id` into `expected.jsonSubset` (`"id": "JRT5ac-jY-I"`), causing `verify`, `compare --ref <up> --target <up>`, `verify --mode structural`, and `lock` to fail even against upstream itself (`jsonSubset $.id: expected "qVeYPRXI28k", got "NxAggptNXSc"`). Stateful `http_workflow` with `extract` + regex `jsonPaths` worked cleanly instead.
2. **Top-level JSON arrays are unverified (`src/ingestors/api-repo.ts:1590`, `src/ingestors/trace.ts:666`):** A broken stub returning `[]` (2 bytes) on `GET /posts` passed `inv-har-get-posts` with `exit=0, passed=1/1, status=pass`.
3. **Passing holdouts leak secret URLs & queries (`src/core/parity.ts:13`):** Without `--reveal-holdouts`, Phase A printed full `metrics.url` (`.../comments/1?_embed=post`), `method`, `status`, and `bytes` for passing vault holdouts.
4. **Zero holdouts from `ingest --domain api` (`src/ingestors/api-repo.ts:1634`):** Only `record` (via `ingestFromHar`) generated external vault holdouts; `ingest --domain api` returned `holdouts: 0`.
5. **Empty `sourceFingerprint` (`src/discovery/lock.ts:1232`):** For HTTP URL sources, `lock` emits the SHA-256 of the empty string (`e3b0c442...`) with `fingerprintedFiles: []`.
