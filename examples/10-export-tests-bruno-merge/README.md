# Example 10 — Bruno `.bru` + Insomnia YAML Ingest, Contract `merge`, `lint`, and Standalone `export-tests`

Demonstrates an end-to-end offline workflow combining Cycle 18–19 capabilities with zero external npm dependencies:

1. Zero-flag Bruno `.bru` auto-ingest (`request.bru`) with automatic `auth:bearer` token and query `api_key` secret stripping plus `assert` JSONPath extraction.
2. Zero-flag Insomnia v4 YAML auto-ingest (`insomnia.yaml`) with `"api"` auto-detection, environment variable interpolation, and secret stripping across `base_environment`, `authentication`, `headers`, and `parameters`.
3. Contract composition via `merge --with --prefix insomnia --pretty` into a single unified contract (`bruno` + `insomnia` sources).
4. Automated contract auditing via `lint --pretty` (`[PASS]`, `0 errors`, `0 warnings`, zero secret leaks).
5. Zero-dependency standalone test generation via `export-tests --format node-test --out <exported.test.mjs> --target <url>`, executed directly with `node --test` against a local `http.createServer` (passing with exit `0`, then failing with exit `1` once responses are mutated).

## Files

- [request.bru](request.bru) — Bruno `.bru` request (`GET /v1/catalog?category=books`) containing a demo `auth:bearer` token and `api_key` query secret (both stripped during ingest) plus `res.status` and `res.body.*` assertions.
- [insomnia.yaml](insomnia.yaml) — Insomnia v4 YAML export (`GET /v1/health`, `GET /v1/orders?status=open&tenant=acme`) containing demo secrets in `base_environment`, `authentication`, `headers`, and `parameters` (all stripped during ingest).
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` and cleaning up all temporary workspaces and HTTP servers on exit, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/10-export-tests-bruno-merge/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside temporary directories (e.g., `/tmp/ex10-bruno` and `/tmp/ex10-insomnia`):

```bash
# 1. Ingest the Bruno .bru file in the primary workspace (zero extra flags)
vibecode-anything ingest --source /path/to/examples/10-export-tests-bruno-merge/request.bru --force

# 2. Ingest the Insomnia v4 YAML export in a second workspace
vibecode-anything ingest --source /path/to/examples/10-export-tests-bruno-merge/insomnia.yaml --force

# 3. Compose both contracts in the primary workspace
vibecode-anything merge --with /tmp/ex10-insomnia/.vibecode/contract.json --prefix insomnia --pretty

# 4. Audit the composed contract for schema, duplicate probes, and secret leaks
vibecode-anything lint --pretty

# 5. Export a zero-dependency standalone node:test suite and run it directly
vibecode-anything export-tests --format node-test --out ./exported.test.mjs --target "http://127.0.0.1:4110"
node --test ./exported.test.mjs
```
