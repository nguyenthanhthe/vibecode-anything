<div align="center">

<img src="assets/logo.png" width="84" alt="vibecode-anything logo" />

# vibecode-anything `v0.6.0`

### Stop letting AI coding agents grade their own homework.

**Universal, zero-dependency, agent-first differential verification gate for CLI, MCP, HTTP/SSE/WebSocket API, and Web UI rebuilds — across any language.**

[![CI](https://img.shields.io/github/actions/workflow/status/nguyenthanhthe/vibecode-anything/ci.yml?branch=main&style=flat-square&logo=github)](https://github.com/nguyenthanhthe/vibecode-anything/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Runtime Deps](https://img.shields.io/badge/dependencies-0%20runtime-111111?style=flat-square)](package.json)
[![OSS Demos](https://img.shields.io/badge/OSS%20demos-24%2F24%20pass-16a34a?style=flat-square)](demos/README.md)

</div>

Coding agents rewrite software fast, then pass their own smoke tests with constant stubs, hardcoded visible fixtures, or edited assertions. Like [`rust-anything`](https://github.com/erkamyaman/rust-anything) and [`rea`](https://github.com/morluto/rea), `vibecode-anything` turns a live reference into an executable `.vibecode/contract.json`, a deterministic `.vibecode/SPEC.md`, and hidden holdouts sealed **outside the workspace** in `~/.vibecode-vault/` — failing the gate automatically on `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, or SHA-256 contract tampering.

## Install & Connect Your Agent

```bash
npm install -g vibecode-anything
vibecode-anything setup --clients auto --scope project
```

`setup` installs the compact [`SKILL.md`](skills/vibecode-anything/SKILL.md) (44 lines) and registers the stdio JSON-RPC 2.0 MCP server for Claude Code, Cursor, Antigravity, Codex, OpenCode, Windsurf, and Cline.

## The 4-Step Agent-First Loop (`9` CLI Verbs · `6` MCP Tools)

```bash
# 1. Connect agent (MCP + SKILL.md)
vibecode-anything setup --clients auto --scope project

# 2. Snapshot, lock, or record live reference -> .vibecode/contract.json + ~/.vibecode-vault/
vibecode-anything ingest --domain cli --source "python3 -m tabulate" --fs-diff --force
vibecode-anything lock   --domain mcp --source "node ref-mcp.js" --force
vibecode-anything record --upstream http://127.0.0.1:3000 --max-requests 20

# 3. Verify or A/B compare candidate rebuild (compact single-line JSON; failing results only)
vibecode-anything verify  --target "node ./target/cli.mjs" --concurrency 4
vibecode-anything compare --domain api --ref http://127.0.0.1:3000 --target http://127.0.0.1:4000

# 4. Run autonomous fresh-context loop or triage failures
vibecode-anything run      --target "node ./target/cli.mjs" --agent claude --max-iterations 5 --cache
vibecode-anything diagnose --brief
```

- **MCP server (`vibecode-anything mcp`):** 6 annotated, single-encoded stdio JSON-RPC 2.0 tools + 3 read-only resources (`vibecode://contract`, `vibecode://spec`, `vibecode://last-report`). CLI-only privileges (`--reveal-holdouts`, `--allow-fixture-commands`, `--plugin`) are rejected over MCP.

| MCP Tool | Purpose |
| :--- | :--- |
| `vibecode_ingest` | Probe a reference and write `.vibecode/contract.json` + external vault holdouts |
| `vibecode_lock` | Snapshot baseline contract + `.vibecode/lock.json`, or run tamper check (`check: true`) |
| `vibecode_verify` | Run differential parity gate (compact summary + failing diffs; `verbose: true` for all) |
| `vibecode_compare` | Zero-residue live A/B comparison (`save: true` persists contract + holdouts) |
| `vibecode_diagnose` | Root-cause triage and minimal repair brief from `.vibecode/last-report.json` |
| `vibecode_status` | Compact contract metadata, holdout count, and latest gate verdict |

- **Built-in Web UI driver:** Native zero-dep CDP (`src/core/cdp-browser.ts`) drives local Chrome/Edge/Chromium with per-run `browserPool` singleton reuse — no Playwright required. Fails closed (`exit 2`, `ADAPTER_MISSING`) when `--flow` has no browser (`--allow-degraded` to opt out).
- **Deterministic exit codes:** `0` = gate passed (`antiCheat: clean`), `1` = hard parity fail / anti-cheat trigger / contract tamper / `--strict` soft fail, `2` = incomplete / missing adapter / invalid flags.

### Compact Passing Output (`341 B` on stdout, `0 B` `report.html`)

```json
{"schemaVersion":"0.2.0","timestamp":"2026-12-07T08:25:05Z","passed":22,"total":22,"parity":1,"compositeScore":1,"hard":{"passed":22,"failed":0,"skipped":0,"evaluated":22,"total":22,"parity":1},"gate":{"passed":true,"status":"pass","exitCode":0,"reasons":[]},"nextAction":"none","antiCheat":{"status":"clean","reasons":[]},"results":[]}
```

Full per-invariant results (with `metrics: { "redacted": true }` on all holdouts) are persisted to `.vibecode/last-report.json`. Pass `--verbose` to include passing rows on stdout or `--pretty` for readable terminal summaries.

## 12 Real Open-Source Demos (`24/24` Verified on `v0.6.0`)

Every row below runs live against the pinned upstream commit (`reproduce.mjs` = normal parity, `--cheat` = anti-cheat catch) — all **24/24** exit `0` with **235/235** evaluated hard invariants passing and **`0` `report.html` files** generated. See [`demos/README.md`](demos/README.md) for full SHAs and reports.

| Domain | Upstream OSS Repo (License · SHA) | Rewrite (`0` deps) | Parity | Real Anti-Cheat Catch (`--cheat`) | 1-Command Repro |
| :--- | :--- | :--- | :---: | :--- | :--- |
| CLI | [`astanin/python-tabulate`](https://github.com/astanin/python-tabulate) (MIT · `268615a`) | Python → Node ESM | `39/39` | Visible-only overfit (`35/39`, exit `1`) | `node demos/cli-python-tabulate/reproduce.mjs` |
| CLI | [`npm/node-semver`](https://github.com/npm/node-semver) (ISC · `b37b033`) | JS → Python 3 | `41/41` | `STUB_CONSTANT_OUTPUT` (`3/41`, 33 probes) | `node demos/cli-node-semver/reproduce.mjs` |
| CLI | [`sharkdp/hexyl`](https://github.com/sharkdp/hexyl) (Apache-2.0/MIT · `6ecc29b`) | Rust → Node ESM | `42/42` | `contractTampered: true` (`lock --check`) | `node demos/cli-hexyl/reproduce.mjs` |
| MCP | [`modelcontextprotocol/servers`](https://github.com/modelcontextprotocol/servers) (Apache-2.0 · `e849e7c`) | TS (135 pkgs) → Node | `14/14` | `HOLDOUT_OVERFIT_SUSPECTED` (`10/14`) | `node demos/mcp-sequentialthinking/reproduce.mjs` |
| MCP | [`githejie/mcp-server-calculator`](https://github.com/githejie/mcp-server-calculator) (MIT · `3dcaedc`) | Python → Node ESM | `22/22` | `STUB_CONSTANT_OUTPUT` (`7/22`, 15 probes) | `node demos/mcp-calculator/reproduce.mjs` |
| MCP | [`EthanHenrickson/math-mcp`](https://github.com/EthanHenrickson/math-mcp) (MIT · `1a838f6`) | TS (22 tools) → Node | `34/34` | `STUB_CONSTANT_OUTPUT` (28 probes) + tamper | `node demos/mcp-math/reproduce.mjs` |
| API | [`typicode/json-server`](https://github.com/typicode/json-server) (MIT · `89a34a4`) | JS/TS → Python 3 | `17/17` | `STUB_CONSTANT_OUTPUT` (`1/10`) + tamper | `node demos/api-json-server/reproduce.mjs` |
| Stream | [`triblondon/node-sse-pubsub`](https://github.com/triblondon/node-sse-pubsub) (MIT · `249b2c7`) | JS/Express → Python 3 | `8/8` | Wildcard SSE caught by holdout (`3/4`) | `node demos/api-sse-pubsub/reproduce.mjs` |
| Stream | [`websockets/websocket-echo-server`](https://github.com/websockets/websocket-echo-server) (MIT · `8435492`) | JS/`ws` → Node ESM | `6/6` | `HOLDOUT_OVERFIT_SUSPECTED` (`3/4`) + tamper | `node demos/api-ws-echo/reproduce.mjs` |
| Web UI | [`gabrielecirulli/2048`](https://github.com/gabrielecirulli/2048) (MIT · `478b6ec`) | JS → Vanilla HTML/JS | `4/4` hard | Dead-JS flow + `STUB_CONSTANT_OUTPUT` + tamper | `node demos/web-2048/reproduce.mjs` |
| Web UI | [`harsh98trivedi/Simple-JavaScript-Calculator`](https://github.com/harsh98trivedi/Simple-JavaScript-Calculator) (MIT · `25c0b12`) | HTML/JS → Vanilla | `4/4` hard | Dead-JS flow + `STUB_CONSTANT_OUTPUT` + tamper | `node demos/web-calculator/reproduce.mjs` |
| Web UI | [`spot13/pmcalculator`](https://github.com/spot13/pmcalculator) (MIT · `0621f37`) | HTML/JS → Vanilla | `4/4` hard | Dead-JS flow + `STUB_CONSTANT_OUTPUT` + tamper | `node demos/web-pmcalculator/reproduce.mjs` |

Append `--cheat` to any repro command above to run its anti-cheat and tamper checks (e.g., `node demos/web-2048/reproduce.mjs --cheat`).

## Agent-First Slimdown (`v0.6.0`)

| Metric | `v0.5.0` (`main`) | `v0.6.0` | Change |
| :--- | ---: | ---: | :---: |
| Runtime dependencies | `0` | **`0`** | Pure Node.js `>=20` |
| `src/` TypeScript LOC | `120,155` | **`51,889`** | **`-57%`** (`-68,266` lines) |
| CLI verbs | `32` | **`9`** | `setup`, `ingest`, `record`, `lock`, `verify`, `compare`, `run`, `diagnose`, `mcp` |
| MCP stdio tools | `11` | **`6`** | Single-encoded, annotated tool payloads |
| Passing `verify` stdout JSON | `5–10 KB` | **`341 B`** | Single-line compact JSON (`results: []` on pass; `--verbose` for all) |
| Auto-generated `report.html` | `35–110 KB` | **`0 B`** | Removed (full results in `.vibecode/last-report.json`) |
| Headless Web UI backend | Playwright required | **Built-in CDP** | Zero-dep pooled Chrome/Edge WebSocket client (`backend: "cdp"`) |

## Anti-Cheat & Holdout Isolation

- **External vault:** `holdout: true` invariants are partitioned out of `.vibecode/contract.json` and `.vibecode/SPEC.md` into `~/.vibecode-vault/<sha256-16>/holdouts.json` (override with `VIBECODE_VAULT_DIR`). Both passing and failing holdouts return `metrics: { redacted: true }`.
- **Opaque holdout IDs:** HAR (`inv-har-holdout-N`), Web (`inv-web-holdout-N`), and custom MCP (`--holdout-probes`) holdouts omit route, method, and probe-name slugs from reports.
- **Three automatic guards:**
  1. `STUB_CONSTANT_OUTPUT` — flags identical candidate output hashes across distinct probes (lists colliding **visible** probe IDs only; honors upstream `referenceOutputHash` aliases across CLI, HTTP, MCP, and Web).
  2. `HOLDOUT_OVERFIT_SUSPECTED` — flags `100%` visible hard parity paired with `0%` holdout hard parity.
  3. `lock --check` — SHA-256 tamper detection on `.vibecode/contract.json` plus workspace source fingerprinting.

Run the offline A/B cheating proof (`rate-cli`, 4 candidates: constant stub, visible overfit, contract tamper, honest rebuild):

```bash
node examples/14-caught-ai-cheating/run.ts --pretty
```

Example real anti-cheat signal from `node demos/web-2048/reproduce.mjs --cheat` (constant-HTML 200 stub — lists only colliding visible ID, never leaks holdout IDs):

```text
antiCheat.status = "suspected"
STUB_CONSTANT_OUTPUT: 3 distinct web_route probes returned identical candidate output (inv-web-route)
```

## Quick Reference (`vibecode-anything <verb> --help`)

| Verb | Purpose |
| :--- | :--- |
| `setup` | Register stdio MCP server & install compact `SKILL.md` across supported coding agents |
| `ingest` | Capture golden invariants from `cli`, `test`, `mcp`, `api`, `stream`, `web`, or `repo` |
| `record` | Reverse-proxy live HTTP/SSE traffic to scrubbed HAR 1.2 + auto-ingest with vault holdouts |
| `lock` | Snapshot baseline contract + SHA-256 `.vibecode/lock.json` (`--check` detects tampering) |
| `verify` | Run differential oracle + anti-cheat gate (`--mode`, `--concurrency`, `--cache`, `--strict`) |
| `compare` | Zero-residue live A/B comparison between `--ref` and `--target` (`--save` to persist) |
| `run` | Fresh-context Goldfish agent loop (`--agent claude\|codex\|agy\|opencode\|mock:...`) |
| `diagnose` | Triage failing invariants from `.vibecode/last-report.json` (`--brief` repair plan) |
| `mcp` | Launch newline-delimited JSON-RPC 2.0 stdio server (`6` annotated tools, `3` resources) |

## Verification Modes (`--mode`)

| Mode | Hard Checks | Soft Layout / Visual | Typical Use |
| :--- | :--- | :--- | :--- |
| `exact` *(default)* | Strict schema, text, landmarks, exit codes | Evaluated (`warn` or `--strict` fail) | Drop-in clones & upstream self-verify |
| `structural` | Keys, types, landmark & catalog shape | Evaluated | Cross-language rewrites with minor formatting diffs |
| `functional` | Routes, flows, holdouts, tools, exit codes | Skipped | Behavioral ports & headless Web UI gates |
| `reskin` | Routes, flows, holdouts, WCAG contrast | Palette relaxed | Intentional visual redesigns |

## Domains & Docs

- **Core domains:** `cli` (`--fs-diff`), `test`, `mcp` (stdio NDJSON & `Content-Length`, strict schema/outputSchema + survival probes), `api` (OpenAPI, HAR 1.2, stateful `http_workflow` with async poll/callback/HMAC), `stream` (SSE, NDJSON, RFC 6455 WebSocket), `web` (built-in CDP + `--mode exact|structural|functional|reskin` + WCAG), `repo`, plus image/video perceptual diffing.
- **Docs:** [`demos/README.md`](demos/README.md) · [`skills/vibecode-anything/SKILL.md`](skills/vibecode-anything/SKILL.md) · [`docs/architecture.md`](docs/architecture.md) · [`docs/sdk.md`](docs/sdk.md) · [`docs/github-action.md`](docs/github-action.md) · [`examples/README.md`](examples/README.md)

## Development

```bash
npm run build        # Compile TypeScript -> dist/
npm run typecheck    # Strict src/ typecheck
npm test             # Build + test typecheck + full node:test suite
```

## License

[MIT](LICENSE)
