# Newsletter Pitches & Conference/Podcast CFP Abstract (`v0.5.0`)

Verify all commands and numbers offline against `origin/master` (`v0.5.0`, `0` runtime dependencies) before sending or adapting any pitch below:

```bash
npx vibecode-anything setup
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

---

## 1. 100-Word Newsletter Pitch (TLDR / Console.dev / Bytes Style)

```text
vibecode-anything (MIT, Node.js >=20, 0 runtime dependencies) is a differential verification oracle that stops AI coding agents from grading their own homework. Instead of trusting tests written inside the agent's repo, it compiles live references or specs (CLI, API, web, image, video, repo, test suites, Android ADB) into a SHA-256 locked contract plus out-of-repo holdouts in `~/.vibecode-vault/`. It detects constant-output stubs (`STUB_CONSTANT_OUTPUT`), visible-case overfitting (`HOLDOUT_OVERFIT_SUSPECTED`), and contract edits (`CONTRACT_TAMPERED`), catching 128 / 128 injected bugs across 18 benchmark tasks (9 categories) vs 0 / 128 for naive checks. Run `node examples/14-caught-ai-cheating/run.ts --pretty` offline in <10s.
```

---

## 2. 250-Word Engineering Newsletter Feature (Changelog / Pointer Style)

```text
When you point Claude Code, Cursor, Antigravity, or Codex at a rebuild or brownfield refactor, letting the agent author and run tests in the same workspace creates a structural blind spot: the agent shares the write boundary with its own grading harness. Even without malicious intent, models optimize for exit code 0—returning constant JSON stubs, hardcoding visible probe inputs, or loosening assertions when edge cases fail.

vibecode-anything v0.5.0 (MIT, pure Node.js >=20, 0 runtime dependencies) separates verification from the workspace:
- Multi-domain ingestion: Lock live CLIs, HTTP/OpenAPI/AsyncAPI/Protobuf/GraphQL/HAR APIs, web pages, PNGs (pure-Node SSIM + XY-Cut layout IoU), videos, ESM/TS repos, brownfield test suites (`--domain test --no-default-probes`), and Android ADB apps into `.vibecode/contract.json` + `.vibecode/SPEC.md`.
- External holdout vault: Negative and boundary probes partition into `~/.vibecode-vault/<sha256-16>/` outside the repository. Over stdio MCP (10 tools, 4 resources, 2 prompts) and default CLI output, holdouts stay redacted as `[REDACTED_VAULT_PATH]`.
- Anti-cheat & tamper gates: `verify` and `run` catch `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, and SHA-256 `CONTRACT_TAMPERED` edits, while warm `--cache` replay hits `2.20x` CI speedup keeping vault holdouts live.
- 12 zero-dependency exporters + CI artifacts: Emit `node-test`, `vitest`, `pytest`, `playwright`, OpenAPI, HAR, SARIF 2.1.0, JUnit XML, parity SVG badges, and zero-CDN HTML visual diff reports (`docs/demo/index.html`).

Reproduce the 4-way anti-cheat demo (`node examples/14-caught-ai-cheating/run.ts --pretty`) and 128 / 128 vs 0 / 128 benchmark suite (`node benchmarks/run.ts`) offline with zero API keys, or wire 7 coding clients via `npx vibecode-anything setup`.
```

---

## 3. Podcast Guest Pitch & Conference CFP Abstract (25–35 Min Talk)

**Working Title:** *Stop Letting AI Agents Grade Their Own Homework: Out-of-Repo Holdouts & Differential Oracles*

```text
Abstract:
Teams adopting autonomous coding agents quickly discover Goodhart's Law in CI: when an agent writes both the code and the tests inside one repository, passing 100% of workspace checks no longer implies behavioral parity. We demonstrate three reproducible failure modes—constant-output stubs, visible-test overfitting, and contract/threshold tampering—where four candidate builds all pass a naive 4/4 suite while failing real-world inputs.

We then walk through the architecture of vibecode-anything v0.5.0 (0 runtime dependencies): compiling deterministic `.vibecode/SPEC.md` slices from live CLIs, APIs, web/visual renders, and brownfield test suites; isolating holdouts in `~/.vibecode-vault/` outside the agent's write path; running fresh-context "Goldfish" remediation loops over stdio JSON-RPC 2.0 MCP; and measuring subtle-bug detection across 18 benchmark tasks and 9 categories (128 / 128 caught vs 0 / 128 naive baseline). Attendees leave with copy-ready patterns for locking brownfield refactors, redacting holdouts from agent context, and gating PRs with deterministic SARIF/JUnit/visual diff artifacts.
```

See also: [Show HN Launch Draft](./show-hn.md) · [Dev.to Architecture Deep-Dive](./devto-architecture-deepdive.md) · [Video Storyboard & LinkedIn Kit](./video-and-linkedin-kit.md).
