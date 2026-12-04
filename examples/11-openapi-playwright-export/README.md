# Example 11 — cURL Ingest, OpenAPI 3.0.3 YAML Roundtrip, and Playwright Test Export

Demonstrates an end-to-end offline API contract workflow with zero external npm dependencies:

1. Zero-flag Copy-as-cURL auto-ingest (`traces.curl`) against a local Projects API server with automatic `Authorization: Bearer`, `Cookie`, and query `api_key` secret stripping plus safe skipping of mutating `POST` requests.
2. Compiling the verified contract into an OpenAPI 3.0.3 YAML specification via `export-openapi --format yaml --out <openapi.yaml> --name "Projects API" --base-url <url>` with full response JSON schemas and zero secret leakage.
3. Roundtrip ingesting the generated `openapi.yaml` into a second fresh workspace and verifying both a clean server (exit `0`) and a mutated server returning HTTP `200` valid JSON with drifted field types and a dropped required key (exit `1`).
4. Exporting standalone Playwright tests via `export-tests --format playwright --out <projects.spec.ts> --target <url>` (with runtime `VIBECODE_TARGET` hook and zero `vibecode-anything` runtime dependency), then executing the emitted HTTP tests live via a minimal `fetch`-backed mock harness (passing on the clean server and failing on the mutated server).

## Files

- [traces.curl](traces.curl) — Copy-as-cURL requests (`GET /health`, `GET /v1/projects`, `GET /v1/projects?status=active`, `POST /v1/projects`) containing intentional demo tokens in headers, cookies, and query parameters that are stripped during ingest.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` and cleaning up all temporary workspaces and ephemeral HTTP servers on exit, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/11-openapi-playwright-export/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside temporary directories (e.g., `/tmp/ex11-curl` and `/tmp/ex11-roundtrip`) while a local Projects API server listens at `http://127.0.0.1:8080`:

```bash
# 1. Ingest the cURL traces in the primary workspace (secrets stripped automatically)
vibecode-anything ingest --source /path/to/examples/11-openapi-playwright-export/traces.curl --base-url "http://127.0.0.1:8080" --force

# 2. Export the contract to an OpenAPI 3.0.3 YAML spec
vibecode-anything export-openapi --format yaml --out /tmp/ex11-openapi.yaml --name "Projects API" --base-url "http://127.0.0.1:8080"

# 3. Roundtrip ingest the generated OpenAPI YAML in a second workspace and verify
vibecode-anything ingest --source /tmp/ex11-openapi.yaml --base-url "http://127.0.0.1:8080" --force
vibecode-anything verify --target "http://127.0.0.1:8080" --no-report

# 4. Export a standalone Playwright test suite targeting the API
vibecode-anything export-tests --format playwright --out /tmp/projects.spec.ts --target "http://127.0.0.1:8080"
```
