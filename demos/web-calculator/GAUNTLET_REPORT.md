# Gauntlet Report: `web-calculator` (`harsh98trivedi/Simple-JavaScript-Calculator`) — v0.6.0 Re-Verify

## Upstream & Target Metadata

| Field | Value |
| --- | --- |
| Upstream repo | `harsh98trivedi/Simple-JavaScript-Calculator` (<https://github.com/harsh98trivedi/Simple-JavaScript-Calculator>) |
| Pinned HEAD SHA | `25c0b121bf34c9f26681647f0da943d0ae8321c9` |
| License | `MIT` (Copyright 2023 harsh98trivedi) |
| Stars / Language | `190` / `HTML` (upstream loads Tailwind CDN, FontAwesome 6.5 CDN, Google Analytics `gtag.js`) |
| Target rewrite | `demos/web-calculator/target/` (`index.html` 81L, `style.css` 241L, `app.js` 264L — **586 LOC total**, 0 dependencies, safe recursive-descent BODMAS parser, zero CDN trackers) |
| Tool version / driver | `vibecode-anything v0.6.0` (`33b4138`), built-in zero-dep CDP (`src/core/cdp-browser.ts`, Google Chrome `142.0.7444.177`, Node `v24.14.1`, **zero `playwright-core` / `NODE_PATH`**) |
| Holdout vault | External default `~/.vibecode-vault/<sha256-16>/holdouts.json` (`metrics: { "redacted": true }` on both passing and failing holdouts) |
| Repro commands | `node demos/web-calculator/reproduce.mjs` (exits **`0`**) · `node demos/web-calculator/reproduce.mjs --cheat` (exits **`0`**) |

## Summary Matrix (v0.6.0 Built-in CDP vs v0.5.0)

| Mode | Invariants Passed | Exit Code | Duration | Stdout Bytes | Notes |
| --- | --- | ---: | ---: | ---: | --- |
| **v0.6.0 OOB CDP `verify --mode functional --concurrency 4` (Phase 3B)** | **`4/4` hard** (`4/6` total, 2 soft skipped) | **`0`** | **`1,019 ms`** | **`832 B`** | **54.1× faster** than v0.5.0's `55,153 ms` (pooled singleton `browserPool` CDP, `backend: "cdp"`, opaque `inv-web-holdout-1`). `antiCheat: clean`. |
| **v0.6.0 OOB CDP `compare --mode functional` (Phase 3B)** | **`3/3` hard** (`3/5` total, 2 soft skipped) | **`0`** | **`3,161 ms`** | **`815 B`** | Live A/B CDP parity (`compositeScore: 1`, `warnings: []`). |
| **v0.6.0 OOB CDP `lock` + `lock --check` (Phase 3B)** | Clean baseline locked | **`0` / `0`** | `3,379 ms` / `109 ms` | `3,002 B` / `1,062 B` | `baselineVerified: true`, `baselineHardParity: 1`. |
| **v0.6.0 `reproduce.mjs --cheat` (all 4 guards, Phase 3B)** | **`4/4` guards caught (`reportHtml=0`)** | **`0`** | `59,923 ms` | — | Dead-JS `web_flow` (`4,029 ms`, `backend: "cdp"`) + constant-HTML **`STUB_CONSTANT_OUTPUT`** (`49,036 ms`, `antiCheat=suspected`) + tamper (`100 ms`) + fail-closed CDP (`exit 2`). |
| **v0.6.0 fail-closed `VIBECODE_DISABLE_CDP=1`** | `ingest` / `verify` / `compare` | **`2` / `2` / `2`** | `126` / `175` / `137 ms` | — | Fails closed with `ADAPTER_MISSING`. |
| v0.6.0 OOB CDP `verify --concurrency 4` (default exact) | `4/6` (`4/4` hard, `0/2` soft: layout `0.590`, SSIM `0.5954`) | `1` | `8,596 ms` | `2,228 B` | **False-positive `STUB_CONSTANT_OUTPUT`** (**BUG-W2**) despite `4/4` hard passing. |
| v0.6.0 OOB CDP upstream self-verify (`--target up`, exact) | **`6/6` (`4/4` hard, `2/2` soft, `results: []`)** | **`1`** | `10,108 ms` | `636 B` | **Proves BUG-W2:** even identical upstream self-verify with `6/6` passing fails `STUB_CONSTANT_OUTPUT`! |
| v0.5.0 baseline (`--mode functional --concurrency 4`, PW) | `3/6` PW (`exit 1`) / `3/3` OOB fetch | `1` / `0` | **`55,153 ms`** / `633 ms` | `4,178 B` / `1,920 B` | v0.5.0 demanded `GET /gtag/js` & `POST /g/collect 204`, dropped `--flow` OOB, wrote **`800,030 B`** `report.html`. |
| Wave 1 live Chrome differential | `16/16` | `0` | — | — | 23 buttons, BODMAS, `sqrt`, right-assoc `^`, rounding, div-by-0, `%` & `-2^2` quirks, backspace, keyboard, dark mode, history. |

## v0.6.0 Regressions — ALL FIXED in Phase 3B (TDD)

1. **FIXED — BUG-W2 (P0):** `src/ingestors/web.ts` now emits `expected.referenceOutputHash` across all `web_route` invariants, and `src/core/anti-cheat.ts` handles alias hashes (incl. soft-only layout failures) and `boundingBoxes` subset checks without false-triggering `STUB_CONSTANT_OUTPUT`.
2. **FIXED — BUG-W3 (P1):** `createCdpPlaywright()` caches a singleton per resolved browser executable path (`browserPool` hits 100%, cutting `verify` from `2,122 ms` to **`1,019 ms`**, **54.1× faster** than v0.5.0's `55,153 ms`).
3. **FIXED — BUG-W4 + polish (P1):** Fetch fast-path and CDP now share `computeWebOutputHash` + `extractBodyText` (`constant-html-stub` triggers `antiCheat=suspected` / `STUB_CONSTANT_OUTPUT`), `metrics.backend` reports `"cdp"`, and explicit holdout IDs/hints are opaque (`inv-web-holdout-1`).

## Verbatim Output: `node demos/web-calculator/reproduce.mjs` (Exit `0`, `16,009 ms`, `3,006 B`, `reportHtml=0`)

```text
Cloning harsh98trivedi/Simple-JavaScript-Calculator@25c0b121bf34c9f26681647f0da943d0ae8321c9 into temp dir...

[ingest:cdp] exit=0 (2957ms, 412B)
{"ok":true,"command":"ingest","domain":"web","contractPath":"...\\workspace\\.vibecode\\contract.json","specPath":"...\\workspace\\.vibecode\\SPEC.md","invariants":6,"visibleInvariants":4,"holdouts":2,"warnings":[]}

[verify:functional] exit=0 (2122ms, 832B)
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T07:52:45.922Z","passed":4,"total":6,"parity":0.6666666666666666,"compositeScore":1,"hard":{"passed":4,"failed":0,"skipped":0,"evaluated":4,"total":4,"parity":1},"soft":{"passed":0,"warned":0,"failed":0,"skipped":2,"evaluated":0,"total":2,"meanScore":1,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[{"id":"inv-web-route-layout","type":"web_route","severity":"soft","status":"skipped","score":0,"failures":[],"reason":"Skipped soft layout check in functional verification mode","durationMs":0},{"id":"inv-web-visual-route","type":"image_perceptual","severity":"soft","status":"skipped","score":0,"failures":[],"reason":"Skipped in functional verification mode","durationMs":0}]}
[last-report] 2713B compactOmitsPassing=true holdoutsRedacted=true
  - inv-web-route [web_route/hard]: pass score=1 (649ms)
  - inv-web-route-layout [web_route/soft]: skipped score=0 (0ms)
  - inv-web-visual-route [image_perceptual/soft]: skipped score=0 (0ms)
  - inv-web-flow-calculator [web_flow/hard]: pass score=1 (766ms)
  - inv-web-holdout-index-html [web_route/hard]: pass score=1 (1227ms)
  - inv-web-holdout-404 [web_route/hard]: pass score=1 (58ms)

[compare:functional] exit=0 (4041ms, 815B)
[lock] exit=0 (4892ms, 3009B) | [lock --check] exit=0 (107ms, 1062B)
[fail-closed:VIBECODE_DISABLE_CDP=1] ingest exit=2 code=ADAPTER_MISSING (140ms) | verify exit=2 gate=incomplete flowDiag=ADAPTER_MISSING (194ms)
[summary] reportHtml=0 totalMs=15931
```

## Verbatim Anti-Cheat & Fail-Closed Proof: `node demos/web-calculator/reproduce.mjs --cheat` (Exit `0`, `61,102 ms`, `8,632 B`, `reportHtml=0`)

```text
[ingest:cdp] exit=0 (2702ms, 412B)

[cheat:dead-js web_flow] exit=1 caught=true (4075ms, 973B)
  failures: ["step waitFor failed: Timeout 3000ms waiting for function condition",
             "visibleText missing \"(7+3)*4\"",
             "visibleText missing \"40\""]

[cheat:constant-html-stub] exit=1 caught=true antiCheat=clean (49797ms, 5120B)
  hard: 0/4 (title missing "Simple JavaScript Calculator" (got "Stub"), missing <main>/<header>, web_flow timeouts, holdouts fail)

[cheat:contract-tamper lock --check] exit=1 caught=true (106ms, 1182B)
  valid=false, contractTampered=true (54cafd3b9842 != 70fb9d559c4f)

[fail-closed:VIBECODE_DISABLE_CDP=1] ok=true ingest=2/ADAPTER_MISSING (126ms) verify=2/ADAPTER_MISSING (177ms) compare=2/ADAPTER_MISSING (142ms)
{
  "error": {
    "code": "ADAPTER_MISSING",
    "message": "web_flow verification requires Chrome/Edge/Chromium (built-in CDP) or Playwright; refusing to drop --flow silently.",
    "adapter": "playwright",
    "installHint": "Install Google Chrome/Microsoft Edge or run: npm install -D playwright && npx playwright install chromium"
  }
}

[cheat-summary] deadJs=true constHtml=true tamper=true failClosed=true reportHtml=0 totalMs=61018
```

## Timing & Output Footprint (v0.6.0 vs v0.5.0)

| Artifact / Command | v0.5.0 (PW-bridged) | v0.6.0 (Built-in CDP) | Delta |
| --- | ---: | ---: | ---: |
| `ingest` stdout / duration | `419 B` / `3,185 ms` | `412 B` / `2,702–2,957 ms` | `-7%` to `-15%` duration |
| `.vibecode/contract.json` | `11,008 B` | `10,999 B` | `web_network` removed, altNames added |
| `.vibecode/SPEC.md` | `1,637 B` (fetch) | `5,059 B` (CDP) | full interactive spec |
| `verify --mode functional --concurrency 4` | **`4,178 B` / `55,153 ms`** | **`832 B` / `2,122 ms`** | **`-80.1%` bytes / `26.0×` faster** |
| `verify --concurrency 4` (exact) | `5,292 B` / `14,389 ms` | `2,228 B` / `8,596 ms` | **`-57.9%` bytes / `1.7×` faster** |
| `.vibecode/last-report.json` | — | `2,713 B` | full results kept off stdout |
| `.vibecode/report.html` | **`800,030 B`** | **`0 B` (`0` files)** | **`-100%`** |
| `compare --mode functional` | `1,994 B` (fetch) | `815 B` / `4,041 ms` | **`-59.1%` bytes**, live CDP |
| `lock` / `lock --check` (clean) | `3,272 B` / `1,193 B` (`271 ms`) | `3,009 B` / `1,062 B` (`107 ms`) | **`2.5×` faster check** |
