---
name: vibecode-anything
description: Differential vibecoding workflow — ingest any reference into .vibecode/contract.json, build incrementally, and verify hard/soft parity with an automated oracle at every step. Use when cloning, rebuilding, or porting CLI, web, API, repo, image, or video behavior.
---

# vibecode-anything

Use this skill to rebuild, clone, port, or verify software against a reference (`cli`, `script`, `web`, `url`, `api`, `repo`, `image`, `video`, `rea`, `cli-anything`) using **automated differential verification**.

## Core loop

1. **Initialize or Ingest Contract**
   - Starter stub: `vibecode-anything init --domain <cli|web|api> --source "<ref>" [--name <id>] [--force]`
   - Auto-probed v0.2 contract: `vibecode-anything ingest --source "<ref>" [--domain <domain>] [--name <id>] [--force] [--crawl-depth <1..3>] [--holdout-route <path>] [--no-spec]`
   - Generates `.vibecode/contract.json` and `.vibecode/SPEC.md` (unless `--no-spec`).
   - Domain options: CLI `--probe "<args>"` / `--probes probes.json`; Web `--route /path` / `--flow flow.json`; API `--endpoints endpoints.json` / `--base-url <url>`; Video `--scene-threshold <n>` / `--max-frames <n>` (supports video file or ordered keyframe dir + `.srt/.vtt`).

2. **Build Piece by Piece**
   - Implement one invariant or flow at a time; let the oracle verify rather than guessing "done".

3. **Verify Against the Oracle**
   - `vibecode-anything verify --target "<cmd-or-url>" [--strict] [--invariant <id>] [--slice <id>] [--no-report] [--reveal-holdouts]`
   - `--strict` turns soft perceptual/layout mismatches into gate failures (exit `1`).
   - `--invariant <id>` (repeatable) filters specific invariant IDs; `--slice <id>` filters incremental contract slices.
   - `vibecode-anything report [--out <file.html>]` generates a standalone HTML5 parity report from `.vibecode/last-report.json`.

4. **Watch & Diagnose**
   - `vibecode-anything watch --target "<cmd-or-url>" [--slice <id>] [--watch-path <dir>] [--debounce <ms>] [--strict]` re-verifies on changes.
   - `vibecode-anything doctor [--scope project|global] [--strict] [--antigravity-dir <dir>]` checks Node, adapters, optional CLIs, and MCP registration with install/fallback hints.

5. **Inspect Status & Diffs**
   - `vibecode-anything status` prints contract metadata, adapter probes, slice summary, and the last report summary.
   - `vibecode-anything diff [--invariant <id> | --id <id>]` prints the full last report or one invariant result.
   - `vibecode-anything help` (or `--help` / `-h` after any subcommand) prints CLI usage without running side effects.

## MCP & Setup

- Start stdio JSON-RPC 2.0 server: `vibecode-anything mcp` (no stdout log noise).
- Tools: `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_report`, `vibecode_doctor`.
- Resources: `vibecode://contract`, `vibecode://last-report`, `vibecode://spec`, `vibecode://report-html`.
- `vibecode_verify` accepts `sliceIds`; `vibecode_status` includes a slice summary.
- Resources: `vibecode://contract`, `vibecode://last-report`.
- Register MCP + `SKILL.md`: `vibecode-anything setup [--clients auto|claude-code,cursor,antigravity] [--scope project|global] [--local] [--dry-run] [--antigravity-dir <dir>]`.

## Exit Codes & Gate Semantics

- **Exit `0` (`pass` / `pass_with_warnings`):** All evaluated hard invariants pass; soft warnings only fail if `--strict` or `softGateMode: "fail"`.
- **Exit `1` (`fail`):** Hard parity fails, `--strict` fails a soft check, `doctor` finds failures (or warnings with `--strict`), or setup/init hits a file/config conflict.
- **Exit `2` (`incomplete` / input error):** All invariants skipped (`ADAPTER_MISSING`), missing `--target`/`--source`/contract, invalid contract, missing `diff` ID, or unknown command.

## Rules

- Never weaken or delete invariants in `.vibecode/contract.json` to make a failing build pass.
- Never run CLI reference probes in the user's workspace; CLI ingest probes run in a temp sandbox.
- Keep `.vibecode/contract.json` and `.vibecode/last-report.json` as the source of truth for progress.
