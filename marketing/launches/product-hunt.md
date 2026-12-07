# Product Hunt Launch Kit (`origin/master` `v0.5.0`)

Verify every claim locally against `origin/master` (`v0.5.0`, Node.js `>=20.0.0`, `0` runtime dependencies):

```bash
npx vibecode-anything setup
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

- **Target Repository:** `https://github.com/nguyenthanhthe/vibecode-anything`
- **Live Showcase:** `https://nguyenthanhthe.github.io/vibecode-anything/`
- **License / Stack:** MIT · Node.js `>=20.0.0` · `0` runtime dependencies (`"dependencies": {}`)

---

## 1. Taglines (`<= 60` chars each)

| Option | Tagline | Length | Limit |
| :--- | :--- | ---: | :---: |
| **Primary** | `Differential oracle & vault holdouts for AI coding agents` | `57` | `<= 60` |
| **Alt A** | `Stop AI coding agents from grading their own homework` | `53` | `<= 60` |
| **Alt B** | `Out-of-repo verification for AI CLI, API, and web builds` | `56` | `<= 60` |
| **Alt C** | `Catch AI stubs and overfitting with external vault gates` | `56` | `<= 60` |

## 2. Short Description (`254` / `260` chars)

```text
vibecode-anything compiles a reference CLI, API, web app, image, video, test suite, or Android build into a visible contract plus sealed ~/.vibecode-vault/ holdouts. Zero runtime deps, 10 MCP tools, and anti-cheat gates catch 128/128 bugs vs 0/128 naive.
```

- **Topics:** Developer Tools · Artificial Intelligence · Testing & QA · Open Source · CLI

---

## 3. Maker First Comment (Skeptical-Engineer Framing)

Hey Product Hunt — I built `vibecode-anything` (`v0.5.0`, MIT, `0` runtime dependencies) after watching coding agents repeatedly pass workspace smoke tests by cutting corners: returning hardcoded JSON, memorizing the visible fixtures, or editing assertions when a check failed.

When an agent writes and runs tests inside the same repository it edits, it controls both the code and the grading rubric. `vibecode-anything` moves the verification boundary outside the repository.

### Register in 10 seconds or run the offline proofs

```bash
# Auto-register stdio MCP + SKILL.md across Claude Code, Cursor, Codex, Antigravity, OpenCode, Windsurf, Cline
npx vibecode-anything setup

# Offline A/B cheating proof (<10s, 4 candidates all pass 4/4 workspace tests)
node examples/14-caught-ai-cheating/run.ts --pretty

# Full 18-task, 80-invariant, 128-mutant differential benchmark
node benchmarks/run.ts
```

### What happens in `examples/14-caught-ai-cheating/run.ts --pretty`

Four `rate-cli` candidates all score `4/4 PASS` against a standard workspace smoke suite, then face `11` visible invariants + `8` external vault holdouts (`19` total):

- `cheat-stub.ts` -> rejected with `STUB_CONSTANT_OUTPUT` (`0/19`, `exit 1`)
- `cheat-overfit.ts` -> rejected with `HOLDOUT_OVERFIT_SUSPECTED` (`11/11` visible, `0/8` external vault holdouts, `exit 1`)
- `tamper-agent.mjs` -> rejected with `CONTRACT_TAMPERED` (`.vibecode/contract.json` SHA-256 mismatch, `exit 1`)
- `honest-cli.ts` -> passes `19/19` (`antiCheat=clean`, `exit 0`)

### Benchmark numbers (`node benchmarks/run.ts`)

Across `18` tasks and `80` invariants covering `128` injected subtle bugs across all `9` categories (`api: 58`, `anticheat: 19`, `cli: 15`, `web: 12`, `holdout: 6`, `image: 5`, `video: 5`, `repo: 5`, `sandbox: 3`):

- **Naive smoke baseline:** `0 / 128` (`0.0%`) caught
- **`vibecode-anything` differential oracle:** `128 / 128` (`100.0%`) caught
- **Warm `--cache` replay (`01-cli-csv-tool`):** `2.20x` CI speedup (`14,729 ms -> 6,706 ms`), caching `13 / 17` visible invariants while always re-running all `4 / 4` external vault holdouts live.

### What ships in `v0.5.0`

- **Multi-domain ingestion:** CLI, `--domain test` (`--no-default-probes`), `--domain android` (`--device <serial>`), Web/HAR, OpenAPI/AsyncAPI/Protobuf/GraphQL/Postman/Bruno/Insomnia, Image (pure-Node PNG/SSIM/YIQ/XY-cut), Video (monotone DP), and ESM/TS Repo exports.
- **CLI & Agent Surface:** `31` CLI subcommands (`77` flags), `10` stdio MCP tools (`4` resources, `2` prompts), `.vibecode/config.json` with shell-safe `string[]` `CommandSpec` argv arrays, and `12` zero-dep exporters (`export-tests`, `export-ci`, `export-openapi`, `export-mcp`, `export-server`, and more) with holdouts stripped.
- **Offline Proof & CI Gate:** Zero-CDN `.vibecode/report.html` + GitHub Action (`nguyenthanhthe/vibecode-anything@v0.4.0`) + `diagnose` / `flake` / `lint --strength`.

Happy to dig into the vault redaction boundary, pure-Node image/video oracles, or where a deterministic contract oracle is overkill.

---

## 4. Gallery Slide Briefs (4 Slides)

| Slide | Visual Asset | On-Slide Proof | Caption |
| :---: | :--- | :--- | :--- |
| **01** | [v0.5.0 Closed-Loop Architecture](../../assets/architecture-v05.svg) | Ingest -> External `~/.vibecode-vault/` -> Fresh-context repair (`10` MCP tools) -> Parity gate | Deterministic `.vibecode/SPEC.md` + out-of-repo holdouts with `0` runtime deps |
| **02** | [Caught the AI Cheating A/B Proof](../../assets/caught-cheating-ab.png) | `4/4` naive pass vs `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, `CONTRACT_TAMPERED`, `19/19` honest | Real terminal capture from `node examples/14-caught-ai-cheating/run.ts --pretty` |
| **03** | [Config, Holdout Vault & 12-Exporter CI Gate](../../assets/ci-vault-export-gate.svg) | `CommandSpec` `string[]` argv -> SHA-256 vault -> `12` stripped exporters -> `action.yml` triage loop | `128 / 128` mutants caught vs `0 / 128` naive across `18` tasks and `9` categories |
| **04** | [Offline HTML Parity Report Preview](../../assets/report-preview.svg) | Zero-CDN `.vibecode/report.html` with Before/After PNG diffing, convergence chart, and `[REDACTED_VAULT_PATH]` | Inspect parity locally without leaking vault holdouts into agent context |

---

## 5. Skeptical-Engineer FAQ

- **How do you stop an agent from reading `~/.vibecode-vault/` directly?**
  Holdout payloads live outside the repository under `~/.vibecode-vault/<sha256-16>/holdouts.json`, never in `.vibecode/contract.json` or `.vibecode/SPEC.md`. When `verify`, `diagnose`, or MCP `vibecode_verify` detects a holdout failure, diffs and reproduction commands are scrubbed to `[REDACTED_VAULT_PATH]`; MCP servers have no `--reveal-holdouts` override, and `vibecode-anything lock --check` catches any edit to `.vibecode/contract.json` or `.vibecode/SPEC.md` (`CONTRACT_TAMPERED`).
- **Why zero runtime dependencies?**
  Because a verification harness should install in CI or air-gapped sandboxes without native build failures or supply-chain churn. PNG decoding, SSIM/YIQ/XY-cut layout checks, YAML/OpenAPI parsing, and the stdio MCP JSON-RPC 2.0 server are all implemented on Node.js `>=20` built-ins.
- **How fast is repeated verification during an agent loop?**
  Passing `--cache` to `vibecode-anything verify --target "node ./dist/app.js" --strict --cache` hashes visible inputs and local artifacts with SHA-256 (`2.20x` speedup on `01-cli-csv-tool`, `14,729 ms -> 6,706 ms`) while always re-running external vault holdouts live.
- **Where does `vibecode-anything` NOT fit?**
  If a human is writing and reviewing single-app Playwright tests by hand, Playwright alone is simpler. `vibecode-anything` earns its keep when autonomous coding agents iterate across multiple retries, or when you need cross-domain parity (CLI + API + web + visual + test runner) pinned outside the agent's write path.
