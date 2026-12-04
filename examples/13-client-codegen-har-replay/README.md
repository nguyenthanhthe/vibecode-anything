# Example 13 — Typed Client Codegen & W3C HAR 1.2 Replay

Demonstrates an end-to-end offline multi-domain contract workflow combining typed multi-language client SDK generation with lossless W3C HAR 1.2 replay verification:

1. Ingests an OpenAPI 3.0.3 YAML specification (`openapi.yaml`) and composes a `POST` (`201`) + `web_route` contract (`web-routes.contract.json`) via `merge` into a unified multi-domain `.vibecode/contract.json` (`4` HTTP invariants + `1` `web_route`).
2. Generates zero-dependency typed HTTP clients for TypeScript (`ts-fetch`), Python (`python`), and Go (`go`) via `export-client`, starts a live deterministic contract mock server on loopback `127.0.0.1`, and dynamically imports and executes the generated `ts-fetch` client against it to prove typed `200`/`201` responses and `404` `ApiClientError` handling.
3. Exports the full multi-domain contract as a W3C HAR 1.2 archive via `export-har`, roundtrip-ingests the `.har` archive into an isolated workspace (with deterministic 80/20 holdout vault partitioning), and verifies `100%` hard parity (`5/5`) against the live mock server.

## Files

- [openapi.yaml](openapi.yaml) — Compact OpenAPI 3.0.3 YAML spec (`GET /health`, `GET /v1/tasks?status=open`, `GET /v1/tasks/{id}`, and `POST /v1/tasks`) using `$ref`, `allOf`, `enum`, `uuid`, and `pattern` schemas.
- [web-routes.contract.json](web-routes.contract.json) — Multi-domain companion contract supplying the explicit `POST /v1/tasks` (`201`) HTTP invariant and the `GET /board` `web_route` landmark checks.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with a dedicated `VIBECODE_VAULT_DIR`, closing the mock server and cleaning up all temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/13-client-codegen-har-replay/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex13-codegen-har`):

```bash
# 1. Ingest the OpenAPI spec and merge the POST + web_route contract
vibecode-anything ingest --source /path/to/examples/13-client-codegen-har-replay/openapi.yaml --name "task-ledger" --force
vibecode-anything merge --with /path/to/examples/13-client-codegen-har-replay/web-routes.contract.json --name "task-ledger"

# 2. Preview compiled mock routes without opening a socket, or start a live mock server
vibecode-anything mock --port 0 --dry-run --pretty
vibecode-anything mock --port 8080 --pretty

# 3. Export typed API clients (TypeScript fetch, Python stdlib, Go net/http)
vibecode-anything export-client --format ts-fetch --out /tmp/task-ledger-client.ts --name "Task Ledger API" --base-url "http://127.0.0.1:8080" --pretty
vibecode-anything export-client --format python --out /tmp/task_ledger_client.py --name "Task Ledger API" --base-url "http://127.0.0.1:8080" --pretty
vibecode-anything export-client --format go --out /tmp/task_ledger_client.go --name "Task Ledger API" --base-url "http://127.0.0.1:8080" --pretty

# 4. Export a W3C HAR 1.2 archive, roundtrip-ingest it, and verify against the mock server
vibecode-anything export-har --out /tmp/task-ledger.har --name "Task Ledger Archive" --base-url "http://127.0.0.1:8080" --pretty
vibecode-anything ingest --source /tmp/task-ledger.har --name "task-ledger-har" --base-url "http://127.0.0.1:8080" --force
vibecode-anything verify --target "http://127.0.0.1:8080" --no-report
```
