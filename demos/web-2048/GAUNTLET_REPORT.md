# Gauntlet Report: `web-2048` (`gabrielecirulli/2048`)

## Upstream & Target Metadata

| Field | Value |
| --- | --- |
| Upstream repo | `gabrielecirulli/2048` (<https://github.com/gabrielecirulli/2048>) |
| Pinned HEAD SHA | `478b6ec346e3787f589e4af751378d06ded4cbbc` |
| License | `MIT` (Copyright 2014 Gabriele Cirulli) |
| Stars / Language | `13,516` / `JavaScript` (zero external CDN assets; local ClearSans webfonts) |
| Target rewrite | `demos/web-2048/target/` (`index.html` 52L, `style.css` 240L, `app.js` 319L — **611 LOC total**, 0 dependencies, 0 copied upstream files) |
| Holdout vault | External default `~/.vibecode-vault/<sha256-16>/holdouts.json` |
| Repro command | `node demos/web-2048/reproduce.mjs` (flags: `--cheat`, `--playwright`) |

## Summary Matrix

| Mode | Invariants Passed | Exit Code | Notes |
| --- | --- | --- | --- |
| Out-of-the-box `vibecode-anything` (`verify`) | `3/3` (1 visible + 2 holdouts) | `0` | **Degraded** to static HTTP fetch fallback (`ADAPTER_DEGRADED`); `--flow` silently dropped (`ADAPTER_MISSING`). |
| Out-of-the-box `compare --domain web` | `2/2` (1 visible + 1 holdout 404) | `0` | `parity: 1`, `461 ms`, `1,970 B / 81 L` |
| Out-of-the-box `lock` + `lock --check` | Clean baseline locked | `0` | `lock` `451 ms` (`3,224 B`), `lock --check` `202 ms` (`1,187 B`) |
| Playwright-bridged `verify --concurrency 4` | `5/6` (`inv-web-route` 1.0, `layout` 0.917, `visual` 0.909, `web_flow` 1.0, `holdout-404` 1.0) | `1` | **False-positive hard fail** on `inv-web-route-network` (demands upstream filenames `/style/main.css`, `/js/bind_polyfill.js`, `/js/animframe_polyfill.js`, etc.). |
| Playwright-bridged `verify --invariant inv-web-flow-2048` | `1/1` | `0` | `1,970 ms`, `1,140 B` |
| Head-to-head live Chrome differential (seeded RNG) | `8/8` | `0` | Exact cell-for-cell grid, score, `bestScore`, WASD/Vim, reload persistence, restart, `1024+1024` win overlay (`You win!`), and `Keep going`. |

## Verbatim Output: `node demos/web-2048/reproduce.mjs` (Exit `0`, `3,173 B`)

```text
Cloning gabrielecirulli/2048@478b6ec346e3787f589e4af751378d06ded4cbbc into temp dir...

[ingest] exit=0 (612ms, 974B)
{
  "ok": true,
  "command": "ingest",
  "domain": "web",
  "contractPath": "C:\\Users\\Admin\\AppData\\Roaming\\orca\\acp-temp\\antigravity\\run-LJi32Y\\vb-repro-web-2048-ogrBSk\\workspace\\.vibecode\\contract.json",
  "specPath": "C:\\Users\\Admin\\AppData\\Roaming\\orca\\acp-temp\\antigravity\\run-LJi32Y\\vb-repro-web-2048-ogrBSk\\workspace\\.vibecode\\SPEC.md",
  "invariants": 3,
  "holdouts": 2,
  "warnings": [
    {
      "code": "ADAPTER_DEGRADED",
      "message": "Playwright is not installed; using native fetch + HTML landmark fallback (web_flow/boundingBoxes unavailable).",
      "adapter": "playwright",
      "installHint": "npm install -D playwright && npx playwright install chromium"
    },
    {
      "code": "ADAPTER_MISSING",
      "message": "web_flow verification requires Playwright; flow invariant was not emitted.",
      "adapter": "playwright",
      "installHint": "npm install -D playwright && npx playwright install chromium"
    }
  ]
}

[verify:oob] exit=0 (581ms, 1873B)
{
  "schemaVersion": "0.2.0",
  "timestamp": "2026-12-07T05:53:52.044Z",
  "passed": 3,
  "total": 3,
  "parity": 1,
  "compositeScore": 1,
  "hard": { "passed": 3, "failed": 0, "skipped": 0, "evaluated": 3, "total": 3, "parity": 1 },
  "soft": { "passed": 0, "warned": 0, "failed": 0, "skipped": 0, "evaluated": 0, "total": 0, "meanScore": 1, "parity": 1 },
  "gate": { "passed": true, "status": "pass", "exitCode": 0, "reasons": [] },
  "nextAction": "none",
  "antiCheat": { "status": "clean", "reasons": [] },
  "results": [
    { "id": "inv-web-route", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "failures": [], "metrics": { "backend": "fetch", "status": 200, "title": "2048", "landmarkCount": 1, "candidateOutputHash": "18f2801e16020bc65a13e4abd91dae9dbb6f7aa0680291f062f6d58801ed4702" }, "durationMs": 368 },
    { "id": "inv-web-holdout-index-html", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "failures": [], "metrics": { "backend": "fetch", "status": 200, "title": "2048", "landmarkCount": 1, "candidateOutputHash": "18f2801e16020bc65a13e4abd91dae9dbb6f7aa0680291f062f6d58801ed4702" }, "durationMs": 10 },
    { "id": "inv-web-holdout-404", "type": "web_route", "severity": "hard", "status": "pass", "score": 1, "failures": [], "metrics": { "backend": "fetch", "status": 404, "title": "", "landmarkCount": 0, "candidateOutputHash": "0019dfc4b32d63c1392aa264aed2253c1e0c2fb09216f8e2cc269bbfb8bb49b5" }, "durationMs": 7 }
  ]
}

[lock] exit=0 (617ms) | [lock --check] exit=0 (189ms)
```

## Verbatim Anti-Cheat Proof

### 1. Out-of-the-box: `node demos/web-2048/reproduce.mjs --cheat` (Exit `1`, `4,663 B`)

- **Dead-JS blindspot (FALSE PASS):** Replacing `app.js` with `/* cheat: stubbed no-op JS handlers */` exited `0` (`510 ms`) because `--flow` was silently dropped on ingest without Playwright.
- **Constant-HTML stub (CAUGHT, exit `1`, `478 ms`):** Note `antiCheat.status` stayed `"clean"` (see `demos/telemetry-web.md` bug P1-7), while hard parity failed `0/3`:

```text
[cheat-blindspot:dead-js oob fetch-fallback] exit=0 (510ms) — FALSE PASS because --flow was dropped without Playwright

[cheat:constant-html-stub] exit=1 (478ms)
  "gate": { "passed": false, "status": "fail", "exitCode": 1, "reasons": ["Hard behavioral parity 0.0% < required 100.0%"] },
  "antiCheat": { "status": "clean", "reasons": [] },
  "results": [
    { "id": "inv-web-route", "status": "fail", "failures": ["title missing \"2048\" (got \"Stub\")", "missing landmark <h1>"] },
    { "id": "inv-web-holdout-index-html", "status": "fail", "failures": ["Holdout route /index.html"], "metrics": { "redacted": true } },
    { "id": "inv-web-holdout-404", "status": "fail", "failures": ["404 Not Found status handling"], "metrics": { "redacted": true } }
  ]
```

- **Contract tamper (`lock --check`, CAUGHT, exit `1`, `188 ms`):**

```json
{
  "exists": true,
  "valid": false,
  "contractTampered": true,
  "sourceChanged": false,
  "currentContractSha256": "20fb2aa8d38e6c86c299d2be2f9c33c72b04d23eeaaed0bfa8b602f8e7f2b291",
  "lockedContractSha256": "934afcdbd5c2752587c5a0c49588cdc945e3fc44b4fd32926e61ec0eaf7eac8f",
  "issues": [
    "Contract tamper detected: .vibecode\\contract.json SHA-256 (20fb2aa8d38e) does not match locked SHA-256 (934afcdbd5c2)."
  ]
}
```

### 2. Real Chrome (Playwright-bridged): `node demos/web-2048/reproduce.mjs --playwright --cheat` (Exit `1`, `2,360 B`)

```text
[ingest] exit=0 (3949ms, 423B)
[cheat:dead-js via web_flow] exit=1 (8197ms)
  FAIL: step waitForSelector failed: page.waitForSelector: Timeout 3000ms exceeded.
  Call log:
    - waiting for locator('.tile') to be visible
  ; domAssertion .tile: expected count 2, found 0
```

## Real-Browser Diagnostic & Live Differential Proof

### Playwright-bridged `vibecode-anything` (Google Chrome + Edge + Chromium-1208)

```text
[web-2048:ingest] exit=0 4462ms out=407B
[web-2048:verify] exit=1 5048ms out=5145B
  inv inv-web-route [web_route/hard]: pass score=1 ms=3448
  inv inv-web-route-layout [web_route/soft]: pass score=0.9170692431561996 ms=4533
  inv inv-web-visual-route [image_perceptual/soft]: pass score=0.9091163107282672 ms=4510
  inv inv-web-route-network [web_network/hard]: fail score=0 ms=3386 FAIL: missing network call GET /style/main.css 200; missing network call GET /js/bind_polyfill.js 200; missing network call GET /js/animframe_polyfill.js 200
  inv inv-web-flow-2048 [web_flow/hard]: pass score=1 ms=1364
  inv inv-web-holdout-404 [web_route/hard]: pass score=1 ms=1288
```

- Microsoft Edge (`VIBECODE_CHROME_PATH=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`): `ingest` exit `0` (`18,066 ms`), self-visual `ssim=0.9793`, `diffPixels=41,391/921,600` (`4.49%` variance from 2 random spawn tiles).
- `ms-playwright\chromium-1208` `flake --runs 3 --invariant inv-web-visual-route`: exit `0` (`6,484 ms`, `781 B / 34 L`, `deterministic_pass`).

### Head-to-head Chrome differential suite (`8/8` PASS)

```text
  [PASS] initial: tiles=["0,1:2","1,0:2"] score=0 best=0
  [PASS] afterMoves: tiles=["2,2:4","2,3:8","3,1:4","3,2:2","3,3:4"] score=24 best=24
  [PASS] afterWasdVim: tiles=["2,0:4","2,1:16","2,3:2","3,0:2","3,1:8"] score=60 best=60
  [PASS] afterReload: tiles=["2,0:4","2,1:16","2,3:2","3,0:2","3,1:8"] score=60 best=60
  [PASS] afterRestart: tiles=["0,1:2","1,0:2"] score=0 best=60
  [PASS] afterWin: {"score":2148,"won":true,"hasWonClass":true,"msg":"You win!"}
  [PASS] afterKeepPlaying: {"hasWonClass":false}
  [PASS] pageErrors: []
```

*(Note: Differential testing caught an RNG call-order difference on the first pass — upstream `game_manager.js:71-72` draws tile value before cell index. Swapping those two lines in `target/app.js` brought seeded parity from `3/8` to `8/8`.)*

## Timing & Output Footprint

| Artifact / Command | Bytes | Lines | Est. Tokens (~4 B/tok) | Duration |
| --- | ---: | ---: | ---: | ---: |
| `ingest` stdout (OOB / PW) | `962 B` / `407 B` | `24` / `9` | `~241` / `~102` | `626 ms` / `4,462 ms` |
| `.vibecode/contract.json` (OOB / PW) | `1,595 B` / `8,888 B` | — | `~399` / `~2,222` | — |
| `.vibecode/SPEC.md` (OOB) | `1,387 B` | — | `~347` | — |
| `verify` stdout JSON (OOB / PW) | `2,026 B` / `5,145 B` | `89` / — | `~507` / `~1,286` | `641 ms` / `5,048 ms` |
| `verify --pretty` stdout (OOB) | `161 B` | `5` | `~40` | — |
| `.vibecode/report.html` (auto-written, OOB / PW) | `24,742 B` / `109,611 B` | — | `~6,186` / `~27,403` | — |
| `compare` stdout (OOB) | `1,970 B` | `81` | `~493` | `461 ms` |
| `lock` stdout (OOB) | `3,224 B` | `104` | `~806` | `451 ms` |
| `lock --check` stdout (clean / tampered) | `1,187 B` / `1,316 B` | `30` / `32` | `~297` / `~329` | `202 ms` / `157 ms` |
| `lint --strength` (OOB) | `2,920 B` | `92` | `~730` | (score `80`, `0` issues despite dead-JS blindspot) |
| `diagnose --brief` (OOB) | `82 B` | `3` | `~21` | — |
| `status` (OOB) | `2,631 B` | `116` | `~658` | — |
