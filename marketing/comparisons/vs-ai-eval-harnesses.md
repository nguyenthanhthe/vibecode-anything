# Comparison: `vibecode-anything` vs. AI Eval Harnesses & Brownfield Regression Wrappers

Reproduce static brownfield test-suite importing, stateful fixture rollback, transitive `--affected` / `watch --smart` selection, root-cause `diagnose --brief` / `flake`, and `128 / 128` behavioral mutant detection directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/test-import-and-fixtures/run.ts
node examples/impact-smart-watch-strength/run.ts
node examples/diagnose-and-flake/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![Brownfield Test Import, Fixtures, Smart Watch & Diagnostics](../../assets/test-import-watch-smart.svg)

---

## 1. Side-by-Side Comparison (`origin/master` `v0.5.0`)

| Engineering Axis | AI Eval Harnesses (Promptfoo, DeepEval, Ragas, LangSmith) | Brownfield Regression Wrappers (Jest/Pytest Scripts) | `vibecode-anything` (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- | :--- |
| **Primary verification target** | Prompt templates, RAG retrieval scores, and LLM rubric grading | Hand-maintained endpoint or CLI assertion suites | **Deterministic multi-domain differential contracts** (`cli`, `web`, `image`, `video`, `api`, `repo`, `test`, `android`) |
| **Brownfield test import** | YAML/JSON prompt datasets; cannot parse existing app test suites statically | Executes user test files directly in-process | **`ingest --from-tests`** statically parses `node-test`, `jest`, `vitest`, `supertest`, and `pytest` (`0` eval/spawn, `200` files / `512 KiB` / `500` invariants / depth `8`) |
| **Holdout & secret isolation** | Eval datasets live inside the workspace or cloud project | Test files live in-repo where coding agents can read or edit them | **`~/.vibecode-vault/`** external holdouts + `[REDACTED]` scrubbing (`lint --strength --strict`) |
| **Stateful fixtures & disk side effects** | Custom Python/TS setup scripts with manual cleanup | `beforeEach`/`afterEach` hooks that can leak on abrupt crashes | **`ContractFixtures`** (`seedFiles`, `snapshotPaths`, `httpSetup`/`httpTeardown`) + `finally` byte-exact rollback + sandbox **`--fs-diff`** (`os.tmpdir()`) |
| **Incremental re-verification** | Re-runs full eval matrix or manual tag filters | File-name test globs without reverse-import closure | **`verify --affected`** & **`watch --target ... --smart`** (`analyzeImpact` `1500`-file reverse-import graph, `docsOnly` skip, `global_config` fallback) |
| **Failure triage & flake isolation** | Raw eval logs or averaged pass rates across prompt trials | Stack traces without cross-run nondeterminism classification | **`diagnose --brief`** (`<= 2400` chars, `13` categories, `[REDACTED_HOLDOUT]`) + **`flake --target ... --runs 2..10`** (`6` signals, `synthesizeNormalizeRules`) |
| **Footprint & mutant catch rate** | Cloud API keys, Python/Node SDK trees, and LLM judge costs | Framework runtime + plugin dependency trees | **`0 runtime dependencies`** (`Node.js >= 20`, `31` CLI, `10` MCP, `12` exporters, **`128 / 128`** vs **`0 / 128`**) |

---

## 2. Where AI Eval Harnesses Fall Short on Software Parity

1. **Prompt Rubrics Cannot Catch Deterministic Regressions:** Frameworks like Promptfoo, DeepEval, Ragas, and LangSmith excel at grading RAG groundedness or LLM tone, yet exit-`0` arithmetic drops, leaked query rows, missing JSON leaves, and CSS layout collapses require exact structural and perceptual parity checks (`128 / 128` caught in `node benchmarks/run.ts`).
2. **Importing Brownfield Tests Without Executing Untrusted Code:** Standard test wrappers execute `describe`/`it` blocks directly. `vibecode-anything ingest --from-tests` parses `node-test`, `jest`, `vitest`, `supertest`, and `pytest` AST/tokens in `O(N)` time without executing user JS/TS/Python code, routing negative/boundary assertions into `~/.vibecode-vault/` and scrubbing embedded secrets to `[REDACTED]`.
3. **Guaranteed Workspace Rollback & `--fs-diff`:** Ad-hoc `afterEach` hooks leave stale files behind when a target throws or times out. `runWithFixtures` snapshots `snapshotPaths` + `seedFiles` before mutation and restores byte-exact state in `finally`, while `--fs-diff` isolates CLI disk side effects in `os.tmpdir()`.
4. **Fail-Closed Smart Selection & Triage:** `verify --affected` and `watch --target ... --smart` follow reverse imports to skip unaffected checks—while failing closed on `global_config`, `shared_hub`, `contract_changed`, or `unmapped_code_change`—and `diagnose --brief` + `flake` turn failures and timestamp/UUID jitter into bounded repair briefs and `expected.normalize` hints.

---

## When vibecode-anything Does Not Fit (Prerequisites)

Do not replace an AI eval harness with `vibecode-anything` when:

1. **You are grading open-ended LLM prose, tone, or RAG faithfulness:** When there is no deterministic reference binary, API spec, or structural invariant—only subjective rubric scoring over natural language—use Promptfoo, DeepEval, Ragas, or LangSmith.
2. **No baseline implementation or machine-readable spec exists yet:** Differential parity requires an observable reference (`--target`, OpenAPI/GraphQL/AsyncAPI/Protobuf/HAR/Postman spec, or imported test suite) to verify against.
3. **Runtime & optional adapter prerequisites:** `vibecode-anything` requires **`Node.js >= 20`** (`Node.js >= 20.0.0`) with **`0 runtime dependencies`** in `package.json`. Optional external adapters apply only when targeting those surfaces: `playwright` (full headless browser DOM/viewport rendering), `ffmpeg` (video frame extraction), `sharp` (native image decoding beyond the pure-Node PNG codec), and `adb` (`--domain android` device verification).

See also: [Test Import, Fixtures & Smart Watch Guide](../guides/test-import-fixtures-and-smart-watch.md) · [Brownfield Watch & Test-Import Launch Kit](../launches/brownfield-watch-and-test-import-kit.md) · [vs. LLM-as-Judge Evals](vs-llm-as-judge.md) · [Marketing & Distribution Index](../README.md).
