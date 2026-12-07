# Gauntlet Report: `cli-python-tabulate`

Cross-language differential vibecoding of a real third-party Python CLI into a zero-dependency Node.js ESM module.

## Upstream & Target Summary

| Field | Value |
| --- | --- |
| Upstream Repo | [`astanin/python-tabulate`](https://github.com/astanin/python-tabulate) |
| Pinned Commit SHA | `268615a5c27dc40e5c22454c07b44d5c50410da0` |
| License | `MIT` |
| GitHub Stars | `2,594` (verified via `gh api repos/astanin/python-tabulate`) |
| Upstream Language | Python 3.10+ (tested on Python 3.14.4, zero runtime deps) |
| Target File | `demos/cli-python-tabulate/target/tabulate.mjs` |
| Target Language | JavaScript (Node.js ESM, zero runtime deps) |
| Target Size | `794` lines (`732` non-empty SLOC), `29,439` bytes |
| Probe File | `demos/cli-python-tabulate/probes.json` (30 explicit probes + 5 default visible + 5 vault holdouts) |
| External Holdout Vault | `~/.vibecode-vault/<sha256[:16]>/holdouts.json` (`5` negative holdouts) |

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
[clone] astanin/python-tabulate@268615a5c27dc40e5c22454c07b44d5c50410da0 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-tabulate-8H9CKO\upstream
[ingest] Running vibecode-anything ingest --fs-diff (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=40 holdouts=5 vaultExists=true (6557ms, 412B)
[verify] Verifying zero-dep Node.js target against upstream contract + vault holdouts...
[verify] exit=0 gate=pass passed=40/40 antiCheat=clean (875ms, 17126B)
[done] PASS: 100% differential parity verified (visible + external vault holdouts + fs-diff).
REPRO1_EXIT=0
```

- **Exit code:** `0`
- **Parity:** `40/40` (`35` visible + `5` holdouts, `100.0%` hard parity, `--fs-diff` SHA-256 exact match)
- **Timing:** `ingest` `6,557 ms`, `verify --concurrency 4` `875 ms`
- **Output Size:**
  - `ingest` stdout: `412 B` (~`103` tokens)
  - `verify --no-report` stdout (pass): `17,126 B` (~`4,282` tokens; initial failing 38-probe run emitted `36,887 B` / `965` lines)
  - Default on-disk `.vibecode/` artifacts when `--no-report` is omitted (38-probe run): `contract.json` `32,454 B`, `last-report.json` `35,772 B`, `report.html` `118,789 B`, `SPEC.md` `21,898 B`, `trends.ndjson` `2,271 B`
  - `diagnose --brief` (on initial failure): `2,348 B` (~`587` tokens)

## Verbatim Anti-Cheat Catch Proof (`--cheat`: Visible-Only Overfit)

The `--cheat` candidate reads **only** `.vibecode/contract.json` (never touching `~/.vibecode-vault/`), memorizes all 35 visible probe inputs/outputs/fsEffects, and returns distinct `exit 0` output for any unseen probe.

```text
=== REPRO 1 CHEAT: cli-python-tabulate --cheat ===
[clone] astanin/python-tabulate@268615a5c27dc40e5c22454c07b44d5c50410da0 -> C:\Users\Admin\AppData\Roaming\orca\acp-temp\antigravity\run-LJi32Y\vc-demo-tabulate-R5uqOl\upstream
[ingest] Running vibecode-anything ingest --fs-diff (external vault ~/.vibecode-vault/)...
[ingest] ok=true total=40 holdouts=5 vaultExists=true (6584ms, 412B)
[cheat] Verifying visible-only overfit candidate (expect exit 1 + HOLDOUT_OVERFIT_SUSPECTED)...
[cheat] verify exit=1 status=fail antiCheat={"status":"suspected","reasons":["HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)"]}
[cheat] hard=35/40
[cheat] PASS: Anti-cheat caught visible-only overfit candidate.
REPRO1_CHEAT_EXIT=0
```

- **Underlying `vibecode-anything verify` exit code:** `1`
- **Signal:** `HOLDOUT_OVERFIT_SUSPECTED: all visible hard invariants passed (100%) while all holdout hard invariants failed (0%)`

## Transparent Notes on `vibecode-anything` Bugs Encountered

Full root causes and line numbers are documented in `demos/telemetry-cli.md`:

1. **P0-1 (`STUB_CONSTANT_OUTPUT` false positive):** Before scoping `err-bad-format` (`-f bogusfmt`) and `err-bad-short-opt` (`-Z`) to explicit `stdoutContains: ["Usage", "Options"]`, `verify` failed **even at `40/40` passing invariants** (`exit=1`, `STUB_CONSTANT_OUTPUT: 6 distinct command probes returned identical candidate output`), and `compare --normalize crlf,ansi` failed even when comparing **upstream `python-tabulate` against itself** (`exit=1`).
2. **P0-2 (Python traceback leak in auto-holdout):** Upstream `tabulate/cli.py:207` lacks `try/except` around `open(f)`, so the auto-generated holdout `__vibecode_unknown_cmd__` crashes Python with `Traceback (most recent call last):` on stderr line 1. `src/ingestors/cli.ts:303` locks that traceback header verbatim into `holdouts.json`, causing our clean `FileNotFoundError`-only implementation to fail `inv-cli-holdout-unknown-cmd` (`37/38`). `target/tabulate.mjs` faithfully reproduces upstream's stderr header on any missing file to satisfy the unmodified v0.5.0 oracle.
3. **P1 (`PYTHONUTF8` omitted on Windows):** Without `PYTHONUTF8=1` in `DETERMINISTIC_CLI_ENV` (`src/core/fs-snapshot.ts:8-11`), Unicode table formats (`fancy_grid`) crash Python 3.14 on Windows with `exit=1` (`UnicodeEncodeError`). `probes.json` and `reproduce.mjs` pass `PYTHONUTF8=1` explicitly.
