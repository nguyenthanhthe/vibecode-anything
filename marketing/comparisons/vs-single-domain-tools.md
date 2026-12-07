# Honest Comparison: `vibecode-anything` vs. Single-Domain Tools

`vibecode-anything` is not a replacement for every testing framework. If a single-domain tool already fits your workflow and you review tests yourself, keep using it. This comparison spells out where single-domain tools are simpler versus where a multi-domain differential contract + external holdout vault pays for itself (reproducible via `node benchmarks/run.ts` and `examples/02-web-image-rebuild/`).

---

## 1. Side-by-Side Matrix

| Dimension | Playwright / Cypress Only | OpenAPI / Schema Validators Only | Pixel-Diff Snapshot Tools Only | `vibecode-anything` `v0.5.0` |
| :--- | :--- | :--- | :--- | :--- |
| **Primary scope** | Browser DOM & flows | HTTP request/response schemas | Rendered image pixel diffs | **8 core domains** (`cli`, `test`, `android`, `web`, `image`, `video`, `api`, `repo`) + **21 ingest formats** |
| **Test source** | Hand-written `.spec.ts` in repo | Hand-maintained OpenAPI spec | Golden PNGs in repo | **Live-probed golden traces + static spec/test import** (`--from-tests`, `--from-har`, `--from-commands`) |
| **Holdouts isolated from AI?** | No (agent can read/edit tests) | No (spec lives in workspace) | No | **Yes** (`~/.vibecode-vault/` outside workspace, redacted in MCP & default CLI) |
| **Anti-cheat / tamper guard** | None | None | None | **`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `CONTRACT_TAMPERED`** |
| **Autonomous agent repair loop** | Custom scripting | Custom scripting | Custom scripting | **Built-in Goldfish `run`** (`claude`, `codex`, `agy`, `opencode`, `mock:`) + `10` stdio MCP tools |
| **Runtime dependencies** | Heavy browser + runner tree | Validator + parser deps | Native image libs (`sharp`, `pixelmatch`) | **`0` runtime dependencies** (Node.js `>=20` built-ins; optional adapters degrade cleanly) |
| **Exporters** | Playwright report | OpenAPI tools | Diff PNGs | **`12` exporters** (`export-tests`, `export-openapi`, `export-client`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`, etc.) |

---

## 2. When a Single-Domain Tool Is Enough

Use the simpler single-domain tool directly when:
- **You only write human-authored browser E2E tests** in a mature frontend codebase with no autonomous agent loop (`Playwright` alone is direct and has a large plugin ecosystem).
- **You only need API contract linting** during API design (`Spectral` / `oasdiff` without differential behavioral verification or CLI/UI checks).
- **You only run a single language's unit test suite** with zero cross-boundary dependencies (`node --test`, `vitest`, or `pytest` directly).

---

## 3. When `vibecode-anything` Wins

Use `vibecode-anything` when:
1. **An AI agent is rebuilding or refactoring a multi-surface app** (e.g., CLI + HTTP API + Web UI + Android APK) and you want one contract verified via `--target-map` (`web=http://localhost:3000`, `cli=./bin/app`).
2. **You need parity across boundaries single tools miss:** For example, catching an HTTP `200` API response that returns the wrong field type (`wrongFieldType`) or ignores a query filter (`ignoreQueryFilter`), a CLI that exits `0` with valid JSON keys while dropping a multiplier (`examples/01-cli-rebuild/`), or a `360x240` image that passes dimension checks while dropping half its layout (`SSIM` + `XY-Cut IoU` in `examples/02-web-image-rebuild/`).
3. **You need verifiable agent guardrails:** You want `--affected` git-impact selection, `--mode structural|functional|reskin`, `diagnose --brief` 3x3 spatial heatmaps, `flake --target <cmd-or-url> --runs 3` nondeterminism triage, and external `~/.vibecode-vault/` holdouts that an agent cannot read or weaken.
4. **You want zero-dep CI portability:** Run `export-tests` (`node-test`, `vitest`, `pytest`, `shell`, `playwright`) or `export-ci` (`github-actions`, `gitlab-ci`, `makefile`) to emit standalone artifacts with secrets and holdouts stripped.

---

## 4. Benchmark Evidence (`node benchmarks/run.ts`)

Across `18` tasks and `80` invariants (`128` injected subtle mutants), a naive smoke baseline catches **`0 / 128` (`0.0%`)**, while `vibecode-anything` catches **`128 / 128` (`100.0%`)**:
- `cli`: `15 / 15`
- `web`: `12 / 12`
- `image`: `5 / 5`
- `video`: `5 / 5`
- `api`: `58 / 58`
- `repo`: `5 / 5`
- `anticheat`: `19 / 19`
- `holdout`: `6 / 6`
- `sandbox` (`--fs-diff`): `3 / 3`

See [Benchmark Runner](../../benchmarks/run.ts) and [Benchmark Protocol](../../benchmarks/PROTOCOL.md) to run and inspect every mutant locally.

---

## 5. When vibecode-anything Does Not Fit (Prerequisites)

Do not add a multi-domain differential contract layer when a single-domain tool already meets your gate:

1. **Human-maintained single-domain suites:** If your team manually authors and reviews unit tests (`node --test`, `vitest`, `pytest`), API schema lints (`Spectral`, `oasdiff`), or focused browser flows (`Playwright`) with no autonomous agent write boundary to isolate, those tools are more direct.
2. **Greenfield prototypes without a baseline or spec:** When no reference binary, OpenAPI/GraphQL/AsyncAPI/Protobuf/HAR spec, or recorded trace exists yet, build and stabilize the prototype first.
3. **Subjective editorial or aesthetic review:** Open-ended prose and novel design critique without deterministic assertions belong to human reviewers or rubric-based evals.
4. **Runtime prerequisites:** Requires `Node.js >= 20` (`0` runtime dependencies; core CLI, API/SSE/WebSocket, repo, and pure-Node PNG `SSIM`/`XY-Cut` checks run standalone). Optional external binaries apply only to their respective adapters: Chrome/Chromium or `Playwright` for full rendered `--domain web` captures, `ffmpeg` for `--domain video` frame extraction, and `adb` for `--domain android`.
