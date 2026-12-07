# Agent Prompt Pack: Claude Code, Cursor, Antigravity & Codex (`v0.5.0`)

Register the zero-dependency `vibecode-anything` stdio MCP server and `SKILL.md`, inspect the workspace, and run strict verification (`origin/master` `v0.5.0`, `0` runtime dependencies):

```bash
npx vibecode-anything setup
vibecode-anything discover
vibecode-anything verify --strict
```

Use these copy-ready prompts and rules across **Claude Code**, **Cursor**, **Antigravity**, and **Codex** to keep contracts tamper-locked, holdouts out of the repo (`~/.vibecode-vault/`), and agent repair iterations compact.

---

## 1. Exact MCP & CLI Boundary Rules (`src/mcp/server.ts` + `src/cli.ts`)

Include these ground-truth constraints in your agent rules file (`CLAUDE.md`, `.cursor/rules`, `GEMINI.md`, or `AGENTS.md`):

- **Exact MCP surface (`10` tools, `4` resources, `2` prompts):**
  - **Tools (`10`):** `vibecode_discover`, `vibecode_lock`, `vibecode_ingest`, `vibecode_verify`, `vibecode_status`, `vibecode_diff`, `vibecode_doctor`, `vibecode_diagnose`, `vibecode_flake`, `vibecode_report`.
  - **Resources (`4`):** `vibecode://contract`, `vibecode://spec`, `vibecode://last-report`, `vibecode://report`.
  - **Prompts (`2`):** `vibecode_rebuild_slice`, `vibecode_fix_failures`.
- **`vibecode_verify` keys:** Pass `vars?` (for `{{vars.KEY}}` secret substitution) and `skipFixtures?`. Do not pass `runtimeVars` or `noFixtures` over MCP; `additionalProperties: false` rejects unknown keys.
- **`--config` scope:** Only `lock`, `ingest`, and `verify` load `--config <path>` / `.vibecode/config.json` (never pass `--config` to `init`).
- **`flake` target requirement:** On `origin/master`, always pass `--target <cmd-or-url>` or `--target-map <json>` to the `flake` subcommand (for example `vibecode-anything flake --target "node ./dist/cli.js" --runs 3`).
- **CLI-only flags:** `--plugin` and `--allow-fixture-commands` are intentionally CLI-only (`vibecode-anything verify --target "node ./dist/cli.js" --allow-fixture-commands`).

---

## 2. Prompt 1: Brownfield Refactor Lock (`discover` -> `lock` -> `verify --strict` -> `lock --check`)

Use before refactoring an existing CLI, API, test suite, or service across **Claude Code**, **Cursor**, **Antigravity**, or **Codex**:

```text
Before editing application code, lock the existing behavior with vibecode-anything:
1. Run `vibecode-anything discover` (or MCP `vibecode_discover`) to identify frameworks, routes, and specs.
2. Run `vibecode-anything lock --source "<ref-cmd-or-spec>" --domain <cli|api|web|test|repo> --strict` (or `vibecode_lock`) to write `.vibecode/contract.json`, `.vibecode/SPEC.md`, `.vibecode/lock.json`, and external `~/.vibecode-vault/` holdouts.
3. Never edit `.vibecode/contract.json`, `.vibecode/SPEC.md`, or `~/.vibecode-vault/`.
4. Implement the refactor cleanly, then verify with `vibecode-anything verify --target "<candidate>" --strict` (or `vibecode_verify` with `strict: true`).
5. Finish by running `vibecode-anything lock --check --pretty` and `vibecode-anything lint --strength --strict --pretty`.
```

---

## 3. Prompt 2: Goldfish Fresh-Context Remediation (`diagnose --brief` -> `vibecode_fix_failures` -> `verify --strict --cache`)

Use when a contract already exists and an agent needs to repair failing invariants without carrying stale chat history:

```text
Work in fresh-context ("Goldfish") mode against the locked `.vibecode/SPEC.md` and `.vibecode/contract.json`:
1. Call MCP `vibecode_diagnose` (`briefOnly: true`) or run `vibecode-anything diagnose --brief` to fetch compact failure signals and 3x3 visual heatmaps.
2. Request MCP prompt `vibecode_fix_failures` (or read `vibecode://spec` if full section context is missing). Do not attempt to read `~/.vibecode-vault/` holdouts; treat `[REDACTED_VAULT_PATH]` failures as generalized edge-case signals.
3. Patch the root cause in source files only (never alter `.vibecode/contract.json` or `.vibecode/SPEC.md`).
4. Re-verify with `vibecode-anything verify --target "<candidate>" --strict --cache` (or `vibecode_verify` with `strict: true`, `useCache: true`, and `affected: true` during rapid edits).
5. If outputs oscillate across runs, run `vibecode-anything flake --target "<candidate>" --runs 3 --strict` (or `vibecode_flake`) to identify nondeterminism before finalizing.
```

---

## 4. Client-Specific Snippets

### Claude Code / Codex (CLI + MCP)

```bash
npx vibecode-anything setup --clients claude-code,codex --scope project
vibecode-anything doctor --strict --pretty
vibecode-anything run --target "node ./dist/app.js" --agent claude --max-iterations 5 --strict
```

### Cursor / Antigravity (MCP-First Loop)

```bash
npx vibecode-anything setup --clients cursor,antigravity --scope project --update
vibecode-anything verify --config .vibecode/config.json --strict --cache
vibecode-anything report --out .vibecode/report.html --badge .vibecode/parity.svg --markdown .vibecode/pr-summary.md --sarif .vibecode/parity.sarif --junit .vibecode/parity-junit.xml
```

See also: [MCP Agent Loop Playbook](./mcp-agent-loop-playbook.md) · [Brownfield Test Runner, Config & Android Quickstart](./brownfield-test-and-android-quickstart.md) · [CI Parity Gates & Exporters Playbook](./ci-parity-and-exporters-playbook.md).
