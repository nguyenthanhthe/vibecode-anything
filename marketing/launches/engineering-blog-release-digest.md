# Engineering Release Digest: `vibecode-anything` `v0.5.0` (`origin/master`)

Reproduce the full `v0.5.0` verification loop locally in under a minute (`Node.js >= 20`, `0 runtime dependencies`):

```bash
npx vibecode-anything setup
node examples/12-mock-server-http-export/run.ts
node examples/14-caught-ai-cheating/run.ts --pretty
node benchmarks/run.ts
```

![API ingestors, deterministic mock, and lint --strength diagram](../../assets/api-mock-and-lint-strength.svg)

---

## 1. What `v0.5.0` Ships on `origin/master`

`vibecode-anything v0.5.0` is a deterministic differential verification oracle and contract compiler built exclusively on Node.js `>= 20` built-ins (`"dependencies": {}` — **`0 runtime dependencies`**):

- **Core Surface:** `31` CLI subcommands, `10` stdio MCP tools (`4` resources, `2` prompts), `8` core domains (`cli`, `web`, `image`, `video`, `api`, `repo`, `test`, `android`), and `12` zero-dep exporters (`export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`).
- **11 API Ingestion Formats (`vibecode-anything ingest`):** OpenAPI 3.x / Swagger, AsyncAPI (`examples/17-docs-asyncapi-export/run.ts`), Protobuf (`examples/18-proto-ci-export/run.ts`), OpenRPC, GraphQL SDL / Introspection (`examples/15-graphql-mcp-export/run.ts`), Postman v2.1, Insomnia v4, Bruno, cURL, `.http`/`.rest`, and W3C HAR 1.2 (`--from-har`), plus `merge --with` for cross-domain contracts.
- **Holdout-Safe `mock` Server:** `vibecode-anything mock --port 0 --dry-run --pretty` compiles visible `http` and `web_route` invariants onto `127.0.0.1` (`excludedHoldoutCount`, `skippedIds`, structured `404 not_found`, automatic header/query/vault scrubbing, and SDK `startContractMockServer(contract, { host, port, strictQuery })`).
- **Static `lint --strength` & `doctor`:** `vibecode-anything lint --strength --strict --pretty` runs `12` static checks (`6` errors, `6` warnings) plus a `0..100` A–F mutation strength score with a redacted `<= 2000`-char `hardeningBrief`; `vibecode-anything doctor --scope project --pretty` audits `7` environment capabilities (`node >= 20`, `playwright`, `ffmpeg`, `sharp`, `rea`, `cli-anything`, `mcp` across `7` clients) and `4` agent CLIs.
- **Multi-Domain & CI Gates:** `--target-map`, 4-variant `--var` scrubbing, `http_workflow` / `http_stream` / `ws_protocol`, `perf_budget` + `status --trends`, `--mode reskin` WCAG contrast, `--affected` / `watch --smart`, `run` fresh-context Goldfish convergence, and `nguyenthanhthe/vibecode-anything@v0.4.0` PR gates (`--sarif`, `--junit`, `--badge`, `--markdown`).

---

## 2. Verified `v0.5.0` Benchmark Proof (`node benchmarks/run.ts`)

Across **`18` tasks** and **`80` invariants**, `vibecode-anything` catches **`128 / 128` (`100.0%`)** subtle behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite:

| Benchmark Category | Injected Mutants | Naive Baseline Caught | `vibecode-anything` Oracle Caught |
| :--- | :--- | :--- | :--- |
| `api` (HTTP / OpenAPI / workflows / streams) | `58` | `0 / 58 (0.0%)` | **`58 / 58 (100.0%)`** |
| `anticheat` (constant stubs, silent drops, tampering) | `19` | `0 / 19 (0.0%)` | **`19 / 19 (100.0%)`** |
| `cli` (exit codes, stdout/stderr, JSON leaves, fs diffs) | `15` | `0 / 15 (0.0%)` | **`15 / 15 (100.0%)`** |
| `web` (DOM structure, UI states, responsive viewports) | `12` | `0 / 12 (0.0%)` | **`12 / 12 (100.0%)`** |
| `holdout` (out-of-repo `~/.vibecode-vault/` sealing) | `6` | `0 / 6 (0.0%)` | **`6 / 6 (100.0%)`** |
| `image` (SSIM, XY-Cut layout IoU, WCAG contrast) | `5` | `0 / 5 (0.0%)` | **`5 / 5 (100.0%)`** |
| `video` (keyframes, monotonic timeline, scene delta) | `5` | `0 / 5 (0.0%)` | **`5 / 5 (100.0%)`** |
| `repo` (required files, symbol exports, graph checks) | `5` | `0 / 5 (0.0%)` | **`5 / 5 (100.0%)`** |
| `sandbox` (symlink escapes, secret scrubbing, path guards) | `3` | `0 / 3 (0.0%)` | **`3 / 3 (100.0%)`** |
| **Total (`9` categories)** | **`128`** | **`0 / 128 (0.0%)`** | **`128 / 128 (100.0%)`** |

Explore the full pipeline in [API Ingestors, Mock Sandbox & Lint Strength Guide](../guides/api-ingestors-mock-and-lint.md), [vs. WireMock & Stoplight Prism](../comparisons/vs-wiremock-and-prism.md), [CI Parity Gates & Exporters Playbook](../guides/ci-parity-and-exporters-playbook.md), or the [Marketing & Distribution Index](../README.md).
