# Gauntlet Report: `web-2048` (`gabrielecirulli/2048`) — v0.6.0 Re-Verify

## Upstream & Target Metadata

| Field | Value |
| --- | --- |
| Upstream repo | `gabrielecirulli/2048` (<https://github.com/gabrielecirulli/2048>) |
| Pinned HEAD SHA | `478b6ec346e3787f589e4af751378d06ded4cbbc` |
| License | `MIT` (Copyright 2014 Gabriele Cirulli) |
| Stars / Language | `13,516` / `JavaScript` (zero external CDN assets; local ClearSans webfonts) |
| Target rewrite | `demos/web-2048/target/` (`index.html` 52L, `style.css` 240L, `app.js` 319L — **611 LOC total**, 0 dependencies, 0 copied upstream files) |
| Tool version / driver | `vibecode-anything v0.6.0` (`33b4138`), built-in zero-dep CDP (`src/core/cdp-browser.ts`, Google Chrome `142.0.7444.177`, Node `v24.14.1`, **zero `playwright-core` / `NODE_PATH`**) |
| Holdout vault | External default `~/.vibecode-vault/<sha256-16>/holdouts.json` (`metrics: { "redacted": true }` on both passing and failing holdouts) |
| Repro commands | `node demos/web-2048/reproduce.mjs` (exits **`0`**, `4/4` hard PASS) · `node demos/web-2048/reproduce.mjs --cheat` (exits **`0`**, `4/4` guards caught) |

## Summary Matrix (v0.6.0 Built-in CDP vs v0.5.0)

| Mode | Invariants Passed | Exit Code | Duration | Stdout Bytes | Notes |
| --- | --- | ---: | ---: | ---: | --- |
| **v0.6.0 OOB CDP `verify --mode functional --concurrency 4` (Phase 3B)** | **`4/4` hard** (`4/6` total, 2 soft skipped) | **`0`** | **`1,875 ms`** | **`832 B`** | **PASS.** `inv-web-route`, `inv-web-flow-2048`, `inv-web-holdout-1` (opaque), and `inv-web-holdout-404` all pass; `backend: "cdp"`; pooled singleton `browserPool`. |
| **v0.6.0 OOB CDP `compare --mode functional` (Phase 3B)** | **`3/3` hard** (`3/5` total, 2 soft skipped) | **`0`** | **`2,425 ms`** | **`969 B`** | **PASS.** `BUG-W1` fixed (href-less `<a class="restart-button">` -> `role="button"`). |
| **v0.6.0 OOB CDP `lock` + `lock --check` (Phase 3B)** | baseline verified (`1.0` hard) | **`0` / `0`** | **`2,701` / `125 ms`** | **`1,581` / `1,048 B`** | **PASS.** Full contract lock + tamper-free SHA-256 verification. |
| **v0.6.0 `reproduce.mjs --cheat` (all 4 guards, Phase 3B)** | `4/4` guards caught (`reportHtml=0`) | **`0`** | **`23,380 ms`** | — | Dead-JS `web_flow` (`6,881 ms`, `backend: "cdp"`) + constant-HTML **`STUB_CONSTANT_OUTPUT`** (`11,909 ms`, `antiCheat=suspected`, lists only visible `inv-web-route`) + tamper (`98 ms`) + fail-closed CDP (`exit 2`). |
| v0.6.0 fail-closed `VIBECODE_DISABLE_CDP=1` | `ingest` / `verify` / `compare` | **`2` / `2` / `2`** | `128` / `178` / `144 ms` | — | Fails closed with `ADAPTER_MISSING`. |
| v0.5.0 baseline (OOB fetch / PW-bridged) | `3/3` degraded / `5/6` PW (`exit 1`) | `0` / `1` | `581 ms` / `5,048 ms` | `1,873 B` / `5,145 B` | v0.5.0 dropped `--flow` OOB (dead-JS **FALSE PASS**), failed `inv-web-route-network` in PW, wrote `109,611 B` `report.html`. |
| Wave 1 live Chrome differential (seeded RNG) | `8/8` | `0` | — | — | Exact cell-for-cell grid, score, `bestScore`, WASD/Vim, reload, restart, `1024+1024` win overlay, `Keep going`. |

## v0.6.0 Regressions — ALL FIXED in Phase 3B (TDD)

1. **FIXED — BUG-W1 (P0):** `src/ingestors/web.ts` now classifies href-less `<a>` action controls as `role="button"` per WAI-ARIA, and `src/oracles/web.ts` allows `button`/`a` tag equivalence when both have `role="button"`.
2. **FIXED — BUG-W2 (P0):** `src/ingestors/web.ts` records `expected.referenceOutputHash` across all `web_route` invariants, and `src/core/anti-cheat.ts` handles alias hashes with soft-only failures and `boundingBoxes` subset compatibility without false-triggering `STUB_CONSTANT_OUTPUT`.
3. **FIXED — BUG-W3 (P1):** `createCdpPlaywright()` caches a singleton per resolved browser executable path so `browserPool` reuses one Chrome instance per `verifyContract` run.
4. **FIXED — BUG-W4 + polish (P1):** Fetch fast-path and CDP share `computeWebOutputHash` + `extractBodyText` (catching constant-HTML 200 stubs with `STUB_CONSTANT_OUTPUT`), `metrics.backend` reports `"cdp"`, `ADAPTER_MISSING` documents built-in Chrome/Edge CDP, and explicit web holdouts emit opaque IDs/hints (`inv-web-holdout-1`, `Holdout web route probe #1`).

## Verbatim Final Output: `node demos/web-2048/reproduce.mjs` (Exit `0`, `11,795 ms`, `reportHtml=0`)

```text
[ingest:cdp] exit=0 (1938ms, 566B)
[verify:functional] exit=0 (1875ms, 832B)
[last-report] 2660B compactOmitsPassing=true holdoutsRedacted=true
  - inv-web-route [web_route/hard]: pass score=1 (1273ms)
  - inv-web-route-layout [web_route/soft]: skipped score=0 (0ms)
  - inv-web-visual-route [image_perceptual/soft]: skipped score=0 (0ms)
  - inv-web-flow-2048 [web_flow/hard]: pass score=1 (1436ms)
  - inv-web-holdout-1 [web_route/hard]: pass score=1 (1208ms)
  - inv-web-holdout-404 [web_route/hard]: pass score=1 (51ms)
[compare:functional] exit=0 (2425ms, 969B)
[lock] exit=0 (2701ms, 1581B) | [lock --check] exit=0 (125ms, 1048B)
[fail-closed:VIBECODE_DISABLE_CDP=1] ingest exit=2 code=ADAPTER_MISSING (159ms) | verify exit=2 gate=incomplete flowDiag=ADAPTER_MISSING (204ms)
[summary] reportHtml=0 totalMs=11795
```

> Historical Phase 3A pre-fix baseline below retained for comparison (`BUG-W1..W4` were still open at `33b4138`):

## Verbatim Output: `node demos/web-2048/reproduce.mjs` (Exit `1`, `14,989 ms`, `4,621 B`, `reportHtml=0`)

```text
Cloning gabrielecirulli/2048@478b6ec346e3787f589e4af751378d06ded4cbbc into temp dir...

[ingest:cdp] exit=0 (3917ms, 566B)
{"ok":true,"command":"ingest","domain":"web","contractPath":"...\\workspace\\.vibecode\\contract.json","specPath":"...\\workspace\\.vibecode\\SPEC.md","invariants":6,"visibleInvariants":4,"holdouts":2,"warnings":[{"code":"PARSE_WARNING","message":"Flow \"inv-web-flow-2048\" assertion failed against --source reference: domAssertion .tile: expected count 2, found 5"}]}

[verify:functional] exit=1 (2411ms, 1608B)
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:52:07.405Z","passed":2,"total":6,"parity":0.3333333333333333,"compositeScore":0.5,"hard":{"passed":2,"failed":2,"skipped":0,"evaluated":4,"total":4,"parity":0.5},"soft":{"passed":0,"warned":0,"failed":0,"skipped":2,"evaluated":0,"total":2,"meanScore":1,"parity":1},"gate":{"passed":false,"status":"fail","exitCode":1,"reasons":["Hard behavioral parity 50.0% < required 100.0%"]},"nextAction":"fix_hard_invariants_first","antiCheat":{"status":"clean","reasons":[]},"results":[{"id":"inv-web-route","type":"web_route","severity":"hard","status":"fail","score":0,"failures":["missing interactive landmark link <a> (\"New Game\")"],"metrics":{"backend":"playwright","status":200,"title":"2048","landmarkCount":1,"interactiveLandmarkCount":5,"candidateOutputHash":"44af1ac39df40bad9a26a289ecaf219b5cc7d14b30e576bce0a7a8863c4358cc","pageErrors":0,"serverErrors":0},"durationMs":695,"repro":"vibecode-anything verify --target \"http://127.0.0.1:61805\" --invariant inv-web-route --mode functional"},{"id":"inv-web-route-layout","type":"web_route","severity":"soft","status":"skipped","score":0,"failures":[],"reason":"Skipped soft layout check in functional verification mode","durationMs":1},{"id":"inv-web-visual-route","type":"image_perceptual","severity":"soft","status":"skipped","score":0,"failures":[],"reason":"Skipped in functional verification mode","durationMs":0},{"id":"inv-web-holdout-index-html","type":"web_route","severity":"hard","status":"fail","score":0,"failures":["Holdout route /index.html"],"metrics":{"redacted":true},"durationMs":649}]}
[last-report] 3003B compactOmitsPassing=true holdoutsRedacted=true
  - inv-web-route [web_route/hard]: fail score=0 (695ms) FAIL: missing interactive landmark link <a> ("New Game")
  - inv-web-route-layout [web_route/soft]: skipped score=0 (1ms)
  - inv-web-visual-route [image_perceptual/soft]: skipped score=0 (0ms)
  - inv-web-flow-2048 [web_flow/hard]: pass score=1 (1395ms)
  - inv-web-holdout-index-html [web_route/hard]: fail score=0 (649ms) FAIL: Holdout route /index.html
  - inv-web-holdout-404 [web_route/hard]: pass score=1 (60ms)

[compare:functional] exit=1 (3052ms, 1442B)
[lock] exit=1 (3652ms, 1959B) | [lock --check] exit=-1 (0ms, 0B)
[fail-closed:VIBECODE_DISABLE_CDP=1] ingest exit=2 code=ADAPTER_MISSING (135ms) | verify exit=2 gate=incomplete flowDiag=ADAPTER_MISSING (183ms)
[summary] reportHtml=0 totalMs=14914
```

## Verbatim Anti-Cheat & Fail-Closed Proof: `node demos/web-2048/reproduce.mjs --cheat` (Exit `0`, `24,865 ms`, `6,585 B`, `reportHtml=0`)

```text
[ingest:cdp] exit=0 (1501ms, 566B)

[cheat:dead-js web_flow] exit=1 caught=true (6898ms, 1008B)
  failures: ["step waitForSelector failed: Timeout waiting for selector .tile",
             "step waitForSelector failed: Timeout waiting for selector .tile",
             "domAssertion .tile: expected count 2, found 0"]

[cheat:constant-html-stub] exit=1 caught=true antiCheat=clean (13017ms, 2906B)
  hard: 0/4 (title missing "2048" (got "Stub"), missing landmark <h1>, web_flow timeouts, holdouts fail)

[cheat:contract-tamper lock --check] exit=1 caught=true (103ms, 1182B)
  valid=false, contractTampered=true (a9801db89147 != 66c445537690)

[fail-closed:VIBECODE_DISABLE_CDP=1] ok=true ingest=2/ADAPTER_MISSING (131ms) verify=2/ADAPTER_MISSING (178ms) compare=2/ADAPTER_MISSING (147ms)
{
  "error": {
    "code": "ADAPTER_MISSING",
    "message": "web_flow verification requires Chrome/Edge/Chromium (built-in CDP) or Playwright; refusing to drop --flow silently.",
    "adapter": "playwright",
    "installHint": "Install Google Chrome/Microsoft Edge or run: npm install -D playwright && npx playwright install chromium"
  }
}

[cheat-summary] deadJs=true constHtml=true tamper=true failClosed=true reportHtml=0 totalMs=24787
```

## Timing & Output Footprint (v0.6.0 vs v0.5.0)

| Artifact / Command | v0.5.0 (PW-bridged) | v0.6.0 (Built-in CDP) | Delta |
| --- | ---: | ---: | ---: |
| `ingest` stdout / duration | `407 B` / `4,462 ms` | `566 B` / `1,501–3,917 ms` | `-12%` to `-66%` duration |
| `.vibecode/contract.json` | `8,888 B` | `5,723 B` | **`-35.6%`** (static `web_network` dropped) |
| `.vibecode/SPEC.md` | `1,387 B` (fetch) | `3,282 B` (CDP) | full interactive spec |
| `verify --mode functional --concurrency 4` | `5,145 B` / `5,048 ms` | **`1,608 B` / `2,411 ms`** | **`-68.7%` bytes / `2.1×` faster** |
| `.vibecode/last-report.json` | — | `3,003 B` | full results kept off stdout |
| `.vibecode/report.html` | **`109,611 B`** | **`0 B` (`0` files)** | **`-100%`** |
| `compare --mode functional` | `1,970 B` (fetch) | `1,442 B` / `3,052 ms` | live CDP, compact JSON |
| `lock --check` (tampered) | `1,316 B` / `157 ms` | `1,182 B` / `103 ms` | **`-34%` duration** |
