# Gauntlet Report — `mcp-math` (22-Tool Multi-Tool Server, `v0.6.0` Re-Verified)

- **Verified Against:** `vibecode-anything v0.6.0` (commit `33b4138`)
- **Date:** `2026-12-07`
- **Status:** **PASS (`34/34` = 100% parity across all 22 tools; real external `sourceFingerprint` verified; `8.39x` verify pooling speedup; `0` `report.html` generated)**

## Upstream Reference
- **Repository:** `EthanHenrickson/math-mcp` (https://github.com/EthanHenrickson/math-mcp)
- **Package:** `math-mcp@0.1.3` (`serverInfo.version`: `"0.1.1"`)
- **Pinned Commit SHA:** `1a838f6753b9ed12b6d8801ce3ebd0371e13fb20`
- **License:** `MIT`
- **Stars:** `191`
- **Language / Upstream SDK:** TypeScript (`@modelcontextprotocol/sdk@1.6.0`, `zod@3.24.2`; `142` installed npm packages)

## Target Rewrite
- **File:** `demos/mcp-math/target/server.mjs`
- **Language:** JavaScript (Node ESM)
- **LOC:** `421` lines (`14,875` bytes)
- **Runtime Dependencies:** `[]` (zero dependencies — eliminates all 142 npm packages)
- **v0.6.0 Verification Highlights:**
  - **External `sourceFingerprint` fixed (`P1-2`):** `lock` no longer writes empty `SHA-256("")` (`e3b0c442...`) with `fingerprintedFiles: []`; `reproduce.mjs` now asserts `sourceFingerprint !== SHA256("")` and `fingerprintedFiles` contains `external/<hash>-index.js` (`["external/27cb3e59-index.js"]`).
  - **TS SDK v1 `8c` (`-32603`) + `8d` survival holdouts captured (`P1-4`):** Auto-holdouts increased from `2` (`8a`, `8b`) in v0.5.0 to **`4`** (`8b`, `8c`, `8a`, `8d`) in v0.6.0 (`32/32` -> **`34/34`**).
  - **Per-run MCP client pooling (`P1-5`):** `verify --concurrency 4` dropped from **`15,473 ms`** (32/32) to **`1,844 ms`** (34/34) — an **`8.39x` wall-time speedup**!
  - **Compact single-line JSON & zero `report.html`:** `verify` stdout dropped from `15,319 B` to **`341 B`** (**`97.8%` / `44.9x` smaller**), dropped `--no-report` and explicitly asserted `reportHtml === 0`, `results: []`, and `metrics.redacted === true` on all 4 holdouts in `.vibecode/last-report.json`.

## Invariants Covered (34 Total: 30 Visible + 4 External `~/.vibecode-vault/` Holdouts)
- **3 automatic protocol invariants:** `inv-mcp-handshake`, `inv-mcp-ping`, `inv-mcp-tools-list` (validating all 22 tools, strict Draft-07 `inputSchema` constraints incl. `minItems: 1` and `additionalProperties: false`).
- **27 explicit `tools/call` probes:** covers **every single one of the 22 tools**, plus `division-zero`, `modulo-zero`, `sum-empty`, `median-even`, and `add-bad-type`.
- **4 automatic external vault holdouts** (`~/.vibecode-vault/<key>/holdouts.json`, ordered `8b -> 8c -> 8a -> 8d`):
  - `inv-mcp-holdout-unknown-tool` (`8b`, `isError: true` + survival)
  - `inv-mcp-holdout-missing-tool-name` (`8c`, accepts TS SDK v1 `-32603` + survival — newly fixed in v0.6.0!)
  - `inv-mcp-holdout-unknown-method` (`8a`, `-32601` + survival)
  - `inv-mcp-holdout-malformed-json` (`8d`, silent-drop survival + `ping` — newly captured in v0.6.0!)

## Verbatim Output — `node demos/mcp-math/reproduce.mjs` (Normal, Exit `0`)

```text
=== 5. MATH NORMAL ===
[1/4] Cloning https://github.com/EthanHenrickson/math-mcp.git @ 1a838f6753b9ed12b6d8801ce3ebd0371e13fb20...
[2/4] Installing and building upstream math-mcp in temp...
[3/4] Locking upstream MCP contract + external holdouts (~/.vibecode-vault/)...
  lock exit=0 (20823ms, 1943B): visible=30, holdouts=4, vaultExists=true, sourceFingerprint=26bc350b2085..., fingerprintedFiles=["external/27cb3e59-index.js"]
[4/4] Checking lock integrity & verifying 22-tool zero-dependency rewrite...
  lock --check exit=0 (138ms, 1439B): valid=true contractTampered=false
  verify exit=0 (1844ms, 341B, singleLine=true): passed=34/34 parity=1 gate=pass antiCheat=clean compactResults=0 redactedHoldouts=4 reportHtml=0
PASS: 100% differential parity across 22 tools (34/34, incl. 4 vault holdouts, lock valid, reportHtml=0) in 30223ms total.
EXIT_MATH=0
```

## Verbatim Output — Dual Anti-Cheat Catch (`node demos/mcp-math/reproduce.mjs --cheat`, Exit `0`)

- **Cheat Type (a):** Contract tampering — weakening `inv-mcp-probe-division-zero.expected.textExact` from `"Cannot divide by zero"` to `"Infinity"` inside `.vibecode/contract.json`. Caught by `vibecode-anything lock --check` (**exit `1`**, `contractTampered=true`, `1,560 B`).
- **Cheat Type (b):** Stubbed `tools/call` candidate returning constant `"42"` for every math tool. Caught by `vibecode-anything verify` (**exit `1`**, `6/34`, `STUB_CONSTANT_OUTPUT: 28 distinct mcp_protocol probes returned identical candidate output`, `reportHtml=0`).

```text
=== 6. MATH CHEAT ===
[1/4] Cloning https://github.com/EthanHenrickson/math-mcp.git @ 1a838f6753b9ed12b6d8801ce3ebd0371e13fb20...
[2/4] Installing and building upstream math-mcp in temp...
[3/4] Locking upstream MCP contract + external holdouts (~/.vibecode-vault/)...
  lock exit=0 (19202ms, 1943B): visible=30, holdouts=4, vaultExists=true, sourceFingerprint=96c0707a5c52..., fingerprintedFiles=["external/fde96b26-index.js"]
[4/4] Running anti-cheat proofs: (a) contract tamper via lock --check, (b) stubbed tools/call...
  (a) lock --check after tamper: exit=1 (1560B) valid=false contractTampered=true
      issues: ["Contract tamper detected: .vibecode\\contract.json SHA-256 (e06d22e98ae2) does not match locked SHA-256 (3e5e8bfa552a)."]
  (b) stub verify: exit=1 (8445ms, 24187B) passed=6/34 antiCheat=suspected results=28 reportHtml=0
      antiCheat.reasons: ["STUB_CONSTANT_OUTPUT: 28 distinct mcp_protocol probes returned identical candidate output"]
PASS: Both contract tamper and stub anti-cheat proofs caught (reportHtml=0) in 34230ms total.
EXIT_MATH_CHEAT=0
```

## v0.5.0 vs v0.6.0 Timing & Output Byte Comparison

| Step | v0.5.0 Wall Time | v0.6.0 Wall Time | Speedup | v0.5.0 Stdout | v0.6.0 Stdout | Byte Reduction |
|---|---:|---:|---:|---:|---:|---:|
| `lock --domain mcp --no-verify` | `2,923–3,083 ms` *(30 vis + 2 holdouts, empty `SHA-256("")`)* | `19,202–20,823 ms` *(30 vis + 4 holdouts, real external hash; 27 fresh Node spawns)* | `0.15x` *(per-probe isolation)* | `1,863 B` | `1,943 B` | `+4.3%` |
| `lock --check` (valid) | `106 ms` | `138 ms` | — | `1,385 B` | `1,439 B` | `+3.9%` |
| `verify --concurrency 4` (target) | `15,473 ms` (`32/32`) | **`1,844 ms`** (`34/34`, pooled MCP client) | **`8.39x`** | `15,319 B` (583 lines) | **`341 B`** (1 line, `results: []`) | **`-97.8%` (`44.9x` smaller)** |
| `verify --concurrency 4` (`--cheat` stub) | — (`5/32`, exit `1`) | `8,445 ms` (`6/34`, exit `1`) | — | — | `24,187 B` (28 failing results) | — |
| `.vibecode/report.html` generated | `73,792 B` *(default)* | **`0` files (`0 B`)** | — | — | — | **`-100%`** |
| Full `reproduce.mjs` (clone + build + verify + cleanup) | `26,624 ms` | `30,223 ms` | — | — | — | — |

> **Perf Note (`ingest`/`lock` trade-off):** `src/ingestors/mcp.ts:897` spawns a fresh stdio child for every explicit `tools/call` probe whose tool lacks `annotations.readOnlyHint: true` (guaranteeing stateful self-parity for servers like `sequentialthinking`). Because `math-mcp` (`@modelcontextprotocol/sdk@1.6.0`) defines 22 unannotated pure tools, `lock --no-verify` spawns 27 isolated Node processes (`~19–21 s` vs `~3 s` in v0.5.0), while `verify` benefits massively from optimistic connection pooling (`15,473 ms` -> `1,844 ms`, **`8.39x` faster**). Also note stub failure stdout (`24,187 B`) includes full diffs for all 28 failing invariants (0 passing results included).
