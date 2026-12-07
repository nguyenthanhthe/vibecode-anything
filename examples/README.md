# Offline Examples (`v0.6.0`)

Five self-contained offline walkthroughs that run inside isolated `os.tmpdir()` directories (and isolated `VIBECODE_VAULT_DIR` vaults) and clean up on exit — leaving zero `.vibecode/` residue in the repository.

Build first (`npm run build`), then run any example directly with Node `>=20`:

| Example | Domain | What It Demonstrates | Command |
| :--- | :--- | :--- | :--- |
| [`01-cli-rebuild`](01-cli-rebuild/README.md) | CLI | `invoice-cli` stdin/arg golden probes catching subtle calculation drift (`qty * unitPrice`) | `node examples/01-cli-rebuild/run.ts` |
| [`03-gron-cli-rebuild`](03-gron-cli-rebuild/README.md) | CLI | `gron`-compatible CLI with external vault holdouts, deterministic `SPEC.md`, and `--strict` parity | `node examples/03-gron-cli-rebuild/run.ts` |
| [`04-autonomous-run-loop`](04-autonomous-run-loop/README.md) | CLI / `run` | Closed-loop Goldfish fresh-context iteration (`mock:` adapter) converging from fail to 100% parity | `node examples/04-autonomous-run-loop/run.ts` |
| [`05-openapi-yaml-rebuild`](05-openapi-yaml-rebuild/README.md) | API | Zero-dep OpenAPI 3.0.3 `.yaml` ingest (`$ref` + `allOf`), `--pretty` verify, and `diagnose --brief` | `node examples/05-openapi-yaml-rebuild/run.ts` |
| [`14-caught-ai-cheating`](14-caught-ai-cheating/README.md) | Anti-Cheat | A/B proof (`rate-cli`): naive 4/4 smoke tests fooled vs oracle catching stub, overfit & tamper | `node examples/14-caught-ai-cheating/run.ts --pretty` |

For **12 real pinned open-source repository demos** across CLI, MCP, HTTP/SSE/WebSocket API, and Web UI (`24/24` passing on `v0.6.0`), see [`demos/README.md`](../demos/README.md).
