# `vibecode-anything` — Principal Audit & Benchmark Report

> **Audit Scope:** Full code, contract-schema, test-realism, live end-to-end, and differential benchmark review of `vibecode-anything` against [implementation-plan.md](file:///D:/Project/vibecode-anything/docs/implementation-plan.md) and [vibecode-anything.md](file:///D:/Project/vibecode-anything/docs/ideas/vibecode-anything.md).  
> **Runtime Verified:** Node.js `v24.14.1` on Windows (`win32`), `"dependencies": {}` (zero npm runtime dependencies).  
> **Report Date:** 2026-12-03

---

## 1. Executive Verdict & Release Readiness

**Verdict: Conditional GO for release (Code & Engine Ready after Audit Fixes; Pre-Publish Repo Hygiene Required).**

The Executor delivered all 5 milestones (M1–M5) cleanly within a zero-dependency ESM architecture, and the implementation passes **43/43** `node --test` cases and catches **12/12 (100.0%)** injected subtle bugs across `cli`, `web`, `image`, and `video` (vs **0/12 (0.0%)** for a naive smoke-check baseline).

However, **14 concrete bugs and reliability gaps** were uncovered during the audit and **fixed directly** before sign-off — including silent relative-path failures in the CLI sandbox prober, CLI `--probe "--version"` misrouting into `--help`, duplicate CLI probes silently colliding/dropping, collapsed 1-region XY-cut layout extraction on the 3-column pricing card, false passes in the Web HTTP fallback (`<title>`, `<h1>` text, and `boundingBoxes`), and a video `stateMatchFloor` calibration flaw that failed to catch swapped steps (`0 -> 2 -> 1 -> 3`) on UI modal recordings.

### Pre-Publish Blockers (Non-Code / Packaging Hygiene)
1. **No Git commits yet:** `git log` reports `fatal: your current branch 'master' does not have any commits yet`; all workspace files are currently untracked (`??`). Commit and tag before `npm publish`.
2. **Version alignment (`0.1` vs `0.2`):** [package.json](file:///D:/Project/vibecode-anything/package.json#L3) and [cli.mjs](file:///D:/Project/vibecode-anything/src/cli.mjs#L11) declare `0.2.0` (matching the M1–M5 implementation scope), while the README license badge links to a missing `LICENSE` file (`LICENSE` does not exist on disk yet). Add `LICENSE` and confirm whether to tag `v0.2.0` (recommended) or `v0.1.0`.
3. **Optional adapter coverage in CI:** On this host, `ffmpeg`/`ffprobe` are present while `playwright` and `sharp` are absent. Live HTTP-fallback, frame-directory, and pure-Node PNG paths were exercised directly on real fixtures; Playwright interactive flows and `sharp` decoding were verified via injected mocks and binary fixtures.

---

## 2. Passed Checks & Architecture Audit

| Area | Status | Notes |
| :--- | :---: | :--- |
| Zero-dependency core | PASS | [package.json](file:///D:/Project/vibecode-anything/package.json#L1-L25) has no `dependencies` or `devDependencies`; only `node:*` built-ins are used in core. |
| Contract v0.2 & v0.1 migration | PASS | [schema.mjs](file:///D:/Project/vibecode-anything/src/core/schema.mjs#L31-L254) transparently upgrades v0.1 contracts without mutating input and validates all v0.2 fields/paths. |
| Two-tier parity gate | PASS | [parity.mjs](file:///D:/Project/vibecode-anything/src/core/parity.mjs#L8-L130) enforces hard 100% (`exit 1`), soft warn (`exit 0`), `--strict` fail (`exit 1`), and all-skipped `incomplete` (`exit 2`). |
| Cross-platform execution | PASS | [exec.mjs](file:///D:/Project/vibecode-anything/src/core/exec.mjs#L8-L99) tokenizes quoted paths without invoking a shell (`shell: false` default, Windows `.cmd`/`.bat` fallback). |
| Pure-Node visual engine | PASS | [png.mjs](file:///D:/Project/vibecode-anything/src/core/png.mjs#L54-L252) & [visual.mjs](file:///D:/Project/vibecode-anything/src/core/visual.mjs#L8-L433) decode/encode PNGs (types 0/2/3/4/6, filters 0–4) and compute SSIM, YIQ pixel-diff, dHash, palette similarity, and XY-cut layout IoU natively. |
| MCP stdio & client setup | PASS | [server.mjs](file:///D:/Project/vibecode-anything/src/mcp/server.mjs#L152-L427) speaks newline-delimited JSON-RPC 2.0 with clean stdout; [setup/index.mjs](file:///D:/Project/vibecode-anything/src/setup/index.mjs#L92-L165) idempotently deep-merges Claude Code, Cursor, and Antigravity configs. |
| A/B Benchmark protocol & tasks | PASS | [PROTOCOL.md](file:///D:/Project/vibecode-anything/benchmarks/PROTOCOL.md), [runner.mjs](file:///D:/Project/vibecode-anything/benchmarks/runner.mjs), and 4 offline reference tasks under `benchmarks/tasks/` + differential detector [run.mjs](file:///D:/Project/vibecode-anything/benchmarks/run.mjs). |

### `.vibecode/contract.json` Schema Consistency Across Ingestors & Oracles

| Modality | Ingestor Output (`type`, `severity`) | Oracle Consumer | Consistency Check |
| :--- | :--- | :--- | :--- |
| `cli` / `script` | `command` (`hard`) | [oracles/cli.mjs](file:///D:/Project/vibecode-anything/src/oracles/cli.mjs#L6-L132) | Verified end-to-end: `args`, `stdin`, `env`, `exitCode`, `goldenStdout`, `stderrContains`, `jsonSchema`, `jsonPaths`, `normalize`. |
| `web` / `url` | `web_route` (`hard`, `soft` w/ boxes), `web_flow` (`hard`), `web_network` (`hard`) | [oracles/web.mjs](file:///D:/Project/vibecode-anything/src/oracles/web.mjs#L64-L338) | Verified: HTTP fallback now checks `titleContains` + `landmark.textContains` and skips `boundingBoxes` (`ADAPTER_MISSING`) instead of falsely passing. |
| `image` | `image_layout` (`hard` dims/nonBlank; `soft` palette/regions/typography), `image_perceptual` (`soft`) | [oracles/image.mjs](file:///D:/Project/vibecode-anything/src/oracles/image.mjs#L103-L237) | Verified: dimension-only checks work via headers without `sharp`; soft mismatches emit diff PNG under `.vibecode/cache/diffs/`. |
| `video` | `video_timeline` (`hard` monotone sequence + `soft` perceptual/motion) | [oracles/video.mjs](file:///D:/Project/vibecode-anything/src/oracles/video.mjs#L192-L310) | Verified: adaptive `stateMatchFloor`, shared keyframe cache via `ctx.runtimeCache`, monotone `O(K*M)` DP, `.srt`/`.vtt` cue alignment. |
| `api` / `repo` | `http` (`hard`), `repo_exports` (`hard`) | [oracles/api-repo.mjs](file:///D:/Project/vibecode-anything/src/oracles/api-repo.mjs#L42-L162) | Verified: `query` params forwarded symmetrically in ingest and oracle; shared `scanExportsFromText` parser. |
| `rea` / `cli-anything` | Imports external JSON into Contract v0.2 (`command` / `http` / etc.) | Dispatched to domain oracle | Verified: valid v0.2 contracts validated via `validateContract`. |

---

## 3. Bugs & Gaps Found (With Exact `file:line` & Fixes Applied)

| # | Severity | Location | Root Cause | Fix Applied & Verified |
| :---: | :---: | :--- | :--- | :--- |
| 1 | **Critical** | [ingestors/cli.mjs:56-70,131](file:///D:/Project/vibecode-anything/src/ingestors/cli.mjs#L56-L70) | CLI probes run in an `os.tmpdir()` sandbox, so relative script paths like `--source "node ./ref.mjs"` failed with `MODULE_NOT_FOUND` (recording `exitCode: 1` for `--help`). | Added `resolveCommandTokens` against `options.cwd` before spawning in the sandbox + all-non-zero module error warning ([cli.mjs:235-236](file:///D:/Project/vibecode-anything/src/ingestors/cli.mjs#L235-L236)). |
| 2 | **Critical** | [src/cli.mjs:15-54](file:///D:/Project/vibecode-anything/src/cli.mjs#L15-L54) | `parseArgs` treated any `--flag` token starting with `--` as a new flag, so `--probe "--version"` or `--probe "--help"` set `flags.version=true` / `flags.help=true` and triggered help instead of probing. | Added explicit `VALUE_FLAGS` and `BOOL_FLAGS` sets so value flags consume their next argument verbatim even when starting with `--`. |
| 3 | **Critical** | [ingestors/cli.mjs:52-54,141,181-211](file:///D:/Project/vibecode-anything/src/ingestors/cli.mjs#L52-L54) | `probeKey(args)` ignored `stdin`/`env` (dropping `--probe` variants like `json` with empty stdin vs CSV stdin) and duplicate `args` would collide on `inv-cli-<slug>`. Also, explicit non-JSON probes (`filter`) only checked `exitCode`, missing dropped/wrong rows. | Keyed dedupe on `{ args, stdin, env }`, guaranteed unique `usedIds`, and recorded `goldenStdout` + `stderrContains` for explicit non-JSON probes ([cli.mjs:72-104](file:///D:/Project/vibecode-anything/src/ingestors/cli.mjs#L72-L104)). |
| 4 | **Critical** | [ingestors/video.mjs:391-405](file:///D:/Project/vibecode-anything/src/ingestors/video.mjs#L391-L405) | Static `stateMatchFloor: 0.70` failed to catch swapped wizard steps (`0 -> 2 -> 1 -> 3`) when UI states shared a static modal/page backdrop (`cross-state similarity = 0.892 > 0.70`). | Computed adaptive `stateMatchFloor` from max pairwise cross-state similarity during ingest (`0.9134` on `04-video-modal-wizard`), catching `100%` of reordered/skipped sequences. |
| 5 | **High** | [core/visual.mjs:259-330](file:///D:/Project/vibecode-anything/src/core/visual.mjs#L259-L330) | `edgeProfiles` computed horizontal `dx` differences only, missing horizontal band edges (`dy`) and splitting columns before rows—collapsing `03-image-pricing-card` into 1 bounding box (`[0,0,1,1]`). | Computed 2D `dx + dy` edge energy and split horizontal rows before vertical columns; pricing card now segments into **8 regions** (header, 6 card bands, footer). |
| 6 | **High** | [oracles/web.mjs:32-63,157-161](file:///D:/Project/vibecode-anything/src/oracles/web.mjs#L32-L63) & [ingestors/web.mjs:195-207,264-276](file:///D:/Project/vibecode-anything/src/ingestors/web.mjs#L195-L207) | Fetch fallback didn't emit `<title>` automatically during ingest, ignored `landmark.textContains` during verify, and silently marked `boundingBoxes` invariants as `pass` without Playwright. | Auto-captured `<title>`, enforced `landmark.textContains` across all matching elements (`extractAllLandmarks`), and threw `ADAPTER_MISSING` (`skipped`) for `boundingBoxes` without Playwright. |
| 7 | **High** | [core/parity.mjs:21-75](file:///D:/Project/vibecode-anything/src/core/parity.mjs#L21-L75) | Hard results with `status: "error"` bypassed `hardFailed`/`hardEvaluated`; skipped soft invariants (`score: 0`) dragged down `soft.meanScore`; individual soft failures (`status: "fail"`) could pass `--strict` if mean `>= 0.85`. | Counted `"error"` as hard failure, excluded `"skipped"` soft results from `softScores`, and enforced `softHasFail` under `softGateMode: "fail"`. |
| 8 | **High** | [core/schema.mjs:150-180,223](file:///D:/Project/vibecode-anything/src/core/schema.mjs#L150-L180) | `normalizeContract` coerced invalid `softGateMode` and non-numeric thresholds (and `NaN` turned to `null` via `JSON.parse(JSON.stringify(...))`) to valid defaults before `validateContract` ran; `validateContract` didn't guard `!Number.isFinite(v)`. | Preserved non-undefined threshold values/modes for validation, added `Number.isFinite` check, and mapped domain default invariant types cleanly. |
| 9 | **Medium** | [src/cli.mjs:154-166](file:///D:/Project/vibecode-anything/src/cli.mjs#L154-L166) | `cmdIngest` passed `path.basename(cwd)` to `makeDefaultContract`, discarding `--name`, and only recorded `[result.domain]` instead of all invariant domains. | Preserved `contractName` (`--name`) and collected all valid invariant domains (`target.domains`), also mirrored in [mcp/server.mjs:227-230](file:///D:/Project/vibecode-anything/src/mcp/server.mjs#L227-L230). |
| 10 | **Medium** | [core/exec.mjs:12-35](file:///D:/Project/vibecode-anything/src/core/exec.mjs#L12-L35) & [core/adapters.mjs:3-10](file:///D:/Project/vibecode-anything/src/core/adapters.mjs#L3-L10) | `splitCommand` dropped empty quoted arguments (`""` / `''`); `spawnOk` treated any numeric exit code (including `1`/`127`) as an available adapter. | Preserved empty quoted tokens with `hasToken`, and required `!res.error && res.status === 0` in `spawnOk` (with Windows `.cmd`/`.bat` support). |
| 11 | **Medium** | [core/png.mjs:208-221](file:///D:/Project/vibecode-anything/src/core/png.mjs#L208-L221) & [core/visual.mjs:11-36,159-162](file:///D:/Project/vibecode-anything/src/core/visual.mjs#L11-L36) | JPEG header loop lacked bounds/length guards on truncated segments; `decodeImage` did not fall back to `sharp` for interlaced/16-bit PNGs; `computeSSIM` clamped lower bound at `-1`. | Added JPEG bounds/length guards (`len < 2`, `off + 9 > buf.length`), PNG->`sharp` fallback, and `[0, 1]` SSIM clamping. |
| 12 | **Medium** | [ingestors/image.mjs:14-27,114](file:///D:/Project/vibecode-anything/src/ingestors/image.mjs#L14-L27) & [oracles/image.mjs:111-125](file:///D:/Project/vibecode-anything/src/oracles/image.mjs#L111-L125) | `image` ingestor treated uniform solid images as `nonBlank: true` (contradicting oracle), appended `.png` onto `.jpg` artifact names, omitted `typographyHierarchy` from `inv-img-layout`, and couldn't verify JPEG/WebP dimensions without `sharp`. | Aligned `isNonBlank` semantics, preserved file extension, included `typographyHierarchy`, and added header-only fast path for dimension-only `image_layout`. |
| 13 | **Medium** | [ingestors/cli.mjs:173](file:///D:/Project/vibecode-anything/src/ingestors/cli.mjs#L173), [ingestors/api-repo.mjs:71-79](file:///D:/Project/vibecode-anything/src/ingestors/api-repo.mjs#L71-L79), [oracles/api-repo.mjs:36-78](file:///D:/Project/vibecode-anything/src/oracles/api-repo.mjs#L36-L78) | `parseHelpSubcommands(helpRun.stdout) || ...` ignored stderr help because `[]` is truthy; API ingestor/oracle dropped `input.query` params; `scanExportsFromText`, `extractTitle`/`extractLandmarks`, `regionIoU`, and bridge wrappers were duplicated across files. | Fixed stderr fallback `if (subcommands.length === 0)`, forwarded `query` params, added `bodyExact`/`bodyContains`/`maxLatencyMs`, and deduplicated shared helpers across modules. |
| 14 | **Medium** | [oracles/video.mjs:190-200,255,275](file:///D:/Project/vibecode-anything/src/oracles/video.mjs#L190-L200) & [mcp/server.mjs:162,405-425](file:///D:/Project/vibecode-anything/src/mcp/server.mjs#L162) | Video oracle decoded candidate frames twice per run and ignored `tolerance.minPaletteSimilarity`; MCP `vibecode_status` omitted `adapters` probe info and dispatched stdin lines concurrently without serialization. | Cached candidate states in `ctx.runtimeCache`, honored `tolerance.minPaletteSimilarity`, added `adapters` to `vibecode_status`, and serialized MCP stdin lines via `lineQueue`. |

**Minor Remaining Non-Blocking Notes:**
- [benchmarks/runner.mjs](file:///D:/Project/vibecode-anything/benchmarks/runner.mjs) aggregates A/B trial JSONs from external agent runs and prepares golden contracts (`--prepare`), whereas [benchmarks/run.mjs](file:///D:/Project/vibecode-anything/benchmarks/run.mjs) is the immediate offline differential detection suite.
- HTML landmark parsing without Playwright ([ingestors/web.mjs:29-51](file:///D:/Project/vibecode-anything/src/ingestors/web.mjs#L29-L51)) assumes static SSR HTML and cannot execute SPA client rendering without `playwright` installed (which properly degrades with `ADAPTER_DEGRADED` / `ADAPTER_MISSING`).

---

## 4. Live Verification Results

### 4.1 Full Test Suite (`npm test`) — Executed After All Fixes (43/43 Passed)

```text
> vibecode-anything@0.2.0 test
> node --test ./test/*.test.mjs

✔ M1: auto-probing discovers help/subcommands/negative flag in a temp sandbox (585.3128ms)
✔ M1: matching clone passes differential oracle across args/stdin/stderr/JSON schema (968.0619ms)
✔ M1: broken clone fails with exit-code mismatch, JSON diff, and unified line diff (965.6141ms)
✔ M1: output normalizers prevent CRLF/ANSI/timestamp false failures (43.899ms)
✔ M1 regression: relative --source path, --name, --probe "--version", duplicate args w/ different stdin, and non-JSON goldenStdout (924.1585ms)
✔ init creates .vibecode/contract.json and verify passes against self (202.1417ms)
✔ M2: pure-node PNG round-trip encode/decode across RGB/RGBA/indexed fixtures (3.9509ms)
✔ M2: identical image scores ssim 1.0, diffRatio 0, IoU 1.0, palette 1.0 (6.4578ms)
✔ M2: minor 2px tweak passes soft thresholds (3.64ms)
✔ M2: major break warns (exit 0) by default and strict fails (exit 1) with diff PNG (261.9111ms)
✔ M2: mismatched dimensions trigger dimensionMismatch without crash (2.0837ms)
✔ M2: non-PNG without sharp returns exact header dims + ADAPTER_MISSING (3.1924ms)
✔ M2 regression: extractLayoutRegions segments 3-tier pricing card and header-only JPEG verify works without sharp (142.4201ms)
✔ M5: stdio MCP server runs initialize → tools → resources with clean JSON-RPC stdout (850.3514ms)
✔ M5: setup dry-run reports every planned change and writes nothing (2.2604ms)
✔ M5: setup deep-merges mcpServers, preserves unrelated keys, and copies SKILL.md (15.9019ms)
✔ M5: running setup twice is byte-for-byte idempotent (16.261ms)
✔ M5: setup rejects an invalid scope and warns on unknown clients (1.9056ms)
✔ M5: setup/mcp --help prints help and writes nothing (147.2522ms)
✔ M1: valid v0.2 multi-modal contract passes validateContract (2.4237ms)
✔ M1: invalid severity / duplicate ids / out-of-range thresholds report exact field paths (0.2055ms)
✔ M1: v0.1 contract normalizes transparently to v0.2 (0.5029ms)
✔ M1: validateJsonSchema catches missing required keys, wrong types, enum mismatches (0.4108ms)
✔ M1: queryJsonPath supports dotted and bracket paths (0.3262ms)
✔ M1: normalizeText and diff utilities (0.6287ms)
✔ M1: scoreReport enforces hard=100%, soft warn exit 0, strict soft fail exit 1, all-skipped incomplete exit 2 (0.5701ms)
✔ M1 regression: hard error status, skipped soft exclusion, strict individual soft fail, NaN/softGateMode validation (0.3771ms)
✔ M4: frame dir dedupes repeated frames, extracts 4 states, transitions, and subtitle cues (75.9872ms)
✔ M4: extra intermediate animation frames align via monotone DP (hard parity 1.0) (83.7658ms)
✔ M4: reversed state order fails hard order parity (43.9531ms)
✔ M4: wrong visual theme passes hard order but fails soft perceptual under --strict (67.8975ms)
✔ M4: mocked ffmpeg adapter parses scene timestamps and drives state extraction (23.3028ms)
✔ M4: missing ffmpeg on .mp4 yields ADAPTER_MISSING with --source ./frames/ fallback (33.0355ms)
✔ M4: alignMonotone enforces strictly increasing indices and skips unmatched (0.2594ms)
✔ M4: detectDomain treats a keyframe dir with .srt/.vtt sidecars as video (7.7317ms)
✔ M4: scoreReport maps hard failures to exit 1 and soft-only failures to warnings (0.3134ms)
✔ M3: HTTP fallback ingests routes + HTML landmarks without Playwright and verifies matching vs broken target (48.1392ms)
✔ M3: mocked Playwright ingests & replays web_flow, networkCalls, and boundingBoxes; fails on console error/missing POST (5.8335ms)
✔ M3: missing Playwright skips web_flow with ADAPTER_MISSING and sets incomplete when no other checks run (1.3556ms)
✔ M3: native http API oracle verifies JSON subset/schema (20.9864ms)
✔ M3: repo_exports catches missing exported function (17.6269ms)
✔ M3: rea & CLI-Anything bridge fixtures import cleanly into valid v0.2 contracts (3.7914ms)
✔ M3 regression: HTTP fallback checks title & h1 text, boundingBoxes without Playwright skips, http query params forward (14.9756ms)
ℹ tests 43
ℹ suites 0
ℹ pass 43
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3557.5807
```

### 4.2 End-to-End CLI Smoke Tests (Isolated Temp Workspaces)

- **CLI (`ingest` -> `verify` -> `diff`):** `ingest --domain cli --source "node ./ref.mjs" --name csv-smoke --probes probes.json --force` exited `0` (`11` invariants); clean `verify --target "node ./ref.mjs"` passed (`exit 0`, `hard.parity: 1`, `gate: "pass"`); mutated target failed (`exit 1`, `hard.parity: 0.9091`, `gate: "fail"`); `diff --invariant inv-cli-stats-column-amount` returned `"stdout differs from golden (1 added, 1 removed)"`.
- **Image (`ingest --domain image` -> `verify`):** Ingested `pricing.png` (`exit 0`, `3` invariants: `1` hard + `2` soft); matching target passed (`exit 0`, `compositeScore: 1`); inverted PNG warned under default mode (`exit 0`, `gate: "pass_with_warnings"`) and failed under `--strict` (`exit 1`, `gate: "fail"`, diff PNG written at `.vibecode/cache/diffs/inv-img-perceptual.png`).
- **Web/URL (`ingest --domain web` -> `verify`):** Against live `node:http` `02-web-kanban-mini` server (`--route / --route /board`), ingested `2` routes with graceful `ADAPTER_DEGRADED` warning (Playwright absent) and verified clean parity (`exit 0`, `gate: "pass"`).
- **Video (`ingest --domain video` -> `verify` + graceful `.mp4` handling):** Frame directory (`./frames` + `captions.srt`) ingested `2` invariants (`1` hard + `1` soft) and verified clean (`exit 0`, `hard.parity: 1`, `gate: "pass"`). On an unplayable `.mp4` with `ffmpeg` on PATH, ingest emitted `EXEC_ERROR` with `fallbackHint: "Pass a directory of PNG keyframes with --source ./frames/"`; when `VIBECODE_FFMPEG_PATH` / `VIBECODE_FFPROBE_PATH` pointed to missing binaries, CLI exited `2` with `ADAPTER_MISSING` + install/fallback hints.

---

## 5. Differential Benchmark Comparison (`node benchmarks/run.mjs`)

Created [run.mjs](file:///D:/Project/vibecode-anything/benchmarks/run.mjs) to measure contract generation speed, invariant coverage, and subtle-bug detection accuracy (**3 subtle bugs per modality = 12 mutations total**) against a naive baseline smoke check (exit 0 / HTTP 200 / valid PNG dims / 4 valid PNG frames).

### 5.1 Contract Generation Speed & Invariant Coverage

| Task | Domain | Ingest (ms) | Verify (ms) | Invariants (Hard / Soft) | Clean Gate |
| :--- | :--- | ---: | ---: | :---: | :--- |
| `01-cli-csv-tool` | `cli` | 588.2 | 579.8 | 13 (13 / 0) | `pass` (`1`) |
| `02-web-kanban-mini` | `web` | 33.2 | 9.2 | 2 (2 / 0) | `pass` (`1`) |
| `03-image-pricing-card` | `image` | 78.1 | 254.5 | 3 (1 / 2) | `pass` (`1`) |
| `04-video-modal-wizard` | `video` | 311.0 | 1039.2 | 2 (1 / 1) | `pass` (`1`) |

### 5.2 Subtle-Bug Detection Accuracy (Baseline vs. `vibecode-anything`)

| Domain | Injected Subtle Bug | Baseline Caught | Oracle Caught | Exact Oracle Diff Emitted |
| :--- | :--- | :---: | :---: | :--- |
| `cli` | `cli-filter-drops-row`: `filter` drops last matching row (exits `0`) | NO (false pass) | **YES** | `[inv-cli-filter-column-status-equals-done] stdout differs from golden (0 added, 1 removed)` |
| `cli` | `cli-stats-off-by-one-mean`: `stats` JSON returns `mean + 1` (exits `0`, valid schema) | NO (false pass) | **YES** | `[inv-cli-stats-column-amount] stdout differs from golden (1 added, 1 removed)` |
| `cli` | `cli-json-empty-stdin-exit0`: `json` on empty stdin prints `[]` + exits `0` instead of `2` | NO (false pass) | **YES** | `[inv-cli-json-no-stdin] exitCode expected [2], got 0` |
| `web` | `web-wrong-title`: `<title>` changed to `Task App` (HTTP `200`) | NO (false pass) | **YES** | `[inv-web-route] title missing "Mini Kanban" (got "Task App")` |
| `web` | `web-wrong-h1-text`: `<h1>` text changed to `Wrong Board` while tag kept (HTTP `200`) | NO (false pass) | **YES** | `[inv-web-route] landmark <h1> missing text "Mini Kanban"` |
| `web` | `web-missing-form-on-board`: `<form>` omitted on `/board` (HTTP `200`) | NO (false pass) | **YES** | `[inv-web-board] missing landmark <form>` |
| `image` | `img-wrong-brand-palette`: brand theme replaced with crimson/amber (`900x700` PNG) | NO (false pass) | **YES** | `[inv-img-layout] regionIoU 0.647 < 0.75` |
| `image` | `img-missing-third-column`: 3rd pricing column dropped (`900x700` PNG) | NO (false pass) | **YES** | `[inv-img-layout] regionIoU 0.500 < 0.75` |
| `image` | `img-dark-inversion`: light background & cards inverted to dark slate (`900x700` PNG) | NO (false pass) | **YES** | `[inv-img-layout] regionIoU 0.562 < 0.75` |
| `video` | `vid-swapped-order`: steps 1 and 2 reordered `0 -> 2 -> 1 -> 3` (`4` valid PNGs) | NO (false pass) | **YES** | `[inv-vid-timeline] state state-2 not reachable in monotonic order (best similarity 1.000 at candidate #1, floor 0.9134)` |
| `video` | `vid-skipped-step-1`: step 1 omitted `0 -> 0 -> 2 -> 3` (`4` valid PNGs) | NO (false pass) | **YES** | `[inv-vid-timeline] state state-1 not reachable in monotonic order (best similarity 0.892 at candidate #2, floor 0.9134)` |
| `video` | `vid-darkened-steps-2-3`: steps 2 & 3 brightness degraded 28% (`4` valid PNGs) | NO (false pass) | **YES** | `[inv-vid-perceptual] state-3: paletteSimilarity 0.7739 < 0.8` |

**Totals:** Baseline caught **0/12 (0.0%)** · `vibecode-anything` Differential Oracle caught **12/12 (100.0%)**.
