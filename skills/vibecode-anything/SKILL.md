---
name: vibecode-anything
description: Differential vibecoding workflow — ingest any reference into .vibecode/contract.json, build incrementally, and verify hard/soft parity with an automated oracle at every step. Use when cloning, rebuilding, or porting CLI, web, API, repo, image, or video behavior.
---

# vibecode-anything

Use this skill whenever the user wants to rebuild, clone, port, or vibecode software against a reference (CLI, URL, API, repo, image, video, or an imported REA/CLI-Anything contract) with **automated differential verification**.

## Core loop

1. **Ingest / Initialize Contract**
   - Check for `.vibecode/contract.json`. If missing, ingest the reference before writing application code:
   - `vibecode-anything ingest --domain <cli|web|image|video|api|repo|rea|cli-anything> --source "<ref>" --force`
   - CLI probes: add `--probe "<args>"` or `--probes probes.json`. Web: `--route /path`, `--flow flow.json`. API: `--endpoints endpoints.json`, `--base-url ...`. Video: file path or ordered keyframe directory; optional `.srt/.vtt` sidecar.

2. **Build Piece by Piece**
   - Implement one invariant or flow at a time.
   - Do not claim "done" based on intuition; the oracle decides.

3. **Verify Against the Oracle**
   - `vibecode-anything verify --target "<command-or-url>"` after each slice.
   - `--strict` turns soft perceptual mismatches into gate failures (exit 1).
   - `--invariant <id>` focuses on one invariant while debugging.
   - Inspect `gate`, `hard`, `soft`, `results[].failures`, and `results[].diff`; fix until the gate passes.

4. **Inspect / Diff**
   - `vibecode-anything status` shows contract metadata, adapter availability, and last report summary.
   - `vibecode-anything diff --invariant <id>` returns the full last result for one invariant.

## MCP mode

- Start server: `vibecode-anything mcp` (newline-delimited JSON-RPC 2.0 over stdio, no stdout noise).
- Tools: `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`.
- Resources: `vibecode://contract`, `vibecode://last-report`.
- Register for agents: `vibecode-anything setup [--clients auto|claude-code,cursor,antigravity] [--scope project|global] [--local] [--dry-run]`.

## Gate semantics

- **Hard** invariants must pass 100% (exit 1 on failure).
- **Soft** invariants warn by default; `--strict` or `softGateMode: "fail"` makes them gate failures.
- **Incomplete** (no evaluated invariants / missing adapters) is exit 2, not success.
- `ADAPTER_MISSING` makes an invariant `skipped` with an install/fallback hint; add a native fallback (e.g., keyframe dir for video, HTTP fallback for web) when possible.

## Rules

- Never weaken or delete invariants in `.vibecode/contract.json` to make a failing build pass.
- Never probe CLI references in the user's workspace; ingestor probes run in a temp sandbox.
- Keep `.vibecode/contract.json` and `.vibecode/last-report.json` as the shared source of truth; commit the contract, not ephemeral cache diffs unless useful.
