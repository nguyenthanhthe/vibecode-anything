# 18 — Protobuf gRPC-JSON Ingestion, CI Pipeline Export & Cycle 31 Security Regressions

Deterministic offline benchmark exercising Cycle 33 engines (`ingestProto`, `isProtoSchemaText`, `parseProtoSpec`, `exportCiPipeline`, `writeCiPipeline`, `formatPrettyCiExport`) alongside live ephemeral `127.0.0.1:0` gRPC-JSON / `google.api.http` verification (`verifyContract`), YAML/Makefile pipeline roundtrip checks, and Cycle 31 security regressions (`A1–A6` in `src/ingestors/asyncapi.ts` and `D1–D6` in `src/core/docs-export.ts`):

1. **Protobuf gRPC-JSON & `google.api.http` Ingestion (`ingestProto`)**
   - Ingests a `proto3` order service schema combining `google.api.http` transcoding (`GET /v1/orders/{order_id}`, `POST /v1/orders` with `body: "*"`, `PATCH /v1/orders/{order_id}` with `body: "order"`), default ConnectRPC gRPC-JSON (`POST /acme.orders.v1.OrderService/CheckInventory`), `json_name`, enums, `map<string, int32>`, `google.protobuf.Timestamp`, `optional` fields, and a skipped server-streaming RPC (`WatchOrders`).
   - Verifies the ingested contract against a live ephemeral `127.0.0.1:0` HTTP server using `verifyContract()`, asserting clean 100% hard parity, then catches subtle enum, integer/timestamp type-coercion, missing-required/map-value, and ConnectRPC status/boolean regressions.
2. **Zero-Dependency CI/CD Pipeline Export (`exportCiPipeline`, `writeCiPipeline`, `formatPrettyCiExport`)**
   - Exports a mixed Protobuf API + CLI contract with visible slices and hidden holdouts across `github-actions`, `gitlab-ci`, and `makefile`.
   - Verifies byte-for-byte determinism, `parseYaml()` roundtrips for GitHub Actions & GitLab CI, genuine TAB-indented recipes (zero space-indented lines) for Makefile, `--strict` & `--cache` propagation, visible-only slice matrices, 100% holdout invisibility (including holdout-only vs empty indistinguishability), `${{ }}`/`$(shell ...)`/YAML breakout neutralization, and secret scrubbing.
3. **8 Subtle Mutants (+4 `api`, +2 `cli`, +2 `anticheat`)**
   - `api`: `proto-http-transcode-enum-drift`, `proto-http-transcode-type-coercion-drift`, `proto-patch-missing-required-and-map-drift`, `proto-connectrpc-status-and-ci-export-drift`
   - `cli`: `ci-export-cli-flags-and-slice-drift`, `proto-cli-rpc-inventory-and-transport-drift`
   - `anticheat`: `cycle31-a1a6-asyncapi-schema-url-example-error-hardening`, `cycle31-d1d6-docs-webhook-qkey-cli-md-llms-hardening`
