# Guide: Contract-to-Stack Codegen, Runtime Validators, Servers, Load & `llms.txt` (`v0.5.0`)

Reproduce multi-spec ingestion (`OpenAPI`, `AsyncAPI`, `.proto`, `GraphQL`, `HAR 1.2`) and all `9` contract-to-stack exporters (`export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-server`, `export-load`, `export-docs`, `export-ci`) directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/13-client-codegen-har-replay/run.ts
node examples/15-graphql-mcp-export/run.ts
node examples/16-schema-load-export/run.ts
node examples/17-docs-asyncapi-export/run.ts
node examples/18-proto-ci-export/run.ts
node benchmarks/run.ts
```

![Contract-to-Stack Codegen, Schemas, Servers, Load & Docs](../../assets/codegen-stack-pipeline.svg)

---

## 1. Multi-Spec & Trace Ingestion (`openapi`, `asyncapi`, `proto`, `graphql`)

`vibecode-anything ingest` compiles machine-readable API specs and captured traces into `.vibecode/contract.json`, `.vibecode/SPEC.md`, and external `~/.vibecode-vault/` holdouts while stripping secrets (`Authorization`, `X-API-Key`, webhook secrets):

```bash
# Auto-detected specs (.yaml, .proto, .graphql) and explicit --domain overrides
vibecode-anything ingest --source ./openapi.yaml --name task-ledger --force
vibecode-anything ingest --domain asyncapi --source ./asyncapi.yaml --name billing-hooks --force
vibecode-anything ingest --domain proto --source ./orders.proto --name orders-rpc --force
vibecode-anything ingest --domain graphql --source ./schema.graphql --name release-hub --force

# Combine API routes with CLI or web_route invariants into one contract
vibecode-anything merge --with ./cli.contract.json --name unified-stack
```

- **Auto-Detection (`detectDomain`):** Routes `.proto` (`ingestProto` with `google.api.http` + ConnectRPC routes), `.graphql`/`.gql` (`ingestGraphql`), `.yaml`/`.yml` (head 64 KiB check for OpenAPI, AsyncAPI, OpenRPC, Insomnia), and `.json` specs automatically to `"api"`.
- **CLI Flag Guardrail:** Spec and URL `ingest --source` emits JSON and does not take `--pretty` (`--pretty` on `ingest` applies only to `--from-tests`).

```ts
import {
  ingest,
  ingestGraphql,
  ingestProto,
  readContract,
} from "vibecode-anything";

const fromOpenApi = await ingest({
  source: "./openapi.yaml",
  cwd: process.cwd(),
  forceManifest: true,
});
const fromProto = await ingestProto({
  source: "./orders.proto",
  cwd: process.cwd(),
});
const fromGraphql = await ingestGraphql({
  source: "./schema.graphql",
  includeMutating: true,
  offline: true,
  cwd: process.cwd(),
});
const contract = readContract(process.cwd());
console.log(fromOpenApi.invariants.length, fromProto.invariants.length, fromGraphql.invariants.length, contract.invariants.length);
```

---

## 2. Typed Clients, HAR 1.2 Roundtrip, GraphQL & Stdio MCP

Generate typed API clients, lossless W3C HAR `1.2` replay archives, GraphQL schemas, and standalone JSON-RPC 2.0 MCP servers without leaking `~/.vibecode-vault/` holdouts or secrets:

### 2.1 `export-client` (`ts-fetch`, `python`, `go`) & `export-har`

```bash
# Typed client SDKs (default: ts-fetch; accepted: --format, --out, --name, --base-url, --pretty)
vibecode-anything export-client --format ts-fetch --out ./clients/task-ledger.ts --name "Task Ledger API" --base-url http://127.0.0.1:4010 --pretty
vibecode-anything export-client --format python --out ./clients/task_ledger.py --name "Task Ledger API" --base-url http://127.0.0.1:4010 --pretty
vibecode-anything export-client --format go --out ./clients/task_ledger.go --name "Task Ledger API" --base-url http://127.0.0.1:4010 --pretty

# W3C HAR 1.2 archive (export-har takes NO --format flag)
vibecode-anything export-har --out ./task-ledger.har --name "Task Ledger Archive" --base-url http://127.0.0.1:4010 --pretty
vibecode-anything ingest --from-har ./task-ledger.har --name task-ledger-har-roundtrip --base-url http://127.0.0.1:4010 --force
```

- **Verified Repro (`examples/13-client-codegen-har-replay/run.ts`):** From a `5`-invariant contract (`4` HTTP + `1` `web_route`), `export-client` emits `exportedCount=4` typed methods (`skippedCount=1` for `web_route`) that execute live on Node `>= 20` (`200`/`201` typed responses, `ApiClientError` on `404`), while `export-har` emits `5/5` W3C HAR `1.2` entries (`skippedCount=0`) that roundtrip through `ingest` and pass `verifyContract` at `5/5` (`100%` hard parity, `>= 1` vault holdout, `antiCheat="clean"`).

### 2.2 `export-graphql` (`sdl`, `introspection`) & `export-mcp` (`node-mjs`, `ts`)

```bash
# GraphQL SDL & Introspection JSON (accepted: --format, --out, --name, --pretty)
vibecode-anything export-graphql --format sdl --out ./release-hub.graphql --name "Release Hub GraphQL" --pretty
vibecode-anything export-graphql --format introspection --out ./release-hub.introspection.json --name "Release Hub GraphQL" --pretty

# Standalone zero-dep stdio MCP server (accepted: --format, --out, --name, --base-url, --pretty)
vibecode-anything export-mcp --format node-mjs --out ./release-hub-mcp.mjs --name "Release Hub MCP" --base-url http://127.0.0.1:4020 --pretty
vibecode-anything export-mcp --format ts --out ./release-hub-mcp.ts --name "Release Hub MCP" --base-url http://127.0.0.1:4020 --pretty
```

- **Verified Repro (`examples/15-graphql-mcp-export/run.ts`):** From `13` visible invariants (`4` HTTP + `9` CLI, `3` CLI holdouts kept in vault), `export-graphql` emits `3` queries, `1` mutation, and `8` types that roundtrip `4/4` through `ingestGraphql`. `export-mcp` emits `13` tools (`4` HTTP + `9` CLI) with zero `shell: true` calls and zero secret/holdout leaks, passing live stdio JSON-RPC 2.0 `initialize`, `tools/list`, and `tools/call` (`GET 200`, `POST 201`, CLI exit `0`).

```ts
import {
  exportHarArchive,
  readContract,
  verifyContract,
  writeClientCode,
  writeGraphqlSchema,
  writeHarArchive,
  writeMcpServer,
} from "vibecode-anything";

const contract = readContract(process.cwd());
const baseUrl = "http://127.0.0.1:4010";

const tsClient = writeClientCode(contract, "./clients/task-ledger.ts", {
  format: "ts-fetch",
  title: "Task Ledger API",
  baseUrl,
});
const harPreview = exportHarArchive(contract, { title: "Task Ledger Archive", baseUrl, pretty: true });
writeHarArchive(contract, "./task-ledger.har", { title: "Task Ledger Archive", baseUrl, pretty: true });
const gql = writeGraphqlSchema(contract, "./release-hub.graphql", { format: "sdl", title: "Release Hub GraphQL" });
const mcp = writeMcpServer(contract, "./release-hub-mcp.mjs", {
  format: "node-mjs",
  title: "Release Hub MCP",
  baseUrl,
});
const report = await verifyContract(contract, { target: baseUrl, cwd: process.cwd() });
console.log(tsClient.exportedCount, harPreview.exportedCount, gql.queryFields.length, mcp.toolNames.length, report.hard.parity);
```

---

## 3. Runtime Validators, Server Scaffolds & Load Suites

Turn contracts into strict runtime validators, runnable local server scaffolds, and drift-aware load suites:

```bash
# Runtime schemas & TypeScript guards (default: zod; accepted: --format, --out, --name, --strict, --pretty)
vibecode-anything export-schema --format zod --out ./schemas/order-pulse.zod.ts --name "Order Pulse Schemas" --strict --pretty
vibecode-anything export-schema --format json-schema --out ./schemas/order-pulse.schema.json --name "Order Pulse Schemas" --strict --pretty
vibecode-anything export-schema --format typescript --out ./schemas/order-pulse.guards.ts --name "Order Pulse Schemas" --strict --pretty

# Runnable standalone server scaffolds (default: node-http; accepted: --format, --out, --name, --port, --strict, --pretty)
vibecode-anything export-server --format node-http --out ./server/order-pulse.mjs --name "Order Pulse Server" --port 4010 --strict --pretty
vibecode-anything export-server --format express-ts --out ./server/order-pulse.ts --name "Order Pulse Server" --port 4010 --strict --pretty
vibecode-anything export-server --format python-http --out ./server/order_pulse.py --name "Order Pulse Server" --port 4010 --strict --pretty

# Load & behavioral drift suites (default: k6; accepted: --format, --out, --name, --base-url, --strict, --pretty)
vibecode-anything export-load --format k6 --out ./load/order-pulse.k6.js --name "Order Pulse Load" --base-url http://127.0.0.1:4010 --strict --pretty
vibecode-anything export-load --format artillery --out ./load/order-pulse.artillery.yml --name "Order Pulse Load" --base-url http://127.0.0.1:4010 --pretty
vibecode-anything export-load --format node-bench --out ./load/order-pulse.bench.mjs --name "Order Pulse Load" --base-url http://127.0.0.1:4010 --pretty
```

- **Verified Repro (`examples/16-schema-load-export/run.ts`):** From `13` visible invariants (`4` HTTP + `9` CLI, `5` holdouts in vault), `export-schema --strict` emits `8` schemas; `validateJsonSchema()` passes `4` valid payloads and rejects `4` drifted/extra-key payloads, while emitted `is<Name>()` TypeScript guards pass `4` valid payloads and reject drifted, extra-key, and own `__proto__` payloads. `export-load` emits `4` scenarios; `node-bench` passes `20/20` (exit `0`) against `startContractMockServer()` and fails `8/8` (exit `1`) against a subtly drifted server.

```ts
import {
  readContract,
  writeContractSchemas,
  writeLoadSuite,
  writeServerScaffold,
} from "vibecode-anything";

const contract = readContract(process.cwd());

const schemas = writeContractSchemas(contract, "./schemas/order-pulse.guards.ts", {
  format: "typescript",
  title: "Order Pulse Schemas",
  strict: true,
});
const server = writeServerScaffold(contract, "./server/order-pulse.mjs", {
  format: "node-http",
  title: "Order Pulse Server",
  port: 4010,
  strict: true,
});
const load = writeLoadSuite(contract, "./load/order-pulse.bench.mjs", {
  format: "node-bench",
  title: "Order Pulse Load",
  baseUrl: "http://127.0.0.1:4010",
  strict: true,
  vus: 2,
  iterations: 5,
});
console.log(schemas.schemaCount, server.routeCount, load.scenarioCount);
```

---

## 4. Zero-CDN Docs, `llms.txt` & Multi-Target CI Pipelines

Publish holdout-free documentation portals, agent-ready `llms.txt` summaries, and multi-slice CI configs:

```bash
# Docs & llms.txt (default: markdown; accepted: --format, --out, --name, --base-url, --strict, --pretty)
vibecode-anything export-docs --format markdown --out ./docs-out/billing-hooks.md --name "Billing Hooks Portal" --base-url https://hooks.prod.billing.example/v1 --pretty
vibecode-anything export-docs --format html --out ./docs-out/billing-hooks.html --name "Billing Hooks Portal" --base-url https://hooks.prod.billing.example/v1 --pretty
vibecode-anything export-docs --format llms-txt --out ./docs-out/llms.txt --name "Billing Hooks Portal" --base-url https://hooks.prod.billing.example/v1 --strict --pretty

# CI Pipelines (default: github-actions; accepted: --format, --out, --name, --target, --strict, --cache, --pretty)
vibecode-anything export-ci --format github-actions --out .github/workflows/vibecode-parity.yml --name "Orders Parity CI" --target https://orders.prod.example.com --strict --cache --pretty
vibecode-anything export-ci --format gitlab-ci --out .gitlab-ci.yml --name "Orders Parity CI" --target https://orders.prod.example.com --strict --cache --pretty
vibecode-anything export-ci --format makefile --out ./Makefile.vibecode --name "Orders Parity CI" --target https://orders.prod.example.com --strict --cache --pretty
```

- **Verified Repro (`examples/17-docs-asyncapi-export/run.ts` & `examples/18-proto-ci-export/run.ts`):**
  - `AsyncAPI` + CLI (`12` visible: `3` HTTP + `9` CLI, `4` holdouts in vault): live webhook `verify` passes `3/3` (`100%`) on an honest receiver and fails `3/3` (exit `1`) on a drifted receiver; `export-docs` emits `documentedCount=12` with zero CDN/external URLs, full HTML XSS `<script>`/`<img>` escaping, and `0` leaked secrets or holdouts.
  - `.proto` + CLI (`12` visible: `3` HTTP [`2` `google.api.http` + `1` ConnectRPC] + `9` CLI, `4` holdouts in vault): live gRPC-JSON `verify` passes `3/3` (exit `0`) vs drifted `3/3` fail (exit `1`); `export-ci` passes `parseYaml()` `2/2` roundtrips, emits genuine TAB-indented Makefile recipes, and groups `slices=cli-core+api-endpoints` with `0` secret or holdout leaks.

```ts
import {
  readContract,
  writeCiPipeline,
  writeContractDocs,
} from "vibecode-anything";

const contract = readContract(process.cwd());

const llms = writeContractDocs(contract, "./docs-out/llms.txt", {
  format: "llms-txt",
  title: "Billing Hooks Portal",
  baseUrl: "https://hooks.prod.billing.example/v1",
  strict: true,
});
const ci = writeCiPipeline(contract, ".github/workflows/vibecode-parity.yml", {
  format: "github-actions",
  title: "Orders Parity CI",
  target: "https://orders.prod.example.com",
  strict: true,
  cache: true,
});
console.log(llms.documentedCount, ci.invariantCount, ci.sliceIds);
```

---

## 5. Complete `12` Zero-Dep Exporter Flag Matrix (`origin/master` `v0.5.0`)

| Exporter | `--format` Values (Default First) | Accepted Flags |
| :--- | :--- | :--- |
| `export-client` | `ts-fetch`, `python`, `go` | `--format`, `--out`, `--name`, `--base-url`, `--pretty` |
| `export-har` | *(none — W3C HAR 1.2)* | `--out`, `--name`, `--base-url`, `--pretty` |
| `export-graphql` | `sdl`, `introspection` | `--format`, `--out`, `--name`, `--pretty` |
| `export-mcp` | `node-mjs`, `ts` | `--format`, `--out`, `--name`, `--base-url`, `--pretty` |
| `export-schema` | `zod`, `json-schema`, `typescript` | `--format`, `--out`, `--name`, `--strict`, `--pretty` |
| `export-server` | `node-http`, `express-ts`, `python-http` | `--format`, `--out`, `--name`, `--port`, `--strict`, `--pretty` |
| `export-load` | `k6`, `artillery`, `node-bench` | `--format`, `--out`, `--name`, `--base-url`, `--strict`, `--pretty` |
| `export-docs` | `markdown`, `html`, `llms-txt` | `--format`, `--out`, `--name`, `--base-url`, `--strict`, `--pretty` |
| `export-ci` | `github-actions`, `gitlab-ci`, `makefile` | `--format`, `--out`, `--name`, `--target`, `--strict`, `--cache`, `--pretty` |
| `export-tests` | `node-test`, `vitest`, `pytest`, `shell`, `playwright` | `--format`, `--out`, `--target` |
| `export-openapi` | `yaml`, `json` | `--format`, `--out`, `--name`, `--base-url` |
| `export-http` | `http-file`, `curl`, `postman` | `--format`, `--out`, `--name`, `--base-url` |

- **Benchmark (`node benchmarks/run.ts`):** **`128 / 128` (`100.0%`)** behavioral mutants caught across `18` tasks and `9` categories vs **`0 / 128` (`0.0%`)** naive smoke baseline.
- **Footprint:** `31` CLI subcommands, `77` flags, `10` stdio MCP tools, `8` domains, `12` zero-dep exporters, `Node.js >= 20`, and `0 runtime dependencies`.

See also: [vs. OpenAPI Generator, Orval & Quicktype](../comparisons/vs-openapi-generator-and-codegen.md) · [Contract-to-Stack Codegen Launch Kit](../launches/contract-to-stack-codegen-kit.md) · [CI Parity Gates & Exporters Playbook](ci-parity-and-exporters-playbook.md) · [Marketing & Distribution Index](../README.md).
