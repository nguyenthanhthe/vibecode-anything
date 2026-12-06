# Comparison: `vibecode-anything` vs. WireMock, Stoplight Prism & Mockoon

Reproduce multi-format OpenAPI ingestion, holdout-safe deterministic `mock` serving, and `128 / 128` differential oracle verification locally on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/12-mock-server-http-export/run.ts
node examples/05-openapi-yaml-rebuild/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`, including `api: 58` injected mutants), `vibecode-anything` catches **`128 / 128` (`100.0%`)** behavioral regressions vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![API ingestors, deterministic mock, and lint --strength diagram](../../assets/api-mock-and-lint-strength.svg)

---

## 1. Side-by-Side Architecture & Capability Matrix (`v0.5.0`)

| Dimension | WireMock | Stoplight Prism | Mockoon | `vibecode-anything` (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- | :--- | :--- |
| **Runtime & install footprint** | JVM / Docker container or standalone JAR | Node CLI + OpenAPI/JSON-Schema dependency tree | Electron desktop GUI + CLI package | **`0 runtime dependencies`** (Node.js `>= 20`, `31` CLI subcommands, `10` stdio MCP tools) |
| **Accepted spec & trace inputs** | WireMock JSON mappings + HTTP recorder | OpenAPI 2.0 / 3.x YAML & JSON only | Mockoon env JSON + OpenAPI import | **11 API formats** (`ingest`: OpenAPI, AsyncAPI, Protobuf, OpenRPC, GraphQL, Postman, Insomnia, Bruno, cURL, `.http`, HAR 1.2) + live CLI/Web/Image/Video/Test/Android |
| **Mock holdout & secret safety** | Manual stub mappings | Dynamic examples from public spec | Manual route rules in env JSON | **`mock` excludes `~/.vibecode-vault/` holdouts** (`excludedHoldoutCount`), never emits `hiddenText`, and scrubs auth/vault strings |
| **Differential parity & anti-cheat** | None (mock server only) | Request/response schema validation proxy | None (mock server only) | **`128 / 128` oracle** (`verify --strict`) + `STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`, SHA-256 `CONTRACT_TAMPERED` |
| **Static strength auditor** | None | Spectral (separate linter) | None | **`lint --strength --strict`**: `12` lint rules + `0..100` A–F mutant score + redacted `hardeningBrief` |
| **Downstream test & client export** | WireMock JSON mappings | None | OpenAPI export | **`12` zero-dep exporters** (`export-tests`, `export-http`, `export-client`, `export-load`, `export-graphql`, `export-mcp`, `export-ci`, etc.) |

---

## 2. Where Each Tool Wins in Practice

### Stoplight Prism vs. `vibecode-anything`
- **Prism** acts as a fast OpenAPI validation proxy and dynamic example responder when your entire team already maintains an OpenAPI 3.x file and only needs HTTP schema compliance.
- **`vibecode-anything`** ingests OpenAPI (`examples/05-openapi-yaml-rebuild/run.ts`, `examples/12-mock-server-http-export/run.ts`) alongside AsyncAPI, Protobuf, OpenRPC, GraphQL, Postman, Insomnia, Bruno, cURL, `.http`, and HAR 1.2, detects query-filter leaks and `200`-instead-of-`404` bugs that pass OpenAPI schema checks, scores contract weaknesses via `lint --strength`, and serves a holdout-stripped local `mock` server (`--port 0 --dry-run --pretty` on CLI; `startContractMockServer(contract, { host, port, strictQuery })` in SDK).

### WireMock & Mockoon vs. `vibecode-anything`
- **WireMock** and **Mockoon** specialize in long-lived, stateful HTTP test doubles with fault injection, fixed/random latency distributions, and GUI/JSON mapping libraries for integration environments where no reference server or differential contract exists.
- **`vibecode-anything`** replaces manual mock maintenance when rebuilding or verifying real systems: one `ingest` generates the visible contract, out-of-repo `~/.vibecode-vault/` holdouts, a deterministic `127.0.0.1` `mock` server, and `12` zero-dep exporters (`export-http`, `export-client`, `export-load`, `export-server`).

---

## 3. When vibecode-anything Does Not Fit (Prerequisites)

Do not replace WireMock, Stoplight Prism, or Mockoon with `vibecode-anything` when:
1. **You need stateful chaos/fault-injection test doubles without a reference contract:** WireMock's scenario FSMs, chunked-dribble delays, and network-fault simulation are built for chaos testing third-party dependencies rather than differential rebuild parity.
2. **You want a desktop GUI mock studio for manual exploration:** Mockoon's desktop UI is tailored to manual visual route authoring; `vibecode-anything` is a deterministic CLI/MCP verification gate, mock compiler, and exporter.
3. **You only need a stateless OpenAPI validation proxy:** If you already have an OpenAPI spec and only want request/response schema validation without cross-domain parity, holdout vaults, or `lint --strength`, Prism is lighter to adopt as a standalone proxy.
4. **Runtime & optional adapter prerequisites:** `vibecode-anything` requires **`Node.js >= 20.0.0`** (`doctor` fails if Node `< 20`). Optional adapters (`playwright`, `ffmpeg`/`ffprobe`, `sharp`, `rea`, `cli-anything`) degrade gracefully via built-in Node fallbacks (HTTP fetch, PNG keyframe directories, pure-Node PNG codec), but full headless browser rendering or video decoding still requires installing those external tools.

See also: [API Ingestors, Mock Sandbox & Lint Strength Guide](../guides/api-ingestors-mock-and-lint.md) · [vs. Postman/Newman, Pact & OpenAPI](vs-postman-pact-and-openapi.md) · [CI Parity Gates & Exporters Playbook](../guides/ci-parity-and-exporters-playbook.md) · [Marketing & Distribution Index](../README.md).
