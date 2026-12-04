# Example 18 — Protobuf / gRPC-JSON Ingest, Live Verification & CI Pipeline Export

Demonstrates an end-to-end offline multi-domain contract workflow turning a Proto3 service definition (`google.api.http` REST transcoding + ConnectRPC) plus a companion CLI into live gRPC-JSON verification and zero-dependency CI/CD parity pipelines:

1. Performs zero-flag `.proto` auto-ingest on `orders.proto` (without `--domain`, auto-detecting `proto` and compiling `google.api.http` routes, ConnectRPC unary fallback, camelCase JSON schemas, and streaming-RPC skip warnings while stripping sensitive auth headers and comment credentials) alongside a deterministic local CLI (`cli-tool.mjs`), then composes them via `merge --with` into a unified `api` + `cli` `.vibecode/contract.json`.
2. Spins up an ephemeral local `127.0.0.1:0` gRPC-JSON HTTP server and runs `verify` against the `api-endpoints` slice to prove an honest receiver passes 100% (exit `0`, with redacted auth headers never sent) while a subtly drifted receiver fails (exit `1`, catching enum, field-type, and status drift), always closing the server cleanly in `finally`.
3. Compiles visible invariants via `export-ci` into **GitHub Actions** (`github-actions`), **GitLab CI** (`gitlab-ci`), and a strict cached **Makefile** (`makefile --strict --cache`) plus `--pretty` terminal summaries, validating `parseYaml()` roundtrips for both YAML pipelines, genuine TAB-indented recipes in the Makefile, and zero secrets or vault holdouts leaked.

## Files

- [orders.proto](orders.proto) — Proto3 `orders.v1.OrderService` schema defining `google.api.http` endpoints (`POST /v1/orders`, `GET /v1/orders/{order_id}`), ConnectRPC fallback (`POST /orders.v1.OrderService/CancelOrder`), a skipped server-streaming RPC (`WatchOrders`), enums, nested repeated messages, and maps.
- [cli-tool.mjs](cli-tool.mjs) — Deterministic zero-dependency Node CLI (`catalog`, `inspect`, `--status`, `--order`, `--discount`, `--json`, `--version`, `--help`) emitting structured JSON stdout payloads.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, closing the ephemeral HTTP server and removing all temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/18-proto-ci-export/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex18-proto-ci`):

```bash
# 1. Zero-flag .proto auto-ingest (or pass --domain proto explicitly) + local CLI ingest, then merge
vibecode-anything ingest --source /path/to/examples/18-proto-ci-export/orders.proto --name "orders-svc" --force
mkdir -p /tmp/ex18-cli && cd /tmp/ex18-cli
vibecode-anything ingest --domain cli --source "node /path/to/examples/18-proto-ci-export/cli-tool.mjs" --probe "catalog --status confirmed --json" --probe "inspect --order ORD-1001 --discount 10 --json" --name "orders-cli" --force
cd /tmp/ex18-proto-ci
vibecode-anything merge --with /tmp/ex18-cli/.vibecode/contract.json --name "orders-svc" --pretty

# 2. Verify a live local gRPC-JSON / ConnectRPC server against the merged contract's API slice
vibecode-anything verify --target "http://127.0.0.1:8080" --slice api-endpoints --pretty

# 3. Export GitHub Actions, GitLab CI, and strict cached Makefile parity pipelines
vibecode-anything export-ci --format github-actions --out /tmp/vibecode-parity.yml --name "Orders Parity CI" --target "https://orders.prod.example.com" --pretty
vibecode-anything export-ci --format gitlab-ci --out /tmp/.gitlab-ci.yml --name "Orders Parity CI" --target "https://orders.prod.example.com" --pretty
vibecode-anything export-ci --format makefile --out /tmp/Makefile.vibecode --name "Orders Parity CI" --target "https://orders.prod.example.com" --strict --cache --pretty
```
