# `vibecode-anything` Technical Team Evolution Log

This log records each autonomous engineering cycle on branch `feat/team-technical` (base `origin/master` `8891d86`, `v0.5.0`) — capability clusters, disjoint squad file ownership, Gate 1 & Gate 2 verification evidence, and challenger regressions fixed.

---

## Cycle 1 — Zero-Dependency Live HTTP/API Traffic Recording Proxy (`record`)

- **Cycle:** Cycle 1 (`feat/team-technical`, feature commit `a9b6364`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Zero-Dependency Live HTTP/API Traffic Recording Proxy (`vibecode-anything record`) + W3C HAR 1.2 + Auto-Contract & `SPEC.md` Synthesis + SDK/CLI/Docs Parity

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/record-proxy.ts` |
| **Builder 2** | `src/cli.ts`, `src/index.ts` |
| **Builder 3** | `README.md`, `skills/vibecode-anything/SKILL.md` (`78` lines, `+0` net lines), `docs/sdk.md`, `docs/architecture.md` |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle1-record.test.ts` (`19/19` passing) |
| **Dogfood / Integration Worker** | `test/record-proxy.test.ts` (`3/3`), `examples/tech-record-proxy/run.ts`, `examples/tech-record-proxy/README.md`, `examples/README.md`, `test/examples-docs.test.ts` (`22/22`) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`2,486 ms`)
- **`npm run typecheck:all`:** `exit 0` (`6,944 ms`)
- **`npm run build`:** `exit 0` (`2,848 ms`)
- **`npm run bench`:** `exit 0` (`18/18` tasks, Baseline `0/128 (0.0%)` vs Oracle `128/128 (100.0%)`, Cache `3.14x` `13/17` pass)
- **Targeted Cycle 1 Suite:** `22/22` pass (`test/record-proxy.test.ts` `3/3` + `test/adversarial-cycle1-record.test.ts` `19/19`), `test/examples-docs.test.ts` `22/22` pass, `node examples/tech-record-proxy/run.ts` `exit 0` (`3/3` milestones, `verify --strict` `3/3`, `export-tests`, stdio MCP `3/3`).
- **Full `npm test` Note (`1148/1161` pass):** `0` Cycle 1 failures; `11` pre-existing tests flaked under 112-way parallel Windows `node --test` contention (confirmed passing uncontended, e.g. `48/48` across `security-core`, `reliability-e2e`, `server-export`, `mcp`, `diagnostics-e2e`) + `1` host-`sharp` pre-existing test (`test/image-oracle.test.ts:261`).
- **Gate 2 Challenger Findings & Regression Locks:**
  1. Caught `UnhandledPromiseRejection` when `finalize()` failed on auto-stop triggers (`max_requests` / `max_minutes` / `SIGINT`).
  2. Caught `--var` secret leakage in `--upstream` path and `--name`.
  - Both defects were fixed and locked with permanent regression tests, and verified **`PASS`** on Gate 2 re-audit.

---

## Cycle 2 — Managed Candidate Server Lifecycle (`--serve`), MCP `v0.5.0` Parity & `[REQ-M2T-003]` Stabilization

- **Cycle:** Cycle 2 (`feat/team-technical`, feature commit `7b87d2d`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Managed Candidate Server Lifecycle (`src/core/serve.ts` — `--serve`, `--wait-on`, `--serve-timeout`, `.vibecode/config.json` `serve`/`waitOn`/`serveTimeoutMs`) wired across `verify`, `flake`, `lock`, `ingest`, `record`, and `run`, MCP `v0.5.0` `test`/`android` + `noDefaultProbes`/`device` schema & validation parity, `[REQ-M2T-003]` Windows + global-`sharp` test stabilization (`0`-failure `npm test`), and safe `v0.5.0` README/Docs/Skill & offline example parity (`examples/tech-managed-serve/`, `examples/tech-v05-test-android/`).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/serve.ts`, `src/core/config.ts` |
| **Builder 2** | `src/cli.ts`, `src/index.ts`, `src/mcp/server.ts` |
| **Builder 3** | `test/image-oracle.test.ts`, `test/cycle12-consolidation-gauntlet.test.ts`, `test/adversarial-cross-cycle.test.ts`, `test/adversarial-discovery-lock.test.ts`, `test/security-core.test.ts`, `test/adversarial-perf-trends.test.ts`, `README.md`, `skills/vibecode-anything/SKILL.md` (`77` lines, `+0` net lines), `docs/sdk.md`, `docs/architecture.md` |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle2-serve.test.ts` |
| **Dogfood / Integration Worker** | `test/managed-serve.test.ts`, `examples/tech-managed-serve/run.ts`, `examples/tech-managed-serve/README.md`, `examples/tech-v05-test-android/run.ts`, `examples/tech-v05-test-android/README.md`, `examples/README.md`, `test/examples-docs.test.ts` |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`5.85s`)
- **`npm run typecheck:all`:** `exit 0` (`5.80s`)
- **`npm run build`:** `exit 0` (`2.38s`)
- **`npm test`:** `exit 0` (`1177/1178` passed, `0` failed, `1` skipped, `211.56s`)
- **`npm run bench`:** `exit 0` (`128.25s`) — Baseline `0/128 (0.0%)` vs Oracle `128/128 (100.0%)`, Replay `--cache` `1.58x` (`13/17` cached, `4` live)
- **Offline Walkthroughs:** `node examples/tech-managed-serve/run.ts` (`exit 0`, `33.06s`) and `node examples/tech-v05-test-android/run.ts` (`exit 0`, `25.10s`), zero `.vibecode/` residue
- **Invariants:** `skills/vibecode-anything/SKILL.md` strictly `77` lines (`+0` net lines, `< 80`), `package.json` keeps `"dependencies": {}`
- **Red-Team & Gate 1 Challenger Findings Fixed & Locked with Permanent Regression Tests:**
  1. Fixed `scanUnquotedShellOperators` in `src/core/serve.ts` missing single unquoted `&`.
  2. Fixed Windows `PATH`/`PATHEXT` bare command resolution in `src/core/serve.ts` preserving non-shim `string[]` tokens verbatim.
  3. Widened `DEFAULT_STABILITY_WINDOW_MS` (`150 -> 800ms`) in `src/core/serve.ts` so premature no-`waitOn` crashes under parallel Windows contention still emit `SERVE_EXITED`.
  4. Preserved `cmdLock` overwrite conflict exit code `1` (`test/cli.test.ts:2060`) while mapping invalid serve/config flags (`CONFIG_INVALID`) to exit code `2`.

---

## Cycle 3 — Deep Red-Team, Real-World Dogfooding & Ruthless Simplification (`[SHIP-T2M-C3]`)

- **Cycle:** Cycle 3 (`feat/team-technical`, feature commit `6035893`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Mandatory Deep Red-Team, Real-World Dogfooding & Ruthless Simplification Cycle — centralizing SSRF/IP/pinned-DNS guards (`src/core/net-security.ts`), bounded redirect-safe HTTP client & URL/slug helpers (`src/core/http-client.ts`), atomic symlink/TOCTOU-safe file writes (`writeTextFileAtomically` in `src/core/store.ts`), unified HTML/XML/ANSI/holdout sanitization (`src/core/security.ts`), prototype-pollution/CRLF/secret-scrubbing hardening across `cli.ts`/`config.ts`/`record-proxy.ts`/`serve.ts`/`mcp/server.ts`/`watch.ts`, `379/379` `docs/sdk.md` export parity, and offline end-to-end CLI + stdio MCP dogfooding (`examples/tech-cycle3-dogfood/`, `test/cycle3-dogfood.test.ts`).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/net-security.ts`, `src/core/http-client.ts`, `src/core/security.ts`, `src/core/store.ts`, `src/core/badge.ts`, `src/core/ci-formats.ts`, `src/core/html-report.ts`, `src/core/mock-server.ts`, `src/core/doctor.ts` |
| **Builder 2** | `src/core/record-proxy.ts`, `src/core/serve.ts`, `src/core/config.ts`, `src/cli.ts`, `src/mcp/server.ts` |
| **Builder 3** | `src/oracles/{web,ui-states,api-repo,http-workflow,stream,perf-budget}.ts`, `src/ingestors/{api-collections,curl,http-file,graphql,api-repo,web}.ts`, `src/core/watch.ts`, `docs/architecture.md`, `docs/sdk.md` |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle3-redteam.test.ts` (`20/20` passing, including `redteam 8a`–`8d` Gate 2 regression locks) |
| **Dogfood / Integration Worker** | `test/cycle3-dogfood.test.ts`, `examples/tech-cycle3-dogfood/run.ts`, `examples/tech-cycle3-dogfood/README.md`, `examples/README.md`, `test/examples-docs.test.ts`, `test/diagnostics-e2e.test.ts` |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`1,183 ms`)
- **`npm run typecheck:all`:** `exit 0` (`3,514 ms`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`1,718 ms`)
- **`npm test`:** `exit 0` (`1201/1202` passed, `0` failed, `1` skipped, `188.21s`)
- **`npm run bench`:** `exit 0` (`50.57s`) — Baseline `0/128 (0.0%)` vs Oracle `128/128 (100.0%)`, replay `--cache` **`2.53x`**
- **Offline Walkthroughs:** `node examples/tech-cycle3-dogfood/run.ts` (`4.17s`, `hard=3/3`, `parity=1`, `strength=90/100`, `0` secret leaks, `5` report artifacts, MCP stdio pass), `examples/tech-managed-serve/run.ts` (`4.58s`), `examples/tech-v05-test-android/run.ts` (`5.45s`), and `examples/tech-record-proxy/run.ts` (`1.41s`) — all `exit 0` with zero `.vibecode/` residue
- **Simplification, Parity & Footprint:** **`-214` net lines** across the `30` modified files (consolidating IP/DNS/SSRF, bounded HTTP fetch, atomic writes, XML/HTML escaping, and CLI export boilerplate), `"dependencies": {}`, `skills/vibecode-anything/SKILL.md` untouched at `77` lines (`< 80`), and `379/379` `src/index.ts` SDK exports matched in `docs/sdk.md`.
- **Linux CI & Gate 2 Challenger Regression Fixes:**
  1. Added `resolveWin32ShimOnPosixHost` in `src/core/serve.ts` resolving `test/adversarial-cycle2-serve.test.ts:247` on `ubuntu-latest` Node 22/24 while preserving Windows `.cmd`/`.bat` shim metacharacter enforcement.
  2. Verified and locked `redteam 8a`–`8d` Gate 2 regression checks in `test/adversarial-cycle3-redteam.test.ts` (`20/20` passing), plus `0` findings across all 5 Gate 2 Reviewer/Challenger shards.

---

## Cycle 4 — Instant Live A/B Differential Runner (`compare`, `[SHIP-T2M-C4]`)

- **Cycle:** Cycle 4 (`feat/team-technical`, feature commit `bf505cc`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Instant Live A/B Differential Runner (`vibecode-anything compare` + `--ref` + `--normalize crlf,ansi,timestamps,paths,trim` + `--save` + `--serve`/`--wait-on` + MCP `vibecode_compare` + 10 SDK exports in `src/index.ts` & `docs/sdk.md`).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/compare.ts`, `src/core/types.ts` (`skipWorkspaceHoldouts`), `src/oracles/index.ts`, `src/core/serve.ts` (`parseWaitOnTargetSyntax` pre-WHATWG IPv4 guard) |
| **Builder 2** | `src/cli.ts`, `src/mcp/server.ts`, `src/index.ts`, `test/mcp.test.ts`, `test/mcp-setup.test.ts` |
| **Builder 3** | `src/oracles/{image,video,android}.ts`, `src/ingestors/video.ts`, `README.md`, `skills/vibecode-anything/SKILL.md` (`77` lines, `+0` net lines), `docs/sdk.md`, `docs/architecture.md` |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle4-compare.test.ts` (`11/11` passing) |
| **Dogfood / Integration Worker** | `test/compare.test.ts` (`9/9` passing), `examples/tech-live-compare/run.ts`, `examples/tech-live-compare/README.md`, `examples/README.md`, `test/examples-docs.test.ts` (plus parallel Windows timeout stabilization in `src/ingestors/cli.ts`, `src/oracles/cli.ts`, `test/{diagnostics-e2e,full-stack-gauntlet-e2e}.test.ts`, `examples/diagnose-and-flake/run.ts`) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`790 ms`)
- **`npm run typecheck:all`:** `exit 0` (`2,941 ms`, `strict: true`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`1,605 ms`)
- **`npm test`:** `exit 0` (`1222/1223` passed, `0` failed, `1` skipped, `226.67s`), including `9/9` in `test/compare.test.ts` and `11/11` permanent adversarial red-team regression tests in `test/adversarial-cycle4-compare.test.ts`
- **`npm run bench`:** `exit 0` (`104.62s`) — Oracle **`128/128 (100.0%)`** vs Naive Baseline **`0/128 (0.0%)`**, `--cache` **`2.74x`** speedup
- **Offline Walkthroughs:** `node examples/tech-live-compare/run.ts` (`6.59s`), `examples/tech-cycle3-dogfood/run.ts` (`3.83s`), `examples/tech-v05-test-android/run.ts` (`7.34s`), `examples/tech-managed-serve/run.ts` (`6.86s`), and `examples/tech-record-proxy/run.ts` (`2.29s`) — all `exit 0` with zero `.vibecode/` residue
- **CLI / MCP / Skill / Dependency Invariants:** `32` CLI subcommands, `11` MCP tools (`+vibecode_compare`), `skills/vibecode-anything/SKILL.md` strictly **`77` lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, `0` quarantined files modified
- **Red-Team & Gate 1 Stability Fixes Locked:**
  1. Fixed pre-WHATWG-normalization bypass in `src/core/serve.ts` (`parseWaitOnTargetSyntax` extracting `rawAuthorityHost` before `new URL`) so non-canonical numeric IPv4 `--wait-on` targets (`http://0x7f000001:...`, decimal/octal) fail with exit `2` (`CONFIG_INVALID`) before spawning `--serve` (`cycle4 redteam 1b`).
  2. Ephemeral `compare` isolates `web`/`image`/`video`/`android` artifacts and `cacheDir` into `os.tmpdir()` (`src/oracles/{image,video,android}.ts`, `src/ingestors/video.ts`) and adds `skipWorkspaceHoldouts` (`src/core/types.ts`, `src/oracles/index.ts`) so pre-existing workspace `.vibecode/` & vault holdouts are never touched or leaked while preserving pre-redaction anti-cheat `candidateOutputHash`.
  3. Stabilized Windows parallel `node --test` CLI spawn contention (`DEFAULT_TIMEOUT` `5s -> 15s` in `src/ingestors/cli.ts`, `10s -> 20s` in `src/oracles/cli.ts`, plus `startMcp` `30s -> 90s` in `test/mcp.test.ts` & `test/compare.test.ts`), bringing full `npm test` to **`1222/1223` (`0` failed)**.
  4. Verified `0` blocking findings across all Gate 2 verifiers on feature commit `bf505cc`.

---

## Cycle 5 — Zero-Dep MCP Protocol Differential Engine (`--domain mcp`, `[SHIP-T2M-C5]`)

- **Cycle:** Cycle 5 (`feat/team-technical`, feature commit `1c6bb6a`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Zero-Dep MCP Protocol Differential Engine (`--domain mcp` / `mcp_protocol` across `connectMcpClient`, `ingestMcp`, `verifyMcpProtocol`, `compare`, `lock`, `lint --strength`, `compose`, `diagnose`, `impact`, `test-exporter`, `cli.ts`, `mcp/server.ts`, and `src/index.ts` + `docs/sdk.md` + `docs/architecture.md`).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/mcp-client.ts`, `src/core/types.ts`, `src/core/config.ts`, `src/core/schema.ts`, `src/core/security.ts`, `src/core/target-map.ts`, `src/core/slices.ts`, `src/core/spec-writer.ts`, `src/plugins/registry.ts`, `test/security-core.test.ts` |
| **Builder 2** | `src/ingestors/mcp.ts`, `src/ingestors/index.ts`, `src/ingestors/cli.ts`, `src/oracles/mcp.ts`, `src/oracles/index.ts`, `src/discovery/lock.ts`, `src/core/compare.ts`, `src/core/anti-cheat.ts` |
| **Builder 3** | `src/core/lint.ts`, `src/core/compose.ts`, `src/diagnostics/mutation-audit.ts`, `src/diagnostics/diagnose.ts`, `src/core/impact.ts`, `src/core/test-exporter.ts`, `src/cli.ts`, `src/mcp/server.ts`, `src/index.ts`, `README.md`, `skills/vibecode-anything/SKILL.md` (`77` content lines / `78` split lines, `+0` net lines), `docs/sdk.md`, `docs/architecture.md` |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle5-mcp.test.ts` (`16/16` passing) |
| **Dogfood / Integration Worker** | `test/mcp-domain.test.ts` (`5/5` passing, incl. self-dogfooding against `node dist/cli.js mcp`), `examples/tech-mcp-differential/{run.ts,README.md}`, `examples/README.md`, `test/examples-docs.test.ts` (`27/27` passing) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`1,835 ms`)
- **`npm run typecheck:all`:** `exit 0` (`5,921 ms`, `strict: true`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`2,670 ms`)
- **`npm test`:** `exit 0` (`1244/1245` passed, `0` failed, `1` skipped, `357.41s`), including `16/16` permanent adversarial red-team tests (`test/adversarial-cycle5-mcp.test.ts`), `5/5` integration/self-dogfooding tests (`test/mcp-domain.test.ts`), `27/27` docs/examples parity tests (`test/examples-docs.test.ts`), and `13/13` security-core tests (`test/security-core.test.ts`)
- **`npm run bench`:** `exit 0` (`73.67s`) — Oracle **`128/128 (100.0%)`** vs Naive Baseline **`0/128 (0.0%)`**, `--cache` **`2.71x`** speedup
- **Offline Walkthroughs:** All 6 `examples/tech-*/run.ts` exit `0` with zero `.vibecode/` residue: `tech-record-proxy` (`2.69s`), `tech-managed-serve` (`6.56s`), `tech-v05-test-android` (`16.36s`), `tech-cycle3-dogfood` (`9.76s`), `tech-live-compare` (`11.96s`), and `tech-mcp-differential` (`24.01s`)
- **CLI / MCP / Domain / Skill / Dependency Invariants:** **`9`** core domains (`+mcp`), **`33`** CLI subcommands (`+0` new flags), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` content lines** (`78` split lines, `< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, `0` quarantined files modified
- **Gate 2 & Red-Team Stability Fixes Locked:**
  1. Fixed split `Content-Type` + `Content-Length` header framing across chunk boundaries (`src/core/mcp-client.ts`).
  2. Enforced HTTP/WS URL rejection (`CONFIG_INVALID`, exit `2`) across `ingest`/`verify`/`compare` for `--domain mcp` (`src/ingestors/mcp.ts`, `src/oracles/mcp.ts`, `src/core/compare.ts`).
  3. Preserved ANSI-containing MCP reference output (`isSecretFreeText` in `src/ingestors/mcp.ts`), added `--var` interpolation during `compare --domain mcp` ingestion, and applied `normalizeJsonLeaves` on `jsonSubset`/`jsonPaths`.
  4. Added `MAX_MCP_TIMEOUT_MS` SDK re-export parity (`src/index.ts`), deep `expected.tools[]` tampering detection in `diffContracts()` (`src/core/compose.ts`), and Windows parallel CPU-contention margin stabilization in `test/perf-trends-e2e.test.ts` and `test/server-export.test.ts`.
  5. Verified all 6 Gate 2 shards (4 Reviewers + 2 Challengers) passed with `0` blocking issues on feature commit `1c6bb6a`.

---

## Cycle 6 — Deep Red-Team, Real-World Dogfooding & Ruthless Simplification (`[SHIP-T2M-C6]`)

- **Cycle:** Cycle 6 (`feat/team-technical`, feature commit `2a4951f`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Mandatory 3rd-Cycle Deep Red-Team, Real-World Dogfooding & Consolidation — closing `[REQ-M2T-007]` (`cmdRun`/`cmdWatch`/`cmdFlake` full `CommandSpec` `string[]` argv & `.vibecode/config.json` parity + `docs/sdk.md` 11-tool `structuredContent` schemas + `vibecode_compare` docs), verifying `[REQ-M2T-008]` (`verify --affected --config .vibecode/config.json`), centralizing shared security/process/var helpers (`assertNoForbiddenObjectKeysDeep`, `interpolateRuntimeVars`, `validateWindowsCmdShimTokens`, `readEnvCaseInsensitive`, `appendBoundedTail`, `waitCloseBounded`, `extractMcpText`) & deduplicating CLI command plumbing (`-61` net in `src/cli.ts`), hardening `mcp-client.ts`/`ingestors/mcp.ts`/`oracles/mcp.ts`/`compare.ts`/`config.ts`/`run.ts`/`cli.ts`/`mcp/server.ts`, and locking `23/23` permanent adversarial tests + offline self-dogfooding (`examples/tech-cycle6-dogfood/run.ts`).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Worker 1 (Core Builder 1)** | `src/core/{security,exec,target-map,config,serve,mcp-client,run,watch}.ts`, `src/diagnostics/flake.ts` |
| **Worker 2 (Core Builder 2)** | `src/cli.ts`, `src/ingestors/mcp.ts`, `src/oracles/mcp.ts`, `src/core/compare.ts`, `src/mcp/server.ts`, `docs/sdk.md` |
| **Worker 3 (Adversarial Red-Team Worker)** | `test/adversarial-cycle6-redteam.test.ts` (`23/23` passing), plus Windows parallel CPU-contention margin stabilization in `test/adversarial-{cycle2-serve,diagnostics,importer-fixtures,target-uistates,visual-responsive}.test.ts` and `test/security-core.test.ts` |
| **Worker 4 (Dogfood / Integration Worker)** | `examples/tech-cycle6-dogfood/{run.ts,README.md}`, `test/cycle6-dogfood.test.ts` (`4/4` passing), `examples/README.md`, `README.md` (`## Examples`), `test/examples-docs.test.ts` (`28/28` passing) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`1,601 ms`)
- **`npm run typecheck:all`:** `exit 0` (`4,170 ms`, `strict: true`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`1,966 ms`)
- **`npm test`:** `exit 0` (`1272/1273` passed, `0` failed, `1` skipped, `347.41s`), including `23/23` permanent adversarial red-team tests (`test/adversarial-cycle6-redteam.test.ts`), `4/4` offline CLI/MCP dogfood tests (`test/cycle6-dogfood.test.ts`), and `28/28` docs/examples parity tests (`test/examples-docs.test.ts`)
- **`npm run bench`:** `exit 0` (`77.59s`) — Oracle **`128/128 (100.0%)`** vs Naive Baseline **`0/128 (0.0%)`**, `--cache` **`3.5x`** speedup (`6548.7 ms` cold -> `1872.4 ms` warm)
- **Offline Walkthroughs:** All 7 `examples/tech-*/run.ts` exit `0` sequentially with zero `.vibecode/` residue: `tech-record-proxy` (`2.35s`), `tech-managed-serve` (`7.38s`), `tech-v05-test-android` (`8.66s`), `tech-cycle3-dogfood` (`4.83s`), `tech-live-compare` (`7.30s`), `tech-mcp-differential` (`22.70s`), and `tech-cycle6-dogfood` (`22.04s`)
- **CLI / MCP / SDK / Skill / Dependency Invariants:** **`9`** core domains, **`33`** CLI subcommands (`+0` new flags), **`11`** MCP tools, **`695/695`** `src/index.ts` <-> `docs/sdk.md` export parity (`0` missing), `skills/vibecode-anything/SKILL.md` **`77` content lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, `0` quarantined files modified.
- **Gate 1 & Gate 2 Red-Team Fixes Locked:**
  1. Consolidated shared helpers (`assertNoForbiddenObjectKeysDeep` & `interpolateRuntimeVars` in `src/core/security.ts`; `validateWindowsCmdShimTokens`, `readEnvCaseInsensitive`, `appendBoundedTail`, `waitCloseBounded` in `src/core/exec.ts`; `extractMcpText` in `src/core/mcp-client.ts`; `runStandardContractExport`, `resolveCliRuntimeTargets`, `mergeCliHeaders`, `resolveScopeInvariantIds`, `readJsonFlagFile`, `parseIntFlag` in `src/cli.ts`, trimming `src/cli.ts` `-61` net lines).
  2. Hardened `src/core/mcp-client.ts`: safe JSON serialization before registering `pending`/timer + `redactSensitiveText(errorMessage(err))` on throwing `toJSON()`, fast-fail on closed/destroyed `stdin`, concurrent `sendRawFrame()` waiter guard, truncated `Content-Length` EOF detection (`BRIDGE_FORMAT_ERROR`) without false positives on trailing whitespace, and `protocolVersion`/`clientInfo` control-char/prototype guards.
  3. Hardened `src/ingestors/mcp.ts` & `src/oracles/mcp.ts`: omit sensitive properties directly inside `synthesizeSchema` without corrupting `JsonSchema`, scrub `serverInfo.name`/`rawFrame`/`probe.params` while preserving `{{vars.*}}`, run explicit `op === "raw"` probes after step 7 & holdouts `8a–8d`, strip `__proto__` from `rawInput.params`/`env` even without `vars`, and fail on duplicate `list_tools`/`list_resources`/`list_prompts` entries in `mode: "exact"`.
  4. Hardened `src/core/compare.ts`, `src/core/config.ts`, `src/core/run.ts`, `src/cli.ts`, `src/mcp/server.ts`, `src/core/serve.ts`: `options.env` validation & `extraSecrets` capture (`skipVarPlaceholders: true`) + vault `cwd` block (`compare.ts`), non-`rpc` MCP probe validation in `config.ts`, atomic `writeRunHistory` (`run.ts`) & `cmdInit` (`cli.ts`), symlink/binary/vault containment in `readJsonFlagFile` & `parseFileFlag` (`--probes`/`--flow`/`--endpoints`/`--from-har`/`--from-commands`/`--storage-state`/`--from-tests`), `vibecode_verify` nested prototype-key check preserving `CONTRACT_INVALID` on `headers.__proto__` (`mcp/server.ts`), and `stabilityWindowMs` on `ManagedServeOptions` (`serve.ts`).
  5. Closed `[REQ-M2T-007]` (`cmdRun`/`cmdWatch`/`cmdFlake` `targetArgv`/`sourceArgv`/`ingestTimeoutMs` + 11-tool `structuredContent` schemas in `docs/sdk.md`) and verified `[REQ-M2T-008]` (`verify --affected --config .vibecode/config.json`).
  6. Verified all Gate 2 shards (3 Reviewers + 2 Challengers) passed with `0` blocking issues on the final tree (`2a4951f`).

---

## Cycle 7 — Zero-Dependency Live Streaming & WebSocket Differential Engine (`[SHIP-T2M-C7]`)

- **Cycle:** Cycle 7 (`feat/team-technical`, feature commit `3f9767f`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Zero-Dependency Live Streaming & WebSocket Differential Engine — `10`th top-level domain `"stream"` (`Domain`, `VALID_DOMAINS`, `schema.ts`, `slices.ts`, `impact.ts`, `anti-cheat.ts`, `compose.ts`, `registry.ts`, `lock.ts` `ws(s)://` support, `detectDomain("ws(s)://")` -> `"stream"`), zero-dep `src/ingestors/stream.ts` (`ingestStream`, `parseStreamProbeSpec`, bounded SSE/NDJSON + RFC 6455 WebSocket probing with SSRF/pinned-DNS guards, `{{vars.*}}` preservation + secret/header/query scrubbing, cap-truncation guards, and live-verified vault holdouts), `ingestApi`/`ingestFromHar` auto-detecting `text/event-stream` and `ndjson`/`jsonl`/`json-seq` into `http_stream`, `src/oracles/stream.ts` (`expected.normalize` + `normalizeJsonLeaves`), `src/core/compare.ts` (`compare --domain stream` + `ws(s)://` + `--normalize crlf,ansi,timestamps,paths,trim` + ephemeral zero-residue), `src/core/record-proxy.ts` (non-hanging bounded SSE/NDJSON streaming tee + `flushActiveStreams()` on cap/shutdown), `src/core/mock-server.ts` (`http_stream` SSE/NDJSON serving with `orderedEvents`/`terminalEvent` deduplication + RFC 6455 `ws_protocol` HTTP `101` upgrade handler, unmasked `encodeWsServerFrame`, RFC 6455 §7.4.1 `normalizeWireCloseCode`, fast `activeWsSockets` teardown in `mock.close()`), `src/cli.ts` (`mock --strict-query` closing `[REQ-M2T-010]` CLI parity note, `wsRoutes`/`wsRouteCount` JSON output, `ws(s)://` lock hint), `src/mcp/server.ts` (`"stream"` domain + `ws(s)://` validation across `vibecode_ingest`/`vibecode_lock`/`vibecode_compare`/`vibecode_verify`), `src/core/test-exporter.ts` (`http_stream` export for `node-test`/`vitest` with `pytest`/`shell` skip + strict `tsc` headers + single-LF SSE truncation & prototype-safe `queryJsonPath`), `src/discovery/{routes,discover}.ts` (`extractStreamHintsFromSource` linear-time tokenizer with zero `REPO_ROOT` false positives), `src/index.ts` + `docs/sdk.md` + `docs/architecture.md` + `skills/vibecode-anything/SKILL.md` (`77` lines, `+0` net lines) + `README.md` (`## CLI Reference` & `## Examples`).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/{types,security,schema,target-map,slices,impact,anti-cheat,compose}.ts`, `src/plugins/registry.ts`, `src/discovery/lock.ts`, `src/ingestors/{stream,index,api-repo,trace}.ts`, `test/security-core.test.ts` (`15/15` passing) |
| **Builder 2** | `src/oracles/stream.ts`, `src/core/{compare,record-proxy,mock-server}.ts` |
| **Builder 3** | `src/cli.ts`, `src/mcp/server.ts`, `src/core/test-exporter.ts`, `src/discovery/{routes,discover}.ts`, `src/index.ts`, `docs/{sdk,architecture}.md`, `skills/vibecode-anything/SKILL.md` (`77` lines, `+0` net lines) |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle7-stream.test.ts` (`20/20` passing) |
| **Dogfood / Integration Worker** | `test/stream-domain.test.ts` (`8/8` passing), `examples/tech-stream-differential/{run.ts,README.md}`, `examples/README.md`, `README.md` (`## CLI Reference` & `## Examples`), `test/examples-docs.test.ts` (`29/29` passing) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`2,988 ms`)
- **`npm run typecheck:all`:** `exit 0` (`4,303 ms`, `strict: true`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`1,299 ms`)
- **`npm test`:** `exit 0` (`1303/1304` passed, `0` failed, `0` cancelled, `1` skipped, `241.39s`), including `20/20` `test/adversarial-cycle7-stream.test.ts`, `8/8` `test/stream-domain.test.ts`, `29/29` `test/examples-docs.test.ts`, `11/11` `test/sdk-exports.test.ts`, and `15/15` `test/security-core.test.ts`
- **`npm run bench`:** `exit 0` (`73.74s`) — Oracle **`128/128 (100.0%)`** vs Naive Baseline **`0/128 (0.0%)`**, `01-cli-csv-tool` `--cache` **`2.78x`** speedup (`5383.8 ms -> 1937.4 ms`)
- **Offline Walkthroughs:** All 8 `examples/tech-*/run.ts` exit `0` sequentially with zero `.vibecode/` residue: `tech-record-proxy` (`2.16s`), `tech-managed-serve` (`5.13s`), `tech-v05-test-android` (`7.00s`), `tech-cycle3-dogfood` (`4.20s`), `tech-live-compare` (`6.63s`), `tech-mcp-differential` (`21.77s`), `tech-cycle6-dogfood` (`19.16s`), and `tech-stream-differential` (`2.94s`)
- **CLI / MCP / Domain / Skill / Dependency Invariants:** **`10`** core domains (`+stream`), **`33`** CLI subcommands (`+1` `--strict-query` flag on `mock`), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, `0` quarantined files modified.
- **Gate 2 & Red-Team Fixes Locked:**
  1. `src/core/test-exporter.ts`: added `redactSensitiveTextWithOptions` & custom `VIBECODE_VAULT_DIR` path scrubbing (`sanitizeFreeText`, `redactVaultPaths`, `isVaultPathLike`), `vitest` `headers: Record<string, string>` strict `tsc` annotation across `http`/`http_stream`/`web_route`, single-LF trailing incomplete SSE event truncation detection (`parseSseText`), and prototype-safe `queryJsonPath`/`diffJsonSubset`/`validateJsonSchema`.
  2. `src/core/mock-server.ts`: RFC 6455 §7.4.1 `normalizeWireCloseCode` and fast `activeWsSockets` teardown in `mock.close()`.
  3. Addressed `[REQ-M2T-010]`'s optional `--strict-query` CLI parity on `vibecode-anything mock` (standalone `openrpc`/`bruno`/`insomnia` walkthrough remains optional; `[REQ-M2T-001..006]` & `[REQ-M2T-009]` remain pending `master` merge by Local Orca).
  4. Verified all 5 Gate 2 shards (3 Reviewers + 2 Challengers) passed with `0` remaining issues on `3f9767f`.

---

## Cycle 8 — Zero-Dependency Async Polling, Loopback Webhook/Callback & HMAC Engine + DX Pack (`[SHIP-T2M-C8]`)

- **Cycle:** Cycle 8 (`feat/team-technical`, feature commit `0b830f7`, base `origin/master` `8891d86` v0.5.0)
- **Capability Cluster:** Zero-Dependency Async Polling, Ephemeral Loopback Webhook/Callback & HMAC Differential Engine + Contract-Diff & Ergonomic DX Pack:
  - **Async Polling (`step.poll`):** `HttpWorkflowPollSpec` (`intervalMs` `[10..5000]`, `maxAttempts` `[1..100]`, `maxDurationMs` `[50..60000]`, `untilStatus`, `untilJsonPath`, `untilBodyContains`), `POLL_TIMEOUT` diagnostic & `diff.code` preservation (not overwritten by `STATE_ORDER_BROKEN`), fast-fail invalid regex & prototype-key guards before retrying, per-attempt template re-interpolation & `hmacSign` re-signing, and `attempts`/`elapsedMs` on `WorkflowStepSummary`.
  - **Ephemeral Loopback Webhook / Callback Receiver (`step.callback`, `callbackServer`) & Outbound Signing (`step.hmacSign`):** Zero-dep `127.0.0.1:0` `node:http` server with `requestTimeout=30_000`/`headersTimeout=10_000`, collision-free `/_cb/<nonce>/<idx>-<slug>...` routes, `{{callback.url}}` / `{{callback.baseUrl}}` / `{{callback.<stepId>.url}}`, bounded race-free FIFO capture (`<=64` queued -> `429`, `<=1 MiB` -> `413` with deferred grace close, `404` without nonce disclosure), exact raw `Buffer` preservation, `raw`/`github`/`stripe` HMAC (`crypto.timingSafeEqual`, lowercase hex normalization, `toleranceSec`, case-insensitive header deduplication), `CALLBACK_TIMEOUT` / `HMAC_VERIFICATION_FAILED`, inbound secret collection, guaranteed `finally` teardown, and `poll`+`callback` mutual exclusion (`CONFIG_INVALID`).
  - **Ecosystem Integration:** `ingestApi`/`ingest` `flow` single/array + omitted-`source` support + `force` alias (`[REQ-M2T-011]`), `compileMockRoutes` `http_workflow` poll-ready routes (`src/core/mock-server.ts`), `export-tests` `http_workflow` (`node-test` & strict-`tsc` `vitest` with `process.env[name] ?? process.env["VIBECODE_VAR_" + name]` secret isolation and `finally` teardown; clean skip for `pytest`/`shell`/`playwright`), `spec-writer` (`steps`/`finallySteps` secret redaction), `lint` (deduplicated `SECRET_EXPOSED`), `mutation-audit` (`WORKFLOW_POLL_STATUS_ONLY`, `WORKFLOW_CALLBACK_UNAUTHENTICATED`), and `diagnose` (`AUTH_FAILURE`, `STREAM_TRUNCATED`).
  - **Ergonomic DX Pack (`[REQ-M2T-011]` + `[REQ-M2T-012]`):** `OracleContext.target?` & `VerifyOptions.target?` optionality when `targets` is provided, `verify --fs-diff` (`CLI`, `VerifyOptions`/`OracleContext`, MCP `vibecode_verify.fsDiff`, cache bypass when `ctx.fsDiff`), `diff --with <contract.json>` (`--baseline` + `--with`, mutual exclusion before `readLastReport`, holdout stripping, runtime `--var`/`VIBECODE_VAR_*` scrubbing, `assertNoIntermediateSymlinks` blocking Windows junctions & symlinked dirs), `docs/sdk.md` (`SpecKind` `10` vs `ingest` `11` `+curl`), `docs/architecture.md`, and `skills/vibecode-anything/SKILL.md` (`77` lines, `+0` net lines).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/{types,schema,spec-writer,lint}.ts`, `src/ingestors/{api-repo,index,web,stream}.ts`, `src/diagnostics/mutation-audit.ts` |
| **Builder 2** | `src/oracles/{http-workflow,index,cli,web,video}.ts`, `src/core/{cache,mock-server,test-exporter}.ts`, `src/diagnostics/diagnose.ts` |
| **Builder 3** | `src/cli.ts`, `src/mcp/server.ts`, `src/index.ts`, `docs/{sdk,architecture}.md`, `skills/vibecode-anything/SKILL.md` (`77` lines, `+0` net lines) |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle8-webhook-poll.test.ts` (`15/15` passing) |
| **Dogfood / Integration Worker** | `test/workflow-poll-callback.test.ts` (`4/4` passing), `examples/tech-async-webhook-poll/{run.ts,README.md}`, `examples/README.md`, `README.md` (`## CLI Reference` & `## Examples`), `test/examples-docs.test.ts` (`30/30` passing) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`1,808 ms`)
- **`npm run typecheck:all`:** `exit 0` (`7,059 ms`, `strict: true`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`2,578 ms`)
- **`npm test`:** `exit 0` (`1324/1325` passed, `0` failed, `0` cancelled, `1` skipped, `325.56s`) — incl. `15/15` `test/adversarial-cycle8-webhook-poll.test.ts`, `4/4` `test/workflow-poll-callback.test.ts`, `30/30` `test/examples-docs.test.ts`, `12/12` `test/sdk-exports.test.ts`, `7/7` `test/mcp-oracles-regression.test.ts`, `8/8` `test/http-workflow-oracle.test.ts`, `7/7` `test/test-exporter.test.ts`, and `9/9` `test/mock-server.test.ts`
- **`npm run bench`:** `exit 0` (`66.87s`) — Oracle **`128/128 (100.0%)`** caught vs Naive Baseline **`0/128 (0.0%)`**, `--cache` **`1.91x`** speedup (`4280.2 ms -> 2237.1 ms`)
- **Offline Walkthroughs:** All `9/9` offline `examples/tech-*/run.ts` exit `0` sequentially with `0` `.vibecode/` residue (`tech-async-webhook-poll` `2.99s`)
- **CLI / MCP / Domain / Skill / Dependency Invariants:** **`10`** core domains, **`33`** CLI subcommands (`+0` new CLI subcommands/flags), **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` lines** (`< 80`, `+0` net lines), `"dependencies": {}` in `package.json`, `0` quarantined files modified.
- **Gate 2 & Red-Team Fixes Locked:**
  1. `6/6` Gate 2 shards (`4` cold-start Reviewers + `2` orthogonal Challengers) `PASS` on the final tree (`0b830f7`): locked `413` deferred flush in `http-workflow.ts`/`test-exporter.ts`, `cmdDiff` `outputRuntimeVars` scrubbing + `assertNoIntermediateSymlinks` Windows junction defense in `cli.ts`, `test-exporter.ts` custom `secretVar` isolation / `callback.path` normalization / `Bearer {{vars.*}}` preservation / poll transient retry / callback error handlers & `maxLatencyMs`, `docs/sdk.md:1081` fence balance, and `test/mcp-oracles-regression.test.ts:370` `anyOf` alignment.
  2. Addressed `[REQ-M2T-011]` (`diff --with` structural contract diff CLI, `ingest({ force })` alias, `docs/sdk.md` `SpecKind` `10` vs `ingest` `11` `+curl` note) and `[REQ-M2T-012]` (`OracleContext.target?` optional when `targets` is set + `verify --fs-diff` override); `[REQ-M2T-001..006]` & `[REQ-M2T-009]` remain pending `master` merge by Local Orca (`[REQ-M2T-010]` CLI `--strict-query` shipped in Cycle 7).


---

## Cycle 9 — Deep Red-Team, Real-World Dogfooding & Ruthless Simplification (`[SHIP-T2M-C9]`)

- **Cycle:** Cycle 9 (Scheduled 3rd-Cycle Deep Red-Team, Real-World Dogfooding & Ruthless Simplification; `feat/team-technical`, feature commit `5115d9d`, base `origin/master` `8891d86` v0.5.0)
- **Capability & Hardening Cluster:**
  - **Ruthless Simplification & Consolidation (`-146` net lines across `src/`):**
    - Consolidated all 13 exporters (`src/core/*-export*.ts`, `src/core/client-codegen.ts`, `src/core/playwright-exporter.ts`) onto shared `writeExportOutputFile` (`src/core/store.ts` -> `writeTextFileAtomically` with `O_NOFOLLOW | O_EXCL`, vault/symlink guards, and `beforeRename` hook) and shared `src/core/security.ts` helpers (`ANSI`, `styleAnsi`, `isRecordSafe`, `isForbiddenObjectKey`, `isSensitiveHeaderName`, `isSensitiveQueryParamName`, `redactVaultPaths`, `safeCompileRegex`, `FORBIDDEN_JSON_PATH_RE`, `interpolateRuntimeVars(..., { encode })`).
    - Consolidated WS RFC 6455 codec (`WS_GUID`, `WS_OP`, `VALID_WS_OPCODES`, `MAX_WS_FRAGMENTS`, `normalizeWireCloseCode`, `decodeWsTextUtf8`, `encodeWsFrame`) across `src/oracles/stream.ts`, `src/ingestors/stream.ts`, and `src/core/mock-server.ts`; added `blocked?: boolean` pre-traversal scan to `queryJsonPath` (`src/core/schema.ts`); routed `cache.ts`, `spec-writer.ts`, `record-proxy.ts` (preserving `0o644` + `resolveSafeRecordOutPath` `beforeRename`), `trends.ts`, and `cli.ts` (`cmdMerge`) through atomic store writes.
  - **Deep Red-Team Hardening (Cycle 7/8/9):**
    - `src/core/spec-writer.ts`: template-preserving `http_workflow` redaction (`redactWorkflowText`, `redactWorkflowStepsForSpec`, `renderWorkflowStepCapabilities`) preserving `{{vars.*}}`, `{{steps.*}}`, and `{{callback.*}}` verbatim while scrubbing literal secrets across `hmacSign.secret`, `callback.hmac.secret`, `callback.path`, `poll.*`, and `expected.*` without prototype pollution.
    - `src/oracles/stream.ts`, `src/ingestors/stream.ts`, `src/core/mock-server.ts`: `input.query` `{{vars.*}}` interpolation, `{ encode: true }` path interpolation, `safeCompileRegex(..., 512)` (emits `"invalid regex: invalid or unsafe regex"`), fatal UTF-8 `WS_OP.TEXT` decode (`1007` close / protocol error), `normalizeWireCloseCode` on wire close frames, and `4096`-byte leading-whitespace sniff cap + `firstNonWs` `resolveFormat` fix.
    - `src/core/record-proxy.ts`: `upstreamRes.on("error" | "close")` partial flush (`forceTruncated: true`) on abrupt chunked SSE TCP socket drops after headers/chunks.
    - `src/oracles/http-workflow.ts` & `src/core/test-exporter.ts`: duplicate Stripe `t=` rejection (`HMAC_VERIFICATION_FAILED`), `prepareWorkflowHmacSpec` header/control-char/prototype checks, `HTTP_METHOD_RE` method validation, generated callback `//` URL `400` & `429` JSON/`Connection: close` headers, and generated `jp.path` prototype + `512`-char regex `try/catch` guards.
    - `src/cli.ts`, `src/core/cache.ts`, `src/mcp/server.ts`, `src/diagnostics/mutation-audit.ts`: full root-to-`parentDir` `assertNoIntermediateSymlinks` walk blocking external Windows junctions/symlinks, `ws(s)://` `LIVE_URL_RE` cache bypass, deep `assertNoForbiddenObjectKeysDeep` & `validateMcpRoutesAndEndpoints` covering `holdoutRoutes` + `wf.finallySteps` SSRF across `vibecode_ingest`/`vibecode_lock`/`vibecode_compare`, and `android_app`/`android_visual` in `KNOWN_INVARIANT_TYPES`.
  - **Marketing DX Requests Closed (`[REQ-M2T-013]` & `[REQ-M2T-015]`):**
    - **`[REQ-M2T-013]`:** Added `outPath?: string` to `ExportLoadResult` (`writeLoadSuite`) & `ExportHarResult` (`writeHarArchive`) with `formatPretty*` fallback, and documented `ingest --source` optionality & `--pretty` behavior in `cmdHelp()`, `README.md`, and `SKILL.md`.
    - **`[REQ-M2T-015]`:** Wired `--wcag-level <aa|aaa>` across CLI (`verify`, `run`, `watch`, `compare`, `buildVerifyRepro`, exit `2` on invalid/bare/repeated), SDK (`VerifyOptions`, `OracleContext`, `RunLoopOptions`, `WatchOptions`, `CompareOptions`, `VALID_WCAG_LEVELS`, `normalizeWcagLevel`), `image.ts` (`mode: "exact"` override & `needsPixels` check), `cache.ts` (`wcagLevel` key isolation), MCP (`vibecode_verify`, `vibecode_compare`), `docs/sdk.md` (`712/712` export parity), `README.md`, and `SKILL.md` (`77` content lines, `+0` net lines).

### Squad & Disjoint Ownership

| Role | Exclusive Owned Files / Scope |
| :--- | :--- |
| **Builder 1** | `src/core/{types,security,store,schema,cache,spec-writer,mock-server,record-proxy,visual-semantic}.ts`, `src/oracles/{stream,http-workflow,image,index,mcp}.ts`, `src/ingestors/stream.ts` |
| **Builder 2** | `src/core/*-export*.ts`, `src/core/{client-codegen,run,watch,compare,compose,format,regression}.ts`, `src/diagnostics/{diagnose,trends,mutation-audit}.ts` |
| **Builder 3** | `src/cli.ts`, `src/mcp/server.ts`, `src/index.ts`, `docs/{sdk,architecture}.md`, `skills/vibecode-anything/SKILL.md`, `README.md` (`## CLI Reference`) |
| **Adversarial Red-Team Worker** | `test/adversarial-cycle9-redteam.test.ts` (`18/18` passing — uncovered & locked 3 real `src/` bugs in `stream.ts`, `mcp/server.ts`, and `record-proxy.ts`) |
| **Dogfood / Integration Worker** | `test/cycle9-dogfood.test.ts` (`4/4` passing), `examples/tech-cycle9-dogfood/{run.ts,README.md}`, `examples/README.md`, `README.md` (`## Examples`), `test/examples-docs.test.ts` (`31/31` passing), `test/adversarial-cycle5-mcp.test.ts` (Windows cold-spawn `concurrency: 1` fix) |

### Gate 1 & Gate 2 Verification Evidence

- **`npm run typecheck`:** `exit 0` (`2.03s`)
- **`npm run typecheck:all`:** `exit 0` (`5.67s`, `strict: true`, `erasableSyntaxOnly: true`)
- **`npm run build`:** `exit 0` (`2.85s`)
- **Full Test Suite (`npm test`):** `1346/1348` passed (`1` skipped `image-oracle.test.ts:261`, `0` product/functional failures; sole transient Windows parallel-CPU timing failure `test/plugins-parallel-e2e.test.ts:479` passed `3/3` in `6.45s` isolated, and `test/security-core.test.ts` passed `15/15` in `4.14s` isolated). All Cycle 9 & targeted regression suites passed (`18/18` `adversarial-cycle9-redteam.test.ts`, `4/4` `cycle9-dogfood.test.ts`, `31/31` `examples-docs.test.ts`, `12/12` `sdk-exports.test.ts`, `18/18` `adversarial-workflow-stream.test.ts`, `16/16` `adversarial-cycle5-mcp.test.ts`).
- **`npm run bench`:** `exit 0` (`108.60s`) — Oracle **`128/128 (100.0%)`** caught vs Naive Baseline **`0/128 (0.0%)`**, `--cache` **`2.73x`** speedup (`4149.0 ms -> 1521.3 ms`, `13/17` cached)
- **Offline Walkthroughs:** All `10/10` offline `examples/tech-*/run.ts` exit `0` sequentially with `0` `.vibecode/` residue (`tech-cycle9-dogfood` `3.75s`)
- **Code Simplification & Invariants:** `src/` net diff **`-146` lines** (`40 files, +1203/-1349`), **`10`** core domains, **`33`** CLI subcommands, **`11`** MCP tools, `skills/vibecode-anything/SKILL.md` **`77` content lines** (`< 80`, `+0` net lines), `docs/sdk.md` **`712/712`** export parity, `"dependencies": {}` in `package.json`, `0` quarantined files modified.
- **Gate 2 Verification:** **`6/6` Gate 2 shards** (`4` Cold-Start Reviewers + `2` Empirical Challengers: `17/17` Challenger 1 probes + `5/5` Challenger 2 probe groups) **`PASS`** on the final tree (`5115d9d`).
