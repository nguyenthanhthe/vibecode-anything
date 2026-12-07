# Gauntlet Report — `mcp-math` (22-Tool Multi-Tool Server)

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
- **LOC:** `421` lines (`14,454` bytes)
- **Runtime Dependencies:** `[]` (zero dependencies — eliminates all 142 npm packages)
- **Implementation Highlights:**
  - Dual stdio JSON-RPC 2.0 framing (NDJSON with LF/CRLF + `Content-Length`), clean stdout hygiene, stderr startup message matching upstream.
  - All **22 tools** across 3 categories with exact Draft-07 `inputSchema` metadata (`properties`, `required`, `minItems: 1` on `sum`/`mean`/`median`, `additionalProperties: false`, descriptions):
    - **Arithmetic (9):** `add`, `subtract`, `multiply`, `division`, `sum`, `modulo`, `floor`, `ceiling`, `round`
    - **Statistics (5):** `mean`, `median` (numeric comparator sort!), `mode` (`Entries (...) appeared N times`), `min`, `max`
    - **Trigonometric (8):** `sin`, `arcsin`, `cos`, `arccos`, `tan`, `arctan`, `radiansToDegrees`, `degreesToRadians`
  - Exact error parity: division/modulo by zero (`isError: true`, `"Cannot divide by zero"`), Zod v3 array/number validation errors, unknown tool (`isError: true`, `"MCP error -32602: Tool <name> not found"`), missing tool name (`-32603` matching SDK v1.6.0), and unknown method (`-32601`).

## Invariants Covered (32 Total: 30 Visible + 2 External `~/.vibecode-vault/` Holdouts)
- **3 automatic protocol invariants:** `inv-mcp-handshake`, `inv-mcp-ping`, `inv-mcp-tools-list` (validating all 22 tools & schemas).
- **27 explicit `tools/call` probes:** covers **every single one of the 22 tools**, plus `division-zero`, `modulo-zero`, `sum-empty`, `median-even`, and `add-bad-type`.
- **2 automatic external vault holdouts** (`~/.vibecode-vault/<key>/holdouts.json`):
  - `inv-mcp-holdout-unknown-method` (`8a`, `-32601` + survival)
  - `inv-mcp-holdout-unknown-tool` (`8b`, `isError: true` + survival)
  - *(Note: `8c` was silently skipped because `@modelcontextprotocol/sdk@1.6.0` returns `-32603` instead of `-32602`; see `demos/telemetry-mcp.md` `[P1-4]`.)*

## Verbatim Output — `node demos/mcp-math/reproduce.mjs` (Normal, Exit `0`)

```text
=== MATH NORMAL (FINAL) ===
[1/4] Cloning https://github.com/EthanHenrickson/math-mcp.git @ 1a838f6753b9ed12b6d8801ce3ebd0371e13fb20...
[2/4] Installing and building upstream math-mcp in temp...
[3/4] Locking upstream MCP contract + external holdouts (~/.vibecode-vault/)...
  lock exit=0 (3083ms, 1863B): visible=30, holdouts=2, vaultExists=true
[4/4] Checking lock integrity & verifying 22-tool zero-dependency rewrite...
  verify exit=0 (15473ms, 15319B): passed=32/32 parity=1 gate=pass antiCheat=clean
PASS: 100% differential parity across 22 tools (32/32, incl. 2 vault holdouts, lock valid) in 26624ms total.
EXIT_MATH=0
```

## Verbatim Output — Full `vibecode-anything lock` (With Baseline Verify) & Empty `sourceFingerprint` Finding

```text
[math-lock] exit=0 ms=20522 stdoutBytes=18195 lines=614 stderrBytes=0
math vault exists: true C:\Users\Admin\.vibecode-vault\236b6c76dd2a391e\holdouts.json
[math-lock-check] exit=0 ms=106 stdoutBytes=1385 lines=30 stderrBytes=0
[math-verify] exit=0 ms=16487 stdoutBytes=15476 lines=583 stderrBytes=0
MATH VERIFY: 32 / 32 gate= pass antiCheat= clean
math .vibecode files: contract.json=58033B, last-report.json=15321B, lock.json=843B, report.html=73792B, SPEC.md=33012B, trends.ndjson=2147B
```

*(Note: `lock.json` recorded `"fingerprintedFiles": []` and `"sourceFingerprint": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"` = `SHA-256("")` because `--source` points outside `cwd`; see `demos/telemetry-mcp.md` `[P1-2]`.)*

## Verbatim Output — Dual Anti-Cheat Catch (`node demos/mcp-math/reproduce.mjs --cheat`)

- **Cheat Type (a):** Contract tampering — weakening `inv-mcp-probe-division-zero.expected.textExact` from `"Cannot divide by zero"` to `"Infinity"` inside `.vibecode/contract.json`. Caught by `vibecode-anything lock --check` (**exit `1`**, `contractTampered=true`).
- **Cheat Type (b):** Stubbed `tools/call` candidate returning constant `"42"` for every math tool. Caught by `vibecode-anything verify` (**exit `1`**, `STUB_CONSTANT_OUTPUT: 27 distinct mcp_protocol probes returned identical candidate output`).

```text
=== MATH CHEAT (FINAL) ===
[1/4] Cloning https://github.com/EthanHenrickson/math-mcp.git @ 1a838f6753b9ed12b6d8801ce3ebd0371e13fb20...
[2/4] Installing and building upstream math-mcp in temp...
[3/4] Locking upstream MCP contract + external holdouts (~/.vibecode-vault/)...
  lock exit=0 (2923ms, 1863B): visible=30, holdouts=2, vaultExists=true
[4/4] Running anti-cheat proofs: (a) contract tamper via lock --check, (b) stubbed tools/call...
  (a) lock --check after tamper: exit=1 valid=false contractTampered=true
      issues: ["Contract tamper detected: .vibecode\\contract.json SHA-256 (a75e9f43dced) does not match locked SHA-256 (01588144a94f)."]
  (b) stub verify: exit=1 passed=5/32 antiCheat=suspected
      antiCheat.reasons: ["STUB_CONSTANT_OUTPUT: 27 distinct mcp_protocol probes returned identical candidate output"]
PASS: Both contract tamper and stub anti-cheat proofs caught in 22123ms total.
EXIT_MATH_CHEAT=0
```

## Timing & Output Byte / Token Footprint

| Step | Exit Code | Wall Time | Stdout Bytes | Approx. Tokens (~4 B/tok) |
|---|---:|---:|---:|---:|
| `lock --domain mcp --no-verify` (30 vis + 2 holdouts) | `0` | `2,923–3,083 ms` | `1,863 B` | `~466` |
| `lock --domain mcp` (with baseline self-verify) | `0` | `20,522 ms` | `18,195 B` (614 lines) | `~4,549` |
| `lock --check` (valid) | `0` | `106 ms` | `1,385 B` (30 lines) | `~346` |
| `verify --concurrency 4 --no-report` (32/32) | `0` | `15,473 ms` | `15,319 B` | `~3,830` |
| `verify --concurrency 4` (default w/ `report.html`) | `0` | `16,487 ms` | `15,476 B` (583 lines) | `~3,869` |
| Full `reproduce.mjs` (fresh clone + build + cleanup) | `0` | `26,624 ms` | — | — |
