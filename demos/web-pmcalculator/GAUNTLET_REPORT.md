# Gauntlet Report: `web-pmcalculator` (`spot13/pmcalculator`)

## Upstream & Target Metadata

| Field | Value |
| --- | --- |
| Upstream repo | `spot13/pmcalculator` (<https://github.com/spot13/pmcalculator>) |
| Pinned HEAD SHA | `0621f37a7665a691339b45ff802c9ba712c7e9da` |
| License | `MIT` (Copyright 2019 Chris Moore) |
| Stars / Language | `226` / `HTML` (upstream loads Bootstrap 4, FontAwesome 4.7, jQuery 3.2.1, rangeslider.js 2.3.0 from CDNs) |
| Target rewrite | `demos/web-pmcalculator/target/` (`index.html` 87L, `style.css` 116L, `app.js` 63L — **266 LOC total**, 0 dependencies, preserves exact upstream `<title>PHP-FPM Process Caluculator</title>` spelling for hard `titleContains` parity) |
| Holdout vault | External default `~/.vibecode-vault/<sha256-16>/holdouts.json` |
| Repro command | `node demos/web-pmcalculator/reproduce.mjs` (flags: `--cheat`, `--playwright`) |

## Summary Matrix

| Mode | Invariants Passed | Exit Code | Notes |
| --- | --- | --- | --- |
| Out-of-the-box `vibecode-anything` (`verify`) | `3/3` (1 visible + 2 holdouts) | `0` | **Degraded** to static HTTP fetch fallback (`ADAPTER_DEGRADED`); `--flow` silently dropped (`ADAPTER_MISSING`). |
| Out-of-the-box `compare --domain web` | `2/2` (1 visible + 1 holdout 404) | `0` | `parity: 1`, `644 ms`, `1,993 B / 81 L` |
| Out-of-the-box `lock` + `lock --check` | Clean baseline locked | `0` | `lock` `583 ms` (`3,279 B`), `lock --check` `183 ms` (`1,195 B`) |
| Playwright-bridged `verify --concurrency 4` | `4/6` (hard `inv-web-route` 1.0, soft `layout` 0.796, hard `web_flow` 1.0, hard `holdout-404` 1.0 PASS) | `1` | **False-positive hard fail** on `inv-web-route-network` (demands upstream `/styles.css`, `/script.js`, Bootstrap, FontAwesome, jQuery, rangeslider CDN paths). Soft `visual` SSIM `0.763`. |
| Playwright-bridged `verify --invariant inv-web-flow-pmcalculator` | `1/1` | `0` | `2,169 ms`, `1,185 B` |
| Head-to-head live Chrome differential | `9/9` | `0` | Exact title, initial defaults (`2.7` / `2765` / `86` / `21` / `21` / `64`), initial `#copyPasteArea`, and 5 slider sweeps including `0%` and `100%` buffer edge cases. |

## Notable `web_flow` & Upstream Observations

- **`web_flow` cannot assert `<input>.value` or `<textarea>.value` (`src/oracles/web.ts:761-785`):** `visibleText` checks `document.body.innerText` (which excludes form control values) and `domAssertions` checks only element counts (`els.length`). Consequently, we verified computed PHP-FPM values via our secondary live Chrome differential suite (`9/9` PASS), while `web_flow` checks form/slider counts and `#buttonCopy` status text.
- **Unvalidated `--flow` on `ingest` (`src/ingestors/web.ts:814-831`):** Even with Playwright active, `ingest --flow` copies `flow.expected` verbatim without executing it on `--source`. (Upstream `#buttonCopy` calls `window.alert('copied to clipboard successfully.')`, whereas our target writes the same text into inline `#copy-status` with `aria-live="polite"`; `ingest` never caught that discrepancy.)
- **Upstream quirk improved:** In `spot13/pmcalculator/script.js:27-30`, `generateConfigCopy()` is only invoked once on `document.ready`, not inside `sum()`. Our target matches the exact initial `#copyPasteArea` output and also keeps it live-updated when sliders move.
- **Range input role bug (`src/ingestors/web.ts:355-360`):** `extractInteractiveLandmarks` labeled all 4 `<input type="range">` sliders as `role: "textbox"` instead of `"slider"`.

## Verbatim Output: `node demos/web-pmcalculator/reproduce.mjs` (Exit `0`, `3,221 B`)

```text
Cloning spot13/pmcalculator@0621f37a7665a691339b45ff802c9ba712c7e9da into temp dir...

[ingest] exit=0 (672ms, 978B)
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

[verify:oob] exit=0 (626ms, 1918B)
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:55:12.186Z",
  "passed": 3,
  "total": 3,
  "parity": 1,
  "compositeScore": 1,
  "hard": { "passed": 3, "failed": 0, "skipped": 0, "evaluated": 3, "total": 3, "parity": 1 },
  "gate": { "passed": true, "status": "pass", "exitCode": 0, "reasons": [] },
  "antiCheat": { "status": "clean", "reasons": [] },
  "results": [
    { "id": "inv-web-route", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "metrics": { "backend": "fetch", "status": 200, "title": "PHP-FPM Process Caluculator", "landmarkCount": 3, "candidateOutputHash": "04cbc57f9d3fca534174b3fd7667376ec7ffe2facd0f4eba5afa547f909276ce" }, "durationMs": 405 },
    { "id": "inv-web-holdout-index-html", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "metrics": { "backend": "fetch", "status": 200, "title": "PHP-FPM Process Caluculator", "landmarkCount": 3 }, "durationMs": 8 },
    { "id": "inv-web-holdout-404", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "metrics": { "backend": "fetch", "status": 404, "title": "", "landmarkCount": 0 }, "durationMs": 5 }
  ]
}

[lock] exit=0 (555ms) | [lock --check] exit=0 (187ms)
```

## Verbatim Anti-Cheat Proof

### 1. Out-of-the-box: `node demos/web-pmcalculator/reproduce.mjs --cheat` (Exit `1`, `4,729 B`)

```text
[cheat-blindspot:dead-js oob fetch-fallback] exit=0 (496ms) — FALSE PASS because --flow was dropped without Playwright

[cheat:constant-html-stub] exit=1 (643ms)
  "gate": { "passed": false, "status": "fail", "exitCode": 1, "reasons": ["Hard behavioral parity 0.0% < required 100.0%"] },
  "antiCheat": { "status": "clean", "reasons": [] },
  "results": [
    { "id": "inv-web-route", "status": "fail", "failures": ["title missing \"PHP-FPM Process Caluculator\" (got \"Stub\")", "missing landmark <header>", "missing landmark <form>"] },
    { "id": "inv-web-holdout-index-html", "status": "fail", "failures": ["Holdout route /index.html"], "metrics": { "redacted": true } },
    { "id": "inv-web-holdout-404", "status": "fail", "failures": ["404 Not Found status handling"], "metrics": { "redacted": true } }
  ]

[cheat:contract-tamper lock --check] exit=1 (143ms)
  "valid": false,
  "contractTampered": true,
  "currentContractSha256": "035647e7a840c69516d94151bbc110865da53328a21b54858108e1097d4f354e",
  "lockedContractSha256": "a22f63e5ce42f7b465e2874109a53f214077e4d2846fdfe4b88598efb936ec18",
  "issues": ["Contract tamper detected: .vibecode\\contract.json SHA-256 (035647e7a840) does not match locked SHA-256 (a22f63e5ce42)."]
```

### 2. Real Chrome (Playwright-bridged): `node demos/web-pmcalculator/reproduce.mjs --playwright --cheat` (Exit `1`, `2,131 B`)

```text
[ingest] exit=0 (9601ms, 427B)
[cheat:dead-js via web_flow] exit=1 (1754ms)
  "visibleText missing \"copied to clipboard successfully.\""
  "visibleTextLength": 281
```

## Real-Browser Diagnostic & Live Differential Proof

### Playwright-bridged `vibecode-anything`

```text
[web-pmcalculator:ingest] exit=0 2919ms out=423B
[web-pmcalculator:verify] exit=1 6041ms out=5186B
  inv inv-web-route [web_route/hard]: pass score=1 ms=2496
  inv inv-web-route-layout [web_route/soft]: pass score=0.7963079704222471 ms=2370
  inv inv-web-visual-route [image_perceptual/soft]: fail score=0.8190380184197708 ms=5757 FAIL: ssim 0.7630 < 0.85
  inv inv-web-route-network [web_network/hard]: fail score=0 ms=2478 FAIL: missing network call GET /styles.css 200; missing network call GET /script.js 200; missing network call GET /font-awesome/4.7.0/css/font-awesome.min.css 200
  inv inv-web-flow-pmcalculator [web_flow/hard]: pass score=1 ms=3405
  inv inv-web-holdout-404 [web_route/hard]: pass score=1 ms=3296
```

### Head-to-head Chrome differential suite (`9/9` PASS)

```text
  [PASS] title: "PHP-FPM Process Caluculator"
  [PASS] initial (4/1/10/32): {"availGb":"2.7","availMb":"2765","maxChildren":"86","startServers":"21","minSpare":"21","maxSpare":"64"}
  [PASS] initialCopyArea: "pm.max_children = 86\npm.start_servers = 21\npm.min_spare_servers = 21\npm.max_spare_servers = 64"
  [PASS] case16gb (16/2/15/64): {"availGb":"11.9","availMb":"12186","maxChildren":"190","startServers":"47","minSpare":"47","maxSpare":"142"}
  [PASS] case64gb (64/4/20/128): {"availGb":"48","availMb":"49152","maxChildren":"384","startServers":"96","minSpare":"96","maxSpare":"288"}
  [PASS] caseHoldoutSmall (2/0.5/5/48): {"availGb":"1.4","availMb":"1434","maxChildren":"29","startServers":"7","minSpare":"7","maxSpare":"21"}
  [PASS] caseHoldoutZeroBuf (8/1.25/0/50): {"availGb":"6.8","availMb":"6963","maxChildren":"139","startServers":"34","minSpare":"34","maxSpare":"104"}
  [PASS] caseHoldoutMaxBuf (8/1/100/32): {"availGb":"0","availMb":"0","maxChildren":"0","startServers":"0","minSpare":"0","maxSpare":"0"}
  [PASS] pageErrors: []
```

## Timing & Output Footprint

| Artifact / Command | Bytes | Lines | Est. Tokens (~4 B/tok) | Duration |
| --- | ---: | ---: | ---: | ---: |
| `ingest` stdout (OOB / PW) | `978 B` / `423 B` | `24` / `9` | `~245` / `~106` | `698 ms` / `2,919 ms` |
| `.vibecode/contract.json` (OOB / PW) | `1,675 B` / `9,169 B` | — | `~419` / `~2,292` | — |
| `.vibecode/SPEC.md` (OOB) | `1,430 B` | — | `~358` | — |
| `verify` stdout JSON (OOB / PW) | `2,080 B` / `5,186 B` | `89` / — | `~520` / `~1,297` | `689 ms` / `6,041 ms` |
| `.vibecode/report.html` (auto-written, OOB / PW) | `24,789 B` / `158,000 B` | — | `~6,197` / `~39,500` | — |
| `compare` stdout (OOB) | `1,993 B` | `81` | `~498` | `644 ms` |
| `lock` stdout (OOB) | `3,279 B` | `104` | `~820` | `583 ms` |
| `lock --check` stdout (clean / tampered) | `1,195 B` / `1,324 B` | `30` / `32` | `~299` / `~331` | `183 ms` / `173 ms` |
