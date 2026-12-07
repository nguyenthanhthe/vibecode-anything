# Wave 1 OSS Gauntlet Telemetry & Bug Audit — MCP Domain (`--domain mcp`)

- **Tool under test:** `vibecode-anything v0.5.0` (commit `239511a`, branch `nguyenthanhthe/gauntlet-mcp`)
- **Codebase footprint (read-only audit):** `src/` contains **103 `.ts` files / 129,698 lines / 4,959,387 bytes (~4.96 MB)**.
  - MCP-related files alone: `src/mcp/server.ts` (`5,422` lines / `219,808 B`), `src/core/mcp-client.ts` (`1,459` lines / `49,913 B`), `src/ingestors/mcp.ts` (`1,175` lines / `44,727 B`), `src/oracles/mcp.ts` (`1,001` lines / `44,004 B`) — **9,057 lines / 358,452 B**.
- **Environment:** Windows 11/10 (PowerShell 5.1), `node v24.14.1`, `npm 11.12.1`, `Python 3.14.4`, `uv 0.13.0`, `rustc 1.100.0` (`go` not installed).
- **Date:** `2026-12-07`

## 0. Executive Summary — 3 Real OSS Stdio MCP Servers Verified

All three demos target distinct, genuine third-party GitHub stdio MCP server repositories spanning **3 major MCP SDK generations** (TS SDK v2.3.1, Python FastMCP v1.4.1, TS SDK v1.6.0), rewritten from scratch into **zero-dependency** Node ESM servers (`dependencies: []`):

| Demo Slug | Upstream Repo (Pinned SHA) | Stars | License | Upstream Stack | Target Rewrite (LOC, Deps) | Parity | Vault Holdouts | Anti-Cheat Proof Caught |
|---|---|---:|---|---|---|---|---|---|
| `mcp-sequentialthinking` | `modelcontextprotocol/servers` (`src/sequentialthinking`, `e849e7cd19678b358ec1cd0465a74e122b6443c1`) | 92,610 | Apache-2.0 *(MIT transition)* | TypeScript, `@modelcontextprotocol/server@2.3.1`, Zod v4, chalk v5 | Node ESM (`445` LOC, `0` deps) | **13/13** (`exit 0`) | 3 auto (`8a/8b/8c`) | `HOLDOUT_OVERFIT_SUSPECTED` (`exit 1`) |
| `mcp-calculator` | `githejie/mcp-server-calculator` (`3dcaedcd58867206627d121092b401728db202da`) | 161 | MIT | **Python**, `mcp==1.4.1` FastMCP, Pydantic v2.10.6 | **Cross-lang** Node ESM (`487` LOC, `0` deps) | **21/21** (`exit 0`) | 0 auto *(Bug #2)* + 4 live-probed | `STUB_CONSTANT_OUTPUT` (`exit 1`, 15 probes) |
| `mcp-math` | `EthanHenrickson/math-mcp` (`1a838f6753b9ed12b6d8801ce3ebd0371e13fb20`) | 191 | MIT | TypeScript, `@modelcontextprotocol/sdk@1.6.0`, Zod v3.24.2 (22 tools) | Node ESM (`421` LOC, `0` deps) | **32/32** (`exit 0`) | 2 auto (`8a/8b`) | `contractTampered=true` (`lock --check`, `exit 1`) + `STUB_CONSTANT_OUTPUT` (`exit 1`, 27 probes) |
| **Total** | **3 distinct third-party repos** | **92,962** | OSI permissive | TS v2 + Py FastMCP + TS v1 | **1,353 LOC, 0 deps** | **66/66 (100%)** | **9 holdouts** | **3/3 attack classes caught** |

---

## 1. Used vs Unused Inventory

### 1.1 CLI Subcommands (`src/cli.ts:3671-3720` — 32 total subcommands + `--version` / `help`)

| Status | Count | Commands | Call Count in Gauntlet | Notes |
|---|---:|---|---:|---|
| **Used (Core Verification Loop)** | **5** | `ingest`, `verify`, `lock` (incl. `--check`), `compare`, `mcp` | `ingest` (10), `verify` (14), `lock` (9), `compare` (1), `mcp` (2) | Entire end-to-end MCP workflow needed **only 4 commands** (`ingest` or `lock`, `verify`, `compare`) + `mcp` for server audit. |
| **Probed / Failed on MCP** | **2** | `--version`, `record` | `--version` (1), `record` (1) | `record --domain mcp` exited `2` (`Missing --upstream <url> for record.` — HTTP-only). |
| **Completely Unused (Never Needed)** | **26** | `init`, `discover`, `run`, `report`, `export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`, `mock`, `merge`, `watch`, `status`, `diff`, `diagnose`, `flake`, `lint`, `doctor`, `setup` | **0** *(CLI)* | **12 `export-*` commands alone** account for 37.5% of the CLI surface and zero value for an Agent-First Differential Verification Gate. |

**CLI utilization rate:** **5 / 32 subcommands used (15.6%)** for real MCP differential vibecoding (excluding `--version` and the unsupported `record` probe). **26 / 32 (81.3%) untouched.**

### 1.2 CLI Flags Used vs Unused (MCP Domain)

- **Flags Actually Used (12):** `--domain mcp`, `--source`, `--ref`, `--target`, `--name`, `--probes`, `--env`, `--concurrency`, `--force`, `--no-report`, `--no-verify`, `--check`, `--pretty`.
- **Flags Never Needed (30+):** `--route`, `--crawl-depth`, `--holdout-route`, `--flow`, `--endpoints`, `--base-url`, `--header`, `--storage-state`, `--from-har`, `--from-commands`, `--from-tests`, `--scene-threshold`, `--max-frames`, `--crop`, `--device`, `--serve`, `--wait-on`, `--serve-timeout`, `--target-map`, `--var`, `--mode`, `--wcag-level`, `--plugin`, `--affected`, `--fs-diff`, `--strict`, `--invariant`, `--slice`, `--reveal-holdouts`, `--no-fixtures`, `--allow-fixture-commands`, `--cache`, `--no-default-probes`, `--no-spec`, `--config`, `--normalize`, `--save`.
- **Missing Flag We Actually Needed:** `--holdout-probe` / `--holdout-probes <file.json>` for `--domain mcp` (web has `--holdout-route`, MCP has no CLI way to supply functional hidden `tools/call` holdouts!).

### 1.3 `vibecode-anything mcp` Server Surface (`src/mcp/server.ts` — 11 tools, 2 prompts, 4 resources)

| Tool / Primitive | Schema Bytes | Properties (`req`) | `title` / `annotations` / `outputSchema` | Called in Audit | Verdict for Phase 2 Slimdown |
|---|---:|---:|---|---:|---|
| `vibecode_ingest` | `3,250 B` | 25 (`0`) | none / none / none | 1 | **Keep (slim schema)** — collapse 25 cross-domain props |
| `vibecode_verify` | `2,341 B` | 16 (`0`) | none / none / none | 3 | **Keep (slim schema)** — default compact output, `noReport: true` |
| `vibecode_compare` | `4,224 B` | 26 (`1`) | none / none / none | 0 | **Keep (optional/slim)** — largest single schema (`4.2 KB`!) |
| `vibecode_lock` | `3,000 B` | 20 (`0`) | none / none / none | 0 | **Merge or drop** — overlaps heavily with `ingest` + `verify` |
| `vibecode_status` | `634 B` | 2 (`0`) | none / none / none | 2 | **Keep (compact)** — currently emits `5.5 KB` for 7 invariants |
| `vibecode_diagnose` | `904 B` | 4 (`0`) | none / none / none | 1 | **Fold `--brief` into `verify`** when failures occur |
| `vibecode_doctor` | `344 B` | 3 (`0`) | none / none / none | 2 | **Drop from MCP or slim** — currently emits `14.3 KB`! |
| `vibecode_discover` | `713 B` | 3 (`0`) | none / none / none | 0 | **Unused** |
| `vibecode_diff` | `642 B` | 3 (`0`) | none / none / none | 0 | **Unused** |
| `vibecode_flake` | `1,638 B` | 10 (`0`) | none / none / none | 0 | **Unused** |
| `vibecode_report` | `1,032 B` | 7 (`0`) | none / none / none | 0 | **Drop from MCP** (HTML/SARIF/JUnit are CI exports, not agent tools) |
| **Total `tools/list`** | **`18,744 B`** | **119 (`1`)** | **0 / 0 / 0** | **5 / 11** | **`~4,686` tokens injected at startup before turn 1!** |
| Prompts (`2`) | `651 B` | — | `vibecode_rebuild_slice`, `vibecode_fix_failures` | 0 | Unused |
| Resources (`4`) | `671 B` | — | `contract`, `spec`, `last-report`, `report` | 0 | Unused (`vibecode://report` serves `report.html`) |

---

## 2. Agent Context / Token Bloat Measurement

### 2.1 CLI Stdout Bloat (Approx. Tokens = `bytes / 4`)

| Operation | Invariants | Exit | Stdout Bytes | Lines | Approx. Tokens | Observation |
|---|---:|---:|---:|---:|---:|---|
| `ingest` (`mcp-sequentialthinking`) | 13 (10+3) | `0` | `410 B` | 11 | `~103` | Compact & clean. |
| `ingest` (`mcp-calculator`) | 17 (17+0) | `0` | `402–414 B` | 11 | `~102` | Compact, but hides `holdouts: 0` with `warnings: []`. |
| `lock --no-verify` (`mcp-math`) | 32 (30+2) | `0` | `1,863 B` | — | `~466` | Reasonable. |
| `lock` *(default w/ baseline verify)* (`mcp-math`) | 32 (30+2) | `0` | **`18,195 B`** | **614** | **`~4,549`** | **2.2x over 8 KB cutoff**; embeds entire passing `baselineReport`. |
| `verify` (`mcp-sequentialthinking`, default JSON) | 13 (10+3) | `0` | **`6,771 B`** | **260** | **`~1,693`** | Prints full `metrics` + 64-hex `candidateOutputHash` for every **PASS**. |
| `verify --no-report --pretty` (`mcp-sequentialthinking`) | 13 (10+3) | `0` | **`261 B`** | **5** | **`~65`** | **25.9x smaller** than default JSON when all pass! |
| `verify` (`mcp-calculator`, visible only) | 17 (17+0) | `0` | **`8,516 B`** | **326** | **`~2,129`** | Exceeds 8 KB tool cutoff on a 100% PASS run. |
| `verify --no-report` (`mcp-calculator`, +4 vault) | 21 (17+4) | `0` | **`10,217 B`** | — | **`~2,554`** | Exceeds 8 KB cutoff on a 100% PASS run. |
| `verify --no-report` (`mcp-calculator`, `--cheat` stub) | 21 (6 pass, 15 fail) | `1` | **`18,040 B`** | — | **`~4,510`** | Duplicates `jsonSubset` diff + `textExact` diff for every failure. |
| `verify` (`mcp-math`, 22 tools) | 32 (30+2) | `0` | **`15,476 B`** | **583** | **`~3,869`** | **Nearly 2x 8 KB cutoff** for a 32/32 PASS run. |
| `compare` (`mcp-sequentialthinking`, `--no-report`) | 13 (10+3) | `0` | **`6,828 B`** | **255** | **`~1,707`** | Same per-PASS verbosity as `verify`. |
| `lock --check` (`mcp-math`) | 32 | `0` | `1,385 B` | 30 | `~346` | Repeats full `manifest` object even when `valid: true`. |

### 2.2 Unwanted Disk Artifact Bloat (`.vibecode/` Generated by Default Without `--no-report`)

| Demo | `contract.json` | `SPEC.md` | `last-report.json` | **`report.html` (auto-written!)** | `trends.ndjson` | `lock.json` | Total `.vibecode/` |
|---|---:|---:|---:|---:|---:|---:|---:|
| `mcp-sequentialthinking` (13 inv) | `24,146 B` | `17,603 B` | `6,616 B` | **`41,422 B`** | `881 B` | — | **`90,668 B`** |
| `mcp-calculator` (17 inv) | `23,821 B` | `15,933 B` | `8,361 B` | **`49,299 B`** | `1,348 B` | — | **`98,762 B`** |
| `mcp-math` (32 inv) | `58,033 B` | `33,012 B` | `15,321 B` | **`73,792 B`** | `2,147 B` | `843 B` | **`183,148 B`** |

- **`report.html` accounts for 40%–50% of all `.vibecode/` disk output** (`41–74 KB` of human HTML generated automatically on every `verify` at `src/cli.ts:1344-1349` and `src/mcp/server.ts:3661-3668`). No coding agent ever reads `report.html`.
- **`contract.json` (`24–58 KB`) and `SPEC.md` (`16–33 KB`)** are inflated because `buildExpectedFromRpc` (`src/ingestors/mcp.ts:532-538`) stores `jsonSchema` + `jsonSubset` + `textExact` **all three simultaneously** for every `tools/call` probe — duplicating the exact same response text string twice in every invariant plus a verbose recursive schema for `{ content: [{ type: "text", text: string }] }`.

### 2.3 MCP Wire Response Double-Encoding Bloat (`src/mcp/server.ts:799-805`)

Every MCP tool calls `textResult(payload)` (`src/mcp/server.ts:799-805`), which emits **both** `content: [{ type: "text", text: JSON.stringify(payload, null, 2) }]` **and** `structuredContent: payload` (even though `tools/list` declares zero `outputSchema` definitions!):

| MCP Tool Call | `content[0].text` | `structuredContent` | Total Wire JSON | Duplication Overhead |
|---|---:|---:|---:|---:|
| `vibecode_status({})` (7 inv) | `2,994 B` | `2,058 B` | **`5,521 B`** (`~1,380` tok) | **1.84x** |
| `vibecode_doctor({})` | `7,488 B` | `5,716 B` | **`14,300 B`** (`~3,575` tok) | **1.91x** |
| `vibecode_verify({ noReport: true })` (7 inv) | — | — | `3,484 B` (`~871` tok) | compact text + struct |
| `vibecode_ingest(...)` (7 inv) | — | — | `944 B` (`~236` tok) | ~1.9x |
| `vibecode_diagnose({ briefOnly: true })` | — | — | `649 B` (`~162` tok) | compact, good shape |

---

## 3. Real Bugs, Flakes & DX Friction (Ranked P0 / P1 / P2)

### [P0-1] Stateful MCP Self-Parity Failure: `ingest` Shares One Process While `verify` Spawns One Process Per Invariant
- **Impact:** Any stateful stdio MCP server (including the flagship 92.6k-star official `@modelcontextprotocol/server-sequential-thinking`) **fails verification against itself (`--source === --target`)** whenever >=2 mutating probes are ingested!
- **Repro command:**
  ```sh
  node demos/mcp-sequentialthinking/reproduce.mjs --repro-stateful-bug
  ```
- **Observed:** `ingest` succeeds (`invariants: 13, holdouts: 3`), then `verify --target "<same upstream>"` exits **`1`** with **`10/13` passed** (and `8/9` in the earlier 3-probe run):
  - `inv-mcp-probe-coerce-and-adjust`: `thoughtHistoryLength` expected `2`, actual `1`.
  - `inv-mcp-probe-branch`: `thoughtHistoryLength` expected `3`, actual `1`.
  - `inv-mcp-probe-revision`: `thoughtHistoryLength` expected `4`, actual `1`, AND `branches[0]` expected `"alt-a"` (leaked from previous probe during ingest), actual missing!
- **Expected:** `--source` MUST achieve 100% self-parity against itself (`13/13`, exit `0`).
- **Root cause:** `src/ingestors/mcp.ts:601` spawns **one** persistent `McpClient` and executes all probes sequentially at `src/ingestors/mcp.ts:863`, accumulating in-memory session state. By contrast, `src/oracles/mcp.ts:471` calls `clientFactory(...)` inside `verifyInvariant()`, spawning a **brand-new** child process per invariant.
- **Concrete Phase 2 Fix:** Either (a) isolate each non-workflow explicit probe into a fresh connection during `ingest` to match `verifyInvariant()` semantics, **and** (b) add a first-class multi-step `mcp_session` / `steps: [...]` invariant (analogous to `http_workflow`) when testing stateful call sequences, plus optional session pooling for stateless servers.

### [P1-1] Python `mcp==1.4.1` FastMCP Holdout Collapse (`holdouts: 0`, Silent 10s Stall, Session Poisoning)
- **Impact:** Ingesting official Python MCP SDK (`mcp==1.4.1`, `FastMCP`) servers stalls for **`10,000 ms`**, kills the shared ingest process mid-flight, silently drops **100% of auto-holdouts (`holdouts: 0`)** including probe `8b` (`unknown_tool`, which passes in **`1 ms`** on a fresh process!), drops any Step-9 explicit `rawProbes`, and emits **`warnings: []`**.
- **Repro command:**
  ```sh
  node demos/mcp-calculator/reproduce.mjs
  # Observe step [3/5]: ingest exit=0 (12108-15264ms): invariants=17, autoHoldouts=0
  ```
- **Observed (verified via direct `connectMcpClient` probe):**
  - Fresh client `8b unknown_tool`: returns `{"content":[{"type":"text","text":"Unknown tool: __vibecode_unknown_tool__"}],"isError":true}` + `ping: { ok: true }` in **`1 ms`**.
  - Sequential `8a -> 8b` on shared client (what `ingest` does):
    - `8a` (`__vibecode_unknown_method_probe__`) throws `MCP request "__vibecode_unknown_method_probe__" timed out after 10000ms` (Python `BaseSession` fails Pydantic discriminated-union validation and aborts its receive loop without replying).
    - `8b` immediately throws `MCP server exited unexpectedly (code unknown) before responding`.
    - `ping` throws `MCP server is not running`.
    - All caught by bare `catch {}` blocks with zero diagnostics!
- **Expected:** `8b` should be emitted as a vault holdout (`holdouts >= 1`), `8a` should use a short negative-probe timeout (e.g. `1500–2000 ms`), and skipped holdouts should emit a `PARSE_WARNING` when a probe times out or crashes the upstream process.
- **Root cause:**
  - `src/ingestors/mcp.ts:942-1094` runs all 4 negative holdouts (`8a`, `8b`, `8c`, `8d`) sequentially on the **same** `client` using bare `catch {}` (`lines 977, 1012, 1051, 1092`).
  - `src/core/mcp-client.ts:52` (`DEFAULT_MCP_TIMEOUT_MS = 10_000`) is used without override at `src/ingestors/mcp.ts:945` and `:1018`.
  - Step 9 `rawProbes` (`src/ingestors/mcp.ts:1097`) runs *after* `8a-8d` on the already-dead client.
- **Concrete Phase 2 Fix:** Run `8b` (safe tool lookup) before `8a`/`8c`/`8d`, pass `{ timeoutMs: Math.min(timeoutMs ?? 2000, 2000) }` to negative probes, respawn the child if a negative probe exits/times out, and log a structured warning whenever `holdouts === 0`.

### [P1-2] `lock` Silently Writes `SHA-256("")` Empty Source Fingerprint When `--source` Points Outside `cwd`
- **Impact:** `vibecode-anything lock --domain mcp --source "node \"<external-path>\""` creates `.vibecode/lock.json` with `fingerprintedFiles: []` and `sourceFingerprint: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"` (`SHA-256("")`). Modifying the upstream MCP server entrypoint is silently reported as `"sourceChanged": false, "valid": true` by `lock --check` — false confidence in source drift detection.
- **Repro command:** Run `vibecode-anything lock --domain mcp --source "node \"<abs-path-outside-cwd>/build/index.js\""` followed by `vibecode-anything lock --check` (reproduced in `verify-math/.vibecode/lock.json`).
- **Observed:** `"fingerprintedFiles": []`, `"sourceFingerprint": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"`, `valid: true`, `sourceChanged: false`.
- **Expected:** Either report `sourceFingerprint: null` / `"sourceDriftTracked": false` with a warning when `fingerprintedFiles.length === 0`, or fingerprint resolved non-vault executable script tokens explicitly.
- **Root cause:** `src/discovery/lock.ts:536` rejects any candidate file outside `rootReal` (`!isPathWithinDir(realPath, rootReal)`), and `computeWorkspaceFingerprint` (`src/discovery/lock.ts:550-585`) still hashes zero bytes into `SHA-256("")` and persists it at `src/discovery/lock.ts:1322-1323` without emitting a warning.
- **Concrete Phase 2 Fix:** When `fingerprint.files.length === 0`, set `sourceFingerprint` to `null` (or emit explicit warning `SOURCE_FINGERPRINT_EMPTY`) instead of hashing empty input as a valid fingerprint.

### [P1-3] No CLI/Config Support for Custom Functional MCP Holdout Probes
- **Impact:** Web domain supports `--holdout-route <path>`, but `--domain mcp` has **zero** way to register hidden positive `tools/call` probes via CLI or `probes.json`. Auto-holdouts only test 4 negative protocol errors (`8a-8d`) — meaning an agent can hardcode every visible `tools/call` output and pass **100%** of `mcp_protocol` invariants simply by returning `-32601` / `-32602` on unknown methods/tools!
- **Observed:** On `mcp-calculator`, `autoHoldouts` was `0`; on `mcp-math`, the 2 auto-holdouts tested only unknown method and unknown tool (zero arithmetic holdouts); on `mcp-sequentialthinking`, all 3 auto-holdouts were negative error checks.
- **Root cause:** `src/ingestors/mcp.ts:157-222` (`parseProbeObject`) does not accept a `holdout: boolean` property or `--holdout-probe` / `--holdout-probes` flag.
- **Concrete Phase 2 Fix:** Support `--holdout-probes <file.json>` (and/or `{ holdout: true }` in probe specs routed exclusively into `~/.vibecode-vault/<key>/holdouts.json`).

### [P1-4] TS SDK v1 & v2 `8d` Malformed-JSON Probe Always Stalls 2,000 ms + SDK v1 `8c` `-32603` Mismatch
- **Impact:** Both official `@modelcontextprotocol/sdk@1.6.0` (v1) and `@modelcontextprotocol/server@2.3.1` (v2) `StdioServerTransport` route JSON parse errors to `onerror` (stderr) and emit **no** JSON-RPC `-32700` response. Every single `ingest --domain mcp` run therefore burns **2,000 ms** waiting for `sendRawFrame` to time out (`2,000 ms` out of `2,762 ms` total ingest time for `sequentialthinking` — **72% wasted wall time!**). Additionally, TS SDK v1 returns **`-32603`** (Internal error) instead of `-32602` for `8c` (`tools/call {}`), silently skipping `inv-mcp-holdout-missing-tool-name`.
- **Root cause:**
  - `src/ingestors/mcp.ts:1057-1063` requires `malformedRes.error.code` in `[-32700, -32600]`, waiting the full `Math.min(defaultTimeoutMs, 2000)` at `src/core/mcp-client.ts:1297`.
  - `src/ingestors/mcp.ts:1022` checks only `code === -32602 || code === -32600` (rejecting TS SDK v1's `-32603` error).
- **Concrete Phase 2 Fix:** Reduce `8d` probe wait to `~300–500 ms` followed immediately by `ping()` (recording a survival holdout even when a server silently drops malformed frames, which conforms to official SDK behavior!), and record the observed error code on `8c` (or accept `[-32602, -32600, -32603]`).

### [P1-5] Per-Invariant Process Respawn Makes `verify` ~15–20x Slower Than Necessary
- **Impact:** Verifying 32 sub-millisecond Node math tool calls (`mcp-math`) took **`14,096–16,487 ms`** even with `--concurrency 4` (and `lock` with serial baseline verify took **`20,522 ms`**) because Node (`~250 ms` startup + `~300 ms` Windows process-tree teardown) was spawned and killed **32 separate times**. Actual RPC latency across all 32 calls totaled `<100 ms` (`~1–5 ms` each).
- **Root cause:** `src/oracles/mcp.ts:471-479` & `995-997` spawns and tears down a fresh stdio subprocess for every single invariant.
- **Concrete Phase 2 Fix:** Add connection reuse/pooling for read-only/stateless MCP checks (restarting only after `raw` frames or `mustSurviveAfter` crash tests, or when `--isolate` is requested).

### [P1-6] `compareMcpInputSchema` & `listTools` Silently Drop Key JSON Schema / MCP 2025-06-18 Constraints
- **Impact:** In `exact` mode, a candidate MCP server can drop `minimum: 1`, `maximum`, `minItems: 1`, `maxItems`, `minLength`, `pattern`, `additionalProperties: false`, `title`, `description`, `annotations`, AND `outputSchema` from `tools/list` and STILL pass `inv-mcp-tools-list` with `100%` parity!
- **Root cause:**
  - `src/core/mcp-client.ts:1097-1102` discards `rawTool.title` and `rawTool.outputSchema` when parsing `tools/list`.
  - `src/oracles/mcp.ts:210-323` (`compareMcpInputSchema`) checks only `type`, `const`, `enum`, `required`, `properties`, `items`, `anyOf`/`oneOf`/`allOf` — ignoring numeric/string/array constraints and `additionalProperties`.
- **Concrete Phase 2 Fix:** Preserve `title` and `outputSchema` in `listTools()`, and compare `minimum`, `maximum`, `minItems`, `maxItems`, `minLength`, `maxLength`, `pattern`, and `additionalProperties` in `exact` mode.

### [P2-1] `vibecode-anything mcp` Schema-vs-Runtime Inconsistency on `revealHoldouts` & Missing Annotations
- **Observed:** `vibecode_verify` declares `additionalProperties: false` (`src/mcp/server.ts:352`), yet calling `vibecode_verify({ target, revealHoldouts: true, noReport: true })` succeeds without error (silently forcing `revealHoldouts: false` at `src/mcp/server.ts:3589`). By contrast, `vibecode_compare` (`src/mcp/server.ts:3687-3692`) explicitly throws `CONFIG_INVALID: revealHoldouts is CLI-only`. Good news: holdout params were **not** leaked (`holdoutLeaked: false`), though failed holdout results still expose descriptive IDs (`inv-mcp-holdout-unknown-method`) and hints (`"MCP server failed unknown method handling"`) via `src/core/parity.ts:14-24`.
- Also, **0/11** tools in `vibecode-anything mcp` set MCP `annotations` (`readOnlyHint`, `destructiveHint`), `title`, or `outputSchema` — ironically preventing `vibecode-anything`'s own MCP ingestor (`src/ingestors/mcp.ts:900`) from auto-probing read-only tools like `vibecode_status` or `vibecode_doctor`!
- **Concrete Phase 2 Fix:** Validate unknown keys uniformly against tool schemas (explicitly reject `revealHoldouts` in `toolVerify` like `toolCompare`), redact holdout IDs to opaque labels (`holdout-1`, `holdout-2`) when `revealHoldouts` is false, and add `annotations` (`readOnlyHint: true` on `status`/`doctor`/`diagnose`).

### [P2-2] Unconditional Double-Encoding in `vibecode-anything mcp` + Bloated `tools/list` (`18.7 KB`)
- **Root cause:** `src/mcp/server.ts:799-805` emits pretty-printed JSON inside `content[0].text` **and** repeats the entire object in `structuredContent` (~1.84x–1.91x bloat; `vibecode_doctor` is `14,300 B`). Meanwhile `tools/list` is **`18,744 B` (~4,686 tokens)** across 11 tools / 119 properties, and `src/mcp/server.ts` is **5,422 lines (`219.8 KB`)**.
- **Concrete Phase 2 Fix:** Slim MCP server to 3–4 core tools (`ingest`, `verify`, `compare`, `status` — `<4 KB` total `tools/list`), emit compact single-line JSON (or omit `structuredContent` unless `outputSchema` is opted in), and keep default `verify` output summary-first (only include failing/warned invariants, matching `--pretty` ergonomics in compact JSON).

### [P2-3] Windows `cmd.exe`-Incompatible Single-Quoted `repro` Commands
- **Observed:** On failure, `verify` emitted:
  ```text
  "repro": "vibecode-anything verify --target 'node \"C:\\Users\\...\\index.js\"' --invariant inv-mcp-probe-thought-2-branch"
  ```
  Single quotes are NOT quote delimiters in Windows `cmd.exe`.
- **Root cause:** `src/cli.ts:666-671` (`quoteArg`) and duplicated inline `quote` at `src/mcp/server.ts:3602` emit POSIX `'...'` whenever a value contains `"` regardless of `process.platform`.
- **Concrete Phase 2 Fix:** On `win32`, escape embedded quotes inside double quotes (or prefer `--config` hint) and share one quoting helper between CLI and MCP server.

### [P2-4] Hardcoded `"0.5.0"` Client Version & Default `report.html` Generation
- **Minor bugs / DX friction:**
  - `src/core/mcp-client.ts:404` hardcodes `{ name: "vibecode-anything", version: "0.5.0" }` instead of importing `VERSION` from `./version.js`.
  - `src/cli.ts:1344-1349` and `src/mcp/server.ts:3661-3668` write `41–74 KB` of `.vibecode/report.html` on **every** `verify` by default unless `--no-report` / `noReport: true` is passed — flip the default to **opt-in** (`--html` / `--report`) for Phase 2!
  - `src/ingestors/mcp.ts:532-538` couples invalid-argument `tools/call` probes to exact upstream SDK validation wording (`textExact` + `jsonSubset` on Zod v3/v4 & Pydantic error strings), making cross-language rewrites unnecessarily brittle on error text formatting unless custom `expected` (`expectToolIsError: true` only) is supported via a flag like `--loose-errors` or `mode: "functional"`.
  - `vibecode-anything record --domain mcp` exits `2` (`Missing --upstream <url> for record.`) because `record` is HTTP-only; either document scope clearly or add a stdio JSON-RPC tee proxy if stdio recording is desired.
  - `src/discovery/lock.ts:1324` saves literal placeholder `"verifyCommand": "vibecode-anything verify --target \"<target>\""` instead of a runnable command.

---

## 4. Concrete Phase 2 Slimdown Recommendations (Prioritized)

1. **Cut CLI from 32 -> ~6 core commands:** Keep `ingest`, `verify`, `compare`, `lock` (optional), `status`, `mcp`. Remove the 12 `export-*` code generators, `mock`, `merge`, `watch`, `report.html` auto-generation (make HTML opt-in), and non-core bloat.
2. **Fix MCP correctness first (P0/P1):**
   - Align `ingest` and `verify` session isolation (P0-1) + add `mcp_session` multi-step probes for stateful servers.
   - Run `8b` before `8a`, lower negative-probe timeouts to `<=2s` (`<=500ms` for `8d`), respawn on crash, and warn on `holdouts === 0` (P1-1, P1-4).
   - Add `--holdout-probes <file.json>` for real hidden functional `tools/call` holdouts (P1-3).
   - Pool MCP child processes for stateless invariants (5–15x speedup, P1-5).
   - Compare full JSON Schema bounds (`minimum`, `minItems`, `additionalProperties`) + `title` / `outputSchema` (P1-6).
   - Fix `lock` `SHA-256("")` empty `sourceFingerprint` (P1-2).
3. **Slash agent token cost by >80%:**
   - Default `verify` JSON output to **failures-only + counts + antiCheat** (`~350 B` on pass instead of `15.5 KB`!).
   - Stop writing `report.html` unless requested (saves `41–74 KB`/run).
   - Deduplicate `textExact` vs `jsonSubset` in `contract.json` (`buildExpectedFromRpc`).
   - Stop double-encoding `content[0].text` + `structuredContent` in `src/mcp/server.ts:799-805`, and slim `vibecode-anything mcp` from `11` tools / `18.7 KB` / `5,422` LOC down to `4` core tools / `<4 KB` with proper `annotations`.
