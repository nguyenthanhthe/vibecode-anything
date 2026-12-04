# Task 11 — API: Insomnia v4 YAML & Bruno (`.bru`) Collections

**Domain:** `api` · **Reference:** [`insomnia-export.yaml`](insomnia-export.yaml) + [`bruno/`](bruno) + [`task.ts`](task.ts)

## Reference surface

`insomnia-export.yaml` defines an Insomnia v4 YAML workspace with base environment variable interpolation (`{{ _.region }}`), secret redaction (`BENCH_INSOMNIA_SECRET` in `Authorization` header & `token` query parameter), and a read-only skip on `DELETE /v1/flags/flg-1`. `bruno/` defines a Bruno collection directory (`bruno.json`, `environments/local.bru`, `list-deployments.bru`, `query-release.bru`, `delete-deployment.bru`) with `vars:secret` & `auth:bearer` redaction (`BENCH_BRUNO_SECRET`), query parameter filtering, a read-only GraphQL `query` over `POST /graphql`, and a read-only skip on `DELETE /v1/deployments/dep-1`:

| Source | Endpoint | Expected Status | Key Contract Checks |
| :--- | :--- | :---: | :--- |
| Insomnia YAML | `GET /v1/health` | `200` | `application/json`, `{ ok: true, service: "release-flags", version: "1.0.0" }` |
| Insomnia YAML | `GET /v1/flags?region=us-east` | `200` | `application/json`, `status: "active"`, nested `config.owner: "platform"`, `config.rolloutPercent: 100` |
| Insomnia YAML | `DELETE /v1/flags/flg-1` | skipped | Safely skipped in default read-only mode with `BRIDGE_FORMAT_WARNING` |
| Bruno `.bru` | `GET /v1/deployments?env=prod` | `200` | `application/json`, `env: "prod"`, `count: 1`, `items` filtered strictly to `prod` |
| Bruno `.bru` | `POST /graphql` (`GetRelease`) | `200` | `application/json`, `data.release.channel: "stable"`, `data.release.healthy: true` |
| Bruno `.bru` | `DELETE /v1/deployments/dep-1` | skipped | Safely skipped in default read-only mode with `BRIDGE_FORMAT_WARNING` |

## Treatment arm

```bash
vibecode-anything ingest --source benchmarks/tasks/11-bruno-insomnia-export/insomnia-export.yaml --base-url http://127.0.0.1:<port> --force
# or Bruno collection directory:
vibecode-anything ingest --source benchmarks/tasks/11-bruno-insomnia-export/bruno --base-url http://127.0.0.1:<port> --force
# then build, then:
vibecode-anything verify --target http://127.0.0.1:<port>
```

## Grading

`benchmarks/run.ts` auto-ingests both `insomnia-export.yaml` and `bruno/` with zero `--domain` flag (verifying `gate=pass`, `BRIDGE_FORMAT_WARNING` on skipped `DELETE` requests, and zero `BENCH_INSOMNIA_SECRET` / `BENCH_BRUNO_SECRET` leakage), and evaluates 4 subtle HTTP-200 JSON mutants (`insomnia-enum-status-drift`, `insomnia-missing-nested-key`, `bruno-query-filter-ignored`, `bruno-graphql-partial-errors`).
