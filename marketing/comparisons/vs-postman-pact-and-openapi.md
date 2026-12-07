# Comparison: `vibecode-anything` vs. Postman/Newman, Pact & OpenAPI Validators

Reproduce multi-spec OpenAPI ingestion, SSE/WebSocket stream verification, and multi-domain `--target-map` parity locally against `origin/master` (`v0.5.0`, `0 runtime dependencies`):

```bash
node examples/05-openapi-yaml-rebuild/run.ts
node examples/stateful-stream-ws/run.ts
vibecode-anything verify --target-map api="http://127.0.0.1:4010" --target-map cli="node ./cli.mjs" --strict
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`, including `api: 58` injected mutants), `vibecode-anything` catches **`128 / 128` (`100.0%`)** subtle behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![vibecode-anything v0.5.0 Config, Holdout Vault & 12-Exporter CI Gate](../../assets/ci-vault-export-gate.svg)

---

## 1. Side-by-Side Architecture & Capability Matrix (`v0.5.0`)

| Dimension | Postman / Newman | Pact (Consumer-Driven) | OpenAPI Schema Validators | `vibecode-anything` (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- | :--- | :--- |
| **Runtime & install footprint** | Heavy Node CLI + collection JSON ecosystem | Language SDKs + Pact Broker service | AJV / Prism / Spectral dependency trees | **`0 runtime dependencies`** (pure Node.js `>=20`, `31` CLI subcommands, `10` stdio MCP tools) |
| **Accepted specs & live references** | Postman Collection v2.1 + env JSON | Consumer test DSL `.json` pact files | OpenAPI 3.x / Swagger YAML & JSON | OpenAPI, AsyncAPI, Protobuf, OpenRPC, GraphQL, Postman, Bruno, Insomnia, cURL, `.http`, HAR 1.2 + live CLI/Web/Image/Video/Test/Android |
| **Cross-domain verification** | HTTP requests + JS test scripts only | HTTP / async message pacts | HTTP request/response shapes only | Single contract routed via **`--target-map`** across `cli`, `api`, `web`, `repo`, `image`, `video`, `test`, `android` |
| **Streaming & WebSockets** | Limited request/response test model | Async message payloads (no WS frame FSM) | AsyncAPI/OpenAPI static docs only | **`http_stream`** (SSE / NDJSON `orderedEvents` + `terminalEvent`) & pure-Node RFC 6455 **`ws_protocol`** (`PING`/`PONG`, `closeCode`) |
| **UI states & performance budgets** | None natively | None | None | **`web_ui_states`** (`disabled`, `empty_state`, `error_state`, `keyboard_tab`) & **`perf_budget`** (`maxP50Ms`/`maxP95Ms`/`maxBytes`, bypasses `--cache`) |
| **Out-of-repo agent holdouts** | Collections live inside repo | Contracts live inside repo / broker | Spec files live inside repo | **`~/.vibecode-vault/` holdouts** + `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, and SHA-256 `CONTRACT_TAMPERED` |
| **Zero-dep exporters & mocks** | Collection runner only | Stub server via Pact CLI | Prism mock server | Built-in **`mock`** server + `12` zero-dep exporters (`export-http`, `export-client`, `export-load`, `export-tests`, `export-openapi`, `export-ci`, etc.) |

---

## 2. Where Each Tool Wins in Practice

### Postman / Newman vs. `vibecode-anything`
- **Postman / Newman** fits teams maintaining shared manual request collections with GUI team workspaces and Newman CI scripts.
- **`vibecode-anything`** ingests Postman collections (`ingest --source collection.json`) or live HAR traces, upgrades them into SHA-256-locked `.vibecode/contract.json` + `.vibecode/SPEC.md` + external `~/.vibecode-vault/` holdouts, and exports `.http` (`export-http`), typed SDK clients (`export-client`), and k6/Artillery/autocannon load scripts (`export-load`) with zero dependencies.

### Pact vs. `vibecode-anything`
- **Pact** coordinates independent microservice teams asynchronously through a central Pact Broker (`can-i-deploy`) without spinning up provider and consumer together.
- **`vibecode-anything`** targets single-repo or multi-service rebuilds where a live reference, spec, or captured trace already exists—especially when an AI coding agent iterates autonomously and needs `http_workflow` `finallySteps` cleanup, SSE/WebSocket checks, and out-of-repo holdouts.

### OpenAPI Validators (Prism / Spectral) vs. `vibecode-anything`
- **OpenAPI linters & schema proxies** catch malformed JSON types or missing fields on the HTTP layer, yet pass builds that drop query filters (`?status=available`), return `200` on missing `/pets/999`, or break downstream CLI/Web behavior.
- **`examples/05-openapi-yaml-rebuild/run.ts`** demonstrates an AI-generated server returning HTTP `200 OK` on every route while failing differential parity (`count` string vs integer, leaked `sold` pet on `?status=available`, `200` instead of `404`).

---

## 3. When vibecode-anything Does Not Fit (Prerequisites)

Do not replace Pact, Postman, or OpenAPI linters with `vibecode-anything` when:
1. **Multi-team async Pact Broker governance is required:** If `20+` autonomous service teams deploy independently using a central Pact Broker matrix (`can-i-deploy`) rather than testing against a shared reference or staging target, keep Pact as your cross-team broker.
2. **You need a shared GUI API scratchpad for exploratory debugging:** Postman/Insomnia GUIs are built for ad-hoc manual request crafting; `vibecode-anything` is a deterministic CLI/MCP verification gate and exporter.
3. **Zero baseline or spec exists yet:** During greenfield product spikes where endpoints and schemas are still being invented, write a minimal OpenAPI spec or prototype first before locking a differential contract.
4. **Runtime prerequisites are absent:** `vibecode-anything` requires Node.js `>=20.0.0`, plus local server/CLI targets reachable via `--target` or `--target-map`.

See also: [Full-Stack `--target-map`, Streams, WCAG & Impact Guide](../guides/fullstack-target-map-and-streams.md) · [vs. Single-Domain Tools](vs-single-domain-tools.md) · [CI Parity Gates & Exporters Playbook](../guides/ci-parity-and-exporters-playbook.md)
