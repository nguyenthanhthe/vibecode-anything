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
vibecode-anything ingest --domain web --source "http://localhost:3000" --route / --route /tasks --force
vibecode-anything ingest --domain image --source ./mockup.png --force
vibecode-anything ingest --domain video --source ./frames/ --force

# 2. Run the differential oracle against your new build
vibecode-anything verify --target "node ./new-cli.mjs"
vibecode-anything verify --target "node ./new-cli.mjs" --strict   # soft mismatches fail too
vibecode-anything verify --target "node ./new-cli.mjs" --slice inv-cli-help   # verify one incremental slice

# 3. Re-verify automatically when a target or its source changes
vibecode-anything watch --target "node ./new-cli.mjs" --watch-path ./src --debounce 250

# 4. Inspect status / one diff
vibecode-anything status
vibecode-anything diff --invariant inv-cli-help

# 5. Check the environment (Node, adapters, optional CLIs, MCP registration)
vibecode-anything doctor
vibecode-anything doctor --strict   # warnings become exit 1

# 6. Register MCP + SKILL.md for Claude Code / Cursor / Antigravity
vibecode-anything setup --clients auto --scope project
vibecode-anything setup --dry-run
```

### MCP server

`vibecode-anything mcp` speaks **newline-delimited JSON-RPC 2.0 over stdio** (never logs to stdout):

- **Tools:** `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`
- **Resources:** `vibecode://contract`, `vibecode://last-report`
- `vibecode_verify` also accepts `sliceIds` for incremental slice verification; `vibecode_status` reports a slice summary from the contract.

---

## Examples

Copy-pasteable, zero-dependency walkthroughs live in [`examples/`](examples/README.md) (each runs in `os.tmpdir()` and cleans up automatically):

```bash
node examples/01-cli-rebuild/run.mjs        # CLI ingest -> broken build fails (exit 1) -> diff -> fixed passes (exit 0)
node examples/02-web-image-rebuild/run.mjs  # Web HTTP fallback + pure-Node PNG soft-warn vs --strict + diff PNG
```

- [Example 01 — CLI Rebuild (`invoice-cli`)](examples/01-cli-rebuild/README.md)
- [Example 02 — Web & Image Rebuild (`StatusPulse`)](examples/02-web-image-rebuild/README.md)

---

## CLI Reference

| Command | Purpose | Flags & Options |
| :--- | :--- | :--- |
| `init` | Create a starter v0.1-compatible `.vibecode/contract.json` | `--domain`, `--source`, `--name`, `--force` |
| `ingest` | Probe a reference and write a v0.2 `.vibecode/contract.json` | `--source`, `--domain`, `--name`, `--force`, `--probe` (repeatable), `--probes <file.json>`, `--route` (repeatable), `--flow <file.json>`, `--endpoints <file.json>`, `--base-url <url>`, `--scene-threshold <n>`, `--max-frames <n>` |
| `verify` | Run the differential oracle and write `.vibecode/last-report.json` | `--target <cmd-or-url>`, `--strict`, `--invariant <id>` (repeatable), `--slice <id>` (repeatable) |
| `watch` | Re-run verification when watched paths change | `--target <cmd-or-url>`, `--slice <id>` (repeatable), `--watch-path <dir>` (repeatable), `--debounce <ms>`, `--strict`, `--invariant <id>` (repeatable) |
| `status` | Show contract metadata, adapter availability, slice summary, and last report summary | (no required flags) |
| `diff` | Print the full last result (or one invariant result) from `.vibecode/last-report.json` | `--invariant <id>`, `--id <id>` |
| `doctor` | Report environment health: Node, optional adapters, optional CLIs, and MCP registration | `--scope <project\|global>`, `--strict`, `--antigravity-dir <dir>` |
| `mcp` | Start the newline-delimited JSON-RPC 2.0 stdio MCP server | (no required flags) |
| `setup` | Idempotently merge MCP config and install `SKILL.md` for coding agents | `--clients <auto\|claude-code,cursor,antigravity>`, `--scope <project\|global>`, `--local`, `--dry-run`, `--antigravity-dir <dir>` |
| `help` | Print CLI usage summary (also `--help` / `-h` after any subcommand) | `--help`, `-h` |

**Exit codes:** `0` = command succeeded or parity gate `pass` / `pass_with_warnings`; `1` = parity gate `fail`, existing contract without `--force` on `init`, or setup config error; `2` = missing/invalid target or contract, missing required adapter (`incomplete` gate), missing `diff` invariant ID, or unknown command.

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
- [x] **v0.3.0:** Incremental slice tracking in .vibecode/contract.json, watch mode, environment doctor, and 100% TypeScript test/benchmark suite

---

## Benchmarks

Run the self-contained offline mutation & coverage suite (generates contracts + injects subtle regressions across CLI, web, image, and video):

```bash
node benchmarks/run.ts                          # print Markdown coverage & subtle-bug tables
node benchmarks/run.ts --json                   # emit machine-readable benchmark JSON
```

The A/B agent evaluation protocol and golden/results aggregator live in [`benchmarks/PROTOCOL.md`](benchmarks/PROTOCOL.md):

```bash
node benchmarks/runner.ts --list
node benchmarks/runner.ts --prepare             # ingest each task's reference into benchmarks/golden/
node benchmarks/runner.ts --results <dir>       # aggregate runs → benchmarks/summary.json + Markdown table
```

---

## Documentation

- [Examples Index](examples/README.md)
- [Idea One-Pager](docs/ideas/vibecode-anything.md)
- [System Architecture](docs/architecture.md)
- [Implementation Plan](docs/implementation-plan.md)
- [Benchmark Protocol](benchmarks/PROTOCOL.md)
- [Agent Skill](skills/vibecode-anything/SKILL.md)

## License

MIT
