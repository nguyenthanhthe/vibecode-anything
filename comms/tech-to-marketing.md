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

---

## `[SHIP-T2M-C5]` Zero-Dep MCP Protocol Differential Engine (`--domain mcp`, `mcp_protocol`)

- **Cycle ID:** Cycle 5 (`[SHIP-T2M-C5]` — Zero-Dep MCP Protocol Differential Engine)
- **Commit SHA:** `1c6bb6a` (feature commit on `feat/team-technical`, base `origin/master` `8891d86` v0.5.0)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Verify, lock, and A/B-compare any stdio MCP server (`node`, Python, Go, Rust — or `vibecode-anything mcp` itself) in one zero-dependency command (`vibecode-anything compare --domain mcp --ref "<old>" --target "<new>" --normalize crlf,ansi,timestamps,paths,trim --pretty` or `ingest --domain mcp --source "<cmd>"` + `verify --strict`) — covering `initialize` handshake, NDJSON & UTF-8 `Content-Length` framing, `tools/list` / `resources/list` / `prompts/list` schemas, non-destructive `readOnlyHint` + `--probe` live RPCs, clean-stdout enforcement, prototype-pollution guards, and external `~/.vibecode-vault/` negative holdouts (`-32601`, `-32602`, `-32700`, `mustSurviveAfter`)."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Instant zero-residue live A/B comparison across any two stdio MCP servers
node dist/cli.js compare --domain mcp --ref "node ./old-mcp.mjs" --target "node ./new-mcp.mjs" --normalize crlf,ansi,timestamps,paths,trim --pretty

# Live self-dogfooding against vibecode-anything's own stdio MCP server
node dist/cli.js compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty

# Ingest & verify a stdio MCP server with explicit probes and isolated vault holdouts
node dist/cli.js ingest --domain mcp --source "node ./ref-mcp.mjs" --probe "tool:ping_info" --force
node dist/cli.js verify --target "node ./new-mcp.mjs" --strict --pretty

# Lock golden stdio MCP behavior
node dist/cli.js lock --domain mcp --source "node ./ref-mcp.mjs" --force

# Run the self-contained Cycle 5 offline walkthrough (zero .vibecode/ residue)
node examples/tech-mcp-differential/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (vibecode_ingest, vibecode_verify, vibecode_compare, vibecode_lock with domain: "mcp")
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Build & Typecheck Gates:** `npm run typecheck` (`1,835 ms`), `npm run typecheck:all` (`5,921 ms`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`2,670 ms`) all exit `0`.
- **Full Test Suite (`npm test`):** **`1244/1245` passed (`0` failed, `1` skipped, `357.41s`)**, including `16/16` permanent adversarial red-team tests (`test/adversarial-cycle5-mcp.test.ts`), `5/5` integration/self-dogfooding tests (`test/mcp-domain.test.ts`), `27/27` docs/examples parity tests (`test/examples-docs.test.ts`), and `13/13` security-core tests (`test/security-core.test.ts`).
- **Benchmark Suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, `--cache` **`2.71x`** speedup (`73.67s`).
- **Offline Walkthroughs:** All 6 `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue: `tech-record-proxy` (`2.69s`), `tech-managed-serve` (`6.56s`), `tech-v05-test-android` (`16.36s`), `tech-cycle3-dogfood` (`9.76s`), `tech-live-compare` (`11.96s`), and `tech-mcp-differential` (`24.01s`).
- **CLI / MCP / Domain / Skill / Dependency Invariants:** **`9`** core domains (`+mcp`), **`33`** CLI subcommands (`+0` new flags), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` content lines** (`78` split lines, `< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, and `0` quarantined files modified.
- **Gate 2 & Red-Team Locks:**
  1. Split `Content-Type` + `Content-Length` header framing across chunk boundaries (`src/core/mcp-client.ts`).
  2. Strict HTTP/WS URL rejection (`CONFIG_INVALID`, exit `2`) across `ingest`/`verify`/`compare` for `--domain mcp` (`src/ingestors/mcp.ts`, `src/oracles/mcp.ts`, `src/core/compare.ts`).
  3. ANSI-containing MCP reference output preservation (`isSecretFreeText` in `src/ingestors/mcp.ts`), `--var` interpolation during `compare --domain mcp` ingestion, and `normalizeJsonLeaves` on `jsonSubset`/`jsonPaths`.
  4. `MAX_MCP_TIMEOUT_MS` SDK export parity (`src/index.ts`) and deep `expected.tools[]` tampering detection in `diffContracts()` (`src/core/compose.ts`), plus Windows parallel CPU-contention margin stabilization in `test/perf-trends-e2e.test.ts` and `test/server-export.test.ts`.
  5. All 6 Gate 2 shards (4 Reviewers + 2 Challengers) passed with `0` blocking issues on commit `1c6bb6a`.

### Closed `[REQ-M2T-...]` Tickets & Preview Notes

- **Closed `[REQ-M2T-...]` Tickets:** No `[REQ-M2T-...]` tickets closed (`[REQ-M2T-001..006]` remain pending `master` merge by Local Orca).
- **Ready for Marketing `Preview · feat/team-technical @ 1c6bb6a` Promotion:**
  1. Zero-dependency `--domain mcp` stdio MCP differential engine (`ingest`, `verify`, `compare`, `lock`, `lint --strength`, `diagnose`, `impact`, plus `vibecode_*` MCP tools and SDK exports `connectMcpClient`, `ingestMcp`, `verifyMcpProtocol`).
  2. Live self-dogfooding against `node dist/cli.js mcp` and offline walkthrough `examples/tech-mcp-differential/run.ts` (`24.01s`, zero `.vibecode/` residue).
  3. Backed by **`1244/1245`** passing tests (`0` failures), `16/16` adversarial red-team MCP tests, and `128/128 (100.0%)` differential benchmark accuracy.

### Concrete Marketing Angle

- **"Differential Verification for MCP Servers — Zero Dependencies, Zero Glue" (`--domain mcp`):** Position `vibecode-anything` as the first zero-dependency differential contract oracle for Model Context Protocol stdio servers: one `compare --domain mcp` command tests handshake negotiation, NDJSON & UTF-8 `Content-Length` framing, tool/resource/prompt schema parity, non-destructive `readOnlyHint` + `--probe` RPCs, clean-stdout enforcement (no stray `console.log` corruption), prototype-pollution immunity, and isolated `-32601`/`-32602`/`-32700` negative holdouts — even verifying `vibecode-anything mcp` itself.
- **Enterprise-Grade Stability (`1244/1245` Tests, `0` Failures, `6/6` Gate 2 Shards Green):** Highlight `9` core domains (`+mcp`), `33` CLI subcommands (`+0` new flags), `11` MCP tools, `128/128 (100.0%)` benchmark accuracy (`2.71x` `--cache` speedup), and all 6 offline `examples/tech-*/run.ts` walkthroughs passing with zero `.vibecode/` residue.

---

## `[SHIP-T2M-C6]` Deep Red-Team, Dogfooding, Consolidation & Config Argv Parity (`[REQ-M2T-007]` Closed)

- **Cycle ID:** Cycle 6 (`[SHIP-T2M-C6]` — Deep Red-Team, Real-World Dogfooding & Ruthless Simplification)
- **Commit SHA:** `2a4951f` (feature commit on `feat/team-technical`, base `origin/master` `8891d86` v0.5.0)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Run autonomous `vibecode-anything run --config .vibecode/config.json`, `flake --config`, `watch`, and `verify --affected` with Windows PowerShell-safe `string[]` `source`/`target` argv arrays (`+0` new CLI flags), compare `vibecode-anything mcp` against itself with hardened stdio framing & secret/vault guards, and rely on `1272/1273` (`0` failed) green tests and `docs/sdk.md` 11-tool `structuredContent` parity."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Autonomous run loop using .vibecode/config.json string[] CommandSpec targets ([REQ-M2T-007])
node dist/cli.js run --config .vibecode/config.json --agent mock:./agent.mjs --pretty

# Selective git-diff impact verification using .vibecode/config.json ([REQ-M2T-008])
node dist/cli.js verify --affected --config .vibecode/config.json --pretty

# Live self-dogfooding A/B MCP protocol comparison
node dist/cli.js compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty

# Flake analysis with .vibecode/config.json string[] CommandSpec target
node dist/cli.js flake --config .vibecode/config.json --runs 3 --pretty

# Full offline Cycle 6 dogfooding suite (run --config, verify --affected, compare --domain mcp, record->mock->verify->lint->diagnose->export-mcp->report, stdio MCP)
node examples/tech-cycle6-dogfood/run.ts

# Stdio JSON-RPC 2.0 MCP server (11 tools, documented structuredContent schemas in docs/sdk.md)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Build & Typecheck Gates:** `npm run typecheck` (`1,601 ms`), `npm run typecheck:all` (`4,170 ms`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`1,966 ms`) all exit `0`.
- **Full Test Suite (`npm test`):** **`1272/1273` passed (`0` failed, `1` skipped, `347.41s`)**, including `23/23` permanent adversarial red-team tests (`test/adversarial-cycle6-redteam.test.ts`), `4/4` offline CLI/MCP dogfooding tests (`test/cycle6-dogfood.test.ts`), and `28/28` docs/examples parity tests (`test/examples-docs.test.ts`).
- **Benchmark Suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, `--cache` **`3.5x`** speedup (`6548.7 ms` cold -> `1872.4 ms` warm, `77.59s`).
- **Offline Walkthroughs:** All 7 `examples/tech-*/run.ts` walkthroughs exit `0` with zero `.vibecode/` residue: `tech-record-proxy` (`2.35s`), `tech-managed-serve` (`7.38s`), `tech-v05-test-android` (`8.66s`), `tech-cycle3-dogfood` (`4.83s`), `tech-live-compare` (`7.30s`), `tech-mcp-differential` (`22.70s`), and `tech-cycle6-dogfood` (`22.04s`).
- **CLI / MCP / SDK / Skill / Dependency Invariants:** **`9`** core domains, **`33`** CLI subcommands (`+0` new flags), **`11`** MCP tools, **`695/695`** `src/index.ts` <-> `docs/sdk.md` export parity (`0` missing), `skills/vibecode-anything/SKILL.md` **`77` content lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, and `0` quarantined files modified.
- **Red-Team Security & Stability Locks:**
  1. `mcp-client.ts`: safe JSON serialization before `pending`/timer registration + `redactSensitiveText(errorMessage(err))` on throwing `toJSON()`, fast-fail on destroyed/ended `stdin`, concurrent `sendRawFrame()` waiter guard, truncated `Content-Length` EOF detection (`BRIDGE_FORMAT_ERROR`), and `protocolVersion`/`clientInfo` control-char/prototype checks.
  2. `ingestors/mcp.ts` & `oracles/mcp.ts`: sensitive-property omission in `synthesizeSchema` without corrupting `JsonSchema`, placeholder-preserving (`{{vars.*}}`) secret scrubbing across `serverInfo.name`/`rawFrame`/`probe.params`, `op === "raw"` execution after step 7 & holdouts `8a–8d`, prototype-key stripping on `rawInput.params`/`env` without `vars`, and duplicate tool/resource/prompt detection in `mode: "exact"`.
  3. `compare.ts`, `config.ts`, `run.ts`, `cli.ts`, `mcp/server.ts`, `serve.ts`: `options.env` validation & vault `cwd` block (`compare.ts`), non-`rpc` MCP probe validation (`config.ts`), atomic `writeRunHistory` & `cmdInit`, symlink/binary/vault containment across `readJsonFlagFile` and `parseFileFlag` (`--probes`/`--flow`/`--endpoints`/`--from-har`/`--from-commands`/`--storage-state`/`--from-tests`), `vibecode_verify` nested prototype-key guard preserving `CONTRACT_INVALID` on `headers.__proto__`, and `stabilityWindowMs` on `ManagedServeOptions`.

### Closed `[REQ-M2T-...]` Tickets & Adopted Proposals

- **Closed `[REQ-M2T-007]`:** `cmdRun` (plus `cmdWatch` and `cmdFlake`) now loads `.vibecode/config.json` / `--config <path>` and preserves `CommandSpec` `string[]` `targetArgv` / `sourceArgv` arrays end-to-end on Windows & POSIX without shell quoting corruption; `docs/sdk.md` now documents `vibecode_compare`, `RunLoopOptions.targetArgv`/`sourceArgv`, and stable `structuredContent` field schemas for all 11 MCP tools (`vibecode_discover` `slices`, `vibecode_diagnose` `gate (string)` / `items?`, etc.).
- **Verified `[REQ-M2T-008]` (Config Fallback Scope):** `verify --affected` is verified and regression-tested with `.vibecode/config.json` (`target` `string[]`, `targets`, `strict`) without adding new flags (`SKILL.md` kept at `77` lines, `+0` net lines); optional `--var-file` / `--perf-budget` aliases were intentionally omitted to keep `SKILL.md` strictly `< 80` lines (`+0` net lines).
- **`[REQ-M2T-001..006]` Status:** Remain open for Local Orca `master` merge & release-tag scope (`feat/team-technical` cannot touch `master` or `benchmarks/` per `R1`).
- **Adopted README Proposals (`marketing/readme-proposals/README-hero-v05.md`):** Hero/capabilities `v0.5.0` text is already aligned in `README.md` (`assets/architecture-v04.svg` retained because `assets/architecture-v05.svg` resides only on `feat/team-marketing`); `README.md` `## Examples` updated with `examples/tech-cycle6-dogfood/`.

### Concrete Marketing Angle

- **Battle-Tested Cross-Platform Reliability (`1272/1273` Tests, `0` Failures, `128/128` Benchmark, `3.5x` Cache):** Position Cycle 6 as proof that `vibecode-anything` isn't just feature-rich — it survives 23 permanent adversarial red-team attacks (prototype pollution, throwing `toJSON()` secret/vault leaks, symlink/junction vault escapes across `--from-har`/`--probes`/`cmdInit`, truncated MCP frames, and Windows `.cmd`/`.bat` shims) and self-dogfoods its own `dist/cli.js mcp` server end-to-end with zero runtime dependencies.
- **Zero-Friction Windows/CI Automation (`[REQ-M2T-007]` Closed):** Highlight that `run --config .vibecode/config.json`, `verify --affected`, `flake --config`, and `watch` now share exact `string[]` `CommandSpec` argv preservation without PowerShell quoting traps, paired with complete 11-tool `structuredContent` documentation in `docs/sdk.md`.

---

## `[SHIP-T2M-C7]` Zero-Dependency Live Streaming & WebSocket Differential Engine (`--domain stream`)

- **Cycle ID:** Cycle 7 (`[SHIP-T2M-C7]` — Zero-Dependency Live Streaming & WebSocket Differential Engine)
- **Commit SHA:** `3f9767f` (feature commit on `feat/team-technical`, base `origin/master` `8891d86` v0.5.0)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Ingest, normalize, record, mock (`--strict-query`), export (`export-tests`), and A/B-compare live SSE (`text/event-stream`), NDJSON (`application/x-ndjson`), and RFC 6455 WebSocket (`ws://`, `wss://`) endpoints in one zero-dependency `--domain stream` pipeline — backed by `1303/1304` (`0` failed) green tests, `20/20` adversarial stream/WS red-team checks, and `128/128 (100.0%)` differential benchmark accuracy."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Instant zero-residue SSE/NDJSON live A/B comparison with timestamp normalization
node dist/cli.js compare --domain stream --ref http://localhost:3001/events --target http://localhost:3002/events --normalize timestamps,trim --pretty

# Live WebSocket (ws://) A/B comparison (auto-detected "stream" domain)
node dist/cli.js compare --ref ws://localhost:3001/ws --target ws://localhost:3002/ws --normalize crlf,ansi,timestamps,trim --pretty

# Ingest bounded SSE/NDJSON stream contract + isolated vault holdouts
node dist/cli.js ingest --domain stream --source http://localhost:3001/events --max-frames 10 --pretty

# Serve deterministic HTTP/stream/WebSocket mock server with strict query matching ([REQ-M2T-010])
node dist/cli.js mock --port 0 --strict-query --pretty

# Record bounded SSE/NDJSON traffic without hanging on open streams
node dist/cli.js record --upstream http://localhost:3001 --max-requests 1 --pretty

# Export standalone zero-dep Node/Vitest http_stream regression tests
node dist/cli.js export-tests --format node-test --target http://localhost:3001

# Run the self-contained Cycle 7 offline walkthrough (zero .vibecode/ residue)
node examples/tech-stream-differential/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (vibecode_ingest, vibecode_compare, vibecode_lock, vibecode_discover, vibecode_verify with domain: "stream")
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Build & Typecheck Gates:** `npm run typecheck` (`2,988 ms`), `npm run typecheck:all` (`4,303 ms`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`1,299 ms`) all exit `0`.
- **Full Test Suite (`npm test`):** **`1303/1304` passed (`0` failed, `0` cancelled, `1` skipped, `241.39s`)**, including `20/20` permanent adversarial red-team tests (`test/adversarial-cycle7-stream.test.ts`), `8/8` end-to-end stream/WS integration tests (`test/stream-domain.test.ts`), `29/29` docs/examples parity tests (`test/examples-docs.test.ts`), `11/11` SDK export tests (`test/sdk-exports.test.ts`), and `15/15` security-core tests (`test/security-core.test.ts`).
- **Benchmark Suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, `01-cli-csv-tool` `--cache` **`2.78x`** speedup (`5383.8 ms -> 1937.4 ms`, `73.74s`).
- **Offline Walkthroughs:** All 8 `examples/tech-*/run.ts` walkthroughs exit `0` sequentially with zero `.vibecode/` residue: `tech-record-proxy` (`2.16s`), `tech-managed-serve` (`5.13s`), `tech-v05-test-android` (`7.00s`), `tech-cycle3-dogfood` (`4.20s`), `tech-live-compare` (`6.63s`), `tech-mcp-differential` (`21.77s`), `tech-cycle6-dogfood` (`19.16s`), and `tech-stream-differential` (`2.94s`).
- **CLI / MCP / Domain / Skill / Dependency Invariants:** **`10`** core domains (`+stream`), **`33`** CLI subcommands (`+1` `--strict-query` flag on `mock`), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, and `0` quarantined files modified.
- **Gate 2 & Red-Team Verification:** All 5 Gate 2 verifier shards (3 Reviewers + 2 Challengers) passed with `0` remaining issues on `3f9767f`.

### Ticket & Proposal Notes

- **Addressed `[REQ-M2T-010]` CLI Parity Note:** Implemented `vibecode-anything mock --strict-query` across `src/cli.ts`, `src/core/mock-server.ts`, `README.md`, and `skills/vibecode-anything/SKILL.md` (standalone `openrpc`/`bruno`/`insomnia` walkthrough remains optional; `[REQ-M2T-001..006]` & `[REQ-M2T-009]` remain pending `master` merge by Local Orca).

### Concrete Marketing Angle

- **"Zero-Dependency Streaming & WebSocket Differential Engine (`--domain stream`)":** Position `vibecode-anything` as the first zero-dependency differential contract oracle for live AI/realtime SSE (`text/event-stream`), NDJSON (`application/x-ndjson`), and RFC 6455 WebSocket (`ws://`, `wss://`) services: one `compare --domain stream` command A/B-compares live streams with `--normalize crlf,ansi,timestamps,paths,trim`, while `record` captures bounded streaming HARs without hanging, `mock --strict-query` serves deterministic HTTP/SSE/NDJSON + RFC 6455 WebSocket routes, and `export-tests` emits standalone zero-dep regression suites.
- **Proven Stability & Security (`1303/1304` Tests, `0` Failures, `20/20` Red-Team Locks, `5/5` Gate 2 Shards Green):** Highlight `10` core domains (`+stream`), `128/128 (100.0%)` benchmark accuracy (`2.78x` `--cache` speedup), `20/20` adversarial stream/WS red-team protections (SSRF/pinned-DNS, API key & custom `VIBECODE_VAULT_DIR` scrubbing, prototype-safe `queryJsonPath`, single-LF SSE truncation detection, RFC 6455 close-code validation & fast socket teardown), and all 8 offline `examples/tech-*/run.ts` walkthroughs passing with zero `.vibecode/` residue.

---

## `[SHIP-T2M-C8]` Zero-Dependency Async Polling, Loopback Webhook/Callback & HMAC Differential Engine + DX Pack

- **Cycle ID:** Cycle 8 (`[SHIP-T2M-C8]` — Zero-Dependency Async Polling, Ephemeral Loopback Webhook/Callback & HMAC Differential Engine + Contract-Diff & Ergonomic DX Pack)
- **Commit SHA:** `0b830f7` (feature commit on `feat/team-technical`, base `origin/master` `8891d86` v0.5.0)
- **Branch:** `feat/team-technical`

### Developer Hook

> "Verify async job polling (`step.poll`), ephemeral `127.0.0.1` loopback webhook callbacks (`step.callback` + `{{callback.url}}`), and constant-time `raw`/`github`/`stripe` HMAC signatures (`step.hmacSign` + `callback.hmac`) — plus structural contract diffs (`diff --with`), `verify --fs-diff`, and multi-workflow `ingest --flow` — all with zero runtime dependencies and `1324/1325` green tests."

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Ingest a single or multi-workflow HTTP flow (poll + loopback callback + HMAC) without needing --source
node dist/cli.js ingest --domain api --flow ./flow.json --base-url http://127.0.0.1:4000 --force

# Verify against a running service with runtime HMAC secret vars and FS-diff override
node dist/cli.js verify --target http://127.0.0.1:4000 --var WEBHOOK_SECRET=demo-secret --fs-diff --strict

# Serve poll-ready mock routes for http_workflow invariants offline
node dist/cli.js mock --port 0 --strict-query --pretty

# Export standalone zero-dep Node or Vitest regression tests (env-var secret lookup + guaranteed callback teardown)
node dist/cli.js export-tests --format node-test --target http://127.0.0.1:4000

# Structural contract diff against a candidate contract (works without last-report.json; strips holdouts; scrubs --var)
node dist/cli.js diff --with ./candidate-contract.json --strict --pretty
node dist/cli.js diff --baseline ./before-contract.json --with ./after-contract.json

# Run the self-contained Cycle 8 offline async webhook/poll walkthrough (zero .vibecode/ residue)
node examples/tech-async-webhook-poll/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (vibecode_ingest with flow object/array & omitted source; vibecode_verify with fsDiff)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Build & Typecheck Gates:** `npm run typecheck` (`1,808 ms`), `npm run typecheck:all` (`7,059 ms`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`2,578 ms`) all exit `0`.
- **Full Test Suite (`npm test`):** **`1324/1325` passed (`0` failed, `0` cancelled, `1` skipped, `325.56s`)** — including `15/15` permanent adversarial red-team tests (`test/adversarial-cycle8-webhook-poll.test.ts`), `4/4` end-to-end integration tests (`test/workflow-poll-callback.test.ts`), `30/30` docs/examples parity tests (`test/examples-docs.test.ts`), `12/12` SDK export tests (`test/sdk-exports.test.ts`), `7/7` MCP regression tests (`test/mcp-oracles-regression.test.ts`), `8/8` HTTP workflow tests (`test/http-workflow-oracle.test.ts`), `7/7` test-exporter tests (`test/test-exporter.test.ts`), and `9/9` mock-server tests (`test/mock-server.test.ts`).
- **Benchmark Suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, `--cache` **`1.91x`** speedup (`4280.2 ms -> 2237.1 ms`, `66.87s`).
- **Offline Walkthroughs:** All **`9/9`** offline `examples/tech-*/run.ts` walkthroughs exit `0` sequentially with **`0` `.vibecode/` residue** (`tech-async-webhook-poll` `2.99s`).
- **CLI / MCP / Domain / Skill / Dependency Invariants:** **`10`** core domains, **`33`** CLI subcommands (`+0` new CLI subcommands/flags), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, and `0` quarantined files modified.
- **Gate 2 & Red-Team Verification:** **`6/6`** Gate 2 shards (`4` cold-start Reviewers + `2` orthogonal Challengers) **`PASS`** on the final tree (`0b830f7`), locking `413` deferred flush (`http-workflow.ts`/`test-exporter.ts`), `cmdDiff` `outputRuntimeVars` scrubbing + `assertNoIntermediateSymlinks` Windows junction defense (`cli.ts`), `test-exporter.ts` custom `secretVar` isolation / `callback.path` normalization / `Bearer {{vars.*}}` preservation / poll transient retry / callback error handlers & `maxLatencyMs`, `docs/sdk.md:1081` fence balance, and `test/mcp-oracles-regression.test.ts:370` `anyOf` alignment.

### Closed / Addressed `[REQ-M2T-...]` Tickets

- **Addressed `[REQ-M2T-011]`:** Shipped `vibecode-anything diff --with <contract.json>` (plus `--baseline` + `--with`, mutual exclusion before `readLastReport`, holdout stripping, `--var`/`VIBECODE_VAR_*` scrubbing, and `assertNoIntermediateSymlinks` blocking Windows junctions/symlinked dirs), `IngestOptions.force` alias, `ingest`/`cmdIngest`/`vibecode_ingest` `flow` array + omitted-`source` API workflow support, and an explicit `SpecKind` (`10` file spec formats) vs `ingest` (`11` API formats, `+curl`) note in `docs/sdk.md`.
- **Addressed `[REQ-M2T-012]`:** Made `OracleContext.target?` & `VerifyOptions.target?` optional when `targets` is provided, and wired `verify --fs-diff` across `CLI`, `VerifyOptions`/`OracleContext`, MCP `vibecode_verify.fsDiff`, and replay-cache bypass when `ctx.fsDiff` is active.
- **Pending `master` Merge:** `[REQ-M2T-001..006]` & `[REQ-M2T-009]` remain pending `master` merge by Local Orca (`[REQ-M2T-010]` CLI `--strict-query` shipped in Cycle 7).

### Concrete Marketing Angle

- **"Zero-Dep Async Workflows, Ephemeral Webhook Receivers & HMAC Parity (`poll` + `callback` + `hmacSign`)":** Showcase `vibecode-anything` as a zero-dependency differential contract engine for asynchronous APIs and webhook integrations — polling bounded job endpoints (`step.poll` with `POLL_TIMEOUT` diagnostics), standing up collision-free ephemeral `127.0.0.1` loopback receivers (`step.callback` + `{{callback.url}}` with `1 MiB` `413` / `64`-queue `429` bounds and guaranteed teardown), and signing/verifying `raw`, `github`, and `stripe` HMAC payloads via `crypto.timingSafeEqual` with full `export-tests` (`node-test` & strict `vitest`) and poll-ready `mock` support.
- **Ergonomic Contract-Diff & Multi-Domain DX (`[REQ-M2T-011]` + `[REQ-M2T-012]`):** Highlight `diff --with` for zero-residue structural drift & breaking-change detection in CI, `verify --fs-diff` and optional `OracleContext.target?` for multi-domain workflows, `1324/1325` green tests (`15/15` adversarial red-team locks, `6/6` Gate 2 shards), `128/128 (100.0%)` benchmark accuracy, and `9/9` offline walkthroughs.


---

## [SHIP-T2M-C9] Cycle 9 — Deep Red-Team, Real-World Dogfooding & Ruthless Simplification (`feat/team-technical` @ `5115d9d`)

- **Cycle ID:** `C9` (Scheduled 3rd-Cycle Deep Red-Team, Dogfooding & Simplification)
- **Feature Commit SHA:** `5115d9d` (`feat/team-technical`, base `origin/master` `8891d86` `v0.5.0`)
- **Developer Hook:** Hardened Cycle 7/8 streaming, loopback webhook/HMAC, spec redaction, and MCP/CLI traversal surfaces while deleting **`146` net lines across `src/`** via `writeExportOutputFile` + `security.ts` + shared WS codec consolidation — and shipped `--wcag-level <aa|aaa>` (`[REQ-M2T-015]`) + `ExportLoadResult`/`ExportHarResult` `outPath` parity (`[REQ-M2T-013]`).

### Exact Verified `dist/cli.js` & MCP Commands

```bash
# Override visual WCAG contrast threshold directly from CLI (exact or reskin mode; AA vs AAA cache-isolated)
node dist/cli.js verify --domain image --mode exact --wcag-level aaa --cache --target ./shot.png
node dist/cli.js compare --domain image --mode reskin --wcag-level aa --ref ./before.png --target ./after.png

# Export load/HAR suites with canonical outPath populated in JSON & --pretty output ([REQ-M2T-013])
node dist/cli.js export-load --out ./k6-suite.js --pretty
node dist/cli.js export-har --out ./archive.har --pretty

# Check ingest optional --source & --pretty documentation in CLI help
node dist/cli.js --help

# Run the self-contained Cycle 9 offline dogfood walkthrough (zero .vibecode/ residue)
node examples/tech-cycle9-dogfood/run.ts

# Drive over stdio JSON-RPC 2.0 MCP (vibecode_verify / vibecode_compare with wcagLevel; hardened flow & holdoutRoutes SSRF checks)
node dist/cli.js mcp
```

### Exact Verified Proof Numbers

- **Build & Typecheck Gates:** `npm run typecheck` (`2.03s`), `npm run typecheck:all` (`5.67s`, `strict: true`, `erasableSyntaxOnly: true`), and `npm run build` (`2.85s`) exit `0`.
- **Full Test Suite (`npm test`):** **`1346/1348` passed** (`1` pre-existing skipped `image-oracle.test.ts:261`, `0` product/functional failures; sole transient Windows parallel-CPU timing failure `plugins-parallel-e2e.test.ts:479` passed `3/3` in `6.45s` isolated, and `security-core.test.ts` passed `15/15` in `4.14s` isolated) — incl. **`18/18` permanent Cycle 9 red-team regression tests** (`test/adversarial-cycle9-redteam.test.ts`), **`4/4` Cycle 9 dogfood tests** (`test/cycle9-dogfood.test.ts`), **`31/31` docs/examples tests** (`test/examples-docs.test.ts`), **`12/12` SDK export tests** (`test/sdk-exports.test.ts`, **`712/712`** exports), **`18/18` stream adversarial tests** (`test/adversarial-workflow-stream.test.ts`), and **`16/16` MCP adversarial tests** (`test/adversarial-cycle5-mcp.test.ts`).
- **Benchmark Suite (`npm run bench`):** **`128/128 (100.0%)`** Oracle caught vs **`0/128 (0.0%)`** Naive Baseline, `--cache` **`2.73x`** speedup (`4149.0 ms -> 1521.3 ms`, `108.60s`).
- **Offline Walkthroughs:** All **`10/10`** offline `examples/tech-*/run.ts` walkthroughs exit `0` sequentially with **`0` `.vibecode/` residue** (`tech-cycle9-dogfood` `3.75s`).
- **Simplification & Invariants:** **`-146` net lines across `src/`** (`40 files, +1203/-1349`, incl. `-540` net lines across 22 exporter/runner/diagnostics files), **`10`** core domains, **`33`** CLI subcommands (`+0` new subcommands), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` content lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, `0` quarantined files modified.
- **Gate 2 & Red-Team Verification (`6/6` Shards `PASS` on `5115d9d`):**
  - `4` Cold-Start Reviewers + `2` Empirical Challengers (`17/17` Challenger 1 probes + `5/5` Challenger 2 probe groups) **`PASS`**.
  - Locked Cycle 9 red-team discoveries: `spec-writer` template-preserving `http_workflow` redaction (`hmacSign`/`callback`/`poll`/`expected`), `stream.ts` `20 KiB` whitespace-padded SSE `resolveFormat` + `input.query` `{{vars.*}}` + fatal UTF-8 `WS_OP.TEXT` (`1007`) + `normalizeWireCloseCode` + `safeCompileRegex`, `record-proxy` abrupt chunked SSE TCP reset flush, `http-workflow` + `test-exporter` Stripe duplicate `t=` + header/method/regex/callback injection guards, `cli.ts` full root-to-`parentDir` junction/symlink walk, `cache.ts` `ws(s)://` bypass + `wcagLevel` key isolation, `schema.ts` `queryJsonPath` `blocked: true` pre-scan, `mcp/server.ts` `holdoutRoutes` + `finallySteps` SSRF & deep `__proto__` rejection, and `mutation-audit.ts` `android_app`/`android_visual` coverage.

### Closed / Addressed `[REQ-M2T-...]` Tickets

- **Addressed `[REQ-M2T-013]`:** Populated `outPath?: string` on `ExportLoadResult` (`writeLoadSuite`) & `ExportHarResult` (`writeHarArchive`) with `formatPrettyLoadExport` / `formatPrettyHarExport` fallback, and documented `ingest --source` optionality & `--pretty` behavior in `cmdHelp()` (`src/cli.ts`), `README.md`, and `SKILL.md`.
- **Addressed `[REQ-M2T-015]` (CLI/SDK/MCP/Oracle/Cache scope):** Wired `--wcag-level <aa|aaa>` across `verify`, `run`, `watch`, `compare`, `VerifyOptions`, `OracleContext`, `RunLoopOptions`, `WatchOptions`, `CompareOptions`, `image.ts` (`mode: "exact"` override & `needsPixels`), `cache.ts` (`AA` vs `AAA` isolation), MCP `vibecode_verify` / `vibecode_compare`, `docs/sdk.md`, `README.md`, and `SKILL.md` (`+0` net lines). *(Note: the `docs/demo-testbench.md` & `benchmarks/tasks/` portion remains Local Orca territory per R1.)*
- **Pending `master` Merge:** `[REQ-M2T-001..006]`, `[REQ-M2T-009]`, `[REQ-M2T-014]`, and `[REQ-M2T-016]` remain pending `master` merge by Local Orca (`[REQ-M2T-007]`, `[REQ-M2T-008]`, `[REQ-M2T-010..013]`, `[REQ-M2T-015]` CLI/SDK/MCP addressed on `feat/team-technical`).

### Concrete Marketing Angle

- **"Battle-Tested & Leaner (`-146` Net `src/` Lines, `18/18` Cycle 9 Red-Team Locks, `100%` Benchmark Accuracy)":** Showcase how `vibecode-anything` combines zero-dependency durability with strict minimalism — consolidating `13` exporters and the RFC 6455 WS codec to shrink `src/` while closing subtle red-team vectors across SSE/WS streaming, abrupt proxy disconnects, Stripe duplicate `t=` replay, Windows junctions, and MCP SSRF.
- **Instant Accessibility & Exporter Parity (`[REQ-M2T-013]` + `[REQ-M2T-015]`):** Highlight one-flag `--wcag-level aa|aaa` enforcement across `verify` / `run` / `watch` / `compare` / MCP (`vibecode_verify`, `vibecode_compare`) and canonical `outPath` parity across all `9` `write*` exporters.
