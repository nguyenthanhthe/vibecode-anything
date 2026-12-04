# `vibecode-anything` Cloud Autonomous Evolution Log

> Separate journal for autonomous evolution cycles on branch `feat/cloud-autonomous-evolution` (strictly isolated from Orca's `docs/roadmap-queue.md`, `docs/evolution-log.md`, and `docs/demo-testbench.md`).

---

## Cycle 1 — Zero-Friction Project Auto-Discovery (`discover`) & One-Command Refactor Safety Lock (`lock`)

- **Date:** 2026-12-04
- **Base `origin/master` synced:** `1dc62b2` (v0.4.0, Cycle 19 — `export-tests`, Insomnia/Bruno ingest, `merge`/contract-diff preserved 100%)
- **Branch:** `feat/cloud-autonomous-evolution`

### What Shipped
1. **Zero-Dep Project Intelligence & Static Route Auto-Discovery (`src/discovery/routes.ts`, `src/discovery/discover.ts`)**
   - Bounded, symlink-escape-safe BFS scanner detecting `package.json`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `go.mod`, and `Makefile` across JS/TS, Python, Rust, and Go ecosystems.
   - Linear-time O(N) static route extraction (`extractRoutesFromSource`, `extractFileSystemRoutes`) for Express, Fastify, Hono, Koa, Next.js App & Pages Routers, FastAPI, and Flask.
   - Automatic discovery of OpenAPI (JSON/YAML), GraphQL, Postman, `.http`/`.rest`, and HAR artifacts, safe TCP port inference (zero `.env` secret reads), suggested domains, slice groupings, and ready-to-run `lock`/`ingest` commands.
2. **One-Command Refactor Safety Lock (`src/discovery/lock.ts`)**
   - `lockProject()` snapshots a working app's executable behavior into `.vibecode/contract.json`, `.vibecode/SPEC.md`, external OS vault holdouts, and atomic `.vibecode/lock.json` (`contractSha256`, `sourceFingerprint`, golden baseline metrics, and redacted `verifyCommand`).
   - Refuses to write `.vibecode/lock.json` when baseline self-verification fails; auto-infers runnable targets via `discoverProject()` when `--source` is omitted.
   - `checkLockStatus()` (`lock --check`) detects `.vibecode/contract.json` tampering (`contractTampered: true`) independently from normal refactoring edits (`sourceChanged: true`).
3. **Full Surface Parity (CLI + MCP + Public SDK + Docs + Offline Example 10)**
   - CLI: `vibecode-anything discover [--dir <path>] [--pretty]` and `vibecode-anything lock [--check] [--no-verify] ...` (only 3 new flags: `--dir`, `--no-verify`, `--check`).
   - MCP: `vibecode_discover` (workspace-contained directory guard) and `vibecode_lock` (auto-discovery + tamper check, zero `revealHoldouts`, zero vault path leakage).
   - Public SDK barrel exports in `src/index.ts`, synchronized `README.md`, and `skills/vibecode-anything/SKILL.md` (**60 lines**, strictly `< 80`).
   - Offline walkthrough `examples/10-discover-refactor-lock/run.ts` + E2E dogfood suite `test/discovery-lock-e2e.test.ts`.

### Real Red-Team & Dogfood Bugs Caught and Fixed
- **ReDoS & O(N²) CPU Exhaustion (`red-team-c1`):** Eliminated catastrophic backtracking in `redactLockValue` (**2,987ms → 1ms** on 250 KB payload) and replaced 4 quadratic bracket scans in `routes.ts` (**758ms → 11–18ms**) with single-pass `Int32Array` closer matching; added `maxDirectories` BFS cap.
- **Prototype Lookup Crashes & Pollution (`red-team-c1`):** Replaced plain-object method/framework maps (`app.constructor("/a")` crash) with `Map` + `Object.hasOwn` + dangerous-key rejection, and hardened `validateLockManifest` to reconstruct clean typed objects.
- **Path Traversal & Symlink Escapes (`red-team-c1`):** Closed ancestor-directory symlink escapes, internal `.env`/`node_modules` symlink aliases, TOCTOU file reads (`openSync`/`fstatSync`), full-buffer NUL detection, and symlinked `.vibecode/{contract,lock}.json` guards.
- **Command Injection & Secret Leakage (`red-team-c1`):** Blocked shell metacharacters in auto-inferred `bin` paths & `buildVerifyCommand`, redacted sensitive query params before persisting locked contracts, and expanded header/vault/env redaction.
- **Concurrency & Encoding (`red-team-c1`):** Switched atomic lock writes to unique random `wx` temp files with a per-workspace serialization queue; fixed standalone `\r` line-ending comment handling and UTF-8 BOM stripping.
- **Dogfood Papercuts Fixed (`dogfood-c1`):** Added `benchmarks/` to example-spec deprioritization in CLI/MCP auto-lock hints, checked `isInsideVaultDir` before outer-workspace error formatting in MCP `resolveMcpContainedDir`, and isolated `examples/10` test caller cwd from parallel test runs.

### Verification Evidence
- `npm run typecheck`: PASS (0 errors)
- `npm run typecheck:all` (`strict: true`, `erasableSyntaxOnly: true`): PASS (0 errors)
- `npm run build`: PASS
- `npm test`: **367 passed, 0 failed, 1 skipped** (including `test/examples-docs.test.ts` 100% CLI/README/SKILL parity, `test/adversarial-discovery-lock.test.ts`, `test/discovery-lock-e2e.test.ts`, `test/discovery.test.ts`, `test/refactor-lock.test.ts`)
- `npm run bench`: **64 / 64 (100.0%)** subtle bugs caught vs `0 / 64` baseline (`2.5x` SHA-256 replay cache speedup)
- `package.json`: `"dependencies": {}` verified; zero edits to Orca-quarantined files.

### Top Next-Cycle Hypothesis (Cycle 2)
Build **AI-Agent Force Multipliers**: zero-dependency **Root-Cause Failure Triage (`diagnose`)** with deterministic failure taxonomy (`OFF_BY_ONE`, `MISSING_FLAG`, `SCHEMA_DRIFT`, `AUTH_FAILURE`, `LAYOUT_SHIFT`, `COLOR_CONTRAST_FAIL`, `STATE_ORDER_BROKEN`, `STREAM_TRUNCATED`, `FLAKY_NONDETERMINISM`), 3×3 spatial visual quadrant heatmap + bounding-box shift vectors (`Δx, Δy, Δw, Δh`), and minimal-token repair briefs, paired with an **Auto-Flake / Nondeterminism Detector (`flake`)** that re-runs suspect invariants `N` times and synthesizes exact `normalize` rules automatically.
