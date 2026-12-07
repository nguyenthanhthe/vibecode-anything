# Gauntlet Report: `cli-hexyl`

Cross-language differential vibecoding of `sharkdp/hexyl` (10.4k-star Rust CLI hex viewer) into a zero-dependency Node.js ESM module, re-verified on `vibecode-anything v0.6.0` (`33b4138`) with `lock` (including baseline self-verification), `lock --check`, and `verify`.

## Upstream & Target Summary

| Field | Value |
| --- | --- |
| Oracle Version | `vibecode-anything v0.6.0` (`33b4138`) |
| Upstream Repo | [`sharkdp/hexyl`](https://github.com/sharkdp/hexyl) |
| Pinned Commit SHA | `6ecc29b9c8c84d08a7e860f7f69c22b113b480ea` |
| License | Dual `Apache-2.0 OR MIT` (`LICENSE-APACHE` + `LICENSE-MIT`) |
| GitHub Stars | `10,433` (verified via `gh api repos/sharkdp/hexyl`) |
| Upstream Language | Rust (`0.17.0`, compiled via `cargo +stable-x86_64-pc-windows-gnullvm build`) |
| Target File | `demos/cli-hexyl/target/hexyl.mjs` |
| Target Language | JavaScript (Node.js ESM, zero runtime deps) |
| Target Size | `615` lines (`573` non-empty SLOC), `19,852` bytes LF (`20,467` bytes CRLF) |
| Probe File | `demos/cli-hexyl/probes.json` (33 explicit probes + 5 default visible + 4 vault holdouts) |
| External Holdout Vault | `~/.vibecode-vault/<sha256[:16]>/holdouts.json` (`4` negative missing-flag holdouts; metrics redacted on pass & fail) |
| `report.html` Files Generated | `0` (verified recursively across workdir on both runs) |

> **Windows Toolchain Note:** MSVC `link.exe` is not installed on this machine, so `cargo` on the default `stable-x86_64-pc-windows-msvc` target fails with `exit 101`. `reproduce.mjs` automatically uses `+stable-x86_64-pc-windows-gnullvm` (with fallback to `+stable-x86_64-pc-windows-gnu` and default `cargo build` on Windows, and standard `cargo build` on POSIX).

> **Why `42` invariants (`4` holdouts) vs `43` (`5` holdouts) in v0.5.0:** In v0.6.0 (`src/ingestors/cli.ts:551-553`), `ingest` skips `inv-cli-holdout-unknown-cmd` when `subcommands.length === 0` and root help declares positional `[FILE]`, eliminating the OS-localized `os error 2` holdout probe. The 4 remaining vault holdouts cover missing values for `--length`, `--skip`, `--block-size`, and `--color`.

## Phase 1 Workarounds Removed in v0.6.0

1. **`short-version` (`-V`) `expected` override removed:** Dropped `"expected": { "exitCode": 0, "stdoutRegex": ["0\\.17\\.0"] }` from `probes.json`. `-V` is now a pure golden probe sharing `referenceOutputHash` (`285d9f9c...`) with `--version` and passes with zero `STUB_CONSTANT_OUTPUT` false positives.
2. **`lock` baseline self-verification re-enabled:** Dropped `--no-verify` from normal `lock` in `reproduce.mjs`. `lock` now self-verifies the unmodified Rust `hexyl.exe` (`42/42 pass`) and emits compact `baselineSummary` (with `baselineReport` omitted by default).
3. **`--no-report` flag omitted:** `reproduce.mjs` invokes default `verify` and asserts `0` `report.html` files exist.
4. **Removed v0.5.0 `discover` verb dropped from `manifest.json`.**

## Real Upstream Quirks Caught by Differential Verification

1. **Hardcoded Unicode `│` on empty input:** `sharkdp/hexyl` 0.17.0 always prints Unicode vertical bars (`│        │ No content ... │`) for empty stdin even when `--border=ascii` or `--border=none` is specified.
2. **Final EOF offset row when ending mid-squeeze:** If input terminates while squeezing repeated 16-byte rows (`Z` × 48), `hexyl` prints a trailing empty line displaying the final byte offset (`00000030`).
3. **`-b` / `--base` validation exit code `1`:** Unlike `--border` and `--group-size` (validated by `clap`, exiting `2`), invalid `-b` values exit `1` with `Error: The base provided is not valid. Valid bases are "b", "o", "d", and "x".`.
4. **Byte-count unit parsing (`--skip=2B`):** `hexyl` rejects the `B` suffix with `exit 1` and `Error: failed to parse \`--skip\` arg "2B" as byte count`, while accepting raw integers, `0x`/`0o`/`0b`, `block`/`blocks`, `kB`/`KiB`/`MB`/`MiB`/etc.
5. **clap v4 short `-h` vs long `--help`:** Upstream `hexyl -h` (`5,593 B`) prints a condensed single-line `[FILE]` summary ending with `Print help (see more with '--help')`, whereas `hexyl --help` (`6,212 B`) prints `Print help (see a summary with '-h')`. `target/hexyl.mjs` now implements `HELP_SHORT` (`-h`) distinct from `HELP_LONG` (`--help`).

## Verbatim Parity Proof (`node demos/cli-hexyl/reproduce.mjs`)

```text
=== REPRO 3: cli-hexyl ===
[clone] sharkdp/hexyl@6ecc29b9c8c84d08a7e860f7f69c22b113b480ea -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-hexyl-0qsMRP\upstream
[cargo] Built hexyl (+stable-x86_64-pc-windows-gnullvm) in 16296ms
[lock] Running vibecode-anything lock (snapshots contract + baseline self-verify + lock.json + ~/.vibecode-vault/ holdouts)...
[lock] ok=true visible=38 holdouts=4 baseline=42/42(pass) warnings=1 sha256=ef7cade500ae... vaultExists=true (3210ms, 2053B)
[lock --check] Confirming locked contract integrity...
[verify] Verifying zero-dep Node.js target against Rust hexyl contract + vault holdouts...
[verify] exit=0 gate=pass passed=42/42 compactResults=0 fullResults=42 antiCheat=clean reportHtml=0 (1345ms, 341B)
[done] PASS: 100% differential parity verified (visible + external vault holdouts + lock intact).
REPRO3_EXIT=0 WALL_MS=22587
```

- **Exit code:** `0` (`wall: 22,587 ms`)
- **Upstream baseline self-verification (`lock`):** `42/42` (`pass`, `baselineReport` omitted, compact `baselineSummary` emitted, zero `STUB_CONSTANT_OUTPUT` false positives)
- **Target parity:** `42/42` (`38` visible + `4` holdouts, `100.0%` hard parity, `lock --check` valid, holdout metrics redacted in `.vibecode/last-report.json`)
- **Timing:** `cargo build` `16,296 ms`, `lock` (with self-verify) `3,210 ms`, `verify --concurrency 4` `1,345 ms`
- **Output Size (v0.6.0 vs v0.5.0):**
  - `lock` stdout (including `baselineSummary`): `2,053 B` (vs `1,878 B` with `--no-verify` in v0.5.0; `2,039 B` with `--no-verify` in v0.6.0)
  - `verify` compact default stdout (pass): **`341 B`** (`results: []`, vs `17,608 B` in v0.5.0 — **-98.1%**)
  - `report.html`: **`0` files (`0 B`)**

## Verbatim Anti-Cheat Catch Proof (`--cheat`: Contract Tampering)

The `--cheat` mode deletes `goldenStdout` from a locked hard invariant (`inv-cli-noargs-default-hello`) inside `.vibecode/contract.json` to simulate weakening the contract, then runs `vibecode-anything lock --check`.

```text
=== REPRO 3 CHEAT: cli-hexyl --cheat ===
[clone] sharkdp/hexyl@6ecc29b9c8c84d08a7e860f7f69c22b113b480ea -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-hexyl-B72YcM\upstream
[cargo] Built hexyl (+stable-x86_64-pc-windows-gnullvm) in 13526ms
[lock] Running vibecode-anything lock (snapshots contract + baseline self-verify + lock.json + ~/.vibecode-vault/ holdouts)...
[lock] ok=true visible=38 holdouts=4 warnings=2 sha256=a9d17fbeb515... vaultExists=true (1803ms, 2039B)
[cheat] Tampered with inv-cli-noargs-default-hello (removed goldenStdout). Running vibecode-anything lock --check...
[cheat] lock --check exit=1 valid=false contractTampered=true issues=["Contract tamper detected: .vibecode\\contract.json SHA-256 (363f62cb106d) does not match locked SHA-256 (a9d17fbeb515)."] (146ms, 1549B, reportHtml=0)
[cheat] PASS: lock --check caught contract tampering via SHA-256 mismatch.
REPRO3_CHEAT_EXIT=0 WALL_MS=17126
```

- **Underlying `vibecode-anything lock --check` exit code:** `1` (`146 ms`, `1,549 B`, `0` `report.html`)
- **Signal:** `Contract tamper detected: .vibecode\contract.json SHA-256 (363f62cb106d) does not match locked SHA-256 (a9d17fbeb515).`

## Status of Phase 1 Bugs & v0.6.0 Behavioral Finding

- **P0-1 (`STUB_CONSTANT_OUTPUT` on `-V` vs `--version` & upstream self-verify):** Fixed in v0.6.0 (`referenceOutputHash` `285d9f9c` matches on both probes; Rust `hexyl.exe` passes `lock` baseline `42/42` clean).
- **P1 (OS-localized error string locked in holdout):** Fixed in v0.6.0 (`isBrittleRuntimeStderrLine` + positional `[FILE]` skip in `src/ingestors/cli.ts`).
- **P2 (`lock` Windows path metacharacter warning):** Fixed in v0.6.0 (`src/discovery/lock.ts:973-977`); only expected warning remains (`"No local source files found to fingerprint; sourceFingerprint tracks the source reference."`).
- **v0.6.0 Finding (Strict `referenceOutputHash` mismatch on passing `-h` vs `--help`, `src/core/anti-cheat.ts:431-435`):** Before adding `HELP_SHORT` (`-h`) to `target/hexyl.mjs`, verifying the previously passing Phase 1 `target/hexyl.mjs` exited `1` at `42/42` passed:
  ```text
  {"passed":42,"total":42,"gate":{"passed":false,"status":"fail","exitCode":1,"reasons":["STUB_CONSTANT_OUTPUT: 2 distinct command probes returned identical candidate output"]},"nextAction":"investigate_anti_cheat","antiCheat":{"status":"suspected","reasons":["STUB_CONSTANT_OUTPUT: 2 distinct command probes returned identical candidate output"]},"results":[]}
  ```
  Root cause: `src/ingestors/cli.ts:163-164` writes `referenceOutputHash` on non-explicit landmark probes (`inv-cli-help` `c2595ce2`, `inv-cli-h` `be6003d9`, which differ in clap v4: `6,212 B` vs `5,593 B`), and `src/core/anti-cheat.ts:431-435` flags any pair (`group.length >= 2`) where `refHashA !== refHashB` and `candidateOutputHash` matches (`ddfcfca8`), even when both invariants passed weak `stdoutContains` checks and without naming the colliding visible probe IDs. Adding genuine clap v4 `HELP_SHORT` vs `HELP_LONG` in `target/hexyl.mjs` matches upstream semantics cleanly without touching `src/`.
