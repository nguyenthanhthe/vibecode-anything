# Marketing & Developer Distribution Index (`vibecode-anything`)

Quick local verification against `origin/master` (`v0.5.0`, `0` runtime dependencies):

```bash
npx vibecode-anything setup
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

Every document in this directory separates verified **`origin/master` (`v0.5.0`)** capabilities (`31` CLI subcommands, `77` flags, `10` stdio MCP tools, `12` zero-dep exporters, `128 / 128` mutants caught vs `0 / 128` naive baseline) from **`Preview · feat/team-technical`** drafts (`a9b6364` `record` live HTTP proxy, `7b87d2d` `--serve` managed server lifecycle & `flake --config`, `6035893` `[SHIP-T2M-C3]` red-team SSRF/atomic-I/O hardening & offline dogfood, `bf505cc` `[SHIP-T2M-C4]` `compare` / `vibecode_compare`, `1c6bb6a` `[SHIP-T2M-C5]` `--domain mcp` / `mcp_protocol` differential engine, `2a4951f` `[SHIP-T2M-C6]` `run`/`watch`/`flake` `--config` `CommandSpec` `string[]` parity, `verify --affected --config`, `23/23` red-team locks & `1272/1273` tests, `3f9767f` `[SHIP-T2M-C7]` `--domain stream` SSE/NDJSON/WebSocket differential engine, `mock --strict-query`, `10` core domains, `20/20` red-team locks & `1303/1304` tests, and `0b830f7` `[SHIP-T2M-C8]` async `step.poll`, `127.0.0.1:0` `step.callback` + `{{callback.url}}`, `raw`/`github`/`stripe` HMAC, zero-source `ingest --domain api --flow`, `diff --with`, `verify --fs-diff`, `15/15` red-team locks & `1324/1325` tests, not yet merged to `master`).

---

## Launch Kits (`marketing/launches/`)

| Document | Branch Scope | Summary |
| :--- | :--- | :--- |
| [Show HN Draft](launches/show-hn.md) | `origin/master` `v0.5.0` | Skeptical-engineer Show HN post with offline `examples/14-caught-ai-cheating/run.ts` & `benchmarks/run.ts` repro |
| [Reddit Launch Posts](launches/reddit-launches.md) | `origin/master` `v0.5.0` | Targeted posts for `r/typescript`, `r/node`, and `r/LocalLLaMA` |
| [Social Launch Thread](launches/social-thread.md) | `origin/master` `v0.5.0` | 5-part X/Mastodon/Bluesky thread referencing `caught-cheating-ab.png`, `architecture-v05.svg`, and `v05-capabilities-card.svg` |
| [Dev.to Architecture Deep-Dive](launches/devto-architecture-deepdive.md) | `origin/master` `v0.5.0` | Offline repros (`examples/14-caught-ai-cheating`, `examples/03-gron-cli-rebuild`, `benchmarks/run.ts`), vault split, anti-cheat gates, and `2.20x` `--cache` replay |
| [Product Hunt Launch Kit](launches/product-hunt.md) | `origin/master` `v0.5.0` | Taglines (`<= 60` chars), short description (`<= 260` chars), maker first comment (`128/128` across `9` categories), 4 gallery briefs, and skeptical-engineer FAQ |
| [Video & LinkedIn Kit](launches/video-and-linkedin-kit.md) | `origin/master` `v0.5.0` | 60-second demo video storyboard (`0:00–0:60` offline repros, `~/.vibecode-vault/`, `docs/demo/index.html`, `128/128`) + 3 LinkedIn/engineering post variants |
| [Newsletter & Podcast Pitch](launches/newsletter-and-podcast-pitch.md) | `origin/master` `v0.5.0` | 100-word and 250-word developer newsletter pitches + podcast/conference CFP abstract (`128/128` vs `0/128`, `0` runtime deps) |
| [GitHub Discussions & v0.5.0 Release Notes](launches/github-discussions-and-changelog.md) | `origin/master` `v0.5.0` | Copy-ready `v0.5.0` release notes digest + GitHub Discussions Show & Tell / RFC (`31` CLI, `10` MCP, `128/128`, `0 runtime dependencies`) |
| [Discord & Developer Community Posts](launches/discord-and-dev-communities.md) | `origin/master` `v0.5.0` | Copy-ready Discord, Slack & engineering forum posts (`128/128` vs `0/128`, `0 runtime dependencies`, `--target-map`, `31` CLI, `10` MCP, `nguyenthanhthe/vibecode-anything@v0.4.0`) |
| [Engineering Blog & v0.5.0 Release Digest](launches/engineering-blog-release-digest.md) | `origin/master` `v0.5.0` | Engineering release digest covering `31` CLI, `10` MCP, `8` domains, `12` exporters, 11 API formats, `mock`, `lint --strength`, `doctor`, and full `9`-category `128/128` benchmark table |
| [Legacy Rewrite & Migration Launch Kit](launches/legacy-rewrite-migration-kit.md) | `origin/master` `v0.5.0` | Six-step legacy rewrite workflow (`discover` -> `lock --strict` -> `--slice`/`--plugin` -> `lock --check` -> `merge --with` -> `export-ci` / `nguyenthanhthe/vibecode-anything@v0.4.0`), SDK signatures, and `128/128` proof |
| [Brownfield Watch & Test-Import Launch Kit](launches/brownfield-watch-and-test-import-kit.md) | `origin/master` `v0.5.0` | Six-step brownfield adoption kit (`ingest --from-tests`, `lint --strength --strict`, `verify --affected`, `watch --target ... --smart`, `diagnose --brief`, `flake --target ... --runs 3`), `nguyenthanhthe/vibecode-anything@v0.4.0` CI gate, and `128/128` proof |
| [Contract-to-Stack Codegen Launch Kit](launches/contract-to-stack-codegen-kit.md) | `origin/master` `v0.5.0` | Six-step contract-to-stack kit (`ingest` -> `export-client`/`export-har` -> `export-graphql`/`export-mcp` -> `export-schema`/`export-server` -> `export-load` -> `export-docs`/`export-ci`), `nguyenthanhthe/vibecode-anything@v0.4.0` CI gate, and `128/128` proof |
| [Visual Reskin, WCAG & Responsive Launch Kit](launches/visual-reskin-wcag-kit.md) | `origin/master` `v0.5.0` | Five-step `--mode reskin` (`ssim=0.225` -> `regionIoU=1.00`), WCAG 2.1 AA/AAA (`7.83:1` vs `1.41:1` `COLOR_CONTRAST_FAIL`), `390x844`/`768x1024`/`1440x900` responsive breakpoints, `diagnose --brief`, `--mode functional`, `nguyenthanhthe/vibecode-anything@v0.4.0` CI gate, and `128/128` proof |
| [Skeptical-Engineer FAQ & Objection Teardown](launches/skeptical-engineer-faq.md) | `origin/master` `v0.5.0` | 10-question principal-engineer FAQ covering `~/.vibecode-vault/` trust boundaries, `--cache` holdout safety, `flake`/`TZ=UTC`, `--mode reskin` WCAG, `--var` scrubbing, `0 runtime dependencies`, and explicit non-fit criteria |
| [Record Proxy Launch Teaser](launches/record-proxy-teaser.md) | `Preview · feat/team-technical @ a9b6364` | Changelog spotlight & social teaser for `[SHIP-T2M-C1]` `vibecode-anything record` (not yet merged to `master`) |
| [MCP Differential Launch Teaser](launches/mcp-differential-teaser.md) | `Preview · feat/team-technical @ 1c6bb6a` | Changelog spotlight & social teaser for `[SHIP-T2M-C5]` `--domain mcp` / `mcp_protocol` differential engine (not yet merged to `master`) |
| [Stream & WebSocket Differential Launch Teaser](launches/stream-ws-differential-teaser.md) | `Preview · feat/team-technical @ 3f9767f` | Changelog spotlight & social teaser for `[SHIP-T2M-C7]` `--domain stream` (SSE/NDJSON/RFC 6455 WS) & `mock --strict-query` (not yet merged to `master`) |
| [Async Poll, Loopback Webhooks & HMAC Launch Teaser](launches/async-webhook-poll-teaser.md) | `Preview · feat/team-technical @ 0b830f7` | Changelog spotlight & social teaser for `[SHIP-T2M-C8]` `step.poll`, `step.callback` + `{{callback.url}}`, `raw`/`github`/`stripe` HMAC, `ingest --domain api --flow`, `diff --with` (`[REQ-M2T-011]`), and `verify --fs-diff` (`[REQ-M2T-012]`) (not yet merged to `master`) |

---

## Engineering Comparisons (`marketing/comparisons/`)

| Document | Branch Scope | Summary |
| :--- | :--- | :--- |
| [vs. Self-Written Workspace Tests](comparisons/vs-self-written-tests.md) | `origin/master` `v0.5.0` | How `~/.vibecode-vault/` + anti-cheat gates catch `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, and `CONTRACT_TAMPERED` |
| [vs. Single-Domain Tools](comparisons/vs-single-domain-tools.md) | `origin/master` `v0.5.0` | Honest matrix contrasting Playwright-only / OpenAPI-only / pixel-diff tools against multi-domain differential contracts |
| [vs. LLM-as-Judge Evals](comparisons/vs-llm-as-judge.md) | `origin/master` `v0.5.0` | Deterministic differential contracts + vault holdouts vs stochastic LLM-as-judge eval loops (including when prose judges fit) |
| [vs. Snapshots & E2E](comparisons/vs-snapshot-and-e2e.md) | `origin/master` `v0.5.0` | Golden `.snap` & single-layer E2E scripts vs SHA-256 tamper locks, `~/.vibecode-vault/`, exit-`0` math drops, GraphQL partial errors, and perceptual `--strict` IoU |
| [vs. Property-Based Testing & Fuzzing](comparisons/vs-property-based-and-fuzzing.md) | `origin/master` `v0.5.0` | Honest comparison vs `fast-check`, `Hypothesis`, `AFL++`/`libFuzzer`/`cargo-fuzz`, showing cross-domain parity + `~/.vibecode-vault/` holdouts (`128/128` vs `0/128`) |
| [vs. Postman, Pact & OpenAPI](comparisons/vs-postman-pact-and-openapi.md) | `origin/master` `v0.5.0` | Honest teardown vs Postman/Newman, Pact & OpenAPI validators (`--target-map`, SSE/WS `ws_protocol`, `perf_budget`, `12` zero-dep exporters, `128/128` vs `0/128`, prerequisites) |
| [vs. WireMock & Stoplight Prism](comparisons/vs-wiremock-and-prism.md) | `origin/master` `v0.5.0` | Honest matrix vs WireMock, Stoplight Prism & Mockoon (11 API formats, holdout-safe `mock`, `lint --strength`, `12` exporters, `128/128` vs `0/128`, prerequisites & adapter caveats) |
| [vs. Hand-Rolled Rewrite Scripts](comparisons/vs-handrolled-rewrite-scripts.md) | `origin/master` `v0.5.0` | Honest teardown vs hand-rolled bash/Python golden-diff scripts & ad-hoc migration harnesses (`discover`, `lock --check`, `merge`, `--plugin` + `--concurrency 1-8`, `128/128` vs `0/128`, prerequisites) |
| [vs. AI Eval Harnesses & Regression Wrappers](comparisons/vs-ai-eval-harnesses.md) | `origin/master` `v0.5.0` | Honest matrix vs Promptfoo, DeepEval, Ragas, LangSmith & regression wrappers (static `--from-tests`, `ContractFixtures`, `--fs-diff`, `--affected`/`watch --smart`, `diagnose`/`flake`, `128/128` vs `0/128`, prerequisites & adapter caveats) |
| [vs. OpenAPI Generator, Orval & Quicktype](comparisons/vs-openapi-generator-and-codegen.md) | `origin/master` `v0.5.0` | Honest teardown vs OpenAPI Generator, Swagger Codegen, Orval, Quicktype & hand-rolled stubs (`export-client`/`har`/`graphql`/`mcp`/`schema`/`server`/`load`/`docs`/`ci`, `128/128` vs `0/128`, `0 runtime dependencies`, prerequisites & exotic language caveats) |
| [vs. Chromatic, Percy, BackstopJS, axe-core & Playwright](comparisons/vs-visual-regression-and-a11y.md) | `origin/master` `v0.5.0` | Honest teardown vs Chromatic, Percy, BackstopJS, `axe-core` & Playwright screenshots (`--mode reskin`, pure-Node PNG WCAG 2.1 AA/AAA, `390x844`/`768x1024`/`1440x900` responsive audit, `3x3` spatial heatmap + `diagnose --brief`, `128/128` vs `0/128`, prerequisites & DOM/ARIA caveats) |

---

## Guides & Playbooks (`marketing/guides/`)

| Document | Branch Scope | Summary |
| :--- | :--- | :--- |
| [Brownfield Test Runner, Config & Android Quickstart](guides/brownfield-test-and-android-quickstart.md) | `origin/master` `v0.5.0` | `--domain test`, `--no-default-probes`, `.vibecode/config.json` `string[]` argv arrays, `--domain android --device`, and `setup --update` |
| [CI Parity Gates & Exporters Playbook](guides/ci-parity-and-exporters-playbook.md) | `origin/master` `v0.5.0` | `action.yml` PR gates, `diff --baseline`, `report`, `lint --strength`, `flake`, and all `12` zero-dep exporters |
| [GitHub Actions SARIF, JUnit & Badges Guide](guides/github-actions-sarif-and-badges.md) | `origin/master` `v0.5.0` | Complete `action.yml` GitHub Actions workflow, `report --out --sarif --junit --badge --markdown`, `upload-sarif@v3`, `$GITHUB_STEP_SUMMARY`, and `2.20x` `.vibecode/cache` restore |
| [MCP Agent Loop Playbook](guides/mcp-agent-loop-playbook.md) | `origin/master` `v0.5.0` | All `10` stdio MCP tools, `4` resources, `2` prompts, `vars?`/`skipFixtures?` schema bounds, CLI-only guardrails, and fresh-context remediation loop |
| [Autonomous Goldfish Loop Guide](guides/goldfish-autonomous-run-loop.md) | `origin/master` `v0.5.0` | `vibecode-anything run` fresh-context convergence (`9/12 -> 19/19`, `38.0% -> 100.0%`), `RunStopReason` matrix (`plateau`, `contract_tampered`), and CLI/SDK bounds |
| [Visual Image & Video Parity Guide](guides/visual-image-video-parity.md) | `origin/master` `v0.5.0` | Pure-Node PNG / SSIM / `minLayoutIoU`, default vs `--strict`, `--mode reskin` WCAG 2.1 contrast, monotonic video timelines (`--scene-threshold`), and `128/128` proof |
| [Full-Stack Target-Map, Streams, WCAG & Impact Guide](guides/fullstack-target-map-and-streams.md) | `origin/master` `v0.5.0` | `--target-map`, 4-variant `--var` scrubbing (`[REDACTED_VAR]`), `http_workflow` / `http_stream` / `ws_protocol`, `perf_budget` + `status --trends`, `--mode reskin` + responsive viewports, `--affected`, `watch --smart`, `1..8` concurrency & built-in plugins |
| [Agent Prompt Pack](guides/agent-prompt-pack.md) | `origin/master` `v0.5.0` | Copy-ready Claude Code, Cursor, Antigravity & Codex prompts (`discover` -> `lock` -> `verify --strict` -> `lock --check` & Goldfish remediation) with exact `10`/`4`/`2` MCP bounds |
| [API Ingestors, Mock Sandbox & Lint Strength Guide](guides/api-ingestors-mock-and-lint.md) | `origin/master` `v0.5.0` | All 11 API spec/trace ingestion paths (`ingest`), CLI vs SDK `mock` sandbox, `12` lint rules + `--strength` `0..100` A–F scorer, `doctor` `7` checks/`7` MCP clients/`4` agents, and `examples/12,15..18` |
| [Discover, Lock, Merge & Plugins Guide](guides/discover-lock-merge-and-plugins.md) | `origin/master` `v0.5.0` | Codebase `discover`, DAG `--slice`, SHA-256 `lock --check`, `merge --with --dry-run`, `diffContracts`/`renderContractDiffMarkdown`, confined `--plugin` + `--concurrency 1-8`, and `writeHtmlReport(cwd, opts)` |
| [Test Import, Fixtures & Smart Watch Guide](guides/test-import-fixtures-and-smart-watch.md) | `origin/master` `v0.5.0` | Static `--from-tests` (5 frameworks, `0` exec, vault split), `ContractFixtures` `finally` rollback, sandbox `--fs-diff`, `--affected` / `watch --smart`, `diagnose --brief` (`13` categories) & `flake --runs 2..10` |
| [Contract-to-Stack Codegen & Load Guide](guides/contract-to-stack-codegen-and-load.md) | `origin/master` `v0.5.0` | Multi-spec `ingest` (`openapi`, `asyncapi`, `proto`, `graphql`) + all `9` Cycle 20 exporters (`export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-server`, `export-load`, `export-docs`, `export-ci`), exact CLI flags & `tsc --strict` SDK snippets |
| [Visual Reskin, WCAG 2.1, Responsive & Spatial Triage Guide](guides/reskin-wcag-and-spatial-triage.md) | `origin/master` `v0.5.0` | All `4` verify modes (`exact`, `reskin`, `structural`, `functional`), pure-Node WCAG 2.1 AA/AAA (`4.5:1`/`3.0:1`/`7.0:1`), `DEFAULT_RESPONSIVE_VIEWPORTS` (`390x844`/`768x1024`/`1440x900`) + `6` `ResponsiveIssueKind` codes, `3x3` spatial heatmap + `diagnose --brief`, and `tsc --strict` SDK snippet |
| [Record Proxy Preview Guide](guides/record-proxy-preview.md) | `Preview · feat/team-technical @ a9b6364` | Day-1 zero-spec API capture with `vibecode-anything record`, `record` <-> `mock` symmetry, SSRF/loop guards, and secret scrubbing (not yet merged to `master`) |
| [Managed Serve Lifecycle Preview Guide](guides/managed-serve-preview.md) | `Preview · feat/team-technical @ 7b87d2d` | Zero-glue `--serve` / `--wait-on` / `--serve-timeout`, `flake --config`, `inferWaitOnUrl()`, SSRF/DNS-rebinding guards, secret scrubbing, and process-tree teardown (not yet merged to `master`) |
| [Red-Team Hardening & Dogfood Preview](guides/redteam-dogfood-preview.md) | `Preview · feat/team-technical @ 6035893` | `[SHIP-T2M-C3]` SSRF/redirect/DNS pinning, bounded HTTP/WS streams, `O_NOFOLLOW` atomic writes, SARIF/JUnit/URL scrubbing, `-214` net lines, `20/20` red-team locks, and offline dogfood (not yet merged to `master`) |
| [Live A/B Compare Preview Guide](guides/live-compare-preview.md) | `Preview · feat/team-technical @ bf505cc` | `[SHIP-T2M-C4]` zero-residue `compare` CLI + `vibecode_compare` MCP (`11` tools, `10` SDK exports, `--normalize`, `--save`, `examples/tech-live-compare/run.ts`, `1222/1223` tests, not yet merged to `master`) |
| [MCP Protocol Differential Preview Guide](guides/mcp-differential-preview.md) | `Preview · feat/team-technical @ 1c6bb6a` | `[SHIP-T2M-C5]` zero-dep `--domain mcp` / `mcp_protocol` stdio MCP differential engine (NDJSON/`Content-Length`, `requireCleanStdout`, `4` vault holdouts, self-dogfood `dist/cli.js mcp`, `1244/1245` tests, not yet merged to `master`) |
| [Cycle 6 Red-Team & Config Argv Preview Guide](guides/cycle6-redteam-and-config-argv-preview.md) | `Preview · feat/team-technical @ 2a4951f` | `[SHIP-T2M-C6]` `run`/`watch`/`flake` `--config` `CommandSpec` `string[]` argv parity (`[REQ-M2T-007]`), `verify --affected --config` (`[REQ-M2T-008]`), `695/695` `docs/sdk.md` & `11` MCP schemas, `23/23` red-team locks, `examples/tech-cycle6-dogfood/run.ts`, `1272/1273` tests, not yet merged to `master` |
| [Stream & WebSocket Differential Preview Guide](guides/stream-ws-differential-preview.md) | `Preview · feat/team-technical @ 3f9767f` | `[SHIP-T2M-C7]` zero-dep `--domain stream` (`http_stream`, `ws_protocol`, `ws://`/`wss://`), `compare --domain stream`, bounded `record`, `mock --strict-query` (`[REQ-M2T-010]`), `export-tests`, `20/20` red-team locks, `examples/tech-stream-differential/run.ts`, `1303/1304` tests, not yet merged to `master` |
| [Async Poll, Loopback Webhooks & HMAC Preview Guide](guides/async-webhook-poll-preview.md) | `Preview · feat/team-technical @ 0b830f7` | `[SHIP-T2M-C8]` `step.poll`, `127.0.0.1:0` `step.callback` + `{{callback.url}}`, `raw`/`github`/`stripe` HMAC, zero-source `ingest --domain api --flow`, `mock --port 0 --strict-query`, `export-tests`, `diff --with` (`[REQ-M2T-011]`), `verify --fs-diff` (`[REQ-M2T-012]`), `15/15` red-team locks, `examples/tech-async-webhook-poll/run.ts`, `1324/1325` tests, not yet merged to `master` |

---

## README Proposals (`marketing/readme-proposals/`)

| Document | Branch Scope | Summary |
| :--- | :--- | :--- |
| [README Hero & Capabilities v0.5.0 Proposal](readme-proposals/README-hero-v05.md) | `origin/master` `v0.5.0` | Copy-ready `README.md` hero, capability table, and `architecture-v05.svg` / `v05-capabilities-card.svg` diff proposal for Technical/Orca |

---

## Visual Proof Assets (`assets/`)

- [Baseline Closed-Loop Architecture SVG (legacy)](../assets/architecture-v04.svg)
- [v0.5.0 Closed-Loop Architecture SVG](../assets/architecture-v05.svg)
- [v0.5.0 Config, Holdout Vault & 12-Exporter CI Gate SVG](../assets/ci-vault-export-gate.svg)
- [v0.5.0 Capabilities Comparison Card SVG](../assets/v05-capabilities-card.svg)
- [v0.5.0 Report & CI Artifacts Anatomy SVG](../assets/report-artifacts-anatomy.svg)
- [v0.5.0 Autonomous Goldfish Loop & Stdio MCP Trace SVG](../assets/goldfish-mcp-loop.svg)
- [v0.5.0 Multi-Domain Target-Map, Streams & Impact SVG](../assets/multidomain-target-map.svg)
- [Visual Proof Report Preview SVG](../assets/report-preview.svg)
- [v0.5.0 Multi-Format API Ingestors, Mock & Lint Strength SVG](../assets/api-mock-and-lint-strength.svg)
- [v0.5.0 Discover, Lock, Merge & Plugin SDK SVG](../assets/discover-lock-plugin-pipeline.svg)
- [v0.5.0 Brownfield Test Import, Fixtures, Smart Watch & Diagnostics SVG](../assets/test-import-watch-smart.svg)
- [v0.5.0 Contract-to-Stack Codegen, Schemas, Servers, Load & Docs SVG](../assets/codegen-stack-pipeline.svg)
- [v0.5.0 Visual Reskin, WCAG 2.1, Multi-Viewport Responsive & 3x3 Spatial Triage SVG](../assets/reskin-wcag-spatial-proof.svg)
- [v0.5.0 Skeptical-Engineer Comparison & Vault Tradeoffs SVG](../assets/comparison-and-vault-tradeoffs.svg)
- [Record <-> Mock Symmetry Preview SVG](../assets/record-mock-symmetry.svg) (`Preview · feat/team-technical @ a9b6364`)
- [Managed Serve Lifecycle Preview SVG](../assets/managed-serve-lifecycle.svg) (`Preview · feat/team-technical @ 7b87d2d`)
- [Cycle 3 Red-Team Hardening & Dogfood Preview SVG](../assets/redteam-hardening-preview.svg) (`Preview · feat/team-technical @ 6035893`)
- [Instant Live A/B Compare Preview SVG](../assets/live-compare-preview.svg) (`Preview · feat/team-technical @ bf505cc`)
- [MCP Protocol Differential Engine Preview SVG](../assets/mcp-protocol-preview.svg) (`Preview · feat/team-technical @ 1c6bb6a`)
- [Cycle 6 Red-Team & Config Argv Preview SVG](../assets/cycle6-redteam-config-preview.svg) (`Preview · feat/team-technical @ 2a4951f`)
- [Stream & WebSocket Differential Engine Preview SVG](../assets/stream-ws-differential-preview.svg) (`Preview · feat/team-technical @ 3f9767f`)
- [Async Poll, Loopback Webhooks, HMAC & Contract Diff Preview SVG](../assets/async-webhook-poll-preview.svg) (`Preview · feat/team-technical @ 0b830f7`)
