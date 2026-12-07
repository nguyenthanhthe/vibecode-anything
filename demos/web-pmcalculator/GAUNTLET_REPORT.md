# Gauntlet Report: `web-pmcalculator` (`spot13/pmcalculator`) — v0.6.0 Re-Verify

## Upstream & Target Metadata

| Field | Value |
| --- | --- |
| Upstream repo | `spot13/pmcalculator` (<https://github.com/spot13/pmcalculator>) |
| Pinned HEAD SHA | `0621f37a7665a691339b45ff802c9ba712c7e9da` |
| License | `MIT` (Copyright 2019 Chris Moore) |
| Stars / Language | `226` / `HTML` (upstream loads Bootstrap 4, FontAwesome 4.7, jQuery 3.2.1, rangeslider.js 2.3.0 from CDNs) |
| Target rewrite | `demos/web-pmcalculator/target/` (`index.html` 87L, `style.css` 116L, `app.js` 63L — **266 LOC total**, 0 dependencies, preserves exact upstream `<title>PHP-FPM Process Caluculator</title>` spelling for hard `titleContains` parity) |
| Tool version / driver | `vibecode-anything v0.6.0` (`33b4138`), built-in zero-dep CDP (`src/core/cdp-browser.ts`, Google Chrome `142.0.7444.177`, Node `v24.14.1`, **zero `playwright-core` / `NODE_PATH`**) |
| Holdout vault | External default `~/.vibecode-vault/<sha256-16>/holdouts.json` (`metrics: { "redacted": true }` on both passing and failing holdouts) |
| Repro commands | `node demos/web-pmcalculator/reproduce.mjs` (exits **`0`**) · `node demos/web-pmcalculator/reproduce.mjs --cheat` (exits **`0`**) |

## Summary Matrix (v0.6.0 Built-in CDP vs v0.5.0)

| Mode | Invariants Passed | Exit Code | Duration | Stdout Bytes | Notes |
| --- | --- | ---: | ---: | ---: | --- |
| **v0.6.0 OOB CDP `verify --mode functional --concurrency 4`** | **`4/4` hard** (`4/6` total, 2 soft skipped) | **`0`** | **`2,786 ms`** | **`832 B`** | **2.2× faster, -84.0% stdout bytes** vs v0.5.0 PW! `inv-web-route-network` Bootstrap/jQuery/CDN false fail **FIXED**. `antiCheat: clean`. |
| **v0.6.0 OOB CDP `compare --mode functional`** | **`3/3` hard** (`3/5` total, 2 soft skipped) | **`0`** | **`2,964 ms`** | **`989 B`** | Live A/B CDP parity (`compositeScore: 1`). |
| **v0.6.0 OOB CDP `lock` + `lock --check`** | Clean baseline locked | **`0` / `0`** | `3,495 ms` / `102 ms` | `2,571 B` / `1,064 B` | `baselineVerified: true`, `baselineHardParity: 1`. |
| **v0.6.0 `reproduce.mjs --cheat` (all 4 guards)** | **`4/4` guards caught (`reportHtml=0`)** | **`0`** | `18,139 ms` | `7,436 B` | Dead-JS blindspot **CLOSED** out-of-the-box via built-in CDP `web_flow` (`833 ms`, `exit 1`). |
| **v0.6.0 fail-closed `VIBECODE_DISABLE_CDP=1`** | `ingest` / `verify` / `compare` | **`2` / `2` / `2`** | `129` / `176` / `140 ms` | — | Fails closed with `ADAPTER_MISSING`; `--allow-degraded` exits `0` (`234 ms`). |
| v0.6.0 OOB CDP `verify --concurrency 4` (default exact) | `5/6` (`4/4` hard, `1/2` soft: layout `0.787` PASS, SSIM `0.7438`) | `1` | `15,421 ms` | `1,680 B` | **False-positive `STUB_CONSTANT_OUTPUT`** (**BUG-W2**) even though `inv-web-route-layout` passed! |
| v0.6.0 OOB CDP upstream self-verify (`--target up`, exact) | `5/6` (`3/4` hard, `2/2` soft) | `1` | `10,000 ms` | `1,236 B` | `web_flow` warns/fails on upstream `window.alert` (auto-dismissed by CDP) + **BUG-W2** `STUB_CONSTANT_OUTPUT`. |
| v0.5.0 baseline (OOB fetch / PW-bridged) | `3/3` degraded / `4/6` PW (`exit 1`) | `0` / `1` | `626 ms` / `6,041 ms` | `1,918 B` / `5,186 B` | v0.5.0 dropped `--flow` OOB (dead-JS **FALSE PASS**), failed `inv-web-route-network` in PW, wrote `158,000 B` `report.html`. |
| Wave 1 live Chrome differential | `9/9` | `0` | — | — | Exact title, initial defaults (`2.7` / `2765` / `86` / `21` / `21` / `64`), `#copyPasteArea`, and 5 slider sweeps incl. `0%` & `100%` RAM buffer. |

## Wave 1 Fixes Verified in v0.6.0

- **Flow reference validation (`src/ingestors/web.ts:956-977`):** `ingest --flow` now runs the flow against `--source` and emits `PARSE_WARNING` catching that upstream `#buttonCopy` calls `window.alert('copied to clipboard successfully.')` (auto-accepted by `cdp-browser.ts:412-421` without hanging!) while `target/` displays the text in inline `#copy-status`.
- **Slider role & input value assertions:** `src/ingestors/web.ts:429` now classifies `<input type="range">` as `role: "slider"` (previously `"textbox"`), and `src/oracles/web.ts:848-875` now supports `domAssertions[].value`, `textContains`, and `attr`.
- **Static/CDN network filter:** `inv-web-route-network` no longer demands `/styles.css`, `/script.js`, Bootstrap, FontAwesome, jQuery, or rangeslider CDN URLs.

## v0.6.0 Regressions & `src/` Findings

1. **BUG-W2 (P0 — breaks default `exact` mode):** `src/core/anti-cheat.ts:329-337,418-450` + missing `expected.referenceOutputHash` in `src/ingestors/web.ts`.
   Comparing **passing** soft `inv-web-route-layout` (`path: "/"`, `layoutIoU: 0.787`) against **passing** hard `inv-web-holdout-index-html` (`path: "/index.html"`) triggers false-positive `STUB_CONSTANT_OUTPUT` (`exit 1`) because `isSubsetCompatible()` unconditionally returns `false` when `boundingBoxes` is present. `--mode functional` skips `inv-web-route-layout` and exits `0`.
2. **BUG-W3 (P1 — 0% browser pool hit rate on built-in CDP):** `src/oracles/index.ts:321,329` + `src/core/adapters.ts:561` + `src/core/cdp-browser.ts:725-734`.
   `createCdpPlaywright()` returns a new object literal on every `loadPlaywright()` call, so `browserPool` (keyed by `pw` object identity) spawns a fresh `chrome.exe` per invariant instead of reusing one shared browser.
3. **BUG-W4 (P1 — `STUB_CONSTANT_OUTPUT` blind to constant-HTML 200 stubs in CDP mode):** `src/oracles/web.ts:421` vs `593` + `636-644`.
   `inv-web-holdout-404` fetch fast-path hashes `stripTags(obs.html)` (`ab042e9be22b...`) while CDP hashes `document.body.innerText` (`050389929880...`), leaving `antiCheat.status` as `"clean"` on a constant-HTML 200 stub.
4. **Minor note:** `metrics.backend` is hardcoded `"playwright"` (`src/oracles/web.ts:520,740,766,953`) even under built-in CDP.

## Verbatim Output: `node demos/web-pmcalculator/reproduce.mjs` (Exit `0`, `12,813 ms`, `3,338 B`, `reportHtml=0`)

```text
Cloning spot13/pmcalculator@0621f37a7665a691339b45ff802c9ba712c7e9da into temp dir...

[ingest:cdp] exit=0 (1777ms, 590B)
{"ok":true,"command":"ingest","domain":"web","contractPath":"...\\workspace\\.vibecode\\contract.json","specPath":"...\\workspace\\.vibecode\\SPEC.md","invariants":6,"visibleInvariants":4,"holdouts":2,"warnings":[{"code":"PARSE_WARNING","message":"Flow \"inv-web-flow-pmcalculator\" assertion failed against --source reference: visibleText missing \"copied to clipboard successfully.\""}]}

[verify:functional] exit=0 (2786ms, 832B)
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:54:01.936Z","passed":4,"total":6,"parity":0.6666666666666666,"compositeScore":1,"hard":{"passed":4,"failed":0,"skipped":0,"evaluated":4,"total":4,"parity":1},"soft":{"passed":0,"warned":0,"failed":0,"skipped":2,"evaluated":0,"total":2,"meanScore":1,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[{"id":"inv-web-route-layout","type":"web_route","severity":"soft","status":"skipped","score":0,"failures":[],"reason":"Skipped soft layout check in functional verification mode","durationMs":0},{"id":"inv-web-visual-route","type":"image_perceptual","severity":"soft","status":"skipped","score":0,"failures":[],"reason":"Skipped in functional verification mode","durationMs":0}]}
[last-report] 2752B compactOmitsPassing=true holdoutsRedacted=true
  - inv-web-route [web_route/hard]: pass score=1 (1543ms)
  - inv-web-route-layout [web_route/soft]: skipped score=0 (0ms)
  - inv-web-visual-route [image_perceptual/soft]: skipped score=0 (0ms)
  - inv-web-flow-pmcalculator [web_flow/hard]: pass score=1 (1245ms)
  - inv-web-holdout-index-html [web_route/hard]: pass score=1 (1282ms)
  - inv-web-holdout-404 [web_route/hard]: pass score=1 (55ms)

[compare:functional] exit=0 (2964ms, 989B)
[lock] exit=0 (3495ms, 2571B) | [lock --check] exit=0 (102ms, 1064B)
[fail-closed:VIBECODE_DISABLE_CDP=1] ingest exit=2 code=ADAPTER_MISSING (134ms) | verify exit=2 gate=incomplete flowDiag=ADAPTER_MISSING (175ms)
[summary] reportHtml=0 totalMs=12742
```

## Verbatim Anti-Cheat & Fail-Closed Proof: `node demos/web-pmcalculator/reproduce.mjs --cheat` (Exit `0`, `18,139 ms`, `7,436 B`, `reportHtml=0`)

```text
[ingest:cdp] exit=0 (1701ms, 590B)

[cheat:dead-js web_flow] exit=1 caught=true (833ms, 928B)
  failures: ["visibleText missing \"copied to clipboard successfully.\""]

[cheat:constant-html-stub] exit=1 caught=true antiCheat=clean (12541ms, 3816B)
  hard: 0/4 (title missing "PHP-FPM Process Caluculator" (got "Stub"), missing <header>/<form>, web_flow timeouts, holdouts fail)

[cheat:contract-tamper lock --check] exit=1 caught=true (112ms, 1182B)
  valid=false, contractTampered=true (beeb9cb492de != 07e27870ac7f)

[fail-closed:VIBECODE_DISABLE_CDP=1] ok=true ingest=2/ADAPTER_MISSING (129ms) verify=2/ADAPTER_MISSING (176ms) compare=2/ADAPTER_MISSING (140ms)
{
  "error": {
    "code": "ADAPTER_MISSING",
    "message": "web_flow verification requires Chrome/Edge/Chromium (built-in CDP) or Playwright; refusing to drop --flow silently.",
    "adapter": "playwright",
    "installHint": "Install Google Chrome/Microsoft Edge or run: npm install -D playwright && npx playwright install chromium"
  }
}

[cheat-summary] deadJs=true constHtml=true tamper=true failClosed=true reportHtml=0 totalMs=18062
```

## Timing & Output Footprint (v0.6.0 vs v0.5.0)

| Artifact / Command | v0.5.0 (PW-bridged) | v0.6.0 (Built-in CDP) | Delta |
| --- | ---: | ---: | ---: |
| `ingest` stdout / duration | `423 B` / `2,919 ms` | `590 B` / `1,701–1,777 ms` | **`1.7×` faster** |
| `.vibecode/contract.json` | `9,169 B` | `7,453 B` | **`-18.7%`** (static/CDN `web_network` dropped) |
| `.vibecode/SPEC.md` | `1,430 B` (fetch) | `3,822 B` (CDP) | full interactive spec |
| `verify --mode functional --concurrency 4` | **`5,186 B` / `6,041 ms`** | **`832 B` / `2,786 ms`** | **`-84.0%` bytes / `2.2×` faster** |
| `.vibecode/last-report.json` | — | `2,752 B` | full results kept off stdout |
| `.vibecode/report.html` | **`158,000 B`** | **`0 B` (`0` files)** | **`-100%`** |
| `compare --mode functional` | `1,993 B` (fetch) | `989 B` / `2,964 ms` | **`-50.4%` bytes**, live CDP |
| `lock` / `lock --check` (clean) | `3,279 B` / `1,195 B` (`183 ms`) | `2,571 B` / `1,064 B` (`102 ms`) | **`1.8×` faster check** |
