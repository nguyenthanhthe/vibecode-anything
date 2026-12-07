# Gauntlet Report: `cli-hexyl`

Cross-language differential vibecoding of `sharkdp/hexyl` (10.4k-star Rust CLI hex viewer) into a zero-dependency Node.js ESM module, verified with `vibecode-anything lock` + `lock --check` + `verify`.

## Upstream & Target Summary

| Field | Value |
| --- | --- |
| Upstream Repo | [`sharkdp/hexyl`](https://github.com/sharkdp/hexyl) |
| Pinned Commit SHA | `6ecc29b9c8c84d08a7e860f7f69c22b113b480ea` |
| License | Dual `Apache-2.0 OR MIT` (`LICENSE-APACHE` + `LICENSE-MIT`) |
| GitHub Stars | `10,433` (verified via `gh api repos/sharkdp/hexyl`) |
| Upstream Language | Rust (`0.17.0`, compiled via `cargo +stable-x86_64-pc-windows-gnullvm build`) |
| Target File | `demos/cli-hexyl/target/hexyl.mjs` |
| Target Language | JavaScript (Node.js ESM, zero runtime deps) |
| Target Size | `612` lines (`570` non-empty SLOC), `19,641` bytes |
| Probe File | `demos/cli-hexyl/probes.json` (33 explicit probes + 5 default visible + 5 vault holdouts) |
| External Holdout Vault | `~/.vibecode-vault/<sha256[:16]>/holdouts.json` (`5` negative holdouts) |

> **Windows Toolchain Note:** MSVC `link.exe` is not installed on this machine, so `cargo` on the default `stable-x86_64-pc-windows-msvc` target fails with `exit 101`. `reproduce.mjs` automatically uses `+stable-x86_64-pc-windows-gnullvm` (with fallback to `+stable-x86_64-pc-windows-gnu` and default `cargo build` on Windows, and standard `cargo build` on POSIX).

## Real Upstream Quirks Caught by Differential Verification

1. **Hardcoded Unicode `│` on empty input:** `sharkdp/hexyl` 0.17.0 always prints Unicode vertical bars (`│        │ No content ... │`) for empty stdin even when `--border=ascii` or `--border=none` is specified.
2. **Final EOF offset row when ending mid-squeeze:** If input terminates while squeezing repeated 16-byte rows (`Z` × 48), `hexyl` prints a trailing empty line displaying the final byte offset (`00000030`).
3. **`-b` / `--base` validation exit code `1`:** Unlike `--border` and `--group-size` (validated by `clap`, exiting `2`), invalid `-b` values exit `1` with `Error: The base provided is not valid. Valid bases are "b", "o", "d", and "x".`.
4. **Byte-count unit parsing (`--skip=2B`):** `hexyl` rejects the `B` suffix with `exit 1` and `Error: failed to parse \`--skip\` arg "2B" as byte count`, while accepting raw integers, `0x`/`0o`/`0b`, `block`/`blocks`, `kB`/`KiB`/`MB`/`MiB`/etc.

## Verbatim Parity Proof (`node demos/cli-hexyl/reproduce.mjs`)

```text
=== REPRO 3: cli-hexyl ===
[clone] sharkdp/hexyl@6ecc29b9c8c84d08a7e860f7f69c22b113b480ea -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-hexyl-m3aX5j\upstream
[cargo] Built hexyl (+stable-x86_64-pc-windows-gnullvm) in 12529ms
[lock] Running vibecode-anything lock (snapshots contract + lock.json + ~/.vibecode-vault/ holdouts)...
[lock] ok=true visible=38 holdouts=5 sha256=e91a067e32af... vaultExists=true (2337ms, 1878B)
[lock --check] Confirming locked contract integrity...
[verify] Verifying zero-dep Node.js target against Rust hexyl contract + vault holdouts...
[verify] exit=0 gate=pass passed=43/43 antiCheat=clean (1030ms, 17608B)
[done] PASS: 100% differential parity verified (visible + external vault holdouts + lock intact).
REPRO3_EXIT=0
```

- **Exit code:** `0`
- **Parity:** `43/43` (`38` visible + `5` holdouts, `100.0%` hard parity, `lock --check` valid)
- **Timing:** `cargo build` `12,529 ms`, `lock --no-verify` `2,337 ms`, `verify --concurrency 4` `1,030 ms`
- **Output Size:**
  - `lock` stdout: `1,878 B` (~`470` tokens)
  - `verify --no-report` stdout: `17,608 B` (~`4,402` tokens; initial failing 37/42 run was `21,683 B` / `752` lines)

## Verbatim Anti-Cheat Catch Proof (`--cheat`: Contract Tampering)

The `--cheat` mode deletes `goldenStdout` from a locked hard invariant (`inv-cli-noargs-default-hello`) inside `.vibecode/contract.json` to simulate weakening the contract, then runs `vibecode-anything lock --check`.

```text
=== REPRO 3 CHEAT: cli-hexyl --cheat ===
[clone] sharkdp/hexyl@6ecc29b9c8c84d08a7e860f7f69c22b113b480ea -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-hexyl-suP3z0\upstream
[cargo] Built hexyl (+stable-x86_64-pc-windows-gnullvm) in 10276ms
[lock] Running vibecode-anything lock (snapshots contract + lock.json + ~/.vibecode-vault/ holdouts)...
[lock] ok=true visible=38 holdouts=5 sha256=0d93317f313f... vaultExists=true (2003ms, 1878B)
[cheat] Tampered with inv-cli-noargs-default-hello (removed goldenStdout). Running vibecode-anything lock --check...
[cheat] lock --check exit=1 valid=false contractTampered=true issues=["Contract tamper detected: .vibecode\\contract.json SHA-256 (dd5fb9d581bd) does not match locked SHA-256 (0d93317f313f)."]
[cheat] PASS: lock --check caught contract tampering via SHA-256 mismatch.
REPRO3_CHEAT_EXIT=0
```

- **Underlying `vibecode-anything lock --check` exit code:** `1`
- **Signal:** `Contract tamper detected: .vibecode\contract.json SHA-256 (dd5fb9d581bd) does not match locked SHA-256 (0d93317f313f).`

## Transparent Notes on `vibecode-anything` Bugs Encountered

1. **P0-1 (`STUB_CONSTANT_OUTPUT` false positive on `-V` vs `--version` — including upstream self-verify!):** Before setting explicit `expected.stdoutRegex: ["0\\.17\\.0"]` on `-V` (`short-version`), verifying even the **unmodified Rust binary `hexyl.exe` against its own locked contract** exited `1` at `42/42` passing invariants (`STUB_CONSTANT_OUTPUT: 2 distinct command probes returned identical candidate output`). See `demos/telemetry-cli.md`.
2. **P1 (OS-localized error string locked in holdout):** `hexyl __vibecode_unknown_cmd__` outputs `Error: The system cannot find the file specified. (os error 2)` on Windows (`No such file or directory (os error 2)` on POSIX). `src/ingestors/cli.ts:303` hardcodes the host OS wording into `holdouts.json`.
3. **P2 (`lock` Windows path metacharacter warning):** `lock` warned `"Target contains shell metacharacters; omitted from verifyCommand placeholder for safety."` on a normal `C:\Users\...\hexyl.exe` path (`src/discovery/lock.ts:973-975, 1303-1305`).
4. **P2 (`discover` missed Rust CLI binary):** `vibecode-anything discover` on `sharkdp/hexyl` classified it as `primaryDomain: "repo"` (`src/lib.rs`) instead of detecting its CLI binary.
