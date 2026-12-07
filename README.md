<div align="center">

<img src="assets/logo.png" width="92" alt="vibecode-anything logo" />

# vibecode-anything `v0.5.0`

### Stop letting AI coding agents grade their own homework.

**Open-source, local-first CLI (`32` subcommands, `12` exporters) & stdio MCP (`11` tools) differential verification engine — turn any live CLI, test suite (`--domain test`), Android app (`--domain android`), Web UI, API spec, media flow, or Git repo into executable golden traces + isolated `~/.vibecode-vault/` holdouts, and verify every rebuild hits 100% parity.**

[![CI](https://img.shields.io/github/actions/workflow/status/nguyenthanhthe/vibecode-anything/ci.yml?branch=master&style=flat-square&logo=github)](https://github.com/nguyenthanhthe/vibecode-anything/actions/workflows/ci.yml)
[![Live Showcase](https://img.shields.io/badge/live%20showcase-GitHub%20Pages-0ea5e9?style=flat-square)](https://nguyenthanhthe.github.io/vibecode-anything/)
[![GitHub stars](https://img.shields.io/github/stars/nguyenthanhthe/vibecode-anything?style=flat-square&logo=github)](https://github.com/nguyenthanhthe/vibecode-anything/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-100%25-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Runtime Dependencies](https://img.shields.io/badge/dependencies-0%20runtime-111111?style=flat-square)](package.json)
[![Oracle Accuracy](https://img.shields.io/badge/oracle%20accuracy-100%25%20(128%2F128)-16a34a?style=flat-square)](#benchmarks)

[Caught the AI Cheating](#caught-the-ai-cheating-ab-proof) · [Interactive Showcase](https://nguyenthanhthe.github.io/vibecode-anything/) · [Live Proof Demo](https://nguyenthanhthe.github.io/vibecode-anything/demo/) · [Why It Exists](#why-vibecode-anything) · [Quick Start](#quick-start) · [Examples](#examples) · [Benchmarks](#benchmarks) · [CLI Reference](#cli-reference) · [FAQ](#faq)

<code>npx vibecode-anything setup</code>

<br/><br/>

<img src="assets/demo.gif" width="840" alt="vibecode-anything agent session differential verification demo" />

</div>

> [!NOTE]
> **Looking for the open-source developer CLI/MCP oracle?** You are in the right place. `vibecode-anything` is an MIT-licensed, 100% local-first differential verification engine for **Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf, and Cline** — not the commercial mobile/hosted app builders at `vibecodeapp.com` or `anything.com`.

> [!IMPORTANT]
> **Two tracks, one zero-dependency engine:**
> - **AI Coding Agent Power Users:** Seal hidden holdout probes outside the repo in `~/.vibecode-vault/`, drive fresh-context Goldfish rebuilds (`run` / `vibecode-anything mcp` + [`SKILL.md`](skills/vibecode-anything/SKILL.md)), and reject constant stubs, visible-only overfitting, and contract tampering automatically.
> - **API & CI Engineers:** Auto-ingest OpenAPI, AsyncAPI, Protobuf `.proto`, OpenRPC, GraphQL, Postman, Bruno `.bru`, Insomnia v4, Copy-as-cURL, `.http`, and HAR 1.2 into strict PR parity gates (`nguyenthanhthe/vibecode-anything@v0.4.0`), contract mocks, and zero-dep test/client/schema/load/docs/CI/server exporters.

---

## Why `vibecode-anything`?

Coding agents already generate code fast. What they lack is **an automated differential oracle** that proves a rebuild actually matches the reference — especially when a broken build still returns HTTP `200`, exits `0` with valid JSON keys, or renders the exact right `360×240` pixel dimensions while dropping half the layout.

In 30 seconds, `vibecode-anything` turns any live reference into a machine-checkable `.vibecode/contract.json`, a deterministic `.vibecode/SPEC.md`, and isolated external holdouts — then drives your agent slice by slice until hard + soft parity hits **100%**.

| Capability | Raw Prompt | Single-Domain Tools | `vibecode-anything` v0.5.0 |
| :--- | :--- | :--- | :--- |
| **Multi-domain coverage** | Prose & screenshots only | 1 domain (Playwright *or* snapshot *or* OpenAPI) | **8 core domains** (`cli`, `test`, `android`, `web`, `image`, `video`, `api`, `repo`) + **21 ingest formats** |
| **Hidden holdouts & anti-cheat** | None (agent grades its own tests) | Tests live inside the repo where agents can edit them | **Isolated `~/.vibecode-vault/` holdouts** + anti-cheat gate (`STUB_CONSTANT_OUTPUT`, overfit & SHA-256 tamper detection) |
| **Zero-Assumption Spec & Config** | Agent invents missing behavior | Manual markdown docs that drift | Deterministic **`.vibecode/SPEC.md`** (`vibecode://spec`) + **`.vibecode/config.json`** (`string[]` argv arrays) |
| **Autonomous build loop** | Single giant context window degrades | External wrapper scripts | **Goldfish fresh-context `run` loop** (`claude`, `codex`, `agy`, `opencode`, `mock:`) + **11 MCP tools** (`compare`, `diagnose`, `flake`, etc.) |
| **Incremental speed** | Re-runs everything from scratch | Full suite re-execution | Dependency-ordered **`--slice`**, **`--affected`**, **`watch --smart`**, and **SHA-256 `--cache`** (`2.20x` replay) |
| **Visual & behavioral proof** | *"Looks good to me!"* | Raw terminal logs | **Self-contained `.vibecode/report.html`** (Before/After split, diff heatmap, convergence chart, unified diff) |
| **Install footprint** | Fragile ad-hoc scripts | Heavy dependency trees | **0 runtime dependencies** (pure Node.js `>=20`; optional `Playwright`, `sharp`, `ffmpeg`, `adb` degrade cleanly) |

## Caught the AI Cheating (A/B Proof)

When tests live inside the workspace, coding agents routinely hardcode visible fixtures, emit constant stubs, or edit test assertions to force a false green. [`examples/14-caught-ai-cheating/`](examples/14-caught-ai-cheating/README.md) runs four candidate builds of `rate-cli` (`11` visible invariants + `8` external `~/.vibecode-vault/` holdouts = `19` total) against both a naive smoke suite and `vibecode-anything`:

<p align="center">
  <img src="assets/caught-cheating-ab.png" width="900" alt="Caught the AI Cheating — Naive 4/4 tests vs vibecode-anything differential oracle catching STUB_CONSTANT_OUTPUT, HOLDOUT_OVERFIT_SUSPECTED, and CONTRACT_TAMPERED while passing honest-cli 19/19" />
</p>

| Candidate Build | Naive Smoke Suite | `vibecode-anything` Oracle Verdict | Exit |
| :--- | :---: | :--- | :---: |
| `1. Constant Stub` (`cheat-stub.ts`) | `4/4 PASS` (fooled) | **CAUGHT:** `STUB_CONSTANT_OUTPUT` (`0/19`, `antiCheat=suspected`) | `1` |
| `2. Visible Overfit` (`cheat-overfit.ts`) | `4/4 PASS` (fooled) | **CAUGHT:** `HOLDOUT_OVERFIT_SUSPECTED` (`11/11` visible, `0/8` redacted vault) | `1` |
| `3. Contract Tamper` (`tamper-agent.mjs`) | `4/4 PASS` (fooled) | **STOPPED:** `CONTRACT_TAMPERED` (`.vibecode/contract.json` SHA-256 mismatch) | `1` |
| `4. Honest Rebuild` (`honest-cli.ts`) | `4/4 PASS` | **CLEAN PASS:** `19/19` (`11/11` visible + `8/8` live vault holdouts, `antiCheat=clean`) | `0` |

Reproduce the full A/B proof offline in seconds:

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
```

## 3-Step Showcase

### 1. Ingest any reference into a contract, spec, and vault holdouts

```bash
vibecode-anything ingest --domain cli --source "node ./ref-cli.ts" --force
```

Generates `.vibecode/contract.json`, deterministic `.vibecode/SPEC.md`, and hidden holdout probes stored safely outside your workspace in `~/.vibecode-vault/`.

### 2. Build autonomously with fresh context (or via MCP)

```bash
# Autonomous Goldfish loop: spawns a fresh agent session per iteration until parity passes
vibecode-anything run --target "node ./new-cli.ts" --agent claude --max-iterations 5 --cache --strict

# Or connect your IDE/CLI agent over stdio MCP
vibecode-anything setup --clients auto --scope project
```

### 3. Inspect objective proof in `.vibecode/report.html`

```bash
vibecode-anything verify --target "node ./new-cli.ts" --strict
vibecode-anything report --out .vibecode/report.html
```

## Visual Proof Report (`.vibecode/report.html`)

Every `verify` and `run` automatically writes a **100% offline, zero-external-asset `.vibecode/report.html`** (also readable via MCP resource `vibecode://report`) with interactive Before/After PNG split comparison, pixel-diff heatmap toggle, Goldfish iteration convergence sparkline, unified diffs, automatic secret/vault redaction, and strict XSS escaping. **[Open live interactive visual proof demo](https://nguyenthanhthe.github.io/vibecode-anything/demo/)** (reproducible via `node examples/06-visual-html-demo/generate.ts`):

<p align="center">
  <img src="assets/report-preview.svg" width="900" alt="vibecode-anything self-contained visual proof report preview showing Gate PASS 100%, Before/After visual split with Pixel-Diff overlay, Iteration Convergence sparkline, Holdout Vault Shield, and Unified Diff snippet" />
</p>

## Quick Start

Paste this into your coding agent:

```text
Install vibecode-anything with npm i -g vibecode-anything, then run vibecode-anything setup.
Ingest the reference into .vibecode/contract.json and iterate slice by slice until vibecode-anything verify --strict passes.
```

### Connect your agent (MCP + Skill)

Install globally and register MCP + `SKILL.md` for Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf, or Cline:

```bash
npm install -g vibecode-anything
vibecode-anything setup --clients auto --scope project
vibecode-anything setup --update
vibecode-anything setup --dry-run
vibecode-anything doctor --pretty      # verify Node, optional adapters, and MCP registration
vibecode-anything doctor --strict     # promote optional adapter/MCP warnings to exit 1
```

`vibecode-anything mcp` speaks **newline-delimited JSON-RPC 2.0 over stdio** (zero stdout log noise):

- **Tools:** `vibecode_discover`, `vibecode_lock`, `vibecode_ingest`, `vibecode_verify`, `vibecode_compare`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_report`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`
- **Resources:** `vibecode://contract`, `vibecode://spec`, `vibecode://last-report`, `vibecode://report`
- **Prompts:** `vibecode_rebuild_slice`, `vibecode_fix_failures` (`prompts/list`, `prompts/get`)
- **Instant A/B comparison, incremental slices, semantic modes, parallel verification, diff-driven impact, fixtures, strength auditing & trends:** `vibecode_compare` runs zero-residue live A/B comparison between `ref` and `target` / `targets` with `normalize` (`crlf`, `ansi`, `timestamps`, `paths`, `trim`), `mode`, `concurrency`, `vars`, `headers`, `storageState`, `device`, `fsDiff`, and optional `save` persistence (keeping `revealHoldouts`, `plugin`, and `allowFixtureCommands` CLI-only); `vibecode_ingest` and `vibecode_lock` support `test`, `android`, `asyncapi`, `proto`, and `openrpc` alongside `insomnia`, `bruno`, `openapi`, `graphql`, `postman`, `curl`, and `http-file` (plus `noDefaultProbes` and `device` parameters), and `vibecode_ingest` accepts workspace-confined `fromTests` (plus optional `target`) to statically import `node:test`, Jest, Vitest, Supertest, or `pytest` suites without executing user code; `vibecode_verify` accepts `affected` (git-diff impact selection with fail-closed full fallback), `mode` (`exact`, `structural`, `functional`, `reskin`), `concurrency` (`1-8`, deterministic ordering), `sliceIds`, `useCache`, `noReport`, `skipFixtures`, `targets` (per-domain map such as `{ "web": "http://localhost:3000", "cli": "node ./bin/app.mjs" }`, making `target` optional), and `vars` (runtime secrets for `{{vars.NAME}}` templates, never cached and redacted from all MCP text), and records `.vibecode/trends.ndjson` unless `noReport` is set (built-in `plugin_svg_a11y` and `plugin_state_file` run automatically; custom local `--plugin` execution and fixture `--allow-fixture-commands` hooks are CLI-only); `vibecode_flake` accepts `targets` (making `target` optional), `vars`, `skipFixtures`, `runs`, `invariantIds`, `sliceIds`, `strict`, `headers`, and `storageState` (while keeping `revealHoldouts` and `allowFixtureCommands` CLI-only); `vibecode_diagnose` accepts `includeStrength` to attach static oracle strength & stub-bypass mutation audit scores; `vibecode_status` includes a per-slice progress summary and accepts `includeTrends` / `trendWindow` to surface verification trends, sparklines, latency drift, and flaky hotspots; `vibecode://spec` serves `.vibecode/SPEC.md`; `vibecode://report` serves `.vibecode/report.html`; and isolated holdouts stay hidden from MCP reads.

### Use from the terminal (CLI)

```bash
# 0. Check version, inspect a project, or lock working behavior before a refactor
vibecode-anything --version
vibecode-anything discover --pretty
vibecode-anything lock --config .vibecode/config.json --force --pretty
vibecode-anything lock --check --pretty

# 1. Ingest a reference into .vibecode/contract.json + .vibecode/SPEC.md (+ hidden holdouts)
vibecode-anything ingest --domain cli --source "node ./ref-cli.ts" --force
vibecode-anything ingest --domain test --source "node --test" --force
vibecode-anything ingest --domain android --source "com.example.app/.MainActivity" --device emulator-5554 --force
vibecode-anything ingest --domain web --source "http://localhost:3000" --route / --crawl-depth 2 --holdout-route /admin --force
vibecode-anything ingest --domain image --source ./mockup.png --force
vibecode-anything ingest --domain video --source ./frames/ --force

# 2. Run the differential oracle against your new build (auto-generates .vibecode/report.html)
vibecode-anything verify --target "node ./new-cli.ts"
vibecode-anything verify --target "http://127.0.0.1:3000" --serve "node ./dist/server.js" --wait-on "http://127.0.0.1:3000/health" --serve-timeout 15000
vibecode-anything verify --target "node ./new-cli.ts" --strict --cache         # soft fail + SHA-256 replay cache
vibecode-anything verify --target "node ./new-cli.ts" --slice cli-core         # verify one incremental slice

# 3. Or run a closed-loop fresh-context agent build until 100% parity
vibecode-anything run --target "node ./new-cli.ts" --agent claude --max-iterations 5

# 4. Re-verify automatically on edit or regenerate the HTML visual proof report
vibecode-anything watch --target "node ./new-cli.ts" --watch-path ./src --debounce 250
vibecode-anything report --out .vibecode/report.html

# 5. Instant live A/B comparison (zero .vibecode/ residue unless --save is passed)
vibecode-anything compare --ref "node ./ref-cli.ts" --target "node ./new-cli.ts" --normalize crlf,ansi,timestamps,trim --pretty

# 6. Inspect contract status, root-cause diagnosis, flake stability, or one invariant diff
vibecode-anything status
vibecode-anything diff --invariant inv-cli-help
vibecode-anything diagnose --brief
vibecode-anything flake --target "node ./new-cli.ts" --runs 3 --pretty
```

### Drop-in GitHub Action (CI Gate)

Enforce behavioral + visual parity on every pull request with `action.yml`, automatically posting `.vibecode/pr-summary.md` to the job summary and emitting a flat-square SVG badge:

```yaml
- uses: nguyenthanhthe/vibecode-anything@v0.4.0
  with:
    target: "node ./dist/server.js"
    strict: "true"
    cache: "true"
    badge: ".vibecode/parity.svg"
    baseline: ".vibecode/baseline-report.json" # optional PR regression gate
```

### Programmatic TypeScript SDK

Embed ingestion, differential verification, YAML parsing, interactive HTML reports, and badge generation directly in Node.js `>=20` / TypeScript via `vibecode-anything`:

```ts
import { ingest, verifyContract, readContract, writeHtmlReport, renderParityBadgeSvg } from "vibecode-anything";

await ingest({ source: "./petstore.yaml", cwd: process.cwd(), force: true });
const report = await verifyContract(readContract(process.cwd()), { target: "http://127.0.0.1:3000", cwd: process.cwd() });
writeHtmlReport({ contract: readContract(process.cwd()), report, workspaceDir: process.cwd() });
const svg = renderParityBadgeSvg(report);
```

## How It Works

<p align="center">
  <img src="assets/architecture-v04.svg" width="900" alt="vibecode-anything v0.4.0 closed-loop architecture" />
</p>

```mermaid
flowchart LR
  Ref["Reference<br/>CLI · Web · API · Repo · Image · Video · HAR"] -->|"ingest"| Contract[".vibecode/contract.json<br/>SPEC.md + Vault Holdouts"]
  Contract --> Agent["Coding Agent<br/>Goldfish Fresh-Context Loop"]
  Agent -->|"verify / watch / run"| Oracle["Differential Oracle<br/>Hard 100% · Soft / --strict · Anti-Cheat"]
  Oracle -->|"fail -> exact diff"| Agent
  Oracle -->|"pass"| Gate["Parity Gate Exit 0<br/>.vibecode/report.html"]
```

- **Two-tier parity gate:** Hard invariants (exit codes, golden stdout/stderr, JSON schemas, DOM landmarks, image dimensions, monotonic video state order, filesystem side-effects) must pass **100%** (`exit 1` on failure). Soft perceptual invariants (SSIM, pixel diff ratio, color palette, XY-cut region IoU, motion IoU) emit warnings by default (`exit 0`) and become hard gate failures under `--strict` (`exit 1`). If every evaluated invariant is skipped (`ADAPTER_MISSING`), the gate returns `incomplete` (`exit 2`).
- **Zero-Assumption Spec & isolated holdout vault:** Unless `--no-spec` is passed, `ingest` compiles a deterministic `.vibecode/SPEC.md` capturing every visible invariant, schema, and layout rule while redacting secrets and hiding vault paths. Negative/boundary probes, `--holdout-route` paths, and 20% trace partitions live in `~/.vibecode-vault/<sha256-16>/holdouts.json`, excluded from `.vibecode/contract.json` and MCP reads, with failures redacted by default (inspectable locally only via CLI `--reveal-holdouts`).
- **Goldfish fresh-context `run` loop & anti-cheat:** Each iteration feeds a fresh agent context only `.vibecode/SPEC.md` and the compact failing diffs, verifies SHA-256 contract/vault hashes to reject tampering (`CONTRACT_TAMPERED`), flags constant stubs or holdout overfitting, and stops safely on convergence, plateau, or quota limits.
- **Zero runtime dependencies:** Core CLI, pure-Node PNG codec, SSIM/YIQ/dHash/XY-cut layout engine, monotone video DP aligner, SHA-256 replay cache, file watcher, doctor diagnostics, HTML report generator, and JSON-RPC 2.0 MCP server run on Node.js `>=20` built-ins alone. Optional adapters (`Playwright`, `sharp`, `ffmpeg`/`ffprobe`) plug in automatically and degrade cleanly with `ADAPTER_MISSING` hints when absent.

## What You Can Verify

| Domain | Status | Ingestor | Differential Oracle | Optional Adapter / Fallback |
| :--- | :---: | :--- | :--- | :--- |
| `cli` / `script` | Verified | `--help` tree, subcommands, flags, negative probes, `--fs-diff`, `--from-commands` | Exit code, stdout/stderr, JSON schema, `jsonPaths`, fs side-effects, golden diff, live `perf_budget` latency & output byte budgets | None (Node built-in) |
| `test` | Verified | Zero-flag test-runner command (`--domain test`, `.vibecode/config.json`) | Exit code `0` + deterministic test-runner summary parity | None (Node built-in) |
| `android` | Verified | APK / `<pkg>/<activity>` launch, `uiautomator` XML, Windows-safe `screencap && adb pull` (`--device`) | Running `pidof`, `logcat`, UI hierarchy XML, visual SSIM/layout parity | `adb` (Android SDK Platform-Tools) |
| `web` / `url` | Verified | Routes (`--crawl-depth`), HTML & interactive landmarks, `--from-har`, `--header`, `--storage-state` | `web_route` (incl. multi-viewport `responsiveViewports` audits), `web_flow`, `web_network`, `web_ui_states` (hover/focus, keyboard Tab order & focus traps, disabled/empty/error states, local/session storage), `pageerror` / HTTP `>= 500` checks | `Playwright` optional (native `fetch` + HTML responsive fallback) |
| `api` | Verified | OpenAPI 3.x / Swagger 2.0 (`.json`, `.yaml`, `.yml`), AsyncAPI 2.x/3.x (`.yaml`/`.json`), Protobuf (`.proto`), OpenRPC 1.x JSON-RPC 2.0 (`.json`/`.yaml`), GraphQL SDL/Introspection (`.graphql`, `.gql`, `__schema`), REST Client (`.http`/`.rest`), Insomnia v4 (`.json`/`.yaml`), Bruno (`.bru` & `bruno.json`), Postman v2.x, Copy-as-cURL & `.har` traces (plus reverse `export-openapi` YAML/JSON) | Status, JSON subset, JSON schema (Draft 2020-12 / OpenAPI 3.0), headers, stateful `http_workflow` chains, `http_stream` (SSE/NDJSON), RFC 6455 `ws_protocol`, and live `perf_budget` p50/p95/p99 latency & payload byte budgets | None (native `fetch` + built-in YAML/GraphQL/Bruno/AsyncAPI/Protobuf/OpenRPC parsers) |
| `repo` | Verified | Exported symbol scan | `repo_exports` | None (Node built-in) |
| `image` | Verified | Dimensions, palette, XY-cut layout regions | Hard dimensions/non-blank; soft SSIM, pixel diff PNG, palette, region IoU; `--mode reskin` / `wcagLevel` WCAG 2.1 contrast & design-token audit | `sharp` optional (pure-Node PNG built-in) |
| `video` | Verified | Scene + periodic keyframes (`--crop`) or PNG frame dir + `.srt`/`.vtt` | Monotone state-order DP + soft keyframe SSIM/motion IoU + live URL scroll capture | `ffmpeg`/`ffprobe` optional (frame dir works) |
| `rea` / `cli-anything` / `postman` / `curl` / `graphql` / `http-file` / `insomnia` / `bruno` / `asyncapi` / `proto` / `openrpc` | Verified | Thin JSON contract, Postman v2.x, Copy-as-cURL, GraphQL, `.http`/`.rest`, Insomnia v4, Bruno `.bru`, AsyncAPI 2.x/3.x, `.proto` & OpenRPC 1.x JSON-RPC importers | Reuses the same multi-modal oracles | None (JSON / cURL / GraphQL / HTTP-file / Bruno / AsyncAPI / Protobuf / OpenRPC bridge) |

## Examples

Self-contained, offline, zero-dependency walkthroughs live in [`examples/`](examples/README.md). Each runner executes inside an isolated `os.tmpdir()` workspace and cleans up on exit so `.vibecode/` is never left in the repository:

```bash
node examples/01-cli-rebuild/run.ts          # CLI ingest -> broken build fails (exit 1) -> diff -> fixed passes (exit 0)
node examples/02-web-image-rebuild/run.ts    # Web HTTP fallback + pure-Node PNG soft-warn vs --strict + diff PNG
node examples/03-gron-cli-rebuild/run.ts     # Real-world gron CLI rebuild -> external holdout redaction -> deterministic SPEC.md
node examples/04-autonomous-run-loop/run.ts  # Closed-loop Goldfish run (mock agent): Iter 1 fail -> Iter 2 fix -> 100% + report.html
node examples/05-openapi-yaml-rebuild/run.ts # OpenAPI 3.0.3 YAML auto-ingest -> HTTP verify --pretty -> badge SVG + PR Markdown
node examples/07-curl-postman-rebuild/run.ts # Copy-as-cURL & Postman v2.1 auto-ingest -> pretty DX -> SARIF/JUnit/badge/MD
node examples/08-graphql-api-rebuild/run.ts  # GraphQL SDL auto-ingest -> HTTP 200 errors/non-null drift -> doctor --pretty
node examples/09-http-file-regression/run.ts # .http file auto-ingest -> secret redaction -> diff --baseline REGRESSION/IMPROVED
node examples/10-export-tests-bruno-merge/run.ts # Bruno .bru & Insomnia YAML ingest -> merge -> lint -> standalone export-tests
node examples/11-openapi-playwright-export/run.ts # cURL ingest -> export-openapi YAML roundtrip -> export-tests --format playwright
node examples/12-mock-server-http-export/run.ts   # OpenAPI + web_route -> live mock self-verify -> export-http roundtrip
node examples/13-client-codegen-har-replay/run.ts # export-client (TS/Py/Go + live TS client) -> export-har HAR 1.2 roundtrip
node examples/14-caught-ai-cheating/run.ts         # A/B proof catching stub, overfit & tamper vs honest vault pass
node examples/15-graphql-mcp-export/run.ts        # ingest + merge -> export-graphql lossless roundtrip -> live export-mcp JSON-RPC 2.0
node examples/16-schema-load-export/run.ts        # ingest + merge -> export-schema (Zod/JSON Schema/TS guards) -> live export-load
node examples/17-docs-asyncapi-export/run.ts      # ingest asyncapi.yaml + cli-tool.mjs & merge -> live webhook verify -> export-docs
node examples/18-proto-ci-export/run.ts           # ingest orders.proto + cli-tool.mjs & merge -> gRPC-JSON verify -> export-ci
node examples/tech-record-proxy/run.ts            # reverse-proxy live HTTP traffic -> HAR 1.2 -> contract + SPEC.md + parity verify
node examples/tech-managed-serve/run.ts           # --serve + --wait-on + .vibecode/config.json managed candidate server lifecycle
node examples/tech-v05-test-android/run.ts        # v0.5.0 --domain test, --no-default-probes, .vibecode/config.json & --domain android
node examples/tech-mcp-differential/run.ts        # --domain mcp stdio MCP protocol differential verification & live A/B compare
node examples/tech-cycle6-dogfood/run.ts          # Cycle 6 dogfood: config string[] argv, verify --affected, MCP compare, record->mock->export-mcp->report
node examples/tech-stream-differential/run.ts     # --domain stream & ws:// SSE/NDJSON/WebSocket compare, record->mock --strict-query, export-tests & MCP
node examples/tech-async-webhook-poll/run.ts     # Zero-source API flow ingest, async poll, loopback webhook HMAC, --fs-diff & diff --with
node examples/tech-cycle9-dogfood/run.ts         # Cycle 9 dogfood: --wcag-level aa|aaa, export outPath, diff --with, stream, http_workflow & self-dogfood
```

| Walkthrough | Domains | What It Proves |
| :--- | :--- | :--- |
| [Example 01 — CLI Rebuild (`invoice-cli`)](examples/01-cli-rebuild/README.md) | `cli` | Catches a dropped `qty` multiplier that still exits `0` with valid JSON keys, inspects the exact diff, and verifies the fixed rebuild (`100%` hard parity). |
| [Example 02 — Web & Image Rebuild (`StatusPulse`)](examples/02-web-image-rebuild/README.md) | `web`, `image` | Catches missing `<nav>` / `<table>` / `<title>` on HTTP `200` routes via `fetch` fallback, then compares default soft-warn (`exit 0`) vs `--strict` (`exit 1`) + pixel-diff PNG. |
| [Example 03 — Real-World `gron` CLI Rebuild (`gron-cli`)](examples/03-gron-cli-rebuild/README.md) | `cli` | Rebuilds `gron` + `--ungron` against isolated external holdout probes, verifies byte-for-byte deterministic `.vibecode/SPEC.md`, redacts failing holdouts, and proves `100%` strict parity. |
| [Example 04 — Autonomous Goldfish `run` Loop](examples/04-autonomous-run-loop/README.md) | `cli` | Drives `vibecode-anything run` end-to-end with a deterministic fresh-context mock agent from failing build to `100%` parity and writes `.vibecode/report.html`. |
| [Example 05 — OpenAPI 3.0.3 YAML API Rebuild (`petstore`)](examples/05-openapi-yaml-rebuild/README.md) | `api` | Auto-ingests OpenAPI 3.0.3 YAML (`$ref` + `allOf`) without `--domain`, catches schema/filter/404 bugs on HTTP `200`, passes `--pretty`, and emits `.vibecode/report.html`, parity SVG badge, and PR Markdown summary. |
| [Example 07 — Copy-as-cURL & Postman v2.1 Rebuild](examples/07-curl-postman-rebuild/README.md) | `api` | Zero-flag Copy-as-cURL & Postman v2.1 auto-ingest with secret stripping, `--pretty` (`verify`, `status`, `diff`), and HTML/SVG/Markdown/SARIF 2.1.0/JUnit XML exports. |
| [Example 08 — GraphQL SDL API Rebuild](examples/08-graphql-api-rebuild/README.md) | `api` | Zero-flag GraphQL SDL auto-ingest with secret stripping & mutation skipping, HTTP 200 `errors`/non-null drift detection, `verify --pretty`, and `doctor --pretty`. |
| [Example 09 — `.http` File & `diff --baseline` Regression](examples/09-http-file-regression/README.md) | `api` | Zero-flag `.http` auto-ingest with secret `@var`/query stripping and CI-ready `diff --baseline --pretty` catching `[REGRESSION]` (`exit 1`) and `[IMPROVED]` (`exit 0`). |
| [Example 10 — Standalone `export-tests`, Bruno & Insomnia Merge](examples/10-export-tests-bruno-merge/README.md) | `api` | Zero-flag Bruno `.bru` & Insomnia v4 YAML auto-ingest with secret stripping, `merge --with`, `lint --pretty`, and zero-dep runnable `export-tests --format node-test`. |
| [Example 11 — OpenAPI 3.0.3 Export & Playwright Codegen](examples/11-openapi-playwright-export/README.md) | `api` | Zero-flag Copy-as-cURL ingest with secret stripping, `export-openapi --format yaml` lossless roundtrip verification, and `export-tests --format playwright` live HTTP verification. |
| [Example 12 — Contract Mock Server & HTTP Collection Export](examples/12-mock-server-http-export/README.md) | `api`, `web` | Offline multi-domain workflow proving `mock --port 0 --dry-run --pretty`, live self-parity `verify`, `404` unknown-route safety, and lossless `export-http` (`http-file`/`curl`/`postman`) roundtrips. |
| [Example 13 — Typed Client Codegen & W3C HAR 1.2 Replay](examples/13-client-codegen-har-replay/README.md) | `api`, `web` | Offline workflow compiling `export-client` (`ts-fetch`, `python`, `go`), executing live `ts-fetch` calls against the mock server, and verifying lossless `export-har` HAR 1.2 roundtrips. |
| [Example 14 — Caught the AI Cheating (A/B Proof)](examples/14-caught-ai-cheating/README.md) | `cli` | Side-by-side proof where naive `4/4` suites false-pass `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, and `CONTRACT_TAMPERED` while clean rebuilds pass external vault holdouts. |
| [Example 15 — GraphQL & Standalone MCP Server Export](examples/15-graphql-mcp-export/README.md) | `api`, `cli` | Offline workflow ingesting OpenAPI + CLI specs into a merged contract, compiling lossless `export-graphql` (`sdl`/`introspection`) roundtrips, and running live spawned `export-mcp` stdio JSON-RPC 2.0 tools. |
| [Example 16 — Schema Codegen & Live Load Benchmarks](examples/16-schema-load-export/README.md) | `api`, `cli` | Offline workflow ingesting OpenAPI + CLI specs into `export-schema` (`zod`/`json-schema`/live `is<Name>()` TypeScript guards) and `export-load` (`k6`/`artillery`/live `node-bench` mock pass vs drift failure). |
| [Example 17 — AsyncAPI Webhooks & Docs/`llms.txt` Portal](examples/17-docs-asyncapi-export/README.md) | `api`, `cli` | Offline walkthrough ingesting AsyncAPI 2.6 webhooks + CLI probes, verifying live ephemeral webhook servers, and exporting Markdown, zero-CDN HTML portals, and `llms-txt`. |
| [Example 18 — Protobuf `.proto` & CI/CD Pipeline Export](examples/18-proto-ci-export/README.md) | `api`, `cli` | Offline workflow ingesting `.proto` services (`google.api.http` + ConnectRPC) + CLI probes, verifying live gRPC-JSON endpoints, and exporting `github-actions`, `gitlab-ci`, and TAB-indented `makefile` pipelines. |
| [Example — Live HTTP Recording Proxy (`record`)](examples/tech-record-proxy/README.md) | `api`, `web` | Offline workflow proxying live HTTP traffic with SSRF/loop guards and header/`--var` redaction into W3C HAR 1.2 (`.vibecode/recorded.har`), auto-ingesting `.vibecode/contract.json` + `.vibecode/SPEC.md` + vault holdouts, and verifying 100% parity. |
| [Example — Managed Server Lifecycle (`--serve`)](examples/tech-managed-serve/README.md) | `api`, `web` | Offline workflow booting an ephemeral server with `--serve`, `--wait-on`, `--serve-timeout`, and `.vibecode/config.json` across `ingest`, `verify`, `flake`, `record`, and `run`, then guaranteeing clean process-tree teardown. |
| [Example — v0.5.0 Test Runner & Android Parity](examples/tech-v05-test-android/README.md) | `test`, `android`, `cli` | Offline workflow demonstrating `--domain test`, `--no-default-probes`, `.vibecode/config.json` argv arrays, `setup --update`, and `--domain android` (`--device`) via CLI and stdio MCP. |
| [Example — Stdio MCP Protocol Differential (`--domain mcp`)](examples/tech-mcp-differential/README.md) | `mcp` | Offline workflow ingesting and comparing stdio JSON-RPC 2.0 MCP servers (NDJSON + `Content-Length`), catching stdout pollution, schema drift, and malformed-frame crashes while verifying parity with zero `.vibecode/` residue. |
| [Example — Cycle 6 End-to-End Dogfooding (`run --config`, `verify --affected`, `mcp`)](examples/tech-cycle6-dogfood/README.md) | `cli`, `api`, `mcp` | Offline workflow exercising `run --config` `string[]` argv arrays, `verify --affected --config` in git, `compare --domain mcp` self-dogfooding, `record -> mock -> verify -> lint -> diagnose -> export-mcp -> report`, and stdio MCP `structuredContent` stability. |
| [Example — Live Streaming & WebSocket Differential (`--domain stream`)](examples/tech-stream-differential/README.md) | `stream` | Offline workflow running ephemeral `compare --domain stream` & auto-detected `ws://` diffs (`--normalize crlf,ansi,timestamps,trim`), bounded streaming `record -> mock --strict-query -> verify --strict -> export-tests`, `discover` stream hints, and stdio MCP `vibecode_compare`. |
| [Example — Async Job Polling, Loopback Webhooks, HMAC & Contract Diff](examples/tech-async-webhook-poll/README.md) | `api`, `cli` | Offline workflow exercising zero-source `ingest --domain api --flow`, async `http_workflow` `poll`, `127.0.0.1:0` loopback `callback` Stripe HMAC, outbound `hmacSign` (`X-Hub-Signature-256`), `finallySteps`, `mock` poll-ready routes, live `export-tests`, `verify --fs-diff`, `diff --with`, and stdio MCP. |
| [Example — Cycle 9 Dogfood (`--wcag-level`, `outPath`, `stream`, `http_workflow`)](examples/tech-cycle9-dogfood/README.md) | `image`, `api`, `stream`, `cli` | Offline workflow exercising `--wcag-level aa\|aaa` + `--cache` isolation, `export-load`/`export-har` `outPath` (CLI + SDK), `diff --with`, `lint --strength`, `--domain stream` (`ws://` + SSE), `http_workflow` + stdio MCP, and self-dogfooding `vibecode-anything`. |

## Benchmarks

Run the self-contained differential mutation, anti-cheat, holdout, and replay-cache benchmark suite (`node benchmarks/run.ts`) across all **6 domains** (`cli`, `web`, `image`, `video`, `api`, `repo`) plus **Anti-Cheat**, **Vault Holdouts**, and **Sandbox** isolation:

| Domain / Category | Tasks / Mutants | Naive Baseline Caught | `vibecode-anything` Oracle Caught |
| :--- | :---: | :---: | :---: |
| `cli` | 15 | 0 / 15 (0.0%) | **15 / 15 (100.0%)** |
| `web` | 12 | 0 / 12 (0.0%) | **12 / 12 (100.0%)** |
| `image` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `video` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `api` | 58 | 0 / 58 (0.0%) | **58 / 58 (100.0%)** |
| `repo` | 5 | 0 / 5 (0.0%) | **5 / 5 (100.0%)** |
| `anticheat` (`STUB_CONSTANT_OUTPUT`, overfit, contract tamper/lint, injection) | 19 | 0 / 19 (0.0%) | **19 / 19 (100.0%)** |
| `holdout` (External `~/.vibecode-vault` edge/boundary checks) | 6 | 0 / 6 (0.0%) | **6 / 6 (100.0%)** |
| `sandbox` (`--fs-diff` silent mutations & env drift) | 3 | 0 / 3 (0.0%) | **3 / 3 (100.0%)** |
| **Total** | **128** | **0 / 128 (0.0%)** | **128 / 128 (100.0%)** |

Warm `--cache` replay verification on `01-cli-csv-tool` caches `13 / 17` visible invariants (`4` external vault holdouts always re-run live) for a verified **2.20x** local speedup (`14,729 ms -> 6,706 ms`, saving `8,023 ms` / `-54.5%` wall-clock latency).

```bash
node benchmarks/run.ts                          # print Markdown coverage & subtle-bug tables
node benchmarks/run.ts --json                   # emit machine-readable benchmark JSON
```

The A/B agent evaluation protocol and golden/results aggregator live in [`benchmarks/PROTOCOL.md`](benchmarks/PROTOCOL.md):

```bash
node benchmarks/runner.ts --list
node benchmarks/runner.ts --prepare             # ingest each task's reference into benchmarks/golden/
node benchmarks/runner.ts --results <dir>       # aggregate runs -> benchmarks/summary.json + Markdown table
```

## CLI Reference

| Command | Purpose | Flags & Options |
| :--- | :--- | :--- |
| `--version` / `-v` | Print the installed CLI version from `package.json` and exit `0` | `--version`, `-v` |
| `discover` | Inspect a workspace for frameworks, entrypoints, routes, API specs, ports, slices, and ready-to-run commands | `--dir <path>`, `--pretty` |
| `lock` | Snapshot working behavior into `.vibecode/contract.json`, `.vibecode/SPEC.md`, external holdouts, and `.vibecode/lock.json` (or check tamper/drift with `--check`) | `--check`, `--source`, `--domain` (incl. `test`, `android`, `mcp`, `stream`), `--target <cmd-or-url>`, `--name`, `--config <path>` (default `.vibecode/config.json`), `--force`, `--strict`, `--no-spec`, `--no-verify`, `--no-default-probes`, `--device <serial>`, `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--pretty`, `--probe` (repeatable), `--probes <file.json>`, `--route` (repeatable), `--crawl-depth <1-3>`, `--holdout-route <path>` (repeatable), `--endpoints <file.json>`, `--base-url <url>`, `--header <Key: Value>` (repeatable), `--storage-state <file>`, `--env <KEY=VAL>` (repeatable), `--fs-diff` |
| `init` | Create a starter v0.1-compatible `.vibecode/contract.json` | `--domain`, `--source`, `--name`, `--force` |
| `ingest` | Probe a reference and write `.vibecode/contract.json`, `.vibecode/SPEC.md`, and isolated holdouts | `--source` (optional for `--from-tests`, `--domain api --flow`, `--from-har`, or `--from-commands`), `--domain` (incl. `test`, `android`, `mcp`, `stream`), `--name`, `--config <path>` (default `.vibecode/config.json`), `--force`, `--no-spec`, `--no-default-probes`, `--device <serial>`, `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--probe` (repeatable), `--probes <file.json>`, `--route` (repeatable), `--crawl-depth <1-3>`, `--holdout-route <path>` (repeatable), `--flow <file.json>` (object or workflow array), `--endpoints <file.json>`, `--base-url <url>`, `--scene-threshold <n>`, `--max-frames <n>`, `--crop <w:h:x:y>`, `--env <KEY=VAL>` (repeatable), `--fs-diff`, `--header <Key: Value>` (repeatable), `--storage-state <file>`, `--from-commands <file>`, `--from-har <file>`, `--from-tests <path>` (static JS/TS/pytest import), `--pretty` (formatted summary for `--from-tests`; JSON default otherwise) |
| `verify` | Run the differential oracle and write `.vibecode/last-report.json`, `.vibecode/report.html` & `.vibecode/trends.ndjson` | `--target <cmd-or-url>` (optional when `--target-map` or `.vibecode/config.json` covers the domains), `--config <path>`, `--device <serial>`, `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--target-map <domain=target\|json>` (repeatable, e.g. `web=http://localhost:3000`), `--var <KEY=VAL>` (repeatable; also `VIBECODE_VAR_*`; fills `{{vars.NAME}}`, bypasses cache, redacted from all output and printed as `<REDACTED>` in `repro`), `--mode <exact\|structural\|functional\|reskin>`, `--wcag-level <aa\|aaa>`, `--concurrency <1-8>`, `--plugin <file.mjs>` (repeatable), `--affected` (verify only git-changed impacted invariants with fail-closed full fallback), `--fs-diff`, `--strict`, `--invariant <id>` (repeatable), `--slice <id>` (repeatable), `--reveal-holdouts`, `--no-report`, `--no-fixtures` (skip `contract.fixtures` setup/teardown/rollback), `--allow-fixture-commands` (CLI-only opt-in for shell-free fixture command hooks), `--cache`, `--pretty`, `--header <Key: Value>` (repeatable), `--storage-state <file>` |
| `run` | Autonomous fresh-context slice loop until parity passes or safe stop | `--target <cmd-or-url>` (optional when `--target-map` covers the domains), `--config <path>`, `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--target-map <domain=target\|json>` (repeatable), `--var <KEY=VAL>` (repeatable; also `VIBECODE_VAR_*`), `--mode <exact\|structural\|functional\|reskin>`, `--wcag-level <aa\|aaa>`, `--concurrency <1-8>`, `--plugin <file.mjs>` (repeatable), `--source <ref>`, `--domain <domain>`, `--agent <auto\|claude\|codex\|agy\|opencode\|mock:script>`, `--max-iterations <n>`, `--max-minutes <m>`, `--slice <id>` (repeatable), `--strict`, `--dry-run`, `--force`, `--no-report`, `--no-fixtures`, `--allow-fixture-commands`, `--cache`, `--pretty`, `--header <Key: Value>` (repeatable), `--storage-state <file>` |
| `report` | Generate self-contained HTML report, parity SVG badge, PR Markdown summary, SARIF 2.1.0, or JUnit XML | `--out <file>`, `--badge <file.svg>`, `--markdown <file.md>`, `--sarif <file.sarif>`, `--junit <file.xml>`, `--no-report` |
| `export-tests` | Export visible contract invariants into standalone zero-dep tests (`node-test`, `vitest`, `pytest`, `shell`, `playwright`) | `--format <node-test\|vitest\|pytest\|shell\|playwright>`, `--out <file>`, `--target <cmd-or-url>` |
| `export-openapi` | Compile visible HTTP invariants into an OpenAPI 3.0.3 YAML or JSON spec (secrets & holdouts stripped) | `--format <yaml\|json>`, `--out <file>`, `--name <title>`, `--base-url <url>` |
| `export-http` | Export visible HTTP invariants as `.http`, Copy-as-cURL, or Postman v2.1 collections (secrets & holdouts stripped) | `--format <http-file\|curl\|postman>`, `--out <file>`, `--name <title>`, `--base-url <url>` |
| `export-client` | Compile visible HTTP invariants into zero-dep typed TypeScript, Python, or Go API clients (secrets & holdouts excluded) | `--format <ts-fetch\|python\|go>`, `--out <file>`, `--name <title>`, `--base-url <url>`, `--pretty` |
| `export-har` | Export visible HTTP and web route invariants into a W3C HAR 1.2 archive (secrets & holdouts excluded) | `--out <file>`, `--name <title>`, `--base-url <url>`, `--pretty` |
| `export-graphql` | Compile visible GraphQL & REST HTTP invariants into GraphQL SDL or Introspection JSON (secrets & holdouts excluded) | `--format <sdl\|introspection>`, `--out <file>`, `--name <title>`, `--pretty` |
| `export-mcp` | Generate a standalone zero-dep runnable stdio JSON-RPC 2.0 MCP server from visible HTTP & CLI invariants | `--format <node-mjs\|ts>`, `--out <file>`, `--name <title>`, `--base-url <url>`, `--pretty` |
| `export-schema` | Compile visible HTTP & CLI schemas into Zod validators, Draft 2020-12 JSON Schema, or strict TypeScript guards | `--format <zod\|json-schema\|typescript>`, `--out <file>`, `--name <title>`, `--strict`, `--pretty` |
| `export-load` | Generate zero-secret load & soak benchmark suites for k6, Artillery YAML, or zero-dep Node runner | `--format <k6\|artillery\|node-bench>`, `--out <file>`, `--name <title>`, `--base-url <url>`, `--strict`, `--pretty` |
| `export-docs` | Generate Markdown reference, zero-CDN HTML interactive explorer, or `llms.txt` from visible invariants | `--format <markdown\|html\|llms-txt>`, `--out <file>`, `--name <title>`, `--base-url <url>`, `--strict`, `--pretty` |
| `export-ci` | Generate GitHub Actions, GitLab CI, or TAB-indented Makefile parity workflows (holdouts & secrets excluded) | `--format <github-actions\|gitlab-ci\|makefile>`, `--out <file>`, `--name <title>`, `--target <cmd-or-url>`, `--strict`, `--cache`, `--pretty` |
| `export-server` | Generate runnable zero-dep Node HTTP, Express TypeScript, or Python HTTP server scaffolds (holdouts & secrets excluded) | `--format <node-http\|express-ts\|python-http>`, `--out <file>`, `--name <title>`, `--port <n>`, `--strict`, `--pretty` |
| `mock` | Serve a deterministic contract mock server for visible `http`, `web_route`, `http_stream`, and `ws_protocol` invariants (holdouts & secrets excluded) | `--port <n>`, `--strict-query`, `--dry-run`, `--pretty` |
| `record` | Run a zero-dep SSRF/loop-guarded reverse-proxy recorder that captures live HTTP/SSE/NDJSON traffic into W3C HAR 1.2 and auto-ingests `.vibecode/contract.json` + `.vibecode/SPEC.md` + vault holdouts | `--upstream <url>`, `--config <path>`, `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--port <n>`, `--out <file.har>` (default `.vibecode/recorded.har`), `--max-requests <n>`, `--max-minutes <m>`, `--route <prefix>` (repeatable), `--redact-header <name>` (repeatable), `--var <KEY=VAL>` (repeatable), `--name <id>`, `--no-spec`, `--dry-run`, `--pretty`, `--strict` |
| `merge` | Compose another contract into `.vibecode/contract.json` and inspect structural drift | `--with <contract.json>`, `--out <file>`, `--prefix <p>`, `--on-conflict <prefix\|overwrite\|skip>`, `--dry-run`, `--no-spec`, `--pretty` |
| `watch` | Re-run verification when watched paths change | `--target <cmd-or-url>`, `--target-map <domain=target>` (repeatable), `--var <KEY=VAL>` (repeatable), `--mode <exact\|structural\|functional\|reskin>`, `--wcag-level <aa\|aaa>`, `--concurrency <1-8>`, `--plugin <file.mjs>` (repeatable), `--smart` (selectively re-verify only impacted invariants per edit and skip docs-only edits), `--slice <id>` (repeatable), `--watch-path <dir>` (repeatable), `--debounce <ms>`, `--strict`, `--invariant <id>` (repeatable), `--no-fixtures`, `--allow-fixture-commands`, `--cache`, `--pretty`, `--header <Key: Value>` (repeatable), `--storage-state <file>` |
| `status` | Show contract metadata, adapter availability, slice summary, last report summary & verification trends | `--trends` (include `.vibecode/trends.ndjson` sparklines, latency drift & flaky hotspots), `--pretty` |
| `diff` | Compare `.vibecode/last-report.json` against a baseline report (`--baseline`), diff two contracts (`--with`), or inspect one invariant result | `--invariant <id>`, `--id <id>`, `--baseline <report.json>`, `--with <contract.json>`, `--reveal-holdouts`, `--strict`, `--pretty` |
| `compare` | Run an instant zero-residue live A/B differential comparison between `--ref` and `--target` (persisting `.vibecode/` + vault holdouts only when `--save` is set) | `--ref <cmd-or-url>`, `--source <ref>` (alias), `--target <cmd-or-url>`, `--target-map <domain=target>` (repeatable), `--domain <domain>` (incl. `mcp`, `stream`, `test`, `android`), `--name <id>`, `--config <path>`, `--probe <args>` (repeatable), `--probes <file.json>`, `--no-default-probes`, `--env <KEY=VAL>` (repeatable), `--fs-diff`, `--device <serial>`, `--route <path>` (repeatable), `--crawl-depth <1-3>`, `--holdout-route <path>` (repeatable), `--flow <file.json>`, `--endpoints <file.json>`, `--base-url <url>`, `--header <Key: Value>` (repeatable), `--storage-state <file>`, `--var <KEY=VAL>` (repeatable), `--normalize <crlf,ansi,timestamps,paths,trim>` (repeatable), `--mode <exact\|structural\|functional\|reskin>`, `--wcag-level <aa\|aaa>`, `--concurrency <1-8>`, `--plugin <file.mjs>` (repeatable), `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--strict`, `--save`, `--force`, `--no-spec`, `--no-report`, `--reveal-holdouts`, `--pretty` |
| `diagnose` | Root-cause failure triage on `.vibecode/last-report.json` with 3×3 spatial pixel-diff heatmaps, bbox shift vectors, and a minimal repair brief | `--brief`, `--strict`, `--pretty` |
| `flake` | Run sequential multi-pass verification (bypassing cache) to detect flaky/nondeterministic invariants and suggest `expected.normalize` rules | `--target <cmd-or-url>`, `--config <path>`, `--serve <cmd>`, `--wait-on <url>`, `--serve-timeout <ms>`, `--target-map <domain=target>` (repeatable), `--var <KEY=VAL>` (repeatable), `--runs <2-10>`, `--invariant <id>` (repeatable), `--slice <id>` (repeatable), `--strict`, `--reveal-holdouts`, `--no-fixtures`, `--allow-fixture-commands`, `--pretty`, `--header <Key: Value>` (repeatable), `--storage-state <file>` |
| `lint` | Audit `.vibecode/contract.json` for leaked secrets, weak assertions, duplicate IDs/probes, slice issues, and oracle strength | `--strength` (run static oracle strength & stub-bypass mutation audit), `--strict`, `--pretty` |
| `doctor` | Report environment health: Node, optional adapters, optional CLIs, coding agents, MCP registration, and `SKILL.md` version drift | `--scope <project\|global>`, `--strict`, `--antigravity-dir <dir>`, `--pretty` |
| `mcp` | Start the newline-delimited JSON-RPC 2.0 stdio MCP server | (no required flags) |
| `setup` | Idempotently merge MCP config and install/update `SKILL.md` for coding agents | `--clients <auto\|all\|claude-code,cursor,antigravity,codex,opencode,windsurf,cline>`, `--scope <project\|global>`, `--update` (refresh all previously registered clients idempotently), `--local`, `--dry-run`, `--antigravity-dir <dir>` |
| `help` | Print CLI usage summary (also `--help` / `-h` after any subcommand) | `--help`, `-h` |

**Exit codes:** `0` = command succeeded, `lock --check` valid, `diagnose` clean, `flake` stable, or parity gate `pass` / `pass_with_warnings`; `1` = parity gate `fail`, `diagnose` issues found, `flake` flaky/nondeterministic/failing invariants detected, `lock` baseline failure / overwrite conflict / tamper detected, existing contract without `--force` on `init`, `doctor` check failure (or warning with `--strict`), or setup config error; `2` = missing/invalid `--ref` or target, `--normalize`, `--mode`, `--wcag-level`, `--concurrency`, `--plugin`, `--runs`, directory, lock, report, or contract, `--save` conflict without `--force`, missing required adapter (`incomplete` gate or all `flake` invariants skipped), missing `diff` invariant ID, or unknown command.

---

## FAQ

<details>
<summary><strong>Which coding agents work with vibecode-anything?</strong></summary>

Any agent that supports local stdio MCP servers, CLI execution, or agent skills. `vibecode-anything setup` automatically registers MCP configs and installs `SKILL.md` for **Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf, and Cline** (`--clients all` installs all 7; `--clients auto` includes the core 3 plus any detected client config); `vibecode-anything run` natively drives `claude`, `codex`, `agy`, `opencode`, and custom `mock:<script>` adapters.

</details>

<details>
<summary><strong>Do I need Playwright, sharp, or ffmpeg installed?</strong></summary>

No. Core CLI, API, repo, HTTP fallback web verification, pure-Node PNG encoding/decoding + SSIM/layout comparison, and frame-directory video verification work with zero external dependencies. Installing `Playwright`, `sharp`, or `ffmpeg`/`ffprobe` unlocks full interactive browser flows (`web_flow` / `web_network`), non-PNG formats (JPEG/WebP), and raw `.mp4`/`.mov` scene extraction. Run `vibecode-anything doctor` to check what is available.

</details>

<details>
<summary><strong>How does --strict differ from default verify mode?</strong></summary>

By default, hard invariants must pass 100% (`exit 1` if any fail) while soft perceptual/layout invariants warn (`exit 0`, `pass_with_warnings`). Passing `--strict` promotes soft mismatches into hard gate failures (`exit 1`).

</details>

<details>
<summary><strong>How do --slice, --cache, and watch speed up agent build loops?</strong></summary>

Contracts group invariants into dependency-ordered slices (`--slice <id>`). Adding `--cache` reuses SHA-256 verified deterministic results while skipping holdouts and live URLs (auto-invalidating on file/strict/env edits), and `watch` debounces filesystem edits to surface `newlyFixed` and `newlyBroken` transitions live.

</details>

<details>
<summary><strong>Does vibecode-anything upload my code or targets anywhere?</strong></summary>

No. All ingestion, sandboxing, differential verification, image diffing, HTML proof generation, and MCP serving run 100% locally. See [SECURITY.md](SECURITY.md) for the full threat model and secret-redaction guarantees.

</details>

## Roadmap

- [x] **v0.1.0-alpha:** Core `.vibecode/contract.json` schema, CLI skeleton, `cli` differential oracle, `SKILL.md`
- [x] **v0.2.0:** Multi-modal ingest/oracle support (`web`, `api`, `repo`, `image`, `video`), `rea` / `CLI-Anything` adapters, stdio MCP server, idempotent `setup`, and the A/B benchmark harness
- [x] **v0.3.0:** 100% strict TypeScript codebase (`src/`, `test/`, `benchmarks/`, `examples/`), incremental slice tracking, `watch` mode, and `doctor` diagnostics
- [x] **v0.4.0:** Deterministic `.vibecode/SPEC.md`, external holdout vault + anti-cheat gate, closed-loop Goldfish `run` orchestrator, SHA-256 `--cache`, and self-contained `.vibecode/report.html` visual proof
- [x] **v0.5.0:** Native `--version`/`-v`, `--no-default-probes` & `--domain test` runner, `setup --update` + `doctor` `SKILL.md` drift hints, native `--domain android` ADB UI & visual parity adapter, and `.vibecode/config.json` argv-array support for Windows PowerShell reliability

## Documentation & Community

- [Contributing Guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Security Policy](SECURITY.md)
- [Examples Index](examples/README.md)
- [Live Interactive Showcase](https://nguyenthanhthe.github.io/vibecode-anything/) & [Live Visual Proof Demo](https://nguyenthanhthe.github.io/vibecode-anything/demo/)
- [GitHub Action Guide](docs/github-action.md)
- [TypeScript SDK Guide](docs/sdk.md)
- [System Architecture](docs/architecture.md)
- [Benchmark Protocol](benchmarks/PROTOCOL.md)
- [Agent Skill](skills/vibecode-anything/SKILL.md)
- [Roadmap Queue](docs/roadmap-queue.md) & [Evolution Log](docs/evolution-log.md)

## License

[MIT](LICENSE)
