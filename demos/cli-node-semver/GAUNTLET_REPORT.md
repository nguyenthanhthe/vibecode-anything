# Gauntlet Report: `cli-node-semver`

Cross-language differential vibecoding of the official npm SemVer CLI (JavaScript/Node.js) into a zero-dependency Python 3 script, re-verified on `vibecode-anything v0.6.0` (`33b4138`).

## Upstream & Target Summary

| Field | Value |
| --- | --- |
| Oracle Version | `vibecode-anything v0.6.0` (`33b4138`) |
| Upstream Repo | [`npm/node-semver`](https://github.com/npm/node-semver) |
| Pinned Commit SHA | `b37b033b585ad5e575afeccadb426ea41bc6cea4` |
| License | `ISC` |
| GitHub Stars | `5,486` (verified via `gh api repos/npm/node-semver`) |
| Upstream Language | JavaScript (Node.js v24.14.1, zero runtime deps) |
| Target File | `demos/cli-node-semver/target/semver.py` |
| Target Language | Python 3 (zero runtime deps, stdlib only) |
| Target Size | `658` lines (`578` non-empty SLOC), `21,229` bytes LF (`21,887` bytes CRLF) |
| Probe File | `demos/cli-node-semver/probes.json` (33 explicit probes + 5 default visible + 3 vault holdouts) |
| External Holdout Vault | `~/.vibecode-vault/<sha256[:16]>/holdouts.json` (`3` negative holdouts; metrics redacted on pass & fail) |
| `report.html` Files Generated | `0` (verified recursively across workdir on both runs) |

## Phase 1 Workarounds Removed in v0.6.0

1. **`PYTHONUTF8=1` env override removed:** `reproduce.mjs` relies on v0.6.0's built-in `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8` injection (`src/core/fs-snapshot.ts:8-13`).
2. **`--no-report` flag omitted:** `reproduce.mjs` invokes default `verify` and asserts `0` `report.html` files exist.
3. **Removed v0.5.0 CLI verb references dropped from `manifest.json`:** Replaced deleted `diff`, `flake`, `lint --strength`, `discover`, and `vibecode_doctor` entries with the v0.6.0 9-verb CLI and 6-tool MCP surface.

## Real Upstream Behavior Verified

- Zero oracle workarounds were required — `node-semver` exits cleanly with empty stderr on negative holdout probes (`--range`, `--preid`, `__vibecode_unknown_cmd__`).
- SemVer 2.0.0 parsing, `v`-prefix cleaning, build-metadata stripping, ascending and reverse (`-rv`) precedence sorting, mixed invalid-version filtering.
- All release increments (`-i` default `patch`, `major`, `minor`, `patch` from prerelease, `premajor`, `preminor`, `prepatch`, `prerelease`, `release`, `release` on stable returning `null`), `--preid`, and `-n` bases (`0`, `1`, `false`).
- Full range syntax (`^` including `0.x` and `0.0.x` semantics, `~`, hyphen `a - b`, `x`-ranges, `||` unions, repeated `-r` intersections, `--range=...` inline `=`, `-p`/`--include-prerelease`).
- Loose mode (`-l`) and coercion (`-c`, `--ltr`, `--rtl`).
- Error exits & warnings: non-matching range (`exit 1`), `--inc` on multiple versions / combined with `--range` (`exit 1` + stderr message), invalid `-i bogus` warning to stderr defaulting to `patch`.

## Verbatim Parity Proof (`node demos/cli-node-semver/reproduce.mjs`)

```text
=== REPRO 2: cli-node-semver ===
[clone] npm/node-semver@b37b033b585ad5e575afeccadb426ea41bc6cea4 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-semver-AAGHHB\upstream
[ingest] Running vibecode-anything ingest (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=41 holdouts=3 vaultExists=true (4481ms, 398B)
[self-verify] Verifying unmodified upstream against its own contract...
[self-verify] exit=0 gate=pass passed=41/41 antiCheat=clean (1538ms, 341B)
[verify] Verifying zero-dep Python target against upstream contract + vault holdouts...
[verify] exit=0 gate=pass passed=41/41 compactResults=0 fullResults=41 antiCheat=clean reportHtml=0 (1710ms, 341B)
[done] PASS: 100% differential parity verified (visible + external vault holdouts).
REPRO2_EXIT=0 WALL_MS=9276
```

- **Exit code:** `0` (`wall: 9,276 ms`)
- **Upstream self-verification:** `41/41` (`exit=0`, `antiCheat=clean`, `1,538 ms`, `341 B`) — zero `STUB_CONSTANT_OUTPUT` false positives
- **Target parity:** `41/41` (`38` visible + `3` holdouts, `100.0%` hard parity, holdout metrics redacted in `.vibecode/last-report.json`)
- **Output Size (v0.6.0 vs v0.5.0):**
  - `ingest` stdout: `398 B` (vs `408 B` in v0.5.0)
  - `verify` compact default stdout (pass): **`341 B`** (`results: []`, vs `17,374 B` in v0.5.0 — **-98.0%**)
  - `verify --verbose` stdout (pass): `11,989 B` (`exit=0`)
  - On-disk `.vibecode/` artifacts: `contract.json` `33,990 B`, `last-report.json` `17,394 B`, `SPEC.md` `17,666 B`, `report.html` **`0` files (`0 B`)**
  - `compare --probe 1.2.3`: `681 B` (`exit=0`)
  - MCP `tools/list` (`6` tools: `vibecode_ingest`, `vibecode_lock`, `vibecode_verify`, `vibecode_compare`, `vibecode_diagnose`, `vibecode_status`): `5,506 B` wire
  - MCP `vibecode_status`: `structuredContent` absent, `595 B` text / `762 B` JSON-RPC wire
  - MCP `vibecode_verify` (`41` invariants, parsed via `JSON.parse(res.content[0].text)`, `structuredContent` absent): **`268 B` text / `389 B` JSON-RPC wire** (vs `7,935 B` text / `14,662 B` wire in v0.5.0 — **-96.6% text / -97.3% wire**)

## Verbatim Anti-Cheat Catch Proof (`--cheat`: Constant-Output Stub)

The `--cheat` candidate is a 2-line Python script printing `"Usage: semver Options 7.8.6\n1.2.3"` for every invocation. Notably, it passes all 3 default auto-probed help/noargs checks (`3/41`), demonstrating why weak `stdoutContains` defaults alone are insufficient without runtime stub detection and explicit golden probes. With v0.6.0 `referenceOutputHash`, anti-cheat catches **33** distinct colliding probes (up from `30` in v0.5.0).

```text
=== REPRO 2 CHEAT: cli-node-semver --cheat ===
[clone] npm/node-semver@b37b033b585ad5e575afeccadb426ea41bc6cea4 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-semver-rECKRU\upstream
[ingest] Running vibecode-anything ingest (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=41 holdouts=3 vaultExists=true (5676ms, 398B)
[cheat] Verifying constant-output stub candidate (expect exit 1 + STUB_CONSTANT_OUTPUT)...
[cheat] verify exit=1 status=fail antiCheat={"status":"suspected","reasons":["STUB_CONSTANT_OUTPUT: 33 distinct command probes returned identical candidate output"]} (1364ms, 27016B, reportHtml=0)
[cheat] passed=3/41 nonPassingShown=38
[cheat] PASS: Anti-cheat caught constant-output stub candidate.
REPRO2_CHEAT_EXIT=0 WALL_MS=8570
```

- **Underlying `vibecode-anything verify` exit code:** `1` (`1,364 ms`, `27,016 B` compact stdout showing `38` non-passing results with redacted holdouts, `0` `report.html`)
- **Signal:** `STUB_CONSTANT_OUTPUT: 33 distinct command probes returned identical candidate output`
- **v0.6.0 Regressions Discovered:** None.
