# vibecode-anything — Idea One-Pager

## Problem Statement
How might we enable any coding agent (Claude Code, Cursor, Antigravity, Codex) to vibecode **any type of software** from **any reference input** (URL, video, CLI, binary, or existing repo) through a **closed-loop Differential Verification Oracle**, without forcing developers to manually stitch together 10+ fragmented repositories?

## Recommended Direction
Build **`vibecode-anything`** as a **Differential Vibecode Engine** (`Ingest → .vibecode/contract.json → Build → Differential Oracle → Parity Gate`), positioned alongside `morluto/rea`, `erkamyaman/rust-anything`, and `HKUDS/CLI-Anything`:

1. **Executable Spec instead of Prose:** Rather than letting an agent guess from a prompt or static screenshots, `ingest` captures a machine-checkable behavioral contract (`.vibecode/contract.json`) containing golden I/O traces, DOM/network/state invariants, or CLI assertions.
2. **Differential Oracle instead of Self-Grading:** Rather than trusting the agent when it says *"Done!"*, `verify` runs the newly vibecoded target against the recorded behavioral contract and outputs an objective **Parity Score** (`flows passed`, `behavioral parity %`, `visual/structural diff`) with exact failure traces for the next fix loop.
3. **Thin Plugin Protocol instead of Mega-Repo:** `.vibecode/contract.json` acts as the universal interchange format. External viral tools (`rea` for binary reverse-engineering, `CLI-Anything` for desktop/app wrapping, `superpowers` for disciplined execution) plug in as **Ingestors** or **Oracles** without tight coupling or context bloat.

## Key Assumptions to Validate
- [ ] **Behavioral vs. Pixel Parity:** Separating hard behavioral parity (flows, API/CLI I/O, state transitions = 100% required) from soft visual similarity prevents infinite agent fix loops. Test on 3 real-world rebuilds (1 web app URL, 1 CLI tool, 1 interactive widget).
- [ ] **Zero-Friction Setup:** Power users will abandon the tool if setup takes >1 command. Validate `npx vibecode-anything setup` (auto-registering MCP + `SKILL.md`) works in <30s on Claude Code & Antigravity.
- [ ] **Measurable Improvement over Raw Prompting:** Benchmark 5 rebuild tasks with `Claude Code + superpowers` alone vs. `Claude Code + vibecode-anything` and measure first-pass parity score and human interventions needed.

## MVP Scope (2 Weeks)
**In Scope:**
- Unified `.vibecode/contract.json` schema (versioned, minimal, human-readable).
- **2 Ingestors:**
  1. `url`: Capture DOM structure, routes, network API calls, and interactive flows from a live URL.
  2. `cli`: Capture command help tree, exit codes, stdout/stderr, and JSON golden traces from any CLI binary/script.
- **2 Differential Oracles:**
  1. `web`: Replay golden user flows & assert behavioral + structural parity against the local dev server.
  2. `cli`: Replay golden command traces & diff exit codes, stdout, and JSON schema.
- **1-Command Agent Integration:** `vibecode-anything setup` + `SKILL.md` + lightweight MCP server (`ingest`, `verify`, `status`).

## Not Doing (and Why)
- **Not building our own LLM/coding agent** — Users already love Claude Code, Cursor, Antigravity, and Codex; we give their existing agent eyes and an oracle.
- **Not bundling `rea` or `CLI-Anything` source code** — We interoperate via `.vibecode/contract.json` adapters to avoid upstream breakage and bloat.
- **Not doing Video-to-Spec or Mobile ADB Oracle in v0.1** — High complexity and flakiness; ship rock-solid `url` + `cli` differential verification first, then add `video` and `mobile` in v0.2.
- **Not building a cloud SaaS/dashboard in v0.1** — Local-first, MIT-licensed CLI + MCP matches the exact developer trust model of `rea`, `rust-anything`, and `CLI-Anything`.

## Open Questions
- Should the Playwright/browser runner be an optional peer dependency (`npx playwright`) installed on demand for `url`/`web` tasks so the core CLI stays <1 MB? *(Lean: Yes.)*
- What is the cleanest parity threshold UX for agents? *(Lean: Hard fail on behavioral regressions; configurable warning threshold on visual delta.)*
