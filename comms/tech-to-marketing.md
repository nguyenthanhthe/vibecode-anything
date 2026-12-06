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
