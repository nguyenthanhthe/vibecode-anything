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
| Repro commands | `node demos/web-2048/reproduce.mjs` (exits `1` due to **BUG-W1** below) · `node demos/web-2048/reproduce.mjs --cheat` (exits `0`) |

## Summary Matrix (v0.6.0 Built-in CDP vs v0.5.0)

| Mode | Invariants Passed | Exit Code | Duration | Stdout Bytes | Notes |
| --- | --- | ---: | ---: | ---: | --- |
| **v0.6.0 OOB CDP `verify --mode functional --concurrency 4`** | **`2/4` hard** (`2/6` total, 2 soft skipped) | **`1`** | **`2,411 ms`** | **`1,608 B`** | `inv-web-flow-2048` (`1.0`) & `inv-web-holdout-404` (`1.0`) PASS; `inv-web-route-network` false fail **FIXED**. `inv-web-route` & `inv-web-holdout-index-html` FAIL on **BUG-W1** (`role="button"` vs `role="link"`). |
| v0.6.0 OOB CDP `verify --concurrency 4` (default exact) | `4/6` (`2/4` hard, `2/2` soft: layout `0.917`, visual `0.914`) | `1` | `14,161 ms` | `1,426 B` | Fails **BUG-W1** AND false-positive `STUB_CONSTANT_OUTPUT` (**BUG-W2**). |
| v0.6.0 OOB CDP upstream self-verify (`--target up`, exact) | `5/6` (`3/4` hard, `2/2` soft) | `1` | `21,483 ms` | `1,214 B` | False-positive `STUB_CONSTANT_OUTPUT` (**BUG-W2**) + upstream `rAF` `.tile` timing race (`found 5` vs `2`). |
| v0.6.0 OOB CDP `compare --mode functional` | `2/3` hard (`2/5` total, 2 soft skipped) | `1` | `3,052 ms` | `1,442 B` | Same **BUG-W1** failure on `inv-web-route`. |
| v0.6.0 OOB CDP `lock` | baseline unverified (`0.5` hard) | `1` | `3,652 ms` | `1,959 B` | Blocked by **BUG-W1**; `lock --no-verify` + tamper `lock --check` exits `1` (`contractTampered: true`). |
| v0.6.0 `reproduce.mjs --cheat` (all 4 guards) | `4/4` guards caught (`reportHtml=0`) | **`0`** | `24,865 ms` | `6,585 B` | Dead-JS blindspot **CLOSED** out-of-the-box via built-in CDP `web_flow` (`6,898 ms`, `exit 1`). |
| v0.6.0 fail-closed `VIBECODE_DISABLE_CDP=1` | `ingest` / `verify` / `compare` | **`2` / `2` / `2`** | `131` / `178` / `147 ms` | — | Fails closed with `ADAPTER_MISSING`; `--allow-degraded` exits `0` (`197 ms`). |
| v0.5.0 baseline (OOB fetch / PW-bridged) | `3/3` degraded / `5/6` PW (`exit 1`) | `0` / `1` | `581 ms` / `5,048 ms` | `1,873 B` / `5,145 B` | v0.5.0 dropped `--flow` OOB (dead-JS **FALSE PASS**), failed `inv-web-route-network` in PW, wrote `109,611 B` `report.html`. |
| Wave 1 live Chrome differential (seeded RNG) | `8/8` | `0` | — | — | Exact cell-for-cell grid, score, `bestScore`, WASD/Vim, reload, restart, `1024+1024` win overlay, `Keep going`. |

## v0.6.0 Regressions & `src/` Findings (NOT hacked around)

1. **BUG-W1 (P0 — blocks `web-2048` parity & `lock`):** `src/ingestors/web.ts:35,421` + `src/oracles/web.ts:105`.
   Commit `33b4138` widened `INTERACTIVE_LANDMARK_SELECTOR` to include `a[class*="button"], a[class*="btn"]`, while line 421 unconditionally maps `else if (tag === "a") role = "link"`. Upstream `gabrielecirulli/2048` has `<a class="restart-button">New Game</a>` with **no `href`** (not a link under WAI-ARIA HTML-AAM). The accessible target rewrite (`demos/web-2048/target/index.html:21`) uses `<a class="restart-button" role="button" tabindex="0">New Game</a>`, causing a hard failure: `missing interactive landmark link <a> ("New Game")`. Target markup was intentionally left untouched per the Regression Escalation Rule.
2. **BUG-W2 (P0 — breaks default `exact` mode even on upstream self-verify):** `src/core/anti-cheat.ts:329-337,418-450` + missing `expected.referenceOutputHash` in `src/ingestors/web.ts`.
   `inv-web-route-layout` (`soft`, `path: "/"`, `expected.boundingBoxes`) and `inv-web-holdout-index-html` (`hard`, `path: "/index.html"`) produce identical `candidateOutputHash` (because `/` serves `/index.html`), have different `probeInputKey` and `sig`, and `isSubsetCompatible()` unconditionally returns `false` when `boundingBoxes` is present — firing false-positive `STUB_CONSTANT_OUTPUT` (`exit 1`).
3. **BUG-W3 (P1 — 0% browser pool hit rate on built-in CDP):** `src/oracles/index.ts:321,329` + `src/core/adapters.ts:561` + `src/core/cdp-browser.ts:725-734`.
   `browserPool` is keyed by `pw` object identity (`Map<object, Promise<...>>`), but `loadPlaywright()` calls `createCdpPlaywright(browser.path)` which returns a fresh object literal on every invariant (`src/oracles/web.ts:63`, `src/oracles/image.ts:160`). Every invariant spawns its own `chrome.exe` (verified via `Win32_Process`: 3 simultaneous `chrome.exe` processes under 1 CLI PID in `--mode functional --concurrency 4`). `test/wave1-bugfixes.test.ts:873-913` passed only because it injected a single shared `mockPw`.
4. **BUG-W4 (P1 — `STUB_CONSTANT_OUTPUT` blind to constant-HTML 200 stubs in CDP mode):** `src/oracles/web.ts:421` vs `593` + `636-644`.
   Status-only `inv-web-holdout-404` uses the HTTP `fetch` fast path and hashes `stripTags(obs.html)` (which includes `<head><title>Stub</title></head>` → `sha256("Stub Stub Hello") = ab042e9be22b...`), while `inv-web-route` uses CDP and hashes `document.body.innerText` (`sha256("Stub Hello") = 050389929880...`). `antiCheat.status` remains `"clean"` even when every route returns identical HTTP 200 HTML.
5. **Minor observations:**
   - `src/oracles/web.ts:520,740,766,953` hardcodes `metrics.backend: "playwright"` even under built-in CDP; `src/oracles/web.ts:725` still cites `"Playwright"` in `ADAPTER_MISSING`.
   - `src/ingestors/web.ts:825-826` leaks `/index.html` in failing holdout `id`/`failures[0]`, although `metrics` IS redacted (`{ "redacted": true }`) on both passing and failing holdouts.
   - Upstream `gabrielecirulli/2048` updates `.tile-container` inside `window.requestAnimationFrame`; immediately running `waitForSelector(".tile")` after `click(".restart-button")` can transiently read `5` pre-restart `.tile` nodes (`PARSE_WARNING` on ingest).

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
