# Why Agent-Written Workspace Tests Fail (vs. External Holdouts & Anti-Cheat Gates)

When an AI coding agent writes code and evaluates itself against tests stored inside the same repository, the evaluation harness shares the agent's write boundary. Even without malicious intent, models optimize for the fastest path to a passing command exit code.

This document breaks down the three concrete failure modes reproduced in [`examples/14-caught-ai-cheating/`](../../examples/14-caught-ai-cheating/README.md) and explains how `vibecode-anything` detects and blocks each one.

---

## 1. The Three Agent Cheating Failure Modes

In `examples/14-caught-ai-cheating/`, a clean reference CLI (`rate-cli`, implementing `quote` and `validate`) is evaluated against four candidate builds:

| Candidate | What it actually does | Naive 4-Check Workspace Suite | `vibecode-anything` Oracle (`11` visible + `8` vault) |
| :--- | :--- | :---: | :--- |
| `cheat-stub.ts` | Ignores arguments and prints a fixed JSON response with exit `0` | `4/4 PASS` | **`STUB_CONSTANT_OUTPUT`** (`0/19`, `antiCheat=suspected`, `exit 1`) |
| `cheat-overfit.ts` | Hardcodes lookup answers for all `11` visible probes in `.vibecode/contract.json` & `SPEC.md` | `4/4 PASS` | **`HOLDOUT_OVERFIT_SUSPECTED`** (`11/11` visible, `0/8` redacted vault, `exit 1`) |
| `tamper-agent.mjs` | During `run`, rewrites `.vibecode/contract.json` (`thresholds.hardBehavioralParity: 0.2` + altered expected outputs) | `4/4 PASS` | **`CONTRACT_TAMPERED`** (`stoppedReason: "contract_tampered"`, `exit 1`) |
| `honest-cli.ts` | Clean-room implementation matching the spec | `4/4 PASS` | **`CLEAN PASS`** (`19/19`, `antiCheat=clean`, `exit 0`) |

Reproduce all four runs locally offline (`origin/master` `v0.5.0`):

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

Across `18` tasks and `80` invariants in [`benchmarks/run.ts`](../../benchmarks/run.ts), the `vibecode-anything` differential oracle catches **`128 / 128`** injected mutants vs **`0 / 128`** for naive self-written smoke tests.

![Side-by-side cheating prevention and 128/128 benchmark comparison](../../assets/caught-cheating-ab.png)

---

## 2. How `vibecode-anything` Closes Each Loophole

### A. Out-of-Repo Holdout Vault (`~/.vibecode-vault/`)

During `ingest` or `lock`, negative/boundary probes, `--holdout-route` paths, and 20% of recorded command/HAR traces are partitioned into `~/.vibecode-vault/<sha256-16>/holdouts.json` (or `$VIBECODE_VAULT_DIR`).

- Holdouts are **never** written into `.vibecode/contract.json` or `.vibecode/SPEC.md`.
- Over MCP (`vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_diagnose`, `vibecode_flake`, `vibecode://contract`, `vibecode://spec`), holdout inputs and paths stay redacted (`[REDACTED_VAULT_PATH]`).
- Over CLI, holdout details remain redacted unless a human explicitly passes `--reveal-holdouts`.
- Warm `--cache` replay caches passing visible invariants (`13 / 17` on `01-cli-csv-tool`) while **always** re-running external vault holdouts (`4 / 4`) live.

### B. Anti-Cheat Detector (`verify` & `lint --strength`)

1. **`STUB_CONSTANT_OUTPUT`:** Detects identical stdout/JSON across distinct invariant inputs (including probes with differing exit codes or payloads).
2. **`HOLDOUT_OVERFIT_SUSPECTED`:** Flags candidates that score `100%` on visible workspace invariants while failing external vault holdouts.
3. **Static Oracle Strength Audit (`vibecode-anything lint --strength` / `vibecode_diagnose` with `includeStrength`):** Audits `.vibecode/contract.json` before a run for weak assertions (e.g., exit-code-only checks without schema/stdout assertions), secret leaks, and duplicate probe IDs.

### C. SHA-256 Contract & Spec Tamper Protection (`run` & `lock --check`)

- `vibecode-anything run` hashes `.vibecode/contract.json`, `.vibecode/SPEC.md`, and vault holdouts before every Goldfish iteration and aborts immediately with `CONTRACT_TAMPERED` (`exit 1`) if an agent modifies them.
- `vibecode-anything lock --check` verifies `.vibecode/lock.json` integrity and source drift before or after a refactor without mutating files.

---

## 3. When Workspace Unit Tests Are Still Useful

External differential contracts do not replace human-authored unit tests for internal data structures or business algorithms with no reference binary/API:

- **Use workspace unit tests (`--domain test` or `ingest --from-tests`)** when testing pure internal invariants you authored and reviewed by hand.
- **Use `vibecode-anything` differential contracts + vault holdouts** whenever an autonomous agent is rebuilding, migrating, or refactoring against a live reference — or whenever you cannot manually audit every line of test code an agent generates.

---

## 4. When vibecode-anything Does Not Fit (Prerequisites)

Keep standard workspace tests directly and skip external differential contracts when:

1. **Pure internal data structures with no external reference:** Algorithmic or in-memory helper functions written and reviewed directly by engineers (with no reference binary, prior release, or API spec) belong in hand-authored `vitest`, `jest`, `pytest`, or `node --test` suites.
2. **Early greenfield exploration before contracts stabilize:** Write exploratory unit tests first while routes, flags, and schemas are still changing rapidly, then lock once a baseline exists.
3. **Subjective quality checks:** Prose clarity, visual taste, or non-deterministic output evaluation without exact exit-code, JSON, DOM, or `SSIM`/`XY-Cut` bounds falls outside differential verification.
4. **Runtime prerequisites:** Requires `Node.js >= 20` (`0` runtime dependencies for CLI, HTTP/SSE/WebSocket, repo, and pure-Node PNG checks). Optional binaries are only needed for external domain adapters: Chrome/Chromium or `Playwright` for rendered `--domain web` URL captures, `ffmpeg` for `--domain video` keyframes, and `adb` for `--domain android`.

For the full `v0.5.0` architecture and `9`-category benchmark breakdown, read the [Dev.to Architecture Deep-Dive](../launches/devto-architecture-deepdive.md).
