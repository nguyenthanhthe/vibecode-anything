# Gauntlet Report: `web-calculator` (`harsh98trivedi/Simple-JavaScript-Calculator`)

## Upstream & Target Metadata

| Field | Value |
| --- | --- |
| Upstream repo | `harsh98trivedi/Simple-JavaScript-Calculator` (<https://github.com/harsh98trivedi/Simple-JavaScript-Calculator>) |
| Pinned HEAD SHA | `25c0b121bf34c9f26681647f0da943d0ae8321c9` |
| License | `MIT` (Copyright 2023 harsh98trivedi) |
| Stars / Language | `190` / `HTML` (upstream loads Tailwind CDN, FontAwesome 6.5 CDN, Google Analytics `gtag.js`) |
| Target rewrite | `demos/web-calculator/target/` (`index.html` 81L, `style.css` 241L, `app.js` 264L — **586 LOC total**, 0 dependencies, safe recursive-descent BODMAS parser replacing upstream `Function()` eval, zero CDN trackers) |
| Holdout vault | External default `~/.vibecode-vault/<sha256-16>/holdouts.json` |
| Repro command | `node demos/web-calculator/reproduce.mjs` (flags: `--cheat`, `--playwright`) |

## Summary Matrix

| Mode | Invariants Passed | Exit Code | Notes |
| --- | --- | --- | --- |
| Out-of-the-box `vibecode-anything` (`verify`) | `3/3` (1 visible + 2 holdouts) | `0` | **Degraded** to static HTTP fetch fallback (`ADAPTER_DEGRADED`); `--flow` silently dropped (`ADAPTER_MISSING`). |
| Out-of-the-box `compare --domain web` | `2/2` (1 visible + 1 holdout 404) | `0` | `parity: 1`, `566 ms`, `1,994 B / 81 L` |
| Out-of-the-box `lock` + `lock --check` | Clean baseline locked | `0` | `lock` `609 ms` (`3,272 B`), `lock --check` `271 ms` (`1,193 B`) |
| Playwright-bridged `verify --concurrency 4` | `3/6` (hard `inv-web-route` 1.0, `web_flow` 1.0, `holdout-404` 1.0 PASS) | `1` | **False-positive hard fail** on `inv-web-route-network` (demands upstream `/styles/style.css`, `/scripts/script.js`, FontAwesome CDN, Tailwind `302 -> /3.4.17`, **and Google Analytics `GET /gtag/js 200` + `POST /g/collect 204`**!). Soft `layout` `0.590` & `visual` SSIM `0.605`. |
| Playwright-bridged `verify --invariant inv-web-flow-calculator` | `1/1` | `0` | `4,973 ms`, `1,147 B` |
| Head-to-head live Chrome differential | `16/16` | `0` | Exact parity across 23 buttons, BODMAS, `sqrt`, right-assoc `^`, rounding, div-by-0, `%` & `-2^2` upstream quirks, backspace, keyboard shortcuts, dark mode, and history drawer. |

## Pre-Fix False-Positives Exposed During Vibecoding

Before adapting `target/index.html` markup to work around two `vibecode-anything` ingestor bugs (documented with `src/` line citations in [telemetry-web.md](../telemetry-web.md)):

1. **Fetch-fallback `<main>` 80-char slice + un-decoded HTML entities (`src/ingestors/web.ts:65-76, 111`):**
   Using standard HTML entities (`&times;`, `&minus;`, `&divide;`, `&radic;`) and Unicode icon glyphs (`&#9728;`) inside `<main>` caused a **hard failure** (`exit 1`) in Mode A:
   ```text
   inv-web-route:fail(landmark <main> missing text "CALCULATOR ( ) C % 7 8 9 × 4 5 6 − 1 2 3 + 0 . ÷ √ x^y = Made with by Harsh Triv")
   ```
2. **Accessibility penalty on `aria-label` (`src/ingestors/web.ts:366-374`):**
   Adding `aria-label="Calculator display"` to `<input id="answer" placeholder="0">` caused a **hard failure** (`exit 1`) in Playwright Mode B because upstream had no `aria-label` and fell back to `placeholder="0"`:
   ```text
   inv inv-web-route [web_route/hard]: fail score=0 ms=2372 FAIL: missing interactive landmark textbox <input> ("0")
   ```

## Verbatim Output: `node demos/web-calculator/reproduce.mjs` (Exit `0`, `3,243 B`)

```text
Cloning harsh98trivedi/Simple-JavaScript-Calculator@25c0b121bf34c9f26681647f0da943d0ae8321c9 into temp dir...

[ingest] exit=0 (567ms, 974B)
{
  "ok": true,
  "command": "ingest",
  "domain": "web",
  "invariants": 3,
  "holdouts": 2,
  "warnings": [
    { "code": "ADAPTER_DEGRADED", "message": "Playwright is not installed; using native fetch + HTML landmark fallback (web_flow/boundingBoxes unavailable).", "adapter": "playwright" },
    { "code": "ADAPTER_MISSING", "message": "web_flow verification requires Playwright; flow invariant was not emitted.", "adapter": "playwright" }
  ]
}

[verify:oob] exit=0 (633ms, 1920B)
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:54:00.539Z",
  "passed": 3,
  "total": 3,
  "parity": 1,
  "compositeScore": 1,
  "hard": { "passed": 3, "failed": 0, "skipped": 0, "evaluated": 3, "total": 3, "parity": 1 },
  "gate": { "passed": true, "status": "pass", "exitCode": 0, "reasons": [] },
  "antiCheat": { "status": "clean", "reasons": [] },
  "results": [
    { "id": "inv-web-route", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "metrics": { "backend": "fetch", "status": 200, "title": "Simple JavaScript Calculator", "landmarkCount": 4, "candidateOutputHash": "9bf01a98563adb1a0815603f0eae478f4b649d9661624ea2d1c57dfb6518a681" }, "durationMs": 398 },
    { "id": "inv-web-holdout-index-html", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "metrics": { "backend": "fetch", "status": 200, "title": "Simple JavaScript Calculator", "landmarkCount": 4 }, "durationMs": 8 },
    { "id": "inv-web-holdout-404", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "metrics": { "backend": "fetch", "status": 404, "title": "", "landmarkCount": 0 }, "durationMs": 7 }
  ]
}

[lock] exit=0 (614ms) | [lock --check] exit=0 (239ms)
```

## Verbatim Anti-Cheat Proof

### 1. Out-of-the-box: `node demos/web-calculator/reproduce.mjs --cheat` (Exit `1`, `4,818 B`)

```text
[cheat-blindspot:dead-js oob fetch-fallback] exit=0 (479ms) — FALSE PASS because --flow was dropped without Playwright

[cheat:constant-html-stub] exit=1 (489ms)
  "gate": { "passed": false, "status": "fail", "exitCode": 1, "reasons": ["Hard behavioral parity 0.0% < required 100.0%"] },
  "antiCheat": { "status": "clean", "reasons": [] },
  "results": [
    { "id": "inv-web-route", "status": "fail", "failures": ["title missing \"Simple JavaScript Calculator\" (got \"Stub\")", "missing landmark <header>", "missing landmark <main>", "missing landmark <h1>", "missing landmark <h2>"] },
    { "id": "inv-web-holdout-index-html", "status": "fail", "failures": ["Holdout route /index.html"], "metrics": { "redacted": true } },
    { "id": "inv-web-holdout-404", "status": "fail", "failures": ["404 Not Found status handling"], "metrics": { "redacted": true } }
  ]

[cheat:contract-tamper lock --check] exit=1 (159ms)
  "valid": false,
  "contractTampered": true,
  "currentContractSha256": "73862c26d7d0d8de6858307491aff92db466d9f8b1461ec548ebb7aed47ff032",
  "lockedContractSha256": "35ddf35ef1211896da814132db08024ecf013794e7d9d125c59086f44f59a0a8",
  "issues": ["Contract tamper detected: .vibecode\\contract.json SHA-256 (73862c26d7d0) does not match locked SHA-256 (35ddf35ef121)."]
```

### 2. Real Chrome (Playwright-bridged): `node demos/web-calculator/reproduce.mjs --playwright --cheat` (Exit `1`, `2,203 B`)

```text
[ingest] exit=0 (3870ms, 423B)
[cheat:dead-js via web_flow] exit=1 (4945ms)
  "step waitFor failed: page.waitForFunction: Timeout 3000ms exceeded.",
  "visibleText missing \"(7+3)*4\"",
  "visibleText missing \"40\""
```

## Real-Browser Diagnostic & Live Differential Proof

### Playwright-bridged `vibecode-anything` (post-fix)

```text
[web-calculator:ingest] exit=0 3185ms out=419B
[web-calculator:verify] exit=1 14389ms out=5292B
  inv inv-web-route [web_route/hard]: pass score=1 ms=5120
  inv inv-web-route-layout [web_route/soft]: fail score=0.5904914894973864 ms=13458 FAIL: layoutIoU 0.590 < 0.75
  inv inv-web-visual-route [image_perceptual/soft]: fail score=0.6406159756662366 ms=4114 FAIL: ssim 0.6052 < 0.85; diffRatio 0.2767 > 0.25
  inv inv-web-route-network [web_network/hard]: fail score=0 ms=6391 FAIL: missing network call GET /styles/style.css 200; missing network call GET /scripts/script.js 200; missing network call GET /ajax/libs/font-awesome/6.5.0/css/all.min.css 200
  inv inv-web-flow-calculator [web_flow/hard]: pass score=1 ms=9626
  inv inv-web-holdout-404 [web_route/hard]: pass score=1 ms=8808
```

*(Note: Under `--mode functional --concurrency 4`, spawning 5 separate Chrome processes spiked total wall time to **55,153 ms** — ~30.2 s per concurrent browser process — and STILL failed `inv-web-route-network`!)*

### Head-to-head Chrome differential suite (`16/16` PASS)

```text
  [PASS] title: "Simple JavaScript Calculator"
  [PASS] btnCount: 23
  [PASS] e1 ((7+3)*4): "40"
  [PASS] e2 (sqrt(81)): "9"
  [PASS] e3 (2^3^2): "512"
  [PASS] e4 (10/3): "3.33"
  [PASS] e5 (5/0): "Err"
  [PASS] e6 (10%3 upstream regex quirk): "Err"
  [PASS] e7 (-2^2 JS ** precedence rule): "Err"
  [PASS] e8 (99⌫+1): "10"
  [PASS] kbRes (keyboard 6*7 Enter): "42"
  [PASS] darkAfterD: {"hasDark":true,"theme":"dark","pressed":"true"}
  [PASS] histCount: 6
  [PASS] histLatest: [{"expr":"9+1","res":10},{"expr":"6*7","res":42}]
  [PASS] histAfterClear: "No history yet"
  [PASS] pageErrors: []
```

## Timing & Output Footprint

| Artifact / Command | Bytes | Lines | Est. Tokens (~4 B/tok) | Duration |
| --- | ---: | ---: | ---: | ---: |
| `ingest` stdout (OOB / PW) | `974 B` / `419 B` | `24` / `9` | `~244` / `~105` | `423 ms` / `3,185 ms` |
| `.vibecode/contract.json` (OOB / PW) | `2,031 B` / `11,008 B` | — | `~508` / `~2,752` | — |
| `.vibecode/SPEC.md` (OOB) | `1,637 B` | — | `~409` | — |
| `verify` stdout JSON (OOB / PW) | `2,080 B` / `5,292 B` | `89` / — | `~520` / `~1,323` | `496 ms` / `14,389 ms` |
| `verify --mode functional --concurrency 4` (PW) | `4,178 B` | — | `~1,045` | `55,153 ms` |
| `.vibecode/report.html` (auto-written, OOB / PW) | `24,784 B` / **`800,030 B`** | — | `~6,196` / **`~200,008`** | — |
| `compare` stdout (OOB) | `1,994 B` | `81` | `~499` | `566 ms` |
| `lock` stdout (OOB) | `3,272 B` | `104` | `~818` | `609 ms` |
| `lock --check` stdout (clean / tampered) | `1,193 B` / `1,322 B` | `30` / `32` | `~298` / `~331` | `271 ms` / `226 ms` |
