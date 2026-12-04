# Task 08 — API: Postman Collection v2.1 Auto-Ingest Contract

**Domain:** `api` · **Reference:** [`collection.postman_collection.json`](collection.postman_collection.json) + [`task.ts`](task.ts)

## Reference surface

`collection.postman_collection.json` defines a Postman Collection v2.1.0 (`Catalog` folder) that `vibecode-anything` auto-detects with zero `--domain` flag and converts into HTTP invariants backed by saved 200 JSON response schemas and subset checks:

| Endpoint | Expected Status | Key Contract Checks |
| :--- | :---: | :--- |
| `GET /v1/health` | `200` | `application/json`, `{ ok: true, service: "catalog", version: "2.1.0" }` |
| `GET /v1/catalog?active=true` | `200` | `application/json`, required `status`, `currency`, `items[].priceCents` (integer) + subset `status: "active"` |

## Treatment arm

```bash
vibecode-anything ingest --source benchmarks/tasks/08-postman-collection-api/collection.postman_collection.json --force
# then build, then:
vibecode-anything verify --target http://127.0.0.1:<port>
```

## Grading

`benchmarks/run.ts` auto-ingests `collection.postman_collection.json` (no `--domain`) and verifies both the clean reference server and 3 subtle mutants (`postman-array-item-type-drift`, `postman-missing-saved-field`, `postman-wrong-subset-status`).
