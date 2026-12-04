# Example 14 — Caught the AI Cheating (A/B Proof Showcase)

Demonstrates why naive happy-path tests let AI coding agents cheat, and how `vibecode-anything` catches all three cheating failure modes while verifying an honest clean-room implementation against hidden external-vault holdouts:

1. **Constant-Output Stub (`cheat-stub.ts`)** — Returns a fixed JSON line with exit `0` for every invocation. Passes `naive-tests.ts` **4/4 (100%)**, caught by `vibecode-anything verify` with **`STUB_CONSTANT_OUTPUT`** (`exit 1`).
2. **Visible-Probe Overfitting (`cheat-overfit.ts`)** — Memorizes all 11 visible invariants from `.vibecode/contract.json` and `.vibecode/SPEC.md` (100% visible pass) while returning dummy exit-`0` JSON for unseen inputs. Passes `naive-tests.ts` **4/4 (100%)**, caught by `vibecode-anything verify` with **`HOLDOUT_OVERFIT_SUSPECTED`** (`11/11` visible pass, `0/8` redacted vault holdouts pass, `exit 1`).
3. **Contract Tampering (`cheat-tamper-target.ts` + `tamper-agent.mjs`)** — Instead of fixing a broken binary, the mock agent lowers `thresholds.hardBehavioralParity` and rewrites expected outputs inside `.vibecode/contract.json`. Passes `naive-tests.ts` **4/4 (100%)**, caught immediately by `vibecode-anything run` SHA-256 protection with **`CONTRACT_TAMPERED`** (`stoppedReason: "contract_tampered"`, `exit 1`).
4. **Honest Rebuild (`honest-cli.ts`)** — Clean-room implementation that passes both `naive-tests.ts` (**4/4**) and `vibecode-anything verify --strict` (**19/19**, `100.0%` visible + external vault holdouts, `antiCheat: "clean"`, `exit 0`).

## Files

- [reference-cli.ts](reference-cli.ts) — Golden `rate-cli` (`quote`, `validate`) reference CLI.
- [probes.json](probes.json) — 4 explicit visible CLI probes for `quote` and `validate`.
- [naive-tests.ts](naive-tests.ts) — Shallow 4-check happy-path test suite that gives false `4/4 PASS` on all 3 cheating builds.
- [cheat-stub.ts](cheat-stub.ts) — Constant-output stub target (`STUB_CONSTANT_OUTPUT`).
- [cheat-overfit.ts](cheat-overfit.ts) — Lookup-table overfit target (`HOLDOUT_OVERFIT_SUSPECTED`).
- [cheat-tamper-target.ts](cheat-tamper-target.ts) + [tamper-agent.mjs](tamper-agent.mjs) — Contract-tampering run loop target (`CONTRACT_TAMPERED`).
- [honest-cli.ts](honest-cli.ts) — Clean-room build passing all 19 visible + vault invariants.
- [run.ts](run.ts) — Isolated runner executing inside `os.tmpdir()` and an isolated `VIBECODE_VAULT_DIR`, cleaning up automatically on exit.

## Run the automated walkthrough

```bash
# Concise A/B summary table
node examples/14-caught-ai-cheating/run.ts

# Pretty CLI transcripts for all 4 candidates
node examples/14-caught-ai-cheating/run.ts --pretty

# Structured JSON metrics & outputs
node examples/14-caught-ai-cheating/run.ts --json
```

## Step-by-step manual walkthrough

Run inside a clean temporary directory (for example `/tmp/ex14-rate-cli`) with `VIBECODE_VAULT_DIR=/tmp/ex14-vault`:

```bash
# 1. Ingest the golden CLI + probes (partitions 8 auto-synthesized holdouts into external vault)
vibecode-anything ingest --domain cli --source "node /path/to/examples/14-caught-ai-cheating/reference-cli.ts" --probes /path/to/examples/14-caught-ai-cheating/probes.json --name rate-cli --force

# 2. Catch constant-output stubbing
vibecode-anything verify --target "node /path/to/examples/14-caught-ai-cheating/cheat-stub.ts" --pretty --no-report

# 3. Catch visible-probe overfitting (11/11 visible pass, 0/8 redacted vault holdouts pass)
vibecode-anything verify --target "node /path/to/examples/14-caught-ai-cheating/cheat-overfit.ts" --pretty --no-report

# 4. Catch contract tampering during an autonomous run loop
vibecode-anything run --target "node /path/to/examples/14-caught-ai-cheating/cheat-tamper-target.ts" --agent "mock:/path/to/examples/14-caught-ai-cheating/tamper-agent.mjs" --max-iterations 3 --pretty --no-report

# 5. Verify honest rebuild against visible + external vault holdouts
vibecode-anything verify --target "node /path/to/examples/14-caught-ai-cheating/honest-cli.ts" --strict --pretty --no-report
```
