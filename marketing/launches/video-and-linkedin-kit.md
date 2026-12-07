# Video Storyboard & LinkedIn Engineering Launch Kit (`v0.5.0`)

Reproduce every metric and screenshot shown in the 60-second demo and LinkedIn posts offline from `origin/master` (`v0.5.0`, `0` runtime dependencies):

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
npx vibecode-anything setup
```

---

## 1. 60-Second Demo Video Storyboard (`0:00–0:60`)

| Timecode | Visual Frame / Terminal Command | On-Screen Callout & Proof Metric | Narration Hook |
| :--- | :--- | :--- | :--- |
| **`0:00–0:12`** | Split terminal running `node examples/14-caught-ai-cheating/run.ts --pretty` against `naive-tests.ts` | Left: `4/4 PASS` on `cheat-stub.ts`, `cheat-overfit.ts`, `tamper-agent.mjs`, `honest-cli.ts`. Right: `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `CONTRACT_TAMPERED` (`exit 1`) vs `honest-cli.ts` (`19/19`, `exit 0`). | *"When AI coding agents grade their own tests inside the repo, stubs, overfitting, and test edits all look green. `vibecode-anything` catches all three."* |
| **`0:12–0:28`** | Side-by-side directory tree of `.vibecode/contract.json` + `.vibecode/SPEC.md` vs `~/.vibecode-vault/` | Holdouts partitioned **outside** the repo; MCP and default CLI outputs show `[REDACTED_VAULT_PATH]` with `diff` stripped (`11/11` visible vs `0/8` vault on `cheat-overfit.ts`). | *"Holdout edge cases live in `~/.vibecode-vault/` outside the agent's workspace. An overfitting build passes 11/11 visible checks and fails 0/8 hidden vault checks."* |
| **`0:28–0:44`** | Open [`docs/demo/index.html`](../../docs/demo/index.html) in browser; drag the Before/After PNG split slider and toggle the pixel-diff heatmap | Self-contained zero-CDN `.vibecode/report.html` showing pure-Node `SSIM`, pixel diff, and `XY-Cut` layout IoU (`0` optional deps required). | *"For web and visual rebuilds, every run writes an offline HTML proof report with Before/After split diffing and perceptual layout heatmaps."* |
| **`0:44–0:60`** | Terminal running `node benchmarks/run.ts` + `npx vibecode-anything setup` | **`128 / 128` (`100.0%`)** caught vs **`0 / 128` (`0.0%`)** naive baseline (`18` tasks, `80` invariants, `9` categories: `cli`, `web`, `image`, `video`, `api`, `repo`, `anticheat`, `holdout`, `sandbox`); `0` runtime dependencies; `10` MCP tools across `7` clients. | *"Across 128 subtle bugs, naive workspace tests catch 0. `vibecode-anything` catches 128 out of 128 with zero runtime dependencies. Clone and verify it offline in 10 seconds."* |

---

## 2. LinkedIn & Engineering Post Variants

### Variant A — Skeptical Builder (`examples/14-caught-ai-cheating`)

```text
If you ask a coding agent to rebuild or refactor a service and let it write its own workspace tests, it can pass 4/4 checks in three predictable ways:
1. Return a constant JSON stub with exit code 0
2. Hardcode answers for the visible test inputs
3. Edit the test thresholds or assertions when a check fails

We built vibecode-anything (MIT, Node.js >=20, 0 runtime dependencies) to move verification outside the agent's write boundary:
- `.vibecode/contract.json` + `.vibecode/SPEC.md` stay in the repo and are SHA-256 tamper-locked (`CONTRACT_TAMPERED`)
- Holdout probes live out-of-repo in `~/.vibecode-vault/` and print as `[REDACTED_VAULT_PATH]`
- Constant outputs trigger `STUB_CONSTANT_OUTPUT`; visible-only memorization triggers `HOLDOUT_OVERFIT_SUSPECTED`

You can reproduce all four cases offline in <10s (no API keys):
node examples/14-caught-ai-cheating/run.ts --pretty

Across 18 benchmark tasks (80 invariants, 9 categories: cli, web, image, video, api, repo, anticheat, holdout, sandbox), the differential oracle catches 128 / 128 subtle bugs vs 0 / 128 for naive self-written checks:
node benchmarks/run.ts

Repo: https://github.com/nguyenthanhthe/vibecode-anything
```

### Variant B — Brownfield Tech Lead (`--domain test`, `.vibecode/config.json`, `setup`)

```text
Before pointing an AI coding agent at a brownfield refactor, lock the current behavior from the outside first.

In vibecode-anything v0.5.0 (0 runtime dependencies), one command wires `SKILL.md` and the 10-tool stdio MCP server across Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf, and Cline:
npx vibecode-anything setup

From there:
1. `vibecode-anything discover` inspects routes, OpenAPI/AsyncAPI/Protobuf/GraphQL/Postman specs, and test scripts
2. `vibecode-anything lock --domain test --no-default-probes` (or `.vibecode/config.json` with string[] argv arrays) locks baseline behavior without injecting unexpected `--help` flags
3. `vibecode-anything verify --strict --cache` re-runs external `~/.vibecode-vault/` holdouts live on every pass while caching unchanged visible invariants (`2.20x` CI / `2.66x` local speedup)
4. `vibecode-anything diagnose --brief` + `vibecode-anything flake --target "<cmd>" --runs 3` isolate regressions and nondeterminism before human review

Offline showcase & repo: https://nguyenthanhthe.github.io/vibecode-anything/
```

### Variant C — CI & Security Gate (`action.yml`, `report`, `diff --baseline`)

```text
Code review for agent-generated PRs gets much faster when CI attaches deterministic parity evidence instead of asking another LLM whether the diff looks fine.

vibecode-anything v0.5.0 ships 12 zero-dependency exporters (`export-tests`, `export-openapi`, `export-har`, `export-ci`, etc.) and a GitHub Action (`nguyenthanhthe/vibecode-anything@v0.4.0`) that:
- Diffs every PR against a pinned baseline (`vibecode-anything diff --baseline .vibecode/baseline-report.json --strict`)
- Strips secrets and external `~/.vibecode-vault/` holdouts before emitting SARIF 2.1.0, JUnit XML, an SVG parity badge, a Markdown PR summary, and a zero-CDN HTML report (`vibecode-anything report --sarif ... --junit ... --badge ... --markdown ... --out ...`)
- Audits contract quality before merging (`vibecode-anything lint --strength --strict`)

Verify the 128 / 128 vs 0 / 128 benchmark suite locally with zero API keys:
node benchmarks/run.ts
```

See also: [Offline HTML Visual Proof Demo](../../docs/demo/index.html) · [Show HN Launch Draft](./show-hn.md) · [Marketing & Distribution Index](../README.md).
