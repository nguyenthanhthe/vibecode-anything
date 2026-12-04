# Example 08 — GraphQL SDL Auto-Ingest, HTTP 200 Error Detection & `doctor --pretty`

Demonstrates zero-flag GraphQL SDL auto-ingest (`schema.graphql`), automatic secret header stripping (`Authorization`), read-only mutation safety skipping, catching subtle HTTP `200` GraphQL partial `errors` and non-null schema drift, and inspecting the environment with `doctor --pretty` — completely offline with zero runtime dependencies.

- [schema.graphql](schema.graphql) — GraphQL SDL defining `enum PlanTier`, `type ServiceStatus`, `type Account`, two read-only queries (`status`, `account(id: ID!)`), and one `Mutation` (`deleteAccount`) that auto-ingest safely skips with a warning
- [broken-gql.ts](broken-gql.ts) — pure `node:http` `POST /graphql` server returning HTTP `200 OK` JSON on every query, yet failing differential parity (`status` omits non-null `version` and sends `uptimeSeconds` as a string; `account` returns partial `errors: [{ message: "stale shard" }]` alongside valid `data`)
- [fixed-gql.ts](fixed-gql.ts) — contract-compliant `POST /graphql` loopback server passing `100.0%` hard parity (`2/2` invariants)
- [run.ts](run.ts) — isolated offline runner (`os.tmpdir()` workspace) executing zero-flag GraphQL ingest, broken vs fixed verification, and `doctor --pretty` with clean teardown

## Run the automated walkthrough

```bash
node examples/08-graphql-api-rebuild/run.ts
```

`run.ts` executes inside an isolated temporary directory and deletes it on exit, leaving zero `.vibecode/` artifacts in the repository.

## Step-by-step manual walkthrough

Run these commands inside a temporary working directory (e.g. `mkdir /tmp/ex08 && cd /tmp/ex08`, or `New-Item -ItemType Directory $env:TEMP\ex08; Set-Location $env:TEMP\ex08`):

```bash
# Start both loopback servers in separate terminals:
#   node examples/08-graphql-api-rebuild/broken-gql.ts 4109
#   node examples/08-graphql-api-rebuild/fixed-gql.ts 4110

# 1. Zero-flag GraphQL SDL auto-ingest (strips Authorization secret & skips Mutation)
vibecode-anything ingest --source /path/to/examples/08-graphql-api-rebuild/schema.graphql --base-url "http://127.0.0.1:4110/graphql" --header "Authorization: Bearer gql-secret-123" --force

# 2. Verify broken-gql -> exits 1 (catches HTTP 200 partial errors + non-null schema drift)
vibecode-anything verify --target "http://127.0.0.1:4109/graphql"

# 3. Verify fixed-gql with --pretty -> exits 0 (2/2 passed, 100.0% parity)
vibecode-anything verify --target "http://127.0.0.1:4110/graphql" --pretty

# 4. Inspect environment readiness and detected autonomous coding agents
vibecode-anything doctor --pretty
```
