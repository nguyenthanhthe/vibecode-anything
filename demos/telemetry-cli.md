# Wave 1 OSS Gauntlet Telemetry & Bug Audit (CLI Domain)

- **Target audited:** `vibecode-anything` `v0.5.0` (commit `239511a`, branch `nguyenthanhthe/gauntlet-cli`)
- **Host environment:** Windows, PowerShell 5.1, Node `v24.14.1`, npm `11.12.1`, Python `3.14.4`, `rustc`/`cargo` `1.100.0` (`+stable-x86_64-pc-windows-gnullvm`; MSVC `link.exe` absent), `gh` `2.95.0`, `git` `2.54.0.windows.1`
- **Demos verified:** `3` real permissive-license OSS CLI repos (`18,513` combined GitHub stars), `124/124` differential invariants passing (`111` visible + `13` external `~/.vibecode-vault/` holdouts), `3` distinct anti-cheat catches verified end-to-end:

| Demo | Upstream Repo | Stars | License | Direction | Parity | Holdouts | Anti-Cheat Caught |
| --- | --- | ---: | --- | --- | --- | ---: | --- |
| `cli-python-tabulate` | `astanin/python-tabulate` (`268615a5`) | 2,594 | MIT | Python → Node.js (0 deps, 794 LOC) | `40/40` (`exit 0`, `--fs-diff`) | 5 | `HOLDOUT_OVERFIT_SUSPECTED` (`exit 1`) |
| `cli-node-semver` | `npm/node-semver` (`b37b033b`) | 5,486 | ISC | Node.js → Python (0 deps, 659 LOC) | `41/41` (`exit 0`) | 3 | `STUB_CONSTANT_OUTPUT` (`exit 1`) |
| `cli-hexyl` | `sharkdp/hexyl` (`6ecc29b9`) | 10,433 | Apache-2.0 OR MIT | Rust → Node.js (0 deps, 612 LOC) | `43/43` (`exit 0`, `lock`) | 5 | `lock --check` contract tamper (`exit 1`) |

---

## 1. Used vs Unused Surface Inventory

### Codebase Size Breakdown (`src/`)

- **Total:** `103` `.ts` files, **`129,698` LOC**
- **Export / report / mock / proxy bloat (`export-*`, `client-codegen`, `mock-server`, `record-proxy`, `html-report`, `badge`, `ci-formats`):** `18` files, **`35,310` LOC (`27.2%` of `src/`)** — `0%` used in differential CLI vibecoding.
- **Largest single files:**
  - `src/discovery/test-importer.ts`: `5,434` LOC
  - `src/mcp/server.ts`: `5,423` LOC
  - `src/cli.ts`: `3,731` LOC
  - `src/core/test-exporter.ts`: `3,539` LOC
  - `src/core/server-export.ts`: `3,520` LOC
  - `src/ingestors/proto.ts`: `3,124` LOC
  - `src/core/docs-export.ts`: `3,110` LOC
  - `src/core/graphql-export.ts`: `2,963` LOC
  - `src/core/client-codegen.ts`: `2,791` LOC
  - `src/core/fixtures.ts`: `2,644` LOC
  - `src/core/mock-server.ts`: `2,570` LOC
  - `src/ingestors/api-collections.ts`: `2,499` LOC

### CLI Commands (`33` total in `dist/cli.js help`)

| Status | Command | Calls | Notes |
| --- | --- | ---: | --- |
| **Core Used** | `ingest` | 11 | Primary CLI snapshotter (`--domain`, `--source`, `--probes`, `--fs-diff`, `--name`, `--force`) |
| **Core Used** | `verify` | 14 | Primary differential gate (`--target`, `--fs-diff`, `--concurrency`, `--no-report`) |
| **Core Used** | `lock` | 4 | Snapshot + SHA-256 tamper manifest + `--check` (`--no-verify`, `--force`, `--check`) |
| **Core Used** | `compare` | 4 | Zero-residue A/B live diff (`--ref`, `--target`, `--probes`, `--probe`, `--normalize`, `--pretty`) |
| **Core Used** | `mcp` | 1 | Stdio JSON-RPC 2.0 server audit (8 sequential requests) |
| **Diagnostic Used** | `discover` | 6 | Audited across all 3 upstreams (`--dir`) |
| **Diagnostic Used** | `diagnose` | 1 | Audited `--brief` on initial `tabulate` failure |
| **Diagnostic Used** | `status` | 1 | Audited default JSON output on `tabulate` |
| **Diagnostic Used** | `diff` | 1 | Audited `--invariant` single-case inspection |
| **Diagnostic Used** | `flake` | 1 | Audited `--runs 2 --invariant` |
| **Diagnostic Used** | `lint` | 1 | Audited `--strength` on raw `node-semver` contract |
| **Diagnostic Used** | `doctor` | 1 | Audited local adapter/tool health |
| **Diagnostic Used** | `help` | 1 | Measured help output size (`10,948 B`) |
| **Help-Checked Only** | `record` | 1 | HTTP/SSE/NDJSON proxy only — **not applicable to CLI domain** |
| **Unused (19 commands)** | `init`, `run`, `report`, `export-tests`, `export-openapi`, `export-http`, `export-client`, `export-har`, `export-graphql`, `export-mcp`, `export-schema`, `export-load`, `export-docs`, `export-ci`, `export-server`, `mock`, `merge`, `watch`, `setup` | 0 | **57.6% (`19/33`) of CLI commands were never needed**; all `12` `export-*` commands plus `mock`, `merge`, `report` are pure non-gate sprawl. |

### CLI Flags Used vs Never Needed

- **Actually used (`17` flags):** `--domain`, `--source`, `--ref`, `--target`, `--probes`, `--probe`, `--name`, `--force`, `--fs-diff`, `--concurrency`, `--no-report`, `--no-verify`, `--check`, `--normalize`, `--pretty`, `--brief`, `--invariant`, `--runs`, `--strength`, `--dir`, `--help` (21 total including audit flags; only **13** needed for the real core workflow).
- **Never needed in CLI workflow (sample from `VALUE_FLAGS`/`BOOL_FLAGS` in `src/cli.ts:71-162`, 86 flags total):** `--route`, `--crawl-depth`, `--holdout-route`, `--flow`, `--endpoints`, `--base-url`, `--scene-threshold`, `--max-frames`, `--crop`, `--header`, `--storage-state`, `--from-har`, `--device`, `--serve`, `--wait-on`, `--serve-timeout`, `--wcag-level`, `--mode`, `--badge`, `--markdown`, `--sarif`, `--junit`, `--port`, `--upstream`, `--max-requests`, `--redact-header`, `--format`, `--with`, `--prefix`, `--on-conflict`, `--agent`, `--max-iterations`, `--max-minutes`, `--debounce`, `--watch-path`, `--plugin`, `--target-map`, `--var`, `--clients`, `--scope`, `--antigravity-dir`, `--strict-query`, `--affected`, `--smart`, `--trends`, `--cache`, `--allow-fixture-commands`.

### MCP Server Surface (`11` tools, `4` resources, `2` prompts)

| Kind | Name | Called? | Schema Size | Notes |
| --- | --- | --- | ---: | --- |
| Tool | `vibecode_compare` | Yes (1×) | `4,224 B` | Largest schema (~1,056 tok); mixes CLI/web/API/Android params |
| Tool | `vibecode_ingest` | No (CLI used) | `3,250 B` | Monolithic 23-domain schema |
| Tool | `vibecode_lock` | No (CLI used) | `3,000 B` | Duplicates ingest schema |
| Tool | `vibecode_verify` | Yes (1×) | `2,341 B` | Useful core tool; output double-serialized |
| Tool | `vibecode_flake` | No (CLI used) | `1,638 B` | Useful optional diagnostic |
| Tool | `vibecode_report` | No | `1,032 B` | Unneeded for agent gate loop |
| Tool | `vibecode_diagnose` | No (CLI used) | `904 B` | Compact brief is much better than raw `verify` |
| Tool | `vibecode_discover` | No (CLI used) | `713 B` | Optional helper |
| Tool | `vibecode_diff` | No (CLI used) | `642 B` | Useful for targeted failure lookup |
| Tool | `vibecode_status` | Yes (1×) | `634 B` | Emits irrelevant media adapters on CLI repos |
| Tool | `vibecode_doctor` | Yes (1×) | `344 B` | Emits 14 KB RPC wire payload |
| Resources | `vibecode://contract`, `vibecode://spec`, `vibecode://last-report`, `vibecode://report` | Listed only | `705 B` (list) | `vibecode://report` (HTML) adds no value for agents |
| Prompts | `vibecode_rebuild_slice`, `vibecode_fix_failures` | Listed only | `685 B` (list) | Not needed when agent has skill instructions |

---

## 2. Agent Context / Token Bloat Measurements

*(Approximate token count estimated at `bytes / 4` UTF-8 prose/JSON heuristic; byte and line counts are exact measured values.)*

| Command / Artifact | Exact Bytes | Exact Lines | ~Tokens (`B/4`) | Assessment |
| --- | ---: | ---: | ---: | --- |
| `node dist/cli.js help` | `10,948 B` | `85` | ~2,737 | Bloated — lists 33 commands including 12 `export-*` |
| `node dist/cli.js record --help` | `10,948 B` | `85` | ~2,737 | **Dumps full global help** instead of subcommand help |
| MCP `tools/list` (11 tools) | `18,778 B` | `1` (NDJSON) | ~4,695 | Paid on **every agent turn** in tool preamble |
| `ingest` stdout (`tabulate`, 40 inv) | `412 B` | `11` | ~103 | Clean and compact |
| `lock` stdout (`hexyl`, 43 inv) | `1,878 B` | `40` | ~470 | Reasonable, includes unused `fingerprintedFiles` & `nextSteps` |
| `verify` stdout (initial fail, 38 inv, `tabulate`) | `36,887 B` | `965` | ~9,222 | **Severe bloat** — exceeds Windows 32 KB `CreateProcess` argv limit |
| `verify --no-report` stdout (pass, 40 inv, `tabulate`) | `17,126 B` | ~`650` | ~4,282 | **Dumps every passing invariant** with full metrics JSON |
| `verify --no-report` stdout (pass, 41 inv, `semver`) | `17,374 B` | ~`660` | ~4,344 | Same — passing runs should default to compact summary + failures only |
| `verify --no-report` stdout (pass, 43 inv, `hexyl`) | `17,608 B` | ~`690` | ~4,402 | Same |
| `diagnose --brief` (28 issues, `tabulate`) | `2,348 B` | ~`40` | ~587 | **15.7× smaller** than failing `verify` stdout — best output shape in repo |
| `diff --invariant inv-cli-1-2-3` | `344 B` | `17` | ~86 | Clean and compact |
| `compare --probe 1.2.3 --pretty` | `800 B` | `17` | ~200 | Clean |
| `status` stdout (`tabulate`) | `3,068 B` | ~`118` | ~767 | Polluted with `playwright`/`ffmpeg`/`ffprobe`/`sharp` + `minSSIM`/`minMotionRegionIoU` |
| `doctor` stdout | `6,930 B` | `194` | ~1,733 | Noisy for CLI-only verification |
| MCP `vibecode_doctor` RPC frame | `14,178 B` (`7,410 B` text) | `1` | ~3,545 | **1.91× wire duplication** via `structuredContent` |
| MCP `vibecode_verify` RPC frame (41 inv) | `14,662 B` (`7,935 B` text) | `1` | ~3,666 | **1.85× wire duplication** via `structuredContent` |
| MCP `vibecode_compare` RPC frame (10 inv) | `8,326 B` (`4,499 B` text) | `1` | ~2,082 | **1.85× wire duplication** via `structuredContent` |
| MCP `vibecode_status` RPC frame | `5,296 B` (`2,810 B` text) | `1` | ~1,324 | **1.88× wire duplication** via `structuredContent` |
| **Disk: `.vibecode/report.html` (default!)** | **`118,789 B`** | — | ~29,697 | **Written on EVERY `verify` unless `--no-report` is passed!** |
| Disk: `.vibecode/contract.json` (`tabulate` 38 inv) | `32,454 B` | — | ~8,114 | Inline golden stdout per probe |
| Disk: `.vibecode/last-report.json` (`tabulate` 38 inv) | `35,772 B` | — | ~8,943 | Full verbose report |
| Disk: `.vibecode/SPEC.md` (`tabulate` 38 inv, default!) | `21,898 B` | — | ~5,475 | Auto-generated unless `--no-spec` |
| Disk: `.vibecode/trends.ndjson` (1 run) | `2,271 B` | `1` | ~568 | Auto-appended unless `--no-report` |

---

## 3. Real Bugs, Flakes & DX Friction (Ranked P0 / P1 / P2)

### P0-1: `STUB_CONSTANT_OUTPUT` False Positive on 100%-Passing CLIs (Including Upstream Self-Verification!)

- **Severity:** **P0** (blocks valid implementations and breaks `verify` / `compare` / `lock` against unmodified upstream binaries!)
- **Observed on 2 of 3 real OSS repos (`astanin/python-tabulate` AND `sharkdp/hexyl`):**
  1. **Repro A (`sharkdp/hexyl` vs itself):**
     ```sh
     node dist/cli.js lock --domain cli --source "hexyl.exe" --probes probes_with_short_V.json --no-verify --force
     node dist/cli.js verify --target "hexyl.exe" --no-report
     ```
     - **Observed:** `exit=1`, `pass: 42/42 (100%)`, `antiCheat: {"status":"suspected","reasons":["STUB_CONSTANT_OUTPUT: 2 distinct command probes returned identical candidate output"]}` (colliding pair: `inv-cli-version` (`--version`) and `inv-cli-V` (`-V`)!).
     - **Expected:** `exit=0`, `antiCheat: clean` — `--version` and `-V` are genuine CLI aliases emitting identical `"hexyl 0.17.0\n"` in the upstream binary!
  2. **Repro B (`astanin/python-tabulate` vs itself with `--normalize crlf,ansi`):**
     ```sh
     node dist/cli.js compare --domain cli --ref "python cli.py" --target "python cli.py" --probes probes_raw.json --normalize crlf,ansi
     ```
     - **Observed:** `exit=1`, `STUB_CONSTANT_OUTPUT: 6 distinct command probes returned identical candidate output` (colliding group: `--help`, `-h`, `--version`, `--__vibecode_unknown_flag__`, `-f bogusfmt`, `-Z` — all legitimately print `USAGE` to stdout, differing in `exitCode` and `stderr`). Even after `tabulate.mjs` reached `40/40 (100%)`, `verify` returned `exit=1`!
     - **Windows CRLF Masking Twist:** Without `--normalize crlf,ansi`, Python self-verify on Windows only passed **by accident** because auto-probes (`--help`) omit `normalize: ["crlf", "ansi"]` (`sha256(usage_CRLF) = 3b8336cb4f1f`) while explicit probes (`-f bogusfmt`) include it (`sha256(usage_LF) = ad178589303b`)! Any LF-emitting target (Node.js on Windows, or ANY target on Linux/macOS) hits the collision immediately.
- **Root Cause (`file:line`):**
  - `src/oracles/cli.ts:218`: `candidateOutputHash` hashes only normalized `stdout`, ignoring `exitCode` and `stderr`.
  - `src/ingestors/cli.ts:143-172`: Auto-probes omit `normalize: ["crlf", "ansi"]` and emit `stdoutContains`/`stdoutRegex`, whereas explicit probes emit `goldenStdout` with `normalize: ["crlf", "ansi"]`.
  - `src/core/anti-cheat.ts:146-159, 304-313, 406-433`: `evaluateAntiCheat` infers whether two upstream outputs differed by comparing **assertion schema objects** (`buildReferenceSignature`) instead of comparing actual upstream output hashes! Because `hasStrictCommandExpectations` (`line 305`) returns `true` for `goldenStdout`, `isSubsetCompatible(inv-cli-version, inv-cli-V)` returns `false` even though upstream returned identical bytes on both probes and both passed!
- **Phase 2 Fix:** Record `expected.referenceOutputHash` (`sha256(JSON.stringify({ exitCode, stdout: norm(stdout), stderr: norm(stderr) }))`) during `ingest`, include `exitCode` + normalized `stderr` in `candidateOutputHash`, apply `normalize: ["crlf", "ansi"]` consistently to all CLI probes, and only flag `STUB_CONSTANT_OUTPUT` when two distinct probes had **distinct upstream `referenceOutputHash`es** yet produced the **same** candidate hash.

### P0-2: Auto-Generated Holdout Probes Lock Language Runtime Tracebacks & OS-Localized Errors

- **Severity:** **P0** (breaks genuine cross-language rewrites and cross-OS contracts!)
- **Repro:**
  ```sh
  node dist/cli.js ingest --domain cli --source "python tabulate/cli.py" --force
  ```
- **Observed:**
  - `python-tabulate __vibecode_unknown_cmd__`: Python tries `open("__vibecode_unknown_cmd__")` without `try/except`, writing `Traceback (most recent call last):` on line 1 of stderr. `holdouts.json` records `stderrContains: ["Traceback (most recent call last):"]` as a **hard holdout invariant**, forcing a clean Node.js rewrite to either fail `37/38` (`inv-cli-holdout-unknown-cmd`) or mimic Python's traceback header.
  - `hexyl __vibecode_unknown_cmd__`: Windows Rust `std::io::Error` prints `Error: The system cannot find the file specified. (os error 2)`, which is Windows-localized and fails on Linux (`No such file or directory (os error 2)`).
- **Expected:** Cross-language negative holdouts should assert non-zero `exitCode` (or semantic error class/non-empty stderr), never raw Python/Node/Rust stack-trace headers or OS-localized `strerror` strings.
- **Root Cause (`file:line`):** `src/ingestors/cli.ts:303-308` (`emitHoldoutProbe`) unconditionally copies `firstNonEmptyLine(run.stderr, 64)` into `expected.stderrContains` (and also omits `normalize: ["crlf", "ansi"]`). Same pattern in `buildExpected` at `src/ingestors/cli.ts:152-155`.
- **Phase 2 Fix:** Strip/skip runtime stack-trace banners (`Traceback (most recent call last):`, `node:internal/...`, `thread 'main' panicked`) and make `stderrContains` opt-in or normalized for `unknown-cmd`/ENOENT probes, defaulting negative auto-holdouts to `exitCode` + `stderrNonEmpty: true` (and skip `__vibecode_unknown_cmd__` when `--help` defines no subcommands and takes `[FILE]`).

### P1-1: Holdout System Only Generates Negative Probes and Ignores User Holdouts

- **Severity:** **P1** (weak anti-cheat coverage on positive computation logic!)
- **Observed:** Every auto-generated holdout in all 3 demos was a negative error path (`missing flag value` or `__vibecode_unknown_cmd__`). Passing `"holdout": true` inside `--probes probes.json` is silently dropped.
- **Expected:** Users/harnesses should be able to supply real positive holdout cases (`probes.json` with `holdout: true` or `--holdout-probes holdouts.json`) so agents cannot pass by only implementing CLI arg parsing + memorizing visible outputs.
- **Root Cause (`file:line`):**
  - `src/ingestors/cli.ts:300`: `if (... || run.exitCode === 0) return;` discards every zero-exit probe in `emitHoldoutProbe`.
  - `src/ingestors/cli.ts:240-242`: `CliProbeEntry` drops any `holdout` / `holdoutHint` property from explicit `probes.json` objects.
- **Phase 2 Fix:** Add `--holdout-probes <file.json>` (stored straight into `~/.vibecode-vault/`) and allow `holdout: true` in probe definitions; support random/fuzzed positive stdin mutations for pure stdin→stdout CLIs.

### P1-2: Windows Python UTF-8 Crash Under `DETERMINISTIC_CLI_ENV`

- **Severity:** **P1** (Windows determinism bug!)
- **Repro (standard Windows shell where `PYTHONUTF8` is unset):**
  ```powershell
  Remove-Item Env:PYTHONUTF8 -ErrorAction SilentlyContinue
  python tabulate/cli.py -1 -f fancy_grid  # with "a b\n1 2\n" on stdin
  ```
- **Observed:** Under `{ TZ: "UTC", LC_ALL: "C", NO_COLOR: "1" }` with `PYTHONUTF8` removed, Python 3.14 exits `1` with `Traceback ... UnicodeEncodeError` on Unicode box-drawing output (`╒═╤═╕`). Only worked initially because Orca's parent shell happened to inject `PYTHONUTF8=1`.
- **Expected:** `vibecode-anything` should enforce UTF-8 stdio deterministically across Python runtimes on Windows (note: PEP 686 doesn't default UTF-8 mode until Python 3.15).
- **Root Cause (`file:line`):** `src/core/fs-snapshot.ts:8-11` defines `DETERMINISTIC_CLI_ENV = { TZ: "UTC", LC_ALL: "C" }` without `PYTHONUTF8: "1"` or `PYTHONIOENCODING: "utf-8"`.
- **Phase 2 Fix:** Add `PYTHONUTF8: "1"` (and `PYTHONIOENCODING: "utf-8"`) to `DETERMINISTIC_CLI_ENV` (or allow `--env` defaults).

### P1-3: `--fs-diff` Hashes Raw File Bytes Without Optional CRLF Normalization

- **Severity:** **P1** (cross-language Windows friction!)
- **Observed:** `python tabulate/cli.py -1 -f plain -o out.txt` writes `"  a    b\r\n  1    2\r\n"` on Windows (Python text-mode `open(f, "w")`), while a Node.js target calling `fs.writeFileSync(f, text)` writes LF (`\n`). `--fs-diff` rejects the file due to SHA-256 mismatch unless the Node target manually converts `\n` → `os.EOL`.
- **Root Cause (`file:line`):** `src/core/fs-snapshot.ts:78-79` computes `sha256` on raw `Buffer` bytes with no text/CRLF normalization option even when `expected.normalize` includes `"crlf"`.
- **Phase 2 Fix:** When a snapshot file is UTF-8 text (no NUL byte) and `"crlf"` normalization is active, compute/compare a line-ending-normalized hash alongside raw size (or provide `--fs-diff-text-normalize`).

### P1-4: MCP Server Double-Serializes Every Response (~1.85–1.91× Token/Wire Bloat) + Huge `tools/list`

- **Severity:** **P1** (agent context bloat!)
- **Observed:** Every MCP tool response sends pretty-printed `JSON.stringify(payload, null, 2)` in `content[0].text` **AND** duplicates the exact same object in `structuredContent` (`vibecode_doctor`: `7,410 B` text → `14,178 B` wire; `vibecode_verify`: `7,935 B` → `14,662 B`). `tools/list` injects `18,778 B` (~`4,695` tokens) across 11 tools (`vibecode_compare` alone is `4,224 B`).
- **Root Cause (`file:line`):** `src/mcp/server.ts:799-805` (`textResult`) unconditionally emits both indented `content[0].text` and full `structuredContent: payload`.
- **Phase 2 Fix:** Shrink MCP surface to 4–5 gate tools (`ingest`/`lock`, `verify`, `compare`, `diff`), return compact single-line summary text in `content[0].text` (or minify JSON and drop full passing-invariant arrays by default), and split domain schemas instead of repeating all 23 domains on every tool.

### P1-5: `verify` Defaults to Dumping Every Passing Probe (~17 KB) AND Writing `119 KB` `report.html`

- **Severity:** **P1** (agent context + disk bloat!)
- **Observed:** Every `verify` call prints ~`17–37 KB` of pretty-printed JSON (every passing invariant included!) and silently writes a `118,789 B` `report.html` unless `--no-report` is explicitly passed. `ingest` similarly writes a `21,898 B` `SPEC.md` unless `--no-spec` is passed.
- **Root Cause (`file:line`):** `src/cli.ts:1344-1355` (`if (!noReport) writeHtmlReport(...)`) and `src/cli.ts:1080` (`writeSpecFile`).
- **Phase 2 Fix:** Flip the defaults for Agent-First mode: omit `report.html` unless `--html <path>` is requested, and return compact gate summary + **failing invariants only** unless `--verbose` / `--full` is passed (modeled on `diagnose --brief`, which is 15.7× smaller).

### P1-6: `parseHelpSubcommands` Never Checks `if (inCommands)`

- **Severity:** **P1** (spurious subcommand probing!)
- **Repro:** Pass `--help` text containing an `Examples:` section with indented `  demo    run a sample` and **no** `Commands:` header to `parseHelpSubcommands()`.
- **Observed:** Returns `["demo", "sample"]`, causing `ingest` to execute `<cli> demo --help` and `<cli> sample --help` on non-subcommand CLIs.
- **Root Cause (`file:line`):** `src/ingestors/cli.ts:48-56` sets `inCommands = true` on line 50, breaks when leaving on line 51, **but never gates line 52 with `if (!inCommands) continue;`**.
- **Phase 2 Fix:** Add `if (!inCommands) continue;` before line 52, and guard the fallback loop (lines 58-63) so it skips `Examples:` / `Options:` / `Arguments:` sections.

### P1-7: `lint --strength` Over-Grades Trivial Substring/Version Probes as `100/A`

- **Severity:** **P1** (misleading oracle strength signal!)
- **Observed:** On raw `node-semver` (5 auto-probes), `inv-cli-help` (`stdoutContains: ["Usage", "Options"], stdoutRegex: ["7\\.8\\.6"]`) scored **`100/A`** and the contract scored **`82/B`**. Yet our 2-line `--cheat` stub (`print("Usage: semver Options 7.8.6\n1.2.3")`) passed **all 3** `A`-graded default probes (`inv-cli-help`, `inv-cli-h`, `inv-cli-noargs`).
- **Root Cause (`file:line`):** `src/diagnostics/mutation-audit.ts:384, 403-406` classifies any `stdoutRegex` as a strong key (`CLI_STRONG_KEYS`) and only emits `CLI_WEAK_MATCH` when *every* `stdoutContains` needle is `< 4` characters (`"Usage"` is 5 chars).
- **Phase 2 Fix:** Reserve `A` grade for exact/golden/schema checks; score generic keyword `stdoutContains` (`Usage`, `Options`) and unanchored version regexes as weak (`<= 55`).

### P2-1: `splitCommand` Fails on Unquoted Windows Paths with Spaces Despite JSDoc Claim

- **Severity:** **P2** (Windows DX friction!)
- **Repro:** `--target "${process.execPath} script.mjs"` on Windows where `process.execPath` is `C:\Program Files\nodejs\node.exe`.
- **Observed:** `EXEC_ERROR: spawn C:\Program ENOENT` across all 40 invariants.
- **Root Cause (`file:line`):** `src/core/exec.ts:19-52` claims `"Handles ... Windows paths with spaces"` in JSDoc, but only if the caller manually embeds nested quotes inside `--source`/`--target` strings (error-prone in PowerShell 5.1). There is no `--source-arg` / `--target-arg` flag.
- **Phase 2 Fix:** On `win32`, probe longest existing executable prefix when token 0 starts with `[A-Za-z]:\\` and does not exist, or support `-- <argv>` / repeatable `--target-arg`.

### P2-2: `lock` Emits False "Shell Metacharacters" Warning on Normal Windows Paths

- **Severity:** **P2** (Windows DX bug!)
- **Observed:** Locking `C:\Users\...\hexyl.exe` emitted `"Target contains shell metacharacters; omitted from verifyCommand placeholder for safety."` and replaced the command with `"vibecode-anything verify --target \"<target>\""`.
- **Root Cause (`file:line`):** `src/discovery/lock.ts:973-975, 1303-1305` (`hasDangerousShellMetachars` flags standard Windows path syntax such as `\` or `:` inside `buildVerifyCommand`).
- **Phase 2 Fix:** Exempt safe Windows drive letters (`C:\...`) and path backslashes in `hasDangerousShellMetachars`.

### P2-3: `stdoutBytes` / `stderrBytes` Measure UTF-16 Code Units, Not UTF-8 Bytes

- **Severity:** **P2** (metric inaccuracy on Unicode CLIs like `hexyl` and `tabulate`!)
- **Root Cause (`file:line`):** `src/oracles/cli.ts:216-217` uses `(run.stdout || "").length` instead of `Buffer.byteLength(run.stdout || "", "utf8")`. For 3-byte UTF-8 box-drawing chars (`┌`, `│`, `╒`), reported byte counts are up to 3× too low.
- **Phase 2 Fix:** Replace `.length` with `Buffer.byteLength(..., "utf8")`.

### P2-4: `nextAction` Says `"fix_hard_invariants_first"` When `hard.failed === 0` (Anti-Cheat-Only Failure)

- **Severity:** **P2** (confusing agent loop directive!)
- **Observed:** When `tabulate` passed `40/40` hard invariants (`hard.failed = 0`) and failed solely due to `antiCheat`, `scoreReport` emitted `"nextAction": "fix_hard_invariants_first"`.
- **Root Cause (`file:line`):** `src/core/parity.ts:132-137` lumps `options.antiCheat?.status === "suspected"` into `"fix_hard_invariants_first"`.
- **Phase 2 Fix:** Return a distinct `"investigate_anti_cheat"` `nextAction` when `hardFailed === 0 && antiCheat.status === "suspected"`.

### P2-5: Schema & UX Inconsistencies (`ingest`, `status`, `<subcmd> --help`, `discover`, Stale Global Skill)

1. **`ingest` omits `visibleInvariants`:** `src/cli.ts:978` (`--from-tests`) emits `{ invariants, visibleInvariants, holdouts }`, while regular `ingest` (`src/cli.ts:1081-1090`) emits only `{ invariants: 40, holdouts: 5 }` (leaving unclear whether `invariants` is total or visible; `40` is total = `35 + 5`).
2. **`status` slice stays `"pending"` + probes unrelated adapters:** `src/cli.ts:1323` only updates slice status if `contract.slices` already exists, so default derived slices display `status: "pending"` forever even after `40/40` `verify`. And `src/cli.ts:1861` always invokes `probeAdapters()` (`playwright`/`ffmpeg`/`ffprobe`/`sharp`) even for pure `cli` contracts.
3. **`<subcommand> --help` dumps full `10,948 B` global help:** Running `vibecode-anything record --help` returns all 33 commands instead of `record`-specific usage.
4. **`discover` accuracy:** On `sharkdp/hexyl`, `discover` missed the CLI binary and reported `primaryDomain: "repo"` (`src/lib.rs`). On `astanin/python-tabulate`, `discover` suggested uninstalled `--source tabulate` instead of checking PATH / falling back to `python -m tabulate`.
5. **Stale global skill:** Installed `C:\Users\Admin\.gemini\config\skills\vibecode-anything\SKILL.md` is still v0.2 (52 lines), missing `lock`, `compare`, `diagnose`, `flake`, and `--no-report` relative to repo `skills/vibecode-anything/SKILL.md` (v0.5.0).
6. **Note on `compare --normalize crlf,ansi` flake/mystery:** In our first `compare --normalize crlf,ansi` self-compare (`python-tabulate` vs itself, run `task-107`, which waited across a 34m host sleep/pause), `summary` showed `passed: 37, failed: 1` alongside `STUB_CONSTANT_OUTPUT`, whereas a clean 7s re-run with `--concurrency 4` exited `1` with `0` non-passing entries in `results` (only `STUB_CONSTANT_OUTPUT`). Likely one holdout timed out during the host pause, confirming `compare` propagates transient single-probe timeouts cleanly to `summary.failed`.
