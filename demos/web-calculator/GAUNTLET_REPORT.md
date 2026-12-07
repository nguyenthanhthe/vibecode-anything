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
| **v0.6.0 OOB CDP `verify --mode functional --concurrency 4`** | **`4/4` hard** (`4/6` total, 2 soft skipped) | **`0`** | **`2,122 ms`** | **`832 B`** | **26.0× faster** than v0.5.0's `55,153 ms`! `inv-web-route-network` CDN/Google Analytics false fail **FIXED**. `antiCheat: clean`. |
| **v0.6.0 OOB CDP `compare --mode functional`** | **`3/3` hard** (`3/5` total, 2 soft skipped) | **`0`** | **`4,041 ms`** | **`815 B`** | Live A/B CDP parity (`compositeScore: 1`, `warnings: []`). |
| **v0.6.0 OOB CDP `lock` + `lock --check`** | Clean baseline locked | **`0` / `0`** | `4,892 ms` / `107 ms` | `3,009 B` / `1,062 B` | `baselineVerified: true`, `baselineHardParity: 1`. |
| **v0.6.0 `reproduce.mjs --cheat` (all 4 guards)** | **`4/4` guards caught (`reportHtml=0`)** | **`0`** | `61,102 ms` | `8,632 B` | Dead-JS blindspot **CLOSED** out-of-the-box via built-in CDP `web_flow` (`4,075 ms`, `exit 1`). |
| **v0.6.0 fail-closed `VIBECODE_DISABLE_CDP=1`** | `ingest` / `verify` / `compare` | **`2` / `2` / `2`** | `126` / `177` / `142 ms` | — | Fails closed with `ADAPTER_MISSING`; `--allow-degraded` exits `0` (`206 ms`). |
| v0.6.0 OOB CDP `verify --concurrency 4` (default exact) | `4/6` (`4/4` hard, `0/2` soft: layout `0.590`, SSIM `0.5954`) | `1` | `8,596 ms` | `2,228 B` | **False-positive `STUB_CONSTANT_OUTPUT`** (**BUG-W2**) despite `4/4` hard passing. |
| v0.6.0 OOB CDP upstream self-verify (`--target up`, exact) | **`6/6` (`4/4` hard, `2/2` soft, `results: []`)** | **`1`** | `10,108 ms` | `636 B` | **Proves BUG-W2:** even identical upstream self-verify with `6/6` passing fails `STUB_CONSTANT_OUTPUT`! |
| v0.5.0 baseline (`--mode functional --concurrency 4`, PW) | `3/6` PW (`exit 1`) / `3/3` OOB fetch | `1` / `0` | **`55,153 ms`** / `633 ms` | `4,178 B` / `1,920 B` | v0.5.0 demanded `GET /gtag/js` & `POST /g/collect 204`, dropped `--flow` OOB, wrote **`800,030 B`** `report.html`. |
| Wave 1 live Chrome differential | `16/16` | `0` | — | — | 23 buttons, BODMAS, `sqrt`, right-assoc `^`, rounding, div-by-0, `%` & `-2^2` quirks, backspace, keyboard, dark mode, history. |

## v0.6.0 Regressions & `src/` Findings

1. **BUG-W2 (P0 — breaks default `exact` mode even on `6/6` upstream self-verify):** `src/core/anti-cheat.ts:329-337,418-450` + missing `expected.referenceOutputHash` in `src/ingestors/web.ts`.
   Comparing soft `inv-web-route-layout` (`path: "/"`, `expected.boundingBoxes`) against hard `inv-web-holdout-index-html` (`path: "/index.html"`) triggers `"STUB_CONSTANT_OUTPUT: 2 distinct web_route probes returned identical candidate output"` because `/` serves `/index.html` and `isSubsetCompatible()` unconditionally returns `false` when `boundingBoxes` is present. Self-verifying upstream (`--source up --target up`) passes `6/6` invariants (`results: []`) yet exits `1`! `--mode functional` skips `inv-web-route-layout` (`src/core/visual-semantic.ts:645-648`), exiting `0` cleanly.
2. **BUG-W3 (P1 — 0% browser pool hit rate on built-in CDP):** `src/oracles/index.ts:321,329` + `src/core/adapters.ts:561` + `src/core/cdp-browser.ts:725-734`.
   `browserPool` is keyed by `pw` object identity (`Map<object, Promise<...>>`), while `createCdpPlaywright(browser.path)` allocates a fresh object literal on every `loadPlaywright()` call. Observed live via `Win32_Process`: a single `verify --mode functional --concurrency 4` CLI process (PID `19620`) spawned 3 simultaneous `chrome.exe` processes (PIDs `38220`, `24768`, `19256`, distinct `vibecode-cdp-*` user-data dirs) at `14:42:37`. Built-in CDP is already **26.0× faster** than v0.5.0 Playwright (`2,122 ms` vs `55,153 ms`); fixing this pool key will cut launches from `3–5` Chrome processes down to `1`.
3. **BUG-W4 (P1 — `STUB_CONSTANT_OUTPUT` blind to constant-HTML 200 stubs in CDP mode):** `src/oracles/web.ts:421` vs `593` + `636-644`.
   Status-only `inv-web-holdout-404` runs HTTP `fetch` and hashes `stripTags(obs.html)` (`sha256("Stub Stub Hello") = ab042e9be22b...`), whereas `inv-web-route` runs CDP and hashes `document.body.innerText` (`sha256("Stub Hello") = 050389929880...`). `antiCheat.status` stays `"clean"` on a constant-HTML 200 stub (hard parity still catches it `0/4`, `exit 1`).
4. **Minor notes:** `constant-html-stub` took `49,797 ms` because `verifyFlow` (`src/oracles/web.ts:814-816`) does not short-circuit after the first failed `click`, waiting all 9×5s click timeouts + 3s `waitFor`. Also `metrics.backend` is hardcoded `"playwright"` (`src/oracles/web.ts:520,740,766,953`).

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
