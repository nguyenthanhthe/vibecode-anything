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
