# `vibecode-anything` Continuous Evolution Roadmap Queue

> **Queue Rules for Autonomous Cycles (`Neon` Orchestrator):**
> - Pick **only the top 1–2** unchecked `- [ ]` items per cycle.
> - Execute inside isolated `opencode` child worktrees (`--worktree new-child --base-branch master`, falling back to `antigravity` via `worker-stop` if `QuotaExceeded` occurs) with strictly non-overlapping file ownership.
> - Enforce strict erasable TypeScript (`npm run typecheck && npm run build && npm test`), audit every diff, and merge passing branches into `master` with full gate verification after every merge.
> - Mark completed items `- [x]` below, append a concise cycle entry to [`docs/evolution-log.md`](evolution-log.md), commit cleanly on `master`, and run `git push origin master` ONLY after `npm run typecheck && npm run build && npm test` pass 100%.
> - **NEVER** create git tags or GitHub releases without explicit user approval.

---

## Active Backlog (Prioritized)

- [ ] **Real-world Playwright live E2E adapter & sample test (auto-skipped cleanly if browser unavailable)**
  - **Scope:** Add a real Playwright E2E integration test (e.g. `test/playwright-e2e.test.ts`) exercising `ingest` (`web_route`, `web_flow`, `web_network`, bounding boxes) and `verify` against a local HTTP server using real Chromium when `playwright` / `playwright-core` + a browser binary can launch, and skipping cleanly via `{ skip: ... }` with zero uncaught errors or lingering processes when unavailable. Harden any real-Playwright selector, timeout, or cleanup edge cases discovered in `src/ingestors/web.ts` or `src/oracles/web.ts`.

- [ ] **Real `ffmpeg`/`ffprobe` video scene-diff E2E hardening & fixture tests**
  - **Scope:** Harden real `ffmpeg`/`ffprobe` CLI invocation, Windows/POSIX path handling, scene-filter stderr/timestamp parsing, and error diagnostics in `src/ingestors/video.ts` and `src/oracles/video.ts`. Add E2E fixture tests (synthesizing a tiny multi-scene test video via `ffmpeg -f lavfi` when `ffmpeg` + `ffprobe` are available, auto-skipping cleanly if absent, plus deterministic unit tests for real `ffmpeg`/`ffprobe` output parsing edge cases).

- [ ] **`vibecode-anything replay` / trace-caching for 3x faster re-verification during agent loops**
  - **Scope:** Add content-addressed / mtime-aware observation caching under `.vibecode/cache/` and a `replay` subcommand (`src/cli.ts`, MCP tool / docs parity kept 100%) so unchanged invariants or cached golden traces re-score rapidly without redundant process/render spawns, plus a timing test/benchmark demonstrating `>= 3x` speedup on repeated verify loops.

- [ ] **Additional domain ingestors/oracles (`audio`, `browser-extension`, `electron`/`desktop` via `CLI-Anything`)**
  - **Scope:** Add modular ingestors and differential oracles (with zero required runtime npm dependencies and graceful `ADAPTER_MISSING` fallbacks) covering `audio` waveform/PCM/transcript parity, `browser-extension` manifest & popup/content DOM parity, and `electron`/`desktop` automation bridged via `CLI-Anything`, with schema validation, unit tests, and updated `README.md` / `SKILL.md`.

- [ ] **Automated dogfooding benchmark: use `vibecode-anything` to verify a real multi-file clone end-to-end and record results**
  - **Scope:** Add an automated dogfooding benchmark harness under `benchmarks/` that constructs a realistic multi-file target app, runs the full `vibecode-anything` loop (`ingest` -> incremental `verify --slice` -> `diff` -> fix -> full `verify --strict` -> `status`), verifies slice gating & parity progression end-to-end, and records timing/iteration metrics cleanly.
