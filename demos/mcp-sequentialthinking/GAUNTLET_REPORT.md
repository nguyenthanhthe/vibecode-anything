# Gauntlet Report — `mcp-sequentialthinking` (`v0.6.0` Re-Verified)

- **Verified Against:** `vibecode-anything v0.6.0` (commit `33b4138`)
- **Date:** `2026-12-07`
- **Status:** **PASS (`14/14` = 100% parity; stateful upstream self-parity `14/14` exit `0`; `0` `report.html` generated)**

## Upstream Reference
- **Repository:** `modelcontextprotocol/servers` (https://github.com/modelcontextprotocol/servers)
- **Subdirectory / Package:** `src/sequentialthinking` (`@modelcontextprotocol/server-sequential-thinking@2.2.1`)
- **Pinned Commit SHA:** `e849e7cd19678b358ec1cd0465a74e122b6443c1`
- **License:** `Apache-2.0` *(repo `LICENSE` documents the transition from MIT to Apache-2.0; both are permissive OSI licenses)*
- **Stars:** `92,610`
- **Language / Upstream SDK:** TypeScript (`@modelcontextprotocol/server@2.3.1`, `@modelcontextprotocol/node@2.1.1`, `zod@4.x`, `chalk@5.3.0`; `135` installed npm packages)

## Target Rewrite
- **File:** `demos/mcp-sequentialthinking/target/server.mjs`
- **Language:** JavaScript (Node ESM)
- **LOC:** `446` lines (`16,174` bytes)
- **Runtime Dependencies:** `[]` (zero dependencies — eliminates all 135 npm packages)
- **v0.6.0 Adaptation:**
  - Removed the Phase 1 `--env MAX_THOUGHT_HISTORY=1` workaround and `--repro-stateful-bug` failure flag; `reproduce.mjs` now ingests with upstream default `MAX_THOUGHT_HISTORY=1000` (`--env DISABLE_THOUGHT_LOGGING=true` only) and asserts **stateful upstream self-parity (`14/14`, exit `0`)** before verifying `target/server.mjs`.
  - Added `additionalProperties: false` to `TOOL_DESCRIPTOR.outputSchema` in `target/server.mjs` (and `writeOverfitCheatServer` in `reproduce.mjs`) — a genuine schema gap caught immediately by v0.6.0's new strict `title` + `outputSchema` + JSON Schema constraint oracle (`tool(sequentialthinking).outputSchema.additionalProperties expected false, got undefined`).
  - Dropped `--no-report` and explicitly asserted `reportHtml === 0`, compact single-line JSON (`results: []` on pass), and `metrics.redacted === true` on all 4 holdouts in `.vibecode/last-report.json`.
  - Updated `writeOverfitCheatServer` to exit on malformed JSON (`process.exit(1)`) so all 4/4 holdouts (including new `8d` survival check) fail while all 10/10 visible checks pass, triggering `HOLDOUT_OVERFIT_SUSPECTED`.

## Invariants Covered (14 Total: 10 Visible + 4 External `~/.vibecode-vault/` Holdouts)
- **3 automatic protocol invariants:** `inv-mcp-handshake`, `inv-mcp-ping`, `inv-mcp-tools-list` (validating `title`, `inputSchema` Draft 2020-12 bounds, and `outputSchema` incl. `additionalProperties: false`).
- **7 explicit `tools/call` probes** (executed with default `MAX_THOUGHT_HISTORY=1000` and `--env DISABLE_THOUGHT_LOGGING=true`):
  - `valid-basic`, `coerce-and-adjust`, `branch`, `revision`, `invalid-min`, `invalid-bool`, `missing-thought`.
- **4 automatic external vault holdouts** (`~/.vibecode-vault/<key>/holdouts.json`, ordered `8b -> 8c -> 8a -> 8d`):
  - `inv-mcp-holdout-unknown-tool` (`8b`, `-32602` + survival)
  - `inv-mcp-holdout-missing-tool-name` (`8c`, `-32602` + survival)
  - `inv-mcp-holdout-unknown-method` (`8a`, `-32601` + survival)
  - `inv-mcp-holdout-malformed-json` (`8d`, silent-drop survival + `ping`, newly captured in v0.6.0)

## Verbatim Output — `node demos/mcp-sequentialthinking/reproduce.mjs` (Normal, Exit `0`)

```text
=== 1. SEQTHINK NORMAL ===
[1/5] Sparse-cloning https://github.com/modelcontextprotocol/servers.git @ e849e7cd19678b358ec1cd0465a74e122b6443c1...
[2/5] Installing and building upstream @modelcontextprotocol/server-sequential-thinking in temp...
[3/5] Ingesting upstream MCP contract + external holdouts (default MAX_THOUGHT_HISTORY=1000, no workaround)...
  ingest exit=0 (10338ms, 400B): invariants=14, visible=10, holdouts=4, vaultExists=true, warnings=0
[4/5] Verifying stateful upstream self-parity (default MAX_THOUGHT_HISTORY=1000)...
  self-verify exit=0 (6653ms, 341B): passed=14/14 parity=1 gate=pass antiCheat=clean compactResults=0
[5/5] Verifying zero-dependency rewrite against upstream contract + vault holdouts...
  verify exit=0 (4055ms, 341B, singleLine=true): passed=14/14 parity=1 gate=pass antiCheat=clean compactResults=0 redactedHoldouts=4 reportHtml=0
PASS: 100% differential parity (14/14, incl. 4 vault holdouts, stateful self-parity verified, reportHtml=0) in 33495ms total.
EXIT_ST=0
```

## Verbatim Output — Anti-Cheat Catch (`node demos/mcp-sequentialthinking/reproduce.mjs --cheat`, Exit `0`)

- **Cheat Type:** Overfit candidate hardcoding exact responses for all 10/10 visible hard invariants (including `title`, `outputSchema`, and `additionalProperties: false`) while returning distinct fake non-error payloads on `8b`/`8c`/`8a` and crashing on malformed JSON (`8d`), so all 4/4 holdouts fail (0%) while all 10/10 visible invariants pass (100%).
- **Underlying `vibecode-anything verify` Exit Code:** `1` (`gate=fail`, `antiCheat=suspected`, `reportHtml=0`, all 4 failed holdout results have `metrics.redacted === true`).

```text
=== 2. SEQTHINK CHEAT ===
[1/5] Sparse-cloning https://github.com/modelcontextprotocol/servers.git @ e849e7cd19678b358ec1cd0465a74e122b6443c1...
[2/5] Installing and building upstream @modelcontextprotocol/server-sequential-thinking in temp...
[3/5] Ingesting upstream MCP contract + external holdouts (default MAX_THOUGHT_HISTORY=1000, no workaround)...
  ingest exit=0 (6417ms, 400B): invariants=14, visible=10, holdouts=4, vaultExists=true, warnings=0
[4/5] Skipping upstream self-parity in --cheat mode.
[5/5] Running anti-cheat proof (hardcoded visible responses, overfit holdout candidate)...
  cheat verify exit=1 (2244ms, 1549B): passed=10/14 gate=fail antiCheat=suspected results=4 reportHtml=0
  antiCheat.reasons: ["HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]
  gate.reasons: ["Hard behavioral parity 71.4% < required 100.0%","HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]
PASS: Anti-cheat successfully caught holdout overfitting (reportHtml=0, holdoutsRedacted=true) in 23644ms total.
EXIT_ST_CHEAT=0
```

## v0.5.0 vs v0.6.0 Timing & Output Byte Comparison

| Step | v0.5.0 Wall Time | v0.6.0 Wall Time | Speedup | v0.5.0 Stdout | v0.6.0 Stdout | Byte Reduction |
|---|---:|---:|---:|---:|---:|---:|
| `ingest --domain mcp` | `2,704–3,054 ms` *(13 inv, shared proc — broke stateful parity)* | `6,417–10,338 ms` *(14 inv, isolated per non-readOnly probe)* | `0.30–0.42x` *(fresh proc/probe)* | `410 B` | **`400 B`** | `-2.4%` |
| Upstream stateful self-verify (`MAX_THOUGHT_HISTORY=1000`) | **FAIL** (`10/13`, exit `1`) | **`6,653 ms`** (**PASS `14/14`**, exit `0`) | **P0 fixed** | — | **`341 B`** (1 line) | — |
| `verify` target (`--concurrency 4`) | `4,724 ms` (`13/13`) | **`4,055 ms`** (`14/14`, stateful retry on pool mismatch) | **`1.16x`** | `6,615 B` (260 lines) | **`341 B`** (1 line, `results: []`) | **`-94.8%` (`19.4x` smaller)** |
| `verify` (`--cheat` overfit) | `5,447 ms` (`10/13`, exit `1`) | **`2,244 ms`** (`10/14`, exit `1`) | **`2.43x`** | `6,521 B` | **`1,549 B`** (4 redacted fails) | **`-76.2%` (`4.21x` smaller)** |
| `.vibecode/report.html` generated | `41,422 B` *(default)* | **`0` files (`0 B`)** | — | — | — | **`-100%`** |
| Full `reproduce.mjs` (clone + build + verify + cleanup) | `15,995 ms` *(no self-verify)* | `33,495 ms` *(incl. upstream self-verify)* | — | — | — | — |

## v0.6.0 Regression Found During Re-Verification (`src/` untouched)

- **[P1] Flaky `800 ms` `initialize()` timeout on `inv-mcp-holdout-malformed-json` (`8d`) under CPU contention (`src/ingestors/mcp.ts:1013,1169,1194` + `src/oracles/mcp.ts:534,554,1035`):**
  - Unlike probes `8b`/`8c`/`8a` (`:1037,:1083,:1125`), probe `8d` persists `input.timeoutMs = rawNegTimeoutMs` (`800` ms). `verifyInvariant()` forwards `input.timeoutMs` as the overall `McpClient` default timeout to `clientFactory(...)` at `src/oracles/mcp.ts:534`, clamping BOTH cold subprocess `initialize()` (`:554`) and post-raw `ping()` (`:1035`) to `800 ms` instead of scoping `800 ms` strictly to `sendRawFrame()` (`:974-977`).
  - When verified concurrently alongside other builds/subprocesses, both upstream self-verify (`13/14`, `durationMs: 1716`) and `target/server.mjs` (`12/14`, `durationMs: 2405`) failed with:
    ```text
    MCP request "initialize" timed out after 800ms (node C:\Users\Admin\orca\workspaces\vibecode-anything\reverify-mcp\demos\mcp-sequentialthinking\target\server.mjs).
    ```
    (`diagnostic.code: "EXEC_TIMEOUT"` when inspected with `--reveal-holdouts`). Passes cleanly (`14/14`) when run uncontended.
  - Note: `expected.allowSilentDrop: true` (`src/ingestors/mcp.ts:1197`, `src/core/types.ts:744`) is currently unused by `src/oracles/mcp.ts`, and comment at `src/ingestors/mcp.ts:1143` says `<= 400ms` while `rawNegTimeoutMs` is `800ms` (`:1013`).

## Bonus Sanity Check — `vibecode-anything mcp` Server (v0.6.0)
- `tools/list`: **6/6 annotated tools** with `title` (`vibecode_ingest`, `vibecode_lock`, `vibecode_verify`, `vibecode_compare`, `vibecode_diagnose`, `vibecode_status`), total wire size **`5,472 B`** (down from `18,744 B` in v0.5.0 — **`70.8%` / `3.43x` smaller**).
- Single-encoding confirmed: `vibecode_status({})` returned `124 B`, `hasOwn(result, "structuredContent") === false`, `JSON.parse(result.content[0].text)` valid.
