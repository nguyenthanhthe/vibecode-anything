# Changelog

All notable changes to `vibecode-anything` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-04

### Added
- **Closed-loop autonomous `run` command (`src/core/run.ts`, `src/core/agent-adapter.ts`):** Goldfish fresh-context iteration loop supporting `claude`, `codex`, `agy`, `opencode`, and `mock:<script>` adapters, with `--max-iterations`, `--max-minutes`, `--dry-run`, plateau/quota detection, and SHA-256 contract tamper guard (`CONTRACT_TAMPERED`).
- **Self-contained visual proof report (`report` command, `src/core/html-report.ts`):** Generates offline `.vibecode/report.html` (and MCP resource `vibecode://report`) with Before/After PNG split slider, pixel-diff heatmap toggle, SVG iteration convergence chart, unified diffs, strict XSS escaping, and automatic holdout/vault/secret redaction.
- **Deterministic SHA-256 replay cache (`--cache`, `src/core/cache.ts`):** Caches deterministic local invariant results across iterations, skips holdouts and live URLs, and invalidates automatically on target file, `--strict`, or environment changes.
- **Zero-Assumption Spec & external holdout vault:**
  - Deterministic `.vibecode/SPEC.md` compiler (`--no-spec` opt-out, MCP `vibecode://spec` resource) with secret redaction and vault-path hiding.
  - External holdout storage in `~/.vibecode-vault/<sha256-16>/holdouts.json` (`VIBECODE_VAULT_DIR` override) with automatic legacy `.vibecode/holdouts.json` migration, default failure redaction, and local-only CLI `--reveal-holdouts`.
  - Anti-cheat gate (`src/core/anti-cheat.ts`) detecting `STUB_CONSTANT_OUTPUT` and `HOLDOUT_OVERFIT_SUSPECTED`.
- **Daily-driver ingest & verification upgrades:**
  - Trace ingestion via `--from-commands <file>` and `--from-har <file>` (`src/ingestors/trace.ts`) with secret header stripping and 80/20 holdout partitioning.
  - Authenticated web/API probing via `--header` and `--storage-state`, multi-depth route crawling (`--crawl-depth 1-3`), and explicit `--holdout-route` isolation.
  - CLI filesystem side-effect diffing (`--fs-diff`, `src/core/fs-snapshot.ts`) and deterministic `--env` forwarding.
  - Video region cropping (`--crop w:h:x:y`), hybrid scene + periodic frame backfill, deterministic layout region kinds, and live URL scroll capture.
  - System browser auto-discovery (`findSystemBrowser()`) and workspace/global Playwright resolution.
- **Real-world `gron` CLI & Autonomous `run` walkthroughs (`examples/03-gron-cli-rebuild`, `examples/04-autonomous-run-loop`):** Demonstrates external holdout redaction, deterministic `.vibecode/SPEC.md`, closed-loop Goldfish convergence, `.vibecode/report.html`, and `100%` strict parity.
- **37-mutant 6-domain & anti-cheat benchmark suite (`benchmarks/run.ts`):** Adds `06-repo-sdk-exports` (`repo` domain), 11 anti-cheat/holdout/sandbox evasion mutants (`37 / 37` oracle caught vs `0 / 37` baseline), and SHA-256 `--cache` cold-vs-warm speedup measurements.
- **Flagship repository & community assets:** Added `assets/report-preview.svg`, `CONTRIBUTING.md`, `CHANGELOG.md`, `SECURITY.md`, and `.github/ISSUE_TEMPLATE/`.
- **GitHub Actions CI (`.github/workflows/ci.yml`):** Automated typecheck, build, test, and benchmark runs across `ubuntu-latest` (Node 20/22) and `windows-latest` (Node 22).
- **7-client MCP + skill onboarding (`src/setup/index.ts`, `src/core/doctor.ts`):** Added `codex`, `opencode`, `windsurf`, and `cline` alongside `claude-code`, `cursor`, and `antigravity` with smart `--clients auto` / `--clients all`.
- **Zero-dep OpenAPI `.yaml`/`.yml` parser (`src/core/yaml.ts`), `--pretty` terminal formatter (`src/core/format.ts`), & CI badge/PR Markdown (`src/core/badge.ts`, `report --badge --markdown`):** Auto-detects `.har` and OpenAPI `.yaml`/`.yml`, renders clean human summaries, and exports flat-square SVG badges + redacted PR Markdown summaries.
- **Adversarial security hardening (`test/adversarial-hardening.test.ts`):** Hardened PNG CRC32/dimension/zlib-bomb checks, fixed `.har` URL query secret token leaks, verified HTML XSS escaping, and added compiled full-journey E2E coverage (`test/v04-full-journey-e2e.test.ts`).
- **Drop-in Composite GitHub Action (`action.yml`, `test/action-ci.test.ts`):** Exposes `uses: nguyenthanhthe/vibecode-anything@master` with `target`, `strict`, `slice`, `cache`, `badge`, `markdown`, and auto-posted `$GITHUB_STEP_SUMMARY` reports while preserving the exact parity gate exit code.
- **Programmatic ESM + TypeScript SDK (`src/index.ts`, `package.json`, `test/sdk-exports.test.ts`):** Exposes clean `.` (`dist/index.js` + `dist/index.d.ts`) and `./cli` (`dist/cli.js`) package exports with zero runtime dependencies.
- **OpenAPI 3.0.3 YAML Walkthrough (`examples/05-openapi-yaml-rebuild`):** Offline showcase covering zero-flag `.yaml` ingest (`$ref` + `allOf`), `--pretty` differential HTTP checks, parity SVG badge, and PR Markdown generation.
- **Cross-Node CI matrix (`.github/workflows/ci.yml`):** Full test & benchmark suite across `ubuntu-latest` (Node 22/24), `windows-latest` (Node 22), and `ubuntu-latest` Node 20 compiled-JS runtime verification.
- **45-mutant benchmark suite (`benchmarks/run.ts`, `benchmarks/tasks/07-openapi-yaml-api`):** Added OpenAPI YAML nested schema/enum/content-type task and 8 new subtle regressions (`45 / 45` caught vs `0 / 45` baseline).
- **Recursive TypeScript/ESM barrel `repo_exports` oracle (`src/ingestors/api-repo.ts`, `src/oracles/api-repo.ts`, `test/repo-exports.test.ts`):** Skips `.d.ts`/`types` conditions, isolates multi-subpath invariants, filters TS type-only exports, and resolves relative `export *` / named re-export barrels safely.
- **Architecture diagram & integration guides (`assets/architecture-v04.svg`, `docs/github-action.md`, `docs/sdk.md`):** Added zero-external-asset v0.4.0 closed-loop SVG architecture diagram and dedicated Action + SDK documentation.
- **SARIF 2.1.0 & JUnit XML CI exporters (`src/core/ci-formats.ts`, `report --sarif --junit`, `action.yml`, `test/ci-formats.test.ts`):** Emits standards-compliant SARIF 2.1.0 JSON and JUnit XML reports with strict holdout/vault/secret redaction across CLI, SDK, and GitHub Action outputs.
- **MCP `vibecode_report` tool & official `prompts` capability (`src/mcp/server.ts`, `test/mcp.test.ts`):** Added workspace-contained `vibecode_report` generation plus `prompts/list` & `prompts/get` (`vibecode_rebuild_slice`, `vibecode_fix_failures`).
- **Interactive offline visual proof demo (`examples/06-visual-html-demo/generate.ts`, `docs/demo/index.html`, `test/demo-report.test.ts`):** Deterministically generated 71 KB zero-asset interactive HTML demo showcasing Before/After split slider, real diff heatmap, convergence SVG, unified diffs, and Holdout Vault Shield.
- **Postman Collection v2.0/v2.1 bridge (`src/ingestors/bridges.ts`, `src/ingestors/index.ts`, `test/postman-bridge.test.ts`):** Auto-detects and ingests Postman collections recursively with collection/query/header secret variable redaction and response JSON schema synthesis.
- **Pretty terminal `status --pretty` & `diff --pretty` (`src/core/format.ts`, `src/cli.ts`, `test/ux-ergonomics.test.ts`):** Added colorized slice/adapter status views and line-capped unified/JSON diff inspection with strict holdout/secret redaction.
- **Zero-asset GitHub Pages showcase site (`docs/index.html`, `.github/workflows/pages.yml`, `test/pages-site.test.ts`):** Added interactive landing site linking directly to `docs/demo/index.html` and a manual `workflow_dispatch` Pages deploy workflow.
- **Zero-dep Copy-as-cURL ingestor (`src/ingestors/curl.ts`, `src/ingestors/index.ts`, `test/curl-ingest.test.ts`):** Auto-detects multi-line POSIX/Windows `Copy as cURL` commands and `.curl` files (`--json`, `-d`, `-G`, `-X`), strips auth/cookie/CSRF headers & query secrets before persistence, and synthesizes JSON schema expectations.
- **50-mutant differential benchmark milestone (`benchmarks/run.ts`, `benchmarks/tasks/08-postman-collection-api`):** Expanded benchmark coverage with Postman Collection v2.1 auto-ingest, subpath export drop (`repo-subpath-dropped-export`), and silent `--fs-diff` file tampering (`50 / 50` caught = `100.0%` vs `0 / 50` baseline).
- **Concurrency, scale & MCP stream stress suite (`test/stress-concurrency.test.ts`):** Verified parallel `--cache` replay safety, 60-invariant multi-domain scale, YAML nesting limits, Unicode/space paths, and 7-byte chunked MCP stdio frames.
- **Zero-dep GraphQL SDL & Introspection JSON ingestor (`src/ingestors/graphql.ts`, `src/ingestors/index.ts`, `test/graphql-ingest.test.ts`):** Auto-detects `.graphql`/`.gql` SDL files, inline SDL, and `__schema` introspection JSON, skips mutations/subscriptions safely by default, strips auth/query secrets, and synthesizes depth-bounded queries + strict `jsonSchema` expectations (including GraphQL 200 `errors` rejection).
- **Doctor coding agent detection & `--pretty` dashboard (`src/core/doctor.ts`, `src/cli.ts`, `test/doctor.test.ts`):** Probes `claude`, `codex`, `agy`, and `opencode` on `PATH` and adds `doctor --pretty` color/ASCII terminal diagnostics alongside MCP client and optional adapter health.
- **Offline Copy-as-cURL & Postman v2.1 walkthrough (`examples/07-curl-postman-rebuild`):** Demonstrates zero-flag cURL + Postman auto-ingest with secret stripping, `--pretty` terminal DX, and full HTML/SVG/Markdown/SARIF 2.1.0/JUnit XML exports.
- **56-mutant differential benchmark milestone (`benchmarks/run.ts`, `benchmarks/tasks/09-graphql-api`):** Added GraphQL SDL reference task plus 3 GraphQL mutants (HTTP 200 partial `errors`, non-null field `null`, enum drift) and 3 Copy-as-cURL mutants (`56 / 56` caught = `100.0%` vs `0 / 56` baseline).
- **Offline GraphQL API rebuild showcase (`examples/08-graphql-api-rebuild`):** Demonstrates zero-flag GraphQL SDL auto-ingest, secret stripping, HTTP 200 error/non-null detection, `verify --pretty`, and `doctor --pretty`.
- **Watch mode replay cache, auth forwarding & `--pretty` UX (`src/core/watch.ts`, `src/cli.ts`, `test/slices-watch.test.ts`):** Added `watch --cache`, `--header`, `--storage-state`, and color/plain `formatPrettyWatchEvent`.
- **JSON Schema Draft 2020-12 / OpenAPI 3.0 validator upgrade (`src/core/schema.ts`, `test/schema-validator.test.ts`):** Added `nullable`, `additionalProperties` (`false` + schema), string `format` (`email`, `uuid`, `date`, `date-time`, `uri`, `ipv4`), numeric bounds (`exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`), array bounds (`maxItems`, `uniqueItems`), object bounds (`minProperties`, `maxProperties`), and combinators (`allOf`, `anyOf`, `oneOf`, `not`) with depth guard.
- **Zero-dep `.http` / `.rest` REST Client ingestor (`src/ingestors/http-file.ts`, `src/ingestors/index.ts`, `test/http-file-ingest.test.ts`):** Auto-detects VS Code REST Client & JetBrains `.http`/`.rest` files (`###` blocks, `@var` substitution, secret var/header/query stripping, `Host:`/`baseUrl` resolution, and read-only safety defaults).
- **Regression comparator (`diff --baseline`, `src/core/regression.ts`, `src/cli.ts`, `test/regression.test.ts`):** Compares `.vibecode/last-report.json` against a saved baseline report (`--baseline <file>`, `--strict`, `--pretty`), flags regressions with exit `1` (`REGRESSION` / `IMPROVED` / `NO REGRESSION`), renders PR Markdown, and strictly redacts holdouts & secrets.
- **64-mutant differential benchmark milestone (`benchmarks/run.ts`, `benchmarks/tasks/10-http-file-schema-api`):** Added `.http` + strict OpenAPI 3.0 YAML reference task plus 4 `.http` mutants and 4 Draft 2020-12 / OpenAPI 3.0 schema mutants (`uuid`, `date`, `additionalProperties: false`, `uniqueItems: true`), reaching **64 / 64 (`100.0%`)** caught vs **0 / 64** baseline.
- **Standalone test exporter (`export-tests`, `src/core/test-exporter.ts`):** Compiles visible invariants into runnable zero-dep `node-test`, `vitest`, `pytest`, or `shell` regression suites while excluding holdouts, stripping secrets, and escaping code literals safely.
- **Zero-dep Insomnia v4 & Bruno `.bru` ingestors (`src/ingestors/api-collections.ts`):** Auto-detects Insomnia v4 JSON/YAML exports and Bruno `.bru` files or `bruno.json` collections with variable substitution, GraphQL support, prototype-pollution guards, and secret stripping.
- **Multi-domain contract composition & structural drift auditor (`merge`, `src/core/compose.ts`):** Adds non-mutating `mergeContracts`, anti-tamper `diffContracts` (catching removed invariants, `hard -> soft` downgrades, and loosened tolerances), and terminal/Markdown formatters.
- **72-mutant differential benchmark milestone (`benchmarks/run.ts`, `benchmarks/tasks/11-bruno-insomnia-export`):** Added Bruno/Insomnia task plus 8 new subtle-bug mutants (Insomnia enum/nested-key drift, Bruno query-filter/GraphQL partial errors, standalone `export-tests` CLI & HTTP drift, and contract tamper/secret-exposure guards), reaching **72 / 72 (`100.0%`)** caught vs **0 / 72** baseline.
- **Offline `export-tests` + Bruno/Insomnia showcase (`examples/10-export-tests-bruno-merge`) & GitHub Pages refresh (`docs/index.html`):** Demonstrates end-to-end Bruno/Insomnia auto-ingest, secret stripping, `merge --with`, `lint --pretty`, and standalone `node --test` execution, with `docs/index.html` synced to `72 / 72` (`< 90 KB`, zero external assets).
- **Reverse OpenAPI 3.0.3 exporter (`export-openapi`, `src/core/openapi-export.ts`):** Compiles visible `http` invariants (captured from cURL, HAR, Postman, Bruno, Insomnia, `.http`, or live probing) into lossless OpenAPI 3.0.3 YAML or JSON specs via a zero-dep `serializeYaml()` roundtripping cleanly through `parseYaml()` + `ingest()`, with full secret & holdout redaction.
- **Standalone Playwright `.spec.ts` codegen (`export-tests --format playwright`, `src/core/playwright-exporter.ts`):** Emits runnable TypeScript `@playwright/test` specs covering `web_route`, `web_flow`, `web_network`, and `http` fixtures with runtime `VIBECODE_TARGET` / `VIBECODE_AUTH_HEADER` / `VIBECODE_STORAGE_STATE` hooks and injection/holdout/secret guards.
- **Cycle 19 adversarial security hardening (`test/adversarial-cycle19.test.ts`):** Fixed 6 security & edge-case bugs across `test-exporter.ts` (numeric `exitCode`/`status` sanitization, mid-name secret env keys `AWS_SECRET_ACCESS_KEY`/`STRIPE_SECRET_KEY`, regex/export vault redaction), `api-collections.ts` (post-interpolation `isUnsafeKey` bypass, NUL byte normalization, Bearer value stripping in non-standard headers & upstream probe errors), and `lint.ts` (sensitive `input.env` & `contract.artifacts` scanning + ANSI CSI/OSC stripping).
- **MCP v0.4 full parity (`src/mcp/server.ts`, `test/mcp.test.ts`):** Added `sarifPath` & `junitPath` outputs to `vibecode_report`, workspace-contained `baselinePath` & `strict` regression comparison to `vibecode_diff`, and `postman`/`curl`/`graphql`/`http-file` to `vibecode_ingest`.
- **Offline `.http` + `diff --baseline` walkthrough (`examples/09-http-file-regression`):** Demonstrates zero-flag `.http` auto-ingest, `@var` secret stripping, and `diff --baseline --pretty` catching `[REGRESSION]` (`exit 1`) and confirming `[IMPROVED]` (`exit 0`).
- **GitHub Action `baseline` regression gate (`action.yml`, `docs/github-action.md`, `test/action-ci.test.ts`):** Added optional `baseline` input, `regressed` output, and automatic redacted regression Markdown summaries in `$GITHUB_STEP_SUMMARY`.
- **Contract security & quality auditor (`lint`, `src/core/lint.ts`, `src/cli.ts`, `test/contract-lint.test.ts`):** Audits `.vibecode/contract.json` for accidental secrets/vault paths (`SECRET_EXPOSED` without echoing literals), inline holdouts, duplicate IDs/probes, weak assertions, and slice cycles/orphans (`--strict`, `--pretty`).
- **Adversarial & prototype-pollution fuzz suite (`test/adversarial-ingestors.test.ts`) + security fixes:** Hardened Postman `baseUrl` credential/query redaction & BOM stripping (`src/ingestors/bridges.ts`), bare Bearer token redaction in GraphQL probe errors (`src/ingestors/graphql.ts`), inline `.http` byte limits (`src/ingestors/http-file.ts`), and Markdown link bracket escaping (`src/core/regression.ts`).

### Changed
- Added `--ignore-scripts` to `npm pack --dry-run` inside `test/sdk-exports.test.ts` to eliminate parallel `tsc` rebuild races during concurrent `node --test` execution.
- Replaced Windows `.cmd`/`.bat` `shell: true` invocation with `cmd.exe /d /s /c` + `windowsVerbatimArguments: true` (`src/core/exec.ts`, `src/core/adapters.ts`, `src/ingestors/video.ts`), eliminating Node `DEP0190` deprecation warnings.
- Preserved non-root API URL paths and query strings during single-URL API ingestion (`src/ingestors/api-repo.ts`) and routed URL image capture through shared `launchBrowser()` (`src/oracles/image.ts`).
- Extended `vibecode_verify` MCP tool with `useCache` and `noReport` options while keeping isolated holdouts invisible to MCP reads.

## [0.3.0] - 2026-12-03

### Added
- **100% strict TypeScript codebase:** Migrated all `src/`, `test/`, `benchmarks/`, and `examples/` modules to strict, erasable TypeScript (`7.0.2`) with `tsconfig.check.json` and `npm run typecheck:all`.
- **Incremental slice tracking (`--slice`, `src/core/slices.ts`):** Dependency-ordered invariant slices with progress persisted in `.vibecode/contract.json` and surfaced via `status` / `vibecode_status`.
- **Live watch mode (`watch`, `src/core/watch.ts`):** Pure-Node debounced single-flight file watcher reporting `newlyFixed` and `newlyBroken` transitions on save.
- **Environment diagnostics (`doctor`, `vibecode_doctor`, `src/core/doctor.ts`):** Audits Node.js version, optional adapters (`Playwright`, `sharp`, `ffmpeg`/`ffprobe`, `rea`, `cli-anything`), and MCP client registration (`--strict` mode).
- **Playwright & `ffmpeg`/`ffprobe` E2E hardening:** Defensive ESM/CJS Playwright interop, guaranteed browser/page cleanup, Windows-safe `ffmpeg` quoting, `showinfo` parsing, and dedicated E2E test suites.

### Changed
- Unified missing-resource CLI error exit code (`NOT_FOUND` -> exit `2`).

## [0.2.0] - 2026-12-02

### Added
- **Multi-modal ingestion & differential oracles:** Full support for `cli`/`script`, `web`/`url` (Playwright + native `fetch` fallback), `api` (OpenAPI 3.x / Swagger 2.0 + REST), `repo` (exported symbols), `image` (pure-Node PNG codec, SSIM, YIQ pixel diff PNG, palette, XY-cut layout IoU), and `video` (keyframe extraction / PNG directories + monotone DP alignment).
- **Bridge importers:** Thin JSON contract adapters for `rea` and `CLI-Anything`.
- **Stdio MCP server (`mcp`):** Newline-delimited JSON-RPC 2.0 server exposing `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, and contract/report resources.
- **Idempotent agent setup (`setup`):** Auto-merges MCP configs and installs `SKILL.md` for Claude Code, Cursor, and Antigravity (`--scope project|global`, `--dry-run`).
- **Offline examples & 5-domain benchmarks:** Runnable `examples/01-cli-rebuild` and `examples/02-web-image-rebuild` walkthroughs, plus the 23-mutant differential benchmark (`benchmarks/run.ts`) and A/B harness (`benchmarks/runner.ts`).

## [0.1.0-alpha] - 2026-12-01

### Added
- Initial `.vibecode/contract.json` schema, CLI skeleton (`init`, `ingest`, `verify`, `status`, `diff`), core `cli` differential oracle, and initial agent `SKILL.md`.
