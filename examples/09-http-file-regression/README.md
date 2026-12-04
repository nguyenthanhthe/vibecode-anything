# Example 09 — `.http` Auto-Ingest, Secret Stripping & `diff --baseline` Regression Gating

Demonstrates zero-flag `.http` auto-ingest (`requests.http`), automatic `@apiToken` secret stripping across headers and query params, read-only `DELETE` safety skipping, and CI-ready `diff --baseline --pretty` regression (`[REGRESSION]`, exit `1`) and recovery (`[IMPROVED]`, exit `0`) gating — completely offline with zero runtime dependencies.

- [requests.http](requests.http) — REST Client / IntelliJ `.http` file defining `@apiToken = HTTP_DEMO_SECRET`, `### Health` (`GET /v1/health`), `### Open orders` (`GET /v1/orders?status=open&token={{apiToken}}` + `Authorization: Bearer {{apiToken}}`), and `### Delete order` (`DELETE /v1/orders/ord-1`) which auto-ingest safely skips with a warning
- [fixed-api.ts](fixed-api.ts) — pure `node:http` loopback server returning contract-compliant HTTP `200 OK` JSON (`2/2` hard parity)
- [broken-api.ts](broken-api.ts) — pure `node:http` loopback server still returning HTTP `200 OK` JSON while introducing subtle drift on `/v1/orders` (`totalCents` serialized as a string, `currency` omitted, `?status=open` filter ignored)
- [run.ts](run.ts) — isolated offline runner (`os.tmpdir()` workspace) executing zero-flag `.http` ingest, baseline capture, regression diff gating, and recovery diff gating with clean teardown

## Run the automated walkthrough

```bash
node examples/09-http-file-regression/run.ts
```

`run.ts` executes inside an isolated temporary directory and deletes it on exit, leaving zero `.vibecode/` artifacts in the repository.

## Step-by-step manual walkthrough

Run these commands inside a temporary working directory (e.g. `mkdir /tmp/ex09 && cd /tmp/ex09`, or `New-Item -ItemType Directory $env:TEMP\ex09; Set-Location $env:TEMP\ex09`):

```bash
# Start both loopback servers in separate terminals:
#   node examples/09-http-file-regression/broken-api.ts 4111
#   node examples/09-http-file-regression/fixed-api.ts 4112

# 1. Zero-flag .http auto-ingest (strips @apiToken secret & safely skips DELETE)
vibecode-anything ingest --source /path/to/examples/09-http-file-regression/requests.http --base-url "http://127.0.0.1:4112" --force

# 2. Verify fixed-api and save a passing baseline report
vibecode-anything verify --target "http://127.0.0.1:4112" --no-report
cp .vibecode/last-report.json baseline-pass.json

# 3. Verify broken-api (exits 1), save failing baseline, and gate regression via diff --baseline
vibecode-anything verify --target "http://127.0.0.1:4111" --no-report
cp .vibecode/last-report.json baseline-fail.json
vibecode-anything diff --baseline baseline-pass.json --pretty

# 4. Verify fixed-api again (exits 0) and prove recovery against the failing baseline
vibecode-anything verify --target "http://127.0.0.1:4112" --no-report
vibecode-anything diff --baseline baseline-fail.json --pretty
```
