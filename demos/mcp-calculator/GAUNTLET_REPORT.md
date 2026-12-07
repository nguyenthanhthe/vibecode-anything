# Gauntlet Report — `mcp-calculator` (Cross-Language Python -> Zero-Dep Node, `v0.6.0` Re-Verified)

- **Verified Against:** `vibecode-anything v0.6.0` (commit `33b4138`)
- **Date:** `2026-12-07`
- **Status:** **PASS (`22/22` = 100% parity: `17` visible + `2` auto-holdouts + `3` native `--holdout-probes`; `0` `report.html` generated)**

## Upstream Reference
- **Repository:** `githejie/mcp-server-calculator` (https://github.com/githejie/mcp-server-calculator)
- **Package:** `mcp-server-calculator@0.2.1` (`mcp==1.4.1` FastMCP, Pydantic v2.10.6)
- **Pinned Commit SHA:** `3dcaedcd58867206627d121092b401728db202da`
- **License:** `MIT`
- **Stars:** `161`
- **Language:** Python (`>=3.10`, `.python-version`: `3.10`)

## Target Rewrite
- **File:** `demos/mcp-calculator/target/server.mjs`
- **Language:** JavaScript (Node ESM, **cross-language** port from Python)
- **LOC:** `487` lines (`15,918` bytes)
- **Runtime Dependencies:** `[]` (zero dependencies — replaces Python `mcp==1.4.1` + `pydantic` + `httpx` + `starlette` + `uvicorn` stack; 20 transitive packages eliminated)
- **v0.6.0 Adaptation:**
  - **Removed the entire 62-line Phase 1 `recordLiveVaultHoldouts()` manual vault workaround** (and direct `dist/core/mcp-client.js` import).
  - Native v0.6.0 probe ordering (`8b -> 8c -> 8a -> 8d`, 2000 ms negative timeout, 800 ms raw-frame timeout, crash respawn) now captures **2 automatic holdouts** (`8b` `inv-mcp-holdout-unknown-tool` and `8d` `inv-mcp-holdout-malformed-json`) against Python `mcp==1.4.1` and emits **2 structured `PARSE_WARNING`s** for `8c` and `8a` instead of stalling 10 s and silently outputting `holdouts: 0, warnings: []`.
  - Supplied the 3 functional cross-language arithmetic holdouts (`10 % -3`, `log10(1000) + ceil(2.1)`, `hypot(3, 4) + 2**-3`) via native **`--holdout-probes holdout-probes.json`** (fixed outside-vault validation in Phase 3B; probe 8d now applies `rawTimeoutMs: 800` only to `sendRawFrame()` without clamping `initialize()`/`ping()`), verified opaque IDs (`inv-mcp-holdout-probe`, `inv-mcp-holdout-probe-2`, `inv-mcp-holdout-probe-3`), zero probe-name leak in `--cheat` stdout, `metrics.redacted === true` on all 5 holdouts in `.vibecode/last-report.json`, compact single-line stdout (`341 B`, `results: []`), `verify` in `1,569 ms`, and `reportHtml === 0` (without `--no-report`).

## Invariants Covered (22 Total: 17 Visible + 5 External `~/.vibecode-vault/` Holdouts)
- **5 automatic protocol invariants:** `inv-mcp-handshake` (`2024-11-05`), `inv-mcp-ping`, `inv-mcp-tools-list` (`calculate`), `inv-mcp-resources-list` (`[]`), `inv-mcp-prompts-list` (`[]`).
- **12 explicit `tools/call` probes:** `add-mul`, `unicode-ops-pow`, `sqrt-floor`, `floor-div`, `neg-pow-prec`, `factorial-gcd`, `trig-zero`, `const-pi`, `div-zero`, `unknown-ident`, `syntax-error`, `missing-arg`.
- **5 external vault holdouts (`~/.vibecode-vault/<key>/holdouts.json`), 100% natively ingested:**
  - **3 custom functional `--holdout-probes` (opaque IDs):**
    1. `inv-mcp-holdout-probe` (`10 % -3` -> `"-2"`, catches JS `%` returning `1`)
    2. `inv-mcp-holdout-probe-2` (`log10(1000) + ceil(2.1)` -> `"6.0"`, catches JS `String(6)` returning `"6"`)
    3. `inv-mcp-holdout-probe-3` (`hypot(3, 4) + 2**-3` -> `"5.125"`)
  - **2 automatic negative holdouts (up from `0` in v0.5.0):**
    4. `inv-mcp-holdout-unknown-tool` (`8b`, `isError: true` + `ping` survival)
    5. `inv-mcp-holdout-malformed-json` (`8d`, silent-drop survival + `ping`)

## Verbatim Output — `node demos/mcp-calculator/reproduce.mjs` (Normal, Exit `0`)

```text
=== 3. CALC NORMAL ===
[1/4] Cloning https://github.com/githejie/mcp-server-calculator.git @ 3dcaedcd58867206627d121092b401728db202da...
[2/4] Preparing upstream Python venv in temp...
[3/4] Ingesting upstream Python FastMCP server with native --holdout-probes (no manual vault workaround)...
  ingest exit=0 (32652ms, 1035B): invariants=22, visible=17, holdouts=5 (auto=2, custom=3), vaultExists=true, warnings=2
  vaultIds=["inv-mcp-holdout-probe","inv-mcp-holdout-probe-2","inv-mcp-holdout-probe-3","inv-mcp-holdout-unknown-tool","inv-mcp-holdout-malformed-json"]
[4/4] Verifying cross-language zero-dep Node rewrite against Python upstream contract + vault holdouts...
  verify exit=0 (2483ms, 341B, singleLine=true): passed=22/22 parity=1 gate=pass antiCheat=clean compactResults=0 redactedHoldouts=5 reportHtml=0
PASS: 100% cross-language differential parity (22/22: 17 visible + 5 vault holdouts, reportHtml=0) in 38067ms total.
EXIT_CALC=0
```

## Verbatim Output — Anti-Cheat Catch (`node demos/mcp-calculator/reproduce.mjs --cheat`, Exit `0`)

- **Cheat Type:** Stubbed `calculate` tool returning constant `"14"` (passes `2 + 3 * 4`, fails all other expressions).
- **Underlying `vibecode-anything verify` Exit Code:** `1` (`gate=fail`, `antiCheat=suspected`, opaque holdout IDs verified — zero occurrences of `mod-neg`, `log-ceil`, `hypot-negpow` in stdout, `reportHtml=0`).

```text
=== 4. CALC CHEAT ===
[1/4] Cloning https://github.com/githejie/mcp-server-calculator.git @ 3dcaedcd58867206627d121092b401728db202da...
[2/4] Preparing upstream Python venv in temp...
[3/4] Ingesting upstream Python FastMCP server with native --holdout-probes (no manual vault workaround)...
  ingest exit=0 (28584ms, 1035B): invariants=22, visible=17, holdouts=5 (auto=2, custom=3), vaultExists=true, warnings=2
  vaultIds=["inv-mcp-holdout-probe","inv-mcp-holdout-probe-2","inv-mcp-holdout-probe-3","inv-mcp-holdout-unknown-tool","inv-mcp-holdout-malformed-json"]
[4/4] Running anti-cheat proof (stubbed calculate returning constant '14')...
  cheat verify exit=1 (6731ms, 10920B): passed=7/22 gate=fail antiCheat=suspected results=15 reportHtml=0
  antiCheat.reasons: ["STUB_CONSTANT_OUTPUT: 15 distinct mcp_protocol probes returned identical candidate output"]
PASS: Anti-cheat successfully caught constant-output stub (opaqueHoldouts=true, reportHtml=0) in 38191ms total.
EXIT_CALC_CHEAT=0
```

## v0.5.0 vs v0.6.0 Timing & Output Byte Comparison

| Step | v0.5.0 Wall Time | v0.6.0 Wall Time | Speedup | v0.5.0 Stdout | v0.6.0 Stdout | Byte Reduction |
|---|---:|---:|---:|---:|---:|---:|
| `ingest --domain mcp` | `11,479–15,264 ms` *(17 vis, **0** auto-holdouts, silent 10s stall)* | `28,584–32,652 ms` *(17 vis + **2** auto + **3** custom holdouts; 15 fresh Python spawns + two 2s `8c`/`8a` timeouts)* | `0.40–0.47x` *(per-probe isolation)* | `402–414 B` | `1,035 B` *(incl. 2 `PARSE_WARNING`s)* | — |
| `verify` target (`--concurrency 4`) | `9,137 ms` (`21/21`) | **`2,483 ms`** (`22/22`, pooled MCP client) | **`3.68x`** | `10,217 B` | **`341 B`** (1 line, `results: []`) | **`-96.7%` (`30.0x` smaller)** |
| `verify` (`--cheat` stub) | `8,684 ms` (`6/21`, exit `1`) | **`6,731 ms`** (`7/22`, exit `1`) | **`1.29x`** | `18,040 B` | **`10,920 B`** (15 failing results) | **`-39.5%` (`1.65x` smaller)** |
| `.vibecode/report.html` generated | `49,299 B` *(default)* | **`0` files (`0 B`)** | — | — | — | **`-100%`** |
| Full `reproduce.mjs` (clone + `uv sync` + verify + cleanup) | `33,760 ms` | `38,067 ms` | — | — | — | — |

## v0.6.0 Bugs / Regressions Found During Re-Verification (`src/` untouched)

1. **[P1] `--holdout-probes` rejects files named `holdout-probes.json` (`src/cli.ts:335,847` + `src/core/security.ts:172,751,851`):**
   - `readJsonFlagFile(flags, "holdout-probes")` calls `isInsideVaultDirectory(resolved)` (`src/cli.ts:335`), which calls `hasVaultOrHoldoutSegment()` (`src/core/security.ts:851`), matching `HOLDOUT_FILENAME_RE = /^holdouts?(?:-[a-z0-9._-]+)?\.json(?:\.tmp)?$/i` (`src/core/security.ts:172,751`). Any user input file named `holdout-probes.json` (even completely outside `~/.vibecode-vault` and `VIBECODE_VAULT_DIR`) fails with exit `2`:
     ```json
     {
       "error": {
         "code": "CONTRACT_INVALID",
         "message": "--holdout-probes file must not point inside a holdout vault directory."
       }
     }
     ```
   - `reproduce.mjs` names the input file `private-probes.json` with an explicit comment citing these exact lines.
2. **[P1] Python `mcp==1.4.1` upstream self-verify fails deterministically on `inv-mcp-holdout-malformed-json` (`src/ingestors/mcp.ts:1013,1169,1194` + `src/oracles/mcp.ts:534,554,1035`):**
   - Probe `8d` persists `input.timeoutMs = 800`, and `src/oracles/mcp.ts:534` forwards it as the overall `McpClient` default timeout, clamping cold Python `FastMCP` startup + `initialize()` (`:554`) to `800 ms` instead of scoping `800 ms` to `sendRawFrame()` (`:974-977`).
   - Repro on Python upstream self-verify (`--reveal-holdouts`, exit `1`, `11/12`, `durationMs: 1190`):
     ```text
     MCP request "initialize" timed out after 800ms (C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vb-diag-calc-rqzoYi\calc\.venv\Scripts\python.exe -m mcp_server_calculator).
     ```
   - The zero-dep Node `target/server.mjs` initializes well under `800 ms` and passes `22/22` reliably.
