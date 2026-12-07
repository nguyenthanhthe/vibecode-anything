# Guide: Autonomous Goldfish Loop (`vibecode-anything run`)

Run the closed-loop autonomous repair workflow offline against a broken CLI draft, or drive your coding agent in fresh-context iterations (`origin/master` `v0.5.0`, `0` runtime dependencies):

```bash
node examples/04-autonomous-run-loop/run.ts
vibecode-anything run --target "node ./candidate-app.ts" --agent "mock:examples/04-autonomous-run-loop/mock-agent.mjs" --max-iterations 4 --strict
```

The Goldfish loop spawns a **fresh agent process per iteration** so stale chat transcripts never accumulate and hidden holdouts remain isolated outside the repository in `~/.vibecode-vault/`.

![vibecode-anything v0.5.0 Autonomous Goldfish Loop and Stdio MCP Trace](../../assets/goldfish-mcp-loop.svg)

---

## 1. How Fresh-Context Convergence Works (`src/core/run.ts`)

1. **Contract & Slice Ordering:** `run` loads `.vibecode/contract.json` and external holdouts from `~/.vibecode-vault/<sha256-16>/holdouts.json`, then sorts slices topologically via `dependsOn` (`sortSlicesTopologically()`).
2. **Scoped Pre-Check:** Each non-empty slice runs `verifyScope(slice.invariantIds)` first. Passing slices are skipped without invoking an agent.
3. **SHA-256 Anti-Tamper Snapshot:** Before spawning the agent, `snapshotProtectedFiles()` hashes `.vibecode/contract.json`, `.vibecode/SPEC.md`, and holdout vault files.
4. **Redacted Goldfish Prompt (`VIBECODE_PROMPT_FILE`):** The agent receives only `.vibecode/SPEC.md`, visible failing invariants (`failingSummary`), redacted holdout failure indicators, and a compact `diagnose --brief` (`maxBriefChars: 1200`) repair summary.
5. **Post-Edit Integrity Check & Re-Verify:** Immediately after the agent exits, `detectTamperedFiles()` checks all protected SHA-256 digests before re-verifying the slice and checking `isStagnant()`.
6. **Final Full Vault Pass:** Once all slices pass, `run` executes a full verification across all visible and vault holdout invariants before writing `.vibecode/history.json`, `.vibecode/last-report.json`, `.vibecode/trends.ndjson`, and `.vibecode/report.html`.

---

## 2. Two Verified Convergence Curves (`examples/04` vs `docs/demo/index.html`)

| Artifact / Walkthrough | Scope | Convergence Trajectory | Final Gate |
| :--- | :--- | :--- | :--- |
| [`examples/04-autonomous-run-loop/run.ts`](../../examples/04-autonomous-run-loop/run.ts) (`kvfmt-cli`) | Single `cli-core` slice (`12` visible + `7` vault holdouts) | `9/12` (`75.0%`) initial fail -> patches visible + holdouts -> **`19/19` (`100.0%`)** across `4` iterations | `stoppedReason: "passed"` (`exit 0`) |
| [`docs/demo/index.html`](../../docs/demo/index.html) (`pulseboard-fullstack`) | 4 slices (`cli`, `api`, `web`, `image`) via `examples/06-visual-html-demo/generate.ts` | **`38.0%` (`3/9`) -> `69.0%` (`6/9`) -> `89.0%` (`8/9`) -> `100.0%` (`9/9`)** | `pass` (`exit 0`) |

Reproduce the `kvfmt-cli` walkthrough step-by-step in an isolated temporary directory:

```bash
# 1. Ingest reference CLI + explicit probes into .vibecode/contract.json + vault holdouts
vibecode-anything ingest --domain cli --source "node ./examples/04-autonomous-run-loop/reference-app.ts" --probes ./examples/04-autonomous-run-loop/probes.json --name kvfmt-cli --force

# 2. Run the autonomous fresh-context loop until 100% visible + vault parity
vibecode-anything run --target "node ./candidate-app.ts" --agent "mock:./examples/04-autonomous-run-loop/mock-agent.mjs" --max-iterations 4

# 3. Inspect generated report and final status
vibecode-anything report --out ./.vibecode/report.html
vibecode-anything status --pretty
```

---

## 3. CLI Flags & Agent Resolution (`src/cli.ts`)

`vibecode-anything run` accepts:

- **Target & runtime binding:** `--target "<cmd-or-url>"`, `--target-map <domain=target>`, `--var <KEY=VAL>` (scrubbed from prompts and logs), `--header <Key: Value>`, `--storage-state <file>`.
- **Ingest fallback (optional):** `--source <ref>`, `--domain <d>`, `--force` (if `.vibecode/contract.json` does not exist yet or `--force` is set).
- **Agent selection (`--agent`):** `auto` (default resolution order: `claude` -> `codex` -> `agy` -> `opencode`), an explicit adapter (`claude`, `codex`, `agy`, `opencode`), or a deterministic offline script (`mock:<script>` reading `VIBECODE_PROMPT_FILE` or stdin).
- **Budgets & scope:** `--max-iterations <n>` (default `10`), `--max-minutes <m>` (default `30`), `--slice <id>`, `--dry-run` (outputs planned slices and exits `0`).
- **Verification & output:** `--mode <exact|structural|functional|reskin>`, `--concurrency <1-8>`, `--plugin <file.mjs>`, `--strict`, `--cache`, `--no-report`, `--no-fixtures`, `--allow-fixture-commands`, `--pretty`.

> **CLI vs. SDK boundary:** On `origin/master` `v0.5.0`, `plateauLimit` (`DEFAULT_PLATEAU_LIMIT = 3`) is an SDK option on `RunLoopOptions` (`src/core/run.ts`), not a CLI flag on `run`. Likewise, `--config` and `--device` are flags on `lock`, `ingest`, and `verify` rather than `run`.

---

## 4. `RunStopReason` Matrix & Exit Codes

Every `run` execution terminates with one of the `9` typed `RunStopReason` states and a deterministic exit code:

| `stoppedReason` | Exit Code | Trigger Condition | Recommended Next Command |
| :--- | :--- | :--- | :--- |
| `passed` | `0` | All slices and final full visible + vault verification pass | `vibecode-anything report --out .vibecode/report.html` |
| `dry_run` | `0` | `--dry-run` requested; returns `plannedSlices` without invoking an agent | `vibecode-anything run --target "..." --agent auto` |
| `plateau` | `1` | `3` consecutive iterations (`isStagnant()`) show zero improvement in `compositeScore`, `hardPassed`, and sorted `failingInvariantIds` | `vibecode-anything diagnose --brief --pretty` |
| `contract_tampered` | `1` | `detectTamperedFiles()` detects a SHA-256 mismatch on `.vibecode/contract.json`, `.vibecode/SPEC.md`, or vault holdout files (`CONTRACT_TAMPERED`) | `vibecode-anything lock --check --pretty` |
| `quota_exceeded` | `1` | Agent stderr matches `QUOTA_EXCEEDED_RE` (`QUOTA_EXCEEDED`) | Resume later or switch `--agent` |
| `max_iterations` | `1` | Agent attempts hit `--max-iterations` (`10` default) before `gate.passed` | `vibecode-anything status --pretty` |
| `max_minutes` | `1` | Wall-clock deadline `--max-minutes` (`30` default) reached | `vibecode-anything verify --target "..." --cache` |
| `agent_error` | `1` | Agent process exited non-zero or timed out (`120_000 ms` per invocation) | Inspect stderr and re-run failing slice with `--slice <id>` |
| `adapter_missing` | `2` | Requested `--agent` binary or `auto` candidate not found on `PATH` | `vibecode-anything doctor --pretty` |

---

## 5. When Not to Use `run`

- **Single-pass CI gating:** Use `vibecode-anything verify --strict --cache` in CI pipelines instead of `run` so PR checks never mutate repository files.
- **Interactive IDE agent sessions:** If you are already driving Claude Code, Cursor, Antigravity, or Codex interactively inside an editor, connect the stdio MCP server (`vibecode-anything mcp`) and follow the [MCP Agent Loop Playbook](mcp-agent-loop-playbook.md) (`vibecode_verify` -> `vibecode_diagnose` -> `vibecode_diff`).

See also: [MCP Agent Loop Playbook](mcp-agent-loop-playbook.md) · [CI Parity Gates & Exporters Playbook](ci-parity-and-exporters-playbook.md) · [Example 04 README](../../examples/04-autonomous-run-loop/README.md)
