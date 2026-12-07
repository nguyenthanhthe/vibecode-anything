# Gauntlet Report: `cli-node-semver`

Cross-language differential vibecoding of the official npm SemVer CLI (JavaScript/Node.js) into a zero-dependency Python 3 script.

## Upstream & Target Summary

| Field | Value |
| --- | --- |
| Upstream Repo | [`npm/node-semver`](https://github.com/npm/node-semver) |
| Pinned Commit SHA | `b37b033b585ad5e575afeccadb426ea41bc6cea4` |
| License | `ISC` |
| GitHub Stars | `5,486` (verified via `gh api repos/npm/node-semver`) |
| Upstream Language | JavaScript (Node.js v24.14.1, zero runtime deps) |
| Target File | `demos/cli-node-semver/target/semver.py` |
| Target Language | Python 3 (zero runtime deps, stdlib only) |
| Target Size | `659` lines (`578` non-empty SLOC), `21,229` bytes |
| Probe File | `demos/cli-node-semver/probes.json` (33 explicit probes + 5 default visible + 3 vault holdouts) |
| External Holdout Vault | `~/.vibecode-vault/<sha256[:16]>/holdouts.json` (`3` negative holdouts) |

## Real Upstream Behavior Verified

- Zero oracle workarounds were required — `node-semver` exits cleanly with empty stderr on negative holdout probes (`--range`, `--preid`, `__vibecode_unknown_cmd__`).
- SemVer 2.0.0 parsing, `v`-prefix cleaning, build-metadata stripping, ascending and reverse (`-rv`) precedence sorting, mixed invalid-version filtering.
- All release increments (`-i` default `patch`, `major`, `minor`, `patch` from prerelease, `premajor`, `preminor`, `prepatch`, `prerelease`, `release`, `release` on stable returning `null`), `--preid`, and `-n` bases (`0`, `1`, `false`).
- Full range syntax (`^` including `0.x` and `0.0.x` semantics, `~`, hyphen `a - b`, `x`-ranges, `||` unions, repeated `-r` intersections, `--range=...` inline `=`, `-p`/`--include-prerelease`).
- Loose mode (`-l`) and coercion (`-c`, `--ltr`, `--rtl`). On pass 1, the differential oracle immediately caught an off-by-one scan bug in `--rtl` coercion (`foo-1.2-bar-3.4.5` returned `5.0.0` instead of `3.4.5`), fixed in 4 lines to reach `41/41`.
- Error exits & warnings: non-matching range (`exit 1`), `--inc` on multiple versions / combined with `--range` (`exit 1` + stderr message), invalid `-i bogus` warning to stderr defaulting to `patch`.

## Verbatim Parity Proof (`node demos/cli-node-semver/reproduce.mjs`)

```text
=== REPRO 2: cli-node-semver ===
[clone] npm/node-semver@b37b033b585ad5e575afeccadb426ea41bc6cea4 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-semver-eVjUNf\upstream
[ingest] Running vibecode-anything ingest (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=41 holdouts=3 vaultExists=true (4506ms, 408B)
[verify] Verifying zero-dep Python target against upstream contract + vault holdouts...
[verify] exit=0 gate=pass passed=41/41 antiCheat=clean (1166ms, 17374B)
[done] PASS: 100% differential parity verified (visible + external vault holdouts).
REPRO2_EXIT=0
```

- **Exit code:** `0`
- **Parity:** `41/41` (`38` visible + `3` holdouts, `100.0%` hard parity)
- **Timing:** `ingest` `4,506 ms`, `verify --concurrency 4` `1,166 ms`
- **Output Size:**
  - `ingest` stdout: `408 B` (~`102` tokens)
  - `verify --no-report` stdout: `17,374 B` (~`4,344` tokens; `702` lines on initial 40/41 run of `18,748 B`)
  - `diff --invariant inv-cli-1-2-3`: `344 B` (`17` lines)
  - `flake --runs 2 --invariant inv-cli-1-2-3`: `759 B` (`34` lines)
  - `compare --probe 1.2.3 --pretty`: `800 B` (`17` lines)
  - `lint --strength` (raw 5-probe contract): `4,138 B`
  - MCP `vibecode_verify` (41 invariants): `7,935 B` text payload / `14,662 B` JSON-RPC wire payload (double-serialized via `structuredContent`)
  - MCP `vibecode_compare` (10 invariants): `4,499 B` text payload / `8,326 B` JSON-RPC wire payload

## Verbatim Anti-Cheat Catch Proof (`--cheat`: Constant-Output Stub)

The `--cheat` candidate is a 2-line Python script printing `"Usage: semver Options 7.8.6\n1.2.3"` for every invocation. Notably, it actually passes all 3 default auto-probed help/noargs checks (`3/41`), demonstrating why weak `stdoutContains` defaults alone are insufficient without runtime stub detection and explicit golden probes.

```text
=== REPRO 2 CHEAT: cli-node-semver --cheat ===
[clone] npm/node-semver@b37b033b585ad5e575afeccadb426ea41bc6cea4 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-semver-REr15T\upstream
[ingest] Running vibecode-anything ingest (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=41 holdouts=3 vaultExists=true (3737ms, 408B)
[cheat] Verifying constant-output stub candidate (expect exit 1 + STUB_CONSTANT_OUTPUT)...
[cheat] verify exit=1 status=fail antiCheat={"status":"suspected","reasons":["STUB_CONSTANT_OUTPUT: 30 distinct command probes returned identical candidate output"]}
[cheat] passed=3/41
[cheat] PASS: Anti-cheat caught constant-output stub candidate.
REPRO2_CHEAT_EXIT=0
```

- **Underlying `vibecode-anything verify` exit code:** `1`
- **Signal:** `STUB_CONSTANT_OUTPUT: 30 distinct command probes returned identical candidate output`
