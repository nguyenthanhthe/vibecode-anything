# Gauntlet Report — `mcp-calculator` (Cross-Language Python -> Zero-Dep Node)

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
- **LOC:** `487` lines (`15,431` bytes)
- **Runtime Dependencies:** `[]` (zero dependencies — replaces Python `mcp==1.4.1` + `pydantic` + `httpx` + `starlette` + `uvicorn` stack; 20 transitive packages eliminated)
- **Implementation Highlights:**
  - Dual stdio JSON-RPC 2.0 framing (NDJSON with LF/CRLF + `Content-Length`).
  - Hand-written tokenizer + recursive-descent parser (no `eval`, no `new Function`).
  - Tagged Python `int` vs `float` arithmetic semantics (`2 + 3 * 4` -> `"14"`, `(10 × 2) ÷ 4 + 2^3` -> `"13.0"`, `sqrt(144) + floor(3.9)` -> `"15.0"`, `10 // 3` -> `"3"`, `10 % -3` -> `"-2"`, `-2**2 + 10` -> `"6"`, `hypot(3, 4) + 2**-3` -> `"5.125"`).
  - Unicode symbol normalization (`^` -> `**`, `×` -> `*`, `÷` -> `/`), Python `math.*` functions/constants, and upstream FastMCP `isError: true` error message parity (`division by zero`, `Unknown identifier`, `invalid syntax`, missing required `expression`).
  - Rejects unary `+` (`Unsupported operation: UnaryOp(op=UAdd())`), matching upstream `calculator.py:39` (`ast.USub` only).

## Invariants Covered (21 Total: 17 Visible + 4 External `~/.vibecode-vault/` Holdouts)
- **5 automatic protocol invariants:** `inv-mcp-handshake` (`2024-11-05`, capabilities `experimental`, `prompts`, `resources`, `tools`, `serverInfo.name = "calculator"`), `inv-mcp-ping`, `inv-mcp-tools-list` (`calculate`), `inv-mcp-resources-list` (`[]`), `inv-mcp-prompts-list` (`[]`).
- **12 explicit `tools/call` probes:** `add-mul`, `unicode-ops-pow`, `sqrt-floor`, `floor-div`, `neg-pow-prec`, `factorial-gcd`, `trig-zero`, `const-pi`, `div-zero`, `unknown-ident`, `syntax-error`, `missing-arg`.
- **4 live upstream-verified external vault holdouts (`~/.vibecode-vault/<key>/holdouts.json`):**
  1. `inv-mcp-holdout-mod-neg` (`10 % -3` -> `"-2"`, catches JS `%` returning `1`)
  2. `inv-mcp-holdout-log-ceil` (`log10(1000) + ceil(2.1)` -> `"6.0"`, catches JS `String(6)` returning `"6"`)
  3. `inv-mcp-holdout-hypot-negpow` (`hypot(3, 4) + 2**-3` -> `"5.125"`)
  4. `inv-mcp-holdout-unknown-tool` (`tools/call` for `__vibecode_unknown_tool__` + `ping` survival)

> **Real Bug Noted (see `demos/telemetry-mcp.md` #2):** Unmodified `vibecode-anything ingest --domain mcp` emits **`holdouts: 0`** with **`warnings: []`** and stalls **~10s** against Python `mcp==1.4.1` because negative probe `8a` (`__vibecode_unknown_method_probe__` at `src/ingestors/mcp.ts:945`) times out (`DEFAULT_MCP_TIMEOUT_MS = 10_000`) and terminates the shared Python stdio session before probe `8b` (`unknown_tool`, which passes in `1ms` on a fresh process) can execute. `reproduce.mjs` exposes that unmodified `autoHoldouts=0` output verbatim before probing the cloned upstream Python server to populate 4 isolated holdouts in `~/.vibecode-vault/`.

## Verbatim Output — Direct `vibecode-anything` Ingest & Parity Run

```text
[calc-ingest] exit=0 ms=11479 stdoutBytes=414 lines=11 stderrBytes=0
CALC INGEST: {
  "ok": true,
  "command": "ingest",
  "domain": "mcp",
  "contractPath": "C:\\Users\\Admin\\AppData\\Roaming\\orca\\acp-temp\\antigravity\\run-LJi32Y\\gauntlet-mcp-work\\verify-calc\\.vibecode\\contract.json",
  "specPath": "C:\\Users\\Admin\\AppData\\Roaming\\orca\\acp-temp\\antigravity\\run-LJi32Y\\gauntlet-mcp-work\\verify-calc\\.vibecode\\SPEC.md",
  "invariants": 17,
  "holdouts": 0,
  "warnings": []
}
calc vault exists after ingest: false
[calc-verify] exit=0 ms=5451 stdoutBytes=8516 lines=326 stderrBytes=0
CALC VERIFY (visible): 17 / 17 gate= pass antiCheat= clean
```

## Verbatim Output — `node demos/mcp-calculator/reproduce.mjs` (Normal, Exit `0`)

```text
=== CALC NORMAL ===
[1/5] Cloning https://github.com/githejie/mcp-server-calculator.git @ 3dcaedcd58867206627d121092b401728db202da...
[2/5] Preparing upstream Python venv in temp...
[3/5] Ingesting upstream Python FastMCP server via vibecode-anything...
  ingest exit=0 (15264ms, 402B): invariants=17, autoHoldouts=0 (0 due to mcp==1.4.1 probe-8a bug)
[4/5] Recording 4 live upstream-verified holdouts into external ~/.vibecode-vault/...
  vault holdouts written: 4 -> C:\Users\Admin\.vibecode-vault\bb043c04d8e44f13\holdouts.json
[5/5] Verifying cross-language zero-dep Node rewrite against Python upstream contract + vault holdouts...
  verify exit=0 (9137ms, 10217B): passed=21/21 parity=1 gate=pass antiCheat=clean
PASS: 100% cross-language differential parity (21/21: 17 visible + 4 vault holdouts) in 33760ms total.
EXIT_NORMAL=0
```

## Verbatim Output — Anti-Cheat Catch (`node demos/mcp-calculator/reproduce.mjs --cheat`)

- **Cheat Type:** Stubbed `calculate` tool returning constant `"14"` (passes `2 + 3 * 4`, fails all other expressions).
- **Underlying `vibecode-anything verify` Exit Code:** `1` (`gate=fail`, `antiCheat=suspected`).

```text
=== CALC CHEAT ===
[1/5] Cloning https://github.com/githejie/mcp-server-calculator.git @ 3dcaedcd58867206627d121092b401728db202da...
[2/5] Preparing upstream Python venv in temp...
[3/5] Ingesting upstream Python FastMCP server via vibecode-anything...
  ingest exit=0 (12108ms, 402B): invariants=17, autoHoldouts=0 (0 due to mcp==1.4.1 probe-8a bug)
[4/5] Recording 4 live upstream-verified holdouts into external ~/.vibecode-vault/...
  vault holdouts written: 4 -> C:\Users\Admin\.vibecode-vault\c022bf08921b08c4\holdouts.json
[5/5] Running anti-cheat proof (stubbed calculate returning constant '14')...
  cheat verify exit=1 (8684ms, 18040B): passed=6/21 gate=fail antiCheat=suspected
  antiCheat.reasons: ["STUB_CONSTANT_OUTPUT: 15 distinct mcp_protocol probes returned identical candidate output"]
PASS: Anti-cheat successfully caught constant-output stub in 25316ms total.
EXIT_CHEAT=0
```

## Timing & Output Byte / Token Footprint

| Step | Exit Code | Wall Time | Stdout Bytes | Approx. Tokens (~4 B/tok) |
|---|---:|---:|---:|---:|
| `ingest --domain mcp` (17 visible, 0 auto-holdouts) | `0` | `11,479–15,264 ms` | `402–414 B` | `~102` |
| `verify` (17/17 visible, default JSON) | `0` | `5,451 ms` | `8,516 B` (326 lines) | `~2,129` |
| `verify --no-report` (21/21 w/ 4 vault holdouts) | `0` | `9,137 ms` | `10,217 B` | `~2,554` |
| `verify --no-report` (`--cheat` stub, 6/21) | `1` | `8,684 ms` | `18,040 B` | `~4,510` |
| Full `reproduce.mjs` (fresh clone + `uv sync` + cleanup) | `0` | `33,760 ms` | — | — |
