# Task 10 — API: `.http` REST Client & Strict JSON Schema / OpenAPI 3.0 Contract

**Domain:** `api` · **Reference:** [`requests.http`](requests.http) + [`openapi-strict.yaml`](openapi-strict.yaml) + [`task.ts`](task.ts)

## Reference surface

`requests.http` defines a VS Code REST Client file with `@apiToken` secret interpolation, sensitive `Authorization` header & `token` query parameter redaction, and a read-only skip on `DELETE /v1/invoices/inv-1`. `openapi-strict.yaml` pairs with it to enforce strict JSON Schema Draft 2020-12 / OpenAPI 3.0 constraints (`format: uuid`, `format: date`, `additionalProperties: false`, `uniqueItems: true`, `nullable: true`, `enum`, and `exclusiveMinimum`):

| Endpoint | Expected Status | Key Contract Checks |
| :--- | :---: | :--- |
| `GET /v1/health` | `200` | `application/json`, `{ ok: true, service: "billing", version: "1.0.0" }` |
| `GET /v1/invoices?status=open` | `200` | `application/json`, `invoiceId` (`uuid`), `issuedOn` (`date`), `status` (`enum`), `currency`, `discountCode` (`nullable: true`), `tags` (`uniqueItems: true`), `items[].amountCents` (`integer`, `exclusiveMinimum: 0`), `additionalProperties: false` |
| `DELETE /v1/invoices/inv-1` | skipped | Safely skipped in default read-only mode with `BRIDGE_FORMAT_WARNING` |

## Treatment arm

```bash
vibecode-anything ingest --source benchmarks/tasks/10-http-file-schema-api/requests.http --base-url http://127.0.0.1:<port> --force
# or strict schema spec:
vibecode-anything ingest --source benchmarks/tasks/10-http-file-schema-api/openapi-strict.yaml --offline --force
# then build, then:
vibecode-anything verify --target http://127.0.0.1:<port>
```

## Grading

`benchmarks/run.ts` auto-ingests `requests.http` with zero `--domain` flag (verifying `gate=pass`, `BRIDGE_FORMAT_WARNING` on skipped `DELETE`, and zero `BENCH_HTTP_SECRET` leakage), plus strict `openapi-strict.yaml`, and evaluates 8 subtle HTTP-200 mutants (`httpfile-missing-key`, `httpfile-nested-type-drift`, `httpfile-subset-value-drift`, `httpfile-wrong-content-type-html`, `schema-invalid-uuid-format`, `schema-invalid-date-format`, `schema-additional-property-leak`, `schema-duplicate-unique-items`).
