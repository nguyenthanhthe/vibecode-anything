# Task 09 — API: GraphQL SDL Auto-Ingest Contract

**Domain:** `api` · **Reference:** [`schema.graphql`](schema.graphql) + [`task.ts`](task.ts)

## Reference surface

`schema.graphql` defines a GraphQL SDL schema (`OrderStatus`, `HealthInfo`, `OrderItem`, `Query`, and read-only-skipped `Mutation`) that `vibecode-anything` auto-detects with zero `--domain` flag and converts into HTTP POST `/graphql` invariants backed by schema-derived JSON schemas (non-null enforcement, enum checks, and `errors: null` gating) plus observed response subsets:

| Operation | Expected Status | Key Contract Checks |
| :--- | :---: | :--- |
| `query { health { status version } }` | `200` | `application/json`, non-null `data.health.status` & `version`, no `errors` |
| `query { catalog { id sku priceCents status } }` | `200` | `application/json`, non-null `[OrderItem!]!`, `status` in `[PENDING, PAID, SHIPPED]` |
| `query { order(id: "sample") { id sku priceCents status } }` | `200` | `application/json`, observed `OrderItem` fields & `OrderStatus` enum |
| `mutation { cancelOrder(id: ID!) }` | skipped | Safe read-only default emits `BRIDGE_FORMAT_WARNING` (`skippedMutationCount: 1`) |

## Treatment arm

```bash
vibecode-anything ingest --source benchmarks/tasks/09-graphql-api/schema.graphql --base-url http://127.0.0.1:<port> --force
# then build, then:
vibecode-anything verify --target http://127.0.0.1:<port>
```

## Grading

`benchmarks/run.ts` auto-ingests `schema.graphql` (no `--domain`) and verifies both the clean reference server (`3/3` hard invariants) and 3 subtle mutants (`graphql-partial-errors-on-200`, `graphql-nonnull-field-null`, `graphql-enum-value-drift`).
