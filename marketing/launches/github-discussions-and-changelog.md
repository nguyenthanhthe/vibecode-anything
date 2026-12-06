# Copy-Ready Release Notes & GitHub Discussions Post (`v0.5.0`)

> **Distribution Status:** Copy-ready draft for GitHub Releases (`v0.5.0`) and GitHub Discussions ("Show & Tell" / RFC), strictly scoped to **`origin/master` (`v0.5.0`)**.

Verify locally from `origin/master` in `<15s` (`0 runtime dependencies`, Node.js `>=20`):

```bash
npx vibecode-anything setup
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

---

## Part A — Copy-Ready `v0.5.0` Release Notes (GitHub Releases / Changelog Digest)

### `vibecode-anything v0.5.0` — Brownfield Test Runner, `.vibecode/config.json`, Android ADB & Hardened CLI/MCP Parity

`vibecode-anything` is a local-first CLI & stdio MCP differential verification engine (`0 runtime dependencies`, MIT, Node.js `>=20`) that isolates holdouts outside the repository in `~/.vibecode-vault/` so coding agents cannot grade their own homework.

#### Highlights in `v0.5.0`

- **Brownfield test-runner parity (`--domain test` & `--no-default-probes`):** Wrap existing suites (`node --test`, `pytest`, `vitest`, custom scripts) in a single invocation without injecting unwanted `--help` / `-h` / `--version` CLI probes, stripping volatile timings (`ms`, `duration_ms`, timestamps) while asserting `exitCode === 0` and pass/fail summaries.
- **Cross-platform `.vibecode/config.json` & `--config <path>` (`CommandSpec` `string[]`):** Pass `source`, `target`, and `probes` as JSON argv arrays (`["node", "--test", "test/payments.test.ts"]`) across `lock`, `ingest`, and `verify` to avoid Windows PowerShell quote mangling.
- **Native Android verification (`--domain android --device <serial>`):** Verify installed packages or APKs (`app.apk::pkg/activity`) over ADB (`pm path`, `am start -W`, `pidof`, `logcat AndroidRuntime:E`, `uiautomator` XML hierarchy, and Windows-safe `screencap` PNG parity) with zero external UI test frameworks.
- **Full `31`-command CLI & `10`-tool stdio MCP surface:**
  - `31` CLI subcommands (`discover`, `lock`, `init`, `ingest`, `verify`, `run`, `watch`, `status`, `diff`, `diagnose`, `flake`, `lint`, `report`, `mock`, `audit`, `impact`, `setup`, `doctor`, `mcp`, plus `12` zero-dep `export-*` generators).
  - `10` stdio MCP tools (`vibecode_discover`, `vibecode_lock`, `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_report`), `4` resources (`vibecode://contract`, `vibecode://spec`, `vibecode://last-report`, `vibecode://report`), and `2` prompts (`vibecode_rebuild_slice`, `vibecode_fix_failures`).
- **`setup --update` & `doctor` drift detection:** Idempotently refresh `SKILL.md` and MCP registrations across `7` coding clients (`claude-code`, `cursor`, `antigravity`, `codex`, `opencode`, `windsurf`, `cline`), plus `--version` / `-v` read directly from `package.json`.

#### Reproducible Benchmark & Anti-Cheat Proof

- **`128 / 128` (`100.0%`) vs `0 / 128` (`0.0%`) naive baseline:** Verified across `18` tasks, `80` invariants, and `9` categories (`cli`, `web`, `image`, `video`, `api`, `repo`, `anticheat`, `holdout`, `sandbox`) via `node benchmarks/run.ts`.
- **Warm `--cache` replay:** `2.20x` faster on `01-cli-csv-tool` (`14,729 ms -> 6,706 ms` CI baseline; `13 / 17` visible invariants cached while keeping all `4 / 4` external vault holdouts live).
- **Zero-CDN CI & PR Gates:** Pin `nguyenthanhthe/vibecode-anything@v0.4.0` in GitHub Actions to run strict gates and emit `.vibecode/report.html`, `.vibecode/report.sarif`, `.vibecode/junit.xml`, `.vibecode/parity-badge.svg`, and `.vibecode/pr-summary.md`.

---

## Part B — Copy-Ready GitHub Discussions "Show & Tell" / RFC Thread

- **Title:** `Show & Tell / RFC: External Holdout Vaults + Goldfish Fresh-Context Loops (v0.5.0)`
- **Category:** `Show and tell`

When an AI coding agent writes tests inside the workspace it is editing, three failure modes show up immediately in practice:
1. Constant-output stubs (`STUB_CONSTANT_OUTPUT`) that return canned text for known smoke commands.
2. Fixture memorization (`HOLDOUT_OVERFIT_SUSPECTED`) where visible cases pass while unseen boundary cases fail.
3. Silent assertion edits (`CONTRACT_TAMPERED`) to turn a failing test file green.

In `v0.5.0` (`0 runtime dependencies`, pure Node.js `>=20`), `vibecode-anything` splits verification into:
- `.vibecode/contract.json` + `.vibecode/SPEC.md` (locked with SHA-256 checksums in `.vibecode/lock.json`)
- `~/.vibecode-vault/<sha256-16>/holdouts.json` (auto-synthesized and `--holdout-route` invariants stored outside the repo, redacted behind `[REDACTED_VAULT_PATH]` in MCP and HTML reports)
- Fresh-context `run` loops (`VIBECODE_PROMPT_FILE` + `diagnose --brief`) and `10` stdio MCP tools (`vibecode_verify`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_diff`, `vibecode_report`)

### Reproduce locally in 10 seconds

```bash
git clone https://github.com/nguyenthanhthe/vibecode-anything.git
cd vibecode-anything
npm ci && npm run build
node examples/14-caught-ai-cheating/run.ts --pretty
node examples/04-autonomous-run-loop/run.ts
node benchmarks/run.ts
```

### RFC Questions for Contributors & Teams

1. **Additional `--domain` targets:** Which runtime targets would help your team next after `--domain test` and `--domain android` (e.g., iOS Simulator `xcrun simctl`, gRPC reflection, or SQL migration diffs)?
2. **Holdout synthesis rules:** Which edge-case probes should `ingest` synthesize automatically into `~/.vibecode-vault/` for REST/GraphQL/CLI contracts without slowing down `--cache` runs?
3. **CI exporter formats:** Beyond the `12` built-in `export-*` subcommands and SARIF 2.1.0 / JUnit XML / PR Markdown / SVG badge outputs, what downstream schema or test runner format is missing?

See also: [GitHub Actions SARIF, JUnit & Badges Guide](../guides/github-actions-sarif-and-badges.md) · [Autonomous Goldfish Loop Guide](../guides/goldfish-autonomous-run-loop.md) · [Visual Image & Video Parity Guide](../guides/visual-image-video-parity.md)
