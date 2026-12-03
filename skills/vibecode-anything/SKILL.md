---
name: vibecode-anything
description: Differential vibecoding workflow — ingest any reference into .vibecode/contract.json, build incrementally, and verify hard/soft parity with an automated oracle at every step. Use when cloning, rebuilding, or porting CLI, web, API, repo, image, or video behavior.
---

# vibecode-anything

Use this skill to rebuild, clone, port, or verify software against a reference (`cli`, `script`, `web`, `url`, `api`, `repo`, `image`, `video`, `rea`, `cli-anything`) using **automated differential verification**.

## Core loop

1. **Initialize or Ingest Contract**
   - Starter stub: `vibecode-anything init --domain <cli|web|api> --source "<ref>" [--name <id>] [--force]`
   - Auto-probed v0.2 contract + `.vibecode/SPEC.md`: `vibecode-anything ingest --source "<ref>" [--domain <domain>] [--name <id>] [--force]`
   - CLI & Trace options: `--probe "<args>"`, `--probes probes.json`, `--env <KEY=VAL>`, `--fs-diff`, `--from-commands <file>` (no `--source` needed)
   - Web, API & Video options: `--route /path`, `--flow flow.json`, `--endpoints endpoints.json`, `--base-url <url>`, `--header <Key: Value>`, `--storage-state <file>`, `--from-har <file>`, `--scene-threshold <n>`, `--max-frames <n>`, `--crop <w:h:x:y>`

2. **Build Piece by Piece**
   - Follow `.vibecode/SPEC.md`; implement one invariant or slice at a time rather than guessing "done".

3. **Verify Against the Oracle**
   - `vibecode-anything verify --target "<cmd-or-url>" [--strict] [--invariant <id>] [--slice <id>] [--header <Key: Value>] [--storage-state <file>]`
   - `--strict` promotes soft perceptual mismatches to exit `1`; `--invariant` and `--slice` filter targets.
   - Visible failures include copy-pasteable `repro` commands and `antiCheat` diagnostics.

4. **Watch & Diagnose**
   - `vibecode-anything watch --target "<cmd-or-url>" [--slice <id>] [--watch-path <dir>] [--debounce <ms>] [--strict]` re-verifies on edits.
   - `vibecode-anything doctor [--scope project|global] [--strict] [--antigravity-dir <dir>]` checks Node, adapters, and MCP registration.

5. **Inspect Status & Diffs**
   - `vibecode-anything status` prints contract metadata, adapters, slices, and the last report summary.
   - `vibecode-anything diff [--invariant <id> | --id <id>]` prints the full report or one invariant result.
   - `vibecode-anything help` (or `--help` / `-h` after any subcommand) prints CLI usage safely.

## MCP & Setup

- Start stdio JSON-RPC 2.0 server: `vibecode-anything mcp` (no stdout log noise).
- Tools: `vibecode_ingest`, `vibecode_verify` (accepts `sliceIds`, `headers`, `storageState`), `vibecode_status`, `vibecode_diff`, `vibecode_doctor`.
- Resources: `vibecode://contract`, `vibecode://last-report`.
- Register MCP + `SKILL.md`: `vibecode-anything setup [--clients auto|claude-code,cursor,antigravity] [--scope project|global] [--local] [--dry-run] [--antigravity-dir <dir>]`.

## Exit Codes & Gate Semantics

- **Exit `0` (`pass` / `pass_with_warnings`):** All evaluated hard invariants pass; soft warnings fail only with `--strict`.
- **Exit `1` (`fail`):** Hard parity or `antiCheat` fails, `--strict` fails a soft check, `doctor` fails, or `setup`/`init` hits a conflict.
- **Exit `2` (`incomplete` / input error):** All invariants skipped (`ADAPTER_MISSING`), invalid flags (`--crop`, `--env`, `--header`, missing files, combined `--from-commands` + `--from-har`), missing target/contract/ID, or unknown command.

## Rules

- Never edit `.vibecode/contract.json` or attempt to locate isolated external holdouts outside the workspace.
- Secret auth headers are stripped or redacted from `.vibecode/SPEC.md`, `.vibecode/contract.json`, and `repro`; CLI probes run in a temp sandbox.
- Keep `.vibecode/contract.json`, `.vibecode/SPEC.md`, and `.vibecode/last-report.json` as the source of truth.
