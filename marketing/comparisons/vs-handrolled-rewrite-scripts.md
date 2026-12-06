# Comparison: `vibecode-anything` vs. Hand-Rolled Rewrite Scripts & Ad-Hoc Migration Harnesses

Reproduce automated discovery, SHA-256 baseline locking, parallel `--plugin` verification, and `128 / 128` behavioral regression detection directly on `origin/master` (`v0.5.0`, `Node.js >= 20`, `0 runtime dependencies`):

```bash
node examples/10-discover-refactor-lock/run.ts
node examples/plugins-parallel-gauntlet/run.ts
node benchmarks/run.ts
```

Across the `18`-task, `80`-invariant, `9`-category benchmark (`node benchmarks/run.ts`), `vibecode-anything` catches **`128 / 128` (`100.0%`)** subtle behavioral mutants vs **`0 / 128` (`0.0%`)** for a naive smoke suite.

![Discover, Lock, Merge & Plugin SDK architecture](../../assets/discover-lock-plugin-pipeline.svg)

---

## 1. Side-by-Side Comparison (`origin/master` `v0.5.0`)

| Engineering Axis | Hand-Rolled Bash / Python Rewrite Scripts | Ad-Hoc Jest / Pytest Migration Harnesses | `vibecode-anything` (`origin/master` `v0.5.0`) |
| :--- | :--- | :--- | :--- |
| **Baseline discovery** | Manual `curl` lists and hardcoded CLI commands | Manually curated fixture files per endpoint | **`discover`** inspects frameworks, routes, CLI bins, and `10` API spec/trace formats (`6` depth / `500` files / `1 MiB`; `ingest` supports `11` including `curl`) without leaking `.env` |
| **Tamper & holdout integrity** | Golden files committed alongside agent-editable code | Shared test directory where agents can weaken assertions | **`lock --strict`** seals `~/.vibecode-vault/` holdouts + `.vibecode/lock.json` SHA-256 (`lock --check` exits `1` `[TAMPERED]`, `0` on clean refactors) |
| **Multi-domain composition** | Separate scripts for HTTP, CLI, DOM, and screenshots | Disconnected test runners with inconsistent reporting | **`merge --with ... --dry-run --pretty`** + SDK `mergeContracts` / `diffContracts` / `renderContractDiffMarkdown(diff)` across `8` core domains |
| **Custom checks & parallelism** | Sequential `for` loops or fragile background `&` jobs | Custom worker setup per project | **`--plugin <file.mjs>` + `--concurrency 1-8`** (`loadLocalPlugins`, 10s timeout, path escape block, deterministic invariant order) |
| **Subtle mutant detection** | Often status-code or string-prefix smoke checks (`0 / 128`) | Tests only the edge cases a developer remembered to write | **`128 / 128` (`100.0%`)** vs **`0 / 128` (`0.0%`)** naive baseline + `lint --strength` & `STUB_CONSTANT_OUTPUT` detection |
| **Footprint & portability** | Project-specific glue scripts and `jq`/Python deps | Node/Python package trees per target repo | **`0 runtime dependencies`** (`Node.js >= 20`, `31` CLI subcommands, `10` stdio MCP tools, `12` zero-dep exporters) |

---

## 2. Why Ad-Hoc Rewrite Harnesses Miss Regressions

1. **Silent Assertion Erosion During Refactors:** When an engineer or coding agent edits a shared helper test suite to "make the build green," standard test runners still exit `0`. `vibecode-anything lock --check` compares `canonicalContractSha256` against `.vibecode/lock.json` so source-only edits (`sourceChanged: true`) pass while contract edits exit `1` (`[TAMPERED]`).
2. **Shallow Status-Code & Exit-Code Checks:** Hand-rolled scripts commonly check `exit 0` or `HTTP 200`, missing exit-`0` math drops, query-filter leaks, missing JSON leaves, and CSS layout collapse—the exact `128 / 128` mutants caught in `node benchmarks/run.ts`.
3. **Unsafe Extension & Drift:** Ad-hoc shell helpers rarely enforce plugin path containment (`../../evil.mjs` -> exit `2` `CONFIG_INVALID`), per-plugin timeouts (`DEFAULT_PLUGIN_TIMEOUT_MS = 10_000`), or deterministic invariant ordering under `--concurrency 4`.
4. **Throwaway Verification Artifacts:** Hand-written scripts stay tied to one migration. `vibecode-anything` compiles locked contracts into `12` zero-dep exporters (`export-tests`, `export-openapi`, `export-http`, `export-client`, `export-ci`, etc.) and `writeHtmlReport(process.cwd(), { contract, report })`.

---

## When vibecode-anything Does Not Fit (Prerequisites)

Do not replace custom migration scripts with `vibecode-anything` when:

1. **No reference binary, staging endpoint, or API spec exists:** Differential verification requires an observable baseline (legacy CLI, live service, OpenAPI/GraphQL/HAR/Postman spec, or reference media). Purely net-new business rules with no baseline still require unit tests.
2. **You are benchmarking micro-kernel latencies or distributed database consensus:** `vibecode-anything` focuses on contract parity across `8` domains (`cli`, `web`, `image`, `video`, `api`, `repo`, `test`, `android`), not Jepsen-style fault-injection clusters or nanosecond profiler harnesses.
3. **Runtime & optional adapter prerequisites:** `vibecode-anything` requires **`Node.js >= 20.0.0`** (`0 runtime dependencies` in `package.json`). Optional external adapters (`playwright` for headless DOM/viewport rendering, `ffmpeg`/`ffprobe` for video frame extraction, `sharp` for native image decoding, `adb` for Android) fall back cleanly to built-in Node mechanisms (HTTP fetch, PNG keyframe directories, pure-Node PNG codec), though full browser rendering and video transcoding require installing those adapters.

See also: [Discover, Lock, Merge & Plugins Guide](../guides/discover-lock-merge-and-plugins.md) · [Legacy Rewrite & Migration Launch Kit](../launches/legacy-rewrite-migration-kit.md) · [vs. Self-Written Workspace Tests](vs-self-written-tests.md) · [Marketing & Distribution Index](../README.md).
