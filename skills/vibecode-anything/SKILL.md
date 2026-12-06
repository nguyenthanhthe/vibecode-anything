---
name: vibecode-anything
version: 0.5.0
description: Differential vibecoding workflow — ingest any reference into .vibecode/contract.json, build incrementally, and verify hard/soft parity with an automated oracle at every step. Use when cloning, rebuilding, or porting CLI, test, Android, web, API, repo, image, or video behavior.
---

# vibecode-anything

Use this skill to rebuild, clone, port, or verify software against a reference (`cli`, `script`, `test`, `android`, `web`, `url`, `api`, `repo`, `image`, `video`, `rea`, `cli-anything`, `postman`, `curl`, `graphql`, `http-file`, `insomnia`, `bruno`, `asyncapi`, `proto`, `openrpc`) using **automated differential verification**.

## Core loop

1. **Discover, Lock, or Ingest Contract & Spec**
   - Version check: `vibecode-anything --version` (or `-v`) prints the installed semver and exits `0`.
   - Inspect workspace: `vibecode-anything discover [--dir <path>] [--pretty]` detects frameworks, routes, specs, entrypoints, ports, and ready-to-run commands.
   - Refactor safety lock: `vibecode-anything lock [--source "<ref>"] [--domain <domain>] [--target "<cmd-or-url>"] [--name <id>] [--config <path>] [--force] [--strict] [--no-spec] [--no-verify] [--no-default-probes] [--device <serial>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>] [--check] [--pretty]` snapshots golden behavior + `.vibecode/lock.json` (auto-discovering source when omitted; `--check` verifies contract tamper & source drift; shares CLI/web/API probe, route, endpoint, header, env, and `--fs-diff` flags).
   - Starter stub: `vibecode-anything init --domain <cli|web|api> --source "<ref>" [--name <id>] [--force]`
   - Auto-probed v0.2 contract + `.vibecode/SPEC.md`: `vibecode-anything ingest --source "<ref>" [--domain <domain>] [--name <id>] [--config <path>] [--force] [--no-spec] [--no-default-probes] [--device <serial>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>]`
   - CLI, Test, Android & Config options: `--probe "<args>"`, `--probes probes.json`, `--no-default-probes` (skip default CLI probes), `--domain test` (single zero-flag test runner asserting exit `0` + deterministic summary), `--domain android` + `--device <serial>` (ADB install/launch/pidof/logcat/`uiautomator` + Windows-safe `screencap && adb pull` visual parity), `--config <path>` (defaults to `.vibecode/config.json`, supporting argv arrays for `source`/`target`/`probes` without Windows PowerShell quoting issues), `--env <KEY=VAL>`, `--fs-diff`, `--from-commands <file>`, `--from-tests <path>` (static JS/TS/pytest import; no `--source` needed)
   - Web, API & Video options: `--route /path`, `--crawl-depth <1-3>`, `--holdout-route <path>`, `--flow flow.json`, `--endpoints endpoints.json`, `--base-url <url>`, `--header <Key: Value>`, `--storage-state <file>`, `--from-har <file>`, `--scene-threshold <n>`, `--max-frames <n>`, `--crop <w:h:x:y>`

2. **Build Piece by Piece**
   - Follow `.vibecode/SPEC.md` (or `vibecode://spec`); implement one invariant or slice at a time rather than guessing "done".

3. **Verify or Run Closed Loop Against the Oracle**
   - `vibecode-anything verify --target "<cmd-or-url>" [--config <path>] [--device <serial>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>] [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--concurrency <1-8>] [--plugin <file.mjs>] [--affected] [--strict] [--invariant <id>] [--slice <id>] [--reveal-holdouts] [--no-report] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>]` (repeatable `--target-map web=http://localhost:3000` routes each domain, making `--target` optional; `--affected` verifies only git-changed impacted invariants with fail-closed full fallback; repeatable `--var` / `VIBECODE_VAR_*` fill `{{vars.NAME}}` secrets that bypass the cache and are redacted everywhere; `contract.fixtures` auto-snapshot & roll back unless `--no-fixtures`, and command hooks require CLI `--allow-fixture-commands`; `--serve` manages a loopback-verified candidate server lifecycle, also configurable via `serve`/`waitOn`/`serveTimeoutMs` in `.vibecode/config.json`)
   - `vibecode-anything run --target "<cmd-or-url>" [--config <path>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>] [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--concurrency <1-8>] [--plugin <file.mjs>] [--source <ref>] [--domain <domain>] [--agent <auto|claude|codex|agy|opencode|mock:script>] [--max-iterations <n>] [--max-minutes <m>] [--slice <id>] [--strict] [--dry-run] [--force] [--no-report] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>]` (`--target-map` makes `--target` optional)
   - `vibecode-anything report [--out <file>] [--badge <file.svg>] [--markdown <file.md>] [--sarif <file.sarif>] [--junit <file.xml>] [--no-report]` generates `.vibecode/report.html`, SVG badges, PR Markdown, SARIF 2.1.0, and JUnit XML.
   - `vibecode-anything export-tests [--format <node-test|vitest|pytest|shell|playwright>] [--out <file>] [--target <cmd-or-url>]` emits standalone regression tests (holdouts excluded).
   - `vibecode-anything export-openapi [--format <yaml|json>] [--out <file>] [--name <title>] [--base-url <url>]` compiles HTTP invariants to OpenAPI 3.0.3 specs.
   - `vibecode-anything export-http [--format <http-file|curl|postman>] [--out <file>] [--name <title>] [--base-url <url>]` exports `.http`, cURL, or Postman collections.
   - `vibecode-anything export-client [--format <ts-fetch|python|go>] [--out <file>] [--name <title>] [--base-url <url>] [--pretty]` emits typed TS, Python, or Go clients.
   - `vibecode-anything export-har [--out <file>] [--name <title>] [--base-url <url>] [--pretty]` exports visible HTTP/web routes as a W3C HAR 1.2 archive.
   - `vibecode-anything export-graphql [--format <sdl|introspection>] [--out <file>] [--name <title>] [--pretty]` exports GraphQL SDL or Introspection JSON.
   - `vibecode-anything export-mcp [--format <node-mjs|ts>] [--out <file>] [--name <title>] [--base-url <url>] [--pretty]` compiles a standalone stdio MCP server.
   - `vibecode-anything export-schema [--format <zod|json-schema|typescript>] [--out <file>] [--name <title>] [--strict] [--pretty]` compiles Zod/JSON Schema/TS guards.
   - `vibecode-anything export-load [--format <k6|artillery|node-bench>] [--out <file>] [--name <title>] [--base-url <url>] [--strict] [--pretty]` compiles load suites.
   - `vibecode-anything export-docs [--format <markdown|html|llms-txt>] [--out <file>] [--name <title>] [--base-url <url>] [--strict] [--pretty]` exports docs & `llms.txt`.
   - `vibecode-anything export-ci [--format <github-actions|gitlab-ci|makefile>] [--out <file>] [--name <title>] [--target <cmd-or-url>] [--strict] [--cache] [--pretty]` emits CI parity workflows.
   - `vibecode-anything export-server [--format <node-http|express-ts|python-http>] [--out <file>] [--name <title>] [--port <n>] [--strict] [--pretty]` generates runnable Node, Express TS, or Python HTTP server scaffolds.
   - `vibecode-anything mock [--port <n>] [--dry-run] [--pretty]` serves a deterministic HTTP/web mock server from `.vibecode/contract.json`; `vibecode-anything record --upstream <url> [--config <path>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>] [--port <n>] [--out <file.har>] [--max-requests <n>] [--max-minutes <m>] [--route <prefix>] [--redact-header <name>] [--var <KEY=VAL>] [--name <id>] [--no-spec] [--dry-run] [--pretty] [--strict]` records live HTTP traffic into HAR 1.2 + contract + spec + vault holdouts.
   - API/protocol oracles also verify stateful multi-step `http_workflow` chains (cookies, extraction, `finallySteps`), `http_stream` (SSE/NDJSON), RFC 6455 `ws_protocol` exchanges, and live `perf_budget` latency/payload checks (bypassing cache); `web_ui_states` checks hover/focus, keyboard Tab order & focus traps, disabled/empty/error states, and local/session storage.
   - `--mode <exact|structural|functional|reskin>` selects semantic verification (`reskin` enforces WCAG 2.1 contrast; `web_route` supports `responsiveViewports`); `--concurrency <1-8>` runs bounded parallel verification with deterministic result ordering; `--plugin <file.mjs>` (repeatable, CLI-only) loads workspace-confined ESM plugins alongside built-in `plugin_svg_a11y` and `plugin_state_file`; `--strict` promotes soft mismatches to exit `1`; `--cache` reuses SHA-256 `exact` local passes; `--pretty` formats terminal output; `--reveal-holdouts` is CLI-only (never exposed over MCP).
   - Visible failures include copy-pasteable `repro` commands and `antiCheat` diagnostics.

4. **Watch & Diagnose**
   - `vibecode-anything watch --target "<cmd-or-url>" [--target-map <domain=target>] [--var <KEY=VAL>] [--mode <exact|structural|functional|reskin>] [--concurrency <1-8>] [--plugin <file.mjs>] [--smart] [--slice <id>] [--watch-path <dir>] [--debounce <ms>] [--strict] [--no-fixtures] [--allow-fixture-commands] [--cache] [--pretty] [--header <Key: Value>] [--storage-state <file>]` re-verifies on edits while preserving holdouts (`--smart` runs only impacted invariants per edit, skipping docs-only edits).
   - `vibecode-anything diagnose [--brief] [--strict] [--pretty]` triages `.vibecode/last-report.json` into root-cause categories, 3×3 spatial heatmaps, bbox shifts, and a minimal-token repair brief (`--brief`).
   - `vibecode-anything flake --target "<cmd-or-url>" [--config <path>] [--serve "<cmd>"] [--wait-on <url>] [--serve-timeout <ms>] [--target-map <domain=target>] [--var <KEY=VAL>] [--runs <2-10>] [--invariant <id>] [--slice <id>] [--strict] [--reveal-holdouts] [--no-fixtures] [--allow-fixture-commands] [--pretty] [--header <Key: Value>] [--storage-state <file>]` runs multi-pass flake/nondeterminism analysis (bypassing cache) and suggests `expected.normalize` rules.
   - `vibecode-anything doctor [--scope project|global] [--strict] [--antigravity-dir <dir>] [--pretty]` checks Node, adapters, agent CLIs, MCP registration, and `SKILL.md` version drift.
   - `vibecode-anything lint [--strength] [--strict] [--pretty]` audits `.vibecode/contract.json` for exposed secrets, weak checks, slice issues, and (`--strength`) stub-bypass oracle strength.

5. **Inspect Status & Diffs**
   - `vibecode-anything status [--trends] [--pretty]` prints contract metadata, holdout/adapter counts, slices, the last report summary, and (`--trends`) `.vibecode/trends.ndjson` sparklines, latency drift & flaky hotspots.
   - `vibecode-anything diff [--invariant <id> | --id <id>] [--baseline <report.json>] [--reveal-holdouts] [--strict] [--pretty]` compares against a baseline report or prints invariant diffs.
   - `vibecode-anything merge --with <contract.json> [--out <file>] [--prefix <p>] [--on-conflict <prefix|overwrite|skip>] [--dry-run] [--no-spec] [--pretty]` composes multi-domain contracts safely.
   - `vibecode-anything help` (or `--help` / `-h` after any subcommand) prints CLI usage safely.

## MCP & Setup

- Start stdio JSON-RPC 2.0 server: `vibecode-anything mcp` (no stdout log noise).
- Tools: `vibecode_discover` (`dir`, `maxDepth`, `maxFiles`), `vibecode_lock` (`check`, `noVerify`, `noDefaultProbes`, `device`, auto-discovery when `source` omitted, incl. `test`/`android`/`asyncapi`/`proto`/`openrpc`; never exposes `revealHoldouts`), `vibecode_ingest` (`noSpec`, `noDefaultProbes`, `device`, `crawlDepth`, `holdoutRoutes`, `fromTests` workspace-confined static test import with optional `target`, plus `test`/`android`/CLI/web/trace & `asyncapi`/`proto`/`openrpc` API domains), `vibecode_verify` (`affected` git-diff impact filter, `targets` domain map makes `target` optional, redacted `vars`, `mode`, `concurrency`, `sliceIds`, `useCache`, `noReport`, `skipFixtures`, `headers`, `storageState`; records `.vibecode/trends.ndjson` unless `noReport`; built-in `plugin_svg_a11y` & `plugin_state_file` work automatically; never exposes `--plugin`, `allowFixtureCommands`, or `revealHoldouts`), `vibecode_diagnose` (`includeVisualHeatmap`, `maxBriefChars`, `briefOnly`, `includeStrength`), `vibecode_flake` (`target` optional when `targets` given, `targets`, `vars`, `skipFixtures`, `runs`, `invariantIds`, `sliceIds`, `strict`, `headers`, `storageState`; never exposes `revealHoldouts` or `allowFixtureCommands`), `vibecode_report` (`sarifPath`, `junitPath`), `vibecode_status` (`includeTrends`, `trendWindow`), `vibecode_diff` (`invariantId` or `baselinePath`), `vibecode_doctor`.
- Prompts: `vibecode_rebuild_slice`, `vibecode_fix_failures` (`prompts/list`, `prompts/get`).
- Resources: `vibecode://contract`, `vibecode://spec`, `vibecode://last-report`, `vibecode://report`.
- Register or refresh MCP + `SKILL.md`: `vibecode-anything setup [--clients auto|all|claude-code,cursor,antigravity,codex,opencode,windsurf,cline] [--scope project|global] [--update] [--local] [--dry-run] [--antigravity-dir <dir>]`.

## Exit Codes & Gate Semantics

- **Exit `0` (`pass` / `pass_with_warnings`):** All evaluated hard invariants pass, `--version`/`-v` prints version, `discover` succeeds, `diagnose` is clean, `flake` is stable, or `lock --check` is valid; soft warnings fail only with `--strict`.
- **Exit `1` (`fail`):** Hard parity or `antiCheat` fails, `--strict` fails a soft check, `diagnose` finds issues, `flake` finds flaky/nondeterministic/failing invariants, `lock` baseline/tamper/overwrite fails, `doctor` fails, or `setup`/`init` hits a conflict.
- **Exit `2` (`incomplete` / input error):** All invariants skipped (`ADAPTER_MISSING` / all `flake` invariants skipped), invalid flags (`--mode`, `--concurrency`, `--plugin`, `--dir`, `--runs`, `--crawl-depth`, `--crop`, `--env`, `--header`, `--config`, `--device`, `--serve`, `--wait-on`, `--serve-timeout`, missing files, combined `--from-commands` / `--from-har` / `--from-tests`), missing target/report/lock/contract/ID, or unknown command.

## Rules

- Never edit `.vibecode/contract.json` or attempt to locate isolated external holdouts outside the workspace.
- Secret auth headers are stripped or redacted from `.vibecode/SPEC.md`, `.vibecode/contract.json`, and `repro` (`--var` values print as `<REDACTED>`); CLI probes run in a temp sandbox.
- Keep `.vibecode/contract.json`, `.vibecode/SPEC.md`, and `.vibecode/last-report.json` as the source of truth.
