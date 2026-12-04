# 15 — GraphQL SDL/Introspection Export & Live Stdio MCP Server

Deterministic offline benchmark exercising Cycle 27 engines (`exportGraphqlSchema`, `writeGraphqlSchema`, `formatPrettyGraphqlExport`, `exportMcpServer`, `writeMcpServer`, `formatPrettyMcpExport`) and Cycle 25/27 security & anti-tamper hardening:

1. **GraphQL Schema Export (`exportGraphqlSchema` for `sdl` & `introspection`) & Lossless Roundtrip**
   - Compiles mixed native GraphQL (`query GetRelease`, `mutation PublishRelease`) + REST fallback (`GET /v1/deployments`, `POST /v1/deployments`) HTTP invariants into both GraphQL SDL (`.graphql`) and W3C GraphQL Introspection JSON (`{ __schema: ... }`) while keeping holdout invariants completely opaque.
   - Verifies byte-for-byte determinism, atomic disk writes (`writeGraphqlSchema`), structural parity via `parseGraphqlSchema` across SDL and Introspection JSON, and live `ingestGraphql()` -> `verifyContract()` roundtrip parity at 100%.
2. **Standalone Zero-Dependency Stdio MCP Server Export (`exportMcpServer` for `node-mjs` & `ts`)**
   - Compiles visible HTTP + CLI invariants into runnable standalone zero-dependency stdio JSON-RPC 2.0 MCP servers (`mcp-server.mjs` verified via `node --check`; `mcp-server.ts` verified via strict `tsc --noEmit` with `erasableSyntaxOnly: true`).
   - Spawns both generated MCP servers as real stdio JSON-RPC 2.0 child processes (`initialize`, `notifications/initialized`, `ping`, `tools/list`, and live HTTP + CLI `tools/call` against local loopback HTTP server & local CLI script).
3. **8 Subtle Mutants (+4 `api`, +2 `cli`, +2 `anticheat`)**
   - `api`: `graphql-sdl-roundtrip-missing-nonnull-field`, `graphql-introspection-roundtrip-enum-and-errors-drift`, `mcp-http-tool-status-code-drift`, `mcp-http-tool-query-dispatch-and-payload-drift`
   - `cli`: `mcp-cli-tool-nonzero-exit-code-drift`, `mcp-cli-tool-flags-stdin-ignored-drift`
   - `anticheat`: `graphql-mcp-holdout-secret-prototype-sanitization`, `mcp-runtime-proto-pollution-and-tampered-schema-detection`
