# Playbook: Stdio MCP Agent Loop (`v0.5.0`)

Register `vibecode-anything` with your coding agent, verify environment health, and launch the zero-dependency JSON-RPC 2.0 stdio MCP server (`origin/master` `v0.5.0`, `0` runtime dependencies):

```bash
npx vibecode-anything setup
vibecode-anything doctor --strict --pretty
vibecode-anything mcp
```

Use `setup --update` to refresh `SKILL.md` and MCP registrations across all `7` supported coding clients (`claude-code`, `cursor`, `antigravity`, `codex`, `opencode`, `windsurf`, `cline`), or pass `--clients <list> --scope project|global --dry-run` to inspect changes before writing.

![vibecode-anything v0.5.0 Closed-Loop Differential Verification Architecture](../../assets/architecture-v05.svg)

---

## 1. Complete Stdio MCP Surface (`11` Tools, `4` Resources, `2` Prompts)

The stdio server (`src/mcp/server.ts`) speaks newline-delimited JSON-RPC 2.0 (`2025-06-18`, `2025-03-26`, `2024-11-05`) and enforces strict `additionalProperties: false` schema validation on every tool.

### All `11` MCP Tools

| Tool | Purpose | Key Input Parameters |
| :--- | :--- | :--- |
| `vibecode_discover` | Inspect workspace frameworks, routes, specs, entrypoints, and lock commands | `dir?`, `maxDepth?` (`0..12`), `maxFiles?` (`1..2000`) |
| `vibecode_lock` | Create `.vibecode/contract.json` + `SPEC.md` + `lock.json` + vault holdouts, or check tamper/drift | `check?`, `source?`, `domain?`, `target?`, `name?`, `force?`, `strict?`, `noSpec?`, `noVerify?`, `probes?`, `routes?`, `endpoints?`, `baseUrl?`, `headers?`, `storageState?`, `fsDiff?`, `crawlDepth?`, `holdoutRoutes?` |
| `vibecode_ingest` | Probe a reference or statically import tests (`fromTests`) into `.vibecode/contract.json` | `domain?`, `source?`, `name?`, `target?`, `force?`, `probes?`, `routes?`, `flow?`, `endpoints?`, `baseUrl?`, `sceneThreshold?`, `maxFrames?`, `noSpec?`, `crawlDepth?`, `holdoutRoutes?`, `crop?`, `env?`, `fsDiff?`, `headers?`, `storageState?`, `fromCommands?`, `fromHar?`, `fromTests?` |
| `vibecode_verify` | Run the differential oracle against a build target and write `.vibecode/last-report.json` | `target?`, `targets?`, `vars?`, `mode?` (`exact\|structural\|functional\|reskin`), `concurrency?` (`1..8`), `strict?`, `affected?`, `invariantIds?`, `sliceIds?`, `useCache?`, `noReport?`, `skipFixtures?`, `headers?`, `storageState?` |
| `vibecode_status` | Return contract counts, slice progress, last report summary, and optional trend analytics | `includeTrends?`, `trendWindow?` (`1..200`) |
| `vibecode_diff` | Inspect full diff/metrics for one visible invariant or compare against a baseline JSON report | `invariantId?`, `baselinePath?`, `strict?` |
| `vibecode_doctor` | Audit Node, Playwright, `ffmpeg`/`ffprobe`, `sharp`, agent CLIs, MCP registration, and `SKILL.md` drift | `scope?` (`project\|global`), `antigravityDir?`, `strict?` |
| `vibecode_diagnose` | Triage `.vibecode/last-report.json` with 3x3 pixel-diff heatmaps, bbox shifts, and compact `repairBrief` | `includeVisualHeatmap?`, `maxBriefChars?` (`200..20000`), `briefOnly?`, `includeStrength?` |
| `vibecode_flake` | Run sequential multi-pass verification (cache bypassed) to detect nondeterminism and suggest `normalize` rules | `target?`, `targets?`, `vars?`, `runs?` (`2..10`), `invariantIds?`, `sliceIds?`, `strict?`, `skipFixtures?`, `headers?`, `storageState?` |
| `vibecode_report` | Render zero-CDN HTML report, parity SVG badge, PR Markdown summary, SARIF 2.1.0, and JUnit XML | `outPath?`, `badgePath?`, `markdownPath?`, `sarifPath?`, `junitPath?`, `noReport?`, `label?` |
| `vibecode_compare` | Compare a live reference (`ref`) against a candidate target (`target` or `targets`) with zero `.vibecode/` residue unless `save=true` | `ref`, `target?`, `targets?`, `domain?`, `name?`, `probes?`, `noDefaultProbes?`, `routes?`, `crawlDepth?`, `holdoutRoutes?`, `endpoints?`, `baseUrl?`, `normalize?`, `mode?`, `wcagLevel?`, `concurrency?`, `strict?`, `save?`, `force?`, `noSpec?`, `noReport?`, `headers?`, `storageState?`, `vars?`, `device?`, `fsDiff?` |

### All `2` MCP Prompts

| Prompt | Arguments | Behavior |
| :--- | :--- | :--- |
| `vibecode_rebuild_slice` | `sliceId?` (optional), `target?` (optional) | Compiles a deterministic fresh-context rebuild prompt for the requested `sliceId` (or next incomplete slice) using `.vibecode/SPEC.md` and visible contract invariants. |
| `vibecode_fix_failures` | `target?` (optional) | Summarizes visible failing invariants, repro commands, and redacted holdout failure counts from `.vibecode/last-report.json` alongside `.vibecode/SPEC.md`. |

### All `4` MCP Resources

| Resource URI | MIME Type | Contents |
| :--- | :--- | :--- |
| `vibecode://contract` | `application/json` | Sanitized `.vibecode/contract.json` (holdout metadata excluded). |
| `vibecode://spec` | `text/markdown` | Deterministic `.vibecode/SPEC.md` zero-assumption specification. |
| `vibecode://last-report` | `application/json` | Sanitized `.vibecode/last-report.json` with holdout diffs redacted. |
| `vibecode://report` | `text/html` | Offline self-contained `.vibecode/report.html` visual proof report. |

---

## 2. Exact Parameter & Security Boundaries (`MCP` vs `CLI`)

Pay close attention to three boundary rules enforced by `src/mcp/server.ts` and `src/cli.ts`:

1. **`vibecode_verify` uses `vars?` and `skipFixtures?`:** Do not pass `runtimeVars` or `noFixtures` over MCP; `additionalProperties: false` rejects unknown keys. Pass `vars: { API_TOKEN: "..." }` for `{{vars.API_TOKEN}}` substitution (automatically redacted from responses and bypassed from cache) and `skipFixtures: true` to skip fixture hooks.
2. **`--plugin` and `--allow-fixture-commands` are CLI-only:** Custom plugin modules (`--plugin <file.mjs>`) and shell fixture command hooks (`--allow-fixture-commands`) are intentionally blocked over MCP by both `additionalProperties: false` and explicit server guards (`toolVerify`). Run `--plugin` locally via `vibecode-anything verify --target "<cmd-or-url>" --plugin <file.mjs>` and `--allow-fixture-commands` via `vibecode-anything verify --target "<cmd-or-url>"` or `vibecode-anything flake --target "<cmd-or-url>"`.
3. **`.vibecode/config.json` (`--config`) consumers:** Only `lock`, `ingest`, and `verify` load `.vibecode/config.json` / `--config <path>` (`vibecode-anything verify --config .vibecode/config.json`); `init` only accepts `--domain`, `--source`, `--name`, and `--force`.

---

## 3. Recommended Fresh-Context Agent Loop

Run this sequence inside any MCP-connected agent session (`claude`, `codex`, `agy`, `opencode`, `cursor`, `windsurf`, `cline`) to keep context small and holdouts isolated:

1. **Discover & Lock:**
   - Call `vibecode_discover` to identify frameworks, entrypoints, and suggested domain/probes.
   - Call `vibecode_lock` (or `vibecode_ingest`) to create `.vibecode/contract.json`, `.vibecode/SPEC.md`, `.vibecode/lock.json`, and external vault holdouts in `~/.vibecode-vault/`.
2. **Pull Slice Context (`prompts/get`):**
   - Request `vibecode_rebuild_slice` (omit `sliceId` to auto-select the next incomplete slice, or pass an explicit `sliceId`).
   - Read `vibecode://spec` only when full reference context is needed.
3. **Verify Incrementally (`vibecode_verify`):**
   - Pass `affected: true` during rapid edits (falls back fail-closed to a full run on contract or config changes), `sliceIds: ["..."]` for slice builds, or `useCache: true` to replay unchanged visible invariants while keeping external vault holdouts live.
   - Check `gate.passed` and `antiCheat.status` (`STUB_CONSTANT_OUTPUT`, `HOLDOUT_OVERFIT_SUSPECTED`).
4. **Triage Failures (`vibecode_diagnose` -> `vibecode_diff` -> `vibecode_flake`):**
   - When `gate.passed` is `false`, call `vibecode_diagnose` (`briefOnly: true` keeps token usage under `maxBriefChars`) or request prompt `vibecode_fix_failures`.
   - Call `vibecode_diff` with `invariantId` for full visible failure payloads, or `baselinePath` to check PR regressions.
   - If outputs oscillate across runs, call `vibecode_flake` (`runs: 3`) to classify `timestamps`, `uuids_or_ids`, `paths_or_pids`, `line_or_array_order`, `latency_jitter`, or `ansi_or_crlf`.
5. **Emit Proof & Audit Contract Strength:**
   - Call `vibecode_report` (or read `vibecode://report`) to generate `.vibecode/report.html`, SVG badges, SARIF 2.1.0, and JUnit XML.
   - Before committing contract updates, run CLI hygiene checks locally:

```bash
vibecode-anything lock --check --pretty
vibecode-anything lint --strength --strict --pretty
```

---

## 4. Holdout Isolation & Tamper Guarantees

- **External vault paths are never exposed over MCP:** Holdout failures return `[REDACTED_VAULT_PATH]` with `diff` and `repro` stripped. Local operators debugging a failure can inspect holdouts intentionally from the terminal with `vibecode-anything verify --target "..." --reveal-holdouts`.
- **Tamper detection (`CONTRACT_TAMPERED`):** Any edit to `.vibecode/contract.json` or `.vibecode/SPEC.md` invalidates `.vibecode/lock.json` SHA-256 checksums, causing `vibecode-anything lock --check` and `vibecode-anything run` to halt with exit code `1`.

See also: [Inside `vibecode-anything` v0.5.0 Architecture](../launches/devto-architecture-deepdive.md) · [CI Parity Gates & Exporters Playbook](ci-parity-and-exporters-playbook.md) · [Security & Redaction Policy](../../SECURITY.md)
