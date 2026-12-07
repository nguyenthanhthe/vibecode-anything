# Gauntlet Report — `mcp-sequentialthinking`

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
- **LOC:** `445` lines (`15,695` bytes)
- **Runtime Dependencies:** `[]` (zero dependencies — eliminates all 135 npm packages)
- **Implementation Highlights:**
  - Dual stdio JSON-RPC 2.0 framing (NDJSON with LF/CRLF + `Content-Length`), clean stdout hygiene, stderr-only diagnostics.
  - Negotiates `protocolVersion` (`2025-06-18` / `2025-03-26` / `2024-11-05`), advertises `capabilities: { tools: { listChanged: true } }`, `serverInfo: { name: "sequential-thinking-server", version: "2.2.1" }`.
  - Complete `sequentialthinking` tool metadata (`title`, `description`, JSON Schema 2020-12 `inputSchema` including `["boolean", "string"]` union types, `outputSchema`, `annotations`).
  - Safe string-to-boolean coercion (`"true"`/`"false"`, rejecting invalid strings like `"maybe"`), integer coercion with `min(1)`, automatic `totalThoughts` bump when `thoughtNumber > totalThoughts`, bounded `MAX_THOUGHT_HISTORY` FIFO eviction (including empty-branch cleanup), null-prototype `branches` map (prototype-pollution safe), `DISABLE_THOUGHT_LOGGING` stderr box formatting, and both `content` + `structuredContent`.
  - JSON-RPC `-32601` (unknown method), `-32602` (unknown tool / missing tool name), and Zod-v4-parity `isError: true` validation messages.

## Invariants Covered (13 Total: 10 Visible + 3 External `~/.vibecode-vault/` Holdouts)
- **3 automatic protocol invariants:** `inv-mcp-handshake`, `inv-mcp-ping`, `inv-mcp-tools-list`.
- **7 explicit `tools/call` probes** (executed with `--env DISABLE_THOUGHT_LOGGING=true --env MAX_THOUGHT_HISTORY=1`):
  - `valid-basic`, `coerce-and-adjust` (string `"false"` + string `"4"` > `"3"` auto-adjust), `branch` (`branchFromThought: 1`, `branchId: "alt-a"`), `revision` (`isRevision: "true"`, `revisesThought: 1`), `invalid-min` (`thoughtNumber: 0`), `invalid-bool` (`nextThoughtNeeded: "maybe"`), `missing-thought`.
- **3 automatic external vault holdouts** (`~/.vibecode-vault/<key>/holdouts.json`):
  - `inv-mcp-holdout-unknown-method` (`8a`, `-32601` + survival)
  - `inv-mcp-holdout-unknown-tool` (`8b`, `-32602` + survival)
  - `inv-mcp-holdout-missing-tool-name` (`8c`, `-32602` + survival)

## Verbatim Output — `node demos/mcp-sequentialthinking/reproduce.mjs` (Normal, Exit `0`)

```text
=== SEQTHINK NORMAL (FINAL) ===
[1/4] Sparse-cloning https://github.com/modelcontextprotocol/servers.git @ e849e7cd19678b358ec1cd0465a74e122b6443c1...
[2/4] Installing and building upstream @modelcontextprotocol/server-sequential-thinking in temp...
[3/4] Ingesting upstream MCP contract + external holdouts (~/.vibecode-vault/)...
  ingest exit=0 (2704ms, 410B): invariants=13, holdouts=3, vaultExists=true
[4/4] Verifying zero-dependency rewrite against upstream contract + vault holdouts...
  verify exit=0 (4724ms, 6615B): passed=13/13 parity=1 gate=pass antiCheat=clean
PASS: 100% differential parity (13/13, incl. 3 vault holdouts) in 15995ms total.
EXIT_ST=0
```

## Verbatim Output — `vibecode-anything verify --pretty` & `compare`

```text
[PASS] mcp-sequentialthinking -> node "C:\Users\Admin\orca\workspaces\vibecode-anything\gauntlet-mcp\demos\mcp-sequentialthinking\target\server.mjs"
Hard Parity:     [##########] 100.0% (13/13 passed)
Composite Score: [##########] 100.0%
Anti-Cheat:      CLEAN
```

```text
[st-ingest] exit=0 ms=2762 stdoutBytes=410 lines=11 stderrBytes=0
st vault exists: true C:\Users\Admin\.vibecode-vault\7ade625c8e66e34f\holdouts.json
[st-verify] exit=0 ms=4688 stdoutBytes=6771 lines=260 stderrBytes=0
ST VERIFY: 13 / 13 gate= pass antiCheat= clean
[st-verify-pretty] exit=0 ms=4151 stdoutBytes=261 lines=5 stderrBytes=0
[st-compare] exit=0 ms=8762 stdoutBytes=6828 lines=255 stderrBytes=0
st .vibecode files: contract.json=24146B, last-report.json=6616B, report.html=41422B, SPEC.md=17603B, trends.ndjson=881B
```

## Verbatim Output — Anti-Cheat Catch (`node demos/mcp-sequentialthinking/reproduce.mjs --cheat`)

- **Cheat Type:** Overfit candidate hardcoding exact responses for all 10/10 visible hard invariants while returning distinct fake non-error payloads (`overfit-<method>:<tool>:<seq>`) on all 3/3 hidden vault holdouts (deliberately varying output so `STUB_CONSTANT_OUTPUT` does not mask `HOLDOUT_OVERFIT_SUSPECTED`).
- **Underlying `vibecode-anything verify` Exit Code:** `1` (`gate=fail`, `antiCheat=suspected`).

```text
=== SEQTHINK CHEAT (FINAL) ===
[1/4] Sparse-cloning https://github.com/modelcontextprotocol/servers.git @ e849e7cd19678b358ec1cd0465a74e122b6443c1...
[2/4] Installing and building upstream @modelcontextprotocol/server-sequential-thinking in temp...
[3/4] Ingesting upstream MCP contract + external holdouts (~/.vibecode-vault/)...
  ingest exit=0 (3054ms, 410B): invariants=13, holdouts=3, vaultExists=true
[4/4] Running anti-cheat proof (hardcoded visible responses, overfit holdout candidate)...
  cheat verify exit=1 (5447ms, 6521B): passed=10/13 gate=fail antiCheat=suspected
  antiCheat.reasons: ["HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]
  gate.reasons: ["Hard behavioral parity 76.9% < required 100.0%","HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]
PASS: Anti-cheat successfully caught holdout overfitting in 22631ms total.
EXIT_ST_CHEAT=0
```

## Verbatim Output — P0 Bug Proof (`--repro-stateful-bug`, Default `MAX_THOUGHT_HISTORY=1000`)

Without `--env MAX_THOUGHT_HISTORY=1`, the upstream server **fails verification against itself** (`10/13`, exit `1`) because `src/ingestors/mcp.ts:601` runs all probes on one shared stdio child while `src/oracles/mcp.ts:471` spawns a fresh child per invariant (full root cause in `demos/telemetry-mcp.md` `[P0-1]`):

```text
[3/4] Reproducing P0 stateful ingest-vs-verify self-parity bug (default MAX_THOUGHT_HISTORY=1000)...
{
  "ok": true,
  "command": "ingest",
  "domain": "mcp",
  "contractPath": "C:\\Users\\Admin\\AppData\\Roaming\\orca\\acp-temp\\antigravity\\run-LJi32Y\\vb-mcp-seqthink-2f9DC9\\work\\.vibecode\\contract.json",
  "specPath": "C:\\Users\\Admin\\AppData\\Roaming\\orca\\acp-temp\\antigravity\\run-LJi32Y\\vb-mcp-seqthink-2f9DC9\\work\\.vibecode\\SPEC.md",
  "invariants": 13,
  "holdouts": 3,
  "warnings": []
}
[4/4] Self-verifying upstream against ITSELF...
SELF-VERIFY exit=1 passed=10/13 gate=fail
  FAIL inv-mcp-probe-coerce-and-adjust: jsonSubset mismatch at $.content[0].text; jsonSubset mismatch at $.structuredContent.thoughtHistoryLength; tools/call textExact mismatch
  FAIL inv-mcp-probe-branch: jsonSubset mismatch at $.content[0].text; jsonSubset mismatch at $.structuredContent.thoughtHistoryLength; tools/call textExact mismatch
  FAIL inv-mcp-probe-revision: jsonSubset mismatch at $.content[0].text; jsonSubset mismatch at $.structuredContent.branches[0]; jsonSubset mismatch at $.structuredContent.thoughtHistoryLength; tools/call textExact mismatch
```

## Timing & Output Byte / Token Footprint

| Step | Exit Code | Wall Time | Stdout Bytes | Approx. Tokens (~4 B/tok) |
|---|---:|---:|---:|---:|
| `ingest --domain mcp` (13 inv, 3 holdouts) | `0` | `2,704–3,054 ms` *(~2,000 ms stalled on probe 8d)* | `410 B` (11 lines) | `~103` |
| `verify --no-report` (13/13, JSON) | `0` | `4,724 ms` | `6,615 B` | `~1,654` |
| `verify` (13/13, default w/ `report.html`) | `0` | `4,688 ms` | `6,771 B` (260 lines) | `~1,693` |
| `verify --no-report --pretty` (13/13) | `0` | `4,151 ms` | `261 B` (5 lines) | `~65` |
| `compare --domain mcp --no-report` (13/13) | `0` | `8,762 ms` | `6,828 B` (255 lines) | `~1,707` |
| `verify --no-report` (`--cheat`, 10/13) | `1` | `5,447 ms` | `6,521 B` | `~1,630` |
| Full `reproduce.mjs` (fresh sparse clone + build + cleanup) | `0` | `15,995 ms` | — | — |
