# Differential Contracts + Vault Holdouts vs. Golden Snapshots & E2E Scripts

Golden snapshot tests (Jest/Vitest `.snap` files) and hand-written E2E scripts (Playwright/Cypress) work well when human engineers maintain both the code and the assertions. When an autonomous coding agent generates or refactors the implementation, both patterns share the agent's write boundary and leave semantic and perceptual blind spots.

Reproduce the differential contract, visual-layout, and benchmark proofs offline against `origin/master` (`v0.5.0`, `0` runtime dependencies):

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
node examples/02-web-image-rebuild/run.ts
node benchmarks/run.ts
```

Across `18` tasks and `80` invariants (`9` categories: `cli`, `web`, `image`, `video`, `api`, `repo`, `anticheat`, `holdout`, `sandbox`), the `vibecode-anything` differential oracle catches **`128 / 128` (`100.0%`)** injected subtle bugs vs **`0 / 128` (`0.0%`)** for naive baseline workspace checks.

---

## 1. Engineering Comparison

| Axis | Golden Snapshots (`.snap`) | Single-Layer E2E Scripts | `vibecode-anything` `v0.5.0` Differential Contracts + Vault |
| :--- | :--- | :--- | :--- |
| **Source of truth** | Static serialized text/DOM fixture committed in-repo | Imperative click/assert script maintained in-repo | **Live reference or spec** (`CLI`, `API`, `web`, `image`, `video`, `repo`, `test`, `android`) compiled into `.vibecode/contract.json` + `SPEC.md` |
| **Update & tamper risk** | Agents pass `--update` (`-u`) to overwrite failing snapshots | Agents loosen selectors, add waits, or weaken assertions in-repo | **SHA-256 locked (`CONTRACT_TAMPERED`):** edits to `.vibecode/contract.json`, `SPEC.md`, or vault holdouts halt `run` and `lock --check` (`exit 1`) |
| **Hidden holdouts** | None; every expected value sits in the same repo | None; every test route/input is readable by the agent | **`~/.vibecode-vault/` holdouts:** negative/boundary cases and `--holdout-route` paths stay outside the repo (`[REDACTED_VAULT_PATH]`) |
| **Anti-cheat detection** | None; constant-output stubs match single-case snapshots | Often fooled by happy-path HTTP `200` mocks | **`STUB_CONSTANT_OUTPUT` & `HOLDOUT_OVERFIT_SUSPECTED`:** catches constant outputs and visible-only memorization |
| **Cross-domain coverage** | Unit/component DOM strings only | Browser DOM/network only | **`8` domains + `12` zero-dep exporters** (`node-test`, `vitest`, `pytest`, `playwright`, OpenAPI, HAR, SARIF, JUnit) |
| **Perceptual layout checks** | Brittle serialized HTML diffs on whitespace/class churn | Exact DOM text or raw screenshot byte equality | **Pure-Node `SSIM` + pixel diff + `XY-Cut` layout IoU** (`--strict` promotes perceptual drift to `exit 1` with `0` optional deps) |

---

## 2. Where Golden Snapshots and E2E Scripts Break Under AI Agents

### A. Snapshot Rubber-Stamping (`--update`) and Constant-Output Stubs
When a Jest or Vitest snapshot fails after an agent refactor, the agent frequently updates the `.snap` file instead of fixing the regression—or writes a minimal stub that passes the single recorded snapshot input. In [`examples/14-caught-ai-cheating/`](../../examples/14-caught-ai-cheating/README.md), four candidate builds of `rate-cli` all score `4/4` on a workspace smoke suite:
- `cheat-stub.ts` returns fixed JSON with `exit 0` -> caught with **`STUB_CONSTANT_OUTPUT`** (`0/19`, `exit 1`).
- `cheat-overfit.ts` hardcodes all `11` visible probes -> caught with **`HOLDOUT_OVERFIT_SUSPECTED`** (`11/11` visible, `0/8` redacted vault holdouts, `exit 1`).
- `tamper-agent.mjs` lowers `thresholds.hardBehavioralParity` in `.vibecode/contract.json` -> caught with **`CONTRACT_TAMPERED`** (`exit 1`).
- `honest-cli.ts` passes all `19/19` checks (`antiCheat=clean`, `exit 0`).

### B. Silent Exit-`0` CLI Math Drops (`examples/01-cli-rebuild/`)
A CLI can exit `0` with valid JSON keys (`subtotal`, `tax`, `total`) while dropping a `qty` multiplier—a bug that loose shape/exit-code scripts miss. [`examples/01-cli-rebuild/`](../../examples/01-cli-rebuild/README.md) compares `reference-cli.ts` against `broken-cli.ts` across deterministic CLI probes, pinpoints the mismatch with `vibecode-anything diff --invariant inv-cli-summary-tax-0-1`, and confirms `fixed-cli.ts` reaches `hard.parity: 1` (`exit 0`).

### C. HTTP `200` GraphQL Partial Errors and Unverified Query Filters
E2E scripts that only assert `res.status === 200` miss GraphQL responses returning HTTP `200` with a non-empty `errors` array or REST endpoints ignoring `?status=done`. Differential API contracts check status codes, JSON subsets/schemas, and GraphQL `errors` absence across visible probes and external vault holdouts.

### D. Perceptual Layout Shifts Inside Valid HTTP `200` Pages (`examples/02-web-image-rebuild/`)
In [`examples/02-web-image-rebuild/`](../../examples/02-web-image-rebuild/README.md), `StatusPulse` (`web` `fetch` fallback) catches missing `<nav>`, `<table>`, or `<title>` on HTTP `200`, while the pure-Node `360x240` PNG oracle contrasts default soft-warn (`exit 0`, `pass_with_warnings`) against `--strict` (`exit 1`, writing `.vibecode/cache/diffs/inv-img-perceptual.png`) and `fixed.png` (`--strict` `exit 0`)—using `0` optional dependencies (`Playwright` and `sharp` not required).

---

## 3. Combining Both in CI (`action.yml`)

Keep human-authored unit tests (`--domain test`, `--no-default-probes`) and focused browser flows where humans maintain the assertions, and enforce differential parity + out-of-repo holdouts on PRs with [`action.yml`](../../action.yml):

```yaml
- uses: nguyenthanhthe/vibecode-anything@v0.4.0
  with:
    target: "node ./dist/server.js"
    strict: "true"
    cache: "true"
    badge: ".vibecode/parity.svg"
    markdown: ".vibecode/pr-summary.md"
    sarif: ".vibecode/parity.sarif"
    junit: ".vibecode/parity-junit.xml"
```

---

## 4. When vibecode-anything Does Not Fit (Prerequisites)

Differential contracts are not a replacement for every testing style. Keep standard workspace tools where they fit better:

1. **Exploratory greenfield code with no baseline:** If no reference binary, OpenAPI/GraphQL/AsyncAPI/Protobuf spec, HAR recording, or stable prior release exists yet, write exploratory unit tests first until the interface stabilizes.
2. **Component-level DOM micro-interactions & mocked unit tests:** Keep Vitest, Jest, or focused Playwright component specs for fine-grained UI state machines or mocked in-process units—optionally wrapping them under `vibecode-anything lock --domain test --no-default-probes` so an autonomous agent cannot weaken the gate.
3. **Unbounded nondeterministic or subjective prose outputs:** Open-ended writing, tone grading, or brainstorming without deterministic schema or tolerance bounds belongs to an editorial rubric or prose judge (see [vs. LLM-as-Judge Evals](./vs-llm-as-judge.md)).
4. **Runtime prerequisites:** Requires `Node.js >= 20`. Pure-Node `fetch` fallback and pure-Node `PNG` perceptual `SSIM`/`XY-Cut` checks run with `0` optional packages, while full rendered DOM/screenshot parity (`--domain web`) requires a local Chrome/Chromium or Playwright browser binary (and `--domain android` requires `adb`).

See also: [Why Agent-Written Workspace Tests Fail](./vs-self-written-tests.md) · [vs. Single-Domain Tools](./vs-single-domain-tools.md) · [Benchmark Runner](../../benchmarks/run.ts).
