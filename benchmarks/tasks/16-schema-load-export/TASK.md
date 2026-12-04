# 16 — Schema Bundle Export, Load Suite Export & Cycle 27 Security Regressions

Deterministic offline benchmark exercising Cycle 29 engines (`exportContractSchemas`, `writeContractSchemas`, `formatPrettySchemaExport`, `exportLoadSuite`, `writeLoadSuite`, `formatPrettyLoadExport`) alongside `validateJsonSchema`, `parseYaml`, `startContractMockServer`, Node 24 native TypeScript execution, and Cycle 27 security & anti-cheat hardening (`G1–G7` / `M1–M7`):

1. **Typed Schema Bundle Export (`exportContractSchemas` for `zod`, `json-schema`, `typescript`)**
   - Compiles mixed HTTP (`GET /v1/events?service=ingest`, `POST /v1/events`) and CLI (`validate --format json` with JSON stdin & stdout) invariants into Zod schemas, Draft 2020-12 JSON Schema (`$defs` validated via `validateJsonSchema()`), and zero-dependency TypeScript interfaces + `is<Name>()` runtime type guards under `strict: true`.
   - Verifies byte-for-byte determinism, atomic writes (`writeContractSchemas`), strict `tsc --noEmit` (`erasableSyntaxOnly: true`), and live dynamic `import()` of emitted `.ts` in `os.tmpdir()` on Node 24 (no `tsx`) exercising `is<Name>()` guards for both HTTP and CLI payloads.
2. **Load & Performance Suite Export (`exportLoadSuite` for `k6`, `artillery`, `node-bench`)**
   - Compiles visible HTTP invariants into Grafana k6 (`node --check`), Artillery v2 YAML (losslessly parsed via `parseYaml()`), and standalone zero-dependency `node-bench` (`.mjs`).
   - Spawns the emitted `node-bench` script as a live child process against `startContractMockServer()` and clean target servers, asserting exit code `0`, `failedRequests === 0`, valid `latencyMs.p50`/`p95`, and `rps > 0`, vs exit code `1` on subtle drifted/mutated targets.
3. **8 Subtle Mutants (+4 `api`, +2 `cli`, +2 `anticheat`)**
   - `api`: `schema-ts-guard-http-enum-and-extra-key-drift`, `schema-jsonschema-http-uuid-format-and-type-drift`, `load-nodebench-http-status-and-subset-drift`, `load-nodebench-http-jsonpath-and-schema-drift`
   - `cli`: `schema-ts-guard-cli-strict-extra-key-and-enum-drift`, `schema-jsonschema-cli-type-coercion-and-stdin-drift`
   - `anticheat`: `schema-load-holdout-secret-ref-and-cycle27-g1g7-sanitization`, `cycle27-m3m6-mcp-runtime-and-strict-guard-anti-tamper`
