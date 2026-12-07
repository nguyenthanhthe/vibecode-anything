# Guide: Full-Stack `--target-map`, Secret-Safe `--var`, Streams, WCAG & Impact (`v0.5.0`)

Verify a multi-service application (CLI + REST/SSE/WebSocket API + Web UI + Repo assets) from one differential contract with zero runtime dependencies (`origin/master` `v0.5.0`):

```bash
node examples/multidomain-vars-uistates/run.ts
node examples/stateful-stream-ws/run.ts
vibecode-anything verify --target-map cli="node ./cli.mjs" --target-map api="http://127.0.0.1:4001" --target-map web="http://127.0.0.1:4002" --var ADMIN_PASS=demo-secret --concurrency 4 --strict
```

Every target, stream frame, performance budget, and visual viewport stays pinned to `.vibecode/contract.json` and `~/.vibecode-vault/` without leaking runtime secrets into terminal logs, `last-report.json`, or `.vibecode/report.html`.

![vibecode-anything v0.5.0 Multi-Domain Target-Map, Streams & Impact](../../assets/multidomain-target-map.svg)

---

## 1. Multi-Domain `--target-map` & Secret-Safe `--var` (`src/core/target-map.ts`)

Pass repeatable `--target-map <domain=target>` flags (or a JSON object string) to `verify`, `run`, `watch`, or `flake` across any of the `8` core target domains (`cli`, `web`, `api`, `repo`, `image`, `video`, `test`, `android`). When `--target-map` is present, `--target` becomes optional; `resolveTargetForInvariant()` checks domain overrides first and falls back to `--target`:

```bash
# Route each domain to its live runtime process or URL
vibecode-anything verify \
  --target-map cli="node ./dist/cli.js" \
  --target-map api="http://127.0.0.1:4001" \
  --target-map web="http://127.0.0.1:4002" \
  --var ADMIN_PASS=demo-secret \
  --concurrency 4 --strict --pretty
```

### Runtime Variables (`--var` & `VIBECODE_VAR_*`)

- **Inputs:** Pass repeatable `--var KEY=VALUE` flags or `VIBECODE_VAR_<NAME>` environment variables (note: there is no `--var-file` CLI flag on `origin/master` `v0.5.0`).
- **Bounds:** Up to `64` variables (`MAX_RUNTIME_VARS`), `16,384` chars per value (`MAX_RUNTIME_VAR_VALUE_CHARS`), variable names matching `/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/`.
- **In-memory substitution & cache bypass:** `{{vars.NAME}}` placeholders are expanded at runtime without writing secrets to `.vibecode/contract.json`, and setting runtime variables automatically bypasses `--cache`.
- **4-variant scrubbing (`redactRuntimeVars()`):** Strips **raw, URL-encoded, form-encoded (`+`), and JSON-escaped (`\`)** representations of secret values (length `>= 4`) into `[REDACTED_VAR]` and `--var KEY=<REDACTED>` across stdout, stderr, `.vibecode/last-report.json`, `.vibecode/report.html`, `diagnose`, and `repro` commands.

### Web UI State Checks (`web_ui_states`, `src/oracles/ui-states.ts`)

- **Zero-Playwright static checks:** `disabled`, `empty_state`, `error_state` (static HTML), and `keyboard_tab` run directly in Node.js (`MAX_CHECKS = 100`, `MAX_TAB_STEPS = 50`).
- **Playwright interactive checks:** `hover`, `focus`, `storage`, and triggered `error_state` use headless Chromium when Playwright is installed.
- Verified in `examples/multidomain-vars-uistates/run.ts`: `4/4` pass (`uiChecks=4/4 backend=static`), wrong `--var ADMIN_PASS` exits `1` with `repro="--var ADMIN_PASS=<REDACTED>"` and `leaks=0`, and a `tabindex="-1"` trap + missing `role="alert"` fails with `STATE_ORDER_BROKEN`.

---

## 2. Stateful Workflows, SSE/NDJSON Streams & WebSocket Protocol

| Invariant Type | Module | Key Contract Fields & Bounds |
| :--- | :--- | :--- |
| `http_workflow` | `src/oracles/http-workflow.ts` | Multi-step HTTP sequence with `finallySteps` cleanup that always runs even when intermediate steps fail |
| `http_stream` | `src/oracles/stream.ts` | `format: "sse" \| "ndjson" \| "auto"`, `orderedEvents`, `terminalEvent`, `forbidMalformedEvents`, per-event JSON Schema / subset / JSONPath (`10_000 ms` timeout, `4 MiB` max bytes, `1000` max events) |
| `ws_protocol` | `src/oracles/stream.ts` | Pure-Node RFC 6455 WebSocket client (`send`, `expect`, `close`, automatic `PING`/`PONG`, `closeCode` checks, `2 MiB` max bytes, `64 KiB` handshake limit, `4096` max fragments) |

Run `node examples/stateful-stream-ws/run.ts` to inspect broken stream/WebSocket triage (`SCHEMA_DRIFT`, `STATE_ORDER_BROKEN`, `STREAM_TRUNCATED`, `finallyCleanup=1/1`, `serverItemsLeft=0`) vs `verify --strict --pretty` passing (`hard=4/4`, `parity=100.0%`, `wsPongs=1`, `wsClose=1000`).

---

## 3. Performance Budgets (`perf_budget`) & Trend History (`status --trends`)

Declare latency and payload ceilings directly inside `.vibecode/contract.json` using `type: "perf_budget"` invariants (note: there are no `--perf-budget` or `--trend` CLI flags on `origin/master` `v0.5.0`):

- **Supported thresholds (`src/oracles/perf-budget.ts`):** `maxP50Ms`, `maxP95Ms`, `maxP99Ms`, `maxMeanMs`, `maxDurationMs`, `maxBytes`, `minBytes`, and `maxErrorRate` (`DEFAULT_PERF_RUNS = 5`, `MAX_PERF_RUNS = 30`, `DEFAULT_PERF_WARMUP = 1`, `MAX_PERF_WARMUP = 5`, `MAX_PERF_BODY_BYTES = 10 MiB`).
- **Live measurement guarantee:** `perf_budget` invariants always bypass `--cache` (`perfBudgetCached=false`), while sibling functional invariants in the same contract still benefit from cached replays.
- **Trend analytics (`src/diagnostics/trends.ts`):** Every `verify` and `run` appends to `.vibecode/trends.ndjson`. Query the ASCII sparkline and hotspot invariant list anytime with:

```bash
vibecode-anything status --trends --pretty
```

Verified in `examples/perf-budget-and-trends/run.ts`: catches `160ms` N+1 latency regressions and `20,076B > 4,096B` payload bloat (`PERFORMANCE_REGRESSION`), then renders `runs=6` sparkline and `topHotspot` without leaking holdouts.

---

## 4. Semantic Modes (`--mode`), WCAG 2.1 Reskin & Responsive Viewports

Pass `--mode <exact|structural|functional|reskin>` on `verify`, `run`, and `watch`:

- **`--mode reskin` (`src/core/visual-semantic.ts`):** Skips strict palette similarity lock, keeps `minLayoutIoU` (`0.75`) and typography band checks, and runs the pure-Node WCAG 2.1 contrast audit (`4.5:1` normal / `3.0:1` large text for AA default; `7.0:1` normal / `4.5:1` large text for AAA).
- **`--mode structural` / `--mode functional`:** `structural` verifies dimensions and layout IoU without color locks; `functional` skips visual image invariants so behavioral CLI/API/web gates run independently.
- **Responsive layout checks (`src/core/responsive.ts`):** `DEFAULT_RESPONSIVE_VIEWPORTS` checks `mobile` (`390x844`), `tablet` (`768x1024`), and `desktop` (`1440x900`) for `HORIZONTAL_OVERFLOW`, `ELEMENT_OVERFLOW`, `ELEMENT_OVERLAP`, `CLIPPED_OR_COLLAPSED`, `INTERACTIVE_TARGET_TOO_SMALL` (`< 24px`), and `MISSING_VIEWPORT_META`.

```bash
vibecode-anything verify --target ./cand-dark.png --mode reskin --strict --pretty
```

---

## 5. Transitive Impact (`--affected`), Smart Watch (`watch --smart`), Strength Audit & Plugins

| Feature | Command | Behavior (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- |
| Transitive impact | `vibecode-anything verify --affected --target-map api="http://127.0.0.1:4030" --target-map cli="node ./cli.mjs"` | Walks reverse-import graph (`MAX_IMPACT_GRAPH_FILES = 1500`); skips docs-only diffs (`docsOnly=true`), fails closed (`fallbackToFull=true`) on `global_config`, `shared_hub`, `contract_changed`, or `unmapped_code_change` |
| Smart watch | `vibecode-anything watch --target "node ./cli.mjs" --watch-path ./src --debounce 250 --smart` | Re-runs affected invariants on file saves and prints `newlyFixed` / `newlyBroken` transitions |
| Strength audit | `vibecode-anything lint --strength --strict --pretty` | Grades contract resistance (`A..F`) against weak assertions and trivial stubs before CI runs |
| Bounded parallelism | `vibecode-anything verify --target "node ./cli.mjs" --concurrency 4 --strict` | Runs `1..8` workers while preserving deterministic invariant result ordering (`src/core/scheduler.ts`) |
| Built-in & custom plugins | `vibecode-anything verify --target "node ./cli.mjs" --plugin ./plugins/check.mjs --strict` | CLI-only (blocked over MCP; path traversal exits `2`); built-ins (`src/plugins/builtins.ts`): `builtin-svg-a11y` (`plugin_svg_a11y`), `builtin-state-file` (`plugin_state_file`), `builtin-ndjson-summary` (`ndjson-summary`) |

Reproduce both workflows offline with `node examples/impact-smart-watch-strength/run.ts` and `node examples/plugins-parallel-gauntlet/run.ts`.

See also: [Autonomous Goldfish Loop Guide](goldfish-autonomous-run-loop.md) · [CI Parity Gates & Exporters Playbook](ci-parity-and-exporters-playbook.md) · [vs. Postman, Pact & OpenAPI](../comparisons/vs-postman-pact-and-openapi.md)
