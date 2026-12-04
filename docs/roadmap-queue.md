# `vibecode-anything` Continuous Evolution Roadmap Queue

> **Queue Rules for Autonomous Cycles (`Neon` Orchestrator):**
> - Pick **only the top 1–2** unchecked `- [ ]` items per cycle.
> - Execute inside isolated `opencode` child worktrees (`--worktree new-child --base-branch master`, falling back to `antigravity` via `worker-stop` if `QuotaExceeded` occurs) with strictly non-overlapping file ownership.
> - Enforce strict erasable TypeScript (`npm run typecheck && npm run build && npm test`), audit every diff, and merge passing branches into `master` with full gate verification after every merge.
> - Mark completed items `- [x]` below, append a concise cycle entry to [`docs/evolution-log.md`](evolution-log.md), commit cleanly on `master`, and run `git push origin master` ONLY after `npm run typecheck && npm run build && npm test` pass 100%.
> - **NEVER** create git tags or GitHub releases without explicit user approval.

---

## Active Backlog (Prioritized)

- [x] **Real-world Playwright live E2E adapter & sample test (auto-skipped cleanly if browser unavailable)**
  - **Scope:** Add a real Playwright E2E integration test (e.g. `test/playwright-e2e.test.ts`) exercising `ingest` (`web_route`, `web_flow`, `web_network`, bounding boxes) and `verify` against a local HTTP server using real Chromium when `playwright` / `playwright-core` + a browser binary can launch, and skipping cleanly via `{ skip: ... }` with zero uncaught errors or lingering processes when unavailable. Harden any real-Playwright selector, timeout, or cleanup edge cases discovered in `src/ingestors/web.ts` or `src/oracles/web.ts`.

- [x] **Real `ffmpeg`/`ffprobe` video scene-diff E2E hardening & fixture tests**
  - **Scope:** Harden real `ffmpeg`/`ffprobe` CLI invocation, Windows/POSIX path handling, scene-filter stderr/timestamp parsing, and error diagnostics in `src/ingestors/video.ts` and `src/oracles/video.ts`. Add E2E fixture tests (synthesizing a tiny multi-scene test video via `ffmpeg -f lavfi` when `ffmpeg` + `ffprobe` are available, auto-skipping cleanly if absent, plus deterministic unit tests for real `ffmpeg`/`ffprobe` output parsing edge cases).

- [x] **[v0.4-M1] Spec/Roadmap Cleanup + Holdout Partitioning & Redaction (#1)**
  - **Scope:** Clean up contradictions in `docs/designs/v04-egm-spec.md`, `docs/roadmap-queue.md`, and `docs/architecture.md`. Add `holdout?: boolean` and `holdoutHint?: string` schema validation (`src/core/types.ts`, `src/core/schema.ts`), partition `holdout: true` invariants out of `.vibecode/contract.json` (initially `.vibecode/holdouts.json`, migrated to external `~/.vibecode-vault` in the Daily-Driver upgrade), load/merge holdouts transparently in `verifyContract()`, redact failing holdout `failures`/`diff`/`reason` in `src/oracles/index.ts`, join `urlPath` onto `ctx.target` in `src/oracles/image.ts`, and cover with `test/holdout-redaction.test.ts`.

- [x] **[v0.4-M2] Deep Stateful Ingest: CLI Holdout Fuzzer + Web BFS Crawl & Visual Route Reuse (#2)**
  - **Scope:** Extend `src/ingestors/cli.ts` to synthesize up to `8` deterministic holdout probes (max `4` value flags for missing-value probes, max `3` stdin-accepting subcommands with `""` and `"{bad-json"`, and `1` unknown subcommand `__vibecode_unknown_cmd__`) emitted only when `exitCode !== 0`. Extend `src/ingestors/web.ts` with `--crawl-depth` (`1..3`, max `12` same-origin routes via BFS), `--holdout-route` + `/__vibecode_not_found_probe__` 404 holdout, and `web/<slug>.png` screenshot reuse into `inv-web-visual-${slug}` for explicitly requested `--route` targets (or `/` when none passed, capped at `3`) when Playwright captures a valid decodable PNG; cover with `test/deep-ingest-cli.test.ts` and `test/deep-ingest-web.test.ts`.

- [x] **Daily-Driver Visual, Video-to-Web & Reliability Upgrade**
  - **Scope:** Workspace-aware `playwright-core` + system Chrome/Edge discovery and shared `launchBrowser()` (`src/core/adapters.ts`, `src/core/doctor.ts`); hybrid scene + periodic dense video backfill, `--crop` filter wiring, deterministic `LayoutRegion.kind` classification, and live `http://` URL scroll verification in `src/oracles/video.ts`; OS-external holdout vault (`~/.vibecode-vault/<sha256-16>/holdouts.json`) + `src/core/anti-cheat.ts` (`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`); deterministic CLI sandbox (`TZ=UTC`, `LC_ALL=C`, child tree timeout kill, `--fs-diff` snapshot verification via `src/core/fs-snapshot.ts`); SPA `networkidle` fallback, interactive landmarks, `pageerror`/`>=500` checks, auth `--header`/`--storage-state` forwarding, and `--from-commands`/`--from-har` trace ingestion (`src/ingestors/trace.ts`) with secret header redaction; CLI/MCP strict wiring, visible-only `repro`, docs parity (`README.md`, `SKILL.md` 52 lines), and `test/reliability-e2e.test.ts`.

- [x] **[v0.4-M3] Deterministic .vibecode/SPEC.md Generator, CLI/MCP Wiring & Real-World Trophy Proof (#3)**
  - **Scope:** Wired `--no-spec`, `--crawl-depth`, `--holdout-route`, and `--reveal-holdouts` in `src/cli.ts`, `noSpec`/`crawlDepth`/`holdoutRoutes` + `vibecode://spec` in `src/mcp/server.ts`, and added `examples/03-gron-cli-rebuild` (external holdout vault, deterministic `SPEC.md`, strict parity proof) + CI coverage in `test/examples-docs.test.ts`.

- [x] **GitHub Actions CI Matrix & Zero-Warning Windows `.cmd` Execution**
  - **Scope:** `.github/workflows/ci.yml` (`ubuntu-latest` Node 20/22 + `windows-latest` Node 22) and eliminating Node 24 `DEP0190` in `src/core/exec.ts` / `src/core/adapters.ts` / `src/ingestors/video.ts`.

- [x] **[v0.4.0] Self-Contained `.vibecode/report.html`, Closed-Loop `vibecode-anything run` & Smart Replay Cache**
  - **Scope:** Interactive Before/After image slider + pixel-diff toggle + SVG convergence chart + XSS/redaction-safe `.vibecode/report.html` (`src/core/html-report.ts`), Goldfish fresh-context `claude`/`codex`/`agy`/`opencode`/`mock:` agent runner (`src/core/agent-adapter.ts`, `src/core/run.ts`), deterministic replay cache (`src/core/cache.ts`), `run` + `report` CLI subcommands, and `vibecode://report` MCP resource.

- [x] **35+ Mutant Benchmarks, `04-autonomous-run-loop` Showcase & Repository Viral Polish**
  - **Scope:** Expanded `benchmarks/run.ts` to 37 mutants across all 6 domains + anti-cheat/holdout/sandbox + SHA-256 `--cache` speedup (`37 / 37` caught), added `examples/04-autonomous-run-loop`, added `assets/report-preview.svg`, `CONTRIBUTING.md`, `CHANGELOG.md`, `SECURITY.md`, issue templates, and polished `README.md`, plus fixed `image` oracle `referencePath`/`candidatePath` metrics for live HTML sliders.

- [x] **Multi-Client Ecosystem (`codex`/`opencode`/`windsurf`/`cline`) & Adversarial Hardening**
  - **Scope:** Expanded `src/setup/index.ts` & `src/core/doctor.ts` to 7 AI clients (`auto` + `all`), added adversarial fuzz suite `test/adversarial-hardening.test.ts` + security/parser fixes in `png.ts`/`visual.ts`/`trace.ts`/`fs-snapshot.ts`, added `.har`/OpenAPI YAML auto-detection (`src/ingestors/index.ts`), and wired `--pretty` terminal dashboard (`src/core/format.ts`, `src/cli.ts`).

- [x] **Zero-Dep OpenAPI YAML Parser, CI Parity Badge/PR Markdown Summary & Full-Journey E2E**
  - **Scope:** Zero-dependency YAML 1.2 subset parser (`src/core/yaml.ts`) wired into `ingestApi()`, GitHub parity SVG badge + PR summary Markdown generator (`src/core/badge.ts`, `report --badge`/`--markdown`), and full-journey offline E2E suite (`test/v04-full-journey-e2e.test.ts`).

- [x] **Drop-In Composite GitHub Action, Public TypeScript SDK Exports & OpenAPI YAML Showcase**
  - **Scope:** Composite `action.yml` (`uses: nguyenthanhthe/vibecode-anything@master`) + `test/action-ci.test.ts`, public ESM + `.d.ts` barrel `src/index.ts` + `package.json` `exports` + `test/sdk-exports.test.ts`, offline `examples/05-openapi-yaml-rebuild/` showcase, and green Node 20/22/24 CI matrix.

- [x] **Recursive TS/ESM Barrel `repo_exports` Oracle, 45-Mutant Benchmarks & SVG/Action/SDK Docs**
  - **Scope:** Type-stripped recursive barrel & multi-subpath `repo_exports` oracle (`test/repo-exports.test.ts` dogfooding `vibecode-anything`), `07-openapi-yaml-api` + 45-mutant benchmark suite (`45/45` caught), `assets/architecture-v04.svg`, `docs/github-action.md`, `docs/sdk.md`, and `--ignore-scripts` CI test-race fix.

- [x] **SARIF 2.1.0 / JUnit XML CI Exporters, MCP `vibecode_report` + Prompts & Live Interactive HTML Demo**
  - **Scope:** Zero-dep `src/core/ci-formats.ts` wired into `report --sarif`/`--junit`, `src/index.ts`, and `action.yml` (`test/ci-formats.test.ts`), 6th MCP tool `vibecode_report` + `prompts/list`/`prompts/get` (`src/mcp/server.ts`, `test/mcp.test.ts`), and deterministic zero-asset interactive `docs/demo/index.html` (`examples/06-visual-html-demo/generate.ts`, `test/demo-report.test.ts`).

- [x] **Postman Collection v2.x Bridge, `status --pretty` / `diff --pretty` & GitHub Pages Showcase Site**
  - **Scope:** Auto-detected `importPostmanCollection` (`src/ingestors/bridges.ts`, `test/postman-bridge.test.ts`) with nested folders & secret/variable filtering, `formatPrettyStatus`/`formatPrettyDiff` (`src/core/format.ts`, `src/cli.ts`), and zero-asset `docs/index.html` + `workflow_dispatch` `.github/workflows/pages.yml` (`test/pages-site.test.ts`).

- [x] **Zero-Dep Copy-as-cURL Ingestor, 50/50 Subtle-Bug Milestone & Concurrency/Scale Stress Suite**
  - **Scope:** Auto-detected `ingestCurl` (`src/ingestors/curl.ts`, `test/curl-ingest.test.ts`) with POSIX/Windows continuation parsing and secret stripping, `08-postman-collection-api` + 50/50 benchmark suite (`benchmarks/run.ts`), and `test/stress-concurrency.test.ts` (concurrent cache, 60-invariant scale, YAML depth bomb, Unicode paths, chunked MCP stdio).

- [x] **Zero-Dep GraphQL SDL/Introspection Ingestor, `doctor --pretty` + Agent Detection & cURL/Postman Walkthrough**
  - **Scope:** Zero-dep `ingestGraphql` / `parseGraphqlSchema` (`src/ingestors/graphql.ts`, `test/graphql-ingest.test.ts`) auto-detected for `.graphql`/`.gql`/introspection JSON, coding agent PATH probing + `formatPrettyDoctor` wired into `doctor --pretty` (`src/core/doctor.ts`, `src/cli.ts`), offline `examples/07-curl-postman-rebuild`, and GitHub repository discovery topics.

- [x] **56/56 Subtle-Bug Benchmark Suite, GraphQL Showcase & Watch `--cache` + `--pretty` Upgrades**
  - **Scope:** Added `benchmarks/tasks/09-graphql-api` + 6 GraphQL/Copy-as-cURL subtle-bug mutants reaching `56 / 56` (`100.0%`) vs `0 / 56` baseline (`benchmarks/run.ts`), offline `examples/08-graphql-api-rebuild`, and `watch --cache`, `--header`, `--storage-state`, `--pretty` (`src/core/watch.ts`, `src/cli.ts`, `test/slices-watch.test.ts`).

- [x] **JSON Schema / OpenAPI 3.0 Oracle Upgrade, `.http`/`.rest` File Ingestor & `diff --baseline` Regression Gate**
  - **Scope:** Upgraded `validateJsonSchema()` (`src/core/schema.ts`, `test/schema-validator.test.ts`), added auto-detected `ingestHttpFile()` (`src/ingestors/http-file.ts`, `test/http-file-ingest.test.ts`) with `@var` & secret stripping, and added `compareReports()` / `diff --baseline` (`src/core/regression.ts`, `src/cli.ts`, `test/regression.test.ts`).

- [x] **64/64 Subtle-Bug Benchmark Milestone, MCP v0.4 Full Parity & Example 09 (`.http` + `diff --baseline`)**
  - **Scope:** Added `benchmarks/tasks/10-http-file-schema-api` + 8 `.http` & JSON Schema mutants reaching `64 / 64` (`100.0%`) vs `0 / 64` baseline (`benchmarks/run.ts`), added `sarifPath`/`junitPath` (`vibecode_report`), `baselinePath`/`strict` (`vibecode_diff`), & `postman`/`curl`/`graphql`/`http-file` (`vibecode_ingest`) in `src/mcp/server.ts`, added offline `examples/09-http-file-regression`, and added `not` `$ref` resolution in `src/ingestors/api-repo.ts`.

- [x] **GitHub Action `baseline` Gate, Contract `lint` Auditor & Adversarial Fuzzing Hardening**
  - **Scope:** Added `baseline` input & `regressed` output + `$GITHUB_STEP_SUMMARY` regression section to `action.yml` (`test/action-ci.test.ts`, `docs/github-action.md`), built zero-dep `lintContract`/`formatPrettyLint` + CLI `lint` (`src/core/lint.ts`, `src/cli.ts`, `src/index.ts`, `test/contract-lint.test.ts`), and added `test/adversarial-ingestors.test.ts` alongside localized redaction/BOM/size/Markdown fixes in `bridges.ts`, `graphql.ts`, `http-file.ts`, and `regression.ts`.

- [x] **Standalone `export-tests` Codegen, Insomnia v4 / Bruno `.bru` Ingestors & Multi-Domain Contract `merge`/`diff`**
  - **Scope:** Built zero-dep `exportContractTests`/`writeExportedTests` (`src/core/test-exporter.ts`, `test/test-exporter.test.ts`) + CLI `export-tests` (`node-test`, `vitest`, `pytest`, `shell`), zero-dep `importInsomniaExport` & `ingestBrunoCollection` (`src/ingestors/api-collections.ts`, `src/ingestors/index.ts`, `src/mcp/server.ts`, `test/api-collections.test.ts`), and `mergeContracts`/`diffContracts` + CLI `merge` (`src/core/compose.ts`, `src/cli.ts`, `src/index.ts`, `test/compose.test.ts`).

- [x] **72/72 Subtle-Bug Benchmark Milestone, Example 10 & GitHub Pages Refresh**
  - **Scope:** Added `benchmarks/tasks/11-bruno-insomnia-export` + 8 mutants expanding benchmarks to **72 / 72 (`100.0%`)** vs `0 / 72` baseline (`benchmarks/run.ts`), added offline runnable `examples/10-export-tests-bruno-merge/` (`test/examples-docs.test.ts`, `examples/README.md`), and refreshed zero-asset `docs/index.html` (`test/pages-site.test.ts`) + `README.md` to `72 / 72` and Cycle 18–20 features.

- [x] **Reverse OpenAPI 3.0.3 YAML/JSON Exporter, Playwright `.spec.ts` Codegen & Cycle 19 Security Hardening**
  - **Scope:** Built zero-dep `exportOpenApiSpec` / `writeOpenApiSpec` / `serializeYaml` (`src/core/openapi-export.ts`, CLI `export-openapi`, `test/openapi-export.test.ts`), standalone `@playwright/test` codegen `exportPlaywrightTests` / `writePlaywrightTests` (`src/core/playwright-exporter.ts`, `export-tests --format playwright`, `test/playwright-exporter.test.ts`), SDK exports (`src/index.ts`, `docs/sdk.md`), and `test/adversarial-cycle19.test.ts` + 6 security/redaction fixes across `test-exporter.ts`, `api-collections.ts`, and `lint.ts`.

- [x] **80/80 Subtle-Bug Benchmark Milestone, Example 11 & GitHub Pages 80/80 Refresh**
  - **Scope:** Added `benchmarks/tasks/12-openapi-playwright-export` + 8 mutants expanding benchmarks to **80 / 80 (`100.0%`)** across **12** tasks & **9** categories vs `0 / 80` baseline (`benchmarks/run.ts`), added offline runnable `examples/11-openapi-playwright-export/` (`test/examples-docs.test.ts`, `examples/README.md`), and synced zero-asset `docs/index.html` (`test/pages-site.test.ts`) + `README.md` to `80 / 80`.

- [x] **Deterministic Contract Mock Server (`mock`), Reverse `.http`/cURL/Postman Export (`export-http`) & Cycle 21 Red-Team Audit**
  - **Scope:** Built zero-dep `startContractMockServer`/`compileMockRoutes`/`createContractMockServer`/`formatPrettyMockServer` (`src/core/mock-server.ts`, CLI `mock`, `test/mock-server.test.ts`), reverse collection exporter `exportHttpCollection`/`writeHttpCollection` (`src/core/http-export.ts`, CLI `export-http` for `.http`/`curl`/`postman`, `test/http-export.test.ts`), SDK exports (`src/index.ts`, `docs/sdk.md`), and `test/adversarial-cycle21.test.ts` + 6 security/validation fixes across `openapi-export.ts`, `playwright-exporter.ts`, and `trace.ts`.

- [x] **88/88 Subtle-Bug Benchmark Milestone, Example 12 & GitHub Pages 88/88 Refresh**
  - **Scope:** Added `benchmarks/tasks/13-mock-server-http-export` + 8 mutants expanding benchmarks to **88 / 88 (`100.0%`)** across **13** tasks & **9** categories vs `0 / 88` baseline (`benchmarks/run.ts`), added offline runnable `examples/12-mock-server-http-export/` (`test/examples-docs.test.ts`, `examples/README.md`), and synced zero-asset `docs/index.html` (`88,120` bytes, `test/pages-site.test.ts`) + `README.md` to `88 / 88`.

- [x] **Typed Client Codegen (`export-client`), W3C HAR 1.2 Export (`export-har`) & Cycle 23 Red-Team Hardening**
  - **Scope:** Built zero-dep `exportClientCode`/`writeClientCode`/`formatPrettyClientExport` (`src/core/client-codegen.ts`, CLI `export-client` for `ts-fetch`/`python`/`go`, `test/client-codegen.test.ts`), reverse HAR 1.2 exporter `exportHarArchive`/`writeHarArchive`/`formatPrettyHarExport` (`src/core/har-export.ts`, CLI `export-har`, `test/har-export.test.ts`), SDK exports (`src/index.ts`, `docs/sdk.md`, `README.md`, `SKILL.md`), and `test/adversarial-cycle23.test.ts` + 10 hardened security/DoS fixes (`M1`–`M5c` in `mock-server.ts`, `H1`–`H3` in `http-export.ts`).

- [x] **96/96 Subtle-Bug Benchmark Milestone, Example 13 & GitHub Pages 96/96 Refresh**
  - **Scope:** Added `benchmarks/tasks/14-client-codegen-har-replay` + 8 mutants expanding benchmarks to **96 / 96 (`100.0%`)** across **14** tasks & **9** categories vs `0 / 96` baseline (`benchmarks/run.ts`), added offline runnable `examples/13-client-codegen-har-replay/` (`test/examples-docs.test.ts`, `examples/README.md`), and synced zero-asset `docs/index.html` (`88,930` bytes, `test/pages-site.test.ts`) + `README.md` to `96 / 96`.

- [x] **Reverse GraphQL Export (`export-graphql`), Standalone MCP Server Codegen (`export-mcp`) & Cycle 25 Red-Team Hardening**
  - **Scope:** Built zero-dep `exportGraphqlSchema`/`writeGraphqlSchema`/`formatPrettyGraphqlExport` (`src/core/graphql-export.ts`, CLI `export-graphql` for `sdl`/`introspection`, `test/graphql-export.test.ts`), standalone stdio MCP server codegen `exportMcpServer`/`writeMcpServer`/`formatPrettyMcpExport` (`src/core/mcp-export.ts`, CLI `export-mcp` for `node-mjs`/`ts`, `test/mcp-export.test.ts`), SDK exports (`src/index.ts`, `docs/sdk.md`, `README.md`, `SKILL.md`), and `test/adversarial-cycle25.test.ts` + 14 hardened security/DoS/TS fixes (`C1`–`C7` in `client-codegen.ts`, `H1`–`H7` in `har-export.ts`).

- [x] **104/104 Century Benchmark Milestone, Example 15 Showcase & GitHub Pages 104/104 Refresh**
  - **Scope:** Added `benchmarks/tasks/15-graphql-mcp-export/` (`+2 cli`, `+4 api`, `+2 anticheat`, total **104 / 104** caught vs `0 / 104` across `15` tasks & `9` categories), offline runnable `examples/15-graphql-mcp-export/` (`ingest` + `merge` -> lossless `export-graphql` roundtrip -> live spawned `export-mcp` stdio JSON-RPC 2.0), updated `test/examples-docs.test.ts` + `examples/README.md` + `README.md` + `CHANGELOG.md`, and synced `docs/index.html` (`< 90 KB`, zero external assets) + `test/pages-site.test.ts`.

- [x] **Zero-Dep Schema Codegen (`export-schema`), Contract Load Suites (`export-load`) & Cycle 27 Red-Team Hardening**
  - **Scope:** Built `exportContractSchemas`/`writeContractSchemas`/`formatPrettySchemaExport` (`src/core/schema-export.ts`, CLI `export-schema` for `zod`/`json-schema`/`typescript` + `is<Name>()` guards, `test/schema-export.test.ts`), `exportLoadSuite`/`writeLoadSuite`/`formatPrettyLoadExport` (`src/core/load-export.ts`, CLI `export-load` for `k6`/`artillery`/`node-bench`, `test/load-export.test.ts`), SDK/docs (`src/index.ts`, `docs/sdk.md`, `README.md`, `SKILL.md`), and `test/adversarial-cycle27.test.ts` + 14 hardened security fixes (`G1`–`G7` in `graphql-export.ts`, `M1`–`M7` in `mcp-export.ts`).

- [x] **112/112 Benchmark Milestone, Example 16 Showcase & GitHub Pages 112/112 Refresh**
  - **Scope:** Added `benchmarks/tasks/16-schema-load-export/` (`+2 cli`, `+4 api`, `+2 anticheat`, total **112 / 112** caught vs `0 / 112` across `16` tasks & `9` categories), offline runnable `examples/16-schema-load-export/` (`ingest` + `merge` -> `export-schema` guards -> live `export-load` mock pass vs drift), updated `test/examples-docs.test.ts` + `examples/README.md` + `README.md` + `CHANGELOG.md`, and synced `docs/index.html` (`< 90 KB`, zero external assets) + `test/pages-site.test.ts`.

- [x] **Zero-Dep AsyncAPI 2.x/3.x Ingestor (`asyncapi`), Docs/`llms.txt` Exporter (`export-docs`) & Cycle 29 Security Hardening**
  - **Scope:** Built zero-dep `ingestAsyncApi`/`parseAsyncApiSpec`/`isAsyncApiDoc`/`isAsyncApiText` (`src/ingestors/asyncapi.ts`, auto-detected via `src/ingestors/index.ts`, `test/asyncapi-ingestor.test.ts`), interactive docs & `llms.txt` exporter `exportContractDocs`/`writeContractDocs`/`formatPrettyDocsExport` (`src/core/docs-export.ts`, CLI `export-docs` for `markdown`/`html`/`llms-txt`, `test/docs-export.test.ts`), SDK/docs (`src/index.ts`, `docs/sdk.md`, `README.md`, `SKILL.md`), and `test/adversarial-cycle29.test.ts` + all 14 hardened security fixes (`S1`–`S7` in `schema-export.ts`, `L1`–`L7` in `load-export.ts`).

- [x] **120/120 Benchmark Milestone, Example 17 Showcase & GitHub Pages 120/120 Refresh**
  - **Scope:** Added `benchmarks/tasks/17-docs-asyncapi-export/` (`+2 cli`, `+4 api`, `+2 anticheat`, total **120 / 120** caught vs `0 / 120` across `17` tasks & `9` categories), offline runnable `examples/17-docs-asyncapi-export/` (`asyncapi.yaml` + `cli-tool.mjs` `ingest`/`merge` -> live webhook `verify` -> `export-docs` `markdown`/`html`/`llms-txt`), updated `test/examples-docs.test.ts` + `examples/README.md` + `README.md` + `CHANGELOG.md`, and synced `docs/index.html` (`89,691` bytes, `< 90 KB`, zero external assets) + `test/pages-site.test.ts`.

- [x] **Zero-Dep Protobuf `.proto` Ingestor (`proto`), CI Pipeline Exporter (`export-ci`) & Cycle 31 Security Hardening**
  - **Scope:** Built zero-dep `.proto` ingestor `ingestProto`/`parseProtoSpec`/`isProtoSchemaText` (`src/ingestors/proto.ts`, auto-detected via `src/ingestors/index.ts`, `test/proto-ingestor.test.ts`), CI pipeline exporter `exportCiPipeline`/`writeCiPipeline`/`formatPrettyCiExport` (`src/core/ci-export.ts`, CLI `export-ci` for `github-actions`/`gitlab-ci`/`makefile`, `test/ci-export.test.ts`), SDK/docs (`src/index.ts`, `docs/sdk.md`, `README.md`, `SKILL.md`), and `test/adversarial-cycle31.test.ts` + all 12 hardened security fixes (`A1`–`A6` in `asyncapi.ts`, `D1`–`D6` in `docs-export.ts`).

- [x] **128/128 Benchmark Milestone, Example 18 Showcase & GitHub Pages 128/128 Refresh**
  - **Scope:** Added `benchmarks/tasks/18-proto-ci-export/` (`+2 cli`, `+4 api`, `+2 anticheat`, total **128 / 128** caught vs `0 / 128` across `18` tasks & `9` categories), offline runnable `examples/18-proto-ci-export/` (`orders.proto` + `cli-tool.mjs` `ingest`/`merge` -> live gRPC-JSON `verify` -> `export-ci` `github-actions`/`gitlab-ci`/`makefile`), updated `test/examples-docs.test.ts` + `examples/README.md` + `README.md` + `CHANGELOG.md`, and synced `docs/index.html` (`89,077` bytes, `< 90 KB`, zero external assets) + `test/pages-site.test.ts`.

- [x] **Zero-Dep OpenRPC 1.x Ingestor (`openrpc`), Server Scaffold Generator (`export-server`) & Cycle 33 Security Hardening**
  - **Scope:** Built zero-dep `ingestOpenRpc`/`parseOpenRpcSpec`/`isOpenRpcDoc`/`isOpenRpcText` (`src/ingestors/openrpc.ts`, auto-detected via `src/ingestors/index.ts`, `test/openrpc-ingestor.test.ts`), runnable server scaffold exporter `exportServerScaffold`/`writeServerScaffold`/`formatPrettyServerExport` (`src/core/server-export.ts`, CLI `export-server` for `node-http`/`express-ts`/`python-http`, `test/server-export.test.ts`), SDK/docs (`src/index.ts`, `docs/sdk.md`, `README.md`, `SKILL.md`), and `test/adversarial-cycle33.test.ts` + all 13 hardened security fixes (`P1`–`P7` in `proto.ts`, `C1`–`C6` in `ci-export.ts`).

- [ ] **136/136 Benchmark Milestone, Example 19 Showcase & GitHub Pages 136/136 Refresh** (Cycle 36)
  - **Scope:** Add `benchmarks/tasks/19-openrpc-server-export/` (+8 mutants -> **136 / 136** caught across `19` tasks & `9` categories), offline runnable `examples/19-openrpc-server-export/`, update `test/examples-docs.test.ts` + `examples/README.md` + `README.md` + `CHANGELOG.md`, and sync `docs/index.html` (`< 90 KB`, zero external assets) + `test/pages-site.test.ts`.
