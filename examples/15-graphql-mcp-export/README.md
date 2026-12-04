# Example 15 — GraphQL Schema Export & Standalone MCP Server Codegen

Demonstrates an end-to-end offline multi-domain contract workflow turning a combined REST API + CLI contract into both a typed GraphQL schema and a live, runnable zero-dependency stdio MCP server:

1. Ingests an OpenAPI 3.0.3 YAML specification (`openapi.yaml`, with `Authorization` / `X-API-Key` auth headers, query/path parameters, and JSON request/response schemas) alongside a deterministic local CLI (`cli-tool.mjs`), then composes them via `merge` into a unified `api` + `cli` `.vibecode/contract.json` with all sensitive auth headers stripped.
2. Exports the contract to both GraphQL SDL (`sdl`) and GraphQL Introspection JSON (`introspection`) via `export-graphql`, proving zero secret/holdout leakage and lossless roundtrip ingestion via `parseGraphqlSchema` and `ingestGraphql`.
3. Compiles the unified HTTP + CLI contract into standalone zero-dependency stdio JSON-RPC 2.0 MCP servers (`node-mjs` and erasable `ts`) via `export-mcp`, starts an ephemeral loopback HTTP mock server on `127.0.0.1`, spawns the generated MCP servers over stdio (`initialize`, `tools/list`), and executes live HTTP (`GET` `200`, `POST` `201` with runtime `MCP_AUTH_HEADER`) and CLI (`list`, `check`) `tools/call` invocations.

## Files

- [openapi.yaml](openapi.yaml) — Release Hub OpenAPI 3.0.3 YAML spec (`GET /health`, `GET /v1/releases`, `GET /v1/releases/{id}`, `POST /v1/releases`) with auth headers, query/path params, request body, `$ref`, `allOf`, and `enum` schemas.
- [cli-tool.mjs](cli-tool.mjs) — Deterministic zero-dependency Node CLI (`list`, `check`, `--channel`, `--tag`, `--json`, `--version`, `--help`) with strict flag validation and exit codes.
- [run.ts](run.ts) — Isolated offline runner executing inside `os.tmpdir()` with an isolated `VIBECODE_VAULT_DIR`, closing the mock server and spawned MCP processes and cleaning up all temporary files in `finally`, leaving zero `.vibecode/` artifacts in the repository.

## Run the automated walkthrough

```bash
node examples/15-graphql-mcp-export/run.ts
```

## Step-by-step manual walkthrough

Run these commands inside a temporary workspace directory (e.g., `/tmp/ex15-graphql-mcp`):

```bash
# 1. Ingest the OpenAPI spec and the local CLI tool, then merge into one multi-domain contract
vibecode-anything ingest --source /path/to/examples/15-graphql-mcp-export/openapi.yaml --name "release-hub" --force
mkdir -p /tmp/ex15-cli && cd /tmp/ex15-cli
vibecode-anything ingest --domain cli --source "node /path/to/examples/15-graphql-mcp-export/cli-tool.mjs" --probe "list --channel stable --json" --probe "check --tag v2.4.0 --json" --name "release-cli" --force
cd /tmp/ex15-graphql-mcp
vibecode-anything merge --with /tmp/ex15-cli/.vibecode/contract.json --name "release-hub" --pretty

# 2. Export GraphQL SDL and GraphQL Introspection JSON, then verify roundtrip ingest
vibecode-anything export-graphql --format sdl --out /tmp/release-hub.graphql --name "Release Hub GraphQL" --pretty
vibecode-anything export-graphql --format introspection --out /tmp/release-hub.introspection.json --name "Release Hub GraphQL" --pretty
vibecode-anything ingest --source /tmp/release-hub.graphql --name "release-hub-gql" --force

# 3. Export standalone stdio JSON-RPC 2.0 MCP servers (Node ESM and native TypeScript)
vibecode-anything export-mcp --format node-mjs --out /tmp/release-hub-mcp.mjs --name "Release Hub MCP" --base-url "http://127.0.0.1:8080" --pretty
vibecode-anything export-mcp --format ts --out /tmp/release-hub-mcp.ts --name "Release Hub MCP" --base-url "http://127.0.0.1:8080" --pretty
```
