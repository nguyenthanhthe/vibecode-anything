# EGM Goldfish Review Synthesis — `v04-full-engine-spec.md`

> **Verdict:** **NO-GO as currently drafted.** Three independent fresh-context Goldfish reviewers (`implementation_readiness`, `design_critic`, `zoom_out`) found 6 Blockers and 4 Major Gaps.

---

## 1. Summary of Independent Goldfish Findings

### A. Strategic Scope Critique (`zoom_out`)
- **Misdiagnosed competitive gap:** `morluto/rea` wins on **ingestion & evidence depth** (turning opaque binaries/apps into zero-assumption specs), and `erkamyaman/rust-anything` wins on **workload replay + incremental fallback**, *not* by wrapping `claude -p` or `agy -p`.
- **Premature optimization & bloat:** `cache.ts` (`replay` by file mtime/SHA-256) risks false-green verification when transitive imports, env vars, or server state change, while LLM turns—not local CLI/image verify—dominate latency.
- **Cold-start cost:** Spawning a fresh `agy -p` / `claude -p` process per `slice × maxIterations` forces repeated full-repo discovery and burns user quota.

### B. Security, Correctness & Lifecycle Blockers (`design_critic`)
1. **Bypassable tamper check:** Hashing only `contract.json` and `SPEC.md` still lets a full-permission agent poison `.vibecode/cache/`, edit `run-state.json`, or hardcode stubs against visible `SPEC.md` probes (no unseen holdout invariants).
2. **Windows & process-tree fragility:** Passing prompts on CLI argv hits Windows `cmd.exe` 8,191-char limits and quoting bugs; Node timeouts do not kill spawned child trees (dev servers, Chromium).
3. **Cross-slice regression blind spot:** Skipping already-green slices during later edits allows silent regressions; no pre-iteration snapshot/rollback exists.
4. **Missing target lifecycle:** No `build` / `start` / `ready` / `stop` hooks or dynamic port allocation for `web` / `api` targets between edits.

### C. Implementation Readiness Blockers (`implementation_readiness`)
1. Missing exact schemas for `run-state.json`, `history.json`, `cache/` entries, and `SPEC.md` deterministic mapping from `ContractV02` invariant types.
2. Flag & error-code drift against existing codebase (`cli.ts:34` uses `--target`, spec wrote `--target-dir`; `types.ts` `ErrorCode` lacks `QUOTA_EXCEEDED`, `TAMPER_DETECTED`, `AGENT_TIMEOUT`).
3. Missing `mock:<script>` adapter contract, numeric exit codes for `run`, and image embedding rules (`data:` URI vs relative paths) for `html-report.ts`.

---

## 2. Two Concrete Paths Forward

### Path 1: `zoom_out` Pivot — Deep `ingest` + `SPEC.md` + `report.html` (Cut `run` & `cache.ts`)
- **Scope:**
  1. **Deep Stateful `ingest` (`rea`-grade):** Multi-step form/state crawler for Web, systematic subcommand/flag/negative-input fuzzer for CLI, and **holdout assertions** kept in `contract.json` (not exposed verbatim in `SPEC.md`).
  2. **Zero-Assumption `SPEC.md` (`spec-writer.ts`):** Deterministic formatter mapping `ContractV02` + observed traces into EGM `re-implementation-standard.md` sections (`APIs`, `Schemas`, `State Transitions`, `Errors`, `Slices`).
  3. **Standalone Visual Proof (`report.html`):** Offline HTML5 report with interactive Before/After slider, pixel-diff heatmap toggle, and unified CLI/API diffs.
- **Trade-offs:** Eliminates subprocess fragility, quota burn, and tamper surface; relies on the user's active IDE/MCP agent (`Antigravity`, `Claude Code`, `Cursor`) to drive edits.
- **Failure Conditions:** Fails to satisfy users who explicitly expect a headless one-command `vibecode-anything run` CLI that writes code without an IDE open.

### Path 2: Hardened Option A — Keep `run` Subprocess Loop & Resolve All 10 Blockers
- **Scope:** Everything in Path 1 **plus** a hardened `run` orchestrator and `agent-adapter.ts`:
  - Prompt transport strictly via stdin/prompt-file (never CLI argv).
  - External/tamper-resistant state & holdout invariants + pre-iteration workspace snapshot/rollback on regression.
  - Explicit target lifecycle (`--build`, `--start`, `--ready-url`) + OS process-tree termination.
  - Complete schemas for `run-state.json`, `history.json`, `--target` alignment, `mock:<script>` contract, and `ErrorCode` updates (while still cutting premature `cache.ts` unless proven necessary).
- **Trade-offs:** Delivers the one-command `vibecode-anything run` UX comparable to `rust-anything` autonomous loops, at the cost of higher implementation complexity and external CLI coupling (`agy`/`claude`/`codex`/`opencode`).
- **Failure Conditions:** Fails if vendor CLIs change headless flags/exit codes, or if `slices × maxIterations` cold-start token usage exceeds user quota limits.
