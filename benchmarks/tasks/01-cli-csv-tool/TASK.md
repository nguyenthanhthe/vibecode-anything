# Task 01 — CLI: CSV filter / stats / JSON converter

**Domain:** `cli` · **Reference:** [`reference.mjs`](reference.mjs)

## Reference behavior

`csv-tool` reads CSV from **stdin** and writes to stdout.

| Command | Behavior |
| :--- | :--- |
| `--help` / `-h` | Prints usage + command list, exit `0`. |
| `--version` | Prints `csv-tool 1.4.0`. |
| `filter --column <c> --equals <v>` | Prints the header plus rows where `<c> === <v>`. Unknown column → stderr + exit `2`. |
| `stats --column <c>` | Numeric column → single-line JSON `{column,count,min,max,mean}` (mean rounded to 4dp). Text column → `{column,count,distinct}`. |
| `json` | Prints the parsed CSV as a pretty JSON array of row objects. Empty stdin → stderr + exit `2`. |
| no args | Prints usage to **stdout**, exit `1`. |
| unknown command | stderr `csv-tool: unknown command "<cmd>"`, exit `1`. |

Rows are split on commas; cells are trimmed. This is intentionally a simple parser (no quoted-newline support).

## Build prompt (raw arm)

> Build a Node.js CLI `csv-tool` that reads CSV from stdin and supports `filter`, `stats`, and `json` subcommands exactly as described above. No dependencies. Match exit codes and stderr behavior.

## Treatment arm

```bash
vibecode-anything ingest --domain cli --source "node benchmarks/tasks/01-cli-csv-tool/reference.mjs" --force \
  --probe "filter --column status --equals done" --probe "stats --column amount" --probe "json"
# then build, then:
vibecode-anything verify --target "node ./your-build.mjs"
```

## Grading

`benchmarks/runner.mjs --prepare` records a held-out contract from the reference. Both arms are graded against **that** contract, never against a contract the agent can edit.
