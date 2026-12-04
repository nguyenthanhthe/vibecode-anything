# Example 07 — Copy-as-cURL & Postman v2.1 Auto-Ingest + CLI DX & CI Exports (`orders-api`)

Demonstrates zero-flag auto-ingest from both multi-line Copy-as-cURL captures and Postman Collection v2.1.0 JSON exports, automatic secret stripping & mutating-method safety skipping, `--pretty` terminal DX (`verify`, `status`, `diff`), and CI report exports (`report.html`, SVG parity badge, PR Markdown summary, SARIF 2.1.0, and JUnit XML) completely offline with zero runtime dependencies.

- [capture.curl](capture.curl) — multi-line Copy-as-cURL capture with 2 read-only `GET` requests (`GET /health` and `GET /v1/orders?status=open&api_key=sk_live_secret` carrying `Authorization` and `Cookie` headers) plus 1 mutating `DELETE /v1/orders/ord-1` request that auto-ingest safely skips with a warning
- [collection.postman_collection.json](collection.postman_collection.json) — Postman v2.1.0 collection with nested folders (`System`, `Orders`), collection variables (`baseUrl`, secret `api_token`), and saved `200` JSON responses for `GET /health` and `GET /v1/orders?status=open`
- [broken-api.ts](broken-api.ts) — plausible HTTP server that returns `200 OK` JSON on every endpoint, yet fails differential parity (`totalCents` serialized as a string instead of integer, missing `currency` field, and ignored `?status=open` filter)
- [fixed-api.ts](fixed-api.ts) — contract-compliant loopback HTTP server passing `100%` hard parity (`2/2` invariants) for both cURL and Postman contracts
- [run.ts](run.ts) — isolated offline runner (`os.tmpdir()` workspace) executing cURL auto-ingest, broken vs fixed verification, Postman v2.1 auto-ingest + verification, `--pretty` status/diff checks, and all 5 CI report outputs with clean teardown

## Run the automated walkthrough

```bash
node examples/07-curl-postman-rebuild/run.ts
```

`run.ts` executes inside an isolated temporary directory and deletes it on exit, leaving zero `.vibecode/` artifacts in the repository.

## Step-by-step manual walkthrough

Run these commands inside a temporary working directory (e.g. `mkdir /tmp/ex07 && cd /tmp/ex07`, or `New-Item -ItemType Directory $env:TEMP\ex07; Set-Location $env:TEMP\ex07`):

```bash
# Start both loopback servers in separate terminals:
#   node examples/07-curl-postman-rebuild/broken-api.ts 4107
#   node examples/07-curl-postman-rebuild/fixed-api.ts 4108

# 1. Auto-ingest capture.curl with zero --domain flag (strips secrets & skips DELETE)
vibecode-anything ingest --source /path/to/examples/07-curl-postman-rebuild/capture.curl --name orders-api --base-url "http://127.0.0.1:4108"

# 2. Verify broken-api -> exits 1 (catches nested type/field & filter parity bugs despite HTTP 200)
vibecode-anything verify --target "http://127.0.0.1:4107"

# 3. Verify fixed-api with --pretty -> exits 0 (2/2 passed, 100% parity)
vibecode-anything verify --target "http://127.0.0.1:4108" --pretty

# 4. Auto-ingest Postman v2.1 collection with zero --domain flag (strips secret variable) & verify
vibecode-anything ingest --source /path/to/examples/07-curl-postman-rebuild/collection.postman_collection.json --name orders-api --force --base-url "http://127.0.0.1:4108"
vibecode-anything verify --target "http://127.0.0.1:4108"

# 5. Inspect human-readable status/diff and emit all CI deliverables
vibecode-anything status --pretty
vibecode-anything diff --pretty
vibecode-anything report --badge ./parity.svg --markdown ./pr-summary.md --sarif ./results.sarif --junit ./results.xml
```
