# Task 07 — API: OpenAPI 3.0.3 YAML Spec Contract

**Domain:** `api` · **Reference:** [`petstore.yaml`](petstore.yaml) + [`task.ts`](task.ts)

## Reference surface

`petstore.yaml` defines an OpenAPI 3.0.3 YAML service with `$ref` schemas, nested object validation (`owner`, `meta`), `required` arrays, `enum` constraints, query parameters, `application/json` content-type expectations, and a structured `404` error path:

| Endpoint | Expected Status | Key Contract Checks |
| :--- | :---: | :--- |
| `GET /pets?status=available` | `200` | `application/json`, `PetListResponse` (`statusFilter`, `count`, `items[].owner`, `items[].meta`) |
| `GET /pets/1` | `200` | `application/json`, `Pet` (`status` enum `[available, pending, sold]`, required `owner.handle`, numeric `meta.rating`) |
| `GET /pets/999` | `404` | `application/json`, `ErrorResponse` (`code: "NOT_FOUND"`, `message`) |

## Treatment arm

```bash
vibecode-anything ingest --source benchmarks/tasks/07-openapi-yaml-api/petstore.yaml --offline --force
# then build, then:
vibecode-anything verify --target http://127.0.0.1:<port>
```

## Grading

`benchmarks/run.ts` synthesizes the contract directly from `petstore.yaml` and verifies both the clean reference server and 4 subtle mutants (`yaml-api-nested-type-mismatch`, `yaml-api-missing-nested-required`, `yaml-api-enum-drift`, `yaml-api-wrong-content-type`).
