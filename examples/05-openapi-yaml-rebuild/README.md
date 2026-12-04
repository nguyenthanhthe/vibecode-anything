# Example 05 — OpenAPI 3.0.3 YAML Auto-Ingest, Pretty Terminal Output & CI Deliverables (`petstore`)

Demonstrates direct OpenAPI 3.0.3 YAML auto-detection (no `--domain` flag), terminal `--pretty` differential verification against loopback HTTP servers, and CI deliverables (`report.html`, flat-square SVG parity badge, and PR Markdown summary) completely offline with zero runtime dependencies.

- [petstore.yaml](petstore.yaml) — OpenAPI 3.0.3 YAML specification using `$ref` and `allOf` schemas across `GET /health`, `GET /pets?status=available`, `GET /pets/{id}`, and `GET /pets/999` (`404`)
- [broken-api.ts](broken-api.ts) — plausible AI server that returns HTTP `200 OK` JSON on every endpoint, yet fails differential parity (`count` returned as string instead of integer, ignored `?status=available` query filter leaking a `sold` pet, and `200` instead of `404` on `/pets/999`)
- [fixed-api.ts](fixed-api.ts) — contract-compliant loopback HTTP server passing 100% hard parity (`4/4` invariants)
- [run.ts](run.ts) — isolated offline runner (`os.tmpdir()` workspace) executing zero-flag YAML ingest, `--pretty` verify on broken vs fixed servers, and `report --badge --markdown` deliverable checks with clean teardown

## Run the automated walkthrough

```bash
node examples/05-openapi-yaml-rebuild/run.ts
```

`run.ts` executes inside an isolated temporary directory and removes it on exit, so no `.vibecode/` artifacts remain in the repository.

## Step-by-step manual walkthrough

Run these commands inside a temporary working directory (e.g. `mkdir /tmp/ex05 && cd /tmp/ex05`, or `New-Item -ItemType Directory $env:TEMP\ex05; Set-Location $env:TEMP\ex05`):

```bash
# 1. Auto-detect domain=api directly from OpenAPI 3.0.3 YAML (no --domain flag needed)
vibecode-anything ingest --source /path/to/examples/05-openapi-yaml-rebuild/petstore.yaml --name petstore --force

# 2. In another terminal, start the broken draft:
#    node examples/05-openapi-yaml-rebuild/broken-api.ts 4105
#    Verify with human-readable terminal summary -> exits 1 (2/4 passed)
vibecode-anything verify --target "http://127.0.0.1:4105" --pretty

# 3. Start the fixed server:
#    node examples/05-openapi-yaml-rebuild/fixed-api.ts 4106
#    Verify with --pretty -> exits 0 (4/4 passed, 100% parity)
vibecode-anything verify --target "http://127.0.0.1:4106" --pretty

# 4. Generate CI deliverables: .vibecode/report.html, flat-square SVG badge, and PR Markdown table
vibecode-anything report --badge ./parity.svg --markdown ./pr-summary.md

# 5. Inspect workspace contract and last gate status
vibecode-anything status
```
