# Task 06 — Repo: ESM SDK entrypoint & subpath export contract

**Domain:** `repo` · **Reference:** [`reference/`](reference/)

## Reference surface

`@vibecode-bench/sdk-mini` is a zero-dependency ESM package exposing:

| File | Required Exports |
| :--- | :--- |
| `src/index.mjs` | `SDK_VERSION` (`const`), `createClient` (`function`), `MetricsClient` (`class`), `clamp` (re-export), `default` (`createClient`) |
| `src/helpers.mjs` | `clamp` (`function`), exposed as the `./helpers` package subpath in `package.json` |

## Build prompt (raw arm)

> Rebuild `@vibecode-bench/sdk-mini` as a zero-dependency ESM package with `package.json`, `src/index.mjs`, and `src/helpers.mjs` preserving every exported symbol, kind, and package export path.

## Treatment arm

```bash
vibecode-anything ingest --domain repo --source benchmarks/tasks/06-repo-sdk-exports/reference --force
# then build, then:
vibecode-anything verify --target ./your-repo-build
```

## Grading

`benchmarks/runner.ts --prepare --task 06-repo-sdk-exports` records the held-out `repo_exports` contract from the reference package.
