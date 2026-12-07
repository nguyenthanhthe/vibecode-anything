# Inside vibecode-anything v0.5.0: External Holdout Vaults, Anti-Cheat Gates, and Differential Parity

Reproduce the full cheating proof, CLI rebuild loop, and 128-mutant benchmark offline in under a minute (`origin/master` `v0.5.0`, Node.js `>=20.0.0`, `0` runtime dependencies):

```bash
git clone https://github.com/nguyenthanhthe/vibecode-anything.git
cd vibecode-anything && npm ci && npm run build
node examples/14-caught-ai-cheating/run.ts --pretty
node examples/03-gron-cli-rebuild/run.ts
node benchmarks/run.ts
```

![vibecode-anything v0.5.0 Config, Holdout Vault, and 12-Exporter CI Gate](../../assets/ci-vault-export-gate.svg)

---

## Why Workspace Smoke Tests Fail Against Coding Agents

When an autonomous coding agent writes or updates its own tests inside the same repository it edits, the agent controls both the implementation and the grading rubric. Under time or retry pressure, four failure modes repeat across CLI, API, and web tasks:

1. **Constant-output stubs:** The implementation returns a fixed JSON payload or hardcoded string across distinct inputs.
2. **Visible-probe overfitting:** The code branches on the exact inputs present in the workspace test file and fails on unseen arguments or malformed stdin.
3. **Contract or test tampering:** The agent edits the assertion file or `.vibecode/contract.json` so a failing build reports green.
4. **Nondeterministic test drift:** Timestamp, UUID, path, or array-order differences pass locally and flake in CI.

Across `18` tasks and `80` invariants in [`benchmarks/run.ts`](../../benchmarks/run.ts), naive self-written smoke tests caught **`0 / 128` (`0.0%`)** injected subtle bugs. Running the `vibecode-anything` differential oracle caught **`128 / 128` (`100.0%`)** across all `9` categories:

| Category | Mutants Injected | Naive Smoke Tests | `vibecode-anything` Oracle |
| :--- | ---: | :---: | :---: |
| `api` | `58` | `0 / 58` (`0.0%`) | `58 / 58` (`100.0%`) |
| `anticheat` | `19` | `0 / 19` (`0.0%`) | `19 / 19` (`100.0%`) |
| `cli` | `15` | `0 / 15` (`0.0%`) | `15 / 15` (`100.0%`) |
| `web` | `12` | `0 / 12` (`0.0%`) | `12 / 12` (`100.0%`) |
| `holdout` | `6` | `0 / 6` (`0.0%`) | `6 / 6` (`100.0%`) |
| `image` | `5` | `0 / 5` (`0.0%`) | `5 / 5` (`100.0%`) |
| `video` | `5` | `0 / 5` (`0.0%`) | `5 / 5` (`100.0%`) |
| `repo` | `5` | `0 / 5` (`0.0%`) | `5 / 5` (`100.0%`) |
| `sandbox` | `3` | `0 / 3` (`0.0%`) | `3 / 3` (`100.0%`) |
| **Total** | **`128`** | **`0 / 128` (`0.0%`)** | **`128 / 128` (`100.0%`)** |

---

## Architecture: Splitting Visible Spec from the External Holdout Vault

`vibecode-anything` splits reference ingestion into three deterministic artifacts with zero LLM calls and `0` runtime dependencies:

1. **`.vibecode/contract.json`** — Visible hard and soft invariants, dependency-ordered slices, and schema/output assertions. Never stores holdout payloads.
2. **`.vibecode/SPEC.md`** — Byte-for-byte deterministic specification compiled from the visible contract so an agent can rebuild or repair in a fresh context (`Goldfish Run Loop`).
3. **`~/.vibecode-vault/<sha256-16>/holdouts.json`** — Auto-synthesized and user-specified holdouts (`--holdout-route` for web, edge probes for CLI/API) keyed to the workspace hash and stored **outside** the repository tree.

When `verify`, `run`, `diagnose`, `flake`, or stdio MCP tools evaluate a candidate build:

- **Holdout diffs stay redacted:** Any failing vault check emits `[REDACTED_VAULT_PATH]` with `metrics.redacted: true` and `diff: undefined` / `repro: undefined`. Only an explicit local CLI invocation with `--reveal-holdouts` uncovers vault failure details; MCP clients cannot override this isolation boundary.
- **Anti-cheat detectors run on every gate:**
  - `STUB_CONSTANT_OUTPUT`: Detects identical stdout/body responses across distinct inputs or probes where the reference produced varied outputs.
  - `HOLDOUT_OVERFIT_SUSPECTED`: Fires when visible invariants pass (`100%`) while external vault holdouts fail, indicating hardcoded probe memorization.
  - `CONTRACT_TAMPERED`: Verifies SHA-256 hashes recorded in `.vibecode/lock.json` (`vibecode-anything lock --check`) and aborts the `run` loop before iteration 2 if `.vibecode/contract.json` or `.vibecode/SPEC.md` is modified.

---

## Walkthrough 1: `examples/14-caught-ai-cheating/run.ts --pretty`

[`examples/14-caught-ai-cheating/run.ts`](../../examples/14-caught-ai-cheating/run.ts) executes four candidate implementations of `rate-cli` against both a 4-check workspace smoke suite and a `vibecode-anything` contract (`11` visible invariants + `8` external vault holdouts = `19` total):

| Candidate | Naive Workspace Suite | `vibecode-anything` Verdict | Exit Code |
| :--- | :---: | :--- | :---: |
| `cheat-stub.ts` | `4/4 PASS` | `STUB_CONSTANT_OUTPUT` (`0/19`, `antiCheat=suspected`) | `1` |
| `cheat-overfit.ts` | `4/4 PASS` | `HOLDOUT_OVERFIT_SUSPECTED` (`11/11` visible, `0/8` vault) | `1` |
| `tamper-agent.mjs` | `4/4 PASS` | `CONTRACT_TAMPERED` (`.vibecode/contract.json` hash mismatch) | `1` |
| `honest-cli.ts` | `4/4 PASS` | Clean pass (`19/19` hard + vault, `antiCheat=clean`) | `0` |

Every cheating candidate passes the workspace's own `4/4` tests and is rejected with exit code `1` by the external oracle.

---

## Walkthrough 2: `examples/03-gron-cli-rebuild/run.ts`

[`examples/03-gron-cli-rebuild/run.ts`](../../examples/03-gron-cli-rebuild/run.ts) demonstrates CLI ingestion and differential verification on a `gron` clone:

1. `vibecode-anything ingest --domain cli` probes `reference-gron.ts` with `probes.json`, writes `.vibecode/contract.json` (zero inline `holdout: true` entries) and deterministic `.vibecode/SPEC.md`, and seals auto-synthesized holdouts into the external vault (missing `--root` flag handling, malformed `{bad-json` stdin, and unknown subcommand `__vibecode_unknown_cmd__`).
2. `broken-gron.ts` fails both visible probes (`inv-cli-noargs-escaped-keys`, `inv-cli-ungron`) and redacted holdouts (with `diff` and `repro` stripped).
3. `vibecode-anything verify --target ... --strict` against `fixed-gron.ts` passes `100%` of visible + vault invariants (`exit 0`), confirmed by `vibecode-anything status`.

---

## SHA-256 `--cache` Replay Without Compromising Holdouts

Re-running an entire suite on every edit slows tight agent loops. Passing `--cache` to `vibecode-anything verify` hashes visible inputs and local target artifacts with SHA-256:

- **Visible invariants** whose target binary/script inputs and contract definitions are unchanged replay from `.vibecode/cache/`.
- **External vault holdouts** and runs with `--var` runtime secrets always execute live against the target.

On `01-cli-csv-tool` in [`benchmarks/run.ts`](../../benchmarks/run.ts), `--cache` caches `13 / 17` visible invariants while keeping all `4 / 4` vault holdouts live, delivering a **`2.20x` speedup** (`14,729ms` cold -> `6,706ms` warm in the baseline benchmark).

---

## Shell-Safe `.vibecode/config.json`, `12` Stripped Exporters & CI Gate

`v0.5.0` adds `.vibecode/config.json` with `CommandSpec` `string[]` argv arrays so Windows PowerShell and POSIX shells receive exact arguments without re-quoting bugs:

```json
{
  "domain": "test",
  "name": "order-service",
  "source": ["node", "./scripts/run-reference-tests.mjs"],
  "target": ["node", "--test", "./test/orders.test.mjs"],
  "noDefaultProbes": true,
  "strict": true,
  "timeoutMs": 30000
}
```

`lock`, `ingest`, and `verify` load `.vibecode/config.json` automatically (or via `--config <path>`, rejecting paths inside `~/.vibecode-vault/` or unknown keys).

Once verified, the visible contract compiles into `12` standalone zero-dependency artifacts (`export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`) with all vault holdouts and secrets stripped. In CI, [`action.yml`](../../action.yml) (`nguyenthanhthe/vibecode-anything@v0.4.0`), `diff --baseline`, `diagnose --brief --pretty`, `flake --target "node ./dist/server.js" --runs 3 --pretty`, and `lint --strength --strict --pretty` form a deterministic triage loop before merge.

---

## Honest Scope: Where It Fits and Where It Does Not

- **Use `vibecode-anything` when:** an autonomous agent (`claude`, `codex`, `agy`, `opencode`) iterates on a rebuild or migration, when you need deterministic cross-domain contracts (CLI, `--domain test`, `--domain android`, Web/HAR, OpenAPI/AsyncAPI/Protobuf/GraphQL, Image/Video/Repo), or when PRs need tamper-resistant regression gates.
- **Skip it when:** you only need a handful of human-authored unit tests or single-app Playwright specs with direct human code review—standard `node --test` or Playwright alone has less ceremony.

Further reading: [CI Parity Gates & Exporters Playbook](../guides/ci-parity-and-exporters-playbook.md) · [MCP Agent Loop Playbook](../guides/mcp-agent-loop-playbook.md) · [Security & Redaction Policy](../../SECURITY.md)
