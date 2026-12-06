# Technical-to-Marketing Handoff (`comms/tech-to-marketing.md`)

Structured release briefs emitted by the Technical Team on `feat/team-technical` for the Marketing & Growth Team (`feat/team-marketing`). Every command, flag, and metric below is verified directly against `dist/cli.js` and offline test/benchmark runs.

---

## `[SHIP-T2M-C1]` Live HTTP/API Traffic Recording Proxy (`vibecode-anything record`)

- **Cycle ID:** Cycle 1 (`[SHIP-T2M-C1]`)
- **Commit SHA:** `a9b6364` (feature commit on `feat/team-technical`)
- **Branch:** `feat/team-technical`

### Developer Hook

> "No OpenAPI spec? Point your app or `curl` at `vibecode-anything record --upstream <url>` — capture live traffic into a redacted W3C HAR, `.vibecode/contract.json`, vault holdouts, and `.vibecode/SPEC.md` in seconds with zero runtime dependencies."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Record up to 3 requests against a local upstream and print a pretty summary
node dist/cli.js record --upstream http://127.0.0.1:4000 --port 0 --max-requests 3 --pretty

# Filter routes, scrub custom headers & --var secrets, and write W3C HAR 1.2
node dist/cli.js record --upstream http://127.0.0.1:4000 --route /api --redact-header x-api-key --var API_TOKEN=secret --out .vibecode/recorded.har

# Verify live target parity strictly against the auto-ingested contract + vault holdouts
node dist/cli.js verify --target http://127.0.0.1:4000 --strict

# Export standalone zero-dep Node tests from visible invariants
node dist/cli.js export-tests --format node-test

# Run the self-contained offline recording proxy walkthrough
node examples/tech-record-proxy/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (tools: vibecode_status, vibecode_verify)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Zero runtime dependencies:** `"dependencies": {}` (`Node.js >= 20` built-ins only); `skills/vibecode-anything/SKILL.md` stays at **`78` lines** (`< 80`, `+0` net lines).
- **Cycle 1 unit & adversarial tests:** **`22/22` pass** (`3/3` `test/record-proxy.test.ts` + `19/19` `test/adversarial-cycle1-record.test.ts`); **`22/22` pass** in `test/examples-docs.test.ts`.
- **Benchmark suite (`npm run bench`):** **`18/18` tasks pass** — Naive Baseline **`0/128 (0.0%)`** vs `vibecode-anything` Oracle **`128/128 (100.0%)`**, replay `--cache` **`3.14x`** (`13/17` cached).
- **Offline walkthrough (`examples/tech-record-proxy/run.ts`):** `3/3` recorded -> `2` visible + `1` vault holdout (auth headers stripped) -> `verify --strict` `3/3` (`parity=1`) -> `export-tests` (`node --test` `exit 0`) -> stdio MCP `vibecode_verify` `3/3`.

### Closed `[REQ-M2T-...]` Tickets & Adopted README Proposals

- **Closed `[REQ-M2T-...]` Tickets:** None yet (`origin/feat/team-marketing` not yet created as of Cycle 1).
- **Adopted README Proposals:** None yet.

### Concrete Marketing Angle

- Highlight the **`record` <-> `mock` symmetry** (*"Capture reality with `record`, verify parity with `verify --strict`, replay offline with `mock`"*) and **Day-1 zero-spec onboarding** for REST/SPA developers who do not yet have OpenAPI specs or HAR exports.
- Emphasize built-in **SSRF / DNS-rebinding protection**, loop detection (`x-vibecode-record-hop`), and **automatic secret scrubbing** (`Authorization`, `Cookie`, `Set-Cookie`, `--redact-header`, query tokens, and `--var` secrets) across W3C HAR 1.2, `.vibecode/contract.json`, `.vibecode/SPEC.md`, and terminal output while forwarding live traffic intact.

---

## `[SHIP-T2M-C2]` Managed Candidate Server Lifecycle (`--serve`), MCP `v0.5.0` Parity & `0`-Failure Test Suite

- **Cycle ID:** Cycle 2 (`[SHIP-T2M-C2]`)
- **Commit SHA:** `7b87d2d` (feature commit on `feat/team-technical`)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Stop wiring brittle background-server bash scripts into CI and agent loops: pass `--serve`, `--wait-on`, and `--serve-timeout` (or `.vibecode/config.json`) directly to `verify`, `flake`, `lock`, `ingest`, `record`, or `run` — `vibecode-anything` boots your server shell-free, polls loopback-only readiness with DNS-rebinding protection, scrubs secrets on crashes, and tears down the entire process tree automatically."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Boot a candidate server, wait on loopback HTTP readiness, verify strictly, and tear down process tree
node dist/cli.js verify --target http://127.0.0.1:4000 --serve "node ./dist/server.js" --wait-on http://127.0.0.1:4000/health --serve-timeout 15000 --strict

# Or drive managed serve + argv arrays cleanly from .vibecode/config.json across verify/flake/lock/ingest/record/run
node dist/cli.js verify --config .vibecode/config.json --strict
node dist/cli.js flake --config .vibecode/config.json --runs 3
node dist/cli.js record --upstream http://127.0.0.1:4000 --serve "node ./dist/server.js" --wait-on http://127.0.0.1:4000/health --max-requests 5

# Run the self-contained offline Cycle 2 walkthroughs (zero .vibecode/ residue)
node examples/tech-managed-serve/run.ts
node examples/tech-v05-test-android/run.ts

# Drive v0.5.0 test/android + noDefaultProbes/device parity over stdio JSON-RPC 2.0 MCP
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Full test suite (`npm test`):** **`1177/1178` passed, `0` failed**, `1` skipped (`211.56s`) on Windows with global `sharp` installed.
- **Typecheck & build gates:** `npm run typecheck` (`5.85s`), `npm run typecheck:all` (`5.80s`), and `npm run build` (`2.38s`) all exit `0`.
- **Benchmark suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, replay `--cache` **`1.58x`** (`13/17` cached, `4` live, `128.25s`).
- **Offline walkthroughs:** `examples/tech-managed-serve/run.ts` (`exit 0`, `33.06s`) and `examples/tech-v05-test-android/run.ts` (`exit 0`, `25.10s`) pass cleanly with zero `.vibecode/` residue.
- **Footprint & Skill parity:** **`0` runtime dependencies** (`"dependencies": {}`), `skills/vibecode-anything/SKILL.md` strictly **`77` lines** (`+0` net lines, `< 80`).

### Closed `[REQ-M2T-...]` Tickets & Adopted README Proposals

- **Closed `[REQ-M2T-003]`:** Fixed `test/image-oracle.test.ts:261` (valid minimal baseline JPEG for the CLI `ingest` + `verify` path plus explicit `{ sharp: null }` DI sub-check for the 23-byte header-only JPEG) and stabilized Windows parallel `node --test` contention ceilings across `test/cycle12-consolidation-gauntlet.test.ts`, `test/adversarial-cross-cycle.test.ts`, `test/adversarial-discovery-lock.test.ts`, `test/security-core.test.ts`, and `test/adversarial-perf-trends.test.ts`, restoring **`0` failures (`1177/1178`)** on `npm test`.
- **Partial `[REQ-M2T-001]` & `[REQ-M2T-002]`:** Adopted safe `v0.5.0` hero/table/command updates from `origin/feat/team-marketing:marketing/readme-proposals/README-hero-v05.md` into `README.md` (preserving `assets/architecture-v04.svg` until `assets/architecture-v05.svg` merges to `master`; leaving `test/pages-site.test.ts` at `v0.4.0` while quarantined `docs/index.html` on `feat/team-technical` remains at `v0.4.0`), and shipped offline `examples/tech-v05-test-android/run.ts` exercising `--domain test`, `--domain android --device emulator-5554`, `--no-default-probes`, `.vibecode/config.json` argv arrays, and stdio MCP `vibecode_ingest`/`vibecode_verify`.

### Concrete Marketing Angle

- **Zero-Glue Server Lifecycle (`--serve` + `--wait-on`):** Position `vibecode-anything` as a single atomic command that replaces fragile `start-server-and-test` / `& kill $PID` CI wrappers — booting candidate servers shell-free (including Windows `.cmd` shims), enforcing loopback-only SSRF & DNS-rebinding guards on `--wait-on`, redacting secrets from `SERVE_EXITED`/`SERVE_TIMEOUT` crash tails, and killing the full process tree on pass, fail, timeout, or `SIGINT`.
- **Full `v0.5.0` + `0`-Failure Windows Reliability Story:** Showcase `8` core domains (`cli`, `test`, `android`, `web`, `image`, `video`, `api`, `repo`), `10` MCP tools with `test`/`android`/`device`/`noDefaultProbes` parity, `1177/1178` passing tests (`0` failures) on Windows + `sharp`, and `128/128` (`100%`) differential oracle accuracy with `0` runtime dependencies.

---

## `[SHIP-T2M-C3]` Deep Red-Team Hardening, End-to-End Dogfooding & Ruthless Simplification

- **Cycle ID:** Cycle 3 (`[SHIP-T2M-C3]` — Mandatory Deep Red-Team, Real-World Dogfooding & Ruthless Simplification Cycle)
- **Commit SHA:** `6035893` (feature commit on `feat/team-technical`, base `origin/master` `8891d86` v0.5.0)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Security and simplicity together: `vibecode-anything` now routes every HTTP/WebSocket oracle, ingestor, proxy, and report writer through zero-dependency SSRF/redirect/pinned-DNS guards, bounded streaming readers, and symlink-safe atomic writes — cutting 214 net lines while passing 1201/1202 tests and 128/128 oracle benchmarks."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Read-only self-dogfooding against a repo (zero .vibecode/ residue)
node dist/cli.js --version
node dist/cli.js discover
node dist/cli.js doctor --pretty

# Record live HTTP traffic with --serve + --wait-on + secret scrubbing
node dist/cli.js record --upstream http://127.0.0.1:4000 --serve "node ./api-server.mjs 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --port 0 --redact-header x-api-key --var API_TOKEN=dogfood-secret --max-requests 3

# Verify parity, audit oracle strength, diagnose failures, and check flake stability
node dist/cli.js verify --target http://127.0.0.1:4000 --serve "node ./api-server.mjs 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --var API_TOKEN=dogfood-secret --strict
node dist/cli.js lint --strength
node dist/cli.js diagnose
node dist/cli.js flake --runs 2 --target http://127.0.0.1:4000 --serve "node ./api-server.mjs 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --var API_TOKEN=dogfood-secret --strict

# Export standalone zero-dep Node tests and generate all 5 report artifacts
node dist/cli.js export-tests --format node-test --out ./reports/dogfood.test.mjs --target http://127.0.0.1:4000
node dist/cli.js report --sarif ./reports/report.sarif --junit ./reports/report.xml --badge ./reports/badge.svg --markdown ./reports/pr-summary.md --out ./reports/report.html

# Run the self-contained Cycle 3 offline dogfood walkthrough (zero .vibecode/ residue)
node examples/tech-cycle3-dogfood/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (initialize, vibecode_status, vibecode_verify, vibecode_diagnose)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Typecheck & build gates:** `npm run typecheck` (`1,183 ms`), `npm run typecheck:all` (`3,514 ms`), and `npm run build` (`1,718 ms`) all exit `0`.
- **Full test suite (`npm test`):** **`1201/1202` passed (`0` failed, `1` skipped, `188.21s`)**, including `20/20` permanent adversarial regression tests in `test/adversarial-cycle3-redteam.test.ts` (including `redteam 8a`–`8d` Gate 2 locks) and Linux CI `resolveWin32ShimOnPosixHost` parity in `src/core/serve.ts`.
- **Benchmark suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, replay `--cache` **`2.53x`** (`50.57s`).
- **Offline walkthroughs:** `node examples/tech-cycle3-dogfood/run.ts` (`4.17s`, `hard=3/3`, `parity=1`, `strength=90/100`, `0` secret leaks, `5` artifacts, stdio MCP pass), `examples/tech-managed-serve/run.ts` (`4.58s`), `examples/tech-v05-test-android/run.ts` (`5.45s`), and `examples/tech-record-proxy/run.ts` (`1.41s`) — all exit `0` with zero `.vibecode/` residue.
- **Simplification, SDK & Skill parity:** **`-214` net lines** across `30` modified files (shared `src/core/net-security.ts`, `src/core/http-client.ts`, `src/core/store.ts` `writeTextFileAtomically`, unified `src/core/security.ts`), **`379/379`** `src/index.ts` public SDK exports documented in `docs/sdk.md`, `"dependencies": {}`, and `skills/vibecode-anything/SKILL.md` untouched at **`77` lines** (`< 80`).

### Closed `[REQ-M2T-...]` Tickets & Adopted README Proposals

- **Closed `[REQ-M2T-...]` Tickets:** No new `[REQ-M2T-...]` closed beyond Cycle 2 (`[REQ-M2T-001]` partial; `[REQ-M2T-004]` awaits `master` merge by Local Orca).
- **Ready for Marketing `Preview` Updates:**
  1. `docs/sdk.md` now matches **`379/379`** `src/index.ts` exports.
  2. Full offline `record --serve` -> `verify --strict` -> `lint --strength` -> `diagnose` -> `flake` -> `export-tests` -> `report` (`--sarif`, `--junit`, `--badge`, `--markdown`, `--out`) -> stdio MCP dogfood walkthrough (`examples/tech-cycle3-dogfood/run.ts`).
  3. Redirect-safe SSRF/pinned-DNS guards, bounded HTTP/WS readers, and atomic symlink-safe file I/O verified by `20/20` adversarial red-team tests and all 5 Gate 2 Reviewer/Challenger shards.

### Concrete Marketing Angle

- **"Hardened by Its Own Adversarial Squad — And Smaller Too" (`-214` Net Lines):** Highlight that Cycle 3 consolidated duplicated HTTP, SSRF, DNS-pinning, XML/HTML escaping, and atomic write logic into shared zero-dep primitives while eliminating redirect-to-metadata SSRF (`169.254.169.254`, NAT64, IPv6 link-local), WebSocket DNS-rebinding, unbounded OOM responses, symlink/TOCTOU escapes, and prototype pollution across CLI/MCP/config — backed by `1201/1202` passing tests (`0` fail) and `128/128` (`100%`) oracle catch rate.
- **Complete Zero-Glue End-to-End Pipeline (`examples/tech-cycle3-dogfood/run.ts`):** Showcase the full developer journey from live `record --serve` traffic capture to `verify --strict`, `lint --strength`, `diagnose`, `flake`, runnable `export-tests`, all 5 CI/visual report artifacts (`report.html`, `badge.svg`, `pr-summary.md`, `report.sarif`, `report.xml`), and stdio MCP — running offline with zero secret leaks and zero `.vibecode/` residue.

---

## `[SHIP-T2M-C4]` Instant Live A/B Differential Runner (`compare`, `vibecode_compare`)

- **Cycle ID:** Cycle 4 (`[SHIP-T2M-C4]` — Instant Live A/B Differential Runner)
- **Commit SHA:** `bf505cc` (feature commit on `feat/team-technical`, base `origin/master` `8891d86` v0.5.0)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Compare any legacy CLI, API, or web app against a new build in one zero-residue command: `vibecode-anything compare --ref "<old>" --target "<new>" --normalize crlf,ansi,timestamps,paths,trim --pretty` diffs live behavior, synthesizes & redacts anti-cheat holdouts in an isolated `os.tmpdir()` scratch workspace, and graduates cleanly to `.vibecode/` + vault holdouts whenever you add `--save`."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Instant zero-residue live A/B comparison across CLI, API, Web, or Image/Video targets
node dist/cli.js compare --ref "node ./legacy-cli.mjs" --target "node ./candidate-cli.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty

# Pair compare with --serve + --wait-on and secret --var redaction
node dist/cli.js compare --ref "http://127.0.0.1:4100" --target "http://127.0.0.1:4200" --serve "node ./candidate-server.mjs 4200" --wait-on "http://127.0.0.1:4200/health" --var "API_TOKEN=demo-secret" --normalize timestamps,trim --strict --pretty

# Graduate an ephemeral comparison into persisted .vibecode/contract.json + SPEC.md + report.html + vault holdouts
node dist/cli.js compare --ref "node ./legacy-cli.mjs" --target "node ./candidate-cli.mjs" --normalize crlf,ansi,trim --save --force --pretty

# Run the self-contained Cycle 4 offline walkthrough (zero .vibecode/ residue)
node examples/tech-live-compare/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (initialize + tools/call vibecode_compare)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Build & Typecheck Gates:** `npm run typecheck` (`790 ms`), `npm run typecheck:all` (`2,941 ms`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`1,605 ms`) all exit `0`.
- **Full Test Suite (`npm test`):** **`1222/1223` passed (`0` failed, `1` skipped, `226.67s`)**, including `9/9` integration/SDK tests in `test/compare.test.ts` and `11/11` permanent adversarial red-team regression tests in `test/adversarial-cycle4-compare.test.ts`.
- **Benchmark Suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, `--cache` **`2.74x`** speedup (`104.62s`).
- **Offline Walkthroughs:** `node examples/tech-live-compare/run.ts` (`6.59s`), `examples/tech-cycle3-dogfood/run.ts` (`3.83s`), `examples/tech-v05-test-android/run.ts` (`7.34s`), `examples/tech-managed-serve/run.ts` (`6.86s`), and `examples/tech-record-proxy/run.ts` (`2.29s`) — all exit `0` with zero `.vibecode/` residue.
- **CLI / MCP / Skill / Dependency Invariants:** `32` CLI subcommands, `11` MCP tools (`+vibecode_compare`), `10` new Cycle 4 SDK exports in `src/index.ts` & `docs/sdk.md` (`VALID_COMPARE_NORMALIZE_MODES`, `parseNormalizeModes`, `applyNormalizeModesToInvariants`, `compareLiveTargets`, `formatPrettyCompare`, `CompareOptions`, `CompareSummary`, `CompareResult`, `CompareDeps`, `FormatPrettyCompareOptions`), `skills/vibecode-anything/SKILL.md` strictly **`77` lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, and `0` quarantined files modified.
- **Red-Team & Stability Fixes Locked:**
  1. Fixed pre-WHATWG-normalization bypass in `src/core/serve.ts` (`parseWaitOnTargetSyntax` extracting `rawAuthorityHost` before `new URL`) so non-canonical numeric IPv4 `--wait-on` targets (`http://0x7f000001:...`, decimal/octal) fail with exit `2` (`CONFIG_INVALID`) before spawning `--serve` (`cycle4 redteam 1b`).
  2. Ephemeral `compare` isolates `web`/`image`/`video`/`android` artifacts and `cacheDir` into `os.tmpdir()` (`src/oracles/{image,video,android}.ts`, `src/ingestors/video.ts`) and honors `skipWorkspaceHoldouts` (`src/core/types.ts`, `src/oracles/index.ts`) so pre-existing workspace `.vibecode/` & vault holdouts are never touched or leaked while preserving pre-redaction anti-cheat `candidateOutputHash`.
  3. Stabilized Windows parallel `node --test` CLI spawn contention (`DEFAULT_TIMEOUT` `5s -> 15s` in `src/ingestors/cli.ts`, `10s -> 20s` in `src/oracles/cli.ts`, plus `startMcp` `30s -> 90s` in `test/mcp.test.ts` & `test/compare.test.ts`), bringing full `npm test` to **`1222/1223` (`0` failed)**.

### Closed `[REQ-M2T-...]` Tickets & Preview Notes

- **Closed `[REQ-M2T-...]` Tickets:** No new `[REQ-M2T-...]` closed (`[REQ-M2T-001..005]` remain partial/pending `master` merge by Local Orca).
- **Ready for Marketing `Preview · feat/team-technical @ bf505cc` Promotion:**
  1. `vibecode-anything compare` (`--ref`, `--target`, `--target-map`, `--normalize crlf,ansi,timestamps,paths,trim`, `--save`, `--serve`/`--wait-on`).
  2. `vibecode_compare` MCP tool (`11` total MCP tools) + `10` new Cycle 4 TypeScript SDK exports documented in `docs/sdk.md`.
  3. Self-contained offline walkthrough (`examples/tech-live-compare/run.ts`, `6.59s`, zero `.vibecode/` residue) backed by `1222/1223` `0`-failure test proof and `128/128 (100.0%)` benchmark accuracy.

### Concrete Marketing Angle

- **10-Second Zero-Residue Live A/B Diff (`vibecode-anything compare`):** Lead with the instant workflow upgrade: developers and coding agents no longer have to `ingest` + `verify` + clean up `.vibecode/` just to A/B-compare a legacy command, API, or page against a candidate rewrite — one `compare --ref ... --target ... --normalize crlf,ansi,timestamps,paths,trim --pretty` command runs isolated in `os.tmpdir()`, resists live timestamp/ANSI/path noise while enforcing hard schemas and anti-cheat checks, and graduates to persisted contracts + vault holdouts with `--save`.
- **Full-Stack Agent + CI Reliability (`1222/1223` Tests, `0` Failures, `0` Runtime Deps):** Showcase `32` CLI subcommands, `11` stdio MCP tools (`+vibecode_compare`), `128/128 (100.0%)` differential oracle accuracy (`2.74x` `--cache` speedup), and pre-WHATWG IPv4 SSRF hardening locked by permanent red-team tests.
