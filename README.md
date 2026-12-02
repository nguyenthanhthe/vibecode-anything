# vibecode-anything

> **Vibecode any app from a URL, CLI, repo, API, image, or video — piece by piece, differentially verified against an automated oracle at every step.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Coding agents (Claude Code, Cursor, Antigravity, Codex) can already write code fast. What they lack is **an automated Oracle** that knows whether what they vibecoded actually matches the reference behavior — especially outside toy web demos.

`vibecode-anything` closes that gap:

1. **Ingest** any reference (`CLI`, `URL`, `API`, `repo`, `image`, `video`, or external adapters like `rea` / `CLI-Anything`) into a machine-checkable `.vibecode/contract.json`.
2. **Build** incrementally with your favorite coding agent & workflow (`superpowers`, `SKILL.md`, etc.).
3. **Verify** with a **Differential Oracle** that replays golden traces against your new build and outputs an objective **Parity Score** + exact diffs until the gate passes.

---

## Why not just prompt Claude Code?

| Dimension | Raw Prompt + Ad-hoc Skills | `vibecode-anything` |
| :--- | :--- | :--- |
| **Input understanding** | Guesses layout/behavior from prose or screenshots | Captures **executable golden traces** in `.vibecode/contract.json` |
| **Definition of "Done"** | Agent self-grades (*"Looks good!"*) | **Differential Oracle** reports `14/15 checks pass · exact diff` |
| **Multi-tool chaos** | 10+ fragmented repos fighting over context | **1 shared contract**, thin adapters, zero context bloat |

---

## Quick Start

```bash
# Install globally or run via npx
npm install -g vibecode-anything

# 1. Ingest a reference into a v0.2 contract
vibecode-anything ingest --domain cli --source "node ./ref-cli.mjs" --force
vibecode-anything ingest --domain web --source "http://localhost:3000" --route / --route /tasks
vibecode-anything ingest --domain image --source ./mockup.png --force
vibecode-anything ingest --domain video --source ./frames/ --force

# 2. Run the differential oracle against your new build
vibecode-anything verify --target "node ./new-cli.mjs"
vibecode-anything verify --target "node ./new-cli.mjs" --strict   # soft mismatches fail too

# 3. Inspect status / one diff
vibecode-anything status
vibecode-anything diff --invariant inv-cli-help

# 4. Register MCP + SKILL.md for Claude Code / Cursor / Antigravity
vibecode-anything setup --clients auto --scope project
vibecode-anything setup --dry-run
```

### MCP server

`vibecode-anything mcp` speaks **newline-delimited JSON-RPC 2.0 over stdio** (never logs to stdout):

- **Tools:** `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`
- **Resources:** `vibecode://contract`, `vibecode://last-report`

---

## Domains & adapters

| Domain | Ingestor | Oracle | External adapter |
| :--- | :--- | :--- | :--- |
| `cli` / `script` | `--help` tree, subcommands, flags, negative probe, JSON schema capture | Exit code, stdout/stderr, JSON schema, `jsonPaths`, golden line diff | none |
| `web` / `url` | Routes + landmarks + optional recorded flow/network | `web_route`, `web_flow`, `web_network` | Playwright (optional; native `fetch` fallback) |
| `api` | OpenAPI/REST endpoints | JSON subset + schema | none |
| `repo` | Exported symbol scan | `repo_exports` | none |
| `image` | Dimensions, palette, layout regions | Hard dimensions/non-blank; soft SSIM, pixel diff, palette, region IoU | `sharp` (optional; pure-Node PNG works) |
| `video` | Scene keyframes or ordered PNG frame dir + `.srt/.vtt` | Monotone state-order DP + soft keyframe SSIM/motion IoU | `ffmpeg`/`ffprobe` (optional; frame dir works) |
| `rea` / `cli-anything` | Thin JSON contract importers | Reuses the same oracles | none |

Everything core is **zero-dependency** (Node built-ins only). Optional adapters degrade gracefully with `ADAPTER_MISSING` diagnostics and install/fallback hints.

---

## Roadmap

- [x] **v0.1.0-alpha:** Core `.vibecode/contract.json` schema, CLI skeleton, `cli` differential oracle, `SKILL.md`
- [x] **v0.2.0:** Multi-modal ingest/oracle support (`web`, `api`, `repo`, `image`, `video`), `rea` / `CLI-Anything` adapters, stdio MCP server, idempotent `setup`, and the A/B benchmark harness

---

## Benchmarks

The A/B protocol and runner live in [`benchmarks/`](benchmarks/PROTOCOL.md): 4 reference tasks across CLI, web, image, and video, comparing raw prompting against `vibecode-anything` on hard parity, soft score, false-done rate, iterations to gate, and wall-clock/token overhead.

```bash
node benchmarks/runner.mjs --list
node benchmarks/runner.mjs --prepare            # ingest each task's reference into benchmarks/golden/
node benchmarks/runner.mjs --results <dir>      # aggregate runs → benchmarks/summary.json + Markdown table
```

---

## Documentation

- [Idea One-Pager](docs/ideas/vibecode-anything.md)
- [System Architecture](docs/architecture.md)
- [Implementation Plan](docs/implementation-plan.md)
- [Benchmark Protocol](benchmarks/PROTOCOL.md)
- [Agent Skill](skills/vibecode-anything/SKILL.md)

## License

MIT
