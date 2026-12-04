# Contributing to `vibecode-anything`

Thank you for contributing to `vibecode-anything`! This repository is built to stay fast, deterministic, local-first, and easy to verify on every commit.

## Core Engineering Rules

1. **Zero runtime dependencies (`dependencies: {}`):**
   Everything shipped in `dist/` runs strictly on Node.js `>=20` built-ins. Optional adapters (`Playwright`, `sharp`, `ffmpeg`/`ffprobe`) are dynamically detected and must degrade cleanly with `ADAPTER_MISSING` hints when absent.
2. **100% strict, erasable TypeScript (`7.0.2`):**
   - `src/` compiles cleanly with `strict: true` (`tsconfig.json`).
   - `test/`, `benchmarks/`, and `examples/` run natively under Node's type stripping and must satisfy `tsconfig.check.json` (`erasableSyntaxOnly: true` — avoid `enum`, `namespace`, and constructor parameter properties).
3. **Cross-platform Windows + Linux safety:**
   - Never rely on POSIX-only shell commands in `src/` or `test/`.
   - Never invoke `.cmd` / `.bat` wrappers with `shell: true`; use `src/core/exec.ts` (`cmd.exe /d /s /c` + `windowsVerbatimArguments: true`) to avoid Node `DEP0190` warnings and quoting bugs.
4. **Offline & sandbox-safe tests:**
   - Unit and integration tests must run offline against local fixtures or loopback servers (`127.0.0.1`) inside `os.tmpdir()` and clean up after themselves.
   - Live optional-adapter tests (e.g., Chromium/Playwright) must auto-skip cleanly when the binary/package is absent.
5. **100% CLI / Docs / Skill parity:**
   - Every command and flag in `src/cli.ts` (`VALUE_FLAGS`, `BOOL_FLAGS`) must be documented in `README.md` (`## CLI Reference`) and `skills/vibecode-anything/SKILL.md` (which must remain `< 80` lines).
   - `test/examples-docs.test.ts` enforces this automatically.

## Local Development Setup

```bash
git clone https://github.com/nguyenthanhthe/vibecode-anything.git
cd vibecode-anything
npm install
npm run build
```

### Verification Commands

Run the full quality gate before opening a pull request:

```bash
# 1. Compile src/ -> dist/ and typecheck src/, test/, benchmarks/, examples/
npm run typecheck:all

# 2. Run the full test suite (includes CLI/README/SKILL parity & runnable examples)
npm test

# 3. Run the 6-domain / 9-category (18-task) differential benchmark suite (target: 128/128 subtle bugs caught)
npm run bench
```

On Windows PowerShell 5.1, separate commands with `;` rather than `&&`.

## Repository Layout

| Directory | Purpose |
| :--- | :--- |
| `src/cli.ts` | CLI entry point, argument parsing, and subcommand dispatch |
| `src/core/` | Contract schema, vault storage, spec writer, slices, watch, cache, anti-cheat, HTML report, exporters (`ci-export`, `client-codegen`, `docs-export`, `graphql-export`, `har-export`, `http-export`, `load-export`, `mcp-export`, `openapi-export`, `playwright-exporter`, `schema-export`, `server-export`, `test-exporter`), `mock-server`, closed-loop `run` |
| `src/ingestors/` | Reference probes (`cli`, `web`, `api`, `repo`, `image`, `video`, `trace`, `curl`, `graphql`, `http-file`, `api-collections`, `asyncapi`, `proto`, `openrpc`, `rea`/`cli-anything`) |
| `src/oracles/` | Differential verifiers and parity gate evaluators |
| `src/discovery/` | Project discovery, route extraction, and refactor safety lock (`discover`, `lock`) |
| `src/mcp/` | Newline-delimited JSON-RPC 2.0 stdio MCP server |
| `src/setup/` | Idempotent MCP + `SKILL.md` installer for coding agents |
| `test/` | Offline unit, integration, E2E, and docs-parity tests (`node --test`) |
| `examples/` | Self-contained runnable walkthroughs |
| `benchmarks/` | Mutation coverage benchmark & A/B evaluation runner |
| `skills/` | Concise agent skill definition (`SKILL.md`) |

## Pull Request Checklist

- [ ] No runtime dependencies added to `package.json` (`dependencies: {}`).
- [ ] `npm run typecheck:all` passes with `0` errors.
- [ ] `npm test` passes with `0` failures and leaves no `.vibecode/` artifacts in the repo.
- [ ] `npm run bench` maintains `128/128 (100.0%)` subtle-bug detection.
- [ ] New or changed CLI flags/commands are reflected in `README.md` and `skills/vibecode-anything/SKILL.md`.
- [ ] Security-sensitive paths (holdouts, headers, tokens, HTML output) preserve redaction and XSS escaping.
