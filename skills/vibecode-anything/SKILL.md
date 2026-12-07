---
name: vibecode-anything
version: 0.6.0
description: Zero-dependency agent-first differential verification gate. Ingest a reference (cli, test, mcp, api, stream, web, repo) into .vibecode/contract.json + external vault holdouts, build incrementally, and verify parity with compact JSON diffs and deterministic exit codes.
---

# vibecode-anything

Agent-first differential verification gate with **zero runtime dependencies**. Supports core domains: `cli` (`script`), `test`, `mcp`, `api` (OpenAPI/HAR/live), `stream` (SSE/NDJSON/WebSocket), `web` (`url`, with built-in zero-dep CDP driver for Chrome/Edge/Chromium), and `repo`.

## Core CLI (9 verbs)

1. **Snapshot or Lock Reference**
   - `vibecode-anything ingest [--source "<ref>"] [--domain <cli|test|mcp|api|stream|web|repo>] [--name <id>] [--config <path>] [--probe "<args>"] [--probes <file.json>] [--holdout-probes <file.json>] [--no-default-probes] [--route <path>] [--crawl-depth <1-3>] [--holdout-route <path>] [--flow <file.json>] [--endpoints <file.json>] [--base-url <url>] [--from-har <file>] [--from-commands <file>] [--header <Key: Value>] [--env <KEY=VAL>] [--storage-state <file>] [--fs-diff] [--no-spec] [--allow-degraded] [--force] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`
   - `vibecode-anything record --upstream <url> [--config <path>] [--port <n>] [--out <file.har>] [--max-requests <n>] [--max-minutes <m>] [--route <prefix>] [--redact-header <name>] [--var <KEY=VAL>] [--name <id>] [--no-spec] [--dry-run] [--strict] [--pretty] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`
   - `vibecode-anything lock [--source "<ref>"] [--domain <d>] [--target "<cmd-or-url>"] [--name <id>] [--config <path>] [--probe "<args>"] [--probes <file.json>] [--holdout-probes <file.json>] [--route <path>] [--crawl-depth <1-3>] [--holdout-route <path>] [--endpoints <file.json>] [--flow <file.json>] [--base-url <url>] [--header <Key: Value>] [--env <KEY=VAL>] [--storage-state <file>] [--fs-diff] [--strict] [--no-spec] [--no-verify] [--no-default-probes] [--check] [--force] [--pretty] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`

2. **Verify, Compare, or Run Closed Loop**
   - `vibecode-anything verify --target "<cmd-or-url>" [--config <path>] [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>] [--invariant <id>] [--slice <id>] [--affected] [--fs-diff] [--strict] [--cache] [--no-fixtures] [--allow-fixture-commands] [--reveal-holdouts] [--verbose] [--pretty] [--header <Key: Value>] [--storage-state <file>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`
   - `vibecode-anything compare --ref "<cmd-or-url>" [--target "<cmd-or-url>"] [--target-map <domain=target>] [--domain <d>] [--name <id>] [--config <path>] [--probe "<args>"] [--probes <file.json>] [--no-default-probes] [--route <path>] [--crawl-depth <1-3>] [--holdout-route <path>] [--flow <file.json>] [--endpoints <file.json>] [--base-url <url>] [--header <Key: Value>] [--env <KEY=VAL>] [--var <KEY=VAL>] [--storage-state <file>] [--fs-diff] [--normalize <crlf,ansi,timestamps,paths,trim,ids,uuids>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>] [--strict] [--save] [--force] [--no-spec] [--reveal-holdouts] [--verbose] [--pretty] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`
   - `vibecode-anything run --target "<cmd-or-url>" [--config <path>] [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--wcag-level <aa|aaa>] [--concurrency <1-8>] [--plugin <file.mjs>] [--source "<ref>"] [--domain <d>] [--agent <auto|claude|codex|agy|opencode|mock:script>] [--max-iterations <n>] [--max-minutes <m>] [--slice <id>] [--strict] [--dry-run] [--force] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`

3. **Diagnose, Setup & MCP Server**
   - `vibecode-anything diagnose [--brief] [--invariant <id>] [--strict] [--pretty]`
   - `vibecode-anything setup [--clients auto|all|claude-code,cursor,antigravity,codex,opencode,windsurf,cline] [--scope project|global] [--update] [--local] [--dry-run] [--antigravity-dir <dir>]`
   - `vibecode-anything mcp` — starts the stdio JSON-RPC 2.0 server (`--version`/`-v` and `help`/`--help`/`-h` also supported).

## MCP Server (6 tools, zero double-serialization)

- `vibecode_ingest` — probe reference and write `.vibecode/contract.json` + external vault holdouts.
- `vibecode_lock` — snapshot baseline + `.vibecode/lock.json`, or tamper/drift check (`check: true`).
- `vibecode_verify` — differential parity gate (returns compact JSON summary + failing diffs; `verbose: true` for all results).
- `vibecode_compare` — zero-residue A/B live comparison (`save: true` persists contract + holdouts).
- `vibecode_diagnose` — root-cause triage & minimal repair brief from `.vibecode/last-report.json`.
- `vibecode_status` — compact contract metadata, holdout count, and latest gate summary.
- Resources: `vibecode://contract`, `vibecode://spec`, `vibecode://last-report` (no `report.html` generated).

## Output, Exit Codes & Security Rules

- Default stdout is **compact JSON** with failing/non-passing `results[]` only (`--verbose` includes passing results). Full details are saved to `.vibecode/last-report.json`. Zero `report.html` files are ever created (`--no-report` is accepted as a no-op).
- **Exit `0`:** `pass` / `pass_with_warnings` (all hard invariants evaluated and passing, `antiCheat: clean`).
- **Exit `1`:** hard parity failure, `antiCheat` suspicion (`STUB_CONSTANT_OUTPUT` / `HOLDOUT_OVERFIT_SUSPECTED`), contract tamper (`lock --check`), or `--strict` soft failure.
- **Exit `2`:** `incomplete` (any hard invariant skipped or missing browser driver for `--flow`), invalid flags, missing contract/target, or unknown command.
- **Hard rules:** Never edit `.vibecode/contract.json` or locate `~/.vibecode-vault/` holdouts. All passing and failing holdout details remain redacted unless CLI-only `--reveal-holdouts` is passed. `revealHoldouts`, `allowFixtureCommands`, and `plugin` are strictly rejected over MCP.
