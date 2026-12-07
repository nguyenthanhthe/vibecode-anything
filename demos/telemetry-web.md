# Wave 1 OSS Gauntlet Telemetry & Bug Audit — `--domain web` (Windows)

- **Version tested:** `vibecode-anything@0.5.0` (commit base `239511a`, branch `nguyenthanhthe/gauntlet-web`)
- **Environment:** Windows (Node `v24.14.1`, npm `11.12.1`, Python `3.14`, PowerShell `5.1`, `gh 2.95.0`)
- **Pre-installed browsers detected on machine:**
  - Google Chrome: `C:\Program Files\Google\Chrome\Application\chrome.exe` *(found by `findSystemBrowser()`)*
  - Microsoft Edge: `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` *(works via `VIBECODE_CHROME_PATH`)*
  - Playwright Chromium cache: `%LOCALAPPDATA%\ms-playwright\chromium-1208\chrome-win64\chrome.exe` + `chromium_headless_shell-1208` *(works via `VIBECODE_CHROME_PATH`)*
  - Python Playwright bundled Node driver: `C:\Users\Admin\AppData\Roaming\Python\Python314\site-packages\playwright\driver\package` (`playwright-core@1.58.0`) — **not** discovered out-of-the-box because no `playwright`/`playwright-core` package exists in local `node_modules` or global npm (`D:\AppData\npm\node_modules`).
- **OSS Repos Battle-Tested (3/3 genuine third-party MIT, zero-dep HTML/CSS/JS rewrites, 33/33 live Chrome differential assertions passing):**
  1. [`web-2048`](web-2048/GAUNTLET_REPORT.md) — `gabrielecirulli/2048` (`13,516★`, MIT, `478b6ec346e3787f589e4af751378d06ded4cbbc`, target `611 LOC`)
  2. [`web-calculator`](web-calculator/GAUNTLET_REPORT.md) — `harsh98trivedi/Simple-JavaScript-Calculator` (`190★`, MIT, `25c0b121bf34c9f26681647f0da943d0ae8321c9`, target `586 LOC`)
  3. [`web-pmcalculator`](web-pmcalculator/GAUNTLET_REPORT.md) — `spot13/pmcalculator` (`226★`, MIT, `0621f37a7665a691339b45ff802c9ba712c7e9da`, target `266 LOC`)

## Executive Verdict: Does `--domain web` Work Out-of-the-Box on Windows?

**NO — not for interactive Web UI differential verification.**
Out-of-the-box (`package.json` has `"dependencies": {}`), `vibecode-anything` detects Google Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`) yet **refuses to drive it** because it has no native CDP fallback and requires an external `playwright`/`playwright-core` npm package. Every `--domain web` run silently degrades to naive regex HTTP fetch fallback, **drops `--flow` invariants while still exiting `0`**, and **passes targets whose entire JavaScript is replaced with a no-op stub comment**.

When `playwright-core@1.58.0` IS bridged via `NODE_PATH` (diagnostic Mode B, zero npm installs), Chrome, Edge, and `chromium-1208` all launch cleanly and `web_flow` catches dead-JS cheats `3/3` — **however, full `verify` STILL false-fails `3/3` independent rewrites with exit `1`** because `inv-web-route-network` records every upstream static filename (`.css`, legacy IE9 polyfill `.js`, `.woff`), cross-origin CDN path, and even **Google Analytics (`GET /gtag/js 200`, `POST /g/collect 204`)** as `severity: "hard"` invariants.

---

## 1. Used vs Unused Surface-Area Inventory

Repository scale: **103 TypeScript files, 120,155 total lines** (`src/cli.ts` alone is **3,519 lines**).

### CLI Commands Used (10 of 32 commands)

| Command | Invocations (Audit + Repro) | Flags Used | Needed for Core Gate? |
| --- | ---: | --- | --- |
| `ingest` | ~22 | `--domain web`, `--source`, `--route`, `--holdout-route`, `--flow`, `--force` | **YES** (core) |
| `verify` | ~68 | `--target`, `--no-report`, `--invariant`, `--mode functional`, `--strict`, `--concurrency 4`, `--pretty` | **YES** (core) |
| `lock` | ~18 | `--domain web`, `--source`, `--target`, `--force`, `--check` | **YES** (tamper gate) |
| `compare` | 6 | `--domain web`, `--ref`, `--target`, `--flow`, `--no-report` | **YES** (zero-residue A/B) |
| `doctor` | 5 | *(none)* | Useful (should be compact) |
| `--help` | 2 | *(none)* | Yes (must be slimmed) |
| `flake` | 1 | `--target`, `--runs 3`, `--invariant` | Diagnostic only |
| `lint` | 1 | `--strength` | Audited (gave inflated `score: 80` on empty JS contract) |
| `diagnose` | 1 | `--brief` | Audited (very compact: `82 B / 3 L`) |
| `status` | 1 | *(none)* | Audited (`2,631 B / 116 L`) |

### CLI Commands Never Needed (22 of 32 commands — prime Phase 2 slimdown targets)

| Command(s) | Backing File(s) | Lines of Code |
| --- | --- | ---: |
| `export-tests` | `src/core/test-exporter.ts` + `src/core/playwright-exporter.ts` | `3,379 + 1,503 = 4,882` |
| `export-server` | `src/core/server-export.ts` | `3,307` |
| `export-docs` | `src/core/docs-export.ts` | `2,881` |
| `export-graphql` | `src/core/graphql-export.ts` | `2,716` |
| `export-client` | `src/core/client-codegen.ts` | `2,588` |
| `mock` | `src/core/mock-server.ts` | `2,365` |
| `export-schema` | `src/core/schema-export.ts` | `2,277` |
| `export-load` | `src/core/load-export.ts` | `1,920` |
| `export-mcp` | `src/core/mcp-export.ts` | `1,802` |
| `record` | `src/core/record-proxy.ts` | `1,748` |
| `report` (`report.html` / badges) | `src/core/html-report.ts` + `src/core/badge.ts` | `1,617 + 307 = 1,924` |
| `export-openapi` | `src/core/openapi-export.ts` | `1,123` |
| `export-har` | `src/core/har-export.ts` | `1,080` |
| `export-ci` | `src/core/ci-export.ts` | `892` |
| `export-http` | `src/core/http-export.ts` | `759` |
| `init`, `run`, `watch`, `merge`, `diff`, `setup`, `mcp`, `--version` | *(various)* | — |

The **17 exporter / mock / record / HTML-report files alone total 32,264 lines (26.8% of `src/`)** and were 0% needed during real-OSS differential verification.

### MCP Tools & Prompts Inventory (`src/mcp/server.ts`)

- **Used in this gauntlet:** `0` (CLI-direct invocation in headless worker environment).
- **Registered but unused (11 tools + 2 prompts):** `vibecode_discover`, `vibecode_lock`, `vibecode_ingest`, `vibecode_verify`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_report`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`, `vibecode_compare`, `vibecode_rebuild_slice`, `vibecode_fix_failures`.

### Unused `--domain web` Flags / Features

- `--crawl-depth`, `--header`, `--storage-state`, `--wcag-level`, `--plugin`, `--affected`, `--cache`, `--serve` / `--wait-on` / `--serve-timeout`, `--target-map`, `--var`, `--slice`, `--reveal-holdouts`, `--no-fixtures`, `--allow-fixture-commands`, `--normalize`.

---

## 2. Agent Context / Token Bloat Measurement

Estimated tokens computed as `ceil(bytes / 4)`.

| Output / File | Mode | Bytes | Lines | Est. Tokens | Bloat Assessment |
| --- | --- | ---: | ---: | ---: | --- |
| `vibecode-anything --help` | CLI | `11,032 B` | `85` | `~2,758` | **High** — 32 commands & 12 `export-*` descriptions dumped on every help call. |
| `vibecode-anything doctor` | OOB / PW | `7,123–7,307 B` / `7,444 B` | `~180` | `~1,827` | **High** — emits all 7 MCP client path objects & 4 agent CLI probes in verbose pretty JSON. |
| `ingest` stdout | OOB / PW | `962–978 B` / `407–423 B` | `24` / `9` | `~245` / `~105` | Acceptable (OOB is 2.3x larger due to repeated `installHint` objects). |
| `verify` stdout (JSON default) | OOB | `1,872–2,080 B` | `88–89` | `~520` | Medium — pretty-printed 2-space JSON with full `candidateOutputHash` SHA-256s even on `pass`. |
| `verify` stdout (JSON default) | PW (6 invs) | `5,145–5,665 B` | — | `~1,350` | Medium-high — verbose network call mismatch lists & Playwright call logs. |
| `verify --pretty` stdout | OOB | `161–246 B` | `5–6` | `~40–62` | **Compact (9x smaller than default JSON)** — great baseline for default agent summary. |
| `compare` stdout | OOB | `1,970–1,994 B` | `81` | `~498` | Acceptable. |
| `lock` stdout | OOB | `3,224–3,279 B` | `104` | `~818` | Verbose — duplicates full nested `manifest` and `verify` fields. |
| `lock --check` stdout | clean / tamper | `1,187–1,195 B` / `1,316–1,324 B` | `30` / `32` | `~330` | Acceptable. |
| `lint --strength` stdout | OOB | `2,920 B` | `92` | `~730` | Verbose and misleading (`score: 80` on static-only HTML). |
| `status` stdout | OOB | `2,631 B` | `116` | `~658` | Verbose for routine checks. |
| `diagnose --brief` stdout | OOB | `82 B` | `3` | `~21` | **Excellent** agent-first density. |
| `.vibecode/contract.json` | OOB / PW | `1,595–2,031 B` / `8,888–11,008 B` | — | `~450` / `~2,500` | PW contract bloated by 8–15 static asset `networkCalls` + full `interactiveLandmarks`. |
| `.vibecode/report.html` *(default!)* | OOB | `24,742–25,738 B` | — | `~6,200` | **Unwanted by default** (`src/cli.ts:1294-1295, 1344-1349`). |
| `.vibecode/report.html` *(default!)* | PW (`web-2048`) | `109,611 B` | — | `~27,403` | **Severe bloat** (base64 PNGs embedded automatically). |
| `.vibecode/report.html` *(default!)* | PW (`web-pmcalculator`) | `158,000 B` | — | `~39,500` | **Severe bloat**. |
| `.vibecode/report.html` *(default!)* | PW (`web-calculator`) | **`800,030 B`** | — | **`~200,008`** | **Extreme bloat (0.8 MB)** generated on every `verify` unless `--no-report` is passed! |

---

## 3. Real Bugs, Flakes & DX Friction (Ranked P0 / P1 / P2)

### P0 — Critical Blockers

#### P0-1: Zero-dep Windows `--domain web` cannot launch already-installed Chrome / Edge / Chromium without `playwright` npm package
- **Root cause:** `src/core/adapters.ts:340-404, 448-461` (`resolvePackage` / `probeAdapters`). `findSystemBrowser()` (`src/core/adapters.ts:102-152`) **successfully finds** `C:\Program Files\Google\Chrome\Application\chrome.exe`, yet `adapters.ts` requires importing `playwright` or `playwright-core` from Node (`package.json` has `"dependencies": {}`). It neither speaks Chrome DevTools Protocol (CDP) natively nor checks Python's Playwright driver or `%LOCALAPPDATA%\ms-playwright`.
- **Repro:** `node dist/cli.js doctor`
- **Observed:** `playwright.status = "warn"`, `browserPath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"`, `Playwright is not available; web_route landmarks fall back to native HTTP fetch.`
- **Expected:** On Node >= 22/24 (native global `WebSocket` + `fetch`), launch detected Chrome/Edge/Chromium via `--headless=new --remote-debugging-port=0` and drive `Page`, `Runtime`, `Input`, `DOM`, `Network` over zero-dep CDP when `playwright` is absent.
- **Phase 2 Fix:** Add a compact (~250 LOC) zero-dep CDP adapter implementing `PlaywrightLike` (`goto`, `title`, `evaluate`, `$$eval`, `$eval`, `click`, `fill`, `press`, `selectOption`, `waitForSelector`, `waitForFunction`, `screenshot`, `setViewportSize`) backed by `findSystemBrowser()` + `%LOCALAPPDATA%\ms-playwright\chromium-*\chrome-win64\chrome.exe`.

#### P0-2: `ingest --domain web --flow <file.json>` silently drops the flow invariant and exits `0` without Playwright — letting dead-JS cheats pass `100%`
- **Root cause:** `src/ingestors/web.ts:802-812` pushes an `ADAPTER_MISSING` warning and skips pushing the `web_flow` invariant, then `ingest` returns `ok: true` and exits `0`.
- **Repro:** `node demos/web-2048/reproduce.mjs --cheat`
- **Observed:**
  - `ingest --flow flow.json` exits `0` with `invariants: 3` (only `/`, `/index.html`, `/__vibecode_not_found_probe__`; `inv-web-flow-2048` absent!).
  - `verify` against a target whose `app.js` is replaced with `/* cheat: stubbed no-op JS handlers */` exits **`0`** (`gate: pass`, `parity: 1`, `antiCheat: clean`) on **3/3 repos** (`web-2048`, `web-calculator`, `web-pmcalculator`).
  - `verify --invariant inv-web-flow-2048` exits `2` (`incomplete`).
- **Expected:** When `--flow` is explicitly requested and no browser driver is available, fail closed with exit `2` (`ADAPTER_MISSING`) — OR emit the `web_flow` invariant anyway and fail `verify` closed instead of falsely returning `pass`.
- **Phase 2 Fix:** Fail closed (`exit 2`) in `ingest` whenever an explicitly passed `--flow` cannot be materialized/verified, unless an explicit `--allow-degraded` opt-in is passed.

#### P0-3: `inv-web-route-network` records every static asset, legacy JS filename, cross-origin CDN, and Google Analytics tracker as a `severity: "hard"` invariant
- **Root cause:** `src/ingestors/web.ts:512-522, 634-648` attaches `page.on("response")` and records **every** response pathname (stripping origin!) except `/favicon.ico` as a **hard** `web_network` invariant. Moreover, `src/oracles/web.ts:901-904` passes `expectedCall.pathPattern` directly into `new RegExp(...)` without escaping regex metacharacters like `.`. And `--mode functional` (`src/core/visual-semantic.ts:638-644`) does **not** skip `web_network`.
- **Repro:** `node demos/web-2048/reproduce.mjs --playwright` (see also `web-calculator` and `web-pmcalculator`)
- **Observed:** **3/3 independent zero-dep rewrites fail `verify` with exit `1`** (even under `--mode functional`!):
  - `web-2048`: demands `GET /style/main.css 200`, `GET /js/bind_polyfill.js 200`, `GET /js/animframe_polyfill.js 200`, `ClearSans-*.woff` (15 calls).
  - `web-calculator`: demands `GET /styles/style.css 200`, `GET /scripts/script.js 200`, FontAwesome CDN `/ajax/libs/...`, Tailwind redirect `GET / 302` + `GET /3.4.17 200`, **and Google Analytics `GET /gtag/js 200` + `POST /g/collect 204`** (9 calls).
  - `web-pmcalculator`: demands `GET /styles.css`, `GET /script.js`, Bootstrap/jQuery/FontAwesome/rangeslider CDN paths (8 calls).
- **Expected:** `web_network` should only capture same-origin XHR/fetch/API data calls (or be opt-in / `soft`), never static `.css`/`.js`/font filenames or third-party analytics/CDN requests — otherwise every clean-room rewrite is punished for not copying upstream's exact bundler layout and trackers.
- **Phase 2 Fix:** Filter `onResponse` to same-origin `resourceType() === "fetch" | "xhr"` (or `application/json` / non-`STATIC_ASSET_RE`), escape regex metacharacters when building `pathPattern`, and default auto-inferred network calls to `soft` unless explicitly declared.

#### P0-4: `ingest --flow` never executes the flow against `--source` (not truly differential!)
- **Root cause:** `src/ingestors/web.ts:814-831` copies user-supplied `flow.steps` and `flow.expected` verbatim into `.vibecode/contract.json` without ever running them against `--source`.
- **Repro:** Pass a `flow.json` with a wrong assertion (`.calc-btn count: 24` when `Simple-JavaScript-Calculator` has `23`, or `"copied to clipboard successfully."` visible text when `pmcalculator` uses `window.alert()`).
- **Observed:** `ingest` exited `0` silently with zero validation on `--source`.
- **Expected:** Execute `flow.steps` against `--source` during `ingest` to validate caller assertions AND auto-record golden post-flow state (DOM text, input values, `localStorage` diff, URL, console/page errors) for differential comparison against `--target`.

---

### P1 — High-Impact Functional, Performance & Anti-Cheat Bugs

#### P1-1: Skipped hard invariants report `100.0%` hard parity and exit `0` (`[PASS]`)
- **Root cause:** `src/core/parity.ts:55-69, 92-97` excludes `status === "skipped"` from `hardEvaluated`, computing `hardParity = hardPassed / hardEvaluated` (`1.0` when `2/2` evaluated pass and `1` hard invariant was skipped!). Also sets `softMeanScore = 1.0` when `softEvaluated === 0` (`0/0 passed, mean 100.0%, 2 skipped`).
- **Observed (verbatim):** Ingesting `web-2048` with Playwright then running `verify --pretty` without Playwright returned exit **`0`**:
  `Hard Parity: [##########] 100.0% (2/2 passed, 1 skipped)` / `Soft Parity: [##########] 0/0 passed, mean 100.0%, 2 skipped`.
- **Phase 2 Fix:** Any skipped `hard` invariant (`hardSkipped > 0`) MUST downgrade gate status to `incomplete` (exit `2`) or `fail` (exit `1`), never `pass` (exit `0`). Report `N/A` (not `100.0%`) when `softEvaluated === 0`.

#### P1-2: Fetch-fallback `<main>` 80-char flattened `textContains` + un-decoded HTML entities
- **Root cause:** `src/ingestors/web.ts:111` sets `textContains: stripTags(m[1]).slice(0, 80)` on `<main>` (inconsistent with Playwright ingest at `src/ingestors/web.ts:591`, which only checks `h1`/`h2`). Meanwhile `stripTags()` (`src/ingestors/web.ts:65-76`) decodes only 4 entities (`&nbsp;`, `&amp;`, `&lt;`, `&gt;`), leaving `&times;`, `&minus;`, `&divide;`, `&radic;`, `&#9728;` raw. Additionally, `extractLandmarks` (`src/ingestors/web.ts:86, 106`) uses non-nesting regex `<tag\b[^>]*>([\s\S]*?)<\/tag>`, which truncates nested `<ul>`/`<table>` tags.
- **Observed (verbatim, pre-fix `web-calculator`):**
  `landmark <main> missing text "CALCULATOR ( ) C % 7 8 9 × 4 5 6 − 1 2 3 + 0 . ÷ √ x^y = Made with by Harsh Triv"` (hard fail, exit `1`).
- **Phase 2 Fix:** Remove `tag === "main"` from `textContains` (align with Playwright path), decode numeric & common named HTML entities, and reuse the real stack-based HTML parser already written in `src/oracles/ui-states.ts:118` (`parseStaticHtml`).

#### P1-3: `extractInteractiveLandmarks` penalizes better accessibility (`aria-label` overrides `placeholder`), misclassifies `<input type="range">`, skips `<a class="restart-button">`, and truncates at 20
- **Root cause:** `src/ingestors/web.ts:35, 355-360, 366-379` & `src/oracles/web.ts:98`.
  1. Adding `aria-label="Calculator display"` to `<input id="answer" placeholder="0">` broke `inv-web-route` (`missing interactive landmark textbox <input> ("0")`) because upstream lacked `aria-label` and fell back to `placeholder="0"`.
  2. `<input type="range">` (`ram-total`, `ram-reserved`, `ram-buffer`, `process-size` in `pmcalculator`) is classified as `role: "textbox"` instead of `"slider"`.
  3. Selector `a[href]` skips `<a class="restart-button">New Game</a>` in `2048` (an `<a>` without `href`), so `2048`'s sole gameplay button is invisible.
  4. Hard cap `if (out.length >= 20) break;` silently drops the bottom 7 buttons of `web-calculator` (`=`, `sqrt`, `^`, `⌫`, `0`, `.`, `/`).
- **Phase 2 Fix:** Store candidate accessible names as a list (`ariaLabel`, `placeholder`, `name`, `text`) and match any equivalent; map `input[type="range"] -> "slider"`; raise/dedupe cap or match by selector/id; include clickable `a[class*="button"]` / `[tabindex]`.

#### P1-4: One fresh Chrome process spawned per invariant (severe Windows CPU contention & latency spike up to `55.2 s`)
- **Root cause:** `src/oracles/web.ts:476` (`verifyRouteWithPlaywright`), `src/oracles/web.ts:698` (`verifyFlow`), `src/oracles/web.ts:876` (`verifyNetwork`), and `src/oracles/image.ts:172` each call `launchBrowser()` + `browser.close()` independently. Even `inv-web-holdout-404` spawns a full Chrome instance during `verify` (taking **8.8 s–24.7 s**!), contradicting `src/ingestors/web.ts:834` (`// never open a Playwright page for this probe`).
- **Observed:** On `web-calculator`, `verify --mode functional --concurrency 4` spawned 5 separate Chrome processes and took **`55,153 ms`** (~30.2 s per concurrent invariant + 24.7 s for the 404 holdout).
- **Phase 2 Fix:** Share a single `browser` instance per `verifyContract` run (opening isolated `BrowserContext`s per invariant), and route status-only 404 probes directly to native HTTP `fetch`.

#### P1-5: `web_flow` cannot assert `<input>.value`, `<textarea>.value`, attributes, element text, `localStorage`, range changes, or `window.alert()` dialogs
- **Root cause:** `src/oracles/web.ts:718-785`. `visibleText` checks `document.body.innerText` (excludes form control values!); `domAssertions` checks only `els.length`.
- **Impact:** Impossible to verify calculator display `#answer.value === "40"` directly or `pmcalculator` computed outputs `#max-children.value === "190"` after slider movement using `web_flow`.
- **Phase 2 Fix:** Extend `domAssertions` with `{ selector, value?, textContains?, attr?: { name, equals }, count?, minCount? }`, add `setValue` (dispatches `input` + `change`) and `storageAssertions` (`localStorage`/`sessionStorage`), and auto-capture `page.on("dialog")` messages.

#### P1-6: Default `verify` writes up to `800 KB` `.vibecode/report.html` unless `--no-report` is passed
- **Root cause:** `src/cli.ts:1294-1295, 1344-1349, 1528-1535` and `src/core/compare.ts:1239` generate `.vibecode/report.html` by default (`noReport = flags["no-report"] === true`).
- **Observed:** `24.7–25.7 KB` in fetch mode; `109.6 KB` (`web-2048`), `158.0 KB` (`web-pmcalculator`), and **`800,030 B` (`web-calculator`)** in Playwright mode.
- **Phase 2 Fix:** Invert default — in an agent-first gate, never write `report.html` unless `--html-report <path>` (or `report` subcommand) is explicitly requested.

#### P1-7: `antiCheat` reports `"clean"` on a constant-HTML stub server across `/` + `/index.html` + 404 holdout
- **Root cause:** `src/core/anti-cheat.ts:227-237, 395-396, 414`. `buildReferenceSignature()` for `web_route` omits `expected.status`, returning `null` for `inv-web-holdout-404` (`{ status: 404 }`), while `/` and `/index.html` share the exact same signature (`a.sig === b.sig`).
- **Observed:** Serving `"<title>Stub</title><div>Hello</div>"` with HTTP `200` on **every** URL returned `antiCheat: { status: "clean", reasons: [] }` (hard parity still caught it with exit `1`).
- **Phase 2 Fix:** Include `expected.status` (e.g. `200` vs `404`) in `web_route`'s reference signature so returning identical HTTP `200` HTML on both a real route and a `404` probe triggers `STUB_CONSTANT_OUTPUT`.

#### P1-8: `lint --strength` reports inflated `score: 80, issues: 0` for a static-only fetch-fallback web contract
- **Root cause:** `src/core/lint.ts` does not penalize `web_route` invariants with `tags: ["fetch-fallback"]` lacking any `web_flow` or `interactiveLandmarks` check.
- **Observed:** On `web-2048` fetch-fallback contract (which checks only `<title>2048</title>`, `<h1>2048</h1>`, and `404` — passing dead-JS stubs!), `lint --strength` exited `0` with `score: 80, issues: 0`.
- **Phase 2 Fix:** Cap oracle strength <= `40` and emit a warning when a `web` contract relies on `fetch-fallback` with zero interactive `web_flow` invariants.

---

### P2 — Medium / Low Bugs & DX Friction

1. **`--mode functional` still runs soft `web_route` `boundingBoxes` layout checks** (`src/core/visual-semantic.ts:638-644`): skips `image_perceptual`, but keeps `inv-web-route-layout` (`layoutIoU`), adding extra Chrome launches and `16.3–30.2 s` overhead.
2. **Duplicate `<form>` landmarks collapse into a `Set` during verification** (`src/ingestors/web.ts:588` vs `src/oracles/web.ts:131`): `web-pmcalculator` emits two `{"tag":"form","required":true}` entries, yet `verify` checks `have = new Set(...)`, so a page with only **1** `<form>` passes both.
3. **Off-screen slide-out elements included in `layoutIoU` bounding boxes** (`src/ingestors/web.ts:546-552`): `web-calculator`'s hidden drawer `<h2>History</h2>` (`translateX(100%)`, `x: 1.02, y: 1.04`) is stored in `boundingBoxes` and drags `layoutIoU` down (`0.590`).
4. **Synchronous `cmd.exe /c npm.cmd root -g` adds ~350–400 ms overhead to every CLI invocation on Windows** (`src/core/adapters.ts:154-179`): visible in `repro-web-2048-normal.txt` (`inv-web-route: 368 ms` vs `inv-web-holdout-index-html: 10 ms`, `inv-web-holdout-404: 7 ms`). Prefer checking `process.env.APPDATA/npm/node_modules` or `npm_config_prefix` directly via `fs.existsSync` before spawning `cmd.exe`.
5. **904 orphaned directories leaked in `~/.vibecode-vault/`** (`src/core/store.ts:25-40`): every ephemeral temp workspace creates a permanent `~/.vibecode-vault/<16-hex>/holdouts.json` entry with no TTL, GC command, or cleanup on `test`/ephemeral runs (`904` dirs observed on this host before our cleanup; all our `reproduce.mjs` scripts delete their own hash subdir in `finally`).
6. **`lock` schema inconsistencies on HTTP web sources** (`src/discovery/lock.ts:1170, 1322-1323`):
   - `lock.warnings` is `string[]` while `ingest.warnings` and `compare.warnings` are `Diagnostic[]` (`{ code, message, adapter, installHint }`).
   - `sourceFingerprint` is always the SHA-256 of empty string (`e3b0c44298fc1c14...`) with `fingerprintedFiles: []` for URL sources (`sourceChanged` is always `false`).
7. **2048 nondeterministic starting tiles cause `4.49%` pixel diff on self-verification:** Edge self-verify on `gabrielecirulli/2048` measured `diffPixels: 41,391 / 921,600` (`ssim: 0.9793`, passed threshold `0.85`). Providing an optional `--seed-rng <n>` `addInitScript` flag would enable deterministic pixel and gameplay verification for games/randomized UIs (proved `8/8` cell-for-cell parity on `2048`).
8. **No `web_route` `--pretty` default & redundant `candidateOutputHash` on passing runs:** Defaulting CLI output to compact JSONL/summary or omitting SHA-256 output hashes unless `--verbose` saves ~60–90% tokens per turn.
