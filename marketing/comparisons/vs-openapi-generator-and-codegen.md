# Comparison: `vibecode-anything` vs. OpenAPI Generator, Orval, Quicktype & Hand-Rolled Stubs

Reproduce multi-spec ingestion (`OpenAPI`, `AsyncAPI`, `.proto`, `GraphQL`, `HAR 1.2`), zero-dependency stack codegen (`export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-server`, `export-load`, `export-docs`, `export-ci`), and `128 / 128` behavioral mutant detection directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/13-client-codegen-har-replay/run.ts
node examples/15-graphql-mcp-export/run.ts
node examples/16-schema-load-export/run.ts
node examples/17-docs-asyncapi-export/run.ts
node examples/18-proto-ci-export/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![Contract-to-Stack Codegen, Schemas, Servers, Load & Docs](../../assets/codegen-stack-pipeline.svg)

---

## 1. Side-by-Side Comparison (`origin/master` `v0.5.0`)

| Engineering Axis | OpenAPI Generator & Swagger Codegen | Orval & Quicktype | Hand-Rolled k6 / Server Stubs | `vibecode-anything` (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- | :--- | :--- |
| **Runtime & dependency tree** | JVM / Java 11+ CLI + Docker wrapper or NPM JAR launcher | Node CLI + OpenAPI parser / schema AST dependencies | Custom JS/Python scripts + manual test fixtures | **`0 runtime dependencies`** (`Node.js >= 20`, `31` CLI subcommands, `10` stdio MCP tools, `12` exporters) |
| **Accepted input specs & traces** | OpenAPI 2.0 / 3.x YAML & JSON only | OpenAPI 3.x (Orval); JSON / JSON Schema / TS (Quicktype) | Manually maintained routes and payload constants | **11 API formats** (`OpenAPI`, `AsyncAPI`, `.proto`, `OpenRPC`, `GraphQL`, `Postman`, `Insomnia`, `Bruno`, `cURL`, `.http`, `HAR 1.2`) + `CLI` / `Web` / `--from-tests` |
| **Typed clients & runtime guards** | 40+ language client/server templates (Mustache/Handlebars) | TypeScript + Zod / TanStack Query / MSW hooks (Orval); multi-lang JSON types (Quicktype) | Hand-written `fetch` wrappers + manual `typeof` checks | **`export-client`** (`ts-fetch`, `python`, `go` with `ApiClientError`) + **`export-schema`** (`zod`, `json-schema`, `typescript` `--strict` rejecting own `__proto__`) |
| **Servers, HAR, GraphQL & MCP** | Server stubs only (no HAR, GraphQL, or MCP server export) | MSW mocks (Orval); none for Quicktype | Hand-coded Express/FastAPI mocks and curl scripts | **`export-server`** (`node-http`, `express-ts`, `python-http`), **`export-har`** (W3C HAR `1.2` roundtrip), **`export-graphql`** (`sdl`, `introspection`), **`export-mcp`** (`node-mjs`, `ts` JSON-RPC 2.0) |
| **Load suites, docs & `llms.txt`** | Generates Markdown/HTML docs for OpenAPI only; no load suites | None | Hand-written `k6` scripts & Markdown tables that drift from code | **`export-load`** (`k6`, `artillery`, `node-bench` `20/20` vs `8/8` drift fail) + **`export-docs`** (`markdown`, `html` zero-CDN XSS-escaped, `llms-txt` `--strict`) + **`export-ci`** |
| **Holdout & secret safety** | Emits verbatim spec examples including tokens if present | Emits client/mock code directly from workspace spec | Hardcoded test tokens frequently leak into mock scripts | **`~/.vibecode-vault/` holdouts excluded** across all `12` exporters + automatic secret stripping (`0` leaks verified in `examples/15..18`) |
| **Differential parity oracle** | None (code generation only) | None (MSW mocks + types only) | Ad-hoc status checks (`0 / 128` mutants caught) | **`128 / 128` (`100.0%`)** behavioral mutant detection (`verify --strict` + `startContractMockServer()`) |

---

## 2. Where Classic Codegen Tools Stop Short

1. **Single-Spec Silos vs. Unified Multi-Domain Contracts:** OpenAPI Generator and Orval only read OpenAPI/Swagger specs. When a service combines REST (`OpenAPI`), webhooks (`AsyncAPI`), RPC (`.proto` `google.api.http` + ConnectRPC), GraphQL, and a companion CLI (`examples/15..18`), `vibecode-anything ingest` + `merge --with` compiles all of them into one `.vibecode/contract.json` before emitting clients, schemas, MCP tools, servers, docs, and CI pipelines.
2. **Generated Code Without Behavioral Drift Detection:** Standard generators emit types or stubs, then stop. `vibecode-anything` pairs `export-schema --strict` (`is<Name>()` guards rejecting extra keys and own `__proto__` pollution in `examples/16`) and `export-load --format node-bench` (`20/20` pass vs `8/8` fail on drifted server) with `verify --strict` (`128 / 128` mutants caught).
3. **Zero-CDN, XSS-Escaped, Holdout-Safe Distribution:** `export-docs --format html` escapes `<script>` and `<img>` payloads with zero external CDN URLs (`examples/17`), `export-docs --format llms-txt --strict` emits agent-readable endpoint + CLI maps, `export-mcp` omits `shell: true` (`examples/15`), and none of the `12` exporters ever expose `~/.vibecode-vault/` holdouts or captured auth headers.
4. **Zero JVM / Plugin Bloat:** OpenAPI Generator requires a JVM runtime (`java -jar`) or container image; Orval pulls an OpenAPI/TS AST tree. `vibecode-anything` runs on plain `Node.js >= 20` with `0 runtime dependencies`.

---

## When vibecode-anything Does Not Fit (Prerequisites)

Do not replace OpenAPI Generator, Swagger Codegen, Orval, or Quicktype with `vibecode-anything` when:

1. **You need 40+ exotic target languages or JVM/mobile client SDKs:** `export-client` supports `ts-fetch`, `python`, and `go`, and `export-server` supports `node-http`, `express-ts`, and `python-http`. If you need idiomatic Rust, Kotlin, Swift, Java, C#, Ruby, or Dart OpenAPI clients, OpenAPI Generator or Swagger Codegen has broader language template coverage.
2. **You want framework-coupled React Query / TanStack Query / SWR hooks:** Orval specializes in generating frontend data-fetching hooks tied to Axios, TanStack Query, or Angular `HttpClient`. `vibecode-anything` focuses on framework-agnostic `fetch` clients, runtime validators, standalone servers, MCP servers, load suites, and differential verification.
3. **You only need one-off JSON-to-struct conversion from sample payloads:** If you have a raw JSON blob and want a Go/Rust/C# struct with zero contract verification or test suites, Quicktype is purpose-built for quick type generation.
4. **Runtime & optional adapter prerequisites:** `vibecode-anything` requires **`Node.js >= 20`** (`Node.js >= 20.0.0`) with **`0 runtime dependencies`** in `package.json`. Optional external adapters apply only when verifying those surfaces: `playwright` (full headless browser DOM/viewport rendering), `ffmpeg` (video frame extraction), `sharp` (native image decoding beyond the pure-Node PNG codec), and `adb` (`--domain android` device verification).

See also: [Contract-to-Stack Codegen & Load Guide](../guides/contract-to-stack-codegen-and-load.md) · [Contract-to-Stack Codegen Launch Kit](../launches/contract-to-stack-codegen-kit.md) · [vs. WireMock, Stoplight Prism & Mockoon](vs-wiremock-and-prism.md) · [Marketing & Distribution Index](../README.md).
