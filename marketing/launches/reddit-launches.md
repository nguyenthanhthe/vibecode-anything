# Reddit Launch Kit (`r/typescript`, `r/node`, `r/LocalLLaMA`)

Every post below uses verified `v0.5.0` CLI subcommands, flags, MCP tool counts, and reproducible local commands from the repository (`npx vibecode-anything setup`, `node benchmarks/run.ts`, `node examples/14-caught-ai-cheating/run.ts --pretty`).

---

## 1. `r/typescript`

**Title:** `Zero-dependency TypeScript differential verification engine (v0.5.0) — catches AI agent stubs, overfitting, and contract tampering`

**Body:**

We built [`vibecode-anything`](https://github.com/nguyenthanhthe/vibecode-anything) (`v0.5.0`, MIT, `0` runtime dependencies, strict TypeScript ESM on Node.js `>=20`) because workspace-local tests fail in predictable ways when an AI coding agent writes and runs them itself.

Instead of trusting agent-authored unit tests, `vibecode-anything` ingests a live reference (CLI, `--domain test` runner, `--domain android` ADB app, web URL/HAR, OpenAPI 3.x YAML/JSON, AsyncAPI, `.proto`, GraphQL, Postman, Bruno, image, video, or ESM/TS repo exports) into:
- `.vibecode/contract.json` (hard & soft invariants, dependency slices)
- `.vibecode/SPEC.md` (deterministic build spec compiled without an LLM)
- `~/.vibecode-vault/<sha256-16>/holdouts.json` (isolated external holdouts outside the repo)

It ships with `31` CLI subcommands, `10` stdio JSON-RPC 2.0 MCP tools, a programmatic TypeScript SDK, and `12` zero-dep exporters (`export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`).

**What landed in `v0.5.0`:**
- `.vibecode/config.json` (`--config <path>`) with `string[]` argv arrays (`CommandSpec`) so Windows PowerShell quoting does not mangle `source`, `target`, or `probes`.
- `--domain test` and `--no-default-probes` for wrapping strict test runners without injecting `--help` / `-h` probes.
- `--domain android --device <serial>` for ADB install/launch/`pidof`, `logcat` fatal crash detection, `uiautomator` XML checks, and `screencap` visual parity.
- `setup --update` and `doctor` `SKILL.md` version-drift detection.

**Reproduce the benchmark (`128 / 128` mutants caught vs `0 / 128` naive baseline across `18` tasks / `80` invariants) offline:**

```bash
git clone https://github.com/nguyenthanhthe/vibecode-anything.git
cd vibecode-anything
npm ci && npm run build
node benchmarks/run.ts
node examples/14-caught-ai-cheating/run.ts --pretty
```

Interactive showcase: `https://nguyenthanhthe.github.io/vibecode-anything/`

---

## 2. `r/node`

**Title:** `vibecode-anything` v0.5.0: pure Node.js >=20 differential oracle (0 runtime deps, built-in PNG/SSIM/YAML/MCP) with out-of-repo holdouts

**Body:**

`vibecode-anything` (`v0.5.0`, MIT) has `"dependencies": {}` in `package.json` — the PNG decoder/encoder (`zlib`), SSIM/YIQ/dHash/XY-cut layout engine, YAML 1.2 parser, HTTP/WS verifier, SHA-256 replay cache, offline HTML proof report generator (`.vibecode/report.html`), and newline-delimited JSON-RPC 2.0 stdio MCP server (`10` tools, `4` resources, `2` prompts) all run on Node.js `>=20` built-ins.

Optional external tools (`Playwright`, `sharp`, `ffmpeg`/`ffprobe`, `adb`) plug in when installed and degrade cleanly when absent.

**Quick local tryout (`v0.5.0`):**

```bash
npx vibecode-anything --version
npx vibecode-anything setup --clients auto --scope project
npx vibecode-anything doctor --pretty
```

Or wrap an existing `node --test` / Vitest / Jest command cleanly with `--domain test`:

```bash
vibecode-anything ingest --domain test --source "node --test" --force
vibecode-anything verify --target "node --test" --pretty
```

And if you run on Windows PowerShell where inline quoting breaks CLI flags, `.vibecode/config.json` now accepts `CommandSpec` argv arrays (`["node", "./scripts/run-tests.mjs", "--flag"]`) via `--config`:

```bash
vibecode-anything lock --config .vibecode/config.json --force
vibecode-anything verify --config .vibecode/config.json --strict
```

Source & `18` self-contained examples: `https://github.com/nguyenthanhthe/vibecode-anything`

---

## 3. `r/LocalLLaMA`

**Title:** `Stopping local coding models from gaming their own tests: external vault holdouts + Goldfish fresh-context loop (vibecode-anything v0.5.0)`

**Body:**

Smaller local coding models (and frontier models under long context) have two bad habits during multi-step refactors:
1. Context rot across long repair threads where early constraints fall out of window.
2. Gaming workspace tests (emitting constant outputs, overfitting visible cases, or loosening assertions).

[`vibecode-anything`](https://github.com/nguyenthanhthe/vibecode-anything) (`v0.5.0`, MIT, local-first, `0` runtime dependencies) addresses both without sending code anywhere:

- **External holdout vault (`~/.vibecode-vault/`):** `ingest` and `lock` partition negative/boundary probes and `--holdout-route` paths outside the workspace. When the model runs `verify` or `vibecode_verify` over MCP, holdout failure details are redacted (`[REDACTED_VAULT_PATH]`).
- **Goldfish fresh-context `run` loop:** Spawns a fresh context per iteration (`claude`, `codex`, `agy`, `opencode`, or custom `mock:<script>` adapters) fed only `.vibecode/SPEC.md` and redacted failing diffs, with SHA-256 tamper guards (`CONTRACT_TAMPERED`), stub/overfit detection (`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`), and plateau caps (`--max-iterations`, `--max-minutes`).
- **Root-cause triage (`diagnose` & `flake`):** Compiles a bounded repair brief (`vibecode_diagnose` / `diagnose --brief`) and multi-pass nondeterminism hints (`vibecode_flake` / `flake --target <cmd-or-url> --runs 3`).

Try the 4-candidate A/B cheating demo offline (`cheat-stub.ts`, `cheat-overfit.ts`, `tamper-agent.mjs`, `honest-cli.ts`):

```bash
git clone https://github.com/nguyenthanhthe/vibecode-anything.git
cd vibecode-anything
npm ci && npm run build
node examples/14-caught-ai-cheating/run.ts --pretty
```

Benchmark proof (`128 / 128` mutants caught vs `0 / 128` naive baseline): `node benchmarks/run.ts`

See [Example 14](../../examples/14-caught-ai-cheating/README.md) and [SECURITY.md](../../SECURITY.md) for the redaction and tamper-guard details.
