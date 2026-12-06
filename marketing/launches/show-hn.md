# Show HN: vibecode-anything v0.5.0 – Differential oracle with external holdouts for AI coding agents

## Submission Metadata

- **Title:** `Show HN: vibecode-anything – Differential oracle with out-of-repo holdouts for AI agents`
- **Target URL:** `https://github.com/nguyenthanhthe/vibecode-anything`
- **Live Showcase:** `https://nguyenthanhthe.github.io/vibecode-anything/`
- **Local Proof (`origin/master` `v0.5.0`):** `node examples/14-caught-ai-cheating/run.ts --pretty` · `node benchmarks/run.ts`

## Opening Comment (Skeptical-Engineer First Person)

When you ask Claude Code, Codex, Cursor, or any coding agent to rebuild or refactor a service, letting the agent write and run tests inside the same workspace creates a predictable failure mode: the agent grades its own homework. In practice, models stub constant outputs, memorize the visible test cases, or edit assertions when a holdout check fails.

I built [`vibecode-anything`](https://github.com/nguyenthanhthe/vibecode-anything) (MIT, pure Node.js `>=20`, `0` runtime dependencies) to enforce differential verification from the outside.

### How it works

1. **Ingest a reference** (a live CLI, `--domain test` runner, `--domain android` ADB app, web URL/HAR, OpenAPI/AsyncAPI/Protobuf/GraphQL/Postman/Bruno spec, image, video, or ESM/TS repo) into:
   - `.vibecode/contract.json` (hard + soft invariants, dependency-ordered slices)
   - `.vibecode/SPEC.md` (deterministic spec compiled without an LLM)
   - `~/.vibecode-vault/<sha256-16>/holdouts.json` (auto-partitioned holdouts and `--holdout-route` paths stored **outside** the repository)
2. **Verify and repair in a fresh-context loop (`run` or stdio MCP):** Each iteration passes only `.vibecode/SPEC.md` and redacted failing diffs. Holdout failure details stay hidden behind `[REDACTED_VAULT_PATH]` (only inspectable locally via CLI `--reveal-holdouts`).
3. **Anti-cheat & tamper detection:** `verify` and `run` flag constant-output stubs (`STUB_CONSTANT_OUTPUT`), visible-only overfitting (`HOLDOUT_OVERFIT_SUSPECTED`), and SHA-256 contract/spec edits (`CONTRACT_TAMPERED`).
4. **Offline proof:** Every `verify` and `run` writes a zero-CDN `.vibecode/report.html` with Before/After PNG split diffing, convergence curves, and redacted diffs.

### Reproduce the A/B cheating proof locally (offline, `<10s`)

```bash
git clone https://github.com/nguyenthanhthe/vibecode-anything.git
cd vibecode-anything
npm ci && npm run build
node examples/14-caught-ai-cheating/run.ts --pretty
```

That runs four candidate implementations of `rate-cli` against both a 4-check workspace smoke suite (all four score `4/4 PASS`) and `vibecode-anything` (`11` visible invariants + `8` external vault holdouts = `19` total):
- `cheat-stub.ts` -> caught with `STUB_CONSTANT_OUTPUT` (`0/19`, `exit 1`)
- `cheat-overfit.ts` -> caught with `HOLDOUT_OVERFIT_SUSPECTED` (`11/11` visible, `0/8` vault, `exit 1`)
- `tamper-agent.mjs` -> caught with `CONTRACT_TAMPERED` (`exit 1`)
- `honest-cli.ts` -> `19/19` (`antiCheat=clean`, `exit 0`)

### Benchmark numbers (reproducible with `node benchmarks/run.ts`)

Across `18` tasks and `80` invariants (`128` injected subtle mutants across `cli`, `web`, `image`, `video`, `api`, `repo`, `anticheat`, `holdout`, and `sandbox`):
- Naive baseline caught: **`0 / 128` (`0.0%`)**
- `vibecode-anything` oracle caught: **`128 / 128` (`100.0%`)**
- Warm `--cache` replay on `01-cli-csv-tool`: caches `13 / 17` visible invariants while keeping all `4 / 4` external vault holdouts live (`2.20x` CI baseline `14,729 ms -> 6,706 ms`; `2.66x` measured locally `4,848.9 ms -> 1,819.6 ms`).

### What is new in `v0.5.0`

- `--version` / `-v` printed directly from `package.json`
- `--domain test` + `--no-default-probes`: wrap existing test runners without injecting unexpected `--help` / `-h` probes (`exitCode === 0` + duration-stripped stdout markers)
- `--domain android` + `--device <serial>`: ADB APK install/launch/`pidof`, `logcat AndroidRuntime:E` crash check, `uiautomator` XML UI assertions, and Windows-safe `screencap` visual parity
- `.vibecode/config.json` + `--config <path>` with `string[]` argv arrays (`CommandSpec`) to avoid shell-quoting bugs on Windows PowerShell
- `setup --update` + `doctor` `SKILL.md` version-drift detection across all `7` supported coding clients (`claude-code`, `cursor`, `antigravity`, `codex`, `opencode`, `windsurf`, `cline`)
- `31` CLI subcommands (including `diagnose`, `flake`, and `12` zero-dep exporters) and `10` stdio MCP tools (`vibecode_discover`, `vibecode_lock`, `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_report`).

### Where it does NOT fit

If you only need end-to-end assertions for a single Playwright web app with human-reviewed tests, standard Playwright is simpler. `vibecode-anything` pays off when an autonomous coding agent is iterating without constant human review, or when you need cross-domain parity (API + CLI + web + visual) pinned outside the agent's write path.

Happy to answer questions on the holdout redaction model, pure-Node PNG/SSIM/XY-cut implementation, or the Windows `CommandSpec` argv work.

## Key Links for Comment / Verification

- [Example 14 — Caught the AI Cheating](../../examples/14-caught-ai-cheating/README.md)
- [Benchmark Runner](../../benchmarks/run.ts)
- [Security & Redaction Policy](../../SECURITY.md)
