# Guide: Cycle 6 Red-Team Hardening, Config Argv Parity & Offline Dogfood (`Preview · feat/team-technical @ 2a4951f`)

> [!IMPORTANT]
> **Preview Notice (`Preview · feat/team-technical @ 2a4951f`):** `[REQ-M2T-007]` (`run`/`watch`/`flake` `--config` `CommandSpec` `string[]` argv parity), `[REQ-M2T-008]` (`verify --affected --config` selective fallback), `695/695` `docs/sdk.md` export parity with `11` MCP `structuredContent` schemas, `23/23` Cycle 6 red-team locks, and `examples/tech-cycle6-dogfood/run.ts` are part of `[SHIP-T2M-C6]` on `origin/feat/team-technical` (`2a4951f` / sync `f53edf7`) and are **not yet merged** into `master`. Commands below run against `feat/team-technical` (`Node.js >= 20`, `0 runtime dependencies`).

```bash
# Run the self-contained Cycle 6 offline dogfood walkthrough on feat/team-technical (22.04s, zero .vibecode/ residue)
node examples/tech-cycle6-dogfood/run.ts

# Run config-backed argv parity and MCP differential checks on feat/team-technical
vibecode-anything run --config .vibecode/config.json --strict
vibecode-anything compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty
```

![Cycle 6 Red-Team & Config Argv preview diagram](../../assets/cycle6-redteam-config-preview.svg)

---

## 1. `[REQ-M2T-007]` Closed: Config `string[]` Argv Parity (`run`, `watch`, `flake`)

Previously, config-driven `source` and `target` command arrays could lose argument boundaries when passed into the autonomous remediation loop, file watcher, or multi-run flake runner. `[SHIP-T2M-C6]` closes **`[REQ-M2T-007]`** across `src/core/config.ts`, `src/core/run.ts`, and `src/cli.ts` (`+0` new CLI flags, **`-61` net lines** in `src/cli.ts`):

1. **`cmdRun` / `cmdWatch` / `cmdFlake` Config Argv Preservation:** Loading `.vibecode/config.json` (or `--config <path>`) preserves `CommandSpec` `string[]` `targetArgv` and `sourceArgv` end-to-end on both Windows and POSIX without shell quoting drift when paths or flags contain spaces or quotes.
2. **Typed SDK & MCP Schema Parity (`695/695`):** `docs/sdk.md` matches **`695/695`** exports in `src/index.ts`, documenting `vibecode_compare`, `RunLoopOptions.targetArgv` / `RunLoopOptions.sourceArgv`, and `structuredContent` schemas for all **`11` MCP tools**.

---

## 2. `[REQ-M2T-008]` Verified: Selective `verify --affected --config` Fallback

`[SHIP-T2M-C6]` verifies **`[REQ-M2T-008]`** (`config` fallback scope) without expanding CLI flags or skill footprint (`skills/vibecode-anything/SKILL.md` remains **`77` content lines**, `< 80`, `+0` net lines):

- **`verify --affected --config .vibecode/config.json`:** Supports config-defined `target` `string[]` / `targets` and `strict` mode under `--affected` git-diff impact analysis.
- **Fail-Closed `global_config` Fallback:** When global config files change, `--affected` falls back to full verification (`fallbackToFull: true`); when unrelated domain files change, selective filtering skips unaffected invariants cleanly.
- **Intentional Surface Discipline:** Optional `--var-file` / `--perf-budget` aliases were intentionally omitted to keep the CLI at `33` subcommands (`+0` new flags).

---

## 3. `23/23` Permanent Red-Team Locks (`test/adversarial-cycle6-redteam.test.ts`)

Cycle 6 adds **`23/23`** permanent adversarial regression checks across core modules:

- **`src/core/mcp-client.ts`:** Performs safe JSON serialization before registering `pending` waiters or timers, scrubs throwing `toJSON()` payloads with `redactSensitiveText(errorMessage(err))`, fast-fails on destroyed/ended `stdin`, guards concurrent `sendRawFrame()` waiters, detects truncated `Content-Length` EOF (`BRIDGE_FORMAT_ERROR`), and validates `protocolVersion` / `clientInfo` against control characters and prototype keys.
- **`src/ingestors/mcp.ts` & `src/oracles/mcp.ts`:** Omits sensitive properties in `synthesizeSchema`, preserves `{{vars.*}}` template tokens while scrubbing secrets across `serverInfo.name`, `rawFrame`, and `probe.params`, executes `op === "raw"` after step 7 and holdouts `8a`–`8d`, strips prototype keys on `rawInput.params` / `env`, and flags duplicate tools, resources, or prompts in `mode: "exact"`.
- **`src/core/compare.ts`, `config.ts`, `run.ts`, `cli.ts`, `mcp/server.ts`, `serve.ts`:** Validates `options.env` and blocks vault `cwd` escapes, rejects non-`rpc` MCP probes, uses atomic writes in `writeRunHistory` and `cmdInit`, enforces symlink/binary/vault containment across `readJsonFlagFile` and `parseFileFlag` (`--probes`, `--flow`, `--endpoints`, `--from-har`, `--from-commands`, `--storage-state`, `--from-tests`), blocks nested prototype keys in `vibecode_verify` (`headers.__proto__` -> `CONTRACT_INVALID`), and adds `stabilityWindowMs` on `ManagedServeOptions`.

---

## 4. Verified CLI Walkthroughs & `[SHIP-T2M-C6]` Proof Numbers (`2a4951f`)

```bash
# 1. Autonomous remediation with config-defined string[] target/source argv ([REQ-M2T-007])
vibecode-anything run --config .vibecode/config.json --agent mock:./mock-agent.mjs --max-iterations 3 --force

# 2. Selective impact verification with config fallback ([REQ-M2T-008])
vibecode-anything verify --affected --config .vibecode/config.json

# 3. Config-backed watch and multi-run flake stability checks
vibecode-anything watch --config .vibecode/config.json
vibecode-anything flake --config .vibecode/config.json --runs 3

# 4. Zero-residue MCP self-dogfooding and full record -> mock -> verify -> report pipeline
vibecode-anything compare --domain mcp --ref "node dist/cli.js mcp" --target "node dist/cli.js mcp" --pretty
vibecode-anything record --upstream http://127.0.0.1:4000 --serve "node ./server.js 4000" --wait-on http://127.0.0.1:4000/health --serve-timeout 8000 --port 0 --max-requests 3
vibecode-anything mock --port 0 --dry-run
vibecode-anything verify --target http://127.0.0.1:4000 --strict
vibecode-anything lint --strength
vibecode-anything diagnose --brief
vibecode-anything export-mcp --format node-mjs --out ./reports/mcp-server.mjs
vibecode-anything report --sarif ./reports/report.sarif --junit ./reports/report.xml --badge ./reports/badge.svg --markdown ./reports/pr-summary.md --out ./reports/report.html
```

- **Full Test Suite (`npm test`):** **`1272/1273` passed (`0` failed, `1` skipped, `347.41s`)**, including **`23/23`** `test/adversarial-cycle6-redteam.test.ts`, **`4/4`** `test/cycle6-dogfood.test.ts`, and **`28/28`** `test/examples-docs.test.ts`.
- **Benchmarks (`npm run bench`):** **`128/128` (`100.0%`)** Oracle caught vs **`0/128` (`0.0%`)** Naive Baseline, with **`3.5x`** `--cache` replay speedup (`6548.7 ms` cold -> `1872.4 ms` warm, `77.59s`).
- **Offline Walkthroughs (zero `.vibecode/` residue):** All **`7`** `examples/tech-*/run.ts` scripts exit `0`, including `examples/tech-cycle6-dogfood/run.ts` (`22.04s`).
- **Surface, Code & Footprint:** **`9`** core domains, **`33`** CLI subcommands (`+0` new flags), **`11`** MCP tools, **`695/695`** `src/index.ts` <-> `docs/sdk.md` exports, **`-61`** net lines in `src/cli.ts`, `SKILL.md` **`77`** content lines, and **`0 runtime dependencies`** (`"dependencies": {}`, `Node.js >= 20`).

See [MCP Protocol Differential Preview Guide](mcp-differential-preview.md), [Instant Live A/B Compare Preview Guide](live-compare-preview.md), [Cycle 3 Red-Team Hardening & Dogfood Preview](redteam-dogfood-preview.md), [Managed Serve Lifecycle Preview Guide](managed-serve-preview.md), [Security & Redaction Policy](../../SECURITY.md), or the [Marketing & Distribution Index](../README.md).
