# Example 12 — Contract Mock Server & HTTP Collection Export

Demonstrates an end-to-end offline API + web-route contract workflow with zero external npm dependencies:

1. Ingests an OpenAPI 3.0.3 YAML specification (`openapi.yaml`) and composes a `web_route` contract (`web-routes.contract.json`) via `merge` into a unified multi-domain `.vibecode/contract.json`, then previews compiled mock routes with `mock --port 0 --dry-run --pretty`.
2. Starts a live deterministic contract mock server on loopback `127.0.0.1` (ephemeral port `0`), verifies the entire multi-domain contract against it (`verify --no-report`, `4/4` hard parity `100%`, exit `0`), confirms synthesized HTML on `/dashboard`, verifies unknown paths return HTTP `404`, and shuts down cleanly.
3. Exports the HTTP invariants as `.http` (`http-file`), `curl`, and Postman Collection v2.1.0 (`postman`) bundles via `export-http`, skipping the non-HTTP `web_route` invariant cleanly, and proves lossless roundtrip ingestion through `ingestHttpFile`, `ingestCurl`, and `importPostmanCollection`.

## Files

- [openapi.yaml](openapi.yaml) — Compact OpenAPI 3.0.3 YAML spec (`GET /health`, `GET /v1/items?status=in_stock`, `GET /v1/items/{id}`) with `$ref`, `allOf`, `enum`, `uuid`, and `pattern` schemas.
- [web-routes.contract.json](web-routes.contract.json) — Minimal `web_route` contract (`GET /dashboard`) with HTML title, landmarks, interactive controls, and `hiddenText` checks.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()`, closing the mock server and cleaning up all temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/12-mock-server-http-export/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex12-mock`):

```bash
# 1. Ingest the OpenAPI spec and compose the web_route contract
vibecode-anything ingest --source /path/to/examples/12-mock-server-http-export/openapi.yaml --name "inventory-hub" --force
vibecode-anything merge --with /path/to/examples/12-mock-server-http-export/web-routes.contract.json --name "inventory-hub"

# 2. Preview compiled mock routes without opening a socket
vibecode-anything mock --port 0 --dry-run --pretty

# 3. Start the live contract mock server (Ctrl+C to stop) and verify against it
vibecode-anything mock --port 8080 --pretty
vibecode-anything verify --target "http://127.0.0.1:8080" --no-report

# 4. Export HTTP collections (.http, cURL, Postman v2.1.0)
vibecode-anything export-http --format http-file --out /tmp/inventory-hub.http --name "Inventory Hub API" --base-url "http://127.0.0.1:8080"
vibecode-anything export-http --format curl --out /tmp/inventory-hub.curl --name "Inventory Hub API" --base-url "http://127.0.0.1:8080"
vibecode-anything export-http --format postman --out /tmp/inventory-hub.postman_collection.json --name "Inventory Hub API" --base-url "http://127.0.0.1:8080"
```
