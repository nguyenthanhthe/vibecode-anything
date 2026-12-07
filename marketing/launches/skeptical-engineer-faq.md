# Skeptical-Engineer FAQ & Objection Teardown (`vibecode-anything v0.5.0`)

Verify every claim locally on `origin/master` (`v0.5.0` GA, `Node.js >= 20`, 0 runtime dependencies):

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
npx vibecode-anything setup
```

Across `18` benchmark tasks (`80` invariants across `9` categories: `api: 58`, `anticheat: 19`, `cli: 15`, `web: 12`, `holdout: 6`, `image: 5`, `video: 5`, `repo: 5`, `sandbox: 3`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** subtle behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite, while exposing **`31`** CLI subcommands, **`10`** stdio MCP tools, **`8`** core domains, **`11`** API ingestion formats, and **`12`** zero-dep exporters.

![vibecode-anything v0.5.0 Skeptical-Engineer Tradeoffs & Vault Boundary](../../assets/comparison-and-vault-tradeoffs.svg)

---

## Q1: Why not just write Vitest, Jest, or Pytest tests alongside the code?

Agent-written workspace tests share the same write boundary as the code under test. When a coding model optimizes for a green exit code, it can emit constant stubs, hardcode visible cases, or weaken assertions during a refactor.

- **Reproducible proof (`node examples/14-caught-ai-cheating/run.ts --pretty`):** A 4-check workspace smoke suite passes all four candidates (`4/4 PASS`)—including `cheat-stub.ts` (fixed JSON output, exit `0`), `cheat-overfit.ts` (memorizes all `11` visible probes), and `tamper-agent.mjs` (rewrites `.vibecode/contract.json`).
- **External oracle + anti-cheat (`19` checks: `11` visible + `8` vault):** `vibecode-anything` flags `cheat-stub.ts` with `STUB_CONSTANT_OUTPUT`, `cheat-overfit.ts` with `HOLDOUT_OVERFIT_SUSPECTED` (`11/11` visible, `0/8` vault), and `tamper-agent.mjs` with `CONTRACT_TAMPERED` (`stoppedReason: "contract_tampered"`), passing only `honest-cli.ts` (`19/19`, `antiCheat=clean`).
- **Complementary, not mutually exclusive:** Keep hand-authored unit tests (`--domain test` with `--no-default-probes` or `ingest --from-tests`) for internal data structures, and use differential contracts + vault holdouts whenever an agent rebuilds or migrates behavior against an existing reference. See [vs. Self-Written Workspace Tests](../comparisons/vs-self-written-tests.md).

---

## Q2: Can't a local coding agent just inspect `~/.vibecode-vault/` on disk or alter `.vibecode/contract.json`?

Yes—if you run an untrusted agent under the same OS user without isolation—and it is important to state that trust boundary explicitly:

- **What is enforced in-tool (`origin/master` `v0.5.0`):**
  1. **Out-of-repo storage & redaction:** Holdouts partition into `~/.vibecode-vault/<sha256-16>/holdouts.json` (or `$VIBECODE_VAULT_DIR`), never into `.vibecode/contract.json`, `.vibecode/SPEC.md`, or any of the `12` exporters. Over MCP (`vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_diagnose`, `vibecode_flake`, `vibecode://contract`, `vibecode://spec`, `vibecode://last-report`) and default CLI runs, holdout paths and expectations stay masked behind `[REDACTED_VAULT_PATH]` / `[REDACTED_HOLDOUT]` unless a human passes `--reveal-holdouts`.
  2. **SHA-256 tamper seal:** `vibecode-anything lock --check --pretty` and `vibecode-anything run --target "node ./dist/cli.js" --strict` hash `.vibecode/contract.json`, `.vibecode/SPEC.md`, and vault holdouts before every Goldfish loop iteration and abort immediately with `CONTRACT_TAMPERED` (`exit 1`) on any mutation.
  3. **Path confinement:** `.vibecode/config.json` and fixture snapshots reject symlinks, vault paths, and `cwd` escapes.
- **What requires OS/CI user isolation:** Under a single local UID, a process with unrestricted shell access shares filesystem permissions on `$HOME`. For strict adversarial isolation, run verification in CI (`nguyenthanhthe/vibecode-anything@v0.4.0`), a container, or a separate OS account where `$VIBECODE_VAULT_DIR` is owned by the verifier user. See [Security & Redaction Policy](../../SECURITY.md).

---

## Q3: How does this differ from LLM-as-judge or Promptfoo / DeepEval / Ragas?

`vibecode-anything` runs **zero LLM calls (`$0`)** during `verify`, `lock`, `diagnose`, `flake`, or `lint --strength`:

- **Deterministic parity vs. stochastic grading:** LLM judges sample rubrics over text, cost tokens on every CI run, and drift across model versions. They routinely pass exit-`0` numeric truncation, missing JSON keys, GraphQL partial errors under HTTP `200`, or subtle contrast regressions.
- **Concrete evidence (`node benchmarks/run.ts`):** Across `18` tasks and `80` invariants (`128` subtle mutants), deterministic differential checks catch **`128 / 128` (`100.0%`)** vs **`0 / 128` (`0.0%`)** naive baseline.
- **Static contract quality gate:** `vibecode-anything lint --strength --strict --pretty` scores contract strength (`0–100`, `A–F`) across `12` lint rules to catch weak exit-code-only invariants before CI runs.
- **Where LLM judges still win:** Editorial prose tone, open-ended summarization quality, and RAG faithfulness without a deterministic reference belong in Promptfoo, DeepEval, or Ragas. See [vs. LLM-as-Judge Evals](../comparisons/vs-llm-as-judge.md) and [vs. AI Eval Harnesses](../comparisons/vs-ai-eval-harnesses.md).

---

## Q4: How do you stop timestamps, UUIDs, ANSI codes, and flaky endpoints from breaking parity?

Raw `diff` scripts break immediately on `Date.now()`, generated IDs, ANSI colors, CRLF line endings, or unordered JSON lines:

- **Deterministic CLI environment:** CLI verification executes with `TZ=UTC`, `LC_ALL=C`, and `NO_COLOR=1` (while `--fs-diff` runs inside an isolated `os.tmpdir()` sandbox cleaned up in `finally`).
- **Multi-pass uncached flake triage (`flake`):** Run `vibecode-anything flake --target "node ./dist/cli.js" --runs 3 --pretty` (`--runs 2..10`, always bypassing cache and requiring `--target` or `--target-map`). It classifies invariants into `deterministic_pass`, `deterministic_fail`, `flaky_intermittent`, `nondeterministic_output`, or `skipped`, and scans `6` `NondeterminismKind` signals (`timestamps`, `uuids_or_ids`, `paths_or_pids`, `line_or_array_order`, `latency_jitter`, `ansi_or_crlf`).
- **Automated normalization rules (`synthesizeNormalizeRules`):** `flake` emits deterministic `normalize` rule suggestions (redacting vault items as `[holdout redacted]`) so you normalize volatile fields explicitly instead of disabling assertions. See [Test Import, Fixtures & Smart Watch Guide](../guides/test-import-fixtures-and-smart-watch.md).

---

## Q5: Do we have to throw away existing Jest/Vitest/Pytest, OpenAPI, AsyncAPI, Protobuf, GraphQL, or Postman assets?

No—`ingest` and the `12` zero-dependency exporters bridge directly into existing specs and test suites:

- **Static test ingestion (`ingest --from-tests`):** `vibecode-anything ingest --from-tests ./tests --name brownfield --base-url http://127.0.0.1:4030 --pretty` statically parses `node-test`, `jest`, `vitest`, `supertest`, and `pytest` files with `0` code execution (`eval`/`vm`/`import()` never run), routing negative/4xx/5xx cases to `~/.vibecode-vault/` and scrubbing secrets.
- **`11` API ingestion formats:** `OpenAPI 3.x / Swagger 2.0`, `AsyncAPI`, `Protobuf (.proto)`, `OpenRPC`, `GraphQL SDL/introspection`, `Postman`, `Insomnia`, `Bruno`, `cURL`, `.http` / `.rest`, and `HAR 1.2`—plus live CLI, `--domain test`, `--domain web`, `--domain image`, `--domain video`, `--domain repo`, and `--domain android`.
- **Cross-domain routing (`--target-map`) & `12` holdout-stripped exporters:** Route `api=`, `cli=`, `web=` together with `--target-map`, and generate clean artifacts via `export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, and `export-server`. See [API Ingestors, Mock & Lint Guide](../guides/api-ingestors-mock-and-lint.md) and [Contract-to-Stack Codegen Guide](../guides/contract-to-stack-codegen-and-load.md).

---

## Q6: Won't visual checks break on every intentional dark/light theme change or require headless browsers everywhere?

`v0.5.0` separates layout/accessibility invariants from raw pixel identity and uses pure-Node decoders wherever possible:

- **Four verify modes (`--mode exact|reskin|structural|functional`):** In `examples/reskin-wcag-responsive/run.ts`, migrating a light card to dark mode fails `--mode exact --strict` (`ssim=0.225`, `exit 1`), while `vibecode-anything verify --target ./cand-dark-accessible.png --mode reskin --strict --pretty` relaxes SSIM/palette locks, preserves `regionIoU=1.00` (`>= 0.75`), extracts theme tokens (`theme="dark"`), and passes pure-Node WCAG 2.1 AA (`7.83:1 >= 4.5:1`).
- **Pure-Node WCAG 2.1 AA/AAA & `3x3` spatial triage:** `cand-dark-bad-contrast.png` (`#334155` on `#1e293b`) fails `--mode reskin --strict` at `1.41:1` (`COLOR_CONTRAST_FAIL`), while `diagnose --brief` emits a `3x3` `TL..BR` spatial heatmap + `BBoxShiftVector` deltas in `<= 2400` text characters without sending raw PNGs to an LLM.
- **Responsive breakpoints & browser caveat:** `web_route` `responsiveViewports` checks `390x844` (`mobile`), `768x1024` (`tablet`), and `1440x900` (`desktop`) across `6` `ResponsiveIssueKind` codes (`HORIZONTAL_OVERFLOW`, `ELEMENT_OVERFLOW`, `ELEMENT_OVERLAP`, `CLIPPED_OR_COLLAPSED`, `INTERACTIVE_TARGET_TOO_SMALL`, `MISSING_VIEWPORT_META`). Pure-Node PNG/`fetch` checks need `0` external binaries; live rendered URL captures use optional `Playwright`/Chromium (`--mode functional` skips visual checks while still gating HTTP/DOM parity). See [Visual Reskin, WCAG & Spatial Triage Guide](../guides/reskin-wcag-and-spatial-triage.md) and [vs. Visual Regression & A11y](../comparisons/vs-visual-regression-and-a11y.md).

---

## Q7: How are API secrets and dirty working trees protected during verification?

Secrets, stateful workspace fixtures, and disk side effects follow strict redaction and rollback guards:

- **4-variant `--var` / `VIBECODE_VAR_*` scrubbing:** Inject credentials at runtime with `--var API_KEY=...` (or `VIBECODE_VAR_API_KEY`). Values are substituted into `{{vars.API_KEY}}`, bypassed from `--cache`, and scrubbed across raw, URL-encoded, Base64, and JSON-escaped variants to `[REDACTED_VAR]` in CLI output, MCP responses, `.vibecode/last-report.json`, `.vibecode/report.html`, SARIF, and JUnit.
- **Deterministic fixture rollback (`ContractFixtures`):** `seedFiles` and `snapshotPaths` snapshot existing files before writes and restore byte-for-byte in `finally` (even on test failure), removing newly seeded files. Shell `commandSetup`/`commandTeardown` hooks are blocked unless `--allow-fixture-commands` is explicitly passed on CLI (and are permanently disabled over MCP).
- **Sandboxed `--fs-diff` & static secret lint:** `vibecode-anything ingest --domain cli --source "node ./cli.mjs" --fs-diff --pretty` and `vibecode-anything lock --fs-diff --strict --pretty` execute inside isolated `os.tmpdir()` directories (`--fs-diff` is an `ingest`/`lock` capture option, not a `verify` flag), while `lint --strength --strict` flags embedded literals (`SECRET_EXPOSED`). See [Full-Stack Target-Map Guide](../guides/fullstack-target-map-and-streams.md).

---

## Q8: What is the dependency footprint and CI speed overhead—and does `--cache` weaken holdouts?

The package installs **`0 runtime dependencies`** (`"dependencies": {}` in `package.json`) on **`Node.js >= 20.0.0`**:

- **Verified `--cache` speedup without weakening security:** On `01-cli-csv-tool`, `--cache` cuts runtime **`2.20x`** in CI (`14,729 ms -> 6,706 ms`) and **`2.66x`** locally (`4,848.9 ms -> 1,819.6 ms`). Passing visible invariants (`13 / 17`) replay from `.vibecode/cache/`, while all **`4 / 4`** `~/.vibecode-vault/` holdouts, `perf_budget` invariants, and `--var`-parameterized invariants **always** run live.
- **Transitive impact selection (`verify --affected`):** `vibecode-anything verify --affected --target-map api=http://127.0.0.1:4030 --pretty` walks reverse imports (`MAX_IMPACT_GRAPH_FILES = 1500`) to re-run only impacted invariants (and always re-runs prior failures), failing closed to full verification on `global_config`, `shared_hub`, `unmapped_code_change`, or `contract_changed`.
- **Parallel execution & CI outputs:** Pass `--concurrency 1..8` on `verify`, and emit offline `.vibecode/report.html`, `--sarif`, `--junit`, `--badge`, and `--markdown` via `vibecode-anything report`. See [CI Parity Gates & Exporters Playbook](../guides/ci-parity-and-exporters-playbook.md).

---

## Q9: How do coding agents consume failures without blowing up context windows?

Verbose raw HTML/PNG dumps and 500-line stack traces degrade agent repair loops, so `v0.5.0` bounds agent-facing output:

- **Stdio MCP surface (`10` tools, `4` resources, `2` prompts):** `vibecode-anything mcp` runs newline-delimited JSON-RPC 2.0 with strict `additionalProperties: false` schemas (`vibecode_discover`, `vibecode_lock`, `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_report`), keeping CLI-only `--plugin` and `--allow-fixture-commands` locked down.
- **Compact `diagnose --brief` (`<= 2400` chars):** `vibecode-anything diagnose --brief` classifies failures into **`13`** `FailureCategory` codes (`OFF_BY_ONE`, `MISSING_FLAG`, `SCHEMA_DRIFT`, `AUTH_FAILURE`, `LAYOUT_SHIFT`, `COLOR_CONTRAST_FAIL`, `STATE_ORDER_BROKEN`, `STREAM_TRUNCATED`, `FLAKY_NONDETERMINISM`, `PERFORMANCE_REGRESSION`, `ANTI_CHEAT_VIOLATION`, `ADAPTER_UNAVAILABLE`, `BEHAVIORAL_MISMATCH`) with redacted holdout repros and `3x3` text heatmaps.
- **Fresh-context Goldfish `run` loop:** `vibecode-anything run --target "node ./dist/cli.js" --strict --pretty` spawns fresh context per iteration from `.vibecode/SPEC.md` + redacted diffs (preventing context rot) and halts cleanly on `pass`, `plateau`, `max_iterations`, or `contract_tampered`. See [MCP Agent Loop Playbook](../guides/mcp-agent-loop-playbook.md) and [Autonomous Goldfish Loop Guide](../guides/goldfish-autonomous-run-loop.md).

---

## Q10: Where does `vibecode-anything` NOT fit?

Use the tool that matches the verification boundary—do not force differential contracts onto problems they are not built for:

1. **Novel greenfield algorithms with no reference:** Pure in-memory data structures, parsers, or math kernels written from scratch belong in hand-reviewed `vitest`, `jest`, `pytest`, `fast-check`, or `Hypothesis` suites.
2. **Low-level memory-safety crash hunting:** C/Rust/Go buffer overflows and undefined behavior belong in `AFL++`, `libFuzzer`, or `cargo-fuzz`.
3. **Subjective prose, RAG faithfulness, or multi-browser Storybook queues:** Tone and open-ended LLM quality belong in Promptfoo/DeepEval/Ragas; cross-browser visual team sign-off queues belong in Chromatic/Percy; full ARIA/landmark DOM auditing should pair with `axe-core`.
4. **Exotic codegen & 20+-team contract brokers:** `export-client` (`ts-fetch`, `python`, `go`) and `export-server` (`node-http`, `express-ts`, `python-http`) cover common stacks; use OpenAPI Generator for 40+ exotic languages, Orval for React Query hooks, and Pact Broker for large multi-team async microservice governance.

---

## When vibecode-anything Does Not Fit (Prerequisites)

Before adopting `vibecode-anything` (`origin/master` `v0.5.0`), verify runtime prerequisites and non-fit boundaries:

- **Core Runtime:** Requires **`Node.js >= 20`** (`>= 20.0.0`). Core CLI (`31` subcommands), stdio MCP (`10` tools), HTTP/SSE/WebSocket checks, repo static checks, `11` API ingestors, `12` exporters, and pure-Node PNG / WCAG 2.1 contrast / `3x3` spatial triage ship with **`0 runtime dependencies`**.
- **Optional External Adapters:**
  - `Playwright` / Chromium: required only for live rendered `--domain web` URL captures, DOM selectors, and `390x844`/`768x1024`/`1440x900` responsive viewport checks.
  - `ffmpeg` / `ffprobe`: required only for `--domain video` scene/keyframe extraction.
  - `sharp`: optional helper for converting non-PNG image inputs (`JPG`/`WebP`) when pure-Node PNG decoding does not apply.
  - `adb` (Android Debug Bridge): required only for `--domain android --device <serial>` emulator/device checks.
- **Explicit Non-Fit Summary:** Skip external differential contracts when you have no reference binary/API/spec (novel greenfield spikes), when grading subjective prose (LLM-as-judge), when hunting C/Rust memory corruption (`AFL++`/`libFuzzer`), when you need 40+ exotic client languages (OpenAPI Generator), when governing 20+ async microservice teams via a broker (Pact Broker), or when running untrusted agents on the same local OS UID without CI/container separation (`$HOME` vault access).

Further reading: [Show HN Draft](show-hn.md) · [Example 14 — Caught the AI Cheating](../../examples/14-caught-ai-cheating/README.md) · [Benchmark Runner](../../benchmarks/run.ts) · [Security & Redaction Policy](../../SECURITY.md) · [Marketing & Distribution Index](../README.md).
