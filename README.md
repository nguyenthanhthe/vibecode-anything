<div align="center">

<img src="assets/logo.png" width="92" alt="vibecode-anything logo" />

# vibecode-anything

### Vibecode any app from a URL, CLI, repo, API, image, or video — verified against an automated oracle at every step.

**See an app or behavior you want to rebuild. Capture executable golden traces. Iterate until the differential oracle passes.**

[![GitHub stars](https://img.shields.io/github/stars/nguyenthanhthe/vibecode-anything?style=flat-square&logo=github)](https://github.com/nguyenthanhthe/vibecode-anything/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-100%25-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Runtime Dependencies](https://img.shields.io/badge/dependencies-0%20runtime-111111?style=flat-square)](package.json)
[![Subtle Bugs Caught](https://img.shields.io/badge/oracle%20accuracy-23%2F23%20(100%25)-16a34a?style=flat-square)](#benchmarks)

[Quick Start](#quick-start) · [How It Works](#how-it-works) · [What You Can Verify](#what-you-can-verify) · [Examples](#examples) · [Benchmarks](#benchmarks) · [CLI Reference](#cli-reference) · [FAQ](#faq)

<code>npx vibecode-anything setup</code>

<br/><br/>

<img src="assets/demo.gif" width="840" alt="vibecode-anything agent session differential verification demo" />

</div>

> [!IMPORTANT]
> **Local-first & sandbox-safe:** All probing, rendering, and differential checks run locally on your machine using Node built-ins. CLI ingest probes run inside an isolated temporary sandbox so reference commands never mutate your working directory.

> [!TIP]
> **Coding agents:** Point your agent at [`skills/vibecode-anything/SKILL.md`](skills/vibecode-anything/SKILL.md) or connect over stdio MCP with `vibecode-anything mcp` for the full ingest → slice-verify → diff → pass loop.

---

Coding agents can already write code fast. What they lack is **an automated Oracle** that knows whether what they vibecoded actually matches the reference behavior — especially when a broken build still returns HTTP `200`, exits `0` with valid JSON, or matches image dimensions at `360×240`.

`vibecode-anything` captures executable behavior into a machine-checkable `.vibecode/contract.json`, lets your agent build incrementally slice by slice, and scores every change with an objective **Parity Gate** and exact diffs.

## Quick Start

Paste this into your coding agent:

```text
Install vibecode-anything with npm i -g vibecode-anything, then run vibecode-anything setup.
Ingest the reference into .vibecode/contract.json and iterate slice by slice until vibecode-anything verify --strict passes.
```

### Connect your agent (MCP + Skill)

Install globally and register MCP + `SKILL.md` for Claude Code, Cursor, or Antigravity:

```bash
npm install -g vibecode-anything
vibecode-anything setup --clients auto --scope project
vibecode-anything setup --dry-run
vibecode-anything doctor              # verify Node, optional adapters, and MCP registration
vibecode-anything doctor --strict     # promote optional adapter/MCP warnings to exit 1
```

`vibecode-anything mcp` speaks **newline-delimited JSON-RPC 2.0 over stdio** (zero stdout log noise):

- **Tools:** `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`
- **Resources:** `vibecode://contract`, `vibecode://spec`, `vibecode://last-report`, `vibecode://report`
- **Incremental slices & holdouts:** `vibecode_verify` accepts `sliceIds`, `useCache`, and `noReport`; `vibecode_status` includes a per-slice progress summary; `vibecode://spec` serves `.vibecode/SPEC.md`; `vibecode://report` serves `.vibecode/report.html`; and isolated holdouts stay hidden from MCP reads.

### Use from the terminal (CLI)

```bash
# 1. Ingest a reference into .vibecode/contract.json + .vibecode/SPEC.md (+ hidden holdouts)
vibecode-anything ingest --domain cli --source "node ./ref-cli.ts" --force
vibecode-anything ingest --domain web --source "http://localhost:3000" --route / --crawl-depth 2 --holdout-route /admin --force
vibecode-anything ingest --domain image --source ./mockup.png --force
vibecode-anything ingest --domain video --source ./frames/ --force

# 2. Run the differential oracle against your new build (auto-generates .vibecode/report.html)
vibecode-anything verify --target "node ./new-cli.ts"
vibecode-anything verify --target "node ./new-cli.ts" --strict --cache         # soft fail + SHA-256 replay cache
vibecode-anything verify --target "node ./new-cli.ts" --slice cli-core         # verify one incremental slice

# 3. Or run a closed-loop fresh-context agent build until 100% parity
vibecode-anything run --target "node ./new-cli.ts" --agent claude --max-iterations 5

# 4. Re-verify automatically on edit or regenerate the HTML visual proof report
vibecode-anything watch --target "node ./new-cli.ts" --watch-path ./src --debounce 250
vibecode-anything report --out .vibecode/report.html

# 5. Inspect contract status or one invariant diff
vibecode-anything status
vibecode-anything diff --invariant inv-cli-help
```

## How It Works

```mermaid
flowchart LR
  Ref["Reference<br/>CLI · Web · API · Repo · Image · Video"] -->|"ingest"| Contract[".vibecode/contract.json<br/>Hard & Soft Invariants + Slices"]
  Contract --> Agent["Coding Agent<br/>Builds Slice by Slice"]
  Agent -->|"verify / watch"| Oracle["Differential Oracle<br/>Hard 100% · Soft / --strict"]
  Oracle -->|"fail -> diff"| Agent
  Oracle -->|"pass"| Gate["Parity Gate Exit 0"]
```

**What counts as done.** Behavior, not vibes. `ingest` records executable golden traces, DOM landmarks, API schemas, exported symbols, visual layout regions, and video keyframes into `.vibecode/contract.json`. Your rebuild is done only when the differential oracle verifies parity against the contract.

**Why not just prompt a coding agent?**

| Dimension | Raw Prompt + Ad-hoc Checks | `vibecode-anything` |
| :--- | :--- | :--- |
| **Input understanding** | Guesses layout/behavior from prose or screenshots | Captures **executable golden traces** in `.vibecode/contract.json` |
| **Definition of "Done"** | Agent self-grades (*"Looks good!"*) | **Differential Oracle** reports `14/15 checks pass · exact diff` |
| **Multi-tool chaos** | Fragmented scripts fighting over context | **1 shared contract**, thin adapters, zero context bloat |

**Two-tier parity gate.** Hard invariants (exit codes, golden stdout/stderr, JSON schemas, DOM landmarks, image dimensions, monotonic video state order) must pass 100% (`exit 1` on failure). Soft perceptual invariants (SSIM, pixel diff ratio, color palette, XY-cut region IoU, motion IoU) emit warnings by default (`exit 0`) and become hard gate failures under `--strict` (`exit 1`). If every evaluated invariant is skipped (`ADAPTER_MISSING`), the gate returns `incomplete` (`exit 2`).

**Zero-Assumption Spec & hidden holdouts.** Unless `--no-spec` is passed, `ingest` compiles a deterministic `.vibecode/SPEC.md` (also exposed via the `vibecode://spec` MCP resource) capturing every visible invariant, default, schema, and layout rule while omitting unseen edge cases. Negative/boundary probes and explicit `--holdout-route` paths are isolated in external holdout storage, excluded from `.vibecode/contract.json` and `vibecode://contract`, and evaluated automatically during `verify` with failure details redacted by default (inspectable locally only via CLI `--reveal-holdouts`, never exposed via MCP).

**Incremental slices & watch mode.** Multi-invariant contracts group checks into deterministic dependency-ordered slices. Use `--slice <id>` to focus verification on one unit at a time while tracking slice completion in `.vibecode/contract.json` (preserving holdouts), or run `vibecode-anything watch` to debounce file edits and surface `newlyFixed` / `newlyBroken` transitions live.

**Zero runtime dependencies.** Core CLI, pure-Node PNG codec, SSIM/YIQ/dHash/XY-cut layout engine, monotone video DP aligner, file watcher, doctor diagnostics, and JSON-RPC 2.0 MCP server run on Node.js built-ins alone. Optional adapters (`Playwright`, `sharp`, `ffmpeg`/`ffprobe`) plug in automatically and degrade cleanly with `ADAPTER_MISSING` hints when absent.

## What You Can Verify

| Domain | Status | Ingestor | Differential Oracle | Optional Adapter / Fallback |
| :--- | :---: | :--- | :--- | :--- |
| `cli` / `script` | Verified | `--help` tree, subcommands, flags, negative probe, JSON schema capture | Exit code, stdout/stderr, JSON schema, `jsonPaths`, golden line diff | None (Node built-in) |
| `web` / `url` | Verified | Routes + HTML landmarks + optional recorded flow & network trace | `web_route`, `web_flow`, `web_network` | `Playwright` optional (native `fetch` fallback) |
| `api` | Verified | OpenAPI 3.x / Swagger 2.0 & REST endpoints | Status, JSON subset, JSON schema | None (native `fetch`) |
| `repo` | Verified | Exported symbol scan | `repo_exports` | None (Node built-in) |
| `image` | Verified | Dimensions, palette, XY-cut layout regions | Hard dimensions/non-blank; soft SSIM, pixel diff PNG, palette, region IoU | `sharp` optional (pure-Node PNG built-in) |
| `video` | Verified | Scene keyframes or ordered PNG frame dir + `.srt`/`.vtt` | Monotone state-order DP + soft keyframe SSIM/motion IoU | `ffmpeg`/`ffprobe` optional (frame dir works) |
| `rea` / `cli-anything` | Verified | Thin JSON contract importers | Reuses the same multi-modal oracles | None (JSON bridge) |

## Examples

Self-contained, offline, zero-dependency walkthroughs live in [`examples/`](examples/README.md). Each runner executes inside an isolated `os.tmpdir()` workspace and cleans up on exit so `.vibecode/` is never left in the repository:

```bash
node examples/01-cli-rebuild/run.ts        # CLI ingest -> broken build fails (exit 1) -> diff -> fixed passes (exit 0)
node examples/02-web-image-rebuild/run.ts  # Web HTTP fallback + pure-Node PNG soft-warn vs --strict + diff PNG
node examples/03-gron-cli-rebuild/run.ts   # Real-world gron CLI rebuild -> external holdout redaction -> deterministic SPEC.md
```

| Walkthrough | Domains | What It Proves |
| :--- | :--- | :--- |
| [Example 01 — CLI Rebuild (`invoice-cli`)](examples/01-cli-rebuild/README.md) | `cli` | Catches a dropped `qty` multiplier that still exits `0` with valid JSON keys, inspects the exact diff, and verifies the fixed rebuild (`100%` hard parity). |
| [Example 02 — Web & Image Rebuild (`StatusPulse`)](examples/02-web-image-rebuild/README.md) | `web`, `image` | Catches missing `<nav>` / `<table>` / `<title>` on HTTP `200` routes via `fetch` fallback, then compares default soft-warn (`exit 0`) vs `--strict` (`exit 1`) + pixel-diff PNG. |
| [Example 03 — Real-World `gron` CLI Rebuild (`gron-cli`)](examples/03-gron-cli-rebuild/README.md) | `cli` | Rebuilds `gron` + `--ungron` against isolated external holdout probes, verifies byte-for-byte deterministic `.vibecode/SPEC.md`, redacts failing holdouts, and proves `100%` strict parity. |

## Benchmarks

Run the self-contained differential mutation & coverage suite (`node benchmarks/run.ts`) across all 5 domains (`cli`, `web`, `image`, `video`, `api`):

| Domain | Tasks / Mutants | Naive Baseline Caught | `vibecode-anything` Oracle Caught |
| :--- | :---: | :---: | :---: |
| `cli` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `web` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `image` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `video` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `api` | 3 | 0 / 3 (0.0%) | **3 / 3 (100.0%)** |
| **Total** | **23** | **0 / 23 (0.0%)** | **23 / 23 (100.0%)** |

```bash
node benchmarks/run.ts                          # print Markdown coverage & subtle-bug tables
node benchmarks/run.ts --json                   # emit machine-readable benchmark JSON
```

The A/B agent evaluation protocol and golden/results aggregator live in [`benchmarks/PROTOCOL.md`](benchmarks/PROTOCOL.md):

```bash
node benchmarks/runner.ts --list
node benchmarks/runner.ts --prepare             # ingest each task's reference into benchmarks/golden/
node benchmarks/runner.ts --results <dir>       # aggregate runs -> benchmarks/summary.json + Markdown table
```

## CLI Reference

| Command | Purpose | Flags & Options |
| :--- | :--- | :--- |
| `init` | Create a starter v0.1-compatible `.vibecode/contract.json` | `--domain`, `--source`, `--name`, `--force` |
| `ingest` | Probe a reference and write `.vibecode/contract.json`, `.vibecode/SPEC.md`, and isolated holdouts | `--source`, `--domain`, `--name`, `--force`, `--no-spec`, `--probe` (repeatable), `--probes <file.json>`, `--route` (repeatable), `--crawl-depth <1-3>`, `--holdout-route <path>` (repeatable), `--flow <file.json>`, `--endpoints <file.json>`, `--base-url <url>`, `--scene-threshold <n>`, `--max-frames <n>`, `--crop <w:h:x:y>`, `--env <KEY=VAL>` (repeatable), `--fs-diff`, `--header <Key: Value>` (repeatable), `--storage-state <file>`, `--from-commands <file>`, `--from-har <file>` |
| `verify` | Run the differential oracle and write `.vibecode/last-report.json` + `.vibecode/report.html` | `--target <cmd-or-url>`, `--strict`, `--invariant <id>` (repeatable), `--slice <id>` (repeatable), `--reveal-holdouts`, `--no-report`, `--cache`, `--header <Key: Value>` (repeatable), `--storage-state <file>` |
| `run` | Autonomous fresh-context slice loop until parity passes or safe stop | `--target <cmd-or-url>`, `--source <ref>`, `--domain <domain>`, `--agent <auto\|claude\|codex\|agy\|opencode\|mock:script>`, `--max-iterations <n>`, `--max-minutes <m>`, `--slice <id>` (repeatable), `--strict`, `--dry-run`, `--force`, `--no-report`, `--cache`, `--header <Key: Value>` (repeatable), `--storage-state <file>` |
| `report` | Generate self-contained visual proof report (`.vibecode/report.html`) | `--out <file>` |
| `watch` | Re-run verification when watched paths change | `--target <cmd-or-url>`, `--slice <id>` (repeatable), `--watch-path <dir>` (repeatable), `--debounce <ms>`, `--strict`, `--invariant <id>` (repeatable) |
| `status` | Show contract metadata, adapter availability, slice summary, and last report summary | (no required flags) |
| `diff` | Print the full last result (or one invariant result) from `.vibecode/last-report.json` | `--invariant <id>`, `--id <id>` |
| `doctor` | Report environment health: Node, optional adapters, optional CLIs, and MCP registration | `--scope <project\|global>`, `--strict`, `--antigravity-dir <dir>` |
| `mcp` | Start the newline-delimited JSON-RPC 2.0 stdio MCP server | (no required flags) |
| `setup` | Idempotently merge MCP config and install `SKILL.md` for coding agents | `--clients <auto\|claude-code,cursor,antigravity>`, `--scope <project\|global>`, `--local`, `--dry-run`, `--antigravity-dir <dir>` |
| `help` | Print CLI usage summary (also `--help` / `-h` after any subcommand) | `--help`, `-h` |

**Exit codes:** `0` = command succeeded or parity gate `pass` / `pass_with_warnings`; `1` = parity gate `fail`, existing contract without `--force` on `init`, `doctor` check failure (or warning with `--strict`), or setup config error; `2` = missing/invalid target or contract, missing required adapter (`incomplete` gate), missing `diff` invariant ID, or unknown command.

---

## FAQ

<details>
<summary><strong>Which coding agents work with vibecode-anything?</strong></summary>

Any agent that supports local stdio MCP servers or agent skills. `vibecode-anything setup` automatically registers MCP configs and installs `SKILL.md` for Claude Code, Cursor, and Antigravity; other clients (such as OpenCode or Codex) can run `vibecode-anything mcp` directly or invoke the CLI.

</details>

<details>
<summary><strong>Do I need Playwright, sharp, or ffmpeg installed?</strong></summary>

No. Core CLI, API, repo, HTTP fallback web verification, pure-Node PNG encoding/decoding + SSIM/layout comparison, and frame-directory video verification work with zero external dependencies. Installing `Playwright`, `sharp`, or `ffmpeg`/`ffprobe` unlocks full interactive browser flows (`web_flow` / `web_network`), non-PNG formats (JPEG/WebP), and raw `.mp4`/`.mov` scene extraction. Run `vibecode-anything doctor` to check what is available.

</details>

<details>
<summary><strong>How does --strict differ from default verify mode?</strong></summary>

By default, hard invariants must pass 100% (`exit 1` if any fail) while soft perceptual/layout invariants warn (`exit 0`, `pass_with_warnings`). Passing `--strict` promotes soft mismatches into hard gate failures (`exit 1`).

</details>

<details>
<summary><strong>How do --slice and watch speed up agent build loops?</strong></summary>

Contracts group invariants into dependency-ordered slices. Passing `--slice <id>` verifies only the target slice and records its progress in `.vibecode/contract.json`, while `watch` debounces filesystem edits and reports `newlyFixed` and `newlyBroken` transitions on every save.

</details>

<details>
<summary><strong>Does vibecode-anything upload my code or targets anywhere?</strong></summary>

No. All ingestion, sandboxing, differential verification, image diffing, and MCP serving run 100% locally.

</details>

## Roadmap

- [x] **v0.1.0-alpha:** Core `.vibecode/contract.json` schema, CLI skeleton, `cli` differential oracle, `SKILL.md`
- [x] **v0.2.0:** Multi-modal ingest/oracle support (`web`, `api`, `repo`, `image`, `video`), `rea` / `CLI-Anything` adapters, stdio MCP server, idempotent `setup`, and the A/B benchmark harness
- [x] **v0.3.0:** 100% strict TypeScript codebase (`src/`, `test/`, `benchmarks/`, `examples/`), incremental slice tracking, `watch` mode, and `doctor` diagnostics
- [x] **v0.4.0:** Deterministic `.vibecode/SPEC.md`, external holdout vault + anti-cheat gate, closed-loop `run` orchestrator, SHA-256 `--cache`, and self-contained `.vibecode/report.html` visual proof

## Documentation

- [Examples Index](examples/README.md)
- [Idea One-Pager](docs/ideas/vibecode-anything.md)
- [System Architecture](docs/architecture.md)
- [Implementation Plan](docs/implementation-plan.md)
- [Benchmark Protocol](benchmarks/PROTOCOL.md)
- [Agent Skill](skills/vibecode-anything/SKILL.md)
- [Roadmap Queue](docs/roadmap-queue.md) & [Evolution Log](docs/evolution-log.md)

## License

[MIT](LICENSE)
