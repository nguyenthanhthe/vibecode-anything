# Example 16 — Schema Export (Zod, JSON Schema, TS Guards) & Load Suite Codegen

Demonstrates an end-to-end offline multi-domain contract workflow turning a merged REST API + CLI contract into strict runtime validation schemas and executable load-testing suites:

1. Ingests an OpenAPI 3.0.3 YAML specification (`openapi.yaml`, with `Authorization` / `X-API-Key` auth headers, query/path parameters, `$ref`, `allOf`, `enum`, `format`, and JSON request/response schemas) alongside a deterministic local CLI (`cli-tool.mjs`), then composes them via `merge` into a unified `api` + `cli` `.vibecode/contract.json` with all secrets stripped and holdouts isolated in the vault.
2. Compiles visible HTTP and CLI schemas into **Zod** (`zod`), **JSON Schema Draft 2020-12** (`json-schema`), and zero-dependency **TypeScript types + runtime `is<Name>()` type guards** (`typescript`) via `export-schema --strict`, verifying real payloads with `validateJsonSchema()` and dynamically `import()`-ing the generated `.ts` guards natively on Node 24 to prove valid payloads pass while drifted, extra-key, and `__proto__` prototype-pollution payloads return `false`.
3. Compiles visible HTTP invariants into **Grafana k6** (`k6`), **Artillery v2 YAML** (`artillery`, parsed via `parseYaml()`), and a standalone zero-dependency **Node load runner** (`node-bench`) via `export-load`, then executes the generated `node-bench` `.mjs` script live against `startContractMockServer()` (exit `0` with p50/p95/RPS metrics) and against a subtly drifted local server (exit `1` catching status and schema drift).

## Files

- [openapi.yaml](openapi.yaml) — Order Pulse OpenAPI 3.0.3 YAML spec (`GET /health`, `GET /v1/orders`, `POST /v1/orders`, `GET /v1/orders/{id}`) with auth headers, query/path parameters, request body, `$ref`, `allOf`, `enum`, `pattern`, `uuid`, and `email` schemas.
- [cli-tool.mjs](cli-tool.mjs) — Deterministic zero-dependency Node CLI (`catalog`, `quote`, `--category`, `--sku`, `--qty`, `--currency`, `--json`, `--version`, `--help`) emitting structured JSON stdout payloads.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, closing all ephemeral HTTP servers and removing all temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/16-schema-load-export/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex16-schema-load`):

```bash
# 1. Ingest the OpenAPI spec and the local CLI tool, then merge into one multi-domain contract
vibecode-anything ingest --source /path/to/examples/16-schema-load-export/openapi.yaml --name "order-pulse" --force
mkdir -p /tmp/ex16-cli && cd /tmp/ex16-cli
vibecode-anything ingest --domain cli --source "node /path/to/examples/16-schema-load-export/cli-tool.mjs" --probe "catalog --category hardware --json" --probe "quote --sku SKU-1042 --qty 2 --currency USD --json" --name "order-cli" --force
cd /tmp/ex16-schema-load
vibecode-anything merge --with /tmp/ex16-cli/.vibecode/contract.json --name "order-pulse" --pretty

# 2. Export strict Zod, JSON Schema Draft 2020-12, and zero-dep TypeScript runtime type guards
vibecode-anything export-schema --format zod --out /tmp/order-pulse.zod.ts --name "Order Pulse Schemas" --strict --pretty
vibecode-anything export-schema --format json-schema --out /tmp/order-pulse.schema.json --name "Order Pulse Schemas" --strict --pretty
vibecode-anything export-schema --format typescript --out /tmp/order-pulse.guards.ts --name "Order Pulse Schemas" --strict --pretty

# 3. Export Grafana k6, Artillery v2 YAML, and a standalone zero-dep Node load runner
vibecode-anything export-load --format k6 --out /tmp/order-pulse.k6.js --name "Order Pulse Load" --base-url "http://127.0.0.1:8080" --strict --pretty
vibecode-anything export-load --format artillery --out /tmp/order-pulse.artillery.yml --name "Order Pulse Load" --base-url "http://127.0.0.1:8080" --pretty
vibecode-anything export-load --format node-bench --out /tmp/order-pulse.bench.mjs --name "Order Pulse Load" --base-url "http://127.0.0.1:8080" --pretty

# Optional: start the built-in contract mock server and run the generated Node load suite against it
vibecode-anything mock --port 8080 --pretty
# In another terminal: API_BASE_URL=http://127.0.0.1:8080 LOAD_VUS=4 LOAD_ITERATIONS=20 node /tmp/order-pulse.bench.mjs
```
