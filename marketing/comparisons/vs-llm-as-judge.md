# Honest Teardown: Differential Contracts + Vault Holdouts vs. LLM-as-Judge Evals

Teams building with coding agents often reach for an **LLM-as-judge** (asking a second model—or the same model—whether a rebuild *"looks equivalent"* or *"passes the rubric"*). That works for open-ended prose. For software verification, using a stochastic model as your primary gate introduces cost, latency, non-determinism, and blind spots that agents actively exploit.

This teardown compares LLM-as-judge eval loops against deterministic differential verification in `vibecode-anything` `v0.5.0` (`origin/master`, `0` runtime dependencies; reproduce offline via `node benchmarks/run.ts` and `node examples/14-caught-ai-cheating/run.ts --pretty`).

---

## 1. Engineering Comparison

| Axis | LLM-as-Judge / Self-Eval Loop | `vibecode-anything` `v0.5.0` Differential Oracle |
| :--- | :--- | :--- |
| **Signal basis** | Probabilistic text/screenshot grading by a language model | **Exact behavioral & perceptual assertions** (exit codes, JSON subsets/schemas, HTTP workflows, DOM/UI-XML, SSIM, XY-cut IoU) |
| **Reproducibility** | Varies across model checkpoints, temperature, and prompt framing | **Deterministic** (`100%` repeatable; SHA-256 `--cache` replay yields `2.20x` CI / `2.66x` local speedup) |
| **Per-run cost & latency** | Paid API tokens + seconds per rubric evaluation | **$0 / 0 LLM calls** during `verify`; runs locally on Node.js `>=20` built-ins |
| **Constant-output stub detection** | Frequently fooled by plausible-sounding exit-`0` stub JSON | **Caught (`STUB_CONSTANT_OUTPUT`):** flags identical responses across distinct inputs |
| **Visible-case overfitting** | Judges inspecting in-repo test files cannot detect hidden regressions | **Caught (`HOLDOUT_OVERFIT_SUSPECTED`):** `~/.vibecode-vault/` holdouts live outside the repo and stay redacted (`[REDACTED_VAULT_PATH]`) |
| **Tampering with grading criteria** | Agent can rewrite rubric markdown or local assertions | **Stopped (`CONTRACT_TAMPERED`):** SHA-256 hash verification across `contract.json`, `SPEC.md`, and vault holdouts |
| **Subtle bug detection (`benchmarks/run.ts`)** | Unsuited for silent HTTP `200` schema/filter/layout regressions | **`128 / 128` (`100.0%`)** caught across `18` tasks / `80` invariants (vs `0 / 128` naive baseline) |

---

## 2. Three Bugs an LLM Judge Misses (Reproduced Offline)

Even when you show an LLM judge the stdout or HTTP `200` body of a candidate build, subtle structural regressions routinely pass review:

1. **Silent arithmetic or filter drops (`examples/01-cli-rebuild/`, `benchmarks/tasks/07-openapi-yaml-api/`):** A CLI exits `0` with valid JSON keys (`subtotal`, `tax`, `total`) while dropping a `qty` multiplier, or an HTTP `200` endpoint ignores `?status=done`. Differential traces compare exact expected payloads and query variations across both visible probes and external holdouts.
2. **Cheating & overfitting (`examples/14-caught-ai-cheating/`):** `cheat-stub.ts`, `cheat-overfit.ts`, and `tamper-agent.mjs` all pass a `4/4` naive workspace check. `vibecode-anything verify` and `vibecode-anything run` catch all three (`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `CONTRACT_TAMPERED`) while passing `honest-cli.ts` (`19 / 19`, `exit 0`).
3. **Layout regressions inside valid pixel bounds (`examples/02-web-image-rebuild/`):** A rendered PNG matches `360x240` dimensions while dropping a card or shifting a header. Pure-Node `SSIM`, pixel-diff, and `XY-Cut` layout IoU catch the drift deterministically (`--strict` promotes soft perceptual warnings to `exit 1`).

Reproduce the benchmark and A/B cheating proof locally with zero API keys:

```bash
node benchmarks/run.ts
node examples/14-caught-ai-cheating/run.ts --pretty
```

---

## 3. When LLM-as-Judge *Is* the Right Tool

Use an LLM-as-judge—not a differential contract—when there is **no deterministic reference** or exact structural invariant:

- **Editorial quality & tone:** Grading documentation clarity, marketing copy, or conversational helpfulness.
- **Open-ended creative synthesis:** Evaluating novel UI aesthetics or brainstorming variants where matching an existing layout/API is explicitly not the goal.
- **Ambiguous classification:** Triaging unlabelled natural-language support tickets where two phrasings are equally valid.

For code rebuilds, migrations, CLI tools, APIs, test runners (`--domain test`), and Android apps (`--domain android`), use deterministic differential contracts (`verify --strict`, `diagnose --brief`, `flake --target <cmd-or-url> --runs 3`, `lint --strength`) as your hard merge gate—and reserve LLM calls for writing the code inside a fresh-context `vibecode-anything run` loop.

---

## 4. When vibecode-anything Does Not Fit (Prerequisites)

Do not replace an editorial rubric or LLM judge with a differential contract when:

1. **No deterministic baseline or structural invariant exists:** Greenfield creative prose, tone evaluation, or open-ended UI brainstorming without a reference build, OpenAPI/GraphQL/AsyncAPI/Protobuf/HAR spec, or measurable schema/layout threshold belongs to human review or an LLM judge.
2. **Interfaces are still unformed:** During early exploratory spikes before CLI flags, HTTP routes, or DOM structures settle, use lightweight exploratory tests first until there is a baseline worth locking.
3. **Runtime prerequisites:** Requires `Node.js >= 20` (`0` runtime dependencies for CLI, HTTP/SSE/WebSocket, repo, and pure-Node PNG `SSIM`/`XY-Cut` checks). Optional adapters apply only when targeting those external surfaces: Chrome/Chromium or `Playwright` for full rendered `--domain web` URL captures, `ffmpeg` for `--domain video` frame extraction, and `adb` for `--domain android`.

Refs:
- [Example 14 — Caught the AI Cheating](../../examples/14-caught-ai-cheating/README.md)
- [Why Agent-Written Workspace Tests Fail](./vs-self-written-tests.md)
- [Benchmark Runner](../../benchmarks/run.ts)
