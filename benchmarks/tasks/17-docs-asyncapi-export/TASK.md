# 17 — AsyncAPI 2.6/3.0 Webhook Ingestion, Docs Portal Export & Cycle 29 Security Regressions

Deterministic offline benchmark exercising Cycle 31 engines (`ingestAsyncApi`, `isAsyncApiText`, `parseAsyncApiSpec`, `exportContractDocs`, `writeContractDocs`, `formatPrettyDocsExport`) alongside live ephemeral `127.0.0.1:0` webhook verification (`verifyContract`), Node 24 native TypeScript guard execution, live spawned `node-bench` load runs, and Cycle 29 security regressions (`S1–S7` in `schema-export` and `L1–L7` in `load-export`):

1. **AsyncAPI 2.6 YAML & 3.0 JSON Webhook Ingestion (`ingestAsyncApi`)**
   - Ingests both an AsyncAPI 2.6 YAML order webhook spec (`publish` `POST /webhooks/orders/acme` HTTP 202 + `subscribe` `PUT /webhooks/orders/retry` HTTP 200 with `$ref` payloads and `x-ack.schema` response schemas) and an AsyncAPI 3.0 JSON billing webhook spec (`send` `POST /webhooks/billing/us-east/paid` HTTP 202 with `allOf` payload + `reply` Ack schema, and `receive` `PATCH /webhooks/billing/disputes` HTTP 200 with multi-format `schemaFormat` payload).
   - Verifies the combined contract against a live ephemeral `127.0.0.1:0` reference webhook receiver using `verifyContract()`, asserting clean 100% hard parity, then catches subtle HTTP status, UUID format, float/extra-key, enum/range, and type-coercion regressions.
2. **Multi-Domain Docs Portal Export (`exportContractDocs`, `writeContractDocs`, `formatPrettyDocsExport`)**
   - Exports a mixed CLI + API (AsyncAPI webhooks) + Web contract across `markdown`, zero-CDN XSS-safe `html`, and `llms-txt`, verifying byte-for-byte determinism, exact `httpCount`/`cliCount`/`webCount` totals, zero external CDN URLs, XSS neutralization, secret scrubbing, and 100% holdout invisibility.
3. **8 Subtle Mutants (+4 `api`, +2 `cli`, +2 `anticheat`)**
   - `api`: `asyncapi-v2-webhook-status-and-uuid-drift`, `asyncapi-v2-webhook-extra-key-and-float-drift`, `asyncapi-v3-reply-enum-and-range-drift`, `docs-export-api-xss-secret-and-contract-drift`
   - `cli`: `docs-cli-dispatch-schema-and-subset-drift`, `docs-cli-inventory-count-and-format-drift`
   - `anticheat`: `cycle29-s1s7-schema-defs-cyclic-ref-and-guard-hardening`, `cycle29-l1l7-load-runtime-and-asyncapi-docs-hardening`
