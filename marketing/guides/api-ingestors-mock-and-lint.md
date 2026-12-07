# Guide: Multi-Format API Ingestors, Deterministic `mock`, `lint --strength` & `doctor` (`v0.5.0`)

Reproduce OpenAPI/web contract merging, holdout-safe local `mock` serving, static mutation strength auditing, and environment checks directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/12-mock-server-http-export/run.ts
vibecode-anything mock --port 0 --dry-run --pretty
vibecode-anything lint --strength --strict --pretty
```

![API ingestors, deterministic mock, and lint --strength diagram](../../assets/api-mock-and-lint-strength.svg)

---

## 1. Multi-Format API Ingestion (`ingest` — 11 Formats, Zero Dependencies)

`vibecode-anything` uses `vibecode-anything ingest` (there is no separate `import` subcommand) to compile API specs, collections, and traffic logs into `.vibecode/contract.json`, `.vibecode/SPEC.md`, and out-of-repo `~/.vibecode-vault/` holdouts. `detectDomain()` auto-detects formats from files/contents, or you can pass `--domain <type>` / `--from-har`:

| Ingestion Format | Auto-Detected or Explicit CLI Invocation | Offline Walkthrough (`origin/master`) |
| :--- | :--- | :--- |
| **OpenAPI 3.x / Swagger (YAML/JSON)** | `vibecode-anything ingest --source ./openapi.yaml --force` | `node examples/12-mock-server-http-export/run.ts` |
| **AsyncAPI 2.x/3.x** | `vibecode-anything ingest --domain asyncapi --source ./asyncapi.yaml --force` | `node examples/17-docs-asyncapi-export/run.ts` |
| **Protobuf (`.proto`)** | `vibecode-anything ingest --domain proto --source ./orders.proto --force` | `node examples/18-proto-ci-export/run.ts` |
| **OpenRPC** | `vibecode-anything ingest --domain openrpc --source ./openrpc.json --force` | `src/ingestors/openrpc.ts` |
| **GraphQL SDL / Introspection** | `vibecode-anything ingest --domain graphql --source ./schema.graphql --force` | `node examples/15-graphql-mcp-export/run.ts` |
| **Postman Collection v2.1** | `vibecode-anything ingest --domain postman --source ./collection.json --force` | `node examples/12-mock-server-http-export/run.ts` |
| **Insomnia v4 Export** | `vibecode-anything ingest --domain insomnia --source ./insomnia.json --force` | `src/ingestors/api-collections.ts` |
| **Bruno Collection (`.bru` / dir)** | `vibecode-anything ingest --domain bruno --source ./bruno-collection --force` | `src/ingestors/api-collections.ts` |
| **cURL Commands** | `vibecode-anything ingest --domain curl --source ./requests.sh --force` | `node examples/12-mock-server-http-export/run.ts` |
| **`.http` / `.rest` Files** | `vibecode-anything ingest --domain http-file --source ./api.http --force` | `node examples/12-mock-server-http-export/run.ts` |
| **W3C HAR 1.2 Archive** | `vibecode-anything ingest --from-har ./traffic.har --force` | `node examples/13-client-codegen-har-replay/run.ts` |

Combine API and frontend/CLI contracts into one differential suite with `vibecode-anything merge --with ./web-routes.contract.json` (or run `examples/15-graphql-mcp-export/run.ts`, `examples/16-schema-load-export/run.ts`, `examples/17-docs-asyncapi-export/run.ts`, and `examples/18-proto-ci-export/run.ts`).

---

## 2. Holdout-Safe Deterministic `mock` Sandbox (CLI vs. SDK)

`vibecode-anything mock` compiles `.vibecode/contract.json` into a deterministic local HTTP server without touching `~/.vibecode-vault/`:

```bash
# Inspect compiled routes, excludedHoldoutCount, and skippedIds without binding a socket
vibecode-anything mock --port 0 --dry-run --pretty

# Start the deterministic loopback mock server on an ephemeral port
vibecode-anything mock --port 0 --pretty
```

- **CLI Flags vs. SDK Options:** On the CLI, `cmdMock` accepts `--port <0-65535>`, `--dry-run`, and `--pretty`, and binds strictly to loopback `127.0.0.1`. Custom `host`, `port`, and `strictQuery` matching are **SDK-only** options on `startContractMockServer(contract, { host, port, strictQuery })` and `createContractMockServer(contract, options)`.
- **Security & Holdout Guarantees:** Excludes all holdout invariants (`excludedHoldoutCount`), skips non-HTTP invariants (`skippedIds`), synthesizes `http` JSON and `web_route` HTML responses (`hiddenText` is never emitted), returns structured `404 { "error": "not_found", method, path }` for unknown routes, and scrubs sensitive headers, query params, URL credentials, `.vibecode-vault` paths, Bearer/Basic/Digest tokens, and sensitive JSON keys.

---

## 3. Static Auditor & Mutation Scorer (`lint --strength`)

`vibecode-anything lint` validates `.vibecode/contract.json` before verification runs and exports:

```bash
# Run all 12 static lint rules + 0..100 mutation strength audit in strict CI mode
vibecode-anything lint --strength --strict --pretty
```

- **12 Base Lint Codes (`lintContract`):**
  - **6 Errors (`exit 1` always):** `SCHEMA_INVALID`, `SECRET_EXPOSED`, `DUPLICATE_ID`, `FIXTURE_INVALID`, `SLICE_UNKNOWN_INVARIANT`, `SLICE_CYCLE`.
  - **6 Warnings (`exit 0` default, `exit 1` under `--strict`):** `INLINE_HOLDOUT`, `DUPLICATE_PROBE`, `WEAK_INVARIANT`, `NO_HARD_INVARIANTS`, `FIXTURE_NO_TEARDOWN`, `SLICE_ORPHAN_INVARIANT`.
- **Mutation Strength Audit (`--strength` / `auditContractStrength`):**
  - Pure static `0..100` score and letter grade (`A >= 90`, `B >= 75`, `C >= 60`, `D >= 45`, `F < 45`; `--strict` default `minScore = 60`, `MAX_CONTRACT_PENALTY = 60`).
  - Flags contract-level weaknesses (`EMPTY_CONTRACT` `-100`, `NO_HARD_GATE` `-30`, `ZERO_HOLDOUTS` `-10`, `SINGLE_PROBE_SURFACE` `-10`, `CLI_NO_ERROR_PATH` `-5`, `FIXTURE_UNBALANCED_LIFECYCLE` `-5`) and per-invariant bypasses (`HTTP_STATUS_ONLY` `-45`, `HTTP_NO_SCHEMA` `-15`, `HTTP_NO_CONTENT_TYPE` `-10`, `CLI_EXIT_ONLY` `-45`, `CLI_WEAK_MATCH` `-20`, `CLI_UNCHECKED_SIDE_EFFECT` `-10`, `WORKFLOW_SINGLE_STEP` `-20`, `WORKFLOW_NO_CLEANUP` `-25`, `WORKFLOW_WEAK_STEPS`, `STREAM_NO_ASSERTIONS`, `WEB_STATUS_ONLY`, `WEB_NO_RESPONSIVE`, `UI_STATES_EMPTY`, `UI_STATES_NO_A11Y_FOCUS`, `PERF_NO_BUDGET`, `PERF_SINGLE_RUN`).
  - Emits a redacted `hardeningBrief` (`<= 2000` chars) with concrete mutant bypass scenarios; when `--strength` is passed, `combinedExitCode = (report.ok && strength.ok) ? 0 : 1`.

---

## 4. Environment & Client Auditor (`doctor`) + Exporters

```bash
# Audit Node >= 20, optional domain adapters, 7 MCP clients, and 4 agent CLIs
vibecode-anything doctor --scope project --pretty
```

- **`7` Checks (`doctor`):** `node` (`>= 20.0.0`, required), `playwright` (optional; HTTP fetch fallback), `ffmpeg`/`ffprobe` (optional; PNG keyframe directory fallback), `sharp` (optional; pure-Node PNG codec fallback), `rea` (optional), `cli-anything` (optional), and `mcp` (inspects `7` clients — `claude-code`, `cursor`, `antigravity`, `codex`, `opencode`, `windsurf`, `cline` — for MCP registration and `SKILL.md` semver drift), plus probes `4` agent CLIs (`claude`, `codex`, `agy`, `opencode`). Exits `0` when `node` passes (warnings degrade gracefully unless `--strict` is set).
- **Verified `v0.5.0` Footprint (`origin/master`):** `31` CLI subcommands, `10` stdio MCP tools, `8` core domains (`cli`, `web`, `image`, `video`, `api`, `repo`, `test`, `android`), `12` zero-dep exporters, `128 / 128` mutants caught vs `0 / 128` naive baseline (`node benchmarks/run.ts`), and `0 runtime dependencies`.

See also: [vs. WireMock & Stoplight Prism](../comparisons/vs-wiremock-and-prism.md) · [CI Parity Gates & Exporters Playbook](ci-parity-and-exporters-playbook.md) · [Engineering Blog & v0.5.0 Release Digest](../launches/engineering-blog-release-digest.md) · [Marketing & Distribution Index](../README.md).
