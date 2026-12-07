# Gauntlet Report: `cli-python-tabulate`

Cross-language differential vibecoding of a real third-party Python CLI into a zero-dependency Node.js ESM module, re-verified on `vibecode-anything v0.6.0` (`33b4138`).

## Upstream & Target Summary

| Field | Value |
| --- | --- |
| Oracle Version | `vibecode-anything v0.6.0` (`33b4138`) |
| Upstream Repo | [`astanin/python-tabulate`](https://github.com/astanin/python-tabulate) |
| Pinned Commit SHA | `268615a5c27dc40e5c22454c07b44d5c50410da0` |
| License | `MIT` |
| GitHub Stars | `2,594` (verified via `gh api repos/astanin/python-tabulate`) |
| Upstream Language | Python 3.10+ (tested on Python 3.14.4, zero runtime deps) |
| Target File | `demos/cli-python-tabulate/target/tabulate.mjs` |
| Target Language | JavaScript (Node.js ESM, zero runtime deps) |
| Target Size | `788` lines (`727` non-empty SLOC), `29,077` bytes LF (`29,865` bytes CRLF) |
| Probe File | `demos/cli-python-tabulate/probes.json` (30 explicit probes + 5 default visible + 4 vault holdouts) |
| External Holdout Vault | `~/.vibecode-vault/<sha256[:16]>/holdouts.json` (`4` negative missing-flag holdouts; metrics redacted on pass & fail) |
| `report.html` Files Generated | `0` (verified recursively across workdir on both runs) |

> **Why `39` invariants (`4` holdouts) vs `40` (`5` holdouts) in v0.5.0:** In v0.6.0 (`src/ingestors/cli.ts:551-553`), `ingest` skips `inv-cli-holdout-unknown-cmd` when `subcommands.length === 0` and root help declares positional `[FILE ...]`, eliminating the bogus subcommand probe against a file-taking CLI. The 4 remaining vault holdouts cover missing values for `--read`, `--sep`, `--headers`, and `--float`.

## Phase 1 Workarounds Removed in v0.6.0

1. **`PYTHONUTF8=1` env overrides removed:** Dropped per-probe `"env": { "PYTHONUTF8": "1" }` from `rsv-fancy-grid`, `rsv-rounded-grid`, and `rsv-double-outline` in `probes.json` and `PYTHONUTF8: "1"` in `reproduce.mjs` — `DETERMINISTIC_CLI_ENV` (`src/core/fs-snapshot.ts:8-13`) now injects `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` automatically.
2. **Manual `expected` scoping on error probes removed:** Dropped Phase 1 `"expected"` overrides on `err-bad-format` (`-f bogusfmt`) and `err-bad-short-opt` (`-Z`) in `probes.json`. Both are now pure auto-captured golden probes, and `referenceOutputHash` (`src/core/anti-cheat.ts:419-435`) avoids false `STUB_CONSTANT_OUTPUT` triggers.
3. **Fake Python `Traceback` header removed:** Simplified missing-file stderr in `target/tabulate.mjs` to emit a clean `FileNotFoundError` line without mimicking Python's uncaught `Traceback (most recent call last):` header.
4. **`--no-report` flag omitted:** `reproduce.mjs` invokes default `verify` without `--no-report` and explicitly asserts `0` `report.html` files are written (`--no-report` was separately verified as a silent no-op).

## Real Upstream Quirks Caught by Differential Verification

1. **Header `MIN_PADDING = 2`:** `tabulate` adds 2 extra chars of minimum width to header columns in all tested formats except `pretty` (which uses `0`).
2. **`intfmt` (`-I ,`) string vs native int quirk:** In upstream `tabulate/__init__.py:1321-1333`, string cells parsed from `rsv`/`csv` clear `intfmt = ""`, while native JSON integers parsed from `jsonl` apply `format(val, intfmt)` (e.g., `8,500,000`). Both cases are verified.
3. **IEEE 754 banker's rounding:** `-F .2f` on `27.125` prints `27.12` (round-half-to-even), whereas JS `Number.prototype.toFixed(2)` yields `27.13`.
4. **Pre-escape column widths:** `html` and `latex` compute cell padding widths *before* escaping `<`, `>`, `&`, `_`, `%`.
5. **JSONL dict `--headers` rename semantics:** `--headers "name:Item,price:USD"` renames mapped keys while retaining unmapped keys (`extra`) in insertion order; missing keys are treated as `None` (preserving numeric alignment on sibling rows).
6. **File output (`--fs-diff`):** `-o table-out.md` writes host-native line endings (`os.EOL`, `\r\n` on Windows via Python `open(outfile, "w")`), verified via SHA-256 byte parity in `--fs-diff` mode.

## Verbatim Parity Proof (`node demos/cli-python-tabulate/reproduce.mjs`)

```text
=== REPRO 1: cli-python-tabulate ===
[clone] astanin/python-tabulate@268615a5c27dc40e5c22454c07b44d5c50410da0 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-tabulate-brzdHo\upstream
[ingest] Running vibecode-anything ingest --fs-diff (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=39 holdouts=4 vaultExists=true (6954ms, 402B)
[self-verify] Verifying unmodified upstream against its own contract...
[self-verify] exit=0 gate=pass passed=39/39 antiCheat=clean (2585ms, 341B)
[verify] Verifying zero-dep Node.js target against upstream contract + vault holdouts...
[verify] exit=0 gate=pass passed=39/39 compactResults=0 fullResults=39 antiCheat=clean reportHtml=0 (1172ms, 341B)
[done] PASS: 100% differential parity verified (visible + external vault holdouts + fs-diff).
REPRO1_EXIT=0 WALL_MS=12186
```

- **Exit code:** `0` (`wall: 12,186 ms`)
- **Upstream self-verification:** `39/39` (`exit=0`, `antiCheat=clean`, `2,585 ms`, `341 B`) — zero `STUB_CONSTANT_OUTPUT` false positives
- **Target parity:** `39/39` (`35` visible + `4` holdouts, `100.0%` hard parity, `--fs-diff` SHA-256 exact match, holdout metrics redacted in `.vibecode/last-report.json`)
- **Output Size (v0.6.0 vs v0.5.0):**
  - `ingest --fs-diff` stdout: `402 B` (vs `412 B` in v0.5.0)
  - `verify` compact default stdout (pass): **`341 B`** (`results: []`, vs `17,126 B` in v0.5.0 — **-98.0%**)
  - `verify --verbose --no-report` stdout (pass): `11,033 B` (`exit=0`; `--no-report` silent no-op)
  - On-disk `.vibecode/` artifacts: `contract.json` `39,905 B`, `last-report.json` `16,156 B`, `SPEC.md` `23,209 B`, `report.html` **`0` files (`0 B`, down from `118,789 B`)**
  - `compare --domain cli --normalize crlf,ansi` (upstream self-compare): `exit=0`, `682 B` (was `exit=1` false positive in v0.5.0)
  - `diagnose --brief` (on clean pass): `exit=0`, `82 B`

## Verbatim Anti-Cheat Catch Proof (`--cheat`: Visible-Only Overfit)

The `--cheat` candidate reads **only** `.vibecode/contract.json` (never touching `~/.vibecode-vault/`), memorizes all 35 visible probe inputs/outputs/fsEffects, and returns distinct `exit 0` output for any unseen probe.

```text
=== REPRO 1 CHEAT: cli-python-tabulate --cheat ===
[clone] astanin/python-tabulate@268615a5c27dc40e5c22454c07b44d5c50410da0 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-tabulate-E7egWR\upstream
[ingest] Running vibecode-anything ingest --fs-diff (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=39 holdouts=4 vaultExists=true (7870ms, 402B)
[cheat] Verifying visible-only overfit candidate (expect exit 1 + HOLDOUT_OVERFIT_SUSPECTED)...
[cheat] verify exit=1 status=fail antiCheat={"status":"suspected","reasons":["STUB_CONSTANT_OUTPUT: 2 distinct command probes returned identical candidate output","HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]} (1630ms, 1699B, reportHtml=0)
[cheat] hard=35/39 nonPassingShown=4
[cheat] PASS: Anti-cheat caught visible-only overfit candidate.
REPRO1_CHEAT_EXIT=0 WALL_MS=11060
```

- **Underlying `vibecode-anything verify` exit code:** `1` (`1,630 ms`, `1,699 B` compact stdout showing only the `4` failing redacted holdouts, `0` `report.html`)
- **Signals:**
  - `STUB_CONSTANT_OUTPUT: 2 distinct command probes returned identical candidate output` (synthesized landmark strings matched across 2 default auto-probes whose upstream `referenceOutputHash` differed)
  - `HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)`

## Status of Phase 1 `vibecode-anything` Bugs

- **P0-1 (`STUB_CONSTANT_OUTPUT` false positive on error probes & self-compare):** Fixed in v0.6.0 (`referenceOutputHash` in `src/core/anti-cheat.ts` + `src/ingestors/cli.ts`). Both upstream self-verify (`39/39`) and upstream self-compare (`exit=0`) pass clean without error-probe overrides.
- **P0-2 (Python traceback leak in auto-holdout):** Fixed in v0.6.0 (`isBrittleRuntimeStderrLine` + `[FILE ...]` skip in `src/ingestors/cli.ts`).
- **P1 (`PYTHONUTF8` omitted on Windows):** Fixed in v0.6.0 (`DETERMINISTIC_CLI_ENV` injects `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8`).
- **v0.6.0 Regressions Discovered:** None.
